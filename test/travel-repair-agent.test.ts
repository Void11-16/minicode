import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, readFile, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRepairSession, createTravelRepairAgent, assertRepairCandidate } from "../src/agent/travel-repair-agent.ts";
import { Session } from "../src/core/session.ts";
import { updateTravelStateFromBrief } from "../src/core/travel-state.ts";
import { createSaveItineraryTool } from "../src/tools/itinerary.ts";
import { createSaveTravelBriefTool, loadBriefForTitle } from "../src/tools/brief.ts";
import { parseItinerary } from "../src/tools/itinerary-schema.ts";

test("修复会话交接完整业务需求，历史与对象修改互相隔离", () => {
  const source = new Session();
  source.add("user", "历史查询过程");
  source.setTravelState(updateTravelStateFromBrief(undefined, {
    title: "三日游", destination: "杭州", durationDays: 3,
    mustVisit: ["西湖"], requirements: { day_requirements: [{ day: 2, end: "15:00" }] },
  }));
  const repair = createRepairSession(source, "/tmp/repair-agent");
  assert.deepEqual(repair.travelState, source.travelState);
  assert.equal(repair.history.length, 0);
  assert.notEqual(repair.id, source.id);
  assert.notEqual(repair.travelState, source.travelState);
  repair.setTravelState(updateTravelStateFromBrief(repair.travelState, { title: "三日游", destination: "杭州", durationDays: 3, mustVisit: ["西湖", "灵隐寺"] }));
  assert.deepEqual(source.travelState?.brief?.mustVisit, ["西湖"]);
});

test("修复候选必须保留其他日期、预算和必去，跨日移动同批生效", () => {
  const plan = parseItinerary({ title: "修复", travelers: 2, budget_per_person_yuan: 2000,
    constraints: { destination: "杭州", must_visit: ["甲园"] }, days: [
      { date: "2026-11-10", items: [{ id: "a", type: "visit", name: "甲园", time: "10:00", end_time: "12:00" }] },
      { date: "2026-11-11", items: [{ id: "b", type: "visit", name: "乙园", time: "10:00", end_time: "12:00" }] },
      { date: "2026-11-12", items: [{ id: "c", type: "visit", name: "丙园", time: "10:00", end_time: "12:00" }] },
    ] });
  const scope = { title: "修复", editableDates: ["2026-11-10", "2026-11-12"] };
  const removed = { ...plan, days: plan.days.map((day, index) => index === 0 ? { ...day, items: [] } : day) };
  const visit = plan.days[0]!.items[0]!;
  assert.throws(() => assertRepairCandidate(scope, removed, plan), /必去/);
  const moved = { ...removed, days: removed.days.map((day, index) => index === 2
    ? { ...day, items: [...day.items, { ...visit, time: "13:00", end_time: "15:00" }] } : day) };
  assert.doesNotThrow(() => assertRepairCandidate(scope, moved, plan));
  const changed = { ...moved, days: moved.days.map((day, index) => index === 1
    ? { ...day, items: day.items.map(item => ({ ...item, name: "未授权的新景点" })) } : day) };
  assert.throws(() => assertRepairCandidate(scope, changed, plan), /未授权修改日期/);
  assert.throws(() => assertRepairCandidate(scope, { ...moved, budget_per_person_yuan: undefined }, plan), /budget/);
});

test("工具入口保留需求，拒绝半完成必去删除且原文件不变，归档可分页读取", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "repair-boundary-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const title = "修复边界", date = "2026-11-10";
  await createSaveTravelBriefTool(workspace).execute({ title, destination: "杭州", startDate: date, endDate: date,
    travelers: 2, roomCount: 1, budgetTotalYuan: 4000, allowHotelChanges: false, requireAccommodation: false, mustVisit: ["甲园"] });
  await createSaveItineraryTool(workspace).execute({ title, constraints: { destination: "杭州" }, days: [
    { date, items: [{ id: "a", type: "visit", name: "甲园", time: "10:00", end_time: "18:00" }] },
  ] });
  const file = join(workspace, "plans", title + ".json"), before = await readFile(file, "utf8");
  const { tools } = createTravelRepairAgent({ source: new Session(), workspace, scope: { title, editableDates: [date] },
    provider: () => ({ name: "test", chat: async () => "" }) });
  await tools.execute("save_travel_brief", JSON.stringify({ title, destination: "杭州",
    requirements: { day_requirements: [{ day: 1, end: "15:00" }] } }));
  const brief = await loadBriefForTitle(workspace, title);
  assert.equal(brief?.budgetTotalYuan, 4000);
  assert.equal(brief?.allowHotelChanges, false);
  await assert.rejects(() => tools.execute("save_itinerary", JSON.stringify({ title,
    edits: [{ date, op: "remove", item_id: "a" }] })), /REPAIR_SCOPE|至少|日期/);
  assert.equal(await readFile(file, "utf8"), before);
  await mkdir(join(workspace, ".minicode/artifacts/test"), { recursive: true });
  await writeFile(join(workspace, ".minicode/artifacts/test/tool.txt"), "可读取的完整工具正文");
  assert.match(await tools.execute("read_file", JSON.stringify({ path: ".minicode/artifacts/test/tool.txt", byte_offset: 0, byte_limit: 100 })), /完整工具正文/);
  await assert.rejects(() => tools.execute("read_file", JSON.stringify({ path: "plans/" + title + ".json" })), /只允许读取工具归档/);
  const readOnly = createTravelRepairAgent({ source: new Session(), workspace, scope: { title, editableDates: [], readOnly: true },
    provider: () => ({ name: "test", chat: async () => "" }) });
  assert.equal(readOnly.tools.get("save_itinerary"), undefined);
  assert.equal(readOnly.tools.get("save_travel_brief"), undefined);
});

test("独立修复 Agent 经正常模型入口暴露修复工具，原规划历史不进入请求", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "travel-repair-agent-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const source = new Session();
  source.add("user", "不得传入修复模型的旧工具过程");
  let requests = 0;
  const { agent } = createTravelRepairAgent({
    source, workspace, scope: { title: "三日游", editableDates: [] },
    provider: (prompt) => ({
      name: "repair-fixture", systemPrompt: prompt, chat: async () => "完成",
      chatWithTools: async (history, definitions) => {
        requests++;
        assert.ok(!history.some(message => message.content.includes("不得传入")));
        assert.ok(definitions.some(tool => tool.name === "save_itinerary"));
        assert.ok(definitions.some(tool => tool.name === "get_place_visit_info"));
        assert.ok(!definitions.some(tool => tool.name === "bash"));
        assert.match(prompt, /跨日移动必须同批/);
        return { type: "text", content: "请提供要修复的已保存行程" };
      },
    }),
  });
  await agent.run("核对行程");
  assert.equal(requests, 1);
  assert.equal(source.history.length, 1);
});

test("批量排程经真实工具一次提交两个日期，失败或旧版本不会部分落盘", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "repair-batch-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const title = "跨日修复", dates = ["2026-11-10", "2026-11-11"];
  const { tools } = createTravelRepairAgent({ source: new Session(), workspace,
    scope: { title, editableDates: dates }, provider: () => ({ name: "test", chat: async () => "" }) });
  await tools.evidence.observePlaces("search_attractions", "杭州",
    "甲园 | 坐标 30.2000,120.1000\n乙园 | 坐标 30.2010,120.1000\n丙园 | 坐标 30.2020,120.1000", "amap");
  await createSaveTravelBriefTool(workspace).execute({ title, destination: "杭州", startDate: dates[0], endDate: dates[1],
    requireAccommodation: false, returnLastDay: false, mustVisit: ["甲园"] });
  await createSaveItineraryTool(workspace).execute({ title, constraints: { destination: "杭州", require_routes: false },
    days: [
      { date: dates[0], items: [{ id: "a", name: "甲园", type: "visit", time: "10:00", end_time: "12:00" }, { id: "b", name: "乙园", type: "visit", time: "13:00", end_time: "18:00" }] },
      { date: dates[1], items: [{ id: "c", name: "丙园", type: "visit", time: "10:00", end_time: "18:00" }] },
    ] }, { workspace, evidence: tools.evidence });
  const file = join(workspace, "plans", title + ".json");
  const before = await readFile(file, "utf8");
  const schedules = [
    { date: dates[0], visits: [{ name: "乙园", duration_min: 180 }], mode: "walking" },
    { date: dates[1], visits: [{ name: "丙园", duration_min: 120 }, { name: "甲园", duration_min: 180 }], mode: "walking" },
  ];
  await assert.rejects(() => tools.execute("save_itinerary", JSON.stringify({ title,
    schedules: [schedules[0], { ...schedules[1], visits: [{ name: "丙园", duration_min: 120 }] }] })), /必去/);
  assert.equal(await readFile(file, "utf8"), before);
  await tools.execute("save_itinerary", JSON.stringify({ title, schedules }));
  const after = parseItinerary(JSON.parse(await readFile(file, "utf8")));
  assert.equal(after.days[0]!.items.some(item => item.name === "甲园"), false);
  assert.ok(after.days[1]!.items.some(item => item.type === "visit" && item.name === "甲园"));
  assert.equal(after.revision, (JSON.parse(before).revision ?? 0) + 1);
  const committed = await readFile(file, "utf8");
  await assert.rejects(() => tools.execute("save_itinerary", JSON.stringify({ title, expected_revision: 0, schedules })), /版本冲突/);
  assert.equal(await readFile(file, "utf8"), committed);
  await Promise.all([
    tools.execute("save_travel_brief", JSON.stringify({ title, destination: "杭州",
      requirements: { day_requirements: [{ day: 1, end: "15:00" }] } })),
    tools.execute("save_travel_brief", JSON.stringify({ title, destination: "杭州",
      requirements: { day_requirements: [{ day: 2, start: "10:00" }] } })),
  ]);
  assert.deepEqual((await loadBriefForTitle(workspace, title))?.requirements?.day_requirements,
    [{ day: 1, end: "15:00" }, { day: 2, start: "10:00" }]);
});
