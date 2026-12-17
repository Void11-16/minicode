import type { Tool } from "./tool.ts";
import { requireString } from "./tool.ts";
import { normalizeVisitInfoArgs, VISIT_INFO_FIELDS, type VisitInfoField } from "./travel-query.ts";
import { annotateToolCall, observePageError } from "../core/tool-diagnostics.ts";
import { extractOpeningFacts, isHistoricalOpening, type OpeningField } from "./opening-facts.ts";
import { PlaceSourceClient, type PlaceSearchProvider } from "./place-sources.ts";
import { renderDurationHints } from "./visit-duration.ts";
import { applicableOpeningFact, assessVisitInfo, visitInfoAssessmentText, visitLookupEnough } from "./visit-info-assessment.ts";

const KEYWORDS: Record<VisitInfoField, string> = { hours: "开放时间", closure: "闭馆时间", last_admission: "停止入场", sessions: "演出时间", notices: "开放公告", visit_duration: "游玩时长" };

/** 只补参观资料缺口；同页其他字段顺带提取，不为可选时长额外增加搜索。 */
export function createVisitInfoTool(fetchFn: typeof fetch = fetch, provider?: PlaceSearchProvider, sources = new PlaceSourceClient(fetchFn, provider)): Tool {
  return {
    name: "get_place_visit_info",
    supportsRoutineVisitInfo: true,
    description: "补查已选地点的开放时段、闭馆日、最后入场、场次、临时公告及游玩时长。仅查询缺失fields，已有字段复用；同页资料一起保存。时长无依据可用注明来源的类型经验值。口碑/排队/招牌菜用get_place_reviews。",
    parameters: { type: "object", properties: {
      place: { type: "string", description: "实体名，不拼接开放时间等检索词" }, city: { type: "string", description: "所在城市" },
      fields: { type: "array", minItems: 1, items: { type: "string", enum: [...VISIT_INFO_FIELDS] }, description: "只查所缺开放字段，省略则由地点类型推断。游玩时长用visit_duration，门票参考价和坐标使用地点检索。" },
      visit_date: { type: "string", description: "实际访问日期YYYY-MM-DD，临时公告查询时提供" },
      refresh: { type: "boolean", description: "明确重新核实时使用，仍受同地点请求预算限制" },
    }, required: ["place"] },
    async execute(raw, ctx) {
      const args = normalizeVisitInfoArgs(raw), city = typeof args.city === "string" ? args.city.trim() : "";
      const inputPlace = requireString(args, "place"), place = ctx?.evidence?.canonicalPlaceName(inputPlace, city) ?? inputPlace, fields = args.fields as VisitInfoField[];
      const opening = fields.filter((f): f is OpeningField => f !== "visit_duration");
      const visitDate = typeof args.visit_date === "string" ? args.visit_date : undefined;
      const applicable = (fact: Parameters<typeof applicableOpeningFact>[0]) => applicableOpeningFact(fact, visitDate);
      const missing = (items: Parameters<typeof extractOpeningFacts>[2], duration: readonly unknown[]): VisitInfoField[] => {
        const facts = extractOpeningFacts(city, place, items, opening);
        return fields.filter((field) => field === "visit_duration" ? duration.length === 0
          : !facts.some((fact) => fact.field === field && applicable(fact)));
      };
      const result = await sources.collect({ place, city, kind: "visit", openingFields: opening, duration: true, refresh: args.refresh === true,
        enough: (items, duration, searches) => visitLookupEnough(fields, extractOpeningFacts(city, place, items, opening), duration, searches, visitDate),
        // 下一来源围绕当前缺口，避免要求一个结果同时命中闭馆、场次和时长等词。
        suffix: (items, duration) => {
          const needed = missing(items, duration);
          const focus = (["hours", "closure", "sessions", "last_admission", "notices", "visit_duration"] as const).find((field) => needed.includes(field)) ?? "hours";
          return focus === "notices" && visitDate ? `${KEYWORDS.notices} ${visitDate}` : KEYWORDS[focus];
        } }, ctx);
      for (const error of result.page_errors) observePageError(error.host, error.code, error.message);
      const interrupted = result.errors.length > 0;
      const facts = ctx?.evidence ? await ctx.evidence.observeOpening(city, place, result.sources, opening, interrupted || Boolean(args.visit_date), result.observedAt)
        : extractOpeningFacts(city, place, result.sources, opening, undefined, result.observedAt);
      const verified = facts.filter(applicable);
      const assessment = assessVisitInfo({ city, place, day: visitDate, fields, facts, result });
      ctx?.onVisitInfoAssessment?.(assessment);
      annotateToolCall({ visit_info: { requested: assessment.requested, supported: assessment.supported, pending: assessment.pending, outcome: assessment.outcome,
        notices: assessment.notices, source_count: assessment.source_count, body_count: assessment.body_count, requests: assessment.requests, attempted: assessment.attempted } });
      annotateToolCall({ opening_fields: { requested: opening, retrieved_sources: result.sources.filter((s) => s.url).length,
        body_sources: result.sources.filter((s) => s.content_kind === "page").length,
        extracted: verified.filter((f) => opening.includes(f.field)).map((f) => f.field), evidence_ids: verified.map((f) => f.id) } });
      if (!result.sources.length && !result.duration.length && interrupted) return `「${place}」的参观信息搜索失败（${result.errors.join("; ")}），本次未完成资料查询，不记为已查无依据。\n${visitInfoAssessmentText(assessment)}`;
      const shown = (field: OpeningField) => field !== "notices" || assessment.notices !== "searched_no_match";
      const summary = ctx?.evidence?.openingSummary(city, place, [...new Set([...opening, ...verified.map((fact) => fact.field)])].filter(shown), visitDate)
        ?? facts.filter((f) => shown(f.field) && (!interrupted || f.status !== "not_found")).map((f) => `${f.field}: ${f.status}${f.value === undefined ? "" : ` ${JSON.stringify(f.value)}`} evidence_id=${f.id}`).join("\n");
      const unconfirmed = opening.filter((field) => !verified.some((fact) => fact.field === field));
      return [
        `「${place}」的参观资料（开放条件以来源原文为准）：`,
        visitInfoAssessmentText(assessment),
        ...result.sources.slice(0, 5).map((s, i) => `${i + 1}. ${s.title}\n   ${s.snippet}${s.url ? `\n   来源 ${s.url}` : ""}`),
        ...(summary ? [`开放字段证据（逐字段保存，未知不等于关闭；场地开放与表演场次分开）：\n${summary}`] : []),
        renderDurationHints(result.duration),
        ...(fields.includes("visit_duration") && !result.duration.length ? ["未找到可引用的游玩时长参考，保持待确认，不编造时长。"] : []),
        ...(facts.some((fact) => isHistoricalOpening(fact)) ? ["仅历史参考：过期时段不适用于当前排程。"] : []),
        ...(interrupted && unconfirmed.length ? [`开放信息查询受阻，待确认字段：${unconfirmed.join("、")}。已取得的有效字段仍可使用。${result.errors.length ? `原因：${[...new Set(result.errors)].slice(0, 2).join("；")}` : ""}`] : []),
      ].filter(Boolean).join("\n");
    },
  };
}
