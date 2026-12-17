import { mkdir, readFile, writeFile, cp, copyFile } from "node:fs/promises";
import { join, resolve, relative } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { loadAttemptItinerary, failureFor } from "../src/eval/live.ts";
import { evalImplementationHash } from "../src/eval/external-world.ts";
import { ConfigStore } from "../src/config/config.ts";
import { ModelProfileStore } from "../src/config/models.ts";
import { resolvePricing } from "../src/config/pricing.ts";
import { createProviderFromProfile } from "../src/llm/factory.ts";
import { createDefaultRegistry } from "../src/tools/all.ts";
import { inspectSavedItinerary } from "../src/tools/itinerary.ts";
import { parseItinerary, timeToMinutes } from "../src/tools/itinerary-schema.ts";
import { itemEndMinutes } from "../src/tools/itinerary-timeline.ts";
import { requirementsForDay, parseRequirements, checkRequirements } from "../src/tools/travel-requirements.ts";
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
const mode = process.argv[2];
const runId = requireSafeRunId(process.argv[3] ?? "20261118-passed-random-revisions-v1");
const output = join(root, "eval/runs", runId);
const baselineId = "20261118-12cities-repair-comparison-v1";
const variants = ["fresh-context", "repair-agent"];
const json = async file => JSON.parse(await readFile(file, "utf8"));
const save = (file, data) => writeFile(file, JSON.stringify(data, null, 2));
const hash = data => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const rebased = (value, from, to) => JSON.parse(JSON.stringify(value).split(from).join(to));
const clock = n => `${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}`;
const duration = item => item.planned_duration_min ?? (item.time && itemEndMinutes(item) !== undefined ? itemEndMinutes(item) - timeToMinutes(item.time) : 0);
const activities = day => day.items.filter(item => !["meal", "note", "accommodation"].includes(item.type));
const sum = (items, fn) => items.reduce((n, item) => n + fn(item), 0);

function mergeRequirements(base = {}, patch = {}) {
  const merged = { ...base, ...patch };
  for (const field of ["forbidden_visits"]) if (base[field] || patch[field]) merged[field] = [...new Set([...(base[field] ?? []), ...(patch[field] ?? [])])];
  for (const field of ["day_windows", "day_requirements"]) if (base[field] || patch[field]) {
    const entries = new Map((base[field] ?? []).map(entry => [entry.day, entry]));
    for (const entry of patch[field] ?? []) entries.set(entry.day, { ...entries.get(entry.day), ...entry });
    merged[field] = [...entries.values()].sort((a, b) => a.day - b.day);
  }
  return merged;
}

function checkMutation(plan, mutation) {
  const day = plan.days.find(day => day.date === mutation.date);
  if (!day) return [{ code: "changed-day-exists", passed: false, message: mutation.date }];
  const add = (code, passed, message) => ({ code, passed, message });
  if (mutation.kind === "later-start") {
    const items = activities(day);
    const bad = items.filter(item => !item.time || timeToMinutes(item.time) < timeToMinutes(mutation.start));
    return [add("new-later-start", items.length > 0 && bad.length === 0, `不得早于${mutation.start}；不符：${bad.map(item => item.name).join("、")}`)];
  }
  if (mutation.kind === "earlier-finish") {
    const items = activities(day);
    const bad = items.filter(item => !item.time || itemEndMinutes(item) === undefined || itemEndMinutes(item) > timeToMinutes(mutation.end));
    // Zero-duration arrival anchors are accepted by the production requirement evaluator.
    const checks = checkRequirements(plan, { day_requirements: [{ day: mutation.day, end: mutation.end }] });
    return [add("new-earlier-finish", items.length > 0 && checks.every(check => check.passed), `须${mutation.end}前结束活动；疑似不符：${bad.map(item => item.name).join("、")}`)];
  }
  if (mutation.kind === "longer-visit") {
    const hits = day.items.filter(item => item.type === "visit" && item.name === mutation.name);
    return [add("new-visit-duration", hits.length === 1 && hits.every(item => item.time && itemEndMinutes(item) - timeToMinutes(item.time) >= mutation.duration_min && duration(item) >= mutation.duration_min), `${mutation.name}当天需有效游览至少${mutation.duration_min}分钟；实际${hits.map(duration).join("、") || "未安排"}`)];
  }
  const visits = day.items.filter(item => item.type === "visit").sort((a, b) => (a.time ? timeToMinutes(a.time) : Infinity) - (b.time ? timeToMinutes(b.time) : Infinity));
  const first = visits.findIndex(item => item.name === mutation.first), second = visits.findIndex(item => item.name === mutation.second);
  const a = visits[first], b = visits[second];
  return [add("new-visit-order", first >= 0 && second > first && a.time && b.time && itemEndMinutes(a) <= timeToMinutes(b.time) && duration(a) >= mutation.first_duration && duration(b) >= mutation.second_duration, `先${mutation.first}（至少${mutation.first_duration}分钟），再${mutation.second}（至少${mutation.second_duration}分钟）`)];
}

function candidates(plan, originalRequirements, kind) {
  return plan.days.flatMap((day, index) => {
    const visits = day.items.filter(item => item.type === "visit");
    if (!day.date || visits.length === 0) return [];
    const common = { kind, date: day.date, day: index + 1, editable_dates: [day.date] };
    const active = activities(day).filter(item => item.time);
    const first = Math.min(...active.map(item => timeToMinutes(item.time)));
    const last = Math.max(...active.map(item => itemEndMinutes(item) ?? timeToMinutes(item.time)));
    const effective = requirementsForDay(originalRequirements, index + 1);
    if (kind === "later-start") {
      const start = Math.ceil((first + 60) / 15) * 15;
      if (start >= (effective.end ? timeToMinutes(effective.end) : 20 * 60) - 180) return [];
      return [{ ...common, start: clock(start), patch: { day: index + 1, start: clock(start), allow_early_finish: true }, request: `${day.date}这天想晚些出门，全部活动都不要早于${clock(start)}开始。可以精简当天非必去内容，不用为凑满一天硬加景点。` }];
    }
    if (kind === "earlier-finish") {
      const end = Math.floor((last - 45) / 15) * 15;
      if (end < first + 210 || effective.start && end <= timeToMinutes(effective.start) + 210) return [];
      return [{ ...common, end: clock(end), patch: { day: index + 1, end: clock(end), allow_early_finish: true }, request: `${day.date}这天需要${clock(end)}前结束全部活动和市内交通，之后留白休息。可以精简当天非必去内容；若原来指定当天结束地点，仍须在新截止时间前到达。` }];
    }
    if (kind === "longer-visit") return visits.filter(item => item.time && duration(item) > 0).map(item => ({ ...common, name: item.name, duration_min: duration(item) + 30, request: `${day.date}当天的「${item.name}」想多逛30分钟，请确保实际游览至少${duration(item) + 30}分钟，顺延或调整当天其他安排。` }));
    if (visits.length < 2) return [];
    return visits.slice(0, -1).map((item, i) => ({ ...common, first: visits[i + 1].name, second: item.name, first_duration: duration(visits[i + 1]), second_duration: duration(item), request: `${day.date}当天想先游览「${visits[i + 1].name}」，再游览「${item.name}」，两个都保留在当天，原来的游览时长不要缩短，请调整衔接路线和时间。` }));
  });
}

function retainedDay(day) {
  if (day === undefined) return undefined;
  return JSON.parse(JSON.stringify(day, (key, value) => ["evidence_verified", "route_verified", "closure_verified"].includes(key) ? undefined : value));
}

function preservationChecks(before, after, mutation) {
  const checks = [];
  const add = (code, passed, message) => checks.push({ code, passed, message });
  add("same-trip-dates", isDeepStrictEqual(before.days.map(day => day.date), after.days.map(day => day.date)), "日期与天数不变");
  for (const field of ["travelers", "room_count", "budget_per_person_yuan", "budget_overrun_ratio"]) add(`preserve-${field}`, isDeepStrictEqual(before[field], after[field]), `保留${field}`);
  for (const field of ["destination", "start_date", "end_date", "expected_days", "must_visit", "allow_hotel_changes", "require_accommodation", "base_stay_name"]) add(`preserve-${field}`, isDeepStrictEqual(before.constraints?.[field], after.constraints?.[field]), `保留constraints.${field}`);
  for (const day of before.days.filter(day => !mutation.editable_dates.includes(day.date))) add(`untouched-${day.date}`, isDeepStrictEqual(retainedDay(day), retainedDay(after.days.find(next => next.date === day.date))), `未授权日期${day.date}业务内容不变`);
  for (let i = 0; i < before.days.length; i++) {
    const oldDay = requirementsForDay(before.constraints?.requirements, i + 1), newDay = requirementsForDay(after.constraints?.requirements, i + 1);
    const patch = mutation.patch?.day === i + 1 ? mutation.patch : {};
    for (const [key, value] of Object.entries(oldDay)) if (value !== undefined && patch[key] === undefined) add(`preserve-day-${i + 1}-${key}`, isDeepStrictEqual(value, newDay[key]), `保留第${i + 1}天${key}`);
  }
  for (const key of ["forbidden_visits", "travelers", "room_count", "fixed_stay"]) if (before.constraints?.requirements?.[key] !== undefined) add(`preserve-requirement-${key}`, isDeepStrictEqual(before.constraints.requirements[key], after.constraints?.requirements?.[key]), `保留要求${key}`);
  if (mutation.patch) {
    const effective = requirementsForDay(after.constraints?.requirements, mutation.day);
    for (const [key, value] of Object.entries(mutation.patch)) if (key !== "day") add(`persist-new-${key}`, isDeepStrictEqual(effective[key], value), `新要求第${mutation.day}天${key}=${value}应持久化`);
  }
  return checks;
}

// 独立期望从冻结的mutation推导，禁止从模型自填的新要求反推期望。
function goalPersistenceChecks(plan, mutation) {
  const actual = plan.constraints?.requirements?.day_requirements?.find(entry => entry.day === mutation.day);
  const checks = [];
  const durations = mutation.kind === "longer-visit" ? [{ name: mutation.name, min: mutation.duration_min }]
    : mutation.kind === "reverse-order" ? [{ name: mutation.first, min: mutation.first_duration }, { name: mutation.second, min: mutation.second_duration }] : [];
  for (const expected of durations) checks.push({ code: "persist-visit-duration", passed: actual?.visit_durations?.some(entry => entry.name === expected.name && entry.min_minutes >= expected.min) ?? false, message: `${expected.name}最少${expected.min}分钟的新要求应持久化` });
  if (mutation.kind === "reverse-order") checks.push({ code: "persist-visit-order", passed: isDeepStrictEqual(actual?.visit_order, [mutation.first, mutation.second]), message: "新游览顺序应持久化" });
  return checks;
}

async function prepareReplay() {
  const fromId = requireSafeRunId(process.argv[4] ?? "20261118-passed-random-revisions-v1");
  const from = join(root, "eval/runs", fromId);
  const prepared = await json(join(from, "prepared.json")), cases = await json(join(from, "cases.json"));
  if (hash(cases) !== prepared.cases_sha256) throw new Error("原冻结案例已变化");
  for (const c of cases) {
    const baseline = await loadAttemptItinerary(c.source_directory, c.task);
    if (failureFor(c.task, baseline.path, baseline.metrics)) throw new Error(`当前基线复验失败: ${c.task.id}`);
  }
  await mkdir(output, { recursive: false });
  await save(join(output, "cases.json"), cases);
  await save(join(output, "prepared.json"), { ...prepared, run_id: runId, replay_of: fromId, implementation_sha256: await evalImplementationHash(), acceptance_version: "revision-v2", acceptance_policy: "保留v1实际行为、质量与保护断言，新增顺序/时长目标持久化检查；同时报告v1_passed以区分验收新增项", prepared_at: new Date().toISOString() });
  await copyFile(resolve(import.meta.filename), join(output, "runner.mjs"));
  console.log(JSON.stringify({ output, replay_of: fromId, cases: cases.length, seed: prepared.seed, cases_sha256: hash(cases) }));
}

async function prepare() {
  const prior = await json(join(root, "eval/runs", baselineId, "results.json"));
  const suite = await json(join(root, "eval/runs", baselineId, "suite.json"));
  const seed = randomBytes(16).toString("hex");
  let counter = 0;
  const random = () => parseInt(createHash("sha256").update(`${seed}:${counter++}`).digest("hex").slice(0, 8), 16) / 2 ** 32;
  const kinds = ["later-start", "earlier-finish", "longer-visit", "reverse-order", "later-start", "earlier-finish", "longer-visit", "reverse-order"];
  for (let i = kinds.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [kinds[i], kinds[j]] = [kinds[j], kinds[i]]; }
  const cases = [];
  for (const seedResult of prior.seeds.filter(item => item.passed)) {
    const task = suite.cases.find(item => item.id === seedResult.case_id);
    const seedRun = join(root, "eval/runs", seedResult.run_id);
    const manifest = await json(join(seedRun, "manifest.json"));
    const directory = join(seedRun, manifest.cases[0].attempts.at(-1).output_dir);
    const baseline = await loadAttemptItinerary(directory, task);
    if (failureFor(task, baseline.path, baseline.metrics)) throw new Error(`基线复验不通过: ${task.id}`);
    const plan = parseItinerary(await json(baseline.path));
    const requirements = mergeRequirements(plan.constraints?.requirements, task.requirements);
    const kind = kinds[cases.length];
    const options = candidates(plan, requirements, kind);
    if (!options.length) throw new Error(`无法生成修改: ${task.id}/${kind}`);
    const mutation = options[Math.floor(random() * options.length)];
    const baselineMutationChecks = checkMutation(plan, mutation);
    if (baselineMutationChecks.every(check => check.passed)) throw new Error(`随机改动已被原行程满足: ${task.id}`);
    const effective = parseRequirements(mergeRequirements(requirements, mutation.patch ? { day_requirements: [mutation.patch] } : {}), task.days, task.id);
    const evalCase = { ...task, requirements: effective };
    cases.push({ task, eval_case: evalCase, source_directory: directory, baseline_file: baseline.path, baseline_sha256: hash(plan), baseline_metrics: baseline.metrics, baseline_mutation_checks: baselineMutationChecks, mutation });
  }
  if (cases.length !== 8) throw new Error(`预期8个共同通过样本，实际${cases.length}`);
  await mkdir(output, { recursive: false });
  await save(join(output, "cases.json"), cases);
  await save(join(output, "prepared.json"), { run_id: runId, baseline_run: baselineId, seed, stratification: "四类改动各2例，随机打乱城市分配，并随机选择日期或目标条目；抽样后不按结果重抽", cases_sha256: hash(cases), implementation_sha256: await evalImplementationHash(), prepared_at: new Date().toISOString() });
  await copyFile(resolve(import.meta.filename), join(output, "runner.mjs"));
  console.log(JSON.stringify({ output, seed, cases: cases.map(item => ({ id: item.task.id, ...item.mutation })) }, null, 2));
}

async function run() {
  const prepared = await json(join(output, "prepared.json"));
  const cases = await json(join(output, "cases.json"));
  if (hash(cases) !== prepared.cases_sha256) throw new Error("冻结案例已改变");
  const implementationHash = await evalImplementationHash();
  if (implementationHash !== prepared.implementation_sha256) throw new Error("准备后生产源码已变化");
  const config = await new ConfigStore(join(root, ".minicode/config.json")).load();
  const profiles = await new ModelProfileStore(join(root, ".minicode/models.json")).load();
  const profile = profiles.profiles.find(item => item.id === profiles.defaultProfile) ?? profiles.profiles[0];
  if (!profile || profile.provider === "mock" || config.systemPrompt) throw new Error("需要真实模型及默认旅行提示词");
  const pricing = resolvePricing(config, profile);
  await save(join(output, "experiment.json"), { ...prepared, model: profile.model, provider: profile.provider, pricing, variants, max_tool_rounds: 30, concurrency: 2, repeats: 1, policy: "共享原始已通过行程与证据，新建执行历史；每例只授权改动指定日期。原始自然语言需求+新修改请求相同，独立验收不依赖模型自填约束。真实联网新结果未冻结。费用仅本次修改阶段模型费用。", started_at: new Date().toISOString() });
  const rows = [];
  const progress = {};
  let publishChain = Promise.resolve();
  function publish() {
    publishChain = publishChain.then(async () => {
      const summary = variants.map(variant => {
        const group = rows.filter(item => item.variant === variant);
        return { variant, completed: group.length, total: cases.length, passed: group.filter(item => item.passed).length, v1_passed: group.filter(item => item.v1_passed).length, mutation_met: group.filter(item => item.mutation_met).length, strict_passed: group.filter(item => item.strict_passed).length, preserved: group.filter(item => item.preserved).length, cost_yuan: sum(group, item => item.cost_yuan ?? 0), mean_duration_ms: group.length ? sum(group, item => item.duration_ms ?? 0) / group.length : null, tokens: sum(group, item => item.tokens?.totalTokens ?? 0), tool_requests: sum(group, item => item.diagnostics?.requested ?? 0), tool_errors: sum(group, item => item.diagnostics?.execution.errors ?? 0) };
      });
      await save(join(output, "results.json"), { summary, rows, progress });
      const lines = ["# 已通过行程的随机需求修改对比", "", `完成 ${rows.length}/${cases.length * 2} 个分支，基线 ${cases.length} 城原 strict 均通过。四类改动各两例；随机种子 ${prepared.seed}。`, "", "| 方案 | 综合通过 | 新修改满足 | 调整后strict通过 | 需求及未授权日期保护 | 修改模型费用 | 平均耗时 | 工具请求/错误 |", "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"];
      for (const s of summary) lines.push(`| ${s.variant} | ${s.passed}/${cases.length} | ${s.mutation_met}/${s.completed} | ${s.strict_passed}/${s.completed} | ${s.preserved}/${s.completed} | ¥${s.cost_yuan.toFixed(4)} | ${s.mean_duration_ms === null ? "—" : (s.mean_duration_ms / 1000).toFixed(1) + "秒"} | ${s.tool_requests}/${s.tool_errors} |`);
      lines.push("", `验收版本 ${prepared.acceptance_version ?? "revision-v2"}。综合通过同时要求新修改满足、调整后有效需求与strict通过、保存版本确实变化、原约束与未授权日期未被破坏、新顺序和时长目标持久化。results.json 的 v1_passed 保留上一版独立行为断言组合，original_suite_passed 另记录原套件复验。期望从冻结mutation确定，不读取模型自报目标作为金标准。`, "", "| 城市 | 随机修改 | 方案 | 综合通过 | 新要求 | strict(新) | 保护 | P0/P1/P2 | 原因 |", "| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
      for (const c of cases) for (const r of rows.filter(row => row.case_id === c.task.id)) lines.push(`| ${c.task.id} | ${c.mutation.request} | ${r.variant} | ${r.passed} | ${r.mutation_met} | ${r.strict_passed} | ${r.preserved} | ${r.metrics?.issueCounts ? Object.values(r.metrics.issueCounts).join("/") : "—"} | ${(r.failure ?? "").replace(/[\n|]/g, " ").slice(0, 1000)} |`);
      lines.push("", "未重新生成初始规划，费用不含上一轮基线生成和外部搜索/地图服务。每例每组一次；模型随机性、新搜索、缓存与供应商退避未控制。固定日期沿用旧批次，包括早于当前运行日的日期。严格验收和新增断言不覆盖全部人工review_focus，不等同于现实中已完成预约、饮食或无障碍核实。", "", "源代码不在测试中修正。prepared.json 与 cases.json 记录抽样及冻结案例；每分支保存 request、session、工具诊断、before/final-itinerary、验收检查与结果。");
      await writeFile(join(output, "report.md"), lines.join("\n"));
    });
    return publishChain;
  }

  async function branch(c, variant) {
    const { task, mutation, source_directory: from } = c;
    const directory = join(output, "cases", task.id, variant);
    await mkdir(join(output, "cases", task.id), { recursive: true });
    await mkdir(directory, { recursive: false });
    await cp(join(from, "plans"), join(directory, "plans"), { recursive: true });
    await mkdir(join(directory, ".minicode"));
    await copyFile(join(from, ".minicode/travel-evidence.json"), join(directory, ".minicode/travel-evidence.json"));
    const raw = parseItinerary(await json(join(directory, relative(from, c.baseline_file))));
    if (hash(raw) !== c.baseline_sha256) throw new Error("基线产物已变化");
    await save(join(directory, "before-itinerary.json"), raw);
    const source = Session.fromData(rebased(await json(join(from, "session.json")), from, directory));
    source.setTravelMode(true);
    source.setWorkspace(directory);
    const inspected = await inspectSavedItinerary(directory, raw);
    source.setTravelState(updateTravelStateFromSnapshot(source.travelState, { itinerary: inspected.itinerary, report: inspected.report, file: join(directory, relative(from, c.baseline_file)) }));
    const prompt = [
      "这是对已保存且上一轮已通过验收的行程的一次追加修改。请实际修改同一份行程并保存，再复验，不能只作文字答复。",
      `原始请求：${task.request}`,
      `本次最新修改：${mutation.request}`,
      `仅授权修改日期：${mutation.editable_dates.join("、")}。其他日期的条目、时间和地点保留。除本次明确覆盖的单日时间要求外，原必去、预算、人数房数、住宿、饮食、禁去、固定酒店及到离要求继续有效。保留未要求改动的有效成果。`,
      "如新要求与旧的默认排满一天要求冲突，以新要求为准并更新适用的单日需求。确实不可行时说明具体障碍，不得声称已完成未保存的修改。",
    ].join("\n");
    await writeFile(join(directory, "request.txt"), prompt);
    let session, agent;
    if (variant === "repair-agent") ({ session, agent } = createTravelRepairAgent({ source, workspace: directory, scope: { title: raw.title, editableDates: mutation.editable_dates }, provider: system => createProviderFromProfile(profile, system) }));
    else {
      session = createRepairSession(source, directory);
      agent = new ChatAgent(session, createProviderFromProfile(profile, composeSystemPrompt({ travelMode: true, workspace: directory, tastePreferences: task.taste ?? config.tastePreferences })), createDefaultRegistry({ workspace: directory, writeRoot: directory, allowCommands: false }), directory);
    }
    const budget = createExecutionBudget(session, config, pricing);
    const checkpoint = () => Promise.all([save(join(directory, "session.json"), session.toData()), save(join(directory, "tool-diagnostics.json"), budget.diagnostics?.snapshot() ?? null)]);
    const started = Date.now();
    let reply = "", error;
    try { reply = await agent.run(prompt, { cumulativeBudget: budget, maxToolRounds: 30, maxPromptTokens: executionInputLimit(config), onCheckpoint: checkpoint, onEvent: e => { if (e.type === "tool_start") console.log("TOOL", task.id, variant, e.name); } }); }
    catch (problem) { error = problem.message; }
    const duration_ms = Date.now() - started;
    await checkpoint();
    const after = await loadAttemptItinerary(directory, c.eval_case);
    const plan = after.path ? parseItinerary(await json(after.path)) : null;
    const mutationChecks = plan ? checkMutation(plan, mutation) : [];
    const preservation = plan ? preservationChecks(raw, plan, mutation) : [];
    const changed = plan !== null && hash(plan.days.map(retainedDay)) !== hash(raw.days.map(retainedDay));
    const qualityFailure = failureFor(c.eval_case, after.path, after.metrics);
    const original = await loadAttemptItinerary(directory, task);
    const mutation_met = mutationChecks.length > 0 && mutationChecks.every(check => check.passed);
    const preserved = preservation.length > 0 && preservation.every(check => check.passed);
    const strict_passed = !qualityFailure;
    const goalPersistence = plan ? goalPersistenceChecks(plan, mutation) : [{ code: "missing-plan", passed: false, message: "缺少行程" }];
    const v1_passed = !error && mutation_met && preserved && strict_passed && changed;
    const result = { case_id: task.id, variant, mutation, passed: v1_passed && goalPersistence.every(check => check.passed), v1_passed, mutation_met, preserved, strict_passed, original_suite_passed: !failureFor(task, original.path, original.metrics), changed, duration_ms, cost_yuan: estimateCostYuan(session.usage, pricing.inputPerM, pricing.outputPerM, pricing.cacheInputPerM), tokens: session.usage, diagnostics: budget.diagnostics ? summarizeToolDiagnostics(budget.diagnostics, plan) : null, metrics: after.metrics, checks: { mutation: mutationChecks, preservation, goal_persistence: goalPersistence }, failure: [error, qualityFailure?.reason, ...mutationChecks.filter(check => !check.passed).map(check => check.message), ...preservation.filter(check => !check.passed).map(check => check.message), ...goalPersistence.filter(check => !check.passed).map(check => check.message), !changed ? "未保存任何业务改动" : undefined].filter(Boolean).join("；"), reply };
    if (plan) await save(join(directory, "final-itinerary.json"), plan);
    await save(join(directory, "result.json"), result);
    return result;
  }

  let next = 0;
  await publish();
  await Promise.all(Array.from({ length: 2 }, async () => {
    while (next < cases.length) {
      const index = next++, c = cases[index];
      const order = index % 2 ? [...variants].reverse() : variants;
      for (const variant of order) {
        progress[c.task.id] = variant;
        await publish();
        console.log("START", c.task.id, variant, c.mutation.kind);
        let result;
        try { result = await branch(c, variant); }
        catch (problem) { result = { case_id: c.task.id, variant, mutation: c.mutation, passed: false, mutation_met: false, preserved: false, strict_passed: false, failure: `evaluation_error: ${problem.stack}`, duration_ms: 0, cost_yuan: 0 }; }
        rows.push(result);
        console.log("DONE", JSON.stringify({ id: c.task.id, variant, passed: result.passed, mutation_met: result.mutation_met, strict_passed: result.strict_passed, preserved: result.preserved, failure: result.failure?.slice(0, 250) }));
        await publish();
      }
      progress[c.task.id] = "complete";
      await publish();
    }
  }));
  const finalHash = await evalImplementationHash();
  const evaluationErrors = rows.filter(row => row.failure?.startsWith("evaluation_error:")).length;
  await save(join(output, "completion.json"), { finished_at: new Date().toISOString(), cases: cases.length, branches: rows.length, evaluation_errors: evaluationErrors, implementation_unchanged: finalHash === implementationHash, implementation_sha256: finalHash });
  await publish();
  console.log("COMPLETE", output);
  if (evaluationErrors > 0) process.exitCode = 1;
}

if (mode === "prepare") await prepare();
else if (mode === "replay") await prepareReplay();
else if (mode === "run") await run();
else throw new Error("用法: node scripts/eval-passed-revisions.mjs prepare|replay|run [run-id] [source-run-id]");
