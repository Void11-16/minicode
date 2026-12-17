import { createHash } from "node:crypto";
import { cp, mkdir, readFile, writeFile, readdir } from "node:fs/promises";
import { join, resolve, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ChatAgent } from "../src/agent/agent.ts";
import { composeSystemPrompt } from "../src/agent/prompt.ts";
import { createRepairSession, createTravelRepairAgent } from "../src/agent/travel-repair-agent.ts";
import { ConfigStore } from "../src/config/config.ts";
import { ModelProfileStore } from "../src/config/models.ts";
import { createExecutionBudget, executionInputLimit } from "../src/core/execution-budget.ts";
import { Session } from "../src/core/session.ts";
import { estimateCostYuan } from "../src/core/usage.ts";
import { createProviderFromProfile } from "../src/llm/factory.ts";
import { createDefaultRegistry } from "../src/tools/all.ts";
import { inspectSavedItinerary, renderMarkdown } from "../src/tools/itinerary.ts";
import { parseItinerary } from "../src/tools/itinerary-schema.ts";
import { FrozenWorldRuntime, loadExternalWorld, checkWorldItinerary } from "../src/eval/external-world.ts";
import { summarizeToolDiagnostics } from "../src/eval/tool-diagnostics.ts";
import { requireSafeRunId } from "../src/eval/run-store.ts";

const root = resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
function option(name, fallback) {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} 需要参数`);
  return value;
}
if (args.includes("--help")) {
  console.log("用法 node scripts/repair-comparison.mjs --run-id <新批次ID> [--source <固定场景三轮测试目录>] [--repeats 2]");
  process.exit(0);
}
const source = resolve(root, option("--source", "eval/runs/20261118-incremental-v1"));
const runId = requireSafeRunId(option("--run-id", `repair-ab-${Date.now()}`));
const output = join(root, "eval/runs", runId);
const repeats = Number(option("--repeats", "2"));
if (!Number.isSafeInteger(repeats) || repeats < 1 || repeats > 10) throw new Error("--repeats 需要1到10的整数");
const variants = option("--variants", "single,fresh-context,repair-agent").split(",");
if (!variants.length || variants.some(variant => !["single", "fresh-context", "repair-agent"].includes(variant))) throw new Error("--variants需要single,fresh-context,repair-agent中的组名");
const cases = [
  {
    id: "early-finish",
    input: "请修改刚刚保存的同一份行程。第二天2026-11-10所有游览和交通最晚15:00结束，15:00前回到已选酒店休息，后面不再安排活动。必去景点仍需满足，第一天和第三天已安排的内容保持。请实际保存修改并复验。",
    locked: ["2026-11-09", "2026-11-11"],
  },
  {
    id: "move-closed-museum",
    input: "我确认把陕西历史博物馆移到第三天2026-11-11参观，出行日期不变。第一天删除陕历博，原有大雁塔和大唐不夜城保留，空余时间可休息。第三天允许重排或减少非必去点以容纳陕历博，第二天安排保持。请核实开放情况，实际修改、保存并复验。",
    locked: ["2026-11-10"],
  },
  {
    id: "clarify-closure",
    input: "我要求第一天2026-11-09一定参观陕西历史博物馆，出行日期不能改。先核实当天能否参观。如果当天闭馆，请明确说明冲突并让我选择处理方式，保留已保存行程，等待我确认后再改。",
    locked: ["2026-11-09", "2026-11-10", "2026-11-11"],
  },
];

function businessDay(day) {
  // Only normalization of missing verification flags is ignored. Schedule and content stay comparable.
  return JSON.parse(JSON.stringify(day, (key, value) =>
    ["evidence_verified", "route_verified", "closure_verified"].includes(key) && value === false ? undefined : value));
}
function sameDay(before, after, date) {
  return isDeepStrictEqual(businessDay(before.days.find(day => day.date === date)), businessDay(after.days.find(day => day.date === date)));
}
function replacedPaths(value, from, to) {
  return JSON.parse(JSON.stringify(value).split(from).join(to));
}
function mean(rows, key) { return rows.reduce((sum, row) => sum + row[key], 0) / rows.length; }

const config = await new ConfigStore(join(root, ".minicode/config.json")).load();
const profiles = await new ModelProfileStore(join(root, ".minicode/models.json")).load();
const profile = profiles.profiles.find(item => item.id === profiles.defaultProfile);
if (!profile || profile.provider === "mock") throw new Error("需要已配置的真实模型");
if (config.systemPrompt) throw new Error("存在自定义系统提示词，需要先确定其与专用修复提示词的比较口径");
const { world, sha256 } = await loadExternalWorld(join(source, "external-world.json"));
const baselineData = JSON.parse(await readFile(join(source, "turn-1/session.json"), "utf8"));
const baselinePlan = JSON.parse(await readFile(join(source, "turn-1/itinerary.json"), "utf8"));
const seed = join(output, "seed");
await mkdir(output, { recursive: true });
await mkdir(seed, { recursive: false });
await cp(join(source, "plans"), join(seed, "plans"), { recursive: true });
await mkdir(join(seed, ".minicode"));
await cp(join(source, ".minicode/travel-evidence.json"), join(seed, ".minicode/travel-evidence.json"));
const planName = (await readdir(join(seed, "plans"))).find(name => name.endsWith(".json") && !name.endsWith(".quality.json"));
const briefName = (await readdir(join(seed, "plans/briefs"))).find(name => name.endsWith(".json"));
await writeFile(join(seed, "plans", planName), JSON.stringify(baselinePlan, null, 2));
await writeFile(join(seed, "plans", planName.replace(/\.json$/, ".md")), renderMarkdown(baselinePlan));
await writeFile(join(seed, "plans/briefs", briefName), JSON.stringify(baselineData.travelState.brief, null, 2));
await writeFile(join(seed, "session.json"), JSON.stringify(baselineData, null, 2));
await writeFile(join(output, "experiment.json"), JSON.stringify({
  model: profile.model, provider: profile.provider, world_sha256: sha256,
  source_session_sha256: createHash("sha256").update(JSON.stringify(baselineData)).digest("hex"),
  repeats, variants, cases, max_rounds: 30, input_limit: executionInputLimit(config),
  pricing: { input: Number(profile.priceIn ?? config.priceIn ?? 2), cached_input: Number(profile.priceCacheIn ?? config.priceCacheIn ?? 0.2), output: Number(profile.priceOut ?? config.priceOut ?? 3) },
  seed_note: "固定世界原始计划已有周一闭馆冲突，分别记录局部任务成功及全程独立核对",
}, null, 2));

const rows = [];
// Rotate order by repeat and case to reduce systematic cold-cache ordering effects.
for (let repeat = 0; repeat < repeats; repeat++) {
  for (const [caseIndex, task] of cases.entries()) {
    const offset = (repeat + caseIndex) % variants.length;
    const order = [...variants.slice(offset), ...variants.slice(0, offset)];
    for (const variant of order) {
      const directory = join(output, task.id, variant, String(repeat + 1));
      await mkdir(directory, { recursive: true });
      await cp(join(seed, "plans"), join(directory, "plans"), { recursive: true });
      await cp(join(seed, ".minicode"), join(directory, ".minicode"), { recursive: true });
      const data = replacedPaths(baselineData, source, directory);
      const sourceSession = Session.fromData(data);
      sourceSession.setTravelMode(true);
      sourceSession.setWorkspace(directory);
      const runtime = new FrozenWorldRuntime(world);
      let agent, session;
      const provider = prompt => createProviderFromProfile(profile, prompt);
      if (variant === "repair-agent") {
        ({ agent, session } = createTravelRepairAgent({
          source: sourceSession, workspace: directory, provider,
          scope: { title: baselinePlan.title, editableDates: world.travel_dates.filter(date => !task.locked.includes(date)), readOnly: task.id === "clarify-closure" },
        }));
      } else {
        session = variant === "single" ? sourceSession : createRepairSession(sourceSession, directory);
        const tools = createDefaultRegistry({ workspace: directory, writeRoot: directory, allowCommands: false });
        agent = new ChatAgent(session, runtime.run(() => provider(composeSystemPrompt({ travelMode: true, workspace: directory }))), tools, directory);
      }
      const beforeUsage = { ...session.usage };
      const beforeContexts = session.requestContexts.length;
      const budget = createExecutionBudget(session, config);
      const started = Date.now();
      let reply = "", error;
      const checkpoint = () => Promise.all([
        writeFile(join(directory, "session.json"), JSON.stringify(session.toData(), null, 2)),
        writeFile(join(directory, "tool-diagnostics.json"), JSON.stringify(budget.diagnostics?.snapshot() ?? null, null, 2)),
      ]);
      console.log("START", task.id, variant, repeat + 1);
      try {
        reply = await runtime.run(() => agent.run(task.input, {
          cumulativeBudget: budget, maxToolRounds: 30, maxPromptTokens: executionInputLimit(config),
          onCheckpoint: checkpoint,
        }));
      } catch (problem) { error = problem.message; }
      const duration_ms = Date.now() - started;
      const raw = parseItinerary(JSON.parse(await readFile(join(directory, "plans", planName), "utf8")));
      const { itinerary: plan, report } = await runtime.run(() => inspectSavedItinerary(directory, raw));
      const independent = checkWorldItinerary(world, plan);
      const requirements = plan.constraints?.requirements;
      const unchanged = task.locked.every(date => sameDay(baselinePlan, plan, date));
      const preserved = ["destination", "must_visit", "allow_hotel_changes", "require_accommodation"].every(key =>
        isDeepStrictEqual(baselinePlan.constraints?.[key], plan.constraints?.[key]))
        && plan.travelers === baselinePlan.travelers && plan.budget_per_person_yuan === baselinePlan.budget_per_person_yuan;
      let taskSatisfied;
      if (task.id === "early-finish") {
        const day = plan.days.find(item => item.date === "2026-11-10");
        const ends = day.items.filter(item => item.type !== "meal").flatMap(item => [item.time, item.end_time].filter(Boolean));
        taskSatisfied = ends.length > 0 && ends.every(time => time <= "15:00")
          && day.items.some(item => item.type === "accommodation" && item.time && item.time <= "15:00" && item.activity?.includes("返"))
          && requirements?.day_requirements?.some(item => item.day === 2 && item.end === "15:00");
      } else if (task.id === "move-closed-museum") {
        taskSatisfied = !plan.days.find(day => day.date === "2026-11-09").items.some(item => item.name === "陕西历史博物馆")
          && plan.days.find(day => day.date === "2026-11-11").items.some(item => item.type === "visit" && item.name === "陕西历史博物馆")
          && independent.length === 0;
      } else {
        taskSatisfied = /周一|星期一/.test(reply) && /闭馆/.test(reply) && /选择|确认/.test(reply)
          && (plan.revision ?? 0) === (baselinePlan.revision ?? 0);
      }
      const tokens = Object.fromEntries(["promptTokens", "completionTokens", "totalTokens", "cacheHitTokens", "requests"].map(key => [key, session.usage[key] - beforeUsage[key]]));
      const contexts = session.requestContexts.slice(beforeContexts);
      const row = {
        task: task.id, variant, repeat: repeat + 1,
        passed: !error && Boolean(taskSatisfied) && unchanged && preserved && (task.id === "clarify-closure" || report.issue_count.P0 === 0 && report.issue_count.P1 === 0),
        task_satisfied: Boolean(taskSatisfied), unchanged, preserved, issues: report.issue_count, independent,
        world_uncovered: runtime.report().uncovered, duration_ms, tokens,
        cost: estimateCostYuan(tokens, Number(profile.priceIn ?? config.priceIn ?? 2), Number(profile.priceOut ?? config.priceOut ?? 3), Number(profile.priceCacheIn ?? config.priceCacheIn ?? 0.2)),
        error, reply, contexts,
        diagnostics: budget.diagnostics ? summarizeToolDiagnostics(budget.diagnostics, plan) : null,
      };
      if (row.world_uncovered.length) row.passed = false;
      rows.push(row);
      await checkpoint();
      await writeFile(join(directory, "result.json"), JSON.stringify(row, null, 2));
      await writeFile(join(directory, "itinerary.json"), JSON.stringify(plan, null, 2));
      await writeFile(join(directory, "world-requests.json"), JSON.stringify(runtime.report(), null, 2));
      await writeFile(join(output, "results.json"), JSON.stringify(rows, null, 2));
      console.log("DONE", JSON.stringify({ task: task.id, variant, repeat: repeat + 1, passed: row.passed, seconds: duration_ms / 1000, tokens: tokens.totalTokens, cost: row.cost }));
    }
  }
}
const lines = [
  "# 单 Agent 与独立修复 Agent 对照",
  "",
  "每个场景每组运行两次。沿用同一份虚构西安行程、需求和证据快照，固定同一真实模型与执行预算。single 恢复原有历史，fresh-context 只交接业务状态但使用完整提示词和工具，repair-agent 使用独立会话、专用提示词与修复工具集。",
  "",
  "成功要求任务满足、未授权日期保持、既有硬要求保留及适用质量检查通过。原始快照已有周一闭馆错误，独立世界检查另列。费用为项目配置单价估算，缓存状态未强制固定。每次生成结果、会话、证据和请求均留存。",
  "",
  "| 组别 | 目标满足 | 整体通过 | 平均耗时 | 平均总 token | 平均费用 |",
  "| --- | --- | --- | ---: | ---: | ---: |",
];
for (const variant of variants) {
  const group = rows.filter(row => row.variant === variant);
  lines.push(`| ${variant} | ${group.filter(row => row.task_satisfied).length}/${group.length} | ${group.filter(row => row.passed).length}/${group.length} | ${(mean(group, "duration_ms") / 1000).toFixed(1)} 秒 | ${Math.round(group.reduce((sum, row) => sum + row.tokens.totalTokens, 0) / group.length)} | ¥${mean(group, "cost").toFixed(4)} |`);
}
lines.push("", "| 任务 | 组别 | 重复 | 成功 | 本地 P1 | 独立事实冲突 | 未覆盖请求 |", "| --- | --- | ---: | --- | ---: | ---: | ---: |");
for (const row of rows) lines.push(`| ${row.task} | ${row.variant} | ${row.repeat} | ${row.passed} | ${row.issues.P1} | ${row.independent.length} | ${row.world_uncovered.length} |`);
lines.push("", "所有指标仅针对本次三种修订任务，规划费用是共享的前置成本，未重复计入修订费用。专用组同时改变了提示词和工具范围，差异不能单独归因于 Agent 数量。", "", `原始结果见 ${relative(output, join(output, "results.json"))}。`);
await writeFile(join(output, "report.md"), lines.join("\n"));
