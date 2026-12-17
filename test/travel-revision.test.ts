import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatAgent } from "../src/agent/agent.ts";
import { createTravelRepairAgent } from "../src/agent/travel-repair-agent.ts";
import { localEditAcceptanceIssues } from "../src/agent/travel-finalization.ts";
import { dayRevisionRequirements } from "../src/core/travel-revision.ts";
import { localDayEditScope } from "../src/core/day-tasks.ts";
import { Session } from "../src/core/session.ts";
import { updateTravelStateFromBrief, updateTravelStateFromSnapshot } from "../src/core/travel-state.ts";
import { createDefaultRegistry } from "../src/tools/all.ts";
import { createSaveTravelBriefTool, loadBriefForTitle } from "../src/tools/brief.ts";
import { createSaveItineraryTool } from "../src/tools/itinerary.ts";
import { parseItinerary, type ItineraryDay } from "../src/tools/itinerary-schema.ts";
import { validateItinerary } from "../src/tools/itinerary-validator.ts";
import { checkRequirements, parseRequirements } from "../src/tools/travel-requirements.ts";
import type { ChatProvider, LLMResult } from "../src/llm/provider.ts";

const date = "2026-11-19", next = "2026-11-20", title = "修改验收", hotel = "北京友谊酒店";
const visit = (name: string, time: string, end_time: string) => ({ id: name, type: "visit" as const, name, time, end_time });
const oldDay: ItineraryDay = { date, items: [visit("甲园", "10:00", "11:00"), visit("乙园", "11:00", "12:00"), { id: "hotel", type: "accommodation", name: hotel, time: "12:10", stay_nights: 1 }] };
const otherDay: ItineraryDay = { date: next, items: [visit("丙园", "10:00", "12:00")] };
const orderRequest = `${date}当天想先游览「乙园」，再游览「甲园」，两个都保留在当天，原来的游览时长不要缩短，请调整衔接路线和时间。`;
const call = (id: string, args: Record<string, unknown>): LLMResult => ({ type: "tool_calls", toolCalls: [{ id, name: "save_itinerary", arguments: JSON.stringify(args) }] });

async function fixture(t: TestContext, missingStay = false) {
  const root = await mkdtemp(join(tmpdir(), "revision-acceptance-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tools = createDefaultRegistry({ workspace: root, writeRoot: root, allowCommands: false });
  await tools.evidence.observePlaces("search_attractions", "北京", "甲园 | 坐标 39.9000,116.4000 | 开放时间 08:00-20:00\n乙园 | 坐标 39.9001,116.4000 | 开放时间 08:00-20:00\n丙园 | 坐标 39.9002,116.4000 | 开放时间 08:00-20:00", "amap");
  await tools.evidence.observePlaces("search_stays", "北京", `${hotel} | 坐标 39.9003,116.4000 | 评分 4.8`, "amap");
  for (const from of ["甲园", "乙园", "丙园", hotel]) for (const to of ["甲园", "乙园", "丙园", hotel]) if (from !== to) {
    await tools.evidence.observeRoutes([{ city: "北京", from, to, mode: "walking", request_mode: "walking", duration_min: 1, distance_km: .04, estimated: false, from_point: tools.evidence.point(from, "北京")!, to_point: tools.evidence.point(to, "北京")! }]);
  }
  await createSaveTravelBriefTool(root).execute({ title, destination: "北京", durationDays: 2, travelers: 2, roomCount: 1, budgetTotalYuan: 4000, requireAccommodation: true,
    mustVisit: ["甲园"], requirements: { allow_early_finish: true } });
  await createSaveItineraryTool(root).execute({ title, constraints: { destination: "北京", expected_days: 2, require_routes: false, require_place_evidence: false, recommendations: false }, days: [missingStay ? { ...oldDay, items: oldDay.items.slice(0, 2) } : oldDay, otherDay] }, { workspace: root, evidence: tools.evidence });
  const file = join(root, "plans", `${title}.json`), load = async () => parseItinerary(JSON.parse(await readFile(file, "utf8")));
  const plan = await load(), brief = await loadBriefForTitle(root, title), source = new Session(); source.setTravelMode(true); source.setWorkspace(root);
  source.setTravelState(updateTravelStateFromSnapshot(updateTravelStateFromBrief(undefined, { ...brief }), { itinerary: plan, report: validateItinerary(plan), file }));
  return { root, tools, source, load, plan, file };
}

test("新目标按实际时间验收，改数组顺序/备注/虚报时长均不能通过", () => {
  const requirements = parseRequirements({ day_requirements: [{ day: 1, visit_order: ["乙园", "甲园"], visit_durations: [{ name: "乙园", min_minutes: 90 }] }] }, 1, "修改");
  const plan = parseItinerary({ title: "修改", days: [{ date, items: [visit("乙园", "11:00", "12:00"), visit("甲园", "10:00", "11:00")] }] });
  assert.equal(checkRequirements(plan, requirements).filter(c => !c.passed).length, 2);
  const fake = { ...plan, days: [{ date, items: plan.days[0]!.items.map(i => ({ ...i, note: "已延长并调换", planned_duration_min: 90 })) }] };
  assert.equal(checkRequirements(fake, requirements).filter(c => !c.passed).length, 2);
  const correct = { ...plan, days: [{ date, items: [visit("乙园", "10:00", "11:30"), visit("甲园", "11:30", "12:30")] }] };
  assert.ok(checkRequirements(correct, requirements).every(c => c.passed));
  for (const invalid of [{ visit_order: ["甲园", "甲园"] }, { visit_durations: [{ name: "甲园", min_minutes: -1 }] }, { visit_durations: [{ name: "甲园", min_minutes: 90, source: "自报" }] }]) {
    assert.throws(() => parseRequirements({ day_requirements: [{ day: 1, ...invalid }] }, 1, "invalid"));
  }
});

test("自然日期修改的范围与目标可确定，未指定日期和疑问不猜测执行", async (t) => {
  const f = await fixture(t);
  const samples = [orderRequest, `${date}当天的「甲园」想多逛30分钟，请确保实际游览至少90分钟。`, `${date}这天想晚些出门，全部活动都不要早于11:00开始。不用为凑满一天硬加景点。`, `${date}这天需要16:15前结束全部活动和市内交通，之后留白休息。`];
  for (const request of samples) {
    assert.equal(localDayEditScope(f.source.travelState, request)?.date, date);
    assert.ok(dayRevisionRequirements(request, f.plan, date, 1));
  }
  assert.equal(localDayEditScope(f.source.travelState, "想多逛30分钟"), undefined);
  assert.equal(localDayEditScope(f.source.travelState, `${date}能否多逛30分钟？`), undefined);
  assert.deepEqual(dayRevisionRequirements(samples[1]!, f.plan, date, 1)?.visit_durations, [{ name: "甲园", min_minutes: 90 }]);
});

for (const variant of ["fresh-context", "repair-agent"]) test(`${variant}共用目标固化、真实顺序验收与非退化保护，不得以旧strict收尾`, async t => {
  const f = await fixture(t);
  if (variant === "repair-agent") await f.tools.evidence.observePlaces("search_attractions", "北京", "丙园 | 坐标 39.9002,116.4000 | 开放时间 08:00-20:00", "amap");
  let requests = 0;
  const provider: ChatProvider = { name: "revision-fixture", chat: async () => "unused", chatWithTools: async (_history, definitions) => {
    requests++;
    const brief = await loadBriefForTitle(f.root, title);
    assert.deepEqual(brief?.requirements?.day_requirements?.[0]?.visit_order, ["乙园", "甲园"]);
    assert.equal(brief?.budgetTotalYuan, 4000);
    if (variant === "repair-agent") {
      const properties = definitions.find(tool => tool.name === "save_itinerary")!.parameters.properties as Record<string, unknown>;
      for (const invalid of ["merge", "strict", "outline", "days"]) assert.equal(properties[invalid], undefined, `不得暴露专用工具不接受的${invalid}`);
      assert.ok(properties.schedules);
    }
    if (requests > 2) throw new Error("验收已通过，不应继续调用");
    return call(`attempt-${requests}`, { title, schedule: { date, start: "10:00", end: "18:00", start_place: hotel, end_place: hotel, mode: "walking", visits: (requests === 1 ? ["甲园", "乙园"] : ["乙园", "甲园"]).map(name => ({ name, duration_min: 60 })) } });
  } };
  const agent = variant === "repair-agent" ? createTravelRepairAgent({ source: f.source, workspace: f.root, scope: { title, editableDates: [date] }, provider: () => provider }).agent : new ChatAgent(f.source, provider, f.tools, f.root);
  const reply = await agent.run(orderRequest, { maxToolRounds: 8 });
  const saved = await f.load(), visits = saved.days[0]!.items.filter(i => i.type === "visit");
  assert.equal(requests, 2, reply);
  assert.deepEqual(visits.map(i => i.name), ["乙园", "甲园"]);
  assert.ok(visits[0]!.end_time! <= visits[1]!.time!);
  assert.deepEqual(saved.days[1], f.plan.days[1]);
  assert.equal(validateItinerary(saved).issue_count.P1, 0);
  assert.match(reply, /已保存/);
  assert.doesNotMatch(reply, /各日期已按独立额度|尚未完成验收/);
});

test("显式锁定日期在绑定证据前校验，不能靠保留旧日掩盖真正的越权参数", async t => {
  const f = await fixture(t), before = await readFile(f.file, "utf8");
  await assert.rejects(() => createSaveItineraryTool(f.root).execute({ title, days: [{ date: next, items: [visit("未授权景点", "10:00", "12:00")] }], merge: true }, { workspace: f.root, evidence: f.tools.evidence, lockedItineraryDates: [next] }), /未授权修改日期/);
  assert.equal(await readFile(f.file, "utf8"), before);
});

test("新目标已满足也不能用丢失住宿替换旧问题，候选原子拒绝", async t => {
  const f = await fixture(t);
  const patch = { day: 1, visit_order: ["乙园", "甲园"] };
  await createSaveTravelBriefTool(f.root).execute({ title, destination: "北京", requirements: { allow_early_finish: true, day_requirements: [patch] }, travelers: 2, roomCount: 1, budgetTotalYuan: 4000, requireAccommodation: true, durationDays: 2, mustVisit: ["甲园"] });
  const before = await readFile(f.file, "utf8");
  await assert.rejects(() => createSaveItineraryTool(f.root).execute({ title, days: [{ date, items: [visit("乙园", "10:00", "11:00"), visit("甲园", "11:00", "12:00")] }], merge_mode: "replace_day" }, { workspace: f.root, evidence: f.tools.evidence, protectItineraryQuality: true, revisionRequirements: patch }), /ITINERARY_QUALITY_REGRESSION/);
  assert.equal(await readFile(f.file, "utf8"), before);
});

test("模型不能放宽宿主固化的新截止时间或自行新增景点上限", async t => {
  const f = await fixture(t);
  const briefFile = join(f.root, "plans/briefs", `${title}.json`), before = await readFile(briefFile, "utf8");
  const context = { workspace: f.root, dayPlanningScope: { title, date, locked_dates: [next], day_number: 1, edit: "update" as const }, revisionRequirements: { day: 1, end: "16:15", allow_early_finish: true } };
  for (const patch of [{ day: 1, end: "18:00" }, { day: 1, end: "16:15", max_visits_per_day: 1 }]) {
    await assert.rejects(() => createSaveTravelBriefTool(f.root).execute({ title, destination: "北京", requirements: { day_requirements: [patch] } }, context), /不得放宽或自行增加/);
    assert.equal(await readFile(briefFile, "utf8"), before);
  }
});

test("保存后仍缺住宿不能直接结束，继续模型修复并复验同一目标", async t => {
  const f = await fixture(t, true);
  let requests = 0;
  const provider: ChatProvider = { name: "pending-edit", chat: async () => "unused", chatWithTools: async () => {
    requests++;
    if (requests === 2) return { type: "text", content: "已经全部完成" };
    if (requests > 3) throw new Error("不应在已验收后继续");
    return call(`save-${requests}`, { title, days: [{ date, items: [visit("甲园", "10:00", "11:30"), visit("乙园", "11:31", "12:31"), ...(requests === 3 ? [{ type: "accommodation", name: hotel, time: "12:40", stay_nights: 1 }] : [])] }], merge: true });
  } };
  const reply = await new ChatAgent(f.source, provider, f.tools, f.root).run(`${date}当天的「甲园」想多逛30分钟，请确保实际游览至少90分钟。`, { maxToolRounds: 8 });
  assert.equal(requests, 3, reply);
  const plan = await f.load();
  assert.ok(plan.days[0]!.items.some(i => i.type === "accommodation"));
  assert.equal(validateItinerary(plan).issue_count.P1, 0);
  assert.doesNotMatch(reply, /尚未完成验收|已经全部完成/);
  const bad = { ...plan, days: [{ ...plan.days[0]!, items: plan.days[0]!.items.filter(i => i.type !== "accommodation") }, plan.days[1]!] };
  assert.ok(localEditAcceptanceIssues({ title, date, locked_dates: [next] }, { itinerary: bad, report: validateItinerary(bad), file: f.file }).some(message => message.includes("住宿")));
});
