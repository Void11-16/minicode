import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { debugLog } from "../util/logger.ts";

type RunType = "chain" | "llm" | "tool";
type Fields = Readonly<Record<string, unknown>>;
type Report = (fields: Fields, errorCode?: string) => void;

interface RunKey {
  readonly id: string;
  readonly trace_id: string;
  readonly dotted_order: string;
}

interface RunStart extends RunKey {
  readonly name: string;
  readonly parent_run_id?: string;
  readonly session_name: string;
  readonly run_type: RunType;
  readonly start_time: string;
  readonly inputs: Fields;
}

interface RunEnd extends RunKey {
  readonly end_time: string;
  readonly outputs: Fields;
  readonly error?: string;
}

interface TraceConfig {
  readonly endpoint: string;
  readonly key: string;
  readonly project: string;
  readonly workspace?: string;
}

interface TurnMetadata {
  readonly sessionId: string;
  readonly toolRegistered: (name: string) => boolean;
  readonly classifyError: (error: unknown) => string;
}

const traceScope = new AsyncLocalStorage<{ trace: LangSmithTrace; run: RunKey }>();
const MAX_RUNS = 2000;
const BATCH_SIZE = 100;
let lastWarning = -Infinity;

function warn(message: string): void {
  if (Date.now() - lastWarning < 60_000) return;
  lastWarning = Date.now();
  console.warn(`[LangSmith] ${message}`);
}

function config(): TraceConfig | undefined {
  const tracing = process.env.LANGSMITH_TRACING?.trim().toLowerCase();
  if (tracing && tracing !== "true") return undefined;
  const key = process.env.LANGSMITH_API_KEY?.trim();
  if (!key) {
    if (tracing === "true") warn("缺少 LANGSMITH_API_KEY，本次未启用追踪。");
    return undefined;
  }
  try {
    const url = new URL(process.env.LANGSMITH_ENDPOINT?.trim() || "https://api.smith.langchain.com");
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error();
    return {
      endpoint: url.href.replace(/\/+$/, "") + "/runs/batch",
      key,
      project: process.env.LANGSMITH_PROJECT?.trim() || "minicode",
      workspace: process.env.LANGSMITH_WORKSPACE_ID?.trim() || undefined,
    };
  } catch {
    warn("LANGSMITH_ENDPOINT 需要是无查询参数的 HTTPS API 地址。");
    return undefined;
  }
}

export function traceReference(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 20);
}

/** Only send known code tokens. Error messages, stacks and response bodies stay local. */
export function traceCode(value: string | undefined): string | undefined {
  return value === undefined ? undefined : /^[a-zA-Z0-9_-]{1,64}$/.test(value) ? value : "unknown";
}

class LangSmithTrace {
  private readonly pending = new Map<string, { post?: RunStart & Partial<RunEnd>; patch?: RunEnd }>();
  private timer?: ReturnType<typeof setTimeout>;
  private inFlight = false;
  private failed = false;
  private runs = 0;
  private lastStartUs = 0;
  private readonly config: TraceConfig;
  readonly turn: TurnMetadata;

  constructor(config: TraceConfig, turn: TurnMetadata) {
    this.config = config;
    this.turn = turn;
  }

  start(name: string, runType: RunType, fields: Fields, parent?: RunKey): RunStart | undefined {
    if (this.failed || this.runs >= MAX_RUNS) return undefined;
    this.runs++;
    const id = randomUUID();
    const start = Math.max(Date.now() * 1000, this.lastStartUs + 1);
    this.lastStartUs = start;
    const startTime = new Date(Math.floor(start / 1000)).toISOString();
    const order = startTime.replace(/[-:.]/g, "").replace("Z", `${String(start % 1000).padStart(3, "0")}Z`) + id;
    const run = {
      id, trace_id: parent?.trace_id ?? id, parent_run_id: parent?.id,
      dotted_order: parent ? `${parent.dotted_order}.${order}` : order,
      name, run_type: runType, start_time: startTime, session_name: this.config.project, inputs: fields,
    };
    this.pending.set(id, { post: run });
    if (parent) this.schedule();
    else this.flush();
    return run;
  }

  end(run: RunKey, started: number, fields: Fields, code?: string): void {
    if (this.failed) return;
    const { id, trace_id, dotted_order } = run;
    const patch = {
      id, trace_id, dotted_order,
      end_time: new Date().toISOString(),
      outputs: { status: code ?? "ok", ...fields, duration_ms: Math.round(performance.now() - started) },
      error: traceCode(code),
    };
    const original = this.pending.get(id)?.post;
    this.pending.set(id, original ? { post: { ...original, ...patch } } : { patch });
    if (id === trace_id) this.flush();
    else this.schedule();
  }

  private schedule(): void {
    if (this.timer !== undefined || this.inFlight || this.failed) return;
    this.timer = setTimeout(() => this.flush(), 1000);
    this.timer.unref();
  }

  private flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.inFlight || this.failed || !this.pending.size) return;
    const post: (RunStart & Partial<RunEnd>)[] = [];
    const patch: RunEnd[] = [];
    for (const [id, operation] of this.pending) {
      if (operation.post) post.push(operation.post);
      if (operation.patch) patch.push(operation.patch);
      this.pending.delete(id);
      if (post.length + patch.length >= BATCH_SIZE) break;
    }
    this.inFlight = true;
    void this.upload({ post, patch }).finally(() => {
      this.inFlight = false;
      this.flush();
    });
  }

  private async upload(batch: { post: readonly RunStart[]; patch: readonly RunEnd[] }): Promise<void> {
    let problem = "网络错误或超时";
    try {
      const response = await fetch(this.config.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": this.config.key,
          ...(this.config.workspace ? { "x-tenant-id": this.config.workspace } : {}),
        },
        body: JSON.stringify(batch),
        signal: AbortSignal.timeout(5000),
        redirect: "error",
      });
      void response.body?.cancel().catch(() => {});
      if (response.ok) return;
      problem = `HTTP ${response.status}`;
    } catch { /* Keep tracing failures separate from Agent execution. */ }
    this.failed = true;
    this.pending.clear();
    warn(`追踪上传失败（${problem}），可查看服务器环境变量和 LangSmith 项目设置。`);
  }
}

export function traceToolName(name: string): string | undefined {
  const trace = traceScope.getStore()?.trace;
  return trace && (trace.turn.toolRegistered(name) ? name : "unknown_tool");
}

export function withLangSmithTurn<T>(turn: TurnMetadata, execute: () => Promise<T>): Promise<T> {
  const settings = config();
  if (!settings) return execute();
  const trace = new LangSmithTrace(settings, turn);
  const sessionRef = traceReference(turn.sessionId);
  const root = trace.start("agent.turn", "chain", { session_ref: sessionRef })!;
  debugLog("langsmith", `session_ref=${sessionRef} trace_id=${root.id}`);
  return runSpan(trace, root, execute);
}

export function withLangSmithSpan<T>(name: string, type: RunType, fields: Fields, execute: (report: Report, runId?: string) => Promise<T>): Promise<T> {
  const current = traceScope.getStore();
  const child = current?.trace.start(name, type, fields, current.run);
  if (!current || !child) return execute(() => {});
  return runSpan(current.trace, child, (report) => execute(report, child.id));
}

async function runSpan<T>(trace: LangSmithTrace, run: RunKey, execute: (report: Report) => Promise<T>): Promise<T> {
  let fields: Fields = {};
  let code: string | undefined;
  const started = performance.now();
  try {
    return await traceScope.run({ trace, run }, () => execute((extra, errorCode) => {
      fields = extra;
      code = errorCode;
    }));
  } catch (error) {
    code ??= trace.turn.classifyError(error);
    throw error;
  } finally {
    trace.end(run, started, fields, code);
  }
}
