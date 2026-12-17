import type { Itinerary } from "./itinerary-schema.ts";
import { requiredVisitMatches, sameVisitName } from "./required-visits.ts";
import { mainDestinationKey } from "./scenic-area.ts";
import { itemEndMinutes } from "./itinerary-timeline.ts";
import { timeToMinutes } from "./itinerary-schema.ts";

export interface TravelTimeWindow {
  readonly start: string;
  readonly end: string;
}

export interface TravelDayRequirement {
  readonly day: number;
  readonly start?: string;
  readonly end?: string;
  readonly max_visits_per_day?: number;
  readonly allow_early_finish?: boolean;
  readonly end_place?: string;
  readonly visit_durations?: readonly { readonly name: string; readonly min_minutes: number }[];
  /** 按实际开始时间检查顺序，不能只调整数组或备注。 */
  readonly visit_order?: readonly string[];
}

/** 只声明用户已明确提出、可以从最终产物验证的事实；软偏好另走人工复核。 */
export interface TravelRequirements {
  readonly dates?: readonly string[];
  readonly forbidden_visits?: readonly string[];
  readonly max_visits_per_day?: number;
  readonly daily_window?: TravelTimeWindow;
  readonly allow_early_finish?: boolean;
  /** day 使用从 1 开始的实际行程顺序。 */
  readonly day_windows?: readonly (TravelTimeWindow & { readonly day: number })[];
  readonly day_requirements?: readonly TravelDayRequirement[];
  readonly travelers?: number;
  readonly room_count?: number;
  readonly fixed_stay?: boolean;
}

export interface TravelRequirementCheck {
  readonly code: string;
  readonly passed: boolean;
  readonly message: string;
  readonly day?: number;
}

export function mergeDayRequirement(previous: TravelDayRequirement | undefined, patch: TravelDayRequirement): TravelDayRequirement {
  const durations = new Map(previous?.visit_durations?.map(entry => [entry.name, entry]));
  for (const entry of patch.visit_durations ?? []) durations.set(entry.name, entry);
  return { ...previous, ...patch, ...(durations.size ? { visit_durations: [...durations.values()] } : {}) };
}

const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const FIELDS = new Set(["dates", "forbidden_visits", "max_visits_per_day", "daily_window", "allow_early_finish", "day_windows", "day_requirements", "travelers", "room_count", "fixed_stay"]);

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validTravelDate(date: unknown): date is string {
  return typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date)
    && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date;
}

export function plannedDayNumber(plan: Itinerary, date: string | undefined, index: number): number {
  const start = plan.constraints?.start_date ?? plan.constraints?.requirements?.dates?.[0];
  if (validTravelDate(start) && validTravelDate(date)) return (Date.parse(date) - Date.parse(start)) / 86_400_000 + 1;
  const slot = date === undefined ? undefined : plan.outline?.findIndex((day) => day.date === date);
  return slot === undefined || slot < 0 ? index + 1 : slot + 1;
}

export function requirementsForDay(requirements: TravelRequirements | undefined, day: number): Omit<TravelDayRequirement, "day"> {
  const specific = requirements?.day_requirements?.find((entry) => entry.day === day);
  const window = requirements?.day_windows?.find((entry) => entry.day === day) ?? requirements?.daily_window;
  return {
    start: specific?.start ?? window?.start,
    end: specific?.end ?? window?.end,
    max_visits_per_day: specific?.max_visits_per_day ?? requirements?.max_visits_per_day,
    allow_early_finish: specific?.allow_early_finish ?? requirements?.allow_early_finish,
    end_place: specific?.end_place,
    visit_durations: specific?.visit_durations,
    visit_order: specific?.visit_order,
  };
}

export function parseRequirements(raw: unknown, days: number | undefined, label: string): TravelRequirements {
  const fail = (message: string): never => { throw new Error(`${label}: requirements ${message}`); };
  if (!object(raw)) fail("需要对象");
  const record = raw as Record<string, unknown>;
  for (const field of Object.keys(record)) if (!FIELDS.has(field)) fail(`未知字段 ${field}`);
  for (const field of ["travelers", "room_count", "max_visits_per_day"]) {
    const value = record[field];
    if (value !== undefined && (typeof value !== "number" || !Number.isInteger(value) || value < 1)) fail(`${field} 需要正整数`);
  }
  if (record.fixed_stay !== undefined && typeof record.fixed_stay !== "boolean") fail("fixed_stay 需要布尔值");
  if (record.allow_early_finish !== undefined && typeof record.allow_early_finish !== "boolean") fail("allow_early_finish 需要布尔值");
  if (record.forbidden_visits !== undefined && (!Array.isArray(record.forbidden_visits) || record.forbidden_visits.length === 0 || record.forbidden_visits.some((name) => typeof name !== "string" || !name.trim()))) fail("forbidden_visits 需要非空名称数组");
  if (record.dates !== undefined) {
    if (!Array.isArray(record.dates) || record.dates.length < 1 || record.dates.length > 90 || (days !== undefined && record.dates.length !== days) || record.dates.some((date) => !validTravelDate(date))) fail("dates 需要与 days 一致的有效日期数组");
    const dates = record.dates as string[];
    if (dates.some((date, i) => i > 0 && Date.parse(date) - Date.parse(dates[i - 1]!) !== 86_400_000)) fail("dates 必须连续且按时间递增");
  }
  const window = (value: unknown, field: string, hasDay = false): void => {
    if (!object(value) || typeof value.start !== "string" || typeof value.end !== "string" || !TIME.test(value.start) || !TIME.test(value.end) || value.start >= value.end) fail(`${field} 需要 HH:mm 且 start < end`);
    for (const key of Object.keys(value as object)) if (!["start", "end", ...(hasDay ? ["day"] : [])].includes(key)) fail(`${field} 未知字段 ${key}`);
  };
  if (record.daily_window !== undefined) window(record.daily_window, "daily_window");
  for (const field of ["day_windows", "day_requirements"] as const) {
    const entries = record[field];
    if (entries === undefined) continue;
    if (!Array.isArray(entries) || entries.length === 0) fail(`${field} 需要非空数组`);
    const seen = new Set<number>();
    for (const value of entries as unknown[]) {
      if (!object(value)) return fail(`${field} 需要对象`);
      const { day, start, end, max_visits_per_day: limit, allow_early_finish: early, end_place: endPlace, visit_durations: durations, visit_order: order } = value;
      if (typeof day !== "number" || !Number.isInteger(day) || day < 1 || day > (days ?? (record.dates as string[] | undefined)?.length ?? 90) || seen.has(day)) fail(`${field}.day 需要不重复的有效日序`);
      seen.add(day as number);
      if (field === "day_windows") {
        window(value, field, true);
        continue;
      }
      if (Object.keys(value).some((key) => !["day", "start", "end", "max_visits_per_day", "allow_early_finish", "end_place", "visit_durations", "visit_order"].includes(key))) fail(`${field} 包含未知字段`);
      if ([start, end, limit, early, endPlace, durations, order].every((entry) => entry === undefined)) fail(`${field} 至少指定一项当天要求`);
      if ([start, end].some((time) => time !== undefined && (typeof time !== "string" || !TIME.test(time)))) fail(`${field} 时间需要 HH:mm`);
      if (limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1)) fail(`${field}.max_visits_per_day 需要正整数`);
      if (early !== undefined && typeof early !== "boolean") fail(`${field}.allow_early_finish 需要布尔值`);
      if (endPlace !== undefined && (typeof endPlace !== "string" || !endPlace.trim())) fail(`${field}.end_place 需要非空地点名称`);
      if (durations !== undefined) {
        if (!Array.isArray(durations) || !durations.length || durations.length > 30) fail(`${field}.visit_durations 需要非空数组`);
        const names = new Set<string>();
        for (const entry of durations as unknown[]) {
          if (!object(entry) || Object.keys(entry).some(key => !["name", "min_minutes"].includes(key)) || typeof entry.name !== "string" || !entry.name.trim()
            || names.has(entry.name) || !Number.isInteger(entry.min_minutes) || Number(entry.min_minutes) < 1 || Number(entry.min_minutes) > 1440) fail(`${field}.visit_durations 需要不重复的名称和1—1440整数分钟`);
          names.add((entry as { name: string }).name);
        }
      }
      if (order !== undefined && (!Array.isArray(order) || order.length < 2 || order.length > 30 || order.some(name => typeof name !== "string" || !name.trim()) || new Set(order).size !== order.length)) fail(`${field}.visit_order 需要至少两个不重复的景点名称`);
    }
  }
  for (const { day } of (record.day_requirements ?? []) as TravelDayRequirement[]) {
    const { start, end } = requirementsForDay(record as TravelRequirements, day);
    if (start !== undefined && end !== undefined && start >= end) fail(`第 ${day} 天有效活动时间需要 start < end`);
  }
  // 完整验证后保留 JSON 值；调用方不能通过拼写错误悄悄丢失一条闸门。
  return structuredClone(record) as TravelRequirements;
}

/** 不相信模型保存的限制字段：直接对日期、条目、人数与房数逐项核对。 */
export function checkRequirements(itinerary: Itinerary, requirements: TravelRequirements, options: {
  readonly partial?: boolean;
} = {}): TravelRequirementCheck[] {
  const checks: TravelRequirementCheck[] = [];
  const add = (code: string, passed: boolean, message: string, day?: number): void => { checks.push({ code, passed, message, ...(day === undefined ? {} : { day }) }); };
  if (requirements.dates) {
    add("requested-dates", itinerary.days.length === requirements.dates.length && requirements.dates.every((date, i) => itinerary.days[i]?.date === date), `日期应依次为 ${requirements.dates.join("、")}；实际 ${itinerary.days.map((day) => day.date ?? "未填").join("、")}`);
  }
  const city = itinerary.constraints?.destination;
  for (const forbidden of requirements.forbidden_visits ?? []) {
    const hits = itinerary.days.flatMap((day, index) => violatesForbiddenVisit(day.items.filter((item) => item.type === "visit"), forbidden, city) ? [index + 1] : []);
    if (options.partial && hits.length) {
      for (const day of hits) add("forbidden-visit", false, `禁去景点「${forbidden}」仍出现在游览安排中`, day);
    } else add("forbidden-visit", hits.length === 0, `禁去景点「${forbidden}」${hits.length ? "仍出现在游览安排中" : "未被安排"}`);
  }
  const seenDays = new Set<number>();
  for (const [index, day] of itinerary.days.entries()) {
    const expectedIndex = day.date === undefined ? -1 : requirements.dates?.indexOf(day.date) ?? -1;
    const dayNumber = options.partial ? plannedDayNumber(itinerary, day.date, index) : expectedIndex < 0 ? index + 1 : expectedIndex + 1;
    seenDays.add(dayNumber);
    const { start: earliest, end: latest, max_visits_per_day: visitLimit, end_place: endPlace, visit_durations: durations, visit_order: order } = requirementsForDay(requirements, dayNumber);
    if (visitLimit !== undefined) {
      const count = mainVisitCount(day.items.filter((item) => item.type === "visit").map((item) => ({ ...item, area_group: item.evidence_verified ? item.area_group : undefined })));
      add("daily-visit-limit", count <= visitLimit, `第 ${dayNumber} 天游览 ${count} 个主景点，上限 ${visitLimit}`, index + 1);
    }
    if (earliest !== undefined || latest !== undefined) {
      // meal 是并列餐厅候选，不是每家都要执行的活动；实际用餐由休整时间块表示。
      const scheduled = day.items.filter((item) => !["note", "accommodation", "meal"].includes(item.type));
      const timedTransport = scheduled.filter((item) => item.type === "transport" && item.time && (itemEndMinutes(item) ?? 0) > timeToMinutes(item.time));
      const isTravelAnchor = (item: (typeof scheduled)[number]): boolean => item.type === "rest" && itemEndMinutes(item) === undefined
        && timedTransport.some((leg) => leg.from === item.name && leg.time === item.time || leg.to === item.name && item.time !== undefined && itemEndMinutes(leg) === timeToMinutes(item.time));
      const invalid = scheduled.filter((item) => {
        if (!item.time || !TIME.test(item.time) || (item.end_time !== undefined && !TIME.test(item.end_time))) return true;
        const start = timeToMinutes(item.time), end = itemEndMinutes(item);
        if (latest !== undefined && (end ?? start) > timeToMinutes(latest) || earliest !== undefined && start < timeToMinutes(earliest)) return true;
        return (end === undefined || end <= start) && !isTravelAnchor(item);
      });
      const label = earliest !== undefined && latest !== undefined ? `活动限 ${earliest}—${latest}` : earliest !== undefined ? `活动不得早于 ${earliest}` : `活动最晚 ${latest} 结束`;
      add("activity-window", scheduled.length > 0 && invalid.length === 0, `第 ${dayNumber} 天${label}${invalid.length ? `；越界或缺少有效起止时间：${invalid.map((item) => item.name).join("、")}` : scheduled.length ? "；符合" : "；没有可验证活动"}`, index + 1);
    }
    if (endPlace !== undefined) {
      const last = day.items.flatMap((item) => {
        const end = itemEndMinutes(item);
        if (end === undefined || item.time === undefined) return [];
        if (item.type === "transport" && item.from && item.to && item.from !== item.to && end > timeToMinutes(item.time)) return [{ name: item.to, end }];
        if (item.type === "visit" && end > timeToMinutes(item.time) || item.type === "accommodation") return [{ name: item.name, end }];
        return [];
      }).sort((a, b) => a.end - b.end).at(-1);
      const passed = last !== undefined && sameVisitName(last.name, endPlace, city)
        && (latest === undefined || last.end <= timeToMinutes(latest))
        && (earliest === undefined || last.end >= timeToMinutes(earliest));
      add("day-end-place", passed, `第 ${dayNumber} 天须${latest === undefined ? "" : `${latest} 前`}在「${endPlace}」结束${passed ? "；符合" : `；当前最后到达「${last?.name ?? "未安排"}」`}`, index + 1);
    }
    const findVisit = (name: string) => day.items.filter(item => item.type === "visit" && sameVisitName(item.name, name, city));
    for (const entry of durations ?? []) {
      const hits = findVisit(entry.name), visit = hits.length === 1 ? hits[0] : undefined;
      const actual = visit?.time && itemEndMinutes(visit) !== undefined ? itemEndMinutes(visit)! - timeToMinutes(visit.time) : 0;
      const passed = actual >= entry.min_minutes && (visit?.planned_duration_min === undefined || visit.planned_duration_min >= entry.min_minutes);
      add("visit-duration", passed, `第 ${dayNumber} 天「${entry.name}」游览至少 ${entry.min_minutes} 分钟；实际 ${actual} 分钟`, index + 1);
    }
    if (order) {
      const visits = order.map(name => { const hits = findVisit(name); return hits.length === 1 ? hits[0] : undefined; });
      const passed = visits.every((visit, i) => visit?.time && (itemEndMinutes(visit) ?? 0) > timeToMinutes(visit.time)
        && (i === 0 || (itemEndMinutes(visits[i - 1]!) ?? Infinity) <= timeToMinutes(visit.time)));
      add("visit-order", passed, `第 ${dayNumber} 天按 ${order.join(" → ")} 的实际游览时间执行${passed ? "；符合" : "；顺序、起止时间或景点缺失"}`, index + 1);
    }
  }
  if (!options.partial) for (const day of new Set([...requirements.day_windows ?? [], ...requirements.day_requirements ?? []].map((entry) => entry.day))) {
    if (seenDays.has(day)) continue;
    const missing = requirementsForDay(requirements, day);
    if (missing.start || missing.end) add("activity-window", false, `缺少第 ${day} 天，无法验证可用时段`);
    if (missing.end_place) add("day-end-place", false, `缺少第 ${day} 天，无法验证结束地点`);
    if (missing.max_visits_per_day !== undefined) add("daily-visit-limit", false, `缺少第 ${day} 天，无法验证景点上限`);
    if (missing.visit_durations) add("visit-duration", false, `缺少第 ${day} 天，无法验证指定游览时长`);
    if (missing.visit_order) add("visit-order", false, `缺少第 ${day} 天，无法验证游览顺序`);
  }
  if (requirements.travelers !== undefined) add("traveler-count", itinerary.travelers === requirements.travelers, `出行人数应为 ${requirements.travelers}；实际 ${itinerary.travelers ?? "未填"}`);
  const stays = itinerary.days.flatMap((day) => day.items.filter((item) => item.type === "accommodation"));
  if (requirements.room_count !== undefined) {
    const count = requirements.room_count;
    if (options.partial) {
      itinerary.days.forEach((day, index) => {
        if (day.items.some((item) => item.type === "accommodation" && (item.room_count ?? itinerary.room_count) !== count)) add("room-count", false, `住宿条目应为 ${count} 间房`, index + 1);
      });
      if (itinerary.room_count !== count || stays.length === 0) add("room-count", false, `每晚房数应为 ${count}；${stays.length === 0 ? "未安排住宿" : "全局房数不符"}`);
    } else add("room-count", stays.length > 0 && stays.every((item) => (item.room_count ?? itinerary.room_count) === count), `每晚房数应为 ${count}；${stays.length ? "逐个核对住宿条目与全局房数" : "未安排住宿"}`);
  }
  if (requirements.fixed_stay) {
    const base = stays[0];
    const sameStay = stays.every((item) => base !== undefined && (base.location?.poi_id && item.location?.poi_id ? base.location.poi_id === item.location.poi_id : sameVisitName(base.name, item.name, city)));
    const covered = itinerary.days.slice(0, -1).every((day) => day.items.some((item) => item.type === "accommodation"));
    add("fixed-stay", stays.length > 0 && sameStay && covered, "全程固定同一酒店，且每个过夜日都有住宿锚点");
  }
  return checks;
}

type VisitForRequirement = Pick<import("./itinerary-schema.ts").PlannedVisit, "name" | "parent_visit" | "area_group"> & {
  readonly recommended_spots?: readonly string[];
};

export function mainVisitCount(visits: readonly VisitForRequirement[]): number {
  return new Set(visits.map((visit) => mainDestinationKey(visit.name, visit.parent_visit?.name, visit.area_group?.name))).size;
}

export function violatesForbiddenVisit(visits: readonly VisitForRequirement[], forbidden: string, city?: string): boolean {
  return visits.some((visit) => [visit.name, visit.parent_visit?.name, ...(visit.recommended_spots ?? [])]
    .some((name) => name !== undefined && requiredVisitMatches(forbidden, name, city)));
}
