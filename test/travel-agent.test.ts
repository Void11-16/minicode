import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtemp, readFile, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createTravelAgent, DualTravelAgent, routeTravelTurn } from "../src/agent/travel-agent.ts";
import { TurnAbortedError } from "../src/agent/agent.ts";
import { Session } from "../src/core/session.ts";
import { updateTravelStateFromBrief, updateTravelStateFromSnapshot } from "../src/core/travel-state.ts";
import { createExecutionBudget } from "../src/core/execution-budget.ts";
import { createDefaultRegistry } from "../src/tools/all.ts";
import { createSaveTravelBriefTool } from "../src/tools/brief.ts";
import { createSaveItineraryTool } from "../src/tools/itinerary.ts";
import { validateItinerary } from "../src/tools/itinerary-validator.ts";
import { parseItinerary } from "../src/tools/itinerary-schema.ts";
import { evidenceId } from "../src/tools/travel-evidence.ts";
import { ConfigStore } from "../src/config/config.ts";
import { JsonFileSessionStore } from "../src/storage/session-store.ts";
import { startWebServer } from "../src/web/server.ts";
import { AgentRuntime } from "../src/runtime/runtime.ts";
import { ToolRegistry } from "../src/tools/tool.ts";
import { activeDayTask } from "../src/core/day-tasks.ts";
import type { ChatProvider, LLMResult } from "../src/llm/provider.ts";

const date = "2026-11-21", next = "2026-11-22", title = "双Agent行程", hotel = "杭州湖滨酒店";
const usage = { promptTokens: 100, completionTokens: 20, totalTokens: 120, promptCacheHitTokens: 40 };
const call = (id: string, args: Record<string, unknown>): LLMResult => ({ type: "tool_calls", usage, toolCalls: [{ id, name: "save_itinerary", arguments: JSON.stringify(args) }] });
const schedule = { date, start: "10:00", end: "18:00", start_place: hotel, end_place: hotel, mode: "walking", visits: [{ name: "甲园", duration_min: 90 }, { name: "乙园", duration_min: 60 }] };
const request = `${date}当天的「甲园」想多逛30分钟，请确保实际游览至少90分钟。`;
const unused: ChatProvider = { name: "unused", chat: async () => { throw new Error("不应进入规划模型"); }, chatWithTools: async () => { throw new Error("不应进入规划模型"); } };

async function fixture(t: TestContext, pending = false) {
  const root = await mkdtemp(join(tmpdir(), "dual-travel-")); t.after(() => rm(root, { recursive: true, force: true }));
  const tools = createDefaultRegistry({ workspace: root, writeRoot: root, allowCommands: false });
  await tools.evidence.observePlaces("search_attractions", "杭州", "甲园 | 坐标 30.2000,120.1000 | 开放时间 08:00-20:00\n乙园 | 坐标 30.2001,120.1000 | 开放时间 08:00-20:00\n丙园 | 坐标 30.2002,120.1000 | 开放时间 08:00-20:00", "amap");
  await tools.evidence.observePlaces("search_stays", "杭州", `${hotel} | 坐标 30.2003,120.1000`, "amap");
  for (const from of ["甲园", "乙园", "丙园", hotel]) for (const to of ["甲园", "乙园", "丙园", hotel]) if (from !== to) await tools.evidence.observeRoutes([{ city: "杭州", from, to, mode: "walking", request_mode: "walking", duration_min: 1, distance_km: .04, estimated: false, from_point: tools.evidence.point(from, "杭州")!, to_point: tools.evidence.point(to, "杭州")! }]);
  const brief = { title, destination: "杭州", durationDays: 2, travelers: 2, roomCount: 1, budgetTotalYuan: 4000, requireAccommodation: true, mustVisit: ["甲园"], requirements: { allow_early_finish: true } };
  await createSaveTravelBriefTool(root).execute(brief);
  await createSaveItineraryTool(root).execute({ title, constraints: { expected_days: 2, destination: "杭州", require_place_evidence: false, require_routes: false, recommendations: false }, days: [
    { date, items: [{ id: "a", type: "visit", name: "甲园", ...(pending ? {} : { time: "10:00" }), end_time: "11:00" }, { id: "b", type: "visit", name: "乙园", time: "11:01", end_time: "12:01" }, ...(pending ? [] : [{ id: "hotel", type: "accommodation", name: hotel, time: "12:10", stay_nights: 1 }])] },
    { date: next, items: [{ id: "c", type: "visit", name: "丙园", time: "10:00", end_time: "12:00" }] },
  ] }, { workspace: root, evidence: tools.evidence });
  const file = join(root, "plans", `${title}.json`), load = async () => parseItinerary(JSON.parse(await readFile(file, "utf8")));
  const plan = await load(), source = new Session(); source.setWorkspace(root); source.setTravelMode(true); source.setModelProfile("selected-model"); source.setApprovalMode("ask");
  source.add("user", "旧规划过程不应传给修改模型");
  source.setTravelState(updateTravelStateFromSnapshot(updateTravelStateFromBrief(undefined, brief), { itinerary: plan, report: validateItinerary(plan), file }));
  return { root, tools, source, plan, file, load };
}

test("默认双Agent，配置保留single对照且拒绝非法模式", async t => {
  const f = await fixture(t), config = new ConfigStore(join(f.root, ".minicode/config.json"));
  const setup = { session: f.source, plannerProvider: unused, modifierProvider: () => unused, tools: f.tools, workspace: f.root };
  assert.ok(createTravelAgent(setup) instanceof DualTravelAgent);
  await config.set("travel_agent_mode", "single");
  assert.ok(!(createTravelAgent({ ...setup, config: await config.load() }) instanceof DualTravelAgent));
  await assert.rejects(() => config.set("travel_agent_mode", "many"), /dual.*single/);
  const snapshot = { itinerary: f.plan, report: validateItinerary(f.plan), file: f.file };
  assert.equal(routeTravelTurn(f.source, request, snapshot).role, "modifier");
  assert.equal(routeTravelTurn(f.source, request + "其他日期不改，原人数、房数、预算和必去要求保持。", snapshot).role, "modifier");
  assert.equal(routeTravelTurn(f.source, request + "人数和预算不要改变。", snapshot).role, "modifier");
  assert.equal(routeTravelTurn(f.source, "杭州明天天气怎么样", snapshot).role, "planner");
  assert.equal(routeTravelTurn(f.source, "请重新规划三日游", snapshot).role, "planner");
  assert.equal(routeTravelTurn(f.source, "请把预算改为3000元", snapshot).role, "planner");
});

test("修改执行隔离旧历史，业务、模型、审批与累计用量统一且检查点不重复计费", async t => {
  const f = await fixture(t); let calls = 0, checkpoints = 0;
  const provider: ChatProvider = { name: "modifier", chat: async () => "unused", chatWithTools: async history => {
    calls++; assert.ok(history.every(message => !message.content.includes("旧规划过程不应传给修改模型")));
    return call(`modify-${calls}`, { title, schedule });
  } };
  const agent = createTravelAgent({ session: f.source, plannerProvider: unused, modifierProvider: prompt => { assert.match(prompt, /行程修复 Agent/); return provider; }, tools: f.tools, workspace: f.root });
  const budget = createExecutionBudget(f.source, { taskBudgetYuan: "0" });
  await agent.run(request, { cumulativeBudget: budget, maxToolRounds: 8, onCheckpoint: () => { checkpoints++; } });
  assert.equal(calls, 1); assert.ok(checkpoints > 2);
  assert.deepEqual(f.source.usage, { promptTokens: 100, completionTokens: 20, totalTokens: 120, requests: 1, cacheHitTokens: 40 });
  assert.equal(budget.tokens, 120);
  assert.equal(f.source.requestContexts.at(-1)?.actualPromptTokens, 100);
  assert.equal(f.source.history.filter(message => message.role === "user" && message.content === request).length, 1);
  const record = f.source.agentExecutions.at(-1)!; assert.equal(record.role, "modifier"); assert.equal(record.status, "finished");
  const worker = Session.fromData(JSON.parse(await readFile(join(f.root, record.artifact!), "utf8")));
  assert.equal(worker.modelProfile, "selected-model"); assert.equal(worker.approvalMode, "ask");
  assert.ok(worker.history.every(message => !message.content.includes("旧规划过程不应传给修改模型")));
  assert.deepEqual((await f.load()).days[1], f.plan.days[1]);
  assert.equal(validateItinerary(await f.load()).issue_count.P1, 0);
  assert.equal(Session.fromData(f.source.toData()).agentExecutions.at(-1)?.id, record.id);
});

test("完整初稿交接独立修改，预算不重置且主对话只交付一个最终回复", async t => {
  const f = await fixture(t, true); let planning = 0, modifying = 0, streamed = "";
  const planner: ChatProvider = { name: "planner", chat: async () => "unused", chatWithTools: async () => {
    assert.equal(++planning, 1, "完整初稿后不在规划历史中继续修订");
    return call("plan-save", { title, days: [{ ...f.plan.days[0], items: [{ id: "a", type: "visit", name: "甲园", time: "10:00", end_time: "11:00" }, { id: "b", type: "visit", name: "乙园", time: "11:01", end_time: "12:01" }] }], merge: true });
  } };
  const modifier: ChatProvider = { name: "modifier", chat: async () => "unused", chatWithTools: async history => {
    modifying++; assert.ok(history.every(message => !message.toolCalls?.some(c => c.id === "plan-save")));
    return call("repair-save", { title, schedule: { ...schedule, visits: [{ name: "甲园", duration_min: 60 }, { name: "乙园", duration_min: 60 }] } });
  } };
  const agent = createTravelAgent({ session: f.source, plannerProvider: planner, modifierProvider: () => modifier, tools: f.tools, workspace: f.root });
  const budget = createExecutionBudget(f.source, { taskBudgetYuan: "0", maxTaskRounds: "8" });
  const reply = await agent.run("请保存当前方案", { cumulativeBudget: budget, maxToolRounds: 5, onTextDelta: delta => { streamed += delta; } });
  assert.equal(planning, 1); assert.equal(modifying, 1, reply);
  assert.ok(budget.rounds >= 2 && budget.rounds <= 5);
  assert.equal(f.source.usage.requests, 2); assert.equal(budget.tokens, 240);
  assert.deepEqual(f.source.agentExecutions.map(e => [e.role, e.status]), [["planner", "handed_off"], ["modifier", "finished"]]);
  assert.equal(streamed, reply);
  assert.equal(f.source.history.filter(message => message.role === "assistant" && !message.toolCalls).length, 1);
  assert.equal(validateItinerary(await f.load()).issue_count.P1, 0);
});

test("无总预算的默认双Agent排完日程后补午餐，搜索失败和早返程都能正常交付", async t => {
  const root = await mkdtemp(join(tmpdir(), "dual-lunch-")); t.after(() => rm(root, { recursive: true, force: true }));
  const trip = "午餐三日回归", city = "北京", dates = ["2026-12-01", "2026-12-02", "2026-12-03"];
  const visits = ["甲公园", "乙公园", "丙公园"];
  const session = new Session(); session.setTravelMode(true);
  const searched: string[] = [];
  const tools = new ToolRegistry(root).register(createSaveTravelBriefTool(root)).register(createSaveItineraryTool(root)).register({
    name: "search_restaurants", description: "模拟附近餐厅", parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
    async execute(args, ctx) {
      searched.push(String(args.city));
      if (args.city === visits[1]) return "在当前地点周边没有符合条件的餐厅。";
      return await ctx!.evidence!.observePlaces("search_restaurants", city, "1. 午间小馆 | 评分 4.6 | 人均 ¥50 | 坐标 39.9001,116.4000", "amap");
    },
  });
  await tools.evidence.observePlaces("search_attractions", city, visits.map((name, index) => `${name} | 坐标 39.9${index}0,116.4000`).join("\n"), "amap");
  const send = (name: string, args: Record<string, unknown>): LLMResult => ({ type: "tool_calls", toolCalls: [{ id: `meal-regression-${++serial}`, name, arguments: JSON.stringify(args) }] });
  let serial = 0;
  const planner: ChatProvider = { name: "lunch-regression", chat: async () => "unused", async chatWithTools(history) {
    const state = session.travelState;
    if (!state?.brief) return send("save_travel_brief", { title: trip, destination: city, startDate: dates[0], endDate: dates[2], durationDays: 3, requireAccommodation: false, requirements: { allow_early_finish: true } });
    if (!state.itinerary?.planningLayers) return send("save_itinerary", { title: trip, outline: dates.map((date, i) => ({ date, visits: [{ name: visits[i] }] })) });
    const task = activeDayTask(state);
    assert.ok(task);
    const i = dates.indexOf(task.date);
    if (task.layer === "schedule") return send("save_itinerary", { title: trip, days: [{ date: task.date, items: [{ id: `visit-${i}`, type: "visit", name: visits[i], time: "10:00", end_time: i === 2 ? "11:30" : "13:30" }] }] });
    assert.equal(task.layer, "budget");
    assert.equal(state.itinerary.materializedDays, 3);
    if (i === 1) return { type: "text", content: "没有符合条件的午餐候选。" };
    assert.equal(i, 0);
    const id = history.find(message => message.role === "tool" && /午间小馆: [0-9a-f]+/.test(message.content))?.content.match(/午间小馆: ([0-9a-f]+)/)?.[1];
    assert.ok(id, "程序查询生成真实候选回执后再向模型请求保存");
    return send("save_itinerary", { title: trip, days: [{ date: task.date, items: [{ type: "meal", subtype: "lunch", name: "午间小馆", evidence_id: id }] }] });
  } };
  const agent = createTravelAgent({ session, plannerProvider: planner, modifierProvider: () => {
    assert.fail(`本场景不应交接修订：${JSON.stringify(session.travelState?.itinerary?.issues.filter(issue => issue.level !== "P2"))}`);
  }, tools, workspace: root });
  const reply = await agent.run("请规划北京三天，最后一天中午前返程。", { maxToolRounds: 14 });
  const plan = parseItinerary(JSON.parse(await readFile(join(root, "plans", `${trip}.json`), "utf8")));
  assert.deepEqual(searched, visits.slice(0, 2));
  assert.equal(plan.days.length, 3);
  assert.equal(plan.days[0]?.items.find(item => item.type === "meal")?.evidence_verified, true);
  assert.deepEqual(plan.days.map(day => day.items.find(item => item.type === "visit")?.end_time), ["13:30", "13:30", "11:30"]);
  assert.equal(plan.days[1]?.items.some(item => item.type === "meal"), false);
  assert.match(reply, /strict 通过/);
  assert.ok(validateItinerary(plan).meal_notes.some(issue => issue.day === 2 && /午餐候选 0\/2/.test(issue.message)));
});

test("修改模型费用立即计入原会话，达到预算不再保存或开启新阶段", async t => {
  const f = await fixture(t); let calls = 0;
  const provider: ChatProvider = { name: "expensive", chat: async () => "unused", chatWithTools: async () => { calls++; return { ...call("cost-stop", { title, schedule }), usage: { promptTokens: 1000, completionTokens: 0, totalTokens: 1000 } }; } };
  const agent = createTravelAgent({ session: f.source, plannerProvider: unused, modifierProvider: () => provider, tools: f.tools, workspace: f.root });
  const budget = createExecutionBudget(f.source, { taskBudgetYuan: "0.0001" });
  const before = await readFile(f.file, "utf8");
  await agent.run(request, { cumulativeBudget: budget, maxToolRounds: 8 });
  assert.equal(calls, 1); assert.equal(f.source.usage.totalTokens, 1000); assert.equal(budget.costExceeded?.(), true);
  assert.equal(await readFile(f.file, "utf8"), before);
});

test("停止能够中断当前修改模型并持久化子执行，不能误停空闲规划器", async t => {
  const f = await fixture(t); let started!: () => void; const ready = new Promise<void>(resolve => { started = resolve; });
  const provider: ChatProvider = { name: "abortable", chat: async () => "unused", chatWithTools: async (_history, _tools, signal) => new Promise((_resolve, reject) => { started(); signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }); }) };
  const agent = createTravelAgent({ session: f.source, plannerProvider: unused, modifierProvider: () => provider, tools: f.tools, workspace: f.root });
  const running = agent.run(request, { maxToolRounds: 8 }); await ready; agent.abort();
  await assert.rejects(running, TurnAbortedError);
  const record = f.source.agentExecutions.at(-1)!; assert.equal(record.status, "aborted");
  assert.ok(await readFile(join(f.root, record.artifact!), "utf8"));
  assert.equal((await f.load()).revision, f.plan.revision);
});

test("重启核对未结束执行，用量差额只补一次且不重放已执行的规划历史", async t => {
  const f = await fixture(t), worker = new Session("worker-recovery"); worker.setTravelState(f.source.travelState); worker.addUsage(usage);
  const artifact = join(".minicode", "agent-executions", evidenceId([f.source.id]), `${worker.id}.json`);
  await mkdir(dirname(join(f.root, artifact)), { recursive: true }); await writeFile(join(f.root, artifact), JSON.stringify(worker.toData()));
  f.source.recordAgentExecution({ id: worker.id, role: "modifier", status: "running", startedAt: Date.now(), reason: "模拟进程中断", artifact, scope: { title, editableDates: [date] } });
  const restored = Session.fromData(f.source.toData()); restored.setTravelMode(true);
  const plain: ChatProvider = { name: "read-only", chat: async () => "已读取", chatWithTools: async () => ({ type: "text", content: "已读取" }) };
  const agent = createTravelAgent({ session: restored, plannerProvider: plain, modifierProvider: () => unused, tools: f.tools, workspace: f.root });
  await agent.run("查看当前行程", { maxToolRounds: 2 }); await agent.run("查看当前行程", { maxToolRounds: 2 });
  assert.equal(restored.usage.totalTokens, 120); assert.equal(restored.usage.requests, 1);
  assert.equal(restored.agentExecutions.find(record => record.id === worker.id)?.status, "failed");
});

test("Web默认双Agent：恢复主会话后修改正确落盘，SSE角色与累计用量可见", async t => {
  const f = await fixture(t); await new JsonFileSessionStore(join(f.root, ".minicode/sessions")).save(f.source);
  const provider: ChatProvider = { name: "web-modifier", chat: async () => "unused", chatWithTools: async history => { assert.ok(history.every(m => !m.content.includes("旧规划过程不应传给修改模型"))); return call("web-edit", { title, schedule }); } };
  const server = await startWebServer({ rootDir: f.root, auth: false, port: 0, configOverrides: { provider: "mock" }, providerOverride: provider });
  t.after(() => server.close()); const base = `http://127.0.0.1:${server.port}`;
  await fetch(`${base}/api/resume`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: f.source.id }) });
  const response = await fetch(`${base}/api/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: request }) });
  const text = await response.text(); assert.match(text, /"agent_role":"modifier"/);
  const state = await (await fetch(`${base}/api/state`)).json();
  assert.equal(state.travelAgentMode, "dual"); assert.equal(state.usage.totalTokens, 120); assert.equal(state.agentExecutions.at(-1).role, "modifier");
  assert.equal(validateItinerary(await f.load()).issue_count.P1, 0);
});

test("修改期间的新指令保留在Runtime队列，当前执行完成后不丢失", async t => {
  const f = await fixture(t); let started!: () => void, release!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; }), wait = new Promise<void>(resolve => { release = resolve; });
  const provider: ChatProvider = { name: "steer-modifier", chat: async () => "unused", chatWithTools: async () => { started(); await wait; return call("steer-save", { title, schedule }); } };
  const plain: ChatProvider = { name: "after-edit", chat: async () => "收到后续问题", chatWithTools: async () => ({ type: "text", content: "收到后续问题" }) };
  const agent = createTravelAgent({ session: f.source, plannerProvider: plain, modifierProvider: () => provider, tools: f.tools, workspace: f.root });
  let ended!: () => void; const secondDone = new Promise<void>(resolve => { ended = resolve; });
  const runtime = new AgentRuntime({ summarize: async () => "summary", rootDir: f.root, onTurnEnd: (_id, reply) => { if (reply.includes("收到后续问题")) ended(); } });
  runtime.registerAgent(f.source.id, agent);
  const pending = runtime.send(f.source.id, request); await ready;
  await runtime.send(f.source.id, "后续问题", "steer"); release(); await pending; await secondDone;
  assert.ok(f.source.history.some(message => message.role === "user" && message.content === "后续问题"));
});
