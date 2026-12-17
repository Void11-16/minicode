import { readFile, realpath } from "node:fs/promises";
import { resolve, relative, isAbsolute, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Session } from "../core/session.ts";
import type { ChatProvider } from "../llm/provider.ts";
import { ToolValidationError } from "../core/tool-error.ts";
import { createDefaultRegistry } from "../tools/all.ts";
import { ToolRegistry, type Tool } from "../tools/tool.ts";
import { planFileFor } from "../tools/plan-files.ts";
import { loadBriefForTitle, type TravelBrief } from "../tools/brief.ts";
import { buildDaySchedule, dayScheduleSchema, parseDaySchedule } from "../tools/day-schedule.ts";
import { applyBriefRequirements } from "../tools/itinerary.ts";
import { parseItinerary, type Itinerary, type ItineraryDay } from "../tools/itinerary-schema.ts";
import { requiredVisitGoals } from "../tools/required-visits.ts";
import { ChatAgent } from "./agent.ts";
import { taskDates } from "../core/day-tasks.ts";
import { mergeDayRequirement } from "../tools/travel-requirements.ts";

export const TRAVEL_REPAIR_PROMPT = `你是旅行行程修复 Agent。宿主交接完整有效需求、共享证据及可改日期，当前用户消息规定目标。
先读取受影响日期目录和schedule_input，按item_ids取需要的条目。truncated=true表示未完整交付，减少item_ids或按artifact路径用read_file字节分页续读。
只有用户改变验收要求时才save_travel_brief补充变动字段；宿主已固化的本次新要求直接沿用，不再重写或放宽。景点最少分钟写visit_durations:[{name,min_minutes}]，先后顺序写visit_order:[名称]，按实际起止时间验收。移动景点无需重写需求单。用户明确允许当天留白、休息或提前结束时，先合并该天requirements.day_requirements的allow_early_finish=true，再排程，避免仍按默认全天密度验收。仅提交title、destination和requirements.day_requirements的变动字段，保留既有需求，不新增用户未要求的数量上限。
save_itinerary优先提交schedules数组，由程序排时间、交通、午餐和住宿。跨日移动必须同批提交来源日和目标日，禁止先单独删除必去点。只改字段时用edits，移动用op=move和to_date，replace复制原name。无需手写days、交通条目、source或confidence。
schedules格式为[{date,visits:[{name,duration_min}],mode,start,end}]，start/end使用HH:MM。沿用原schedule_input起终点和方式，确需调整时以用户要求和证据为准。保留全部必去、预算、人数房数、住宿与到离要求。
核对新日期开放和闭馆，未知待确认，不将未查询当作已开放。复用POI和路线，只查缺少的相邻路线与资料。get_place_visit_info.fields使用hours/closure/last_admission/sessions/notices/visit_duration。已有结论不换词反复查。
按schema报错修正参数，保存成功后validate_itinerary核对适用要求与已知原文冲突；路线草稿不算完成，继续补证和保存，直至新要求满足且相关P0/P1清零。澄清模式只核实并请求用户选择，不能写入。未完成时报告保存版本、具体失败步骤与缺口。`;

export interface RepairScope {
  readonly title: string;
  readonly editableDates: readonly string[];
  readonly readOnly?: boolean;
}

const REPAIR_TOOLS = new Set([
  "save_travel_brief", "load_travel_brief", "load_itinerary", "save_itinerary", "validate_itinerary",
  "get_place_visit_info", "plan_day_routes", "search_attractions", "search_stays", "read_file", "get_weather",
  "search_restaurants", "get_place_reviews",
]);

function reject(path: string, message: string): never {
  throw new ToolValidationError([{ code: "REPAIR_SCOPE", path, message, hint: "保留需求和未授权日期；必去跨日移动在同一次schedules或move编辑中完成。" }]);
}

function businessDay(day: ItineraryDay | undefined): unknown {
  return day && JSON.parse(JSON.stringify(day, (key, value) =>
    key === "opening_lookup" || ["evidence_verified", "route_verified", "closure_verified"].includes(key) && value === false ? undefined : value));
}

/** Checked inside the existing save lock before committing the candidate. */
export function assertRepairCandidate(scope: RepairScope, candidate: Itinerary, saved: Itinerary | null): void {
  if (!saved || candidate.title !== scope.title || saved.title !== scope.title) reject("title", "修复仅限已有指定行程");
  if (scope.readOnly) reject("days", "当前只核实并请求确认");
  if (!isDeepStrictEqual(saved.days.map(day => day.date), candidate.days.map(day => day.date))) reject("days", "不能增删行程日期");
  for (const day of saved.days) {
    if (!day.date || !scope.editableDates.includes(day.date)) {
      if (!isDeepStrictEqual(businessDay(day), businessDay(candidate.days.find(next => next.date === day.date)))) reject("days", `未授权修改日期${day.date}`);
      if (!isDeepStrictEqual(saved.outline?.find(entry => entry.date === day.date), candidate.outline?.find(entry => entry.date === day.date))) reject("outline", `未授权修改日期${day.date}的景点预留`);
    }
  }
  for (const field of ["travelers", "room_count", "budget_per_person_yuan", "budget_overrun_ratio"] as const) {
    if (!isDeepStrictEqual(saved[field], candidate[field])) reject(field, `未授权改变${field}`);
  }
  for (const field of ["destination", "start_date", "end_date", "expected_days", "must_visit", "allow_hotel_changes", "require_accommodation"] as const) {
    if (!isDeepStrictEqual(saved.constraints?.[field], candidate.constraints?.[field])) reject(`constraints.${field}`, `保留既有${field}`);
  }
  const scheduled = new Set(requiredVisitGoals(candidate).filter(goal => goal.status === "scheduled").map(goal => goal.id));
  for (const goal of requiredVisitGoals(saved)) {
    if (goal.status === "scheduled" && !scheduled.has(goal.id)) reject("schedules", `必去「${goal.name}」尚未在目标日落实，整批未提交`);
  }
}

function mergedBrief(current: TravelBrief, args: Record<string, unknown>, scope: RepairScope, dates: readonly string[]): Record<string, unknown> {
  for (const [key, value] of Object.entries(args)) {
    if (key !== "requirements" && !isDeepStrictEqual(value, current[key as keyof TravelBrief])) reject(key, `本次只更新授权日期要求，保留${key}`);
  }
  const requirements = args.requirements as Record<string, unknown> | undefined;
  if (requirements && Object.keys(requirements).some(key => key !== "day_requirements")) reject("requirements", "只允许合并授权日期要求");
  const entries = new Map(current.requirements?.day_requirements?.map(entry => [entry.day, entry]));
  for (const patch of requirements?.day_requirements as { day: number }[] ?? []) {
    const date = current.startDate ? new Date(Date.parse(current.startDate) + (patch.day - 1) * 86_400_000).toISOString().slice(0, 10) : dates[patch.day - 1];
    if (!date || !scope.editableDates.includes(date)) reject("requirements.day_requirements", "需求更新超出授权日期");
    entries.set(patch.day, mergeDayRequirement(entries.get(patch.day) as import("../tools/travel-requirements.ts").TravelDayRequirement | undefined, patch));
  }
  return { ...current, ...args, requirements: { ...current.requirements, ...(entries.size ? { day_requirements: [...entries.values()].sort((a, b) => a.day - b.day) } : {}) } };
}

export function createRepairSession(source: Session, workspace: string): Session {
  const session = new Session();
  session.setTravelMode(true);
  session.setWorkspace(workspace);
  session.setModelProfile(source.modelProfile);
  session.setApprovalMode(source.approvalMode);
  if (source.travelState) session.setTravelState(structuredClone(source.travelState));
  return session;
}

function scopedTool(tool: Tool, workspace: string, scope: RepairScope, tools: ToolRegistry, dates: readonly string[]): Tool {
  let parameters = tool.parameters;
  if (tool.name === "save_travel_brief") {
    const properties = tool.parameters.properties as Record<string, unknown>;
    parameters = { type: "object", required: ["title", "destination", "requirements"], additionalProperties: false,
      properties: { title: properties.title, destination: properties.destination, requirements: properties.requirements } };
  }
  if (tool.name === "save_itinerary") {
    const properties = tool.parameters.properties as Record<string, unknown>;
    parameters = { type: "object", required: ["title"], additionalProperties: false, properties: {
      title: properties.title, expected_revision: properties.expected_revision, schedule: properties.schedule,
      schedules: { type: "array", minItems: 1, maxItems: scope.editableDates.length || 1, items: dayScheduleSchema },
      edits: properties.edits, repair_routes: properties.repair_routes,
    } };
  }
  return { ...tool, parameters, alwaysActive: true,
    description: tool.name === "save_itinerary" ? "修复授权日期，优先用schedules数组，由程序生成时间和交通。跨日移动同批提交两天，必去缺失或其他日期改变则整批拒绝。支持schedule、edits、repair_routes。" : tool.description,
    async execute(args, ctx) {
      if (typeof args.title === "string" && args.title !== scope.title) reject("title", "仅允许指定行程");
      if (tool.name === "read_file") {
        const requested = relative(resolve(workspace, ".minicode/artifacts"), resolve(workspace, String(args.path)));
        if (requested === ".." || requested.startsWith(`..${sep}`) || isAbsolute(requested) || !requested) reject("path", "只允许读取工具归档路径，schedule_input是行程字段，用load_itinerary读取");
        const artifacts = await realpath(resolve(workspace, ".minicode/artifacts"));
        const file = await realpath(resolve(workspace, String(args.path)));
        const rel = relative(artifacts, file);
        if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) || rel === "") reject("path", "只允许读取工具归档正文");
      }
      if (tool.name === "save_travel_brief") {
        if (scope.readOnly) reject("title", "当前只核实并请求确认");
        return tool.execute(args, { ...ctx, workspace,
          // The single-day host scope handles its patch, otherwise merge under the title lock.
          mergeTravelBriefPatch: (current, patch) => mergedBrief(current, patch, scope, dates) });
      }
      if (tool.name !== "save_itinerary") return tool.execute(args, ctx);
      if (scope.readOnly) reject("title", "当前只核实并请求确认");
      const saved = parseItinerary(JSON.parse(await readFile(planFileFor(workspace, "plans", scope.title, "json"), "utf8")));
      args = { ...args, expected_revision: args.expected_revision ?? saved.revision ?? 0 };
      const brief = await loadBriefForTitle(workspace, scope.title);
      const plan = applyBriefRequirements(saved, brief ?? undefined);
      const inputs = args.schedules ?? (args.schedule ? [args.schedule] : undefined);
      if (inputs) {
        if (args.edits || args.repair_routes || args.schedules && args.schedule) reject("schedules", "schedules、schedule、edits、repair_routes分开提交");
        await tools.evidence.load();
        const schedules = (inputs as unknown[]).map(parseDaySchedule);
        if (new Set(schedules.map(input => input.date)).size !== schedules.length) reject("schedules", "不能重复提交日期");
        const days = schedules.map(input => {
          if (!scope.editableDates.includes(input.date)) reject("schedules", `日期${input.date}不在授权范围`);
          return buildDaySchedule(plan, input, tools.evidence, { preserveRouteModes: true });
        });
        const outline = (saved.outline ?? saved.days.map(day => ({ date: day.date!, visits: [] }))).map(day => {
          const replacement = days.find(next => next.date === day.date);
          return replacement ? { ...day, visits: replacement.items.filter(item => item.type === "visit").map(({ name, evidence_id }) => ({ name, evidence_id })) } : day;
        });
        args = { title: scope.title, expected_revision: args.expected_revision ?? saved.revision ?? 0,
          days, outline, merge_mode: "replace_day", repair_routes: days.map(day => day.date) };
      }
      return tool.execute(args, { ...ctx, workspace,
        lockedItineraryDates: saved.days.flatMap(day => day.date && !scope.editableDates.includes(day.date) ? [day.date] : []),
        // The exposed request was scoped by the host. Expanded batches are checked
        // against the explicit repair scope under the itinerary commit lock.
        dayPlanningScope: inputs ? undefined : ctx?.dayPlanningScope,
        assertItineraryCandidate: (candidate, previous) => {
          assertRepairCandidate(scope, candidate, previous);
          ctx?.assertItineraryCandidate?.(candidate, previous);
        } });
    },
  };
}

export function createTravelRepairAgent(options: {
  readonly source: Session;
  readonly workspace: string;
  readonly scope: RepairScope;
  readonly provider: (prompt: string) => ChatProvider;
  readonly search?: import("../tools/all.ts").DefaultRegistryOptions["search"];
}): { agent: ChatAgent; session: Session; tools: ToolRegistry } {
  const session = createRepairSession(options.source, options.workspace);
  const all = createDefaultRegistry({ workspace: options.workspace, writeRoot: options.workspace, allowCommands: false, search: options.search });
  const tools = new ToolRegistry(options.workspace);
  for (const tool of all.list()) {
    if (REPAIR_TOOLS.has(tool.name) && !(options.scope.readOnly && tool.effect === "managed_write")) tools.register(scopedTool(tool, options.workspace, options.scope, tools, options.source.travelState ? taskDates(options.source.travelState) : []));
  }
  const handoff = { scope: options.scope, requirements: session.travelState?.brief };
  const provider = options.provider(`${TRAVEL_REPAIR_PROMPT}\n宿主交接\n${JSON.stringify(handoff)}`);
  return { agent: new ChatAgent(session, provider, tools, options.workspace), session, tools };
}
