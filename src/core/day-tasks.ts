import type { PlanningLayer } from "./planning-layers.ts";
import type { TravelState } from "./travel-state.ts";
import type { Itinerary, ItineraryDay } from "../tools/itinerary-schema.ts";
import { materializedDay } from "../tools/itinerary-planning.ts";
import type { CumulativeToolBudget } from "./execution-budget.ts";
import type { PromptMessage } from "./message.ts";
import type { ToolDefinition } from "../llm/provider.ts";
import { requiredVisitCoverage, requiredVisitMatches, sameVisitName } from "../tools/required-visits.ts";
import { ToolValidationError } from "./tool-error.ts";
import { itemEndMinutes } from "../tools/itinerary-timeline.ts";
import { timeToMinutes } from "../tools/itinerary-schema.ts";
import { hasRevisionIntent, revisionRequestText } from "./travel-revision.ts";

export const DAY_TASK_MAX_ATTEMPTS = 2;
export const DAY_TASK_ROUNDS = 8;
export const DAY_TASK_CALLS = 16;
export function dayTaskRounds(task: DayTask): number { return task.layer === "required" ? 2 : task.layer === "feasibility" || task.layer === "budget" ? 4 : DAY_TASK_ROUNDS; }
export function dayTaskCalls(task: DayTask): number { return task.layer === "required" ? 4 : task.layer === "budget" ? 6 : task.layer === "feasibility" ? 8 : DAY_TASK_CALLS; }
export interface DayTask {
  readonly date: string;
  readonly layer?: PlanningLayer;
  readonly goal_id?: string;
  readonly goal_name?: string;
  readonly input_signature?: string;
  readonly requirement_version?: string;
  readonly status: "pending" | "active" | "saved" | "blocked";
  readonly attempts: number;
  readonly rounds: number;
  readonly calls: number;
  readonly attempt_rounds: number;
  readonly attempt_calls: number;
  readonly failures: number;
  readonly last_error?: string;
  readonly draft_path?: string;
}
type BoundaryStop = Pick<ItineraryDay["items"][number], "id" | "type" | "name" | "time" | "end_time" | "planned_duration_min" | "location" | "evidence_id">;
export interface DayBoundary {
  readonly date: string;
  readonly first?: BoundaryStop;
  readonly last?: BoundaryStop;
}
export interface DayPlanningScope {
  readonly title: string;
  readonly layer?: PlanningLayer;
  readonly goal_name?: string;
  readonly meal_only?: boolean;
  readonly date: string;
  readonly locked_dates: readonly string[];
  readonly day_number?: number;
  readonly edit?: "append_visit" | "update";
  readonly revision?: number;
}

const ADD_VISIT = /(?:追加|补上|补充|[加补](?:上|个|一个|几个|一处|几处|一些|些|点|入|安排)|增加|多(?:安排|排|去)|再(?:安排|排|去|加)).{0,18}(?:景点|地方|去处|逛|参观|游览|活动|公园|博物馆|长城)|第\s*[一二三四五六七八九十两\d]+\s*天.{0,30}(?:追加|加上|加入|增加|多安排|再加|再安排)/;
const CHANGE_DAY_REQUIREMENTS = /(?:第\s*[一二三四五六七八九十两\d]+\s*天|\bday\s*\d+|\d{4}-\d{2}-\d{2}|最后一天)[^。！？\n]{0,40}(?:最晚|最早|前结束|前到|后出发|前出发|早点(?:返回|回|休息|结束)|放轻松|轻松[一点些]|留白|只(?:玩|排|安排|去)|最多|返程)/i;

export function taskDates(state: TravelState): string[] {
  const brief = state.brief, plan = state.itinerary;
  const start = brief?.startDate;
  const span = start && brief.endDate ? Math.round((Date.parse(brief.endDate) - Date.parse(start)) / 86400000) + 1 : brief?.durationDays ?? plan?.expectedDays;
  if (start && span && span > 0 && span <= 90 && Number.isFinite(Date.parse(start))) return Array.from({ length: span }, (_, i) => new Date(Date.parse(start) + i * 86400000).toISOString().slice(0, 10));
  return [...new Set(plan?.outline?.map((day) => day.date) ?? [])].sort();
}
export function reconcileDayTasks(state: TravelState, previous = state.itinerary?.dayTasks): DayTask[] {
  const layers = state.itinerary?.planningLayers;
  const dates = taskDates(state);
  const version = state.brief?.requirementVersion;
  const requirement = version ? { requirement_version: version } : {};
  const current = previous?.filter((task) => task.requirement_version === version);
  const required = !layers ? [] : (state.itinerary?.requiredVisits ?? []).flatMap((goal): DayTask[] => {
    const old = current?.find((task) => task.goal_id === goal.id && task.layer === "required");
    // A matching name is only a date-selection hint, never proof of goal coverage.
    const related = state.itinerary?.outline?.find((day) => day.visits.some((visit) => visit.name.includes(goal.name)))?.date;
    const leastBusy = [...state.itinerary?.outline ?? []].sort((a, b) => a.visits.length - b.visits.length)[0]?.date;
    const date = goal.date ?? (old && dates.includes(old.date) ? old.date : related ?? leastBusy ?? dates[0]);
    if (!date) return [];
    const saved = goal.status === "reserved" || goal.status === "scheduled";
    return [{ date, ...requirement, layer: "required", goal_id: goal.id, goal_name: goal.name, status: saved ? "saved" : old?.status === "saved" ? "pending" : old?.status ?? "pending",
      attempts: old?.attempts ?? 0, rounds: old?.rounds ?? 0, calls: old?.calls ?? 0, attempt_rounds: old?.attempt_rounds ?? 0, attempt_calls: old?.attempt_calls ?? 0, failures: old?.failures ?? 0,
      ...(old?.last_error ? { last_error: old.last_error } : {}), ...(old?.draft_path ? { draft_path: old.draft_path } : {}) }];
  });
  return [...required, ...dates.flatMap((date) => {
    const detail = layers?.days.find((day) => day.date === date);
    const budgetTask = detail?.budget_gaps?.length || current?.some((task) => task.date === date && task.layer === "budget");
    const dateLayers: (PlanningLayer | undefined)[] = layers ? ["feasibility", "schedule", ...(budgetTask ? ["budget" as const] : [])] : [undefined];
    return dateLayers.map((layer): DayTask => {
    const old = current?.find((task) => task.date === date && task.layer === layer);
    const saved = layer === "feasibility" ? detail?.feasibility === "checked" || detail?.research_complete === true : layer === "schedule" ? detail?.schedule === "ready"
      : layer === "budget" ? !detail?.budget_gaps?.length
      : state.itinerary?.daySummaries?.some((day) => day.date === date && day.materialized === true);
    const changed = old?.input_signature && old.input_signature !== detail?.signature;
    return { date, ...requirement, ...(layer ? { layer, input_signature: detail?.signature } : {}), status: saved ? "saved" : old?.status === "saved" || changed ? "pending" : old?.status ?? "pending", attempts: old?.attempts ?? 0,
      rounds: old?.rounds ?? 0, calls: old?.calls ?? 0, attempt_rounds: old?.attempt_rounds ?? 0, attempt_calls: old?.attempt_calls ?? 0, failures: old?.failures ?? 0, ...(old?.last_error === undefined ? {} : { last_error: old.last_error }), ...(old?.draft_path === undefined ? {} : { draft_path: old.draft_path }) };
    });
  })];
}

export function dayBoundaries(plan: Itinerary): DayBoundary[] {
  return plan.days.flatMap((day) => {
    if (!day.date || !materializedDay(day)) return [];
    const stops = day.items.filter((item) => ["visit", "accommodation"].includes(item.type) && item.time).slice().sort((a, b) => a.time!.localeCompare(b.time!));
    const boundary = (item: ItineraryDay["items"][number] | undefined): BoundaryStop | undefined => item ? { id: item.id, type: item.type, name: item.name, time: item.time, end_time: item.end_time, planned_duration_min: item.planned_duration_min, location: item.location, evidence_id: item.evidence_id } : undefined;
    return [{ date: day.date, first: boundary(stops[0]), last: boundary(stops.at(-1)) }];
  });
}
export function normalizeDayTasks(raw: unknown): DayTask[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 240).flatMap((value) => {
    if (!value || typeof value !== "object") return [];
    const task = value as Record<string, unknown>;
    if (typeof task.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(task.date) || !["pending", "active", "saved", "blocked"].includes(String(task.status))) return [];
    const count = (key: string) => typeof task[key] === "number" && Number.isSafeInteger(task[key]) && task[key] >= 0 ? task[key] : 0;
    return [{ date: task.date, ...(["required", "feasibility", "schedule", "budget"].includes(String(task.layer)) ? { layer: task.layer as PlanningLayer } : {}), ...(typeof task.goal_id === "string" && typeof task.goal_name === "string" ? { goal_id: task.goal_id, goal_name: task.goal_name } : {}), ...(typeof task.input_signature === "string" ? { input_signature: task.input_signature } : {}), ...(typeof task.requirement_version === "string" ? { requirement_version: task.requirement_version } : {}), status: task.status as DayTask["status"], attempts: count("attempts"), rounds: count("rounds"), calls: count("calls"), attempt_rounds: count("attempt_rounds"), attempt_calls: count("attempt_calls"), failures: count("failures"), ...(typeof task.draft_path === "string" ? { draft_path: task.draft_path } : {}), ...(typeof task.last_error === "string" ? { last_error: task.last_error.slice(0, 800) } : {}) }];
  });
}
export function setDayTasks(state: TravelState, tasks: readonly DayTask[]): TravelState {
  return state.itinerary ? { ...state, itinerary: { ...state.itinerary, dayTasks: tasks } } : state;
}

const taskBudgetKey = (state: TravelState, task: DayTask) => `${state.itinerary?.itineraryId ?? state.itinerary?.title}:${task.layer === "required" ? task.goal_id : task.date}:${task.layer ?? "legacy"}:${task.requirement_version ?? ""}`;
const taskAttemptLimit = (task: DayTask) => task.layer === "budget" ? 1 : DAY_TASK_MAX_ATTEMPTS;

/** 已授权续期可给未解决且已耗尽的日期任务一次新尝试。已完成项和历史计数保留。 */
export function extendDayTaskAttempts(state: TravelState, budget: CumulativeToolBudget): void {
  const baselines = budget.dayTaskAttemptBaselines;
  if (!baselines || budget.blockedKind === "dependency") return;
  for (const task of reconcileDayTasks(state)) {
    if (task.status !== "blocked" && task.status !== "pending") continue;
    const key = taskBudgetKey(state, task), baseline = baselines.get(key);
    if (baseline !== undefined && task.attempts >= baseline + taskAttemptLimit(task)) baselines.set(key, task.attempts - taskAttemptLimit(task) + 1);
  }
}
/** 单日软额度只影响该日，先遍历所有未尝试日期，再重试失败日；硬总预算始终累计。 */
export function selectDayTask(state: TravelState, budget: CumulativeToolBudget, canWork: (task: DayTask) => boolean = () => true): { state: TravelState; task?: DayTask } {
  let tasks = reconcileDayTasks(state);
  budget.dayTaskAttemptBaselines ??= new Map();
  for (const task of tasks) {
    const key = taskBudgetKey(state, task);
    if (!budget.dayTaskAttemptBaselines.has(key)) budget.dayTaskAttemptBaselines.set(key, task.attempts - (task.status === "active" ? 1 : 0));
  }
  const allowed = (task: DayTask) => task.attempts < budget.dayTaskAttemptBaselines!.get(taskBudgetKey(state, task))! + taskAttemptLimit(task);
  const pending = (task: DayTask) => canWork(task) && task.status !== "saved" && (task.status === "active" || allowed(task));
  const verifyPending = tasks.some((t) => t.layer === "feasibility" && pending(t));
  const requiredPending = tasks.some((t) => t.layer === "required" && pending(t));
  const missingSchedule = (t: DayTask) => t.layer === "schedule" && state.itinerary?.planningLayers?.days.find((day) => day.date === t.date)?.schedule === "missing";
  const coveragePending = tasks.some((t) => missingSchedule(t) && pending(t));
  const schedulePending = tasks.some((t) => t.layer === "schedule" && pending(t));
  const eligible = (t: DayTask) => canWork(t) && (coveragePending ? missingSchedule(t) : requiredPending ? t.layer === "required"
    : verifyPending ? t.layer === "feasibility" : !schedulePending || t.layer !== "budget");
  tasks = tasks.map((task) => task.status === "active" && !eligible(task) ? { ...task, status: "pending" } : task);
  let task = tasks.find((t) => t.status === "active" && eligible(t));
  if (!task) {
    const rank = (t: DayTask) => t.layer === "schedule" && state.itinerary?.planningLayers?.days.find((day) => day.date === t.date)?.schedule === "missing" ? 0 : 1;
    task = tasks.filter((t) => t.status === "pending" && allowed(t) && eligible(t)).sort((a, b) => rank(a) - rank(b))[0]
      ?? tasks.filter((t) => t.status === "blocked" && allowed(t) && eligible(t)).sort((a, b) => rank(a) - rank(b))[0];
    if (task) { task = { ...task, status: "active", attempts: task.attempts + 1, attempt_rounds: 0, attempt_calls: 0 }; tasks = tasks.map((t) => t.date === task!.date && t.layer === task!.layer && t.goal_id === task!.goal_id ? task! : t); }
  }
  return { state: setDayTasks(state, tasks), task };
}
export function recordDayTaskRound(state: TravelState, date: string, calls: number, error?: string, layer?: PlanningLayer | "legacy", goalId?: string): TravelState {
  return setDayTasks(state, (state.itinerary?.dayTasks ?? []).map((task) => task.date !== date || (layer ? (task.layer ?? "legacy") !== layer : task.status !== "active") || task.layer === "required" && task.goal_id !== goalId ? task : { ...task,
    rounds: task.rounds + 1, calls: task.calls + calls, attempt_rounds: task.attempt_rounds + 1, attempt_calls: task.attempt_calls + calls,
    failures: task.failures + (error ? 1 : 0), ...(error ? { last_error: error.slice(0, 800) } : {}),
  }));
}
export function blockDayTask(state: TravelState, date: string, reason: string): TravelState {
  return setDayTasks(state, (state.itinerary?.dayTasks ?? []).map((task) => task.date === date && task.status === "active" ? { ...task, status: "blocked", last_error: reason.slice(0, 800) } : task));
}
export function activeDayTask(state: TravelState | undefined): DayTask | undefined { return state?.itinerary?.dayTasks?.find((task) => task.status === "active"); }
export function dayTaskScope(state: TravelState | undefined, date?: string): DayPlanningScope | undefined {
  if (!state?.itinerary || !date) return undefined;
  const task = activeDayTask(state);
  const gaps = state.itinerary.planningLayers?.days.find(day => day.date === date)?.budget_gaps ?? [];
  const mealOnly = task?.layer === "budget" && gaps.length > 0 && gaps.every(gap => gap === "补午餐候选" || gap === "补晚餐候选");
  return { title: state.itinerary.title, layer: task?.layer, goal_name: task?.goal_name, date, ...(mealOnly ? { meal_only: true } : {}), day_number: taskDates(state).indexOf(date) + 1,
    locked_dates: state.itinerary.planningLayers ? state.itinerary.daySummaries?.flatMap((day) => day.date && day.date !== date ? [day.date] : []) ?? [] : state.itinerary.daySummaries?.flatMap((day) => day.materialized === true && day.date ? [day.date] : []) ?? [] };
}
export function isExplicitPlanEdit(input: string): boolean {
  if (/评测自动续跑/.test(input)) return false;
  if (/重新规划|重做行程|重新生成/.test(input)) return true;
  return hasRevisionIntent(input) || ADD_VISIT.test(input) && (requestedTravelDays(input).length > 0 || /\d{4}-\d{2}-\d{2}/.test(input)) ||
    /^(?:请|帮我|麻烦)?(?:把|将).{0,40}(?:改|换成|删除|调整|替换|缩短)/.test(input) || /修改需求|更新需求|更改需求/.test(input) || /^(?:请|帮我|麻烦|把|将|我想|我需要)?\s*(?:修改|修复|修订|重排|调整|替换|删除|调换|缩短)/.test(input) || /第\s*[一二三四五六七八九十两\d]+\s*天.{0,20}(?:改为|换成|调整|删除|修改|缩短)/.test(input);
}

export function requestedTravelDays(input: string): number[] {
  const digits: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  return [...new Set(Array.from(input.matchAll(/(?:第\s*([一二三四五六七八九十两\d]{1,3})\s*天|\bday\s*(\d+))/gi), ([, chinese, numeric]) => {
    const label = chinese ?? numeric ?? "";
    const [tens, ones] = label.split("十");
    return label.includes("十") ? (digits[tens!] ?? 1) * 10 + (digits[ones!] ?? 0) : digits[label] ?? Number(label);
  }))].filter((day) => day >= 1 && day <= 90);
}

export function localDayEditScope(state: TravelState | undefined, input: string): DayPlanningScope | undefined {
  input = revisionRequestText(input);
  const plan = state?.itinerary;
  const changeRequirements = CHANGE_DAY_REQUIREMENTS.test(input) && !/[？?]|(?:是否|能否|为什么|有没有)/.test(input);
  if (!state || !plan || !isExplicitPlanEdit(input) && !changeRequirements || /重新规划|重做行程|重新生成/.test(input)
    || !changeRequirements && /修改需求|更新需求|更改需求/.test(input)) return undefined;
  const dates = taskDates(state);
  const requested = requestedTravelDays(input);
  const literal = [...input.matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)].map(([date]) => date);
  const last = /最后一天|末日/.test(input) ? dates.at(-1) ?? plan.daySummaries?.at(-1)?.date : undefined;
  const candidates = new Set([...literal, ...requested.map((day) => dates[day - 1] ?? plan.daySummaries?.find((entry) => entry.day === day)?.date), ...(last ? [last] : [])]);
  const date = candidates.size === 1 ? [...candidates][0] : undefined;
  if (!date || !dates.includes(date) && !plan.daySummaries?.some((entry) => entry.date === date)) return undefined;
  const requestedChange = /^(?:可以|同意|确认|请(?:把|将)?|帮我(?:把|将)?|把|将|允许).{0,32}(?:缩短|压缩|缩减|减少|延长|删掉|删除|去掉|取消|替换|换成|调换|改为|推迟|提前|重排)/.test(input)
    && !/(?:不|别|勿|避免)(?:要|能|得)?(?:再|随意)?(?:缩短|压缩|缩减|减少|延长|删掉|删除|去掉|取消|替换|换成|调换|改为|推迟|提前|重排)/.test(input);
  const append = ADD_VISIT.test(input) && !requestedChange;
  return { title: plan.title, date, layer: "schedule", edit: append ? "append_visit" : "update", revision: plan.revision,
    day_number: dates.includes(date) ? dates.indexOf(date) + 1 : plan.daySummaries?.find((entry) => entry.date === date)?.day,
    locked_dates: (plan.daySummaries ?? []).flatMap((entry) => entry.date && entry.date !== date ? [entry.date] : []) };
}
/** 仅发送当前日期的工作历史；原始需求由宿主提供，旧日期工具过程不再送模型。 */
export function dayTaskHistory(history: readonly PromptMessage[], boundary: string, requests: readonly PromptMessage[]): PromptMessage[] {
  let start = -1;
  history.forEach((m, index) => { if (m.role === "system" && m.content === boundary) start = index; });
  return [...requests.filter((m) => m.role === "user"), ...history.slice(start >= 0 ? start + 1 : history.length).filter((m) => m.role !== "user")];
}
const SPLIT_SAVE_TOOLS = new Set(["save_itinerary_outline", "save_itinerary_day", "edit_itinerary", "repair_itinerary"]);

function scopedSplitDefinition(tool: ToolDefinition, scope: DayPlanningScope): ToolDefinition {
  const properties = tool.parameters.properties as Record<string, any>;
  if (tool.name === "save_itinerary_outline") {
    const outline = properties.outline as { items?: { properties?: Record<string, unknown> } } | undefined;
    return {
      ...tool,
      description: scope.layer === "required"
        ? `为必去「${scope.goal_name}」识别真实实体，并在${scope.date}的outline明确预留；保留其他必去和其他日期，预留不算完成。`
        : scope.layer === "feasibility" ? `只在${scope.date}的outline替换地点身份/开放冲突项；未知保留待确认。`
        : `只在${scope.date}的outline调整景点；已有日程保留到替代方案校验通过。`,
      parameters: { ...tool.parameters, additionalProperties: false, properties: {
        title: properties.title, expected_revision: properties.expected_revision,
        outline: { ...outline, minItems: 1, maxItems: 1, items: { ...outline?.items, properties: { ...outline?.items?.properties, date: { type: "string", enum: [scope.date] } } } },
      }, required: ["title", "outline"] },
    };
  }
  if (tool.name === "save_itinerary_day") {
    const schedule = properties.schedule as { properties?: Record<string, unknown> } | undefined;
    return { ...tool, description: `只保存${scope.date}的实际时间线；保留其他日期。`,
      parameters: { ...tool.parameters, additionalProperties: false, properties: {
        title: properties.title, expected_revision: properties.expected_revision,
        ...(schedule ? { schedule: { ...schedule, properties: { ...schedule.properties, date: { type: "string", enum: [scope.date] } } } } : {}),
      }, required: ["title", "schedule"] } };
  }
  if (tool.name === "edit_itinerary") {
    const edits = properties.edits as { items?: { properties?: Record<string, unknown> } } | undefined;
    return { ...tool, description: `只局部修改${scope.date}的已保存条目；保留其他日期。`,
      parameters: { ...tool.parameters, additionalProperties: false, properties: {
        title: properties.title, expected_revision: properties.expected_revision,
        edits: { ...edits, items: { ...edits?.items, properties: { ...edits?.items?.properties, date: { type: "string", enum: [scope.date] }, to_date: { type: "string", enum: [scope.date] } } } },
      }, required: ["title", "edits"] } };
  }
  return { ...tool, description: `只对${scope.date}做本地路线补段/顺延修复；复用已有路线证据。`,
    parameters: { ...tool.parameters, additionalProperties: false, properties: {
      title: properties.title, expected_revision: properties.expected_revision,
      repair_routes: { type: "array", minItems: 1, maxItems: 1, items: { type: "string", enum: [scope.date] } },
    }, required: ["title", "repair_routes"] } };
}
export function dayTaskDefinitions(definitions: readonly ToolDefinition[], scope: DayPlanningScope): ToolDefinition[] {
  return definitions.filter((tool) => !["bash", "write_file", "edit_file"].includes(tool.name) && (tool.name !== "save_travel_brief" || scope.edit === "update")
    && !(scope.layer === "feasibility" && tool.name === "plan_day_routes")
    && (scope.layer !== "required" || ["search_attractions", "load_itinerary", "save_itinerary", "save_itinerary_outline", "read_file", "find_tools", "list_tools", "activate_tools", "deactivate_tools"].includes(tool.name))).map((tool) => {
    if (SPLIT_SAVE_TOOLS.has(tool.name)) return scopedSplitDefinition(tool, scope);
    if (scope.layer === "required" && tool.name === "search_attractions") return { ...tool, description: `定向识别必去「${scope.goal_name}」的主实体；不以附近子点或同区域其他地点代替。`, parameters: { ...tool.parameters, properties: { ...tool.parameters.properties as Record<string, unknown>, location: { type: "string", enum: [scope.goal_name] } } } };
    if (tool.name === "load_itinerary") {
      const { day: _day, ...properties } = tool.parameters.properties as Record<string, unknown>;
      return { ...tool, parameters: { ...tool.parameters, properties: { ...properties, date: { type: "string", enum: [scope.date] } } } };
    }
    if (tool.name !== "save_itinerary") return tool;
    const properties = tool.parameters.properties as Record<string, unknown>;
    const schedule = properties.schedule as { properties?: Record<string, unknown> } | undefined;
    // 专用修复工具只暴露schedules/edits等；宿主不能凭空加入它不接受的days/outline/merge。
    if (scope.edit && properties.schedules) {
      const batch = properties.schedules as { items?: { properties?: Record<string, unknown> } };
      return { ...tool, parameters: { ...tool.parameters, properties: { ...properties,
        title: { ...properties.title as object, enum: [scope.title] },
        ...(schedule ? { schedule: { ...schedule, properties: { ...schedule.properties, date: { type: "string", enum: [scope.date] } } } } : {}),
        schedules: { ...batch, maxItems: 1, items: { ...batch.items, properties: { ...batch.items?.properties, date: { type: "string", enum: [scope.date] } } } },
        repair_routes: { type: "array", maxItems: 1, items: { type: "string", enum: [scope.date] } },
      } } };
    }
    const safeDefaults = { merge: { type: "boolean", const: true }, strict: { type: "boolean", const: false } };
    const days = properties.days as Record<string, unknown> | undefined;
    const item = days?.items as { properties?: Record<string, unknown> } | undefined;
    const outline = properties.outline as { items?: { properties?: Record<string, unknown> } } | undefined;
    const scopedOutline = { ...outline, minItems: 1, maxItems: 1, items: { ...outline?.items, properties: { ...outline?.items?.properties, date: { type: "string", enum: [scope.date] } } } };
    if (scope.layer === "feasibility" || scope.layer === "required") return { ...tool, description: scope.layer === "required" ? `为必去「${scope.goal_name}」识别真实实体，并在${scope.date}的outline明确预留。必须保留其他必去及其他日期。预留不算完成，不生成详细days。` : `核验${scope.date}的地点身份和开放/闭馆；必要时只替换当前日期outline，未知如实保留。不要排具体时间和交通。`, parameters: { ...tool.parameters, additionalProperties: false, properties: { ...safeDefaults, title: properties.title, outline: scopedOutline, expected_revision: properties.expected_revision }, required: ["title", "outline"] } };
    if (scope.layer === "budget") return { ...tool, description: scope.meal_only
      ? `只用days为${scope.date}添加本餐段已核实的meal候选。每家一个条目，带name、subtype和evidence_id。候选自选，不需要time，不重排日程。`
      : `只补${scope.date}餐饮和住宿缺项。用days的单日增量添加餐厅候选或用已有ID更新费用；需要补酒店并重算路线时用schedule，保留本日已选景点。`,
      parameters: { ...tool.parameters, additionalProperties: false, properties: { ...safeDefaults, title: properties.title, expected_revision: properties.expected_revision,
        ...(schedule && !scope.meal_only ? { schedule: { ...schedule, properties: { ...schedule.properties, date: { type: "string", enum: [scope.date] } } } } : {}),
        days: { ...days, minItems: 1, maxItems: 1, items: { ...item, required: ["date", "items"], properties: { ...item?.properties, date: { type: "string", enum: [scope.date] } } } },
      }, required: scope.meal_only ? ["title", "days"] : ["title"] } };
    return { ...tool, description: scope.edit === "append_visit"
      ? `只给${scope.date}追加景点。schedule.visits按顺序提供旧景点和新增景点，旧景点省略duration_min以继承原时长，保留固定预约。若候选放不下，试另一个候选；有取舍时询问用户。`
      : scope.edit ? `只修改${scope.date}的用户指定内容。保留其他日期，用schedule、days或edits保存实际修改。`
      : `优先用schedule生成${scope.date}时间路线，模型只给景点顺序/时长/出行方式，程序计算时间与交通占位；或局部修复现有日程；日内P0/P1未清零仅算草稿，仍可局部修改。其他日期保持。需要换景点时提交当前日期outline，已有日程保留，替代方案校验通过后提交。`, parameters: { ...tool.parameters, additionalProperties: false,
      properties: { ...safeDefaults, title: scope.edit ? { ...properties.title as object, enum: [scope.title] } : properties.title, ...(schedule ? { schedule: { ...schedule, properties: { ...schedule.properties, date: { type: "string", enum: [scope.date] } } } } : {}),
        ...(scope.edit ? {} : { outline: scopedOutline }), days: { ...days, minItems: 1, maxItems: 1, items: { ...item, ...(scope.edit ? { required: ["date", "items"] } : {}), properties: { ...item?.properties, date: { type: "string", enum: [scope.date] } } } },
        ...(scope.edit === "append_visit" ? {} : { edits: properties.edits }), repair_routes: { type: "array", maxItems: 1, items: { type: "string", enum: [scope.date] } }, expected_revision: properties.expected_revision }, required: ["title"],
    } };
  });
}
export function dayTaskCallIssue(name: string, args: Record<string, unknown>, scope: DayPlanningScope): string | undefined {
  if (scope.layer === "required") {
    if (!["search_attractions", "load_itinerary", "save_itinerary", "save_itinerary_outline", "read_file", "find_tools", "list_tools", "activate_tools", "deactivate_tools"].includes(name)) return `当前仅识别并预留必去「${scope.goal_name}」；其他日期会按独立任务继续。`;
    if (name === "search_attractions" && (typeof args.location !== "string" || !requiredVisitMatches(scope.goal_name!, args.location, typeof args.city === "string" ? args.city : undefined))) return `请定向search_attractions(location=${JSON.stringify(scope.goal_name)})识别该必去，不能改搜全城或周边无关地点。`;
  }
  if (name === "load_travel_brief" && args.title !== scope.title) return "当前日期只使用对应行程的需求版本。";
  if (name === "save_travel_brief" && scope.edit !== "update") return "当前需求已固定；补天时不能自行更改用户需求、缩短天数或清空必去目标。";
  if (["bash", "write_file", "edit_file"].includes(name)) return "补天阶段不直接读写整份行程文件，请用save_itinerary只提交当前日期。";
  if (name === "read_file" && typeof args.path === "string" && /(?:^|\/)plans\//.test(args.path)) return "已保存日期固定，所需景点占用和相邻日期边界已提供；局部读取使用load_itinerary当前日期。";
  if (name === "load_itinerary" && (args.date !== undefined && args.date !== scope.date || args.day !== undefined && args.day !== scope.day_number)) return `当前只处理${scope.date}；已保存日期只保留共享摘要，不展开重读。`;
  if (name === "load_itinerary" && args.summary === false && args.date === undefined && args.day === undefined) return `只展开当前${scope.date}，不要读取整份行程。`;
  if (scope.layer === "feasibility" && name === "plan_day_routes") return "当前先核验地点与开放可行性，具体交通与时间在下一层处理。";
  if (name === "validate_itinerary" && (scope.layer === "required" || scope.layer === "feasibility")) return "当前层进度由程序校验，完整strict留到详细时间与路线完成后。";
  if (name === "save_itinerary_outline") {
    if ((scope.layer === "required" || scope.layer === "feasibility") && args.outline === undefined) return "当前层只提交当前日期outline。";
    const outline = Array.isArray(args.outline) ? args.outline as { date?: unknown }[] : [];
    if (outline.some((day) => day?.date !== scope.date) || outline.length === 0) return `当前只处理${scope.date}的outline，不能修改其他日期。`;
  }
  if (name === "save_itinerary_day") {
    if (scope.layer === "required" || scope.layer === "feasibility") return "当前层只处理outline，详细日程留到时间路线层。";
    const schedule = args.schedule as { date?: unknown } | undefined;
    if (schedule?.date !== scope.date) return `当前只保存${scope.date}的单日时间线。`;
  }
  if (name === "edit_itinerary") {
    if (scope.layer === "required" || scope.layer === "feasibility") return "当前层只处理outline，局部修改留到已保存日期。";
    const edits = Array.isArray(args.edits) ? args.edits as { date?: unknown; to_date?: unknown }[] : [];
    if (edits.some((edit) => edit?.date !== scope.date || (edit.to_date !== undefined && edit.to_date !== scope.date))) return `当前只修改${scope.date}的条目。`;
  }
  if (name === "repair_itinerary") {
    if (scope.layer === "required" || scope.layer === "feasibility") return "当前层只处理outline，路线修复留到时间路线层。";
    const dates = Array.isArray(args.repair_routes) ? args.repair_routes as unknown[] : [];
    if (dates.length !== 1 || dates[0] !== scope.date) return `当前只修复${scope.date}的路线。`;
  }
  return undefined;
}
export function assertDayTaskSave(saved: Itinerary | null, plan: Itinerary, scope: DayPlanningScope | undefined, args: Record<string, unknown>, evidenceBound = false): void {
  if (!scope) return;
  const fail = (reason: string): never => { throw new Error(`DAY_TASK_FROZEN：${reason}。当前仅安排${scope.date}，已保存日期固定；未提交修改。`); };
  if (plan.title !== scope.title) fail("不能更换行程标题另存");
  if (["feasibility", "required"].includes(scope.layer ?? "") && (args.schedule !== undefined || args.days !== undefined || args.edits !== undefined || args.repair_routes !== undefined)) fail("当前层只修改outline，详细日程留到时间路线层");
  if (scope.layer === "budget") {
    const visitNames = (input: Itinerary | null) => input?.days.find((day) => day.date === scope.date)?.items.filter((item) => item.type === "visit").map((item) => item.name);
    if (JSON.stringify(visitNames(saved)) !== JSON.stringify(visitNames(plan))) fail("补预算时保留本日已选景点");
  }
  if (scope.meal_only) {
    const before = saved?.days.find(day => day.date === scope.date);
    const after = plan.days.find(day => day.date === scope.date);
    if (!before || !after) return fail("补餐饮候选需要保留本日安排");
    if (!evidenceBound) {
      const permitted = new Set(["title", "days", "expected_revision", "merge", "strict"]);
      const patch = Array.isArray(args.days) && args.days.length === 1 ? args.days[0] : undefined;
      if (Object.keys(args).some(key => !permitted.has(key)) || args.merge === false || patch?.date !== scope.date
        || !Array.isArray(patch?.items) || patch.items.length === 0 || Object.keys(patch).some(key => key !== "date" && key !== "items")
        || patch.items.some((item: Record<string, unknown> | null) => item?.type !== "meal" || item.time !== undefined || item.end_time !== undefined || item.planned_duration_min !== undefined)) {
        fail("仅通过本日days增量提交不带时间的餐厅候选");
      }
      const items = (day: ItineraryDay) => day.items.filter(item => item.type !== "meal");
      if (JSON.stringify(items(before)) !== JSON.stringify(items(after)) || JSON.stringify(before.schedule_input) !== JSON.stringify(after.schedule_input)
        || before.available_start !== after.available_start || before.available_end !== after.available_end) fail("补餐饮候选不能改变现有时间线");
    } else if (after.items.some(item => item.type === "meal" && !before.items.some(old => old.id === item.id)
      && (!item.evidence_verified || !item.evidence_id || item.subtype !== "lunch" && item.subtype !== "dinner"))) fail("新增午餐或晚餐候选必须有餐厅检索证据");
  }
  if (scope.layer === "required" && evidenceBound && !plan.outline?.find((day) => day.date === scope.date)?.visits.some((visit) => requiredVisitCoverage(scope.goal_name!, visit, plan.constraints?.destination))) throw new ToolValidationError([{ code: "REQUIRED_VISIT_RESERVATION_MISSING", path: "outline", message: `当前任务必须在${scope.date}明确预留必去「${scope.goal_name}」。`, hint: "使用原始目标名或有证据的主景点覆盖关系；附近子点、备注或排除理由不能替代必去。" }]);
  if (scope.layer === "required" && evidenceBound) for (const goal of saved?.required_visit_goals ?? []) {
    if (!["reserved", "scheduled"].includes(goal.status)) continue;
    if (!plan.outline?.some((day) => day.visits.some((visit) => requiredVisitCoverage(goal.name, visit, plan.constraints?.destination)))) throw new ToolValidationError([{ code: "REQUIRED_VISIT_RESERVATION_LOST", path: "outline", message: `本次预留不能移除已经预留的必去「${goal.name}」。`, hint: "保留原必去分配，只增加或调整当前待解决目标；不能用解决一个必去来删除另一个必去。" }]);
  }
  if (args.strict === true) fail("补天阶段使用strict=false，最终统一验收");
  for (const date of args.repair_routes as string[] ?? []) if (date !== scope.date || scope.locked_dates.includes(date)) fail(`不能修订已固定或非当前日期${date}`);
  const dates = new Set([...(saved?.days ?? []), ...plan.days].map((day) => day.date));
  for (const date of dates) {
    if (date === scope.date && !scope.locked_dates.includes(date!)) continue;
    if (JSON.stringify(saved?.days.find((day) => day.date === date)) !== JSON.stringify(plan.days.find((day) => day.date === date))) fail(`不能修改${date ?? "未定日期"}`);
  }
  if (Array.isArray(args.outline)) for (const patch of args.outline as { date: string; visits?: { name: string }[] }[]) if (patch.date !== scope.date) {
    const before = saved?.outline?.find((day) => day.date === patch.date);
    if (JSON.stringify(before?.visits.map((visit) => visit.name)) !== JSON.stringify(patch.visits?.map((visit) => visit.name))) fail(`不能改动其他日期${patch.date}的基础安排`);
  }
  for (const date of scope.locked_dates) {
    const previous = saved?.outline?.find((day) => day.date === date);
    if (scope.edit && !previous) continue; // 旧版行程首次从已保存日期派生粗排。
    if (JSON.stringify(previous) !== JSON.stringify(plan.outline?.find((day) => day.date === date))) fail(`不能改动${date}的景点预留`);
  }
}

/** 比较真实保存前后的日程，schedule、days 和路线修订都不能绕过追加保护。 */
function visitAdditionConflict(date: string, message: string): never {
  throw new ToolValidationError([{ code: "VISIT_ADDITION_CONFLICT", path: "days", date, message,
    hint: "保留已安排景点和原时长、顺序、固定预约及住宿。可尝试更近或更短的新增候选，需要改动既有安排时请先询问用户。" }]);
}

export function assertVisitAdditionDurations(saved: Itinerary, date: string, visits: readonly { name: string; duration_min?: number }[]): void {
  for (const item of saved.days.find((day) => day.date === date)?.items.filter((item) => item.type === "visit") ?? []) {
    const next = visits.find((visit) => sameVisitName(item.name, visit.name, saved.constraints?.destination));
    const duration = visitDuration(item);
    if (next?.duration_min !== undefined && duration !== undefined && next.duration_min !== duration) {
      visitAdditionConflict(date, `追加景点需要把「${item.name}」的游览时长从 ${duration} 分钟改为 ${next.duration_min} 分钟，请先确认。`);
    }
  }
}

function visitDuration(item: ItineraryDay["items"][number]): number | undefined {
  const end = itemEndMinutes(item);
  return item.time && end !== undefined ? end - timeToMinutes(item.time) : item.planned_duration_min;
}

export function assertVisitAddition(saved: Itinerary, plan: Itinerary, date: string, routeRepair: boolean): void {
  const before = saved.days.find((day) => day.date === date);
  const after = plan.days.find((day) => day.date === date);
  const original = before?.items.filter((item) => item.type === "visit") ?? [];
  const next = after?.items.filter((item) => item.type === "visit") ?? [];
  const city = plan.constraints?.destination;
  const fail = (message: string): never => visitAdditionConflict(date, message);
  let previousIndex = -1;
  for (const item of original) {
    const index = next.findIndex((entry) => sameVisitName(item.name, entry.name, city));
    if (index < 0) fail(`追加景点会移除已安排的「${item.name}」。`);
    if (index <= previousIndex) fail(`追加景点会改动「${item.name}」的既有游览顺序。`);
    const was = visitDuration(item), willBe = visitDuration(next[index]!);
    if (was !== undefined && willBe !== was) fail(`追加景点需要把「${item.name}」的游览时长从 ${was} 分钟改为 ${willBe === undefined ? "待定" : `${willBe} 分钟`}，请先确认。`);
    previousIndex = index;
  }
  for (const item of before?.items.filter((entry) => entry.time_locked) ?? []) {
    if (!after?.items.some((entry) => entry.type === item.type && entry.name === item.name && entry.time_locked && entry.time === item.time && visitDuration(entry) === visitDuration(item))) {
      fail(`追加景点会改动「${item.name}」的固定安排 ${item.time ?? ""}，请先确认。`);
    }
  }
  for (const item of before?.items.filter((entry) => entry.type === "accommodation") ?? []) {
    if (!after?.items.some((entry) => entry.type === "accommodation" && entry.name === item.name && entry.stay_nights === item.stay_nights)) fail(`追加景点会改动住宿「${item.name}」，请先确认。`);
  }
  if (before?.schedule_input?.return_station && after?.schedule_input?.return_station !== before.schedule_input.return_station) fail("追加景点会改动返程站点，请先确认。");
  if (before?.available_start !== after?.available_start || before?.available_end !== after?.available_end) fail("追加景点会改动已保存的出发或结束时间边界，请先确认。");
  if (!routeRepair && !next.some((item) => !original.some((entry) => sameVisitName(item.name, entry.name, city)))) fail("本次提交没有新增景点。");
}

export function setDayTaskDraft(state: TravelState, date: string, path: string): TravelState {
  return setDayTasks(state, (state.itinerary?.dayTasks ?? []).map((task) => task.date === date && task.status === "active" ? { ...task, draft_path: path } : task));
}
