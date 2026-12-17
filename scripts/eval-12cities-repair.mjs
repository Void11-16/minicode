import { mkdir, readFile, writeFile, cp, copyFile } from "node:fs/promises";
import { join, resolve, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { loadSuite } from "../src/eval/cases.ts";
import { runNewLiveSuite, loadAttemptItinerary, failureFor } from "../src/eval/live.ts";
import { evalImplementationHash } from "../src/eval/external-world.ts";
import { ConfigStore } from "../src/config/config.ts";
import { ModelProfileStore } from "../src/config/models.ts";
import { resolvePricing } from "../src/config/pricing.ts";
import { createProviderFromProfile } from "../src/llm/factory.ts";
import { createDefaultRegistry } from "../src/tools/all.ts";
import { inspectSavedItinerary } from "../src/tools/itinerary.ts";
import { parseItinerary } from "../src/tools/itinerary-schema.ts";
import { Session } from "../src/core/session.ts";
import { updateTravelStateFromSnapshot } from "../src/core/travel-state.ts";
import { createExecutionBudget, executionInputLimit } from "../src/core/execution-budget.ts";
import { estimateCostYuan } from "../src/core/usage.ts";
import { composeSystemPrompt } from "../src/agent/prompt.ts";
import { ChatAgent } from "../src/agent/agent.ts";
import { createRepairSession, createTravelRepairAgent } from "../src/agent/travel-repair-agent.ts";
import { summarizeToolDiagnostics } from "../src/eval/tool-diagnostics.ts";
import { requireSafeRunId } from "../src/eval/run-store.ts";

const root = resolve(import.meta.dirname, "..");
const runId = requireSafeRunId(process.argv[2] ?? `12cities-repair-${Date.now()}`);
const output = join(root, "eval/runs", runId);
const suitePath = join(root, "eval/suites/comprehensive-12-cities.json");
const suite = await loadSuite(suitePath);
const config = await new ConfigStore(join(root, ".minicode/config.json")).load();
const profiles = await new ModelProfileStore(join(root, ".minicode/models.json")).load();
const profile = profiles.profiles.find(item => item.id === profiles.defaultProfile) ?? profiles.profiles[0];
if (!profile || profile.provider === "mock") throw new Error("需要真实模型");
if (config.systemPrompt) throw new Error("存在自定义提示词，需要明确专用修复组的比较口径");
const pricing = resolvePricing(config, profile);
const variants = ["fresh-context", "repair-agent"];
const implementationHash = await evalImplementationHash();
await mkdir(output, { recursive: false });
await writeFile(join(output, "suite.json"), JSON.stringify(suite, null, 2));
await writeFile(join(output, "experiment.json"), JSON.stringify({
  run_id: runId, started_at: new Date().toISOString(), model: profile.model, provider: profile.provider,
  suite_id: suite.id, suite_version: suite.version, implementation_sha256: implementationHash,
  variants, cases: suite.cases.map(item => item.id), repeats: 1, concurrency: 2,
  seed_policy: "每城运行标准live生成一次，两组复制同一行程、需求和证据。初始已通过则两组跳过修复。",
  repair_policy: "相同原始需求与质量问题，30轮软上限，共用标准累计token、调用及费用硬预算。修复组仅可修改已有行程。",
  external_data: "真实联网，初始证据相同；后续新查询为各组实时查询，未固定供应商响应或模型缓存。",
  pricing, fixed_dates: suite.cases.filter(task => task.requirements?.dates).map(task => ({ id: task.id, dates: task.requirements.dates })),
}, null, 2));
await copyFile(resolve(import.meta.filename), join(output, "runner.mjs"));

const rows = [];
const seeds = [];
const progress = new Map();
let publishChain = Promise.resolve();
const mean = values => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
const json = async file => JSON.parse(await readFile(file, "utf8"));
const rebased = (value, from, to) => JSON.parse(JSON.stringify(value).split(from).join(to));

function publish() {
  publishChain = publishChain.then(async () => {
    await writeFile(join(output, "results.json"), JSON.stringify({ seeds, rows, progress: Object.fromEntries(progress) }, null, 2));
    const lines = [
      "# 12 城完整提示词与独立修复 Agent 对比", "",
      `初始规划已完成 ${seeds.length}/${suite.cases.length} 城，修复分支已完成 ${rows.length}/${suite.cases.length * variants.length}。每城每组一次，真实模型与真实旅行服务。`, "",
      "fresh-context 使用完整旅行提示词及工具，新建执行历史；repair-agent 使用独立修复提示词、范围保护和专用工具。两组共享初始规划成本，已通过的初始行程跳过修复。", "",
      "| 方案 | 严格通过 | 完成分支 | 修复救回 | 已通过后退化 | 平均修复费用 | 平均修复耗时 |", "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ];
    for (const variant of variants) {
      const group = rows.filter(row => row.variant === variant);
      const rescue = group.filter(row => !row.seed_passed && row.passed).length;
      const regressions = group.filter(row => row.seed_passed && !row.passed).length;
      const averageCost = mean(group.map(row => row.repair_cost));
      const averageTime = mean(group.map(row => row.duration_ms / 1000));
      lines.push(`| ${variant} | ${group.filter(row => row.passed).length}/${suite.cases.length} | ${group.length}/${suite.cases.length} | ${rescue} | ${regressions} | ${averageCost === null ? "—" : "¥" + averageCost.toFixed(4)} | ${averageTime === null ? "—" : averageTime.toFixed(1) + "秒"} |`);
    }
    lines.push("", "| 城市案例 | 初始通过 | 方案 | 最终通过 | 天数 | P0/P1/P2 | 修复费用 | 失败原因 |", "| --- | --- | --- | --- | --- | --- | ---: | --- |");
    for (const task of suite.cases) for (const row of rows.filter(item => item.case_id === task.id)) {
      const counts = row.metrics?.issueCounts;
      lines.push(`| ${task.id} | ${row.seed_passed} | ${row.variant} | ${row.passed} | ${row.metrics?.days ?? 0}/${task.days} | ${counts ? [counts.P0, counts.P1, counts.P2].join("/") : "无产物"} | ¥${row.repair_cost.toFixed(4)} | ${(row.failure ?? "").replace(/\n|\|/g, " ").slice(0, 600)} |`);
    }
    lines.push("", "原始日期、预算、必去和独立requirements验收沿用套件。范围保护和完整有效需求由宿主交接。没有生成初始行程的案例计入全量失败，不从分母剔除。自动strict通过不代表预约、饮食、无障碍等review_focus已完成人工核验。", "",
      "整轮费用为同一份初始规划费用加各自修复费用；两组新检索结果、模型随机性和缓存冷热未控制。一次12城运行仅作当前版本比较。源代码在本轮运行期间保持固定。");
    await writeFile(join(output, "report.md"), lines.join("\n"));
  });
  return publishChain;
}

async function branch(task, seed, variant, sourceDirectory, snapshot) {
  const directory = join(output, "cases", task.id, variant);
  await mkdir(directory, { recursive: true });
  const shared = { case_id: task.id, variant, seed_passed: seed.passed, seed_cost: seed.cost, seed_duration_ms: seed.duration_ms };
  if (!snapshot.path) return { ...shared, passed: false, repair_cost: 0, duration_ms: 0, status: "no_seed", failure: seed.failure ?? "初始未生成行程" };
  await cp(join(sourceDirectory, "plans"), join(directory, "plans"), { recursive: true });
  await mkdir(join(directory, ".minicode"));
  await copyFile(join(sourceDirectory, ".minicode/travel-evidence.json"), join(directory, ".minicode/travel-evidence.json"));
  const file = join(directory, relative(sourceDirectory, snapshot.path));
  const raw = parseItinerary(await json(file));
  if (seed.passed) {
    await writeFile(join(directory, "final-itinerary.json"), JSON.stringify(raw, null, 2));
    return { ...shared, passed: true, repair_cost: 0, duration_ms: 0, status: "skipped_already_passed", metrics: snapshot.metrics, preserved: true };
  }
  const restored = rebased(await json(join(sourceDirectory, "session.json")), sourceDirectory, directory);
  const source = Session.fromData(restored);
  source.setTravelMode(true);
  source.setWorkspace(directory);
  const inspected = await inspectSavedItinerary(directory, raw);
  source.setTravelState(updateTravelStateFromSnapshot(source.travelState, { itinerary: inspected.itinerary, report: inspected.report, file }));
  const prompt = [
    "请在当前已保存的同一份行程上修复质量问题，满足以下原始用户需求。此消息授权修复全部需求日期，保留有效成果、必去、预算、人数房数、饮食、住宿及到离要求，不通过删除或放宽要求取得通过。",
    task.request, `原始独立验收要求 ${JSON.stringify(task.requirements ?? {})}`,
    `当前问题 ${JSON.stringify(inspected.report.issues.filter(issue => issue.level !== "P2"))}`,
    "补齐缺失日期、核实需要的资料并修复时间和路线。遇到真正不可行或无证据的问题，明确说明具体原因。实际保存后复验。无需新增另一份行程。",
  ].join("\n");
  await writeFile(join(directory, "request.txt"), prompt);
  let session, agent;
  if (variant === "repair-agent") {
    ({ session, agent } = createTravelRepairAgent({
      source, workspace: directory,
      scope: { title: raw.title, editableDates: task.requirements?.dates ?? raw.outline?.map(day => day.date) ?? raw.days.flatMap(day => day.date ? [day.date] : []) },
      provider: systemPrompt => createProviderFromProfile(profile, systemPrompt),
    }));
  } else {
    session = createRepairSession(source, directory);
    const tools = createDefaultRegistry({ workspace: directory, writeRoot: directory, allowCommands: false });
    agent = new ChatAgent(session, createProviderFromProfile(profile, composeSystemPrompt({ travelMode: true, workspace: directory, tastePreferences: task.taste ?? config.tastePreferences })), tools, directory);
  }
  const budget = createExecutionBudget(session, config, pricing), started = Date.now();
  const checkpoint = () => Promise.all([
    writeFile(join(directory, "session.json"), JSON.stringify(session.toData(), null, 2)),
    writeFile(join(directory, "tool-diagnostics.json"), JSON.stringify(budget.diagnostics?.snapshot() ?? null, null, 2)),
  ]);
  let reply = "", error;
  try {
    reply = await agent.run(prompt, {
      cumulativeBudget: budget, maxToolRounds: 30, maxPromptTokens: executionInputLimit(config),
      onCheckpoint: checkpoint,
      onEvent: event => { if (event.type === "tool_start") console.log("TOOL", task.id, variant, event.name); },
    });
  } catch (problem) { error = problem.message; }
  const duration_ms = Date.now() - started;
  await checkpoint();
  const after = await loadAttemptItinerary(directory, task);
  let preserved = false;
  let plan = null;
  if (after.path) {
    plan = parseItinerary(await json(after.path));
    preserved = ["travelers", "room_count", "budget_per_person_yuan"].every(key => raw[key] === undefined || isDeepStrictEqual(raw[key], plan[key]))
      && ["destination", "start_date", "end_date", "must_visit", "allow_hotel_changes", "require_accommodation"].every(key =>
        raw.constraints?.[key] === undefined || isDeepStrictEqual(raw.constraints[key], plan.constraints?.[key]));
    await writeFile(join(directory, "final-itinerary.json"), JSON.stringify(plan, null, 2));
  }
  const failure = failureFor(task, after.path, after.metrics);
  const result = {
    ...shared, passed: !error && !failure && preserved, status: error ? "execution_error" : failure ? "quality_failed" : preserved ? "passed" : "requirement_regression",
    preserved, failure: [error, failure?.reason, !preserved ? "原有结构化需求发生丢失或变化" : undefined].filter(Boolean).join("\n"),
    metrics: after.metrics, reply, duration_ms, tokens: session.usage,
    repair_cost: estimateCostYuan(session.usage, pricing.inputPerM, pricing.outputPerM, pricing.cacheInputPerM),
    diagnostics: budget.diagnostics ? summarizeToolDiagnostics(budget.diagnostics, plan) : null,
  };
  await writeFile(join(directory, "result.json"), JSON.stringify(result, null, 2));
  return result;
}

async function runCity(task, index) {
  progress.set(task.id, "generating");
  await publish();
  const seedRunId = requireSafeRunId(`${runId}-${index + 1}`);
  console.log("SEED START", task.id, seedRunId);
  let manifest;
  try {
    manifest = await runNewLiveSuite({
      rootDir: root, suitePath, suite, cases: [task], runId: seedRunId,
      caseIds: [task.id], tags: [], profileFilter: profile.id,
      onProgress: message => console.log("SEED", task.id, message),
    });
  } catch (problem) {
    const seed = { case_id: task.id, passed: false, cost: 0, duration_ms: 0, failure: problem.message };
    seeds.push(seed);
    for (const variant of variants) rows.push({ case_id: task.id, variant, seed_passed: false, seed_cost: 0, passed: false, repair_cost: 0, duration_ms: 0, status: "seed_error", failure: problem.message });
    progress.set(task.id, "complete");
    await publish();
    return;
  }
  const attempt = manifest.cases[0].attempts.at(-1);
  const sourceDirectory = join(root, "eval/runs", seedRunId, attempt.output_dir);
  const snapshot = await loadAttemptItinerary(sourceDirectory, task);
  const seed = { case_id: task.id, run_id: seedRunId, passed: attempt.status === "passed", cost: attempt.telemetry.estimated_cost_yuan, duration_ms: attempt.telemetry.duration_ms, status: attempt.status, metrics: attempt.metrics, failure: attempt.failure?.reason };
  seeds.push(seed);
  await publish();
  const order = index % 2 ? [...variants].reverse() : variants;
  for (const variant of order) {
    progress.set(task.id, variant);
    await publish();
    console.log("BRANCH START", task.id, variant);
    let result;
    try { result = await branch(task, seed, variant, sourceDirectory, snapshot); }
    catch (problem) { result = { case_id: task.id, variant, seed_passed: seed.passed, seed_cost: seed.cost, passed: false, repair_cost: 0, duration_ms: 0, status: "evaluation_error", failure: problem.message }; }
    rows.push(result);
    console.log("BRANCH DONE", JSON.stringify({ id: task.id, variant, passed: result.passed, status: result.status, cost: result.repair_cost }));
    await publish();
  }
  progress.set(task.id, "complete");
  await publish();
}

let next = 0;
await Promise.all(Array.from({ length: 2 }, async () => {
  while (next < suite.cases.length) {
    const index = next++;
    await runCity(suite.cases[index], index);
  }
}));
const finalHash = await evalImplementationHash();
await writeFile(join(output, "completion.json"), JSON.stringify({
  finished_at: new Date().toISOString(), cases: seeds.length, branches: rows.length,
  implementation_unchanged: finalHash === implementationHash, implementation_sha256: finalHash,
}, null, 2));
await publish();
console.log("COMPLETE", output);
