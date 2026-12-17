import type { Itinerary, ItineraryItem } from "./itinerary-schema.ts";
import type { ItineraryQualityReport } from "./itinerary-validator.ts";
import { materializedDay } from "./itinerary-planning.ts";
import { requiredVisitGoals } from "./required-visits.ts";
import { isConcreteStayName } from "./stay-policy.ts";

const routeIssues = new Set(["unverified-route", "missing-route-leg", "route-duration-too-short", "transfer-too-tight", "spatial-gap"]);

function evidenceKey(item: ItineraryItem, date: string): string {
  return item.type === "transport"
    ? JSON.stringify([date, item.type, item.from, item.to])
    : JSON.stringify([date, item.type, item.name]);
}

export function itineraryQualityState(plan: Itinerary, report: ItineraryQualityReport) {
  const scheduled = new Set<string>();
  const supported = new Set<string>();
  const overnight = new Set<string>();
  const visits = new Set<string>();
  const plannedRoutes = new Set<string>();
  const verifiedRoutes = new Set<string>();
  plan.days.forEach((day, index) => {
    const date = day.date ?? `D${index + 1}`;
    if (materializedDay(day)) scheduled.add(date);
    for (const item of day.items) {
      const key = evidenceKey(item, date);
      if (item.type === "visit" && item.time && (item.end_time || item.planned_duration_min)) visits.add(key);
      if (item.type === "accommodation" && item.stay_nights !== 0 && (item.evidence_verified || isConcreteStayName(item.name))) overnight.add(date);
      if (item.evidence_verified && ["visit", "accommodation", "meal"].includes(item.type)) supported.add(key);
      if (item.type === "transport") {
        plannedRoutes.add(key);
        if (item.route_verified) { supported.add(key); verifiedRoutes.add(key); }
      }
      if (item.opening_hours && item.opening_evidence_ids?.length) supported.add(`${key}:hours`);
      if (item.closure_verified) supported.add(`${key}:closure`);
    }
  });
  const goals = requiredVisitGoals(plan);
  const required = new Set(goals.filter((goal) => goal.status === "scheduled").map((goal) => goal.name));
  const reserved = new Set(goals.filter((goal) => goal.status === "scheduled" || goal.status === "reserved").map((goal) => goal.name));
  const outline = new Set(plan.planning_layers?.days.filter((day) => day.basic).map((day) => day.date)
    ?? plan.outline?.filter((day) => day.visits.length).map((day) => day.date) ?? []);
  const checked = new Set(plan.planning_layers?.days.filter((day) => day.feasibility === "checked").map((day) => day.date));
  const blocking = report.issues.filter((issue) => issue.level !== "P2");
  return { scheduled, supported, required, reserved, outline, checked, overnight, visits, plannedRoutes, verifiedRoutes,
    P0: report.issue_count.P0, P1: report.issue_count.P1, errors: blocking.filter((issue) => issue.level === "P1" && issue.kind !== "pending").length,
    nonRouteP1: blocking.filter((issue) => issue.level === "P1" && !routeIssues.has(issue.code)).length,
    missingStay: blocking.filter((issue) => issue.level === "P1" && issue.code === "missing-accommodation").length,
    budgetGaps: report.budget?.days.reduce((sum, day) => sum + day.gaps.length, 0) ?? 0 };
}

type QualityState = ReturnType<typeof itineraryQualityState>;

export function compareItineraryQuality(before: QualityState, after: QualityState, options: { authorizedRevision?: boolean } = {}): { regression: boolean; improved: boolean } {
  const loses = (old: ReadonlySet<string>, next: ReadonlySet<string>) => [...old].some((value) => !next.has(value));
  const gainedCoverage = after.scheduled.size > before.scheduled.size || after.required.size > before.required.size
    || after.reserved.size > before.reserved.size || (before.scheduled.size === 0 && after.outline.size > before.outline.size);
  const fillsStay = after.overnight.size > before.overnight.size && !loses(before.overnight, after.overnight)
    && after.missingStay < before.missingStay && !loses(before.visits, after.visits)
    && after.nonRouteP1 < before.nonRouteP1 && after.errors < before.errors;
  const lostRouteEvidence = [...before.verifiedRoutes].some((key) => after.plannedRoutes.has(key) && !after.verifiedRoutes.has(key));
  // 用户改变端点后允许待核验路线草稿，收尾必须补证；不允许丢失住宿、硬时间或沿用段证据。
  const routeDraft = options.authorizedRevision && after.nonRouteP1 <= before.nonRouteP1 && after.errors <= before.errors;
  const regression = loses(before.scheduled, after.scheduled) || loses(before.required, after.required) || loses(before.overnight, after.overnight)
    || loses(before.reserved, after.reserved) || loses(before.outline, after.outline)
    || lostRouteEvidence
    || after.missingStay > before.missingStay
    || after.P0 > before.P0 || (!gainedCoverage && !fillsStay && ((!routeDraft && after.P1 > before.P1) || after.errors > before.errors));
  const improved = gainedCoverage || fillsStay || after.P0 < before.P0 || after.P1 < before.P1 || after.errors < before.errors
    || after.checked.size > before.checked.size || after.supported.size > before.supported.size || after.budgetGaps < before.budgetGaps;
  return { regression, improved };
}

export function itineraryQualityProgress(before: Itinerary, beforeReport: ItineraryQualityReport, after: Itinerary, afterReport: ItineraryQualityReport, options?: { authorizedRevision?: boolean }) {
  return compareItineraryQuality(itineraryQualityState(before, beforeReport), itineraryQualityState(after, afterReport), options);
}
