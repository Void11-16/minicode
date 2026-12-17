import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createVisitInfoTool } from "../src/tools/place-visit-info.ts";
import { ToolRegistry } from "../src/tools/tool.ts";
import { ToolDiagnostics } from "../src/core/tool-diagnostics.ts";
import { summarizeToolDiagnostics } from "../src/eval/tool-diagnostics.ts";
import { TravelEvidenceStore } from "../src/tools/travel-evidence.ts";
import { createSaveItineraryTool, inspectItinerary } from "../src/tools/itinerary.ts";
import { parseItinerary } from "../src/tools/itinerary-schema.ts";
import { validateItinerary } from "../src/tools/itinerary-validator.ts";
import { buildDaySchedule } from "../src/tools/day-schedule.ts";
import { reconcileDayTasks } from "../src/core/day-tasks.ts";
import { updateTravelStateFromBrief, updateTravelStateFromSnapshot } from "../src/core/travel-state.ts";
import { extractOpeningFacts } from "../src/tools/opening-facts.ts";
import type { VisitInfoAssessment } from "../src/tools/visit-info-assessment.ts";
import { createSaveTravelBriefTool, createLoadTravelBriefTool } from "../src/tools/brief.ts";
import { ChatAgent } from "../src/agent/agent.ts";
import { Session } from "../src/core/session.ts";
import { activeDayTask } from "../src/core/day-tasks.ts";
import type { ChatProvider, LLMResult } from "../src/llm/provider.ts";

const city = "杭州", place = "清风博物馆", date = "2026-11-24", url = "https://museum.example/visit";
const source = (snippet: string) => ({ title: place, snippet, url });
const empty: typeof fetch = async () => new Response("无相关结果");

test("混合查询的游玩时长是顺带资料，不为未找到时长再消耗搜索或正文", async () => {
  let queries = 0;
  const tool = createVisitInfoTool(async () => { throw new Error("不应继续取数"); }, {
    name: "fixture", async search() { queries++; return [source("开放时间09:00-17:00；周一闭馆")]; },
  });
  let assessment: VisitInfoAssessment | undefined;
  const output = await tool.execute({ place, city, fields: ["hours", "closure", "visit_duration"] }, { workspace: ".", onVisitInfoAssessment: (value) => { assessment = value; } });
  assert.equal(queries, 1); assert.match(output, /hours: verified/);
  assert.deepEqual(assessment?.supported, ["closure", "hours"]);
  assert.deepEqual(assessment?.pending, ["visit_duration"]);
  assert.equal(assessment?.outcome, "partial");
});

test("没有公告也是一次完成的检索，未发现公告不增加verified字段", async () => {
  let queries = 0;
  const diagnostics = new ToolDiagnostics();
  const tool = createVisitInfoTool(async () => { throw new Error("不应再搜"); }, { name: "fixture", async search(query) {
    assert.match(query, /开放公告/); queries++; return [];
  } });
  const result = await diagnostics.run({ id: "notice-no-match", name: tool.name, arguments: "{}" }, 1,
    async () => ({ output: await tool.execute({ place, city, fields: ["notices"], visit_date: date }) }));
  assert.equal(queries, 1);
  assert.match(result.output, /本次公告检索未发现/);
  assert.match(result.output, /不等于已确认没有临时变化/);
  assert.equal(diagnostics.records[0]?.visit_info?.notices, "searched_no_match");
  assert.deepEqual(diagnostics.records[0]?.opening_fields?.extracted, []);
  const report = summarizeToolDiagnostics(diagnostics);
  assert.equal(report.opening.extracted_fields, 0);
  assert.equal(report.opening.searched_without_notice, 1);
  assert.equal("city" in diagnostics.records[0]!.visit_info!, false, "诊断不复制地点参数");
});

test("先取得时段后定向搜一次公告，公告为空不继续遍历全部引擎", async () => {
  const requests: string[] = [];
  const tool = createVisitInfoTool(async (input) => {
    requests.push(String(input));
    if (String(input) === url) return new Response(`<title>${place}</title><p>开放时间09:00-17:00</p>`);
    assert.match(String(input), /bing\.com/);
    assert.match(decodeURIComponent(String(input)), /开放公告/);
    return new Response("没有相关结果");
  }, { name: "fixture", async search() { return [source("开放时间09:00-17:00")]; } });
  let assessment: VisitInfoAssessment | undefined;
  await tool.execute({ place, city, fields: ["hours", "notices", "visit_duration"], visit_date: date }, { workspace: ".", onVisitInfoAssessment: (value) => { assessment = value; } });
  assert.equal(requests.length, 2);
  assert.equal(assessment?.requests, 3);
  assert.equal(assessment?.notices, "searched_no_match");
  assert.deepEqual(assessment?.supported, ["hours"]);
});

test("公告搜索被验证码阻断不能说未发现公告，也不能写无闭馆依据", async () => {
  const diagnostics = new ToolDiagnostics();
  const tool = createVisitInfoTool(async () => new Response("<title>安全验证</title>"));
  const result = await diagnostics.run({ id: "notice-blocked", name: tool.name, arguments: "{}" }, 1,
    async () => ({ output: await tool.execute({ place, city, fields: ["notices"], visit_date: date }) }));
  assert.match(result.output, /搜索失败/);
  assert.equal(diagnostics.records[0]?.visit_info?.notices, "not_checked");
  assert.equal(diagnostics.records[0]?.visit_info?.outcome, "blocked");
  assert.deepEqual(diagnostics.records[0]?.opening_fields?.extracted, []);
});

test("已找到的其他日期公告不充当本次访问日期的有效公告", async () => {
  const diagnostics = new ToolDiagnostics();
  const tool = createVisitInfoTool(empty, { name: "fixture", async search() { return [source("2026-11-05临时闭馆")]; } });
  await diagnostics.run({ id: "old-notice", name: tool.name, arguments: "{}" }, 1,
    async () => ({ output: await tool.execute({ place, city, fields: ["notices"], visit_date: date }) }));
  assert.deepEqual(diagnostics.records[0]?.opening_fields?.extracted, []);
  assert.equal(diagnostics.records[0]?.visit_info?.notices, "searched_no_match");
});

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "visit-info-progress-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const registry = new ToolRegistry(root).register(createSaveItineraryTool(root)).register(createVisitInfoTool(async () => new Response("<title>安全验证</title>")));
  const evidence = registry.evidence;
  await evidence.observePlaces("search_attractions", city, `${place} | 坐标 30.2000,120.1000`, "amap");
  const title = "缺资料仍交付基础安排", file = join(root, "plans", `${title}.json`);
  const constraints = { destination: city, expected_days: 1, start_date: date, end_date: date, require_accommodation: false, require_routes: false,
    require_place_evidence: true, requirements: { day_requirements: [{ day: 1, start: "10:00", end: "12:00", allow_early_finish: true }] } };
  await registry.execute("save_itinerary", JSON.stringify({ title, constraints, outline: [{ date, visits: [{ name: place }] }] }));
  const load = async () => parseItinerary(JSON.parse(await readFile(file, "utf8")));
  return { root, registry, evidence, title, file, load };
}

test("抓取全部失败仍保留排程并显示待确认，查询进度落盘后不再锁住可行性任务", async (t) => {
  const f = await setup(t);
  const output = await f.registry.execute("get_place_visit_info", JSON.stringify({ place, city, fields: ["hours", "closure"], visit_date: date }));
  assert.match(output, /搜索失败/);
  assert.equal(f.evidence.openingFactsFor(city, place).hours, undefined);
  assert.equal(f.evidence.visitFeasibility({ name: place }, city, date).checked, false);
  assert.equal(f.evidence.visitFeasibility({ name: place }, city, date).research_complete, true);
  await f.registry.execute("save_itinerary", JSON.stringify({ title: f.title, schedule: { date, visits: [{ name: place, duration_min: 120 }], start: "10:00", end: "12:00" } }));
  const fresh = new TravelEvidenceStore(f.root); await fresh.load();
  const inspected = inspectItinerary(await f.load(), fresh);
  assert.equal(inspected.itinerary.days[0]?.items.find((item) => item.type === "visit")?.opening_lookup?.outcome, "blocked");
  assert.deepEqual(inspected.report.issue_count.P0, 0); assert.deepEqual(inspected.report.issue_count.P1, 0);
  assert.equal(inspected.report.status, "needs_confirmation");
  assert.ok(inspected.report.issues.some((issue) => issue.code === "missing-opening-hours" && issue.kind === "pending"));
  assert.equal(inspected.itinerary.planning_layers?.checked_days, 0);
  const state = updateTravelStateFromSnapshot(updateTravelStateFromBrief(undefined, { title: f.title, destination: city, startDate: date, durationDays: 1, requireAccommodation: false }), { file: f.file, ...inspected });
  assert.equal(reconcileDayTasks(state).find((task) => task.layer === "feasibility")?.status, "saved");
});

test("已知当天闭馆仍拒绝排程，不能用查询结束或资料待确认绕过", async (t) => {
  const f = await setup(t), before = await readFile(f.file, "utf8");
  await f.evidence.observeOpening(city, place, [{ ...source(`${date}临时闭馆`), kind: "official" }], ["notices"]);
  assert.equal(f.evidence.visitFeasibility({ name: place }, city, date).research_complete, false);
  await assert.rejects(() => f.registry.execute("save_itinerary", JSON.stringify({ title: f.title, schedule: { date, visits: [{ name: place, duration_min: 120 }], start: "10:00", end: "12:00" } })), /闭馆/);
  assert.equal(await readFile(f.file, "utf8"), before);
});

test("明确局部窗口不推断其余时间关闭；完整时段或最后入场仍是硬边界", async () => {
  const evidence = new TravelEvidenceStore();
  await evidence.observePlaces("search_attractions", city, `${place} | 坐标 30.2000,120.1000`, "amap");
  const plan = parseItinerary({ title: "部分窗口", constraints: { destination: city, require_accommodation: false }, outline: [{ date, visits: [{ name: place }] }], days: [] });
  const input = { date, visits: [{ name: place, duration_min: 120 }], start: "14:00", end: "16:00" };
  await evidence.observeOpening(city, place, [{ ...source("开放时间：上午09:00-12:00（已知部分开放时段）"), kind: "official" }], ["hours"]);
  const partial = buildDaySchedule(plan, input, evidence);
  const visit = partial.items.find((item) => item.type === "visit")!;
  assert.equal(visit.time, "14:00"); assert.equal(visit.opening_hours?.coverage, "partial");
  const report = validateItinerary(parseItinerary({ ...plan, days: [partial] }));
  assert.ok(report.issues.some((issue) => issue.code === "opening-window-unconfirmed" && issue.kind === "pending" && issue.level === "P2"));
  assert.ok(!report.issues.some((issue) => issue.code === "outside-opening-hours"));

  const full = new TravelEvidenceStore();
  await full.observeOpening(city, place, [{ ...source("开放时间：上午09:00-12:00"), kind: "official" }], ["hours"]);
  assert.throws(() => buildDaySchedule(plan, input, full), /无法放进已知开放时间/);
  const admission = new TravelEvidenceStore();
  await admission.observeOpening(city, place, [{ ...source("开放时间：上午09:00-12:00（已知部分开放时段）；11:30停止入馆"), kind: "official" }], ["hours", "last_admission"]);
  assert.throws(() => buildDaySchedule(plan, input, admission), /无法放进已知开放时间/);
});

test("可信状态与覆盖独立，原文的实际馆名与来源冲突保留在证据中", () => {
  const [partial] = extractOpeningFacts(city, place, [{ ...source(`${place}\n开放时间：上午09:00-12:00（已知部分开放时段）`), kind: "official" }], ["hours"]);
  assert.equal(partial?.status, "verified"); assert.equal(partial?.coverage, "partial");
  assert.match(partial!.sources[0]!.subject_quote!, /清风博物馆/);
  const [conflict] = extractOpeningFacts(city, place, [{ ...source("开放时间09:00-17:00"), kind: "official" },
    { ...source("开放时间09:00-18:00"), url: "https://museum.example/other", kind: "official" }], ["hours"]);
  assert.equal(conflict?.status, "conflicting"); assert.equal(conflict?.coverage, "unknown");
  assert.equal(conflict?.alternatives?.length, 2);
});

test("真实Agent遇到三天的资料抓取失败和搜索源退避后仍完成排程，不重复查询", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "visit-info-agent-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const session = new Session(); session.setTravelMode(true);
  let http = 0, modelCalls = 0;
  const registry = new ToolRegistry(root).register(createSaveTravelBriefTool(root)).register(createLoadTravelBriefTool(root))
    .register(createSaveItineraryTool(root)).register(createVisitInfoTool(async () => { http++; return new Response("<title>安全验证</title>"); }));
  const names = [place, "清风公园", "清风花园"], dates = [date, "2026-11-25", "2026-11-26"], title = "资料失败后仍逐日交付";
  await registry.evidence.observePlaces("search_attractions", city, names.map((name, i) => `${name} | 坐标 ${30.2 + i * .01},120.1000`).join("\n"), "amap");
  const toolCall = (name: string, args: Record<string, unknown>): LLMResult => ({ type: "tool_calls", toolCalls: [{ id: `step-${++modelCalls}`, name, arguments: JSON.stringify(args) }] });
  const provider: ChatProvider = { name: "deterministic-delivery", chat: async () => "unused", async chatWithTools() {
    if (!session.travelState?.brief) return toolCall("save_travel_brief", { title, destination: city, startDate: dates[0], endDate: dates[2], durationDays: 3,
      requireAccommodation: false, requirements: { daily_window: { start: "10:00", end: "12:00" }, max_visits_per_day: 1 } });
    if (!session.travelState.itinerary?.planningLayers) return toolCall("save_itinerary", { title, outline: dates.map((day, i) => ({ date: day, visits: [{ name: names[i] }] })) });
    const task = activeDayTask(session.travelState);
    if (!task) return { type: "text", content: "三天安排已保存，开放资料待确认。" };
    assert.equal(task.layer, "schedule", "资料已尝试后不再让模型反复补查失败来源");
    const i = dates.indexOf(task.date);
    return toolCall("save_itinerary", { title, days: [{ date: task.date, available_start: "10:00", available_end: "12:00", items: [
      { id: `visit-${i}`, type: "visit", name: names[i], time: "10:00", end_time: "12:00" },
    ] }] });
  } };
  await new ChatAgent(session, provider, registry, root).run("规划杭州三天，每天10:00至12:00活动，查询开放资料；抓不到请保留安排并告知。", { maxToolRounds: 20 });
  const saved = parseItinerary(JSON.parse(await readFile(join(root, "plans", `${title}.json`), "utf8")));
  assert.equal(saved.days.length, 3);
  assert.equal(saved.planning_layers?.checked_days, 0);
  const refreshed = inspectItinerary(saved, registry.evidence);
  assert.ok(refreshed.itinerary.planning_layers?.days.every((day) => day.research_complete && day.feasibility === "pending"));
  assert.equal(http, 8, "前两处地点各四次上限，第三处来源退避不再发HTTP或卡住排程");
  assert.ok(modelCalls <= 7);
  const deferred = refreshed.itinerary.days[2]!.items[0]!.opening_lookup!;
  assert.equal(deferred.outcome, "blocked"); assert.equal(deferred.attempted, false); assert.equal(deferred.requests, 0);
  assert.equal(refreshed.report.issue_count.P0, 0); assert.equal(refreshed.report.issue_count.P1, 0);
});
