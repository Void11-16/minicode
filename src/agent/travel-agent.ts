import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ChatAgent, TurnAbortedError, type RunOptions } from "./agent.ts";
import { createTravelRepairAgent, type RepairScope } from "./travel-repair-agent.ts";
import { recoverInterruptedToolCalls } from "./tool-recovery.ts";
import { localDayEditScope, isExplicitPlanEdit, requestedTravelDays } from "../core/day-tasks.ts";
import { revisionRequestText } from "../core/travel-revision.ts";
import { Session, type AgentExecution } from "../core/session.ts";
import { updateTravelStateFromBrief, updateTravelStateFromSnapshot } from "../core/travel-state.ts";
import { createExecutionBudget } from "../core/execution-budget.ts";
import { EMPTY_USAGE, type UsageSummary } from "../core/usage.ts";
import { loadBriefForTitle } from "../tools/brief.ts";
import { parseItinerary } from "../tools/itinerary-schema.ts";
import { inspectSavedItinerary } from "../tools/itinerary.ts";
import type { ItinerarySnapshot, ToolRegistry } from "../tools/tool.ts";
import { atomicWrite, planFileFor } from "../tools/plan-files.ts";
import { evidenceId } from "../tools/travel-evidence.ts";
import type { ChatProvider } from "../llm/provider.ts";
import type { AppConfig } from "../config/config.ts";
import { composeSystemPrompt, readWorkspaceRules } from "./prompt.ts";
import { localDayEditReply } from "./travel-finalization.ts";
import { renderQualityReport } from "../tools/itinerary-validator.ts";

export interface TravelAgentOptions {
  readonly session: Session;
  readonly plannerProvider: ChatProvider;
  readonly modifierProvider: (systemPrompt: string) => ChatProvider;
  readonly tools: ToolRegistry;
  readonly workspace: string;
  readonly config?: Partial<AppConfig>;
}

export type TravelTurnRoute = { role: "planner"; reason: string } | { role: "modifier"; reason: string; scope: RepairScope };

/** 只路由已有明确编辑授权；未知/咨询保留原执行器，为后续只读问答模式留出入口。 */
export function routeTravelTurn(session: Session, input: string, snapshot: ItinerarySnapshot | null): TravelTurnRoute {
  const text = revisionRequestText(input);
  if (!session.travelMode || !snapshot) return { role: "planner", reason: "尚无绑定行程，创建或查询" };
  const globalChange = text.split(/[，,。；;\n]|但是|不过/).some(clause => !/(?:不|别|无需|不要).{0,3}(?:改|调整|变)|保持|不变|保留/.test(clause)
    && /(?:修改|更改|调整|提高|降低|增加|减少).{0,8}(?:预算|人数|房数|天数|目的地|出发日期|返程日期)|(?:预算|人数|房数|天数|目的地|出发日期|返程日期).{0,8}(?:改为|改成|调整为|增加到|减少到|提高到|降到)|(?:延长|缩短).{0,8}[一二三四五六七八九十\d]+(?:天|日)/.test(clause));
  if (/新建|另建|另起|新的旅行|新的行程|重新规划|重做行程|重新生成/.test(text) || globalChange) return { role: "planner", reason: "新建或改变全局行程结构" };
  const plan = snapshot.itinerary;
  const dates = plan.days.flatMap(day => day.date ? [day.date] : []);
  const scoped = localDayEditScope(session.travelState, text);
  if (scoped) return dates.includes(scoped.date) ? { role: "modifier", reason: "用户指定日期修改", scope: { title: plan.title, editableDates: [scoped.date] } } : { role: "planner", reason: "用户指定的日期仍需创建" };
  const repair = /修复|修订|调整行程|修改行程|改一下|改一改/.test(text) && !/为什么|是否|能否|[？?]/.test(text);
  const continuation = /^(?:请|帮我)?(?:继续|接着|续跑)(?:修复|修订|修改)?[。！!\s]*$/.test(text);
  const expectedDays = plan.constraints?.expected_days ?? session.travelState?.itinerary?.expectedDays ?? dates.length;
  const incomplete = dates.length < expectedDays || session.travelState?.itinerary?.complete === false;
  if (incomplete && (repair || continuation)) return { role: "planner", reason: "仍需补齐行程日期，修改Agent不创建缺失日" };
  if (!isExplicitPlanEdit(text) && !repair && !(continuation && snapshot.report.issue_count.P1 > 0)) return { role: "planner", reason: "没有明确行程编辑授权，保留普通对话" };
  const explicitDates = [...text.matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)].map(match => match[0]);
  const requestedDays = requestedTravelDays(text);
  const selected = [...new Set([...explicitDates, ...requestedDays.flatMap(day => dates[day - 1] ? [dates[day - 1]!] : [])])];
  if (selected.some(date => !dates.includes(date)) || requestedDays.some(day => !dates[day - 1])) return { role: "planner", reason: "编辑涉及当前行程以外的日期" };
  const affected = snapshot.report.repair_days?.flatMap(day => dates[day - 1] ? [dates[day - 1]!] : []) ?? [];
  return { role: "modifier", reason: "已有行程的明确修订", scope: { title: plan.title,
    editableDates: selected.length ? selected : continuation && affected.length ? [...new Set(affected)] : dates } };
}

/** 外层只负责角色交接；执行、参数校验、证据和验收仍由共同ChatAgent/工具层完成。 */
export class DualTravelAgent extends ChatAgent {
  private readonly setup: TravelAgentOptions;
  private activeWorker?: ChatAgent;
  private cancelled = false;

  constructor(options: TravelAgentOptions) {
    super(options.session, options.plannerProvider, options.tools, options.workspace);
    this.setup = options;
  }

  override abort(): void { this.cancelled = true; super.abort(); this.activeWorker?.abort(); }

  private get planRoot(): string { return this.setup.tools.get("save_itinerary")?.operationRoot ?? this.workspace; }
  private modifierProvider = (prompt: string): ChatProvider => this.setup.modifierProvider(`${composeSystemPrompt({ travelMode: false, workspace: this.workspace,
    customPrompt: this.setup.config?.systemPrompt, rulesContent: readWorkspaceRules(this.workspace) })}\n\n${prompt}`);
  private artifact(id: string): string { return join(".minicode", "agent-executions", evidenceId([this.session.id]), `${id}.json`); }

  private async snapshot(): Promise<ItinerarySnapshot | null> {
    const title = this.session.travelState?.itinerary?.title ?? this.session.travelState?.brief?.title;
    if (!title) return null;
    const file = planFileFor(this.planRoot, "plans", title, "json");
    try {
      const brief = await loadBriefForTitle(this.planRoot, title);
      if (brief) this.session.setTravelState(updateTravelStateFromBrief(this.session.travelState, { ...brief }));
      const saved = parseItinerary(JSON.parse(await readFile(file, "utf8")));
      const snapshot = { file, ...await inspectSavedItinerary(this.planRoot, saved) };
      this.session.setTravelState(updateTravelStateFromSnapshot(this.session.travelState, snapshot));
      return snapshot;
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  }

  private async recoverWorkers(options: RunOptions): Promise<void> {
    for (const record of this.session.agentExecutions.filter(item => item.status === "running")) {
      if (record.role === "modifier" && record.scope && record.artifact === this.artifact(record.id)) {
        try {
          const worker = Session.fromData(JSON.parse(await readFile(join(this.planRoot, record.artifact), "utf8")));
          const { tools } = createTravelRepairAgent({ source: this.session, workspace: this.planRoot, scope: record.scope, provider: this.modifierProvider, search: this.setup.config });
          await recoverInterruptedToolCalls(worker, tools, this.planRoot);
          const applied = record.appliedUsage ?? EMPTY_USAGE;
          const delta = Object.fromEntries(Object.entries(worker.usage).map(([key, value]) => [key, Math.max(0, value - (applied[key as keyof UsageSummary] ?? 0))])) as unknown as UsageSummary;
          this.session.addUsageSummary(delta);
          this.session.setTravelState(worker.travelState);
          this.session.recordAgentExecution({ ...record, appliedUsage: { ...worker.usage }, status: "failed", endedAt: Date.now(), reason: "已核对中断执行的提交回执；本次从当前保存版本接续" });
          await atomicWrite(join(this.planRoot, record.artifact), JSON.stringify(worker.toData(), null, 2));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          this.session.recordAgentExecution({ ...record, status: "failed", endedAt: Date.now(), reason: "中断执行没有可恢复检查点，使用当前已保存行程" });
        }
      } else this.session.recordAgentExecution({ ...record, status: "failed", endedAt: Date.now(), reason: "前次执行已中断，从当前保存状态接续" });
      await options.onCheckpoint?.();
    }
  }

  override async run(input: string, options: RunOptions = {}): Promise<string> {
    if (!input.trim()) throw new Error("输入不能为空");
    if (!this.session.travelMode) return super.run(input, options);
    this.cancelled = false;
    await this.recoverWorkers(options);
    const before = await this.snapshot();
    const route = routeTravelTurn(this.session, input, before);
    const budget = options.cumulativeBudget ?? createExecutionBudget(this.session, this.setup.config);
    const startRounds = budget.rounds;
    const limit = async () => typeof options.maxToolRounds === "function" ? await options.maxToolRounds() : options.maxToolRounds ?? 30;
    const hardAvailable = () => budget.rounds < budget.maxRounds && budget.calls < budget.maxCalls && (budget.maxTokens === undefined || budget.tokens < budget.maxTokens) && !budget.costExceeded?.();
    const emit = (reply: string) => { try { options.onTextDelta?.(reply); } catch { /* 展示失败不改变已保存结果。 */ } return reply; };
    if (route.role === "modifier") {
      this.session.add("user", input.trim());
      return this.modify(input, route.scope, route.reason, { ...options, cumulativeBudget: budget }, startRounds);
    }
    const record: AgentExecution = { id: `planner-${evidenceId([this.session.id, Date.now(), this.session.history.length])}`, role: "planner", status: "running", startedAt: Date.now(), reason: route.reason };
    this.session.recordAgentExecution(record);
    try {
      const reply = await super.run(input, { ...options, cumulativeBudget: budget, stopAfterPlanningCoverage: true, onTextDelta: undefined,
        onEvent: event => options.onEvent?.({ ...event, agent_role: "planner" }) });
      if (this.cancelled) throw new TurnAbortedError();
      const after = await this.snapshot();
      const changed = after && (after.itinerary.title !== before?.itinerary.title || after.itinerary.revision !== before?.itinerary.revision);
      const state = this.session.travelState?.itinerary;
      const needsHandoff = changed && after && state?.complete !== false && state?.expectedDays && state.materializedDays === state.expectedDays && after.report.issue_count.P1 > 0;
      let continuationGuidance: string | undefined;
      if (needsHandoff && hardAvailable() && budget.rounds - startRounds >= await limit()) {
        const decision = await options.onBudgetExhausted?.(await limit());
        if (typeof decision === "object") continuationGuidance = decision.guidance;
      }
      const handoff = needsHandoff && hardAvailable() && budget.rounds - startRounds < await limit();
      this.session.recordAgentExecution({ ...record, status: handoff ? "handed_off" : "finished", endedAt: Date.now() });
      if (handoff) {
        const last = this.session.history.at(-1);
        if (last?.role === "assistant" && !last.toolCalls && last.content === reply) this.session.replaceHistory(this.session.history.slice(0, -1), this.session.epoch);
        await options.onCheckpoint?.();
        const dates = after.itinerary.days.flatMap(day => day.date ? [day.date] : []);
        const affected = after.report.repair_days?.flatMap(day => dates[day - 1] ? [dates[day - 1]!] : []) ?? [];
        const request = `修复当前已保存行程。原始用户需求：${input}\n保留原有完整有效需求，修复以下问题并实际保存、复验，不能放宽验收：${JSON.stringify(after.report.issues.filter(issue => issue.level !== "P2"))}${continuationGuidance ? `\n宿主续期说明：${continuationGuidance}` : ""}`;
        return this.modify(request, { title: after.itinerary.title, editableDates: affected.length ? [...new Set(affected)] : dates }, "规划初稿已完整保存，交接质量修订", { ...options, cumulativeBudget: budget }, startRounds);
      }
      await options.onCheckpoint?.();
      return emit(reply);
    } catch (error) {
      if (this.session.agentExecutions.find(item => item.id === record.id)?.status === "running") this.session.recordAgentExecution({ ...record, status: error instanceof TurnAbortedError ? "aborted" : "failed", endedAt: Date.now() });
      await options.onCheckpoint?.();
      throw error;
    }
  }

  private async modify(input: string, scope: RepairScope, reason: string, options: RunOptions, startRounds: number): Promise<string> {
    if (this.cancelled) throw new TurnAbortedError();
    const before = await this.snapshot();
    const { agent, session: worker } = createTravelRepairAgent({ source: this.session, workspace: this.planRoot, scope, provider: this.modifierProvider, search: this.setup.config });
    this.activeWorker = agent;
    worker.attachAccounting(this.session);
    const offset = (options.cumulativeBudget?.rounds ?? 0) - startRounds;
    const record: AgentExecution = { id: worker.id, role: "modifier", status: "running", startedAt: Date.now(), reason, scope,
      artifact: this.artifact(worker.id), appliedUsage: { ...worker.usage } };
    const sync = () => {
      if (worker.travelState) this.session.setTravelState(worker.travelState);
      this.session.recordAgentExecution({ ...record, appliedUsage: { ...worker.usage } });
    };
    const checkpoint = async () => { sync(); const file = join(this.planRoot, record.artifact!); await mkdir(dirname(file), { recursive: true }); await atomicWrite(file, JSON.stringify(worker.toData(), null, 2)); await options.onCheckpoint?.(); };
    const limit = async () => Math.max(0, (typeof options.maxToolRounds === "function" ? await options.maxToolRounds() : options.maxToolRounds ?? 30) - offset);
    try {
      await checkpoint();
      const reply = await agent.run(input, { ...options, onTextDelta: undefined, stopAfterPlanningCoverage: false, stopWhenQualityReady: true, maxToolRounds: limit,
        onBudgetExhausted: options.onBudgetExhausted ? current => options.onBudgetExhausted!(current + offset) : undefined,
        onCheckpoint: checkpoint,
        onEvent: event => { sync(); options.onEvent?.({ ...event, agent_role: "modifier" }); },
        // 范围可能变化的新指令留在Runtime缓冲，当前安全结束后以同一预算排队，不能丢失或扩大授权。
        takeSteeredMessages: undefined });
      await checkpoint();
      const after = await this.snapshot();
      const changed = after && after.itinerary.revision !== before?.itinerary.revision;
      const verifiedReply = !changed ? ["本轮未保存新的修改，保留原行程。", after && `当前「${after.itinerary.title}」v${after.itinerary.revision ?? 1}。${after.report.issue_count.P1 || after.report.issue_count.P0 ? "当前版本尚未通过 strict 校验。" : "原行程质量通过不代表本次修改已完成。"}`,
        reply.match(/模型请求未完成[^\n]*/)?.[0], after && renderQualityReport(after.report)].filter(Boolean).join("\n\n")
        : after && (after.report.issue_count.P0 || after.report.issue_count.P1) ? [scope.editableDates.length === 1 ? localDayEditReply({ title: scope.title, date: scope.editableDates[0]!, locked_dates: [] }, before?.itinerary, after) : `已保存修订草稿「${scope.title}」v${after.itinerary.revision}。`, "当前版本尚未通过 strict 校验，保留具体未完成事项。", renderQualityReport(after.report)].join("\n\n") : reply;
      this.session.recordAgentExecution({ ...record, appliedUsage: { ...worker.usage }, status: "finished", endedAt: Date.now() });
      this.session.add("assistant", verifiedReply);
      await options.onCheckpoint?.();
      try { options.onTextDelta?.(verifiedReply); } catch { /* 展示失败不影响保存。 */ }
      return verifiedReply;
    } catch (error) {
      await checkpoint();
      this.session.recordAgentExecution({ ...record, appliedUsage: { ...worker.usage }, status: error instanceof TurnAbortedError ? "aborted" : "failed", endedAt: Date.now() });
      await options.onCheckpoint?.();
      throw error;
    } finally { this.activeWorker = undefined; }
  }
}

export function createTravelAgent(options: TravelAgentOptions): ChatAgent {
  return options.config?.travelAgentMode === "single" ? new ChatAgent(options.session, options.plannerProvider, options.tools, options.workspace) : new DualTravelAgent(options);
}
