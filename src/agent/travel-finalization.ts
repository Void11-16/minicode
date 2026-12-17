import type { ItinerarySnapshot } from "../tools/tool.ts";
import type { Itinerary, ItineraryDay } from "../tools/itinerary-schema.ts";
import { inheritedScheduleStay, scheduleRoute, shortWalkingForDay } from "../tools/day-schedule.ts";
import { dayRouteLegs, repairDayRoutes } from "../tools/itinerary-route-repair.ts";
import { evidenceId, type TravelEvidenceStore } from "../tools/travel-evidence.ts";
import { sameVisitName } from "../tools/required-visits.ts";
import type { DayPlanningScope } from "../core/day-tasks.ts";
import { checkRequirements, type TravelDayRequirement } from "../tools/travel-requirements.ts";
import { revisionRequirementsPersisted } from "../core/travel-revision.ts";
import { validateItinerary } from "../tools/itinerary-validator.ts";

export function localEditAcceptanceIssues(scope: DayPlanningScope, snapshot: ItinerarySnapshot, requirements?: TravelDayRequirement, before?: Itinerary): string[] {
  const day = snapshot.itinerary.days.findIndex(entry => entry.date === scope.date) + 1;
  const inherited = before ? validateItinerary(before).issues : [];
  const issues = snapshot.report.issues.filter(issue => issue.level === "P0" || issue.level === "P1" &&
    (issue.date === scope.date || issue.day === day || issue.related_days?.includes(day) || issue.day === undefined && issue.date === undefined && /budget|required-visit/.test(issue.code)
      && !inherited.some(old => old.code === issue.code && old.message === issue.message))).map(issue => issue.message);
  if (!day) issues.push(`缺少修改日期${scope.date}`);
  if (requirements) {
    if (!revisionRequirementsPersisted(snapshot.itinerary, requirements)) issues.push("本次新要求尚未持久化到行程");
    issues.push(...checkRequirements(snapshot.itinerary, { day_requirements: [requirements] }, { partial: true }).filter(check => !check.passed).map(check => check.message));
  }
  return [...new Set(issues)];
}

interface RouteRequest {
  args: { city: string; stops: string[]; mode: string; leg_modes: string[] };
  key: string;
  legKeys: string[];
}
interface RouteRepair { date: string; key: string; stay?: true }

export function localDayEditReply(scope: DayPlanningScope, before: Itinerary | undefined, snapshot: ItinerarySnapshot): string {
  const { itinerary, report } = snapshot;
  const dayNumber = itinerary.days.findIndex((day) => day.date === scope.date) + 1;
  const day = itinerary.days[dayNumber - 1];
  const oldVisits = before?.days.find((day) => day.date === scope.date)?.items.filter((item) => item.type === "visit") ?? [];
  const visits = day?.items.filter((item) => item.type === "visit") ?? [];
  const city = itinerary.constraints?.destination;
  const match = (name: string, items: typeof visits) => items.find((item) => sameVisitName(item.name, name, city));
  const describe = (item: (typeof visits)[number]) => `${item.name}${item.time ? `（${item.time}${item.end_time ? `–${item.end_time}` : ""}）` : ""}`;
  const added = visits.filter((item) => !match(item.name, oldVisits)).map(describe);
  const removed = oldVisits.filter((item) => !match(item.name, visits)).map((item) => item.name);
  const moved = visits.flatMap((item) => {
    const old = match(item.name, oldVisits);
    return old && (old.time !== item.time || old.end_time !== item.end_time) ? [`${describe(old)} → ${describe(item)}`] : [];
  });
  const issues = report.issues.filter((issue) => issue.level !== "P2" &&
    (issue.date === scope.date || issue.day === dayNumber || issue.related_days?.includes(dayNumber)));
  return [
    `已保存${issues.length ? "草稿" : ""}「${itinerary.title}」v${itinerary.revision ?? 1}，修改第 ${scope.day_number ?? dayNumber} 天（${scope.date}）。${issues.length ? "本次修改尚未完成验收。" : ""}`,
    added.length ? `新增 ${added.join("、")}。` : undefined,
    removed.length ? `移除 ${removed.join("、")}。` : undefined,
    moved.length ? `时间调整 ${moved.join("、")}。` : undefined,
    issues.length ? ["本次涉及的待处理问题", "", ...issues.slice(0, 3).map((issue) => `- ${issue.message}`)].join("\n") : undefined,
    report.issues.some((issue) => issue.level !== "P2" && !issues.includes(issue)) ? "全程其他待处理事项见行程质量报告。" : undefined,
  ].filter(Boolean).join("\n\n");
}

/** 连续缺段可以合成一条查询。已查段、未定方式和无坐标的端点各自跳过。 */
export function pendingDayRouteRequests(day: ItineraryDay, city: string, evidence: TravelEvidenceStore, attempted: ReadonlySet<string> = new Set(), shortWalking = false): RouteRequest[] {
  const legs = day.schedule_input
    ? day.items.filter((item) => item.type === "transport").map((item) => ({ from: item.from, to: item.to, mode: item.transport_mode }))
    : dayRouteLegs(day).legs.map(({ from, to, slot }) => ({
      from: from.name, to: to.name, mode: slot?.transport_mode ?? (slot && /^(步行|徒步)/.test(slot.name) ? "walking" : undefined),
    }));
  const groups: { stops: string[]; modes: string[]; legKeys: string[] }[] = [];
  const seen = new Set(attempted);
  let group: typeof groups[number] | undefined;
  for (const { from, to, mode } of legs) {
    if (!from || !to || from === to || !mode || !["transit", "walking", "driving"].includes(mode)) {
      group = undefined;
      continue;
    }
    const candidates = evidence.routesForItinerary(from, to, city);
    const canWalk = shortWalking && day.schedule_input?.mode === "transit" && day.schedule_input.leg_modes === undefined && mode === "transit";
    if (scheduleRoute(candidates, mode, canWalk)) { group = undefined; continue; }
    const start = evidence.point(from, city), end = evidence.point(to, city);
    const requestedMode = canWalk && candidates.some((route) => route.mode === "driving" && route.request_mode === "transit" && route.distance_km <= 1)
      && !candidates.some((route) => route.mode === "walking") ? "walking" : mode;
    const key = evidenceId([city, from, to, requestedMode, start, end]);
    const returnStationLeg = day.day_type === "departure" && to === day.schedule_input?.return_station;
    if ((!start || !end) && !returnStationLeg || seen.has(key)) { group = undefined; continue; }
    seen.add(key);
    if (group?.stops.at(-1) !== from) {
      group = { stops: [from], modes: [], legKeys: [] };
      groups.push(group);
    }
    group.stops.push(to);
    group.modes.push(requestedMode);
    group.legKeys.push(key);
  }
  return groups.map(({ stops, modes, legKeys }) => ({ args: { city, stops, mode: modes[0]!, leg_modes: modes }, key: evidenceId(legKeys), legKeys }));
}

function pendingDayRouteRepair(itinerary: Itinerary, day: ItineraryDay, city: string, evidence: TravelEvidenceStore, shortWalking: boolean): RouteRepair | undefined {
  if (!day.date) return undefined;
  const names = day.items.flatMap((item) => {
    if (item.type === "visit" || item.type === "accommodation") return [item.name];
    return item.type === "transport" ? [item.from, item.to].filter((name): name is string => !!name) : [];
  });
  const key = evidenceId([day, evidence.usableEvidenceKeys(names, city).sort()]);
  if (day.schedule_input) {
    const stay = inheritedScheduleStay(itinerary, day.schedule_input, day.day_type);
    if (stay && !day.items.some((item) => item.type === "accommodation")) {
      return { date: day.date, stay: true, key: evidenceId([day, stay, evidence.usableEvidenceKeys([...names, stay], city).sort()]) };
    }
    const pending = day.items.some((item) => {
      if (item.type !== "transport" || !item.from || !item.to) return false;
      const route = scheduleRoute(evidence.routesForItinerary(item.from, item.to, city), item.transport_mode,
        shortWalking && day.schedule_input?.mode === "transit" && day.schedule_input.leg_modes === undefined && !item.route_verified);
      return route && (item.transport_mode !== route.mode || item.route_evidence_id !== route.id || item.route_verified !== true || item.planned_duration_min !== Math.max(1, Math.ceil(route.duration_min)));
    });
    return pending ? { date: day.date, key } : undefined;
  }
  try {
    const repaired = repairDayRoutes(day, evidence, city);
    return repaired.messages.some((message) => /(?:更新|补齐)交通/.test(message)) ? { date: day.date, key } : undefined;
  } catch {
    // 固定时刻等冲突由真实保存返回，确保用户能看到无法重算的原因。
    return { date: day.date, key };
  }
}

/** 查询只写证据；提交修订仍走单日保存。 */
export function pendingRouteRepairs(snapshot: ItinerarySnapshot, evidence: TravelEvidenceStore, travelNotes?: string): RouteRepair[] {
  const city = snapshot.itinerary.constraints?.destination;
  if (!city) return [];
  return snapshot.itinerary.days.flatMap((day) => pendingDayRouteRepair(snapshot.itinerary, day, city, evidence,
    travelNotes !== undefined && shortWalkingForDay(day, travelNotes)) ?? []);
}

export function nextRouteFollowUp(snapshot: ItinerarySnapshot, evidence: TravelEvidenceStore, options: {
  dates?: ReadonlySet<string>; maxQueries: number; queriedLegs: ReadonlySet<string>; attemptedRepairs: ReadonlySet<string>; travelNotes?: string;
}): { requests: RouteRequest[] } | { repair: RouteRepair } | undefined {
  const city = snapshot.itinerary.constraints?.destination;
  if (!city) return undefined;
  for (const day of snapshot.itinerary.days) {
    if (!day.date || options.dates && !options.dates.has(day.date)) continue;
    const shortWalking = options.travelNotes !== undefined && shortWalkingForDay(day, options.travelNotes);
    const repair = pendingDayRouteRepair(snapshot.itinerary, day, city, evidence, shortWalking);
    const canRepair = repair && !options.attemptedRepairs.has(repair.key);
    if (canRepair && repair.stay) return { repair };
    if (snapshot.itinerary.constraints?.require_routes && options.maxQueries > 0) {
      const requests = pendingDayRouteRequests(day, city, evidence, options.queriedLegs, shortWalking).slice(0, options.maxQueries);
      if (requests.length) return { requests };
    }
    if (canRepair) return { repair };
  }
  return undefined;
}
