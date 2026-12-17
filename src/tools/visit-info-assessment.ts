import { isHistoricalOpening, lastAdmissionFor, openingHoursFor, type OpeningFact, type OpeningField } from "./opening-facts.ts";
import { scopeApplies } from "./opening-schedule.ts";
import type { PlaceLookupResult, PlaceSearchAttempt } from "./place-sources.ts";
import type { VisitInfoField } from "./travel-query.ts";

export type VisitLookupOutcome = "supported" | "partial" | "conflicting" | "blocked" | "unreadable" | "no_relevant_source" | "unresolved";
export interface VisitInfoAssessment {
  readonly city: string;
  readonly place: string;
  readonly visit_date?: string;
  readonly requested: readonly VisitInfoField[];
  readonly supported: readonly VisitInfoField[];
  readonly pending: readonly VisitInfoField[];
  readonly outcome: VisitLookupOutcome;
  readonly notices: "not_requested" | "found" | "searched_no_match" | "not_checked";
  readonly source_count: number;
  readonly body_count: number;
  readonly requests: number;
  readonly attempted: boolean;
  readonly observed_at: number;
}

/** “有依据”和“足以支持本次日期”分开，旧公告不能充当当天公告。 */
export function applicableOpeningFact(fact: OpeningFact, day?: string): boolean {
  if (fact.status !== "verified") return false;
  if (fact.field === "hours") return day ? Boolean(openingHoursFor(fact, day)) : !isHistoricalOpening(fact);
  if (fact.field === "closure" && fact.value) return scopeApplies(fact.value, day);
  if (fact.field === "last_admission" && day) return Boolean(lastAdmissionFor(fact, day));
  if (fact.field === "notices" && fact.value && day) return fact.value.closed_dates.includes(day)
    || fact.value.closed_ranges.some((range) => day >= range.start && (!range.end || day <= range.end));
  return true;
}

export function noticeSearchCompleted(searches: readonly PlaceSearchAttempt[]): boolean {
  return searches.some((search) => /(?:^|\s)(?:开放公告|闭馆公告|开放通知|闭馆通知)(?:\s|$)/.test(search.query) && (search.status === "returned" || search.status === "empty"));
}

/** 没有公告是检索结论，不是“已核实永不闭馆”；顺带的时长不延长资料查询。 */
export function visitLookupEnough(fields: readonly VisitInfoField[], facts: readonly OpeningFact[], durations: readonly unknown[], searches: readonly PlaceSearchAttempt[], day?: string): boolean {
  if (fields.length === 1 && fields[0] === "visit_duration") return durations.length > 0;
  const supported = new Set(facts.filter((fact) => applicableOpeningFact(fact, day)).map((fact) => fact.field));
  return fields.every((field) => field === "visit_duration" || field === "notices" && noticeSearchCompleted(searches) || supported.has(field as OpeningField));
}

export function assessVisitInfo(input: {
  readonly city: string; readonly place: string; readonly day?: string; readonly fields: readonly VisitInfoField[];
  readonly facts: readonly OpeningFact[]; readonly result: PlaceLookupResult;
}): VisitInfoAssessment {
  const supported = input.fields.filter((field) => field === "visit_duration" ? input.result.duration.length > 0
    : input.facts.some((fact) => fact.field === field && applicableOpeningFact(fact, input.day)));
  const pending = input.fields.filter((field) => !supported.includes(field));
  const readable = input.result.sources.some((source) => source.content_kind === "page");
  const errors = input.result.errors.join(" ");
  const outcome: VisitLookupOutcome = supported.length ? pending.length ? "partial" : "supported"
    : input.facts.some((fact) => input.fields.includes(fact.field) && fact.status === "conflicting") ? "conflicting"
    : /验证码|验证页面|CAPTCHA|退避|暂不可用|HTTP (?:401|403|429)/i.test(errors) ? "blocked"
    : !readable && /正文/.test(errors) ? "unreadable"
    : input.result.sources.length === 0 && !input.result.errors.length ? "no_relevant_source" : "unresolved";
  return { city: input.city, place: input.place, ...(input.day ? { visit_date: input.day } : {}), requested: [...input.fields], supported, pending, outcome,
    notices: !input.fields.includes("notices") ? "not_requested" : supported.includes("notices") ? "found"
      : noticeSearchCompleted(input.result.searches) ? "searched_no_match" : "not_checked",
    source_count: input.result.sources.length, body_count: input.result.sources.filter((source) => source.content_kind === "page").length,
    requests: input.result.requests, attempted: input.result.requests > 0 || input.result.searches.length > 0, observed_at: input.result.observedAt };
}

/** 从磁盘读取只接受宿主已知字段；不以模型填写的状态赋予事实可信性。 */
export function validVisitInfoAssessment(value: unknown): value is VisitInfoAssessment {
  if (!value || typeof value !== "object") return false;
  const row = value as VisitInfoAssessment, fields = ["hours", "closure", "last_admission", "sessions", "notices", "visit_duration"];
  return typeof row.city === "string" && row.city.length <= 500 && typeof row.place === "string" && row.place.length <= 500 && Number.isFinite(row.observed_at) && typeof row.attempted === "boolean"
    && (row.visit_date === undefined || /^\d{4}-\d{2}-\d{2}$/.test(row.visit_date))
    && [row.requested, row.supported, row.pending].every((list) => Array.isArray(list) && list.length <= 6 && list.every((field) => fields.includes(field)))
    && row.requested.length > 0 && row.supported.every((field) => row.requested.includes(field))
    && row.pending.every((field) => row.requested.includes(field) && !row.supported.includes(field))
    && row.requested.every((field) => row.supported.includes(field) || row.pending.includes(field))
    && ["supported", "partial", "conflicting", "blocked", "unreadable", "no_relevant_source", "unresolved"].includes(row.outcome)
    && ["not_requested", "found", "searched_no_match", "not_checked"].includes(row.notices)
    && [row.source_count, row.body_count, row.requests].every((n) => Number.isSafeInteger(n) && n >= 0) && row.body_count <= row.source_count;
}

export function visitInfoAssessmentText(row: VisitInfoAssessment): string {
  const label = { supported: "取得所需资料", partial: "取得部分资料", conflicting: "来源规则不一致", blocked: "来源访问受阻", unreadable: "正文不可读", no_relevant_source: "未找到相关来源", unresolved: "未取得可采用字段" }[row.outcome];
  return `本次参观资料查询：${label}；可用字段 ${row.supported.join("、") || "暂无"}；待确认 ${row.pending.join("、") || "暂无"}。`
    + (row.notices === "searched_no_match" ? "本次公告检索未发现适用于访问日期的闭馆公告，不等于已确认没有临时变化。" : "")
    + (row.pending.length ? "未知资料不等于关闭；保留已知安排与待确认项，不以资料缺失阻止继续规划。" : "");
}
