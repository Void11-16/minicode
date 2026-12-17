import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { ChatAgent } from "../src/agent/agent.ts";
import { createExecutionBudget } from "../src/core/execution-budget.ts";
import { traceReference } from "../src/core/langsmith.ts";
import { Session } from "../src/core/session.ts";
import { annotateToolCall, diagnosticFetch, observePageError } from "../src/core/tool-diagnostics.ts";
import { MockProvider } from "../src/llm/mock.ts";
import { OpenAICompatProvider } from "../src/llm/openai.ts";
import { ToolRegistry } from "../src/tools/tool.ts";

const env = {
  LANGSMITH_API_KEY: "trace-header-only",
  LANGSMITH_PROJECT: "minicode-test",
  LANGSMITH_ENDPOINT: "https://trace.example",
  LANGSMITH_WORKSPACE_ID: "trace-test-workspace",
};

function configure(t: TestContext, tracing?: boolean): void {
  for (const [key, value] of Object.entries({ ...env, LANGSMITH_TRACING: tracing === undefined ? undefined : String(tracing) })) {
    const previous = process.env[key];
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
}

interface RecordedRun {
  id: string;
  trace_id: string;
  parent_run_id?: string;
  dotted_order: string;
  name: string;
  run_type: string;
  session_name: string;
  inputs: Record<string, unknown>;
  outputs?: Record<string, unknown>;
  error?: string;
  end_time?: string;
}

function stream(delta: object): Response {
  return new Response(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

test("有 Key 时默认追踪模型重试、工具状态及证据标识，敏感字段只留本地", { timeout: 5000 }, async (t) => {
  configure(t);
  const runs = new Map<string, RecordedRun>();
  const uploads: string[] = [];
  const evidenceId = "0123456789abcdef0123";
  const callId = "provider-private-call-id";
  let finishUpload!: () => void;
  const uploaded = new Promise<void>((resolve) => { finishUpload = resolve; });
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://trace.example/runs/batch");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("x-api-key"), env.LANGSMITH_API_KEY);
    assert.equal(headers.get("x-tenant-id"), env.LANGSMITH_WORKSPACE_ID);
    const body = String(init.body);
    uploads.push(body);
    const batch = JSON.parse(body) as { post: RecordedRun[]; patch: Array<Partial<RecordedRun> & { id: string }> };
    for (const run of batch.post) runs.set(run.id, run);
    for (const patch of batch.patch) runs.set(patch.id, { ...runs.get(patch.id)!, ...patch });
    if ([...runs.values()].some((run) => run.name === "agent.turn" && run.end_time)) finishUpload();
    return new Response(null, { status: 202 });
  });

  let modelCalls = 0;
  const provider = new OpenAICompatProvider({
    apiKey: "private-model-key",
    model: "fixture-model",
    systemPrompt: "private-system-prompt",
    retryDelayMs: 0,
    fetchFn: async () => {
      modelCalls++;
      if (modelCalls === 1) return new Response("private-model-error", { status: 503 });
      if (modelCalls === 2) return stream({ tool_calls: [{ index: 0, id: callId, function: { name: "inspect_fixture", arguments: '{"query":"private-tool-arguments"}' } }] });
      return stream({ content: "private-final-answer" });
    },
  });
  const registry = new ToolRegistry().register({
    name: "inspect_fixture", description: "fixture", parameters: {},
    async execute() {
      const response = await diagnosticFetch(async () => new Response("private-tool-http-body", { status: 502 }), "https://private-tool-host.example/?key=private-url-key");
      await response.text();
      observePageError("private-tool-host.example", "TEST_PAGE_502", "private-page-error");
      annotateToolCall({
        query_status: "failed",
        opening_fields: { requested: ["hours"], retrieved_sources: 1, extracted: ["hours"], evidence_ids: [evidenceId, "private-place-name"] },
      });
      return "private-tool-result";
    },
  });
  const session = new Session("private-local-session-id"), budget = createExecutionBudget(session);
  const agent = new ChatAgent(session, provider, registry);
  assert.equal(await agent.run("private-user-request", { cumulativeBudget: budget }), "private-final-answer");
  await uploaded;

  assert.equal(modelCalls, 3);
  const exported = [...runs.values()];
  const root = exported.find((run) => run.name === "agent.turn")!;
  assert.equal(root.id, root.trace_id);
  assert.equal(root.session_name, "minicode-test");
  assert.equal(root.inputs.session_ref, traceReference(session.id));
  assert.ok(exported.every((run) => run.trace_id === root.id && run.end_time));
  const models = exported.filter((run) => run.run_type === "llm");
  assert.equal(models.length, 2);
  assert.ok(models.every((run) => run.parent_run_id === root.id));
  const retry = exported.find((run) => run.error === "http_503")!;
  assert.equal(retry.parent_run_id, models[0]!.id);
  assert.equal(retry.outputs?.http_status, 503);
  assert.equal(retry.outputs?.will_retry, true);
  const tool = exported.find((run) => run.name === "inspect_fixture")!;
  assert.equal(tool.parent_run_id, root.id);
  assert.equal(tool.inputs.call_ref, traceReference(callId));
  assert.equal(tool.error, "query_failed");
  assert.deepEqual(tool.outputs?.opening_evidence_ids, [evidenceId]);
  assert.deepEqual(tool.outputs?.page_errors, ["TEST_PAGE_502"]);
  assert.equal(budget.diagnostics?.records[0]?.langsmith_run_id, tool.id);
  assert.doesNotMatch(uploads.join("\n"), /private-|trace-header-only/);
});

test("LangSmith 尊重显式关闭，无 Key 时跳过，上传失败也能交付回复", async (t) => {
  configure(t, false);
  const requests = t.mock.method(globalThis, "fetch", async () => new Response("private-invalid-key-detail", { status: 401 }));
  const warning = t.mock.method(console, "warn", () => {});
  const agent = new ChatAgent(new Session(), new MockProvider("测试回复"));
  assert.match(await agent.run("关闭追踪"), /测试回复/);
  assert.equal(requests.mock.callCount(), 0);
  delete process.env.LANGSMITH_TRACING;
  delete process.env.LANGSMITH_API_KEY;
  assert.match(await agent.run("未配置 Key"), /测试回复/);
  assert.equal(requests.mock.callCount(), 0);
  assert.equal(warning.mock.callCount(), 0);
  process.env.LANGSMITH_API_KEY = env.LANGSMITH_API_KEY;
  assert.match(await agent.run("上传失败"), /测试回复/);
  assert.equal(requests.mock.callCount(), 1);
  assert.match(String(warning.mock.calls[0]?.arguments[0]), /HTTP 401/);
  assert.doesNotMatch(String(warning.mock.calls[0]?.arguments[0]), /private-invalid-key-detail/);
});
