import { validateItinerary, qualitySourceSignature } from "../tools/itinerary-validator.ts";
import { recoverManagedOperations } from "../storage/managed-operation.ts";
import type { ToolExecutionState } from "../core/execution-state.ts";
import { QUALITY_SCORING_VERSION } from "../tools/itinerary-assessment.ts";
import { ToolValidationError, toolErrorPayload } from "../core/tool-error.ts";
import { createExecutionBudget, executionInputLimit } from "../core/execution-budget.ts";
import { summarizeContext } from "../context/summarize.ts";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile, readdir, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import {
  AuthError,
  AuthStore,
  authCookie,
  clearedAuthCookie,
  parseCookie,
  type AuthUser,
} from "../auth/auth-store.ts";
import { updateSavedItinerary, inspectSavedItinerary, loadItineraryQualityInputs, bindItineraryEvidence } from "../tools/itinerary.ts";
import { parseItinerary } from "../tools/itinerary-schema.ts";
import { convertPoint } from "../tools/coordinates.ts";
import type { ItinerarySnapshot } from "../tools/tool.ts";
import { updateTravelStateFromSnapshot } from "../core/travel-state.ts";
import { Session } from "../core/session.ts";
import { describeTurnError, type BudgetExhaustedDecision } from "../agent/agent.ts";
import { createTravelAgent } from "../agent/travel-agent.ts";
import { composeSystemPrompt, readWorkspaceRules } from "../agent/prompt.ts";
import { createProvider, createProviderFromProfile } from "../llm/factory.ts";
import type { AppConfig } from "../config/config.ts";
import { ConfigStore, maskSecret } from "../config/config.ts";
import { ModelProfileStore, newProfileId, type ModelProfile } from "../config/models.ts";
import { resolvePricing } from "../config/pricing.ts";
import { JsonFileSessionStore } from "../storage/session-store.ts";
import { SessionService } from "../service/session-service.ts";
import { createDefaultRegistry } from "../tools/all.ts";
import { AgentRuntime } from "../runtime/runtime.ts";
import type { AgentRuntimeOptions } from "../runtime/runtime.ts";
import { getAmapClient, setAmapKey } from "../tools/amap-access.ts";
import { createPermissionMemory, decidePermission, permissionModeOf } from "../service/permission-policy.ts";
import type { ApprovalMode, PermissionMemory } from "../service/permission-policy.ts";
import type { AmapClient } from "../tools/amap.ts";
import { TravelEvidenceStore } from "../tools/travel-evidence.ts";
import { PlanRouteService, planRouteVersion, mapLegCount, type MapPlan } from "./plan-routes.ts";
import { resolvePlanCoordinates, selectCalibrationPoi, unresolvedCoordinateCount, type PlanJson } from "./plan-coords.ts";
import { applyPlanEdit, suggestPlanOptions } from "./plan-edit.ts";
import { deleteProfile, listProfiles, parseProfileDocument, profileSummary, saveProfile } from "../tools/profiles.ts";
import type { ProfileFieldId } from "../tools/profiles.ts";
import { briefForSessionTitle, toolRoundsForBrief } from "../tools/brief.ts";
import { PhotoCache } from "./photo-cache.ts";
import { RouteCache } from "./route-cache.ts";
import { formatUsage } from "../core/usage.ts";
import type { ChatProvider } from "../llm/provider.ts";
import type { Message } from "../core/message.ts";
import { STEERED_NOTE } from "../runtime/runtime.ts";
import type { ToolBudgetAssessment } from "../runtime/tool-budget.ts";

/** 工具轮次兜底预算：需求单还没落盘（首轮）时使用，落盘后按行程天数动态调整 */
const FALLBACK_TOOL_ROUNDS = 30;

export interface WebServerOptions {
  /** 项目根目录（配置/会话/plans 落盘位置），默认源码根 */
  readonly rootDir?: string;
  /** 覆盖配置文件（测试注入 mock provider 等） */
  readonly configOverrides?: Partial<AppConfig>;
  /** 端口，默认 3000；传 0 自动分配 */
  readonly port?: number;
  /** 直接注入 Provider（测试用可控时序） */
  readonly providerOverride?: ChatProvider;
  /** 覆盖动态工具轮次预算（测试/嵌入场景；正常 Web 会话不设置） */
  readonly maxToolRounds?: number;
  /** 邮箱账号模式；默认开启。测试和嵌入式单用户模式可显式关闭 */
  readonly auth?: boolean;
}

export interface RunningWebServer {
  readonly server: Server;
  readonly port: number;
  close(): Promise<void>;
}

/**
 * Web 版：单页聊天界面 + SSE 流式输出 + 工具事件展示 + 权限确认。
 * 复用 CLI 的全部装配（config/provider/tools/runtime/persist），使用 Ajv 校验工具参数。
 */
export async function startWebServer(options: WebServerOptions = {}): Promise<RunningWebServer> {
  if (options.auth === false) return startSingleUserWebServer(options);
  return startAuthenticatedWebServer(options);
}

async function startSingleUserWebServer(options: WebServerOptions): Promise<RunningWebServer> {
  const rootDir = options.rootDir ?? join(import.meta.dirname, "..", "..");
  await recoverManagedOperations(rootDir);
  const config = {
    ...(await new ConfigStore(join(rootDir, ".minicode", "config.json")).load()),
    ...options.configOverrides,
  };
  setAmapKey(config.amapApiKey);

  const travelMode = true;

  function sessionPlan(session: Session) {
    const state = session.travelState;
    const plan = state?.itinerary;
    if (!plan) return;
    const firstDate = state.brief?.title === plan.title ? state.brief.startDate ?? plan.outline?.[0]?.date : plan.outline?.[0]?.date;
    const firstDay = plan.daySummaries?.find((day) => firstDate ? day.date === firstDate : day.day === 1);
    if (firstDay?.materialized !== true) return;
    return { title: plan.title, revision: plan.revision, itineraryId: plan.itineraryId };
  }

  /** 会话工作区：会话指定 > 装配默认（rootDir） */
  function workspaceOf(session: Session): string {
    return session.workspace ?? rootDir;
  }

  function buildSystemPrompt(session: Session): string {
    const workspace = workspaceOf(session);
    return composeSystemPrompt({
      travelMode,
      workspace,
      customPrompt: config.systemPrompt,
      tastePreferences: config.tastePreferences,
      rulesContent: readWorkspaceRules(workspace),
    }) + "\n\n【旅行规划入口】自由描述和【旅行需求单】都从同一旅行对话提交。结合已知会话需求，只在无法确定目的地或天数（也可由起止日期确定）时，简短追问缺失项。信息足够时直接保存需求并开始规划。人数、预算和其他偏好未给出时沿用旅行默认，以实际估算或待确认为准。用户补充的是当前行程时继续处理该行程。";
  }

  const provider = options.providerOverride ?? createProvider({ config, systemPrompt: buildSystemPrompt(new Session()) });
  // 多模型配置：每个会话可独立选择（models.json，首次从旧单模型配置迁移）
  const profileStore = new ModelProfileStore(join(rootDir, ".minicode", "models.json"));
  let modelsFile = await profileStore.loadWithSeed(config);
  let profiles: readonly ModelProfile[] = modelsFile.profiles;
  let defaultProfileId: string | undefined = modelsFile.defaultProfile;
  /** profile + 提示词 → Provider 缓存 */
  const providerCache = new Map<string, ChatProvider>();

  /** 会话 → Provider：会话选了模型用对应 profile，否则默认 profile / 旧配置回退 */
  function sessionProvider(session: Session, promptOverride?: string): ChatProvider {
    if (options.providerOverride) return options.providerOverride;
    const profile = profiles.find((p) => p.id === (session.modelProfile ?? defaultProfileId));
    if (profile === undefined) return promptOverride === undefined ? provider : createProvider({ config, systemPrompt: promptOverride });
    // 缓存键包含完整系统提示词，工作区、规则和日期变化都会切换。
    const systemPrompt = promptOverride ?? buildSystemPrompt(session);
    const key = `${profile.id}|${systemPrompt}`;
    let cached = providerCache.get(key);
    if (cached === undefined) {
      cached = createProviderFromProfile(profile, systemPrompt);
      providerCache.set(key, cached);
    }
    return cached;
  }

  function registerSessionAgent(session: Session): void {
    session.setTravelMode(travelMode);
    runtime.registerAgent(session.id, createTravelAgent({ session, plannerProvider: sessionProvider(session), modifierProvider: prompt => sessionProvider(session, prompt), tools: registry, workspace: rootDir, config }));
    registeredSessions.add(session.id);
  }

  function maskedProfiles() {
    return profiles.map((p) => ({ ...p, apiKey: maskSecret(p.apiKey) }));
  }

  const registry = createDefaultRegistry({ writeRoot: rootDir, workspace: rootDir, search: config });
  const store = new JsonFileSessionStore(join(rootDir, ".minicode", "sessions"));
  const photoCache = new PhotoCache(join(rootDir, ".minicode", "photo-cache.json"));
  const routeCache = new RouteCache(join(rootDir, ".minicode", "route-cache.json"));
  await photoCache.load();
  await routeCache.load();
  const planRoutes = new PlanRouteService(routeCache);
  const qualityCache = new Map<string, { signature: string; quality: { status: string; score: number } }>();
  const coordinateCalibrations = new Map<string, { promise: Promise<void>; controller: AbortController; consumers: number }>();
  const coordinateCalibrationResults = new Map<
    string,
    { raw: string; status: "ready" | "unavailable"; at: number }
  >();
  const backgroundTasks = new Set<Promise<void>>();

  function sessionUsage(session: Session) {
    const profile = profiles.find((item) => item.id === (session.modelProfile ?? defaultProfileId));
    const pricing = resolvePricing(config, profile);
    return {
      usage: session.usage,
      usageText: formatUsage(
        session.usage,
        pricing.inputPerM,
        pricing.outputPerM,
        pricing.cacheInputPerM,
      ),
    };
  }
  // 高德 POI 搜索并发上限很低：照片请求必须串行限速（实测 12 个并发约 1/3 被限流），
  // 同时合并同一地点的在途请求，避免重复消耗配额
  const photoInflight = new Map<string, Promise<string[]>>();
  let photoChain: Promise<void> = Promise.resolve();
  const PHOTO_QUERY_INTERVAL_MS = 200;
  function pacedPhotoQuery(key: string, run: () => Promise<string[]>): Promise<string[]> {
    const existing = photoInflight.get(key);
    if (existing !== undefined) return existing;
    const task = photoChain
      .then(() => new Promise((resolve) => setTimeout(resolve, PHOTO_QUERY_INTERVAL_MS)))
      .then(run)
      .finally(() => {
        photoInflight.delete(key);
      });
    photoInflight.set(key, task);
    photoChain = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  async function consumeCalibration(file: string, entry: { promise: Promise<void>; controller: AbortController; consumers: number }, signal: AbortSignal): Promise<void> {
    entry.consumers++;
    let abort: () => void = () => {};
    try {
      await Promise.race([entry.promise, new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      })]);
      signal.throwIfAborted();
    } finally {
      signal.removeEventListener("abort", abort);
      if (--entry.consumers === 0) {
        if (coordinateCalibrations.get(file) === entry) coordinateCalibrations.delete(file);
        entry.controller.abort();
      }
    }
  }

  /**
   * 首屏直接显示已有坐标；校准随路线请求执行，支持断开取消。
   * 校准改变行程版本时让前端重新加载，避免旧标记与新路线混用。
   */
  function calibratePlanCoordinates(
    file: string,
    raw: string,
    amap: AmapClient,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    const existing = coordinateCalibrations.get(file);
    if (existing !== undefined) return consumeCalibration(file, existing, signal);
    const controller = new AbortController();
    amap = amap.withSignal(controller.signal);
    const task = (async () => {
      let status: "ready" | "unavailable" = "unavailable";
      try {
        const plan = JSON.parse(raw) as PlanJson;
        if (unresolvedCoordinateCount(plan) === 0) {
          status = "ready";
          return;
        }
        const corrected = await resolvePlanCoordinates(plan, async (query, near, context) => {
          if (!context.city && !context.poiId) return null;
          const pois = context.city ? await amap.poiSearchInCity(query, context.city, 25) : await amap.poiSearch(query, near, 50_000);
          return selectCalibrationPoi(pois, query, near, context);
        }, { signal: controller.signal });
        controller.signal.throwIfAborted();
        if (corrected.resolved === 0) return;
        // 后台任务期间行程可能被编辑：只有文件仍是本次读取的内容时才写回。
        const snapshot = await updateSavedItinerary(rootDir, String(plan.title), async (current) => {
          controller.signal.throwIfAborted();
          if (JSON.stringify(current) !== JSON.stringify(parseItinerary(plan))) throw new Error("校准期间行程已更新");
          Object.assign(current, corrected.plan);
        });
        await syncEditedSnapshot(snapshot);
        status = unresolvedCoordinateCount(corrected.plan) === 0 ? "ready" : "unavailable";
      } catch {
        // 高德配额/网络失败时保留原坐标，地图仍可正常使用
      } finally {
        // 失败也是一次明确结果；否则接口会永久返回 pending，前端无法结束等待。
        if (!controller.signal.aborted) coordinateCalibrationResults.set(file, { raw, status, at: Date.now() });
      }
    })();
    const entry = { promise: task, controller, consumers: 0 };
    coordinateCalibrations.set(file, entry);
    backgroundTasks.add(task);
    void task.then(
      () => {
        if (coordinateCalibrations.get(file) === entry) coordinateCalibrations.delete(file);
        backgroundTasks.delete(task);
      },
      () => {
        if (coordinateCalibrations.get(file) === entry) coordinateCalibrations.delete(file);
        backgroundTasks.delete(task);
      },
    );
    return consumeCalibration(file, entry, signal);
  }
  // 摘要走被压缩会话自己的 Provider：后台会话触发压缩时不能借当前选中会话的模型
  const summarize = (session: Session, messages: readonly Message[]) => summarizeContext(sessionProvider(session), session, messages, undefined, executionInputLimit(config));
  const sessionService = new SessionService(store);

  // 启动时恢复最近更新的已落盘会话：否则每次重启当前位都是全新空白会话，
  // 用户切走后它就成了"打不开也删不掉"的空会话幽灵（从未落盘，无法恢复）
  const latestMeta = (await store.list())[0];
  let currentSession = latestMeta === undefined ? new Session() : ((await store.load(latestMeta.id)) ?? new Session());
  // 前端页面按 mtime 热读：否则改完 index.html 还得重启服务，页面一直用启动那一刻的旧版本
  const indexPath = join(import.meta.dirname, "index.html");
  let indexHtml = await readFile(indexPath, "utf8");
  let indexMtimeMs = (await stat(indexPath)).mtimeMs;

  /** 页面最新内容：文件没改就复用缓存，改了立即生效 */
  async function currentIndexPage(): Promise<string> {
    const mtimeMs = (await stat(indexPath).catch(() => null))?.mtimeMs ?? 0;
    if (mtimeMs !== indexMtimeMs) {
      indexHtml = await readFile(indexPath, "utf8");
      indexMtimeMs = mtimeMs;
    }
    return indexHtml;
  }

  // 每个会话独立的 SSE 输出流：多会话可并行执行，切换查看不打断后台任务
  const streams = new Map<string, (event: Record<string, unknown>) => void>();
  const pendingPermissions = new Map<number, { sessionId: string; tool: string; commandKey: string; resolve: (allowed: boolean) => void }>();
  const pendingBudgets = new Map<number, { sessionId: string; resolve: (decision: BudgetExhaustedDecision) => void }>();
  /** 会话级审批记忆（总是允许的工具 / bash 命令前缀）——策略见 service/permission-policy */
  const permissionMemories = new Map<string, PermissionMemory>();
  /** 信任会话（仅内存，不持久化）：本会话内所有确认直接放行 */
  const trustedSessions = new Set<string>();
  let permissionCounter = 0;
  let budgetCounter = 0;
  /** 已注册的会话集合：模式切换重建 Runtime 时全部重新注册，后台任务不丢 */
  const registeredSessions = new Set<string>();

  async function syncEditedSnapshot(snapshot: ItinerarySnapshot): Promise<void> {
    const ids = new Set([...registeredSessions, ...(await store.list()).map((meta) => meta.id)]);
    for (const id of ids) {
      const session = runtime.getAgent(id)?.session ?? await store.load(id);
      if (session === null || session === undefined) continue;
      if (session.travelState?.itinerary?.title !== snapshot.itinerary.title && session.travelState?.brief?.title !== snapshot.itinerary.title) continue;
      session.setTravelState(updateTravelStateFromSnapshot(session.travelState, snapshot));
      await store.save(session);
    }
  }

  function buildRuntimeOptions(): AgentRuntimeOptions {
    const write = (sessionId: string, event: Record<string, unknown>) => {
      streams.get(sessionId)?.(event);
    };
    return {
      summarize,
      maxPromptTokens: executionInputLimit(config),
      createBudget: (session) => createExecutionBudget(session, config, resolvePricing(config, profiles.find((p) => p.id === (session.modelProfile ?? defaultProfileId)))),
      onRequestContext: (sessionId, metrics) => write(sessionId, { type: "context", ...metrics }),
      archive: (session, epoch) => store.archive(session, epoch),
      // 工具轮次按行程需求动态给：7 天游的搜索+口碑+餐饮+逐日保存+校验远超默认 30 轮；
      // 需求单还没落盘的首轮按会话文本里的天数估算
      maxToolRounds: options.maxToolRounds ?? (async (session, input) => {
        const text = `${session.title}\n${input}`;
        return toolRoundsForBrief(await briefForSessionTitle(rootDir, text), FALLBACK_TOOL_ROUNDS, text);
      }),
      onToolBudgetExhausted: (sessionId, assessment) =>
        requestToolBudgetDecision(sessionId, assessment),
      rootDir,
      onCheckpoint: (sessionId) => {
        const agent = runtime.getAgent(sessionId);
        if (agent === undefined) return;
        return sessionService.persist(agent.session);
      },
      onEvent: (sessionId, event) => {
        const visitSourceWarning = event.name === "get_place_visit_info" && event.output?.split("\n").find((line) => /参观信息搜索失败|开放信息查询受阻/.test(line));
        write(sessionId, { type: event.type, agent_role: event.agent_role, name: event.name, arguments: event.arguments, error: event.error, output: visitSourceWarning || event.output?.slice(0, 200) });
        if (event.type === "tool_end" && event.name === "save_itinerary") {
          const session = runtime.getAgent(sessionId)?.session;
          const plan = session && sessionPlan(session);
          if (plan) write(sessionId, { type: "plan_update", plan });
        }
      },
      onPermission: (sessionId, request) => requestPermission(sessionId, request),
      onTurnStart: (sessionId) => {
        // 链式轮次（steer 续排/排队）开始时通知前端开新卡片
        write(sessionId, { type: "turn_start" });
      },
      onTextDelta: (sessionId, delta) => {
        write(sessionId, { type: "delta", text: delta });
      },
      onCompact: (sessionId, info) => {
        write(sessionId, { type: "compact", text: `♻️ 上下文压缩: 第 ${info.epoch} 纪元，移除 ${info.removedMessages} 条消息` });
      },
      onTurnEnd: (sessionId, reply) => {
        const agent = runtime.getAgent(sessionId);
        if (agent !== undefined) {
          // reply 携带最终持久化的文本，前端用它校准流式预览。
          write(sessionId, { type: "reply", text: reply });
          write(sessionId, { type: "usage", text: sessionUsage(agent.session).usageText });
          void sessionService.persist(agent.session);
        }
      },
      onTurnAborted: (sessionId) => {
        write(sessionId, { type: "aborted", text: "已中断当前轮，会话状态已保留" });
      },
      onTurnError: (sessionId, error) => {
        const reason = describeTurnError(error);
        const reply = `本轮执行中断。原因是 ${reason}\n\n可以先查看当前已保存的结果，再重新发送请求。`;
        const agent = runtime.getAgent(sessionId);
        if (agent) {
          agent.session.add("assistant", reply);
          void sessionService.persist(agent.session).catch(() => {});
        }
        write(sessionId, { type: "reply", text: reply });
        write(sessionId, { type: "error", message: reason });
      },
    };
  }

  const runtime = new AgentRuntime(buildRuntimeOptions());
  registerSessionAgent(currentSession);

  function newSession(): void {
    currentSession = new Session();
    registerSessionAgent(currentSession);
  }

  function permissionMemoryFor(sessionId: string): PermissionMemory {
    let memory = permissionMemories.get(sessionId);
    if (memory === undefined) {
      memory = createPermissionMemory();
      permissionMemories.set(sessionId, memory);
    }
    return memory;
  }

  function requestPermission(sessionId: string, request: { tool: string; message: string; arguments?: string }): Promise<boolean> {
    const decision = decidePermission({
      toolName: request.tool,
      tool: registry.get(request.tool),
      arguments: request.arguments,
      mode: approvalModeOf(sessionId),
      memory: permissionMemoryFor(sessionId),
    });
    if (decision.kind === "allow") return Promise.resolve(true);

    return new Promise((resolve) => {
      const id = (permissionCounter += 1);
      // 2 分钟无响应默认拒绝；应答时清除定时器，避免悬挂计时器
      const timer = setTimeout(() => {
        if (pendingPermissions.get(id) !== undefined) {
          pendingPermissions.delete(id);
          resolve(false);
        }
      }, 120_000);
      pendingPermissions.set(id, {
        sessionId,
        tool: request.tool,
        commandKey: decision.commandKey,
        resolve: (allowed) => {
          clearTimeout(timer);
          resolve(allowed);
        },
      });
      streams.get(sessionId)?.({
        type: "permission",
        id,
        sessionId,
        tool: request.tool,
        message: request.message,
        canAlways: decision.canAlways,
        ...(decision.commandKey === "" ? {} : { commandKey: decision.commandKey }),
      });
    });
  }

  /**
   * 工具预算耗尽：把质量报告和可修复性分析推给前端，暂停本轮直到用户选择。
   * 达到硬上限或不支持交互时直接收尾，不伪造“继续”授权。
   */
  function requestToolBudgetDecision(
    sessionId: string,
    assessment: ToolBudgetAssessment,
  ): Promise<BudgetExhaustedDecision> {
    if (!assessment.canContinue) {
      streams.get(sessionId)?.({
        type: "budget",
        text: `${assessment.explanation} 已达到 ${assessment.ceiling} 轮硬上限，将按当前结果交付。`,
      });
      return Promise.resolve({ continue: false });
    }
    return new Promise((resolve) => {
      const id = (budgetCounter += 1);
      // 5 分钟无响应默认停止，避免后台会话永久挂起；续期是额外成本，需明确授权
      const timer = setTimeout(() => {
        if (pendingBudgets.delete(id)) {
          streams.get(sessionId)?.({
            type: "budget",
            text: "等待追加轮次授权超时，已按当前结果交付。",
          });
          resolve({ continue: false });
        }
      }, 300_000);
      pendingBudgets.set(id, {
        sessionId,
        resolve: (decision) => {
          clearTimeout(timer);
          resolve(decision);
        },
      });
      streams.get(sessionId)?.({
        type: "budget_request",
        id,
        sessionId,
        assessment,
      });
    });
  }

  /** 会话当前生效的审批模式：trust（内存）> 会话持久值 > 全局默认 edits */
  function approvalModeOf(sessionId: string): ApprovalMode {
    const session = runtime.getAgent(sessionId)?.session;
    if (session === undefined) return trustedSessions.has(sessionId) ? "trust" : "edits";
    return permissionModeOf(session, trustedSessions.has(sessionId));
  }

  async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(chunk as Buffer);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
  }

  /** 原始字节 body（档案文件上传用），带大小上限防误传大文件 */
  async function readRawBody(request: IncomingMessage, limitBytes = 8 * 1024 * 1024): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of request) {
      total += (chunk as Buffer).length;
      if (total > limitBytes) throw new Error("文件超过 8MB 上限");
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks);
  }

  function stateJson(res: ServerResponse, body: unknown): void {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(body));
  }

  const server = createServer(async (req, res) => {
    try {
      await route(req, res);
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(error instanceof ToolValidationError ? 400 : 500, { "Content-Type": "application/json; charset=utf-8" });
      }
      res.end(JSON.stringify(toolErrorPayload(error)));
    }
  });

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://localhost`);
    // 直接双击打开 index.html（file://）时也能连上：放开 CORS
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    // 禁缓存：否则浏览器可能一直用旧版页面（曾导致地图功能上线后用户仍看到旧页面）
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if ((req.method === "GET" || req.method === "HEAD") && (url.pathname === "/" || url.pathname === "/index.html")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(req.method === "HEAD" ? undefined : await currentIndexPage());
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/auth/me") {
      stateJson(res, {
        authEnabled: false,
        authenticated: true,
        user: {
          id: "local",
          email: "",
          displayName: "本地旅行者",
          createdAt: 0,
        },
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/state") {
      stateJson(res, {
        id: currentSession.id,
        plan: sessionPlan(currentSession),
        provider: provider.name,
        tools: registry.size,
        title: currentSession.title,
        busy: streams.has(currentSession.id),
        travelMode,
        travelAgentMode: config.travelAgentMode ?? "dual",
        agentExecutions: currentSession.agentExecutions,
        modelProfile: currentSession.modelProfile ?? defaultProfileId ?? null,
        workspace: workspaceOf(currentSession),
        approvalMode: approvalModeOf(currentSession.id),
        ...sessionUsage(currentSession),
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/approval") {
      const body = await readJsonBody(req);
      const mode = body.mode;
      if (mode !== "ask" && mode !== "edits" && mode !== "trust") {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "mode 只能是 ask / edits / trust" }));
        return;
      }
      if (mode === "trust") {
        trustedSessions.add(currentSession.id);
      } else {
        trustedSessions.delete(currentSession.id);
        currentSession.setApprovalMode(mode);
        await sessionService.persist(currentSession);
      }
      stateJson(res, { approvalMode: approvalModeOf(currentSession.id) });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/workspace") {
      const body = await readJsonBody(req);
      const rawPath = typeof body.path === "string" ? body.path.trim() : "";
      if (rawPath === "") {
        // 空路径 = 恢复默认工作区
        currentSession.setWorkspace(undefined);
        registerSessionAgent(currentSession);
        await sessionService.persist(currentSession);
        stateJson(res, { workspace: workspaceOf(currentSession) });
        return;
      }
      const resolved = resolveUserPath(rawPath);
      let info;
      try {
        info = await stat(resolved);
      } catch {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: `目录不存在: ${resolved}` }));
        return;
      }
      if (!info.isDirectory()) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: `不是目录: ${resolved}` }));
        return;
      }
      currentSession.setWorkspace(resolved);
      registerSessionAgent(currentSession);
      await sessionService.persist(currentSession);
      stateJson(res, { workspace: workspaceOf(currentSession) });
      return;
    }
    // 工作区文件夹浏览器：列出子目录（只读；只列目录不列文件），默认从主目录开始
    if (req.method === "GET" && url.pathname === "/api/fs/dirs") {
      const raw = (url.searchParams.get("path") ?? "").trim();
      const target = raw === "" ? homedir() : resolveUserPath(raw);
      try {
        const info = await stat(target);
        if (!info.isDirectory()) {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: `不是文件夹：${target}` }));
          return;
        }
        const parent = dirname(target);
        stateJson(res, {
          path: target,
          parent: parent === target ? null : parent, // 根目录没有上级
          home: homedir(),
          root: parse(target).root,
          dirs: await listSubdirs(target),
        });
      } catch {
        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: `文件夹不存在或没有权限：${target}` }));
      }
      return;
    }
    // ===== 旅行者档案：列表 / 导入（上传填好的表单解析）/ 保存 / 删除 =====
    if (req.method === "GET" && url.pathname === "/api/profiles") {
      const profiles = await listProfiles(rootDir);
      stateJson(res, {
        profiles: profiles.map((profile) => ({
          id: profile.id,
          name: profile.name,
          summary: profileSummary(profile),
          updatedAt: profile.updatedAt,
        })),
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/profiles/detail") {
      const id = (url.searchParams.get("id") ?? "").trim();
      const profile = id === "" ? null : (await listProfiles(rootDir)).find((entry) => entry.id === id) ?? null;
      if (profile === null) {
        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "未找到该档案" }));
        return;
      }
      stateJson(res, { profile });
      return;
    }
    // 导入：上传填好的档案文件（原始字节）；只解析不落盘，前端确认后再 save
    if (req.method === "POST" && url.pathname === "/api/profiles/import") {
      const fileName = (url.searchParams.get("name") ?? "").trim();
      if (fileName === "") {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "缺少文件名（?name=xxx.docx）" }));
        return;
      }
      try {
        const parsed = parseProfileDocument(fileName, await readRawBody(req));
        stateJson(res, { file: fileName, ...parsed });
      } catch (error) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/profiles/save") {
      const body = await readJsonBody(req);
      const fields: Partial<Record<ProfileFieldId, string>> = {};
      if (typeof body.fields === "object" && body.fields !== null) {
        for (const [key, value] of Object.entries(body.fields)) {
          if (typeof value === "string" && value.trim() !== "") fields[key as ProfileFieldId] = value;
        }
      }
      const source =
        typeof body.source === "object" && body.source !== null
          ? {
              ...(typeof (body.source as Record<string, unknown>).file === "string"
                ? { file: (body.source as Record<string, unknown>).file as string }
                : {}),
              ...(typeof (body.source as Record<string, unknown>).rawText === "string"
                ? { rawText: (body.source as Record<string, unknown>).rawText as string, importedAt: Date.now() }
                : {}),
            }
          : undefined;
      try {
        const profile = await saveProfile(rootDir, {
          ...(typeof body.id === "string" && body.id !== "" ? { id: body.id } : {}),
          name: typeof body.name === "string" ? body.name : "",
          fields,
          ...(source !== undefined ? { source } : {}),
        });
        stateJson(res, { ok: true, profile: { id: profile.id, name: profile.name, summary: profileSummary(profile) } });
      } catch (error) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/profiles/delete") {
      const body = await readJsonBody(req);
      const id = typeof body.id === "string" ? body.id : "";
      if (id === "") {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "缺少档案 id" }));
        return;
      }
      stateJson(res, { deleted: await deleteProfile(rootDir, id) });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/models") {
      stateJson(res, {
        profiles: maskedProfiles(),
        defaultProfile: defaultProfileId ?? null,
        current: currentSession.modelProfile ?? defaultProfileId ?? null,
      });
      return;
    }
    // 行程地图：列出已保存行程 + 读取单份行程
    if (req.method === "GET" && url.pathname === "/api/plans") {
      const plans: Array<{
        title: string;
        days: number;
        file: string;
        updatedAt?: number;
        quality?: { status: string; score: number } | null;
      }> = [];
      try {
        const names = await readdir(join(rootDir, "plans"));
        for (const name of names.filter((n) => n.endsWith(".json") && !n.endsWith(".quality.json")).sort()) {
          try {
            const data = JSON.parse(await readFile(join(rootDir, "plans", name), "utf8")) as {
              title?: string;
              days?: unknown[];
            };
            // 质量报告与更新时间用于核验"模型声称的改动"是否真的落盘
            let updatedAt: number | undefined;
            try {
              updatedAt = (await stat(join(rootDir, "plans", name))).mtimeMs;
            } catch {
              updatedAt = undefined;
            }
            let quality: { status: string; score: number } | null = null;
            try {
              const { plan, evidence } = await loadItineraryQualityInputs(rootDir, parseItinerary(data));
              const parsed = bindItineraryEvidence(plan, evidence);
              const signature = qualitySourceSignature(parsed);
              const memory = qualityCache.get(name);
              quality = memory?.signature === signature ? memory.quality : null;
              if (quality === null) try {
                const raw = JSON.parse(
                  await readFile(join(rootDir, "plans", name.replace(/\.json$/, ".quality.json")), "utf8"),
                ) as { status?: string; score?: number; score_version?: string; source_signature?: string };
                if (raw.score_version === QUALITY_SCORING_VERSION && raw.source_signature === signature && typeof raw.status === "string" && typeof raw.score === "number") {
                  quality = { status: raw.status, score: raw.score };
                }
              } catch {
                quality = null;
              }
              if (quality === null) {
                try { const fresh = validateItinerary(parsed); quality = { status: fresh.status, score: fresh.score }; } catch { /* 损坏的旧行程保留无报告状态。 */ }
              }
              if (quality !== null) {
                qualityCache.set(name, { signature, quality });
                if (qualityCache.size > 200) qualityCache.delete(qualityCache.keys().next().value!);
              }
            } catch {
              // 结构不兼容的旧行程仍显示在列表中，供用户查看或删除。
            }
            plans.push({ title: data.title ?? name, days: data.days?.length ?? 0, file: name, updatedAt, quality });
          } catch {
            // 跳过损坏的 JSON
          }
        }
      } catch {
        // plans 目录不存在 = 没有已保存行程
      }
      stateJson(res, { plans });
      return;
    }
    // POI 照片：按地点名+坐标查高德 POI 图片（地图弹窗按需加载；结果落盘缓存，避免重复消耗配额）
    if (req.method === "GET" && url.pathname === "/api/poi-photos") {
      const name = (url.searchParams.get("name") ?? "").trim();
      const latitude = Number(url.searchParams.get("lat"));
      const longitude = Number(url.searchParams.get("lng"));
      const amap = getAmapClient();
      if (amap === undefined) {
        stateJson(res, { available: false, photos: [] });
        return;
      }
      if (name === "" || !Number.isFinite(latitude) || !Number.isFinite(longitude)) {
        stateJson(res, { available: true, photos: [] });
        return;
      }
      // 同一点位（约百米网格）复用缓存；名称变化重新查询（缓存内部带版本号，见 PhotoCache）
      const cacheKey = `${name}|${latitude.toFixed(3)},${longitude.toFixed(3)}`;
      const cached = photoCache.get(cacheKey);
      if (cached !== undefined) {
        stateJson(res, { available: true, photos: cached });
        return;
      }
      try {
        const photos = await pacedPhotoQuery(cacheKey, () => amap.poiPhotos(name, { latitude, longitude }));
        photoCache.set(cacheKey, photos);
        void photoCache.persist();
        stateJson(res, { available: true, photos });
      } catch {
        // 高德失败/限流：不写入缓存，标记可重试（前端不缓存空结果，稍后再试）
        stateJson(res, { available: true, photos: [], retryable: true });
      }
      return;
    }
    // 路线与行程快照绑定；断开连接会取消上游排队、网络请求和坐标校准。
    if (req.method === "GET" && url.pathname.startsWith("/api/plans/") && url.pathname.endsWith("/routes")) {
      const title = decodeURIComponent(url.pathname.slice("/api/plans/".length, -"/routes".length));
      const safe = title.replace(/[^\p{Script=Han}a-zA-Z0-9-_ ]/gu, "").trim().replace(/\s+/g, "-");
      const file = join(rootDir, "plans", `${safe}.json`);
      const rawDay = url.searchParams.get("day");
      const requestedDay = rawDay === null ? null : Number(rawDay);
      if (requestedDay !== null && (!Number.isInteger(requestedDay) || requestedDay < 1)) {
        res.writeHead(400); res.end(JSON.stringify({ error: "day 必须是正整数" })); return;
      }
      const controller = new AbortController();
      const disconnect = () => { if (!res.writableEnded) controller.abort(); };
      res.once("close", disconnect);
      try {
        const amap = getAmapClient();
        let raw = await readFile(file, "utf8");
        const expected = url.searchParams.get("version");
        if (expected !== null && expected !== planRouteVersion(raw)) {
          res.writeHead(409); res.end(JSON.stringify({ error: "行程已更新，请重新加载" })); return;
        }
        const initialPlan = JSON.parse(raw) as PlanJson;
        const previous = coordinateCalibrationResults.get(file);
        if (amap && unresolvedCoordinateCount(initialPlan) > 0 && (previous?.raw !== raw || Date.now() - previous.at >= 10 * 60_000)) {
          await calibratePlanCoordinates(file, raw, amap, controller.signal);
          raw = await readFile(file, "utf8");
        }
        controller.signal.throwIfAborted();
        const version = planRouteVersion(raw);
        if (expected !== null && expected !== version) {
          res.writeHead(409); res.end(JSON.stringify({ error: "行程已更新，请重新加载", version })); return;
        }
        const plan = JSON.parse(raw) as MapPlan;
        if (!Array.isArray(plan.days)) throw new Error("行程 days 无效");
        if (requestedDay !== null && requestedDay > plan.days.length) {
          res.writeHead(404); res.end(JSON.stringify({ error: `行程「${title}」没有第 ${requestedDay} 天` })); return;
        }
        const evidence = new TravelEvidenceStore(rootDir);
        await evidence.load();
        const retryRaw = url.searchParams.get("retry_legs");
        let onlyLegs: Set<number> | undefined;
        if (retryRaw !== null) {
          const indices = retryRaw === "" ? [] : retryRaw.split(",").map(Number);
          if (requestedDay === null || indices.some((i) => !Number.isInteger(i) || i < 0 || i >= mapLegCount(plan, requestedDay))) {
            res.writeHead(400); res.end(JSON.stringify({ error: "retry_legs 必须是指定日期的路段下标" })); return;
          }
          onlyLegs = new Set(indices);
        }
        const numbers = requestedDay === null ? plan.days.map((_, i) => i + 1) : [requestedDay];
        const days = [];
        for (const number of numbers) days.push(await planRoutes.day(plan, number, amap, evidence, controller.signal, onlyLegs));
        controller.signal.throwIfAborted();
        await routeCache.persist();
        controller.signal.throwIfAborted();
        if (planRouteVersion(await readFile(file, "utf8")) !== version) {
          res.writeHead(409); res.end(JSON.stringify({ error: "路线计算期间行程已更新，请重新加载" })); return;
        }
        stateJson(res, { available: true, version, days,
          coordinateCalibration: unresolvedCoordinateCount(plan as PlanJson) === 0 ? "ready" : "unavailable",
        });
      } catch (error) {
        if (!controller.signal.aborted) {
          const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
          res.writeHead(missing ? 404 : 500, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: missing ? `未找到行程「${title}」` : "行程路线读取失败，请检查行程文件或稍后重试" }));
        }
      } finally { res.removeListener("close", disconnect); }
      return;
    }
    // 行程条目编辑：附近推荐（高德 POI；服务端缓存 10 分钟，编辑面板反复打开不重复消耗配额）
    if (req.method === "GET" && url.pathname.startsWith("/api/plans/") && url.pathname.endsWith("/suggest")) {
      const title = decodeURIComponent(url.pathname.slice("/api/plans/".length, -"/suggest".length));
      const dayNo = Number(url.searchParams.get("day"));
      const itemId = (url.searchParams.get("item_id") ?? "").trim();
      if (!Number.isInteger(dayNo) || dayNo < 1 || itemId === "") {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "缺少 day / item_id" }));
        return;
      }
      try {
        stateJson(res, await suggestPlanOptions(rootDir, title, dayNo, itemId));
      } catch (error) {
        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      }
      return;
    }
    // 行程条目编辑：替换 / 调换顺序 / 删除（写回 JSON 并重生成 Markdown 与质量报告）
    if (req.method === "POST" && url.pathname === "/api/plans/edit") {
      const body = await readJsonBody(req);
      try {
        let snapshot: ItinerarySnapshot | undefined;
        let executionState: ToolExecutionState | undefined;
        const operationId = typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"] : undefined;
        const result = await applyPlanEdit(rootDir, body, { workspace: rootDir, operationId, onExecution: (value) => { executionState = value; }, onItinerary: (value) => { snapshot = value; } });
        if (snapshot !== undefined) await syncEditedSnapshot(snapshot);
        stateJson(res, { ok: true, ...result, execution_state: executionState });
      } catch (error) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(toolErrorPayload(error)));
      }
      return;
    }
    // 删除行程：连同 Markdown 与质量报告一起清理（前端二次确认后调用）
    if (req.method === "POST" && url.pathname === "/api/plans/delete") {
      const body = await readJsonBody(req);
      const title = typeof body.title === "string" ? body.title.trim() : "";
      if (title === "") {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "缺少行程标题" }));
        return;
      }
      const safe = title.replace(/[^\p{Script=Han}a-zA-Z0-9-_ ]/gu, "").trim().replace(/\s+/g, "-");
      const base = join(rootDir, "plans", safe);
      let deleted = 0;
      for (const file of [`${base}.json`, `${base}.md`, `${base}.quality.json`, `${base}.quality.md`]) {
        try {
          await unlink(file);
          deleted += 1;
        } catch {
          // 单个文件缺失不影响其余清理
        }
      }
      stateJson(res, { deleted, found: deleted > 0 });
      return;
    }
    if (req.method === "GET" && url.pathname.startsWith("/api/plans/")) {
      const title = decodeURIComponent(url.pathname.slice("/api/plans/".length));
      const safe = title.replace(/[^\p{Script=Han}a-zA-Z0-9-_ ]/gu, "").trim().replace(/\s+/g, "-");
      try {
        const file = join(rootDir, "plans", `${safe}.json`);
        const raw = await readFile(file, "utf8");
        const plan = JSON.parse(raw) as PlanJson;
        // 明细始终按当前行程与需求单本地重算，不用旧质量文件冒充当前问题。
        let quality = null;
        let checkedPlan;
        try {
          ({ itinerary: checkedPlan, report: quality } = await inspectSavedItinerary(rootDir, parseItinerary(plan)));
        } catch { /* 兼容旧行程：仍可查看，但明确标注质量检查不可用。 */ }
        // 模型写入的坐标常是估算值，但校准不能阻塞首屏：
        // 先把本地数据交给地图，高德 POI 校准在后台完成后写回文件。
        const amap = getAmapClient();
        const unresolved = unresolvedCoordinateCount(plan);
        const previous = coordinateCalibrationResults.get(file);
        const knownStatus = previous?.raw === raw && Date.now() - previous.at < 10 * 60_000 ? previous.status : null;
        stateJson(res, {
          ...plan,
          required_visit_goals: checkedPlan?.required_visit_goals,
          planning_layers: checkedPlan?.planning_layers,
          outline: checkedPlan?.outline ?? plan.outline,
          quality,
          routeVersion: planRouteVersion(raw),
          days: (checkedPlan?.days ?? plan.days)?.map((day) => ({ ...day, items: day.items?.map((item) => {
            const location = item.location;
            if (location?.latitude === undefined || location.longitude === undefined) return item;
            return { ...item, display_location: { ...location, ...convertPoint({ latitude: location.latitude, longitude: location.longitude, crs: location.crs ?? (location.source === "osm" ? "wgs84" : "gcj02") }, "gcj02") } };
          }) })),
          coordinateCalibration:
            amap === undefined
              ? "unavailable"
              : unresolved === 0
                ? "ready"
                : knownStatus ?? "pending",
        });
      } catch {
        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: `未找到行程「${title}」` }));
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/models") {
      const body = await readJsonBody(req);
      const name = typeof body.name === "string" ? body.name.trim() : "";
      const kind = body.provider === "deepseek" || body.provider === "openai" || body.provider === "mock"
        ? body.provider
        : undefined;
      if (name === "" || kind === undefined) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "需要名称和 provider（deepseek/openai/mock）" }));
        return;
      }
      const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
      const baseUrl = typeof body.baseUrl === "string" ? body.baseUrl.trim() : "";
      const model = typeof body.model === "string" ? body.model.trim() : "";
      const existing = profiles.find((p) => p.id === (typeof body.id === "string" ? body.id : ""));
      const priceField = (key: "priceIn" | "priceCacheIn" | "priceOut") => {
        if (!Object.hasOwn(body, key)) return existing?.[key];
        const value = typeof body[key] === "string" ? body[key].trim() : "";
        return value === "" ? undefined : value;
      };
      // 更新时留空 = 保留旧值（前端编辑表单不回传打码 Key）
      const merged: ModelProfile = {
        id: existing?.id ?? newProfileId(profiles),
        name,
        provider: kind,
        apiKey: apiKey !== "" ? apiKey : existing?.apiKey,
        baseUrl: baseUrl !== "" ? baseUrl : existing?.baseUrl,
        model: model !== "" ? model : existing?.model,
        priceIn: priceField("priceIn"),
        priceCacheIn: priceField("priceCacheIn"),
        priceOut: priceField("priceOut"),
      };
      if (merged.provider !== "mock" && (merged.apiKey === undefined || merged.apiKey === "")) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "API Key 不能为空" }));
        return;
      }

      profiles = existing === undefined ? [...profiles, merged] : profiles.map((p) => (p.id === merged.id ? merged : p));
      if (defaultProfileId === undefined) defaultProfileId = merged.id;
      await profileStore.save({ profiles, defaultProfile: defaultProfileId });
      providerCache.clear();
      registerSessionAgent(currentSession);
      stateJson(res, { profiles: maskedProfiles(), defaultProfile: defaultProfileId ?? null, current: currentSession.modelProfile ?? defaultProfileId ?? null });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/models/delete") {
      const body = await readJsonBody(req);
      const id = typeof body.id === "string" ? body.id : "";
      if (id === "") {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "缺少模型 id" }));
        return;
      }
      if ((currentSession.modelProfile ?? defaultProfileId) === id) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "当前会话正在使用该模型，请先切换到其他模型再删除" }));
        return;
      }
      const deleted = profiles.some((p) => p.id === id);
      profiles = profiles.filter((p) => p.id !== id);
      if (defaultProfileId === id) defaultProfileId = profiles[0]?.id;
      await profileStore.save({ profiles, defaultProfile: defaultProfileId });
      providerCache.clear();
      stateJson(res, { deleted, profiles: maskedProfiles(), defaultProfile: defaultProfileId ?? null });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/models/select") {
      const body = await readJsonBody(req);
      const id = typeof body.id === "string" ? body.id : "";
      if (profiles.find((p) => p.id === id) === undefined) {
        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "未找到该模型配置" }));
        return;
      }
      currentSession.setModelProfile(id);
      registerSessionAgent(currentSession);
      await sessionService.persist(currentSession);
      stateJson(res, { current: id });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/mode") {
      const body = await readJsonBody(req);
      if (body.travel !== true) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Web 工作台为旅行规划入口" }));
        return;
      }
      stateJson(res, { travelMode });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/history") {
      stateJson(res, {
        title: currentSession.title,
        messages: currentSession.history,
        ...sessionUsage(currentSession),
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/sessions") {
      const persisted = await store.list();
      // 执行中/尚未落盘的会话（新建还没完成第一轮）也进列表：
      // 否则后台任务在侧栏不可见，违背多任务并行的初衷
      const persistedIds = new Set(persisted.map((meta) => meta.id));
      const live = [...registeredSessions]
        .filter((id) => !persistedIds.has(id))
        .map((id) => runtime.getAgent(id)?.session)
        .filter((session): session is Session => session !== undefined)
        // 未落盘的空白草稿（重启时的当前位、新建后没发消息就切走）：不是当前会话时
        // 点击只会"切换会话失败"，还常被当成删不掉空会话 —— 不展示
        .filter(
          (session) =>
            session.history.length > 0 ||
            session.id === currentSession.id ||
            runtime.hasActiveTurn(session.id) ||
            streams.has(session.id),
        )
        .map((session) => ({
          id: session.id,
          messageCount: session.history.length,
          updatedAt: Date.now(),
          preview: "",
          title: session.title,
          epoch: session.epoch,
          current: session.id === currentSession.id,
          running: streams.has(session.id),
        }));
      stateJson(res, {
        currentId: currentSession.id,
        currentTitle: currentSession.title,
        currentRunning: streams.has(currentSession.id),
        sessions: [...live, ...persisted.map((meta) => ({
          ...meta,
          current: meta.id === currentSession.id,
          running: streams.has(meta.id),
        }))],
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/new") {
      newSession();
      stateJson(res, { title: currentSession.title, id: currentSession.id });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/resume") {
      const body = await readJsonBody(req);
      if (typeof body.id !== "string" || body.id === "") {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "缺少会话 id" }));
        return;
      }
      const runningAgent = runtime.getAgent(body.id);
      if (streams.has(body.id) && runningAgent !== undefined) {
        currentSession = runningAgent.session;
        stateJson(res, {
          title: currentSession.title,
          id: currentSession.id,
          messages: currentSession.history,
          running: true,
          ...sessionUsage(currentSession),
        });
        return;
      }
      // 纯加载快速路径：切换不做压缩（压缩会调 LLM、耗时数秒，由运行时在轮次开始时处理）
      const loaded = await store.load(body.id);
      // 未落盘的内存草稿（新建后没发消息就切走）：同进程内直接切回来，而不是假装"未找到"
      const session = loaded ?? runtime.getAgent(body.id)?.session;
      if (session === undefined) {
        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: `未找到会话 ${body.id}` }));
        return;
      }
      currentSession = session;
      registerSessionAgent(currentSession);
      stateJson(res, {
        title: currentSession.title,
        id: currentSession.id,
        messages: currentSession.history,
        running: runtime.hasActiveTurn(currentSession.id),
        ...sessionUsage(currentSession),
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/permission") {
      const body = await readJsonBody(req);
      const id = typeof body.id === "number" ? body.id : -1;
      const allow = body.allowed === true || body.allowed === "always" || body.allowed === "always-command";
      const pending = pendingPermissions.get(id);
      pendingPermissions.delete(id);
      if (pending !== undefined) {
        if (body.allowed === "always" && registry.get(pending.tool)?.sessionAlwaysAllowed !== false) {
          permissionMemoryFor(pending.sessionId).alwaysTools.add(pending.tool);
        }
        if (body.allowed === "always-command" && pending.commandKey !== "") {
          permissionMemoryFor(pending.sessionId).bashKeys.add(pending.commandKey);
        }
        pending.resolve(allow);
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/budget") {
      const body = await readJsonBody(req);
      const id = typeof body.id === "number" ? body.id : -1;
      const pending = pendingBudgets.get(id);
      const action = body.action;
      if (pending === undefined || (action !== "continue" && action !== "stop")) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "无效或已处理的轮次授权请求" }));
        return;
      }
      pendingBudgets.delete(id);
      pending.resolve({
        continue: action === "continue",
        ...(action === "stop"
          ? {
              guidance:
                "用户选择按当前结果交付。请明确已保存版本、质量评分和未关闭的问题，" +
                "不要声称 strict 校验已经通过。",
            }
          : {}),
      });
      stateJson(res, { ok: true, action });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/queue") {
      const body = await readJsonBody(req);
      const message = typeof body.message === "string" ? body.message.trim() : "";
      if (message === "") {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "消息不能为空" }));
        return;
      }
      if (!streams.has(currentSession.id)) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "当前会话没有执行中的轮次，直接发送即可" }));
        return;
      }
      // 排到当前轮之后执行；输出继续走已打开的 SSE 流（waitForIdle 会等它结束）
      runtime.send(currentSession.id, message, "queue").catch(() => {});
      stateJson(res, { queued: true, note: "已排队，将在当前轮结束后执行" });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/stop") {
      const stopped = runtime.abortActiveTurn(currentSession.id);
      // 若本轮正停在“是否追加轮次”的选择上，也要解除等待，否则 /stop 会被预算门挂住
      for (const [id, pending] of pendingBudgets) {
        if (pending.sessionId !== currentSession.id) continue;
        pendingBudgets.delete(id);
        pending.resolve({
          continue: false,
          guidance: "用户已停止本轮。请简要说明当前已保存到哪一步和仍未关闭的问题，不要声称 strict 校验已通过。",
        });
      }
      stateJson(res, { stopped });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/rename") {
      const body = await readJsonBody(req);
      if (typeof body.title !== "string" || body.title.trim() === "") {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "标题不能为空" }));
        return;
      }
      try {
        currentSession.rename(body.title);
      } catch (error) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
        return;
      }
      // 执行中先不落盘，轮次结束的持久化会带上新标题
      if (!runtime.hasActiveTurn(currentSession.id)) {
        await sessionService.persist(currentSession);
      }
      stateJson(res, { title: currentSession.title });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/delete") {
      const body = await readJsonBody(req);
      const id = typeof body.id === "string" ? body.id : "";
      if (id === "") {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "缺少会话 id" }));
        return;
      }
      if (id === currentSession.id) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "不能删除当前会话，请先切换到其他会话" }));
        return;
      }
      if (runtime.hasActiveTurn(id)) {
        res.writeHead(409, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "该会话正在执行，稍后再删除" }));
        return;
      }
      const deleted = await store.delete(id);
      const archives = await store.deleteArchives(id);
      registeredSessions.delete(id);
      runtime.unregisterAgent(id);
      permissionMemories.delete(id);
      trustedSessions.delete(id);
      stateJson(res, { deleted, archives });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/chat") {
      const body = await readJsonBody(req);
      const message = typeof body.message === "string" ? body.message.trim() : "";
      if (message === "") {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "消息不能为空" }));
        return;
      }
      // 本会话有进行中的轮次 → steer 注入（与 CLI 一致），立即返回；
      // 其他会话在后台跑不影响：每个会话有自己独立的流
      if (streams.has(currentSession.id)) {
        const note = await runtime.send(currentSession.id, message, "steer").catch(() => STEERED_NOTE);
        stateJson(res, { steered: true, note });
        return;
      }

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      const turnSession = currentSession;
      streams.set(turnSession.id, (event) => res.write(`data: ${JSON.stringify(event)}\n\n`));
      try {
        await runtime.send(turnSession.id, message, "queue");
        // 等 steer 注入太晚而自动续排 / 显式排队的后续轮全部结束再关流。
        // 先让出一轮事件循环：链式任务此刻还在微任务队列里，未登记 activeTurns
        await new Promise((resolve) => setImmediate(resolve));
        while (runtime.hasActiveTurn(turnSession.id)) {
          await new Promise((resolve) => setTimeout(resolve, 120));
        }
      } catch {
        // Runtime 已发送失败回复或主动中断事件。
      } finally {
        streams.get(turnSession.id)?.({ type: "done" });
        streams.delete(turnSession.id);
        await sessionService.persist(turnSession).catch(() => {});
        res.end();
      }
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "not found" }));
  }

  const port = options.port ?? 3000;
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const actualPort = (server.address() as { port: number }).port;

  return {
    server,
    port: actualPort,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.closeAllConnections(); // 强制断开 keep-alive 连接，避免 close 悬挂
        server.close(() => resolve());
      });
      await Promise.allSettled(backgroundTasks);
    },
  };
}

/**
 * 本地账号网关。每个账号在 127.0.0.1 的随机端口上拥有一个独立的旧版单用户 Web 运行时，
 * 网关只负责认证、同源 Cookie 和请求转发。这样会话、模型、审批与工具预算天然按用户隔离，
 * 也避免把现有聊天/地图路由复制成两套。
 */
async function startAuthenticatedWebServer(options: WebServerOptions): Promise<RunningWebServer> {
  const rootDir = options.rootDir ?? join(import.meta.dirname, "..", "..");
  const config = {
    ...(await new ConfigStore(join(rootDir, ".minicode", "config.json")).load()),
    ...options.configOverrides,
  };
  const authStore = new AuthStore(join(rootDir, ".minicode", "users.db"));
  const contexts = new Map<string, Promise<RunningWebServer>>();
  const indexPath = join(import.meta.dirname, "index.html");
  let indexHtml = await readFile(indexPath, "utf8");
  let indexMtimeMs = (await stat(indexPath)).mtimeMs;

  async function currentIndexPage(): Promise<string> {
    const mtimeMs = (await stat(indexPath).catch(() => null))?.mtimeMs ?? 0;
    if (mtimeMs !== indexMtimeMs) {
      indexHtml = await readFile(indexPath, "utf8");
      indexMtimeMs = mtimeMs;
    }
    return indexHtml;
  }

  function contextFor(user: AuthUser): Promise<RunningWebServer> {
    const existing = contexts.get(user.id);
    if (existing !== undefined) return existing;
    const created = startSingleUserWebServer({
      rootDir: join(rootDir, ".minicode", "users", user.id),
      port: 0,
      auth: false,
      configOverrides: config,
      ...(options.providerOverride === undefined ? {} : { providerOverride: options.providerOverride }),
      ...(options.maxToolRounds === undefined ? {} : { maxToolRounds: options.maxToolRounds }),
    });
    contexts.set(user.id, created);
    void created.catch(() => {
      contexts.delete(user.id);
    });
    return created;
  }

  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const url = new URL(req.url ?? "/", "http://localhost");
    const token = parseCookie(req.headers.cookie, "minicode_session");

    try {
      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      if ((req.method === "GET" || req.method === "HEAD") && (url.pathname === "/" || url.pathname === "/index.html")) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(req.method === "HEAD" ? undefined : await currentIndexPage());
        return;
      }

      if (url.pathname === "/api/auth/register" && req.method === "POST") {
        const body = await readBody(req);
        const user = await authStore.register({
          email: body.email,
          password: body.password,
          displayName: body.displayName,
        });
        res.setHeader("Set-Cookie", authCookie(authStore.createSession(user.id)));
        writeJson(res, 201, { user });
        return;
      }

      if (url.pathname === "/api/auth/login" && req.method === "POST") {
        const body = await readBody(req);
        const user = await authStore.authenticate(body.email, body.password);
        res.setHeader("Set-Cookie", authCookie(authStore.createSession(user.id)));
        writeJson(res, 200, { user });
        return;
      }

      if (url.pathname === "/api/auth/logout" && req.method === "POST") {
        authStore.revokeSession(token);
        res.setHeader("Set-Cookie", clearedAuthCookie());
        writeJson(res, 200, { ok: true });
        return;
      }

      if (url.pathname === "/api/auth/me" && req.method === "GET") {
        const user = authStore.userForToken(token);
        writeJson(res, 200, { authEnabled: true, authenticated: user !== null, user });
        return;
      }

      if (url.pathname.startsWith("/api/auth/")) {
        writeJson(res, 404, { error: "not found" });
        return;
      }

      const user = authStore.userForToken(token);
      if (user === null) {
        writeJson(res, 401, { error: "请先登录后继续" });
        return;
      }

      // 文件系统浏览与自定义工作区是本地开发能力，不向注册用户暴露。
      if (url.pathname === "/api/workspace" || url.pathname === "/api/fs/dirs") {
        writeJson(res, 403, { error: "账号模式不开放工作区切换" });
        return;
      }

      const context = await contextFor(user);
      await proxyRequest(req, res, context.port);
    } catch (error) {
      if (res.headersSent) {
        res.end();
        return;
      }
      writeJson(
        res,
        error instanceof AuthError ? error.status : 500,
        { error: error instanceof Error ? error.message : String(error) },
      );
    }
  });

  const port = options.port ?? 3000;
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const actualPort = (server.address() as { port: number }).port;

  return {
    server,
    port: actualPort,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
      const running = await Promise.allSettled(contexts.values());
      await Promise.allSettled(
        running.flatMap((result) => (result.status === "fulfilled" ? [result.value.close()] : [])),
      );
      authStore.close();
    },
  };
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > 1024 * 1024) throw new AuthError(413, "请求内容过大");
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return JSON.parse(raw === "" ? "{}" : raw) as Record<string, unknown>;
}

function writeJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

function proxyRequest(request: IncomingMessage, response: ServerResponse, port: number): Promise<void> {
  return new Promise((resolve) => {
    const proxied = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path: request.url,
        method: request.method,
        headers: {
          ...request.headers,
          host: `127.0.0.1:${port}`,
        },
      },
      (proxiedResponse) => {
        const headers = Object.fromEntries(
          Object.entries(proxiedResponse.headers).filter(([name]) => !name.startsWith("access-control-")),
        );
        response.writeHead(proxiedResponse.statusCode ?? 502, headers);
        proxiedResponse.pipe(response);
        proxiedResponse.on("end", resolve);
      },
    );
    proxied.on("error", (error) => {
      if (!response.headersSent) writeJson(response, 502, { error: `用户运行时暂时不可用：${error.message}` });
      else response.end();
      resolve();
    });
    request.on("aborted", () => proxied.destroy());
    request.pipe(proxied);
  });
}

/** 支持 ~ 展开：手输 "~/Documents" 之类路径也能直接用 */
function resolveUserPath(raw: string): string {
  if (raw === "~") return homedir();
  if (raw.startsWith("~/")) return resolve(homedir(), raw.slice(2));
  return resolve(raw);
}

/** 目录浏览：列出子目录（含指向目录的符号链接；隐藏目录带标记排最后） */
async function listSubdirs(target: string): Promise<Array<{ name: string; path: string; hidden: boolean }>> {
  const entries = await readdir(target, { withFileTypes: true });
  const dirs = await Promise.all(
    entries.map(async (entry) => {
      if (!entry.isDirectory()) {
        if (!entry.isSymbolicLink()) return null;
        const ok = await stat(join(target, entry.name)).then(
          (info) => info.isDirectory(),
          () => false,
        );
        if (!ok) return null;
      }
      return { name: entry.name, path: join(target, entry.name), hidden: entry.name.startsWith(".") };
    }),
  );
  return dirs
    .filter((dir): dir is { name: string; path: string; hidden: boolean } => dir !== null)
    .sort((a, b) => Number(a.hidden) - Number(b.hidden) || a.name.localeCompare(b.name, "zh"));
}
