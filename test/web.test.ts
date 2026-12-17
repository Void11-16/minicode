import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startWebServer } from "../src/web/server.ts";
import { JsonFileSessionStore } from "../src/storage/session-store.ts";
import { Session } from "../src/core/session.ts";
import type { ChatProvider, LLMResult, ToolDefinition } from "../src/llm/provider.ts";
import type { PromptMessage } from "../src/core/message.ts";
import { setAmapKey } from "../src/tools/amap-access.ts";
import type { ToolBudgetAssessment } from "../src/runtime/tool-budget.ts";
import { createSaveItineraryTool } from "../src/tools/itinerary.ts";
import { updateTravelStateFromSnapshot } from "../src/core/travel-state.ts";
import { parseItinerary } from "../src/tools/itinerary-schema.ts";

/** 可控时序 Provider：chat 挂起直到测试显式 release（验证 steer/排队/停止的并发行为） */
class ControlledProvider implements ChatProvider {
  readonly name = "controlled";
  private readonly pending: Array<(reply: string) => void> = [];
  private readonly waiters: Array<() => void> = [];

  async chat(): Promise<string> {
    for (const waiter of this.waiters.splice(0)) waiter();
    return new Promise((resolve) => this.pending.push(resolve));
  }

  waitForCall(): Promise<void> {
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  release(reply: string): void {
    this.pending.shift()?.(reply);
  }
}

/** 脚本化工具调用 Provider：按步骤序列返回工具调用，其余轮次返回文本 */
class ToolProvider implements ChatProvider {
  readonly name = "tool-test";
  private readonly steps: Array<{ name: string; arguments: string }>;
  private calls = 0;
  private activated = false;
  private stepIndex = 0;

  constructor(steps: Array<{ name: string; arguments: string }>) {
    this.steps = steps;
  }

  async chat(): Promise<string> {
    return "unused";
  }

  async chatWithTools() {
    this.calls += 1;
    if (!this.activated) {
      this.activated = true;
      return {
        type: "tool_calls" as const,
        toolCalls: [{
          id: "activate-test-tools",
          name: "activate_tools",
          arguments: JSON.stringify({ tools: [...new Set(this.steps.map((step) => step.name))] }),
        }],
      };
    }
    const step = this.steps[this.stepIndex];
    if (step !== undefined) {
      this.stepIndex += 1;
      return {
        type: "tool_calls" as const,
        toolCalls: [{ id: `t${this.calls}`, name: step.name, arguments: step.arguments }],
      };
    }
    return { type: "text" as const, content: "完成" };
  }
}

/** 先保存一份有问题的行程，之后持续请求工具，直到用户决定追加或停止 */
class BudgetToolProvider implements ChatProvider {
  readonly name = "budget-test";
  readonly toolHistories: PromptMessage[][] = [];
  readonly chatHistories: PromptMessage[][] = [];
  private calls = 0;
  private activated = false;
  private toolSteps = 0;

  async chat(history: readonly PromptMessage[]): Promise<string> {
    this.chatHistories.push([...history]);
    return "当前版本尚未通过 strict 校验，已按现有结果整理交付。";
  }

  async chatWithTools(
    history: readonly PromptMessage[],
    _tools: readonly ToolDefinition[],
  ): Promise<LLMResult> {
    this.calls += 1;
    this.toolHistories.push([...history]);
    if (!this.activated) {
      this.activated = true;
      return {
        type: "tool_calls",
        toolCalls: [{
          id: "activate-budget-tools",
          name: "activate_tools",
          arguments: JSON.stringify({ tools: ["save_itinerary", "load_itinerary"] }),
        }],
      };
    }
    if (history.some((message) => message.content.includes("用户已授权追加工具轮次"))) {
      return { type: "text", content: "已使用追加轮次完成完善与复验。" };
    }
    if (this.toolSteps === 0) {
      this.toolSteps += 1;
      return {
        type: "tool_calls",
        toolCalls: [
          {
            id: "save-budget-plan",
            name: "save_itinerary",
            arguments: JSON.stringify(BUDGET_PLAN),
          },
        ],
      };
    }
    this.toolSteps += 1;
    return {
      type: "tool_calls",
      toolCalls: [
        {
          id: `load-budget-plan-${this.calls}`,
          name: "load_itinerary",
          arguments: JSON.stringify({ title: BUDGET_PLAN.title }),
        },
      ],
    };
  }
}

const BUDGET_PLAN = {
  title: "杭州一日游",
  budget_per_person_yuan: 1000,
  days: [
    {
      date: "2026-10-19",
      items: [
        {
          id: "west-lake",
          time: "09:00",
          end_time: "10:00",
          type: "visit",
          name: "西湖",
          location: { latitude: 30.24, longitude: 120.15 },
          source: "amap",
          confidence: "high",
          opening_hours: { opens: "08:00", closes: "18:00", source: "official" },
        },
        {
          id: "lingyin",
          time: "12:00",
          end_time: "13:00",
          type: "visit",
          name: "灵隐寺",
          note: "坐标待核实",
          location: { source: "amap" },
          source: "amap",
          confidence: "high",
          opening_hours: { opens: "07:00", closes: "18:00", source: "official" },
        },
      ],
    },
  ],
};

/** 逐帧读取 SSE，可在事件到达时应答（如权限确认） */
async function collectSse(
  res: Response,
  onEvent?: (event: Record<string, unknown>) => void | Promise<void>,
): Promise<string> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let all = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split("\n\n");
    buffer = frames.pop() ?? "";
    for (const frame of frames) {
      if (!frame.startsWith("data:")) continue;
      all += `${frame}\n\n`;
      await onEvent?.(JSON.parse(frame.slice(5).trim()));
    }
  }
  return all;
}

async function withMockServer(): Promise<{ port: number; close: () => Promise<void>; root: string }> {
  const root = await mkdtemp(join(tmpdir(), "minicode-web-"));
  const running = await startWebServer({
    rootDir: root,
    port: 0,
    auth: false,
    configOverrides: { provider: "mock" },
  });
  return { port: running.port, close: running.close, root };
}

async function registerUser(
  base: string,
  email: string,
  password = "wander-2026",
  displayName?: string,
) {
  const response = await fetch(`${base}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password, displayName }),
  });
  return {
    response,
    data: await response.json(),
    cookie: response.headers.get("set-cookie")?.split(";")[0] ?? "",
  };
}

function withSession(cookie: string, headers: Record<string, string> = {}) {
  return { Cookie: cookie, ...headers };
}

test("web: 首页与状态接口", async () => {
  const { port, close } = await withMockServer();
  const base = `http://127.0.0.1:${port}`;

  const html = await (await fetch(`${base}/`)).text();
  assert.match(html, /minicode travels · 旅行规划工作台/);
  assert.match(html, /下一站，/);
  assert.doesNotMatch(html, /travel-toggle/);
  assert.match(html, /<dialog class="brief" id="brief"/);
  assert.match(html, /填写旅行需求/);
  assert.match(html, /id="brief-start-date"/);
  assert.match(html, /id="brief-end-date"/);
  assert.match(html, /id="brief-days"/);
  assert.match(html, /data-\$\{group\}="\$\{value\}"/);
  assert.match(html, /<summary>更多偏好/);
  assert.match(html, /function removeEmptyAiCards/);
  assert.match(html, /function updateSessionUsage/);
  assert.match(html, /\/routes\?day=\$\{dayNo\}/);

  const state = await (await fetch(`${base}/api/state`)).json();
  assert.equal(state.provider, "mock");
  assert.equal(state.busy, false);
  assert.equal(state.travelMode, true);
  assert.ok(state.tools >= 17);

  await close();
});

test("web: 历史、状态和恢复接口返回同一份会话累计用量", async () => {
  const root = await mkdtemp(join(tmpdir(), "minicode-web-usage-"));
  const store = new JsonFileSessionStore(join(root, ".minicode", "sessions"));
  const session = new Session("sess_usage");
  session.add("user", "帮我规划杭州三日游");
  session.add("assistant", "已生成行程");
  session.addUsage({
    promptTokens: 1200,
    completionTokens: 300,
    totalTokens: 1500,
    promptCacheHitTokens: 400,
  });
  await store.save(session);

  const running = await startWebServer({
    rootDir: root,
    port: 0,
    auth: false,
    configOverrides: { provider: "mock" },
  });
  const base = `http://127.0.0.1:${running.port}`;

  try {
    const history = await (await fetch(`${base}/api/history`)).json();
    const state = await (await fetch(`${base}/api/state`)).json();
    const resumed = await (await fetch(`${base}/api/resume`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: session.id }),
    })).json();
    const expected = {
      promptTokens: 1200,
      completionTokens: 300,
      totalTokens: 1500,
      requests: 1,
      cacheHitTokens: 400,
    };
    assert.deepEqual(history.usage, expected);
    assert.deepEqual(state.usage, expected);
    assert.deepEqual(resumed.usage, expected);
    assert.equal(history.usageText, state.usageText);
    assert.equal(history.usageText, resumed.usageText);
    assert.match(history.usageText, /tokens: 输入 1200 \/ 输出 300 \/ 共 1500/);
    assert.match(history.usageText, /估算成本 ¥0\.0033/);
  } finally {
    await running.close();
  }
});

test("web: 邮箱账号注册、登录、登出与安全存储", async () => {
  const root = await mkdtemp(join(tmpdir(), "minicode-auth-basic-"));
  const running = await startWebServer({
    rootDir: root,
    port: 0,
    configOverrides: { provider: "mock" },
  });
  const base = `http://127.0.0.1:${running.port}`;
  const email = "traveller@example.com";
  const password = "west-lake-2026";

  try {
    const html = await fetch(`${base}/`);
    assert.equal(html.status, 200);
    assert.match(await html.text(), /账号数据独立保存/);

    const me = await (await fetch(`${base}/api/auth/me`)).json();
    assert.deepEqual(me, { authEnabled: true, authenticated: false, user: null });
    assert.equal((await fetch(`${base}/api/state`)).status, 401, "未登录不能读取业务状态");

    const invalidEmail = await registerUser(base, "not-an-email", password);
    assert.equal(invalidEmail.response.status, 400);
    const shortPassword = await registerUser(base, email, "short");
    assert.equal(shortPassword.response.status, 400);

    const registered = await registerUser(base, " Traveller@Example.com ", password, "  小  林 ");
    assert.equal(registered.response.status, 201);
    assert.equal(registered.data.user.email, email);
    assert.equal(registered.data.user.displayName, "小 林");
    assert.match(registered.cookie, /^minicode_session=[A-Za-z0-9_-]+$/);
    const setCookie = registered.response.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Lax/i);
    assert.match(setCookie, /Path=\//i);
    assert.match(setCookie, /Max-Age=2592000/i);

    const duplicate = await registerUser(base, "TRAVELLER@example.com", password);
    assert.equal(duplicate.response.status, 409);
    const wrongPassword = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "wrong-password" }),
    });
    assert.equal(wrongPassword.status, 401);

    const login = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    assert.equal(login.status, 200);
    const loginCookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
    assert.notEqual(loginCookie, registered.cookie, "每次登录使用独立会话");

    const authenticatedMe = await (await fetch(`${base}/api/auth/me`, {
      headers: withSession(loginCookie),
    })).json();
    assert.equal(authenticatedMe.authenticated, true);
    assert.equal(authenticatedMe.user.email, email);
    assert.equal((await fetch(`${base}/api/state`, {
      headers: withSession(loginCookie),
    })).status, 200);

    const database = new DatabaseSync(join(root, ".minicode", "users.db"), { readOnly: true });
    try {
      const user = database
        .prepare("SELECT password_hash FROM users WHERE email = ?")
        .get(email) as { password_hash: string };
      assert.match(user.password_hash, /^scrypt\$[a-f0-9]+\$[a-f0-9]+$/);
      assert.ok(!user.password_hash.includes(password), "数据库不能保存明文密码");

      const token = loginCookie.slice(loginCookie.indexOf("=") + 1);
      const session = database
        .prepare("SELECT token_hash FROM auth_sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1")
        .get(registered.data.user.id) as { token_hash: string };
      assert.equal(session.token_hash, createHash("sha256").update(token).digest("hex"));
      assert.notEqual(session.token_hash, token, "数据库不能保存可直接使用的登录 token");
    } finally {
      database.close();
    }

    const logout = await fetch(`${base}/api/auth/logout`, {
      method: "POST",
      headers: withSession(loginCookie),
    });
    assert.equal(logout.status, 200);
    assert.match(logout.headers.get("set-cookie") ?? "", /Max-Age=0/i);
    assert.equal((await fetch(`${base}/api/state`, {
      headers: withSession(loginCookie),
    })).status, 401, "登出后旧 token 立即失效");
  } finally {
    await running.close();
  }
});

test("web: 账号数据隔离、同源限制与重启持久登录", async () => {
  const root = await mkdtemp(join(tmpdir(), "minicode-auth-isolation-"));
  const first = await startWebServer({
    rootDir: root,
    port: 0,
    configOverrides: { provider: "mock" },
  });
  const base = `http://127.0.0.1:${first.port}`;
  let alice: Awaited<ReturnType<typeof registerUser>>;

  try {
    alice = await registerUser(base, "alice@example.com", "alice-travel-2026", "Alice");
    const bob = await registerUser(base, "bob@example.com", "bob-travel-2026", "Bob");
    assert.equal(alice.response.status, 201);
    assert.equal(bob.response.status, 201);

    const travel = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: withSession(alice.cookie, { "Content-Type": "application/json" }),
      body: JSON.stringify({ message: "Alice 的杭州三日游" }),
    });
    assert.equal(travel.status, 200);
    assert.match(await travel.text(), /"type":"done"/);

    const aliceHistory = await (await fetch(`${base}/api/history`, {
      headers: withSession(alice.cookie),
    })).json();
    const bobHistory = await (await fetch(`${base}/api/history`, {
      headers: withSession(bob.cookie),
    })).json();
    assert.ok(aliceHistory.messages.some((message: { content: string }) =>
      message.content.includes("Alice 的杭州三日游")));
    assert.ok(!bobHistory.messages.some((message: { content: string }) =>
      message.content.includes("Alice 的杭州三日游")));

    const savedModel = await fetch(`${base}/api/models`, {
      method: "POST",
      headers: withSession(alice.cookie, { "Content-Type": "application/json" }),
      body: JSON.stringify({ name: "Alice Mock", provider: "mock" }),
    });
    assert.equal(savedModel.status, 200);
    assert.equal((await (await fetch(`${base}/api/models`, {
      headers: withSession(alice.cookie),
    })).json()).profiles.length, 1);
    assert.equal((await (await fetch(`${base}/api/models`, {
      headers: withSession(bob.cookie),
    })).json()).profiles.length, 0, "模型配置按账号隔离");

    const bobTravel = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: withSession(bob.cookie, { "Content-Type": "application/json" }),
      body: JSON.stringify({ message: "Bob 的上海周末" }),
    });
    assert.equal(bobTravel.status, 200);
    await bobTravel.text();

    assert.equal((await fetch(`${base}/api/workspace`, {
      method: "POST",
      headers: withSession(alice.cookie, { "Content-Type": "application/json" }),
      body: JSON.stringify({ path: root }),
    })).status, 403);
    assert.equal((await fetch(`${base}/api/fs/dirs`, {
      headers: withSession(alice.cookie),
    })).status, 403);

    const sameOrigin = await fetch(`${base}/api/state`, {
      headers: withSession(alice.cookie, { Origin: "null" }),
    });
    assert.equal(sameOrigin.status, 200);
    assert.equal(sameOrigin.headers.get("access-control-allow-origin"), null, "账号模式不开放跨域 Cookie");

    const userDirs = await readdir(join(root, ".minicode", "users"));
    assert.deepEqual(
      new Set(userDirs),
      new Set([alice.data.user.id, bob.data.user.id]),
      "每个账号拥有独立的数据目录",
    );

    await fetch(`${base}/api/auth/logout`, {
      method: "POST",
      headers: withSession(bob.cookie),
    });
    assert.equal((await fetch(`${base}/api/state`, {
      headers: withSession(bob.cookie),
    })).status, 401);
    assert.equal((await fetch(`${base}/api/state`, {
      headers: withSession(alice.cookie),
    })).status, 200, "一个账号登出不影响另一个账号");
  } finally {
    await first.close();
  }

  const second = await startWebServer({
    rootDir: root,
    port: 0,
    configOverrides: { provider: "mock" },
  });
  const restartedBase = `http://127.0.0.1:${second.port}`;
  try {
    const me = await fetch(`${restartedBase}/api/auth/me`, {
      headers: withSession(alice!.cookie),
    });
    assert.equal(me.status, 200);
    assert.equal((await me.json()).authenticated, true, "服务重启后 Cookie 仍有效");
    const history = await (await fetch(`${restartedBase}/api/history`, {
      headers: withSession(alice!.cookie),
    })).json();
    assert.ok(history.messages.some((message: { content: string }) =>
      message.content.includes("Alice 的杭州三日游")), "重启后账号会话仍可恢复");
  } finally {
    await second.close();
  }
});

test("web: 聊天 SSE 流式返回并持久化会话", async () => {
  const { port, close } = await withMockServer();
  const base = `http://127.0.0.1:${port}`;

  const res = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "你好" }),
  });
  assert.equal(res.status, 200);
  const stream = await res.text();
  // SSE 帧：最终 done 收尾；mock provider 回复带用户消息回显
  assert.match(stream, /"type":"done"/);

  const history = await (await fetch(`${base}/api/history`)).json();
  assert.ok(history.messages.some((m: { role: string; content: string }) =>
    m.role === "user" && m.content === "你好"));
  assert.ok(history.messages.some((m: { role: string; content: string }) =>
    m.role === "assistant" && m.content.includes("你好")));

  // 并发第二个请求被拒绝（单用户串行）
  const first = fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "第一条" }),
  });
  const firstBody = await first;
  assert.equal(firstBody.status, 200);
  await firstBody.text();

  await close();
});

test("web: 模型请求失败时只发一次错误并保存可见的聊天回复", async () => {
  const root = await mkdtemp(join(tmpdir(), "minicode-web-chat-failure-"));
  const provider: ChatProvider = {
    name: "unavailable",
    async chat() { throw new Error("LLM 返回 503: upstream response body"); },
  };
  const running = await startWebServer({ rootDir: root, port: 0, auth: false, providerOverride: provider });
  const base = `http://127.0.0.1:${running.port}`;
  try {
    const res = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "帮我继续调整行程" }),
    });
    const events: Record<string, unknown>[] = [];
    await collectSse(res, (event) => { events.push(event); });
    assert.deepEqual(events.filter(({ type }) => ["reply", "error", "done"].includes(String(type))).map(({ type }) => type), ["reply", "error", "done"]);
    const reply = String(events.find(({ type }) => type === "reply")?.text);
    assert.match(reply, /模型服务返回 HTTP 503/);
    assert.doesNotMatch(reply, /upstream response body/);
    const history = await (await fetch(`${base}/api/history`)).json();
    assert.equal(history.messages.at(-1)?.role, "assistant");
    assert.equal(history.messages.at(-1)?.content, reply);
    const { currentId } = await (await fetch(`${base}/api/sessions`)).json();
    const saved = await new JsonFileSessionStore(join(root, ".minicode", "sessions")).load(currentId);
    assert.equal(saved?.history.at(-1)?.content, reply);
  } finally {
    await running.close();
  }
});

test("web: single对照自然语言追加第二天，返回增量回复且第一天保持原样", async () => {
  const root = await mkdtemp(join(tmpdir(), "minicode-web-local-edit-"));
  const title = "北京对话追加回归";
  const date = "2026-11-17";
  const session = new Session("sess_web_local_edit");
  session.add("user", "规划北京三日游");
  await createSaveItineraryTool(root).execute({ title, days: [
    { date: "2026-11-16", items: [{ name: "甲公园", type: "visit", time: "10:00", end_time: "11:00" }] },
    { date, items: [{ name: "八达岭长城", type: "visit", time: "09:00", end_time: "12:00", time_locked: true }] },
    { date: "2026-11-18", items: [{ name: "乙公园", type: "visit", time: "10:00", end_time: "11:00" }] },
  ] }, { workspace: root, onItinerary: (snapshot) => session.setTravelState(updateTravelStateFromSnapshot(undefined, snapshot)) });
  const load = async () => parseItinerary(JSON.parse(await readFile(join(root, "plans", `${title}.json`), "utf8")));
  const original = await load();
  await new JsonFileSessionStore(join(root, ".minicode", "sessions")).save(session);
  let requests = 0;
  const provider: ChatProvider = {
    name: "web-local-edit",
    async chat() { throw new Error("无需额外收尾请求"); },
    async chatWithTools() {
      requests++;
      return { type: "tool_calls", toolCalls: [{ id: "append-only", name: "save_itinerary", arguments: JSON.stringify({
        title, schedule: { date, start: "09:00", visits: [{ name: "八达岭长城" }, { name: "北京奥林匹克公园", duration_min: 90 }] },
      }) }] };
    },
  };
  const running = await startWebServer({ rootDir: root, port: 0, auth: false, providerOverride: provider, configOverrides: { travelAgentMode: "single" } });
  const base = `http://127.0.0.1:${running.port}`;
  try {
    const response = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "第二天的行程太少了，帮我追加可以去的地方" }),
    });
    const events: Record<string, unknown>[] = [];
    await collectSse(response, (event) => { events.push(event); });
    const reply = String(events.find((event) => event.type === "reply")?.text);
    assert.match(reply, /修改第 2 天/);
    assert.match(reply, /新增 北京奥林匹克公园/);
    assert.equal(requests, 1);
    assert.ok(events.some((event) => event.type === "done"));
    const updated = await load();
    assert.deepEqual(updated.days[0], original.days[0]);
    assert.deepEqual(updated.days[2], original.days[2]);
    assert.equal(updated.days[1]?.items.find((item) => item.name === "八达岭长城")?.planned_duration_min, 180);
  } finally {
    await running.close();
  }
});

test("web: 工具轮次耗尽返回质量报告，用户授权追加后继续", async () => {
  const root = await mkdtemp(join(tmpdir(), "minicode-web-budget-"));
  const provider = new BudgetToolProvider();
  const running = await startWebServer({
    rootDir: root,
    port: 0,
    auth: false,
    providerOverride: provider,
    maxToolRounds: 2,
  });
  const base = `http://127.0.0.1:${running.port}`;
  let request: { id: number; assessment: ToolBudgetAssessment } | undefined;

  try {
    const res = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "帮我规划杭州一日游" }),
    });
    assert.equal(res.status, 200);
    const stream = await collectSse(res, async (event) => {
      if (event.type !== "budget_request") return;
      request = event as { id: number; assessment: ToolBudgetAssessment };
      const answer = await fetch(`${base}/api/budget`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: request.id, action: "continue" }),
      });
      assert.equal(answer.status, 200);
    });

    assert.ok(request !== undefined, "应收到预算决策请求");
    assert.equal(request.assessment.currentLimit, 2);
    assert.equal(request.assessment.suggestedAdditionalRounds, 15);
    assert.equal(request.assessment.quality.available, true);
    assert.equal(request.assessment.quality.score, 93);
    assert.equal(request.assessment.quality.strict_pass, false);
    assert.deepEqual(request.assessment.quality.issue_count, { P0: 0, P1: 1, P2: 1 });
    assert.equal(request.assessment.quality.potential_score, 99);
    assert.match(request.assessment.repair.summary, /理论上可把评分提升/);
    assert.match(stream, /当前版本尚未通过 strict 校验/);
    assert.doesNotMatch(stream, /已使用追加轮次完成完善与复验/);
    assert.ok(
      provider.toolHistories.at(-1)?.some((message) =>
        message.content.includes("用户已授权追加工具轮次"),
      ),
      "续跑请求应带上前端质量评估生成的修复指导",
    );
  } finally {
    await running.close();
  }
});

test("web: 工具轮次耗尽后用户选择交付，不再追加工具", async () => {
  const root = await mkdtemp(join(tmpdir(), "minicode-web-budget-stop-"));
  const provider = new BudgetToolProvider();
  const running = await startWebServer({
    rootDir: root,
    port: 0,
    auth: false,
    providerOverride: provider,
    maxToolRounds: 2,
  });
  const base = `http://127.0.0.1:${running.port}`;

  try {
    const res = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "帮我规划杭州一日游" }),
    });
    const stream = await collectSse(res, async (event) => {
      if (event.type !== "budget_request") return;
      const request = event as { id: number };
      const answer = await fetch(`${base}/api/budget`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: request.id, action: "stop" }),
      });
      assert.equal(answer.status, 200);
    });

    assert.match(stream, /当前版本尚未通过 strict 校验/);
    assert.equal(provider.toolHistories.length, 2, "拒绝追加后不应再发起工具轮次");
    assert.equal(provider.chatHistories.length, 0, "直接渲染落盘版本，无需额外模型收尾请求");
  } finally {
    await running.close();
  }
});

test("web: 新会话与空消息校验", async () => {
  const { port, close } = await withMockServer();
  const base = `http://127.0.0.1:${port}`;

  const empty = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "  " }),
  });
  assert.equal(empty.status, 400);

  const created = await (await fetch(`${base}/api/new`, { method: "POST" })).json();
  assert.match(created.title, /\(空会话\)|sess_/);

  await close();
});

test("web: CORS 预检与跨源头（file:// 直开页面也能连）", async () => {
  const { port, close } = await withMockServer();
  const base = `http://127.0.0.1:${port}`;

  const preflight = await fetch(`${base}/api/chat`, { method: "OPTIONS" });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "*");

  const state = await fetch(`${base}/api/state`, {
    headers: { Origin: "null" },
  });
  assert.equal(state.headers.get("access-control-allow-origin"), "*");

  await close();
});

test("web: 旅行模式默认启用，模式兼容接口不重置会话", async () => {
  const { port, close } = await withMockServer();
  const base = `http://127.0.0.1:${port}`;

  try {
    const chat = (message: string) =>
      fetch(`${base}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message }),
      }).then((res) => res.text());

    assert.equal((await (await fetch(`${base}/api/state`)).json()).travelMode, true);
    const on = await (await fetch(`${base}/api/mode`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ travel: true }),
    })).json();
    assert.equal(on.travelMode, true);
    assert.equal((await (await fetch(`${base}/api/state`)).json()).travelMode, true);

    await chat("模式切换前的消息");
    const off = await fetch(`${base}/api/mode`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ travel: false }),
    });
    assert.equal(off.status, 400);
    assert.equal((await (await fetch(`${base}/api/state`)).json()).travelMode, true);
    const history = await (await fetch(`${base}/api/history`)).json();
    assert.ok(history.messages.some((m: { content: string }) => m.content === "模式切换前的消息"));

    // 非法参数
    const bad = await fetch(`${base}/api/mode`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ travel: "yes" }),
    });
    assert.equal(bad.status, 400);
  } finally {
    await close();
  }
});

test("web: 首日保存后才开始推送行程，后续保存推送新版本", async () => {
  const root = await mkdtemp(join(tmpdir(), "minicode-web-plan-update-"));
  const title = "杭州三日游";
  const dates = ["2026-11-20", "2026-11-21", "2026-11-22"];
  const names = ["西湖", "灵隐寺", "九溪"];
  const day = (index: number) => ({ date: dates[index], items: [
    { type: "visit", name: names[index], time: "10:00", end_time: "12:00" },
  ] });
  const provider = new ToolProvider([
    { name: "save_itinerary", arguments: JSON.stringify({ title, outline: dates.map((date, index) => ({ date, visits: [{ name: names[index] }] })) }) },
    ...[1, 0, 2].map((index) => ({ name: "save_itinerary", arguments: JSON.stringify({ title, days: [day(index)] }) })),
  ]);
  const running = await startWebServer({ rootDir: root, port: 0, auth: false, providerOverride: provider });
  const base = `http://127.0.0.1:${running.port}`;
  try {
    const response = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "杭州玩三天" }),
    });
    const events: Record<string, unknown>[] = [];
    await collectSse(response, (event) => { events.push(event); });
    const updates = events.filter((event) => event.type === "plan_update").map((event) => event.plan);
    assert.deepEqual(updates.map((plan) => (plan as { revision: number }).revision), [3, 4]);
    assert.ok(events.findIndex((event) => event.type === "plan_update") < events.findIndex((event) => event.type === "reply"));
    assert.deepEqual((await (await fetch(`${base}/api/state`)).json()).plan, updates.at(-1));
  } finally {
    await running.close();
  }
});

test("web: 工作区接口（校验目录/切换/状态同步/恢复默认）", async () => {
  const { port, close, root } = await withMockServer();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 默认工作区 = 服务装配根
    assert.equal((await (await fetch(`${base}/api/state`)).json()).workspace, root);

    // 切到真实目录
    const target = await mkdtemp(join(tmpdir(), "minicode-web-ws-"));
    const switched = await (await fetch(`${base}/api/workspace`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: target }),
    })).json();
    assert.equal(switched.workspace, target);
    assert.equal((await (await fetch(`${base}/api/state`)).json()).workspace, target);

    // 不存在的目录被拒绝
    const missing = await fetch(`${base}/api/workspace`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: join(target, "no-such-dir") }),
    });
    assert.equal(missing.status, 400);

    // 文件路径（非目录）被拒绝
    const file = join(target, "afile.txt");
    await writeFile(file, "x", "utf8");
    const notDir = await fetch(`${base}/api/workspace`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: file }),
    });
    assert.equal(notDir.status, 400);

    // 空路径 = 恢复默认
    const reset = await (await fetch(`${base}/api/workspace`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "" }),
    })).json();
    assert.equal(reset.workspace, root);
  } finally {
    await close();
  }
});

test("web: 多模型配置 CRUD 与按会话选择", async () => {
  const root = await mkdtemp(join(tmpdir(), "minicode-web-models-"));
  // 无任何 Key → 旧配置回退为 Mock（全程离线），profile 全部通过 API 创建
  const running = await startWebServer({ rootDir: root, port: 0, auth: false, configOverrides: { provider: "auto" } });
  const base = `http://127.0.0.1:${running.port}`;

  try {
    const post = (url: string, body: unknown) =>
      fetch(`${base}${url}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const chat = (message: string) =>
      post("/api/chat", { message }).then((res) => res.text());

    // 初始无配置
    assert.equal((await (await fetch(`${base}/api/models`)).json()).profiles.length, 0);

    // 创建 Mock profile（首个自动成为默认，会话用它离线对话）
    const saved = await (await post("/api/models", { name: "测试 Mock", provider: "mock" })).json();
    assert.equal(saved.profiles.length, 1);
    assert.equal(saved.defaultProfile, saved.profiles[0].id);

    // 再创建 Ollama（OpenAI 兼容）
    const ollamaSaved = await (await post("/api/models", {
      name: "本地 Ollama",
      provider: "openai",
      apiKey: "ollama",
      baseUrl: "http://localhost:11434/v1",
      model: "qwen2.5:7b",
    })).json();
    const ollama = ollamaSaved.profiles.find((p: { name: string }) => p.name === "本地 Ollama");

    // 会话 A（默认 Mock）对话并选择 Ollama
    await chat("会话A的消息");
    const selected = await (await post("/api/models/select", { id: ollama.id })).json();
    assert.equal(selected.current, ollama.id);
    assert.equal((await (await fetch(`${base}/api/state`)).json()).modelProfile, ollama.id);

    // 新会话 B 回到默认 Mock
    await post("/api/new", {});
    assert.equal((await (await fetch(`${base}/api/state`)).json()).modelProfile, saved.defaultProfile);

    // 恢复会话 A：仍记得自己选了 Ollama（按会话记忆模型）
    const sessions = await (await fetch(`${base}/api/sessions`)).json();
    const sessionA = sessions.sessions.find((s: { current: boolean }) => !s.current);
    const resumed = await (await post("/api/resume", { id: sessionA.id })).json();
    assert.ok(resumed.messages.some((m: { content: string }) => m.content === "会话A的消息"));
    assert.equal((await (await fetch(`${base}/api/state`)).json()).modelProfile, ollama.id);

    // 正在使用的模型不能删
    assert.equal((await post("/api/models/delete", { id: ollama.id })).status, 400);

    // 更新：Key 留空保留旧值
    const updated = await (await post("/api/models", {
      id: ollama.id,
      name: "本地 Ollama 改名",
      provider: "openai",
      model: "qwen2.5:14b",
    })).json();
    const renamed = updated.profiles.find((p: { id: string }) => p.id === ollama.id);
    assert.equal(renamed.name, "本地 Ollama 改名");
    assert.equal(renamed.model, "qwen2.5:14b");
    assert.equal(renamed.apiKey, "****"); // 旧 Key（ollama）被保留并打码

    // 非 mock 新建缺 Key 被拒
    assert.equal((await post("/api/models", { name: "缺Key", provider: "deepseek" })).status, 400);

    // 删除未使用的模型
    const deleted = await (await post("/api/models/delete", { id: saved.profiles[0].id })).json();
    assert.equal(deleted.deleted, true);
  } finally {
    await running.close();
  }
});

test("web: 会话列表与恢复（新会话不覆盖旧会话）", async () => {
  const { port, close } = await withMockServer();
  const base = `http://127.0.0.1:${port}`;

  try {
    const chat = (message: string) =>
      fetch(`${base}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message }),
      }).then((res) => res.text());

    // 会话 A：一条消息并落盘
    await chat("会话A");
    // 新会话
    const created = await (await fetch(`${base}/api/new`, { method: "POST" })).json();
    assert.ok(created.id !== undefined);
    // 会话 B：也发一条，让新会话落盘
    await chat("会话B");

    // 会话列表：新旧两个会话都在磁盘上，互不覆盖
    const sessions = await (await fetch(`${base}/api/sessions`)).json();
    assert.equal(sessions.currentId, created.id);
    assert.equal(sessions.sessions.length, 2, "新旧两个会话都应存在");
    const oldSession = sessions.sessions.find((s: { current: boolean }) => !s.current);
    assert.ok(oldSession !== undefined);
    assert.ok(oldSession.messageCount >= 2, "旧会话消息完整保留");

    // 恢复旧会话：历史回来了
    const resumed = await (await fetch(`${base}/api/resume`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: oldSession.id }),
    })).json();
    assert.ok(resumed.messages.some((m: { role: string; content: string }) => m.content === "会话A"));
    assert.doesNotMatch(JSON.stringify(resumed.messages), /会话B/);
    assert.equal((await (await fetch(`${base}/api/state`)).json()).title, resumed.title);

    // 恢复不存在的会话
    const missing = await fetch(`${base}/api/resume`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "sess_not_exists" }),
    });
    assert.equal(missing.status, 404);
  } finally {
    await close();
  }
});

test("web: 重命名 / 删除会话（连带归档）", async () => {
  const { port, close } = await withMockServer();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 会话 A 落盘 → 新会话 B
    await (await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "旧会话" }),
    })).text();
    const created = await (await fetch(`${base}/api/new`, { method: "POST" })).json();

    // 重命名当前会话（B）
    const renamed = await (await fetch(`${base}/api/rename`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "我的新标题" }),
    })).json();
    assert.equal(renamed.title, "我的新标题");
    assert.equal((await (await fetch(`${base}/api/state`)).json()).title, "我的新标题");

    // 空标题被拒
    const empty = await fetch(`${base}/api/rename`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "  " }),
    });
    assert.equal(empty.status, 400);

    // 不能删当前会话
    const selfDelete = await fetch(`${base}/api/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: created.id }),
    });
    assert.equal(selfDelete.status, 400);

    // 删除旧会话 A：列表里消失
    const before = await (await fetch(`${base}/api/sessions`)).json();
    const oldId = before.sessions.find((s: { current: boolean }) => !s.current).id;
    const deleted = await (await fetch(`${base}/api/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: oldId }),
    })).json();
    assert.equal(deleted.deleted, true);
    const after = await (await fetch(`${base}/api/sessions`)).json();
    assert.ok(!after.sessions.some((s: { id: string }) => s.id === oldId));
  } finally {
    await close();
  }
});

test("web: 未落盘空白草稿不再产生'打不开也删不掉'的幽灵会话", async () => {
  const { port, close } = await withMockServer();
  const base = `http://127.0.0.1:${port}`;

  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  try {
    // 会话 A 落盘 → 新建空白草稿 B（还没发消息）
    await (await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "任务A" }),
    })).text();
    const draft = await (await fetch(`${base}/api/new`, { method: "POST" })).json();

    // 切回 A 后：空白草稿 B 未落盘，不应出现在列表里（否则点了只会"切换会话失败"）
    const sessions = (await (await fetch(`${base}/api/sessions`)).json()).sessions;
    const sessionA = sessions.find((s: { id: string }) => s.id !== draft.id);
    await post("/api/resume", { id: sessionA.id });
    const listAway = await (await fetch(`${base}/api/sessions`)).json();
    assert.ok(
      !listAway.sessions.some((s: { id: string }) => s.id === draft.id),
      "切走后空白草稿不再展示",
    );

    // 同进程内仍可切回来（内存草稿直接恢复，而不是 404"未找到会话"）
    const back = await post("/api/resume", { id: draft.id });
    assert.equal(back.status, 200);
    assert.deepEqual((await back.json()).messages, []);

    // 切回 A 后删除草稿：未落盘没有文件可删，但注册要被清掉 —— 再恢复就是真的 404
    await post("/api/resume", { id: sessionA.id });
    const del = await (await post("/api/delete", { id: draft.id })).json();
    assert.equal(del.deleted, false, "草稿未落盘，没有文件可删");
    assert.equal((await post("/api/resume", { id: draft.id })).status, 404, "删除后草稿从内存注销");
  } finally {
    await close();
  }
});

test("web: 工作区文件夹浏览接口（只列目录、支持 ~ 展开）", async () => {
  const { port, close } = await withMockServer();
  const base = `http://127.0.0.1:${port}`;
  const sandbox = await mkdtemp(join(tmpdir(), "minicode-fs-"));
  await mkdir(join(sandbox, "alpha"));
  await mkdir(join(sandbox, "Beta"));
  await mkdir(join(sandbox, ".hidden"));
  await writeFile(join(sandbox, "note.txt"), "x");

  const dirsOf = async (path?: string) => {
    const res = await fetch(`${base}/api/fs/dirs${path === undefined ? "" : `?path=${encodeURIComponent(path)}`}`);
    return { status: res.status, data: await res.json() };
  };

  try {
    const list = await dirsOf(sandbox);
    assert.equal(list.status, 200);
    assert.equal(list.data.path, sandbox);
    assert.equal(list.data.parent, dirname(sandbox));
    const names = list.data.dirs.map((dir: { name: string }) => dir.name);
    assert.ok(names.includes("alpha") && names.includes("Beta") && names.includes(".hidden"));
    assert.ok(!names.includes("note.txt"), "只列目录不列文件");
    assert.equal(names.at(-1), ".hidden", "隐藏目录排在最后");
    assert.equal(list.data.dirs.find((dir: { name: string }) => dir.name === ".hidden").hidden, true);

    // 不存在的文件夹 / 文件都不可浏览
    assert.equal((await dirsOf(join(sandbox, "nope"))).status, 404);
    assert.equal((await dirsOf(join(sandbox, "note.txt"))).status, 400);
    // 默认起点 = 主目录；~ 展开后同样是主目录
    assert.equal((await dirsOf()).data.path, homedir());
    assert.equal((await dirsOf("~")).data.path, homedir());

    // /api/workspace 也支持 ~（省去手输完整路径）
    const ws = await (await fetch(`${base}/api/workspace`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "~" }),
    })).json();
    assert.equal(ws.workspace, homedir());
    await fetch(`${base}/api/workspace`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "" }),
    });
  } finally {
    await close();
  }
});

test("web: 重启后自动恢复最近的会话（不再从空白新会话开始）", async () => {
  const root = await mkdtemp(join(tmpdir(), "minicode-web-restore-"));
  const chat = (base: string, message: string) =>
    fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message }),
    }).then((res) => res.text());

  const first = await startWebServer({ rootDir: root, port: 0, auth: false, configOverrides: { provider: "mock" } });
  const base1 = `http://127.0.0.1:${first.port}`;
  let recentId = "";
  try {
    await chat(base1, "第一个会话");
    // 让两个会话的 updatedAt 明确分先后，避免同毫秒并列导致"最近会话"不稳定
    await new Promise((resolve) => setTimeout(resolve, 20));
    await fetch(`${base1}/api/new`, { method: "POST" });
    await chat(base1, "第二个会话");
    recentId = (await (await fetch(`${base1}/api/sessions`)).json()).currentId;
  } finally {
    await first.close();
  }

  const second = await startWebServer({ rootDir: root, port: 0, auth: false, configOverrides: { provider: "mock" } });
  const base2 = `http://127.0.0.1:${second.port}`;
  try {
    const sessions = await (await fetch(`${base2}/api/sessions`)).json();
    assert.equal(sessions.currentId, recentId, "重启后当前会话 = 最近使用的会话");
    const history = await (await fetch(`${base2}/api/history`)).json();
    assert.ok(history.messages.some((m: { content: string }) => m.content === "第二个会话"));
  } finally {
    await second.close();
  }
});

test("web: 执行中 steer 注入 + 排队，输出进入同一条流", async () => {
  const provider = new ControlledProvider();
  const root = await mkdtemp(join(tmpdir(), "minicode-web-"));
  const running = await startWebServer({ rootDir: root, port: 0, auth: false, providerOverride: provider });
  const base = `http://127.0.0.1:${running.port}`;

  try {
    // 第一轮：挂起等待 release（不先读 body，保持 SSE 打开）
    const firstChat = fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "第一条" }),
    });
    await provider.waitForCall();

    // 执行中再发送 → steer，立即返回
    const steerRes = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "中途转向" }),
    });
    const steerData = await steerRes.json();
    assert.equal(steerData.steered, true);
    assert.match(steerData.note, /已注入当前执行轮/);

    // 显式排队一条（只允许执行中使用）
    const queueRes = await fetch(`${base}/api/queue`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "排队消息" }),
    });
    assert.equal((await queueRes.json()).queued, true);

    // 依次放行三轮：第一条 → 排队消息（显式 queue）→ 中途转向（steer 太晚自动续排）
    provider.release("第一轮回复");
    await provider.waitForCall();
    provider.release("第二轮回复");
    await provider.waitForCall();
    provider.release("第三轮回复");

    const stream = await (await firstChat).text();
    // 三个轮次的回复都出现在同一条 SSE 流里（waitForIdle 保持了流）
    assert.match(stream, /第一轮回复/);
    assert.match(stream, /第二轮回复/);
    assert.match(stream, /第三轮回复/);
    // 每轮一个 turn_start，卡片在前端按轮切换
    assert.equal((stream.match(/"type":"turn_start"/g) ?? []).length, 3);
    assert.match(stream, /"type":"done"/);

    // 空闲时排队被拒绝
    const idleQueue = await fetch(`${base}/api/queue`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "x" }),
    });
    assert.equal(idleQueue.status, 400);

    // 空闲时停止返回 false
    const stop = await (await fetch(`${base}/api/stop`, { method: "POST" })).json();
    assert.equal(stop.stopped, false);
  } finally {
    await running.close();
  }
});

test("web: 多会话并行执行（Codex 式多任务）", async () => {
  const provider = new ControlledProvider();
  const root = await mkdtemp(join(tmpdir(), "minicode-web-parallel-"));
  const running = await startWebServer({ rootDir: root, port: 0, auth: false, providerOverride: provider });
  const base = `http://127.0.0.1:${running.port}`;

  try {
    const chat = (message: string) =>
      fetch(`${base}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message }),
      });

    // 会话 A 开始执行（挂起）
    const chatA = chat("会话A任务");
    await provider.waitForCall();

    // A 执行中新建会话 B 并发消息（不被 409 拒绝，两条流并行）
    await fetch(`${base}/api/new`, { method: "POST" });
    const chatB = chat("会话B任务");
    await provider.waitForCall();

    // 两个会话同时运行：当前 B 在跑，A 在后台跑
    const sessions = await (await fetch(`${base}/api/sessions`)).json();
    assert.equal(sessions.currentRunning, true, "当前会话 B 已开始执行");

    // A、B 各自放行，两条流独立完成
    provider.release("A回复");
    provider.release("B回复");
    const streamA = await (await chatA).text();
    const streamB = await (await chatB).text();
    assert.match(streamA, /A回复/);
    assert.doesNotMatch(streamA, /B回复/);
    assert.match(streamB, /B回复/);
    assert.doesNotMatch(streamB, /A回复/);
    assert.match(streamA, /"type":"done"/);
    assert.match(streamB, /"type":"done"/);

    // 两个会话都各自落盘（多任务互不干扰）
    const list = await (await fetch(`${base}/api/sessions`)).json();
    assert.ok(list.sessions.length >= 2);
    assert.ok(list.sessions.every((s: { running: boolean }) => s.running === false));

    // 恢复 A：历史完整
    const resumedA = await (await fetch(`${base}/api/resume`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: list.sessions.find((s: { current: boolean }) => !s.current).id }),
    })).json();
    assert.ok(resumedA.messages.some((m: { content: string }) => m.content === "会话A任务"));
  } finally {
    await running.close();
  }
});

test("web: 行程路线接口返回真实路径几何（高德方向 API；景点+住宿，餐厅排除）", async () => {
  const root = await mkdtemp(join(tmpdir(), "minicode-web-routes-"));
  await mkdir(join(root, "plans"), { recursive: true });
  await writeFile(
    join(root, "plans", "测试路线.json"),
    JSON.stringify({
      title: "测试路线",
      days: [
        {
          items: [
            { name: "酒店", type: "accommodation", location: { name: "酒店", latitude: 28.96, longitude: 118.86 } },
            { name: "A点", type: "visit", time: "09:00", location: { name: "A点", latitude: 28.962, longitude: 118.863 } },
            // 餐厅候选位于两点之间：不应出现在路线 legs 里
            { name: "中途餐厅", type: "meal", subtype: "lunch", location: { name: "中途餐厅", latitude: 28.961, longitude: 118.864 } },
            { name: "B点", type: "visit", time: "10:00", location: { name: "B点", latitude: 28.963, longitude: 118.866 } },
            { name: "回酒店休息", type: "rest", location: { name: "酒店", latitude: 28.96, longitude: 118.86 } },
            // 同一酒店点位的第二个休息块：不应重复请求路径（直连占位）
            { name: "夜宿酒店", type: "rest", location: { name: "酒店", latitude: 28.96, longitude: 118.86 } },
          ],
        },
        {
          items: [
            { name: "酒店", type: "accommodation", location: { name: "酒店", latitude: 28.97, longitude: 118.87 } },
            { name: "C点", type: "visit", time: "09:00", location: { name: "C点", latitude: 28.971, longitude: 118.871 } },
          ],
        },
      ],
    }),
    "utf8",
  );

  const running = await startWebServer({ rootDir: root, port: 0, auth: false, configOverrides: { provider: "mock" } });
  // 服务端在请求时懒读取全局高德客户端，测试后注入假客户端即可
  const calls: string[] = [];
  setAmapKey("test-key", (async (url: string | URL | Request) => {
    const parsed = new URL(String(url));
    assert.match(parsed.pathname, /\/v3\/direction\/walking/); // 各段直距 < 1.5km → 步行模式
    const origin = parsed.searchParams.get("origin") ?? "";
    const destination = parsed.searchParams.get("destination") ?? "";
    calls.push(`${origin}→${destination}`);
    return new Response(
      JSON.stringify({
        status: "1",
        infocode: "10000",
        route: {
          paths: [{
            distance: "950",
            duration: "720",
            steps: [{ polyline: `${origin};${destination}` }],
          }],
        },
      }),
      { headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch);

  try {
    const res = await fetch(
      `http://127.0.0.1:${running.port}/api/plans/${encodeURIComponent("测试路线")}/routes`,
    );
    const data = await res.json();
    assert.equal(data.available, true);
    assert.deepEqual(data.days.map((day: { day: number }) => day.day), [1, 2]);
    // 路线 = 酒店 → A点 → B点 → 酒店 → 酒店；餐厅不参与；同点位两条目不请求路径
    assert.deepEqual(calls, [
      "118.86,28.96→118.863,28.962",
      "118.863,28.962→118.866,28.963",
      "118.866,28.963→118.86,28.96",
      "118.87,28.97→118.871,28.971",
    ]);
    assert.equal(data.days[0].legs.length, 4);
    assert.equal(data.days[0].legs[3].straight, true);
    const leg = data.days[0].legs[0];
    assert.equal(leg.mode, "walking");
    assert.equal(leg.distanceM, 950);
    assert.deepEqual(leg.points, [
      [28.96, 118.86],
      [28.962, 118.863],
    ]);

    const dayResponse = await fetch(
      `http://127.0.0.1:${running.port}/api/plans/${encodeURIComponent("测试路线")}/routes?day=1`,
    );
    assert.equal(dayResponse.status, 200);
    const dayData = await dayResponse.json();
    assert.deepEqual(dayData.days.map((day: { day: number }) => day.day), [1]);
    assert.deepEqual(dayData.days[0].legs, data.days[0].legs.map((leg: { source?: string }) => leg.source === "amap" ? { ...leg, source: "cache" } : leg));
    const secondDayResponse = await fetch(
      `http://127.0.0.1:${running.port}/api/plans/${encodeURIComponent("测试路线")}/routes?day=2`,
    );
    assert.equal(secondDayResponse.status, 200);
    const secondDayData = await secondDayResponse.json();
    assert.deepEqual(secondDayData.days.map((day: { day: number }) => day.day), [2]);
    assert.deepEqual(secondDayData.days[0].legs, data.days[1].legs.map((leg: { source?: string }) => leg.source === "amap" ? { ...leg, source: "cache" } : leg));
    assert.equal(calls.length, 4, "按天重取应命中持久路线缓存，不重复调用高德");
  } finally {
    setAmapKey(undefined);
    await running.close();
  }
});

test("web: 旅行者档案导入（上传解析）/保存/列表/详情/删除接口", async () => {
  const { port, close } = await withMockServer();
  const base = `http://127.0.0.1:${port}`;
  const fixture = await readFile(join(import.meta.dirname, "fixtures", "档案-已填示例.docx"));

  try {
    // 导入：解析填好的 Word，只返回预览、不落盘
    const imported = await (
      await fetch(`${base}/api/profiles/import?name=${encodeURIComponent("档案-已填示例.docx")}`, {
        method: "POST",
        body: fixture,
      })
    ).json();
    assert.equal(imported.name, "爸爸");
    assert.equal(imported.fields.allergies, "花生");
    assert.equal((await (await fetch(`${base}/api/profiles`)).json()).profiles.length, 0, "确认前不落盘");

    // 前端确认后保存
    const saved = await (
      await fetch(`${base}/api/profiles/save`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: imported.name,
          fields: imported.fields,
          source: { file: "档案-已填示例.docx", rawText: imported.rawText },
        }),
      })
    ).json();
    assert.equal(saved.ok, true);

    const list = await (await fetch(`${base}/api/profiles`)).json();
    assert.equal(list.profiles.length, 1);
    assert.equal(list.profiles[0].name, "爸爸");
    assert.match(list.profiles[0].summary, /花生/);

    const detail = await (
      await fetch(`${base}/api/profiles/detail?id=${encodeURIComponent(saved.profile.id)}`)
    ).json();
    assert.equal(detail.profile.fields.spicy, "微辣");

    // 删除
    const deleted = await (
      await fetch(`${base}/api/profiles/delete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: saved.profile.id }),
      })
    ).json();
    assert.equal(deleted.deleted, true);
    assert.equal((await (await fetch(`${base}/api/profiles`)).json()).profiles.length, 0);
  } finally {
    await close();
  }
});

test("web: 行程条目编辑（替换/调序/删除，重生成 md 与质量报告）+ 就近推荐", async () => {
  const root = await mkdtemp(join(tmpdir(), "minicode-web-edit-"));
  await mkdir(join(root, "plans"), { recursive: true });
  await writeFile(
    join(root, "plans", "编辑测试.json"),
    JSON.stringify({
      title: "编辑测试",
      days: [
        {
          date: "2026-10-11",
          items: [
            { id: "a", name: "A景点", type: "visit", time: "09:00", end_time: "10:00", location: { name: "A景点", latitude: 30.0, longitude: 120.0 }, source: "amap", confidence: "high" },
            { id: "t", name: "A到B", type: "transport", time: "10:00", end_time: "10:20" },
            { id: "b", name: "B景点", type: "visit", time: "10:20", end_time: "11:20", location: { name: "B景点", latitude: 30.01, longitude: 120.01 }, source: "amap", confidence: "high" },
            { id: "m1", name: "午饭甲", type: "meal", subtype: "lunch", location: { name: "午饭甲", latitude: 30.005, longitude: 120.005 }, source: "amap", confidence: "medium" },
            { id: "m2", name: "午饭乙", type: "meal", subtype: "lunch", location: { name: "午饭乙", latitude: 30.006, longitude: 120.006 }, source: "amap", confidence: "medium" },
            { id: "m3", name: "午饭丙", type: "meal", subtype: "lunch", location: { name: "午饭丙", latitude: 30.007, longitude: 120.007 }, source: "amap", confidence: "medium" },
            { id: "m4", name: "午饭丁", type: "meal", subtype: "lunch", location: { name: "午饭丁", latitude: 30.008, longitude: 120.008 }, source: "amap", confidence: "medium" },
            { id: "d1", name: "晚饭", type: "meal", subtype: "dinner", location: { name: "晚饭", latitude: 30.004, longitude: 120.004 }, source: "amap", confidence: "medium" },
          ],
        },
      ],
    }),
    "utf8",
  );
  setAmapKey(undefined); // 确保从无 Key 状态开始（推荐降级路径）
  const running = await startWebServer({ rootDir: root, port: 0, auth: false, configOverrides: { provider: "mock" } });
  const base = `http://127.0.0.1:${running.port}`;
  const edit = (body: unknown) =>
    fetch(`${base}/api/plans/edit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const loadPlan = async () =>
    (await (await fetch(`${base}/api/plans/${encodeURIComponent("编辑测试")}`)).json()) as {
      days: Array<{ items: Array<{ id?: string; name?: string; time?: string; end_time?: string; note?: string; location?: { latitude?: number } }> }>;
    };

  try {
    // 替换（带坐标，不经推荐/地理编码）
    const replaced = await edit({
      title: "编辑测试",
      day: 1,
      item_id: "b",
      op: "replace",
      replacement: { name: "新B景点", latitude: 30.02, longitude: 120.02, rating: 4.7, cost: 35 },
    });
    assert.equal(replaced.status, 200);
    let plan = await loadPlan();
    const newB = plan.days[0].items.find((item) => item.id === "b")!;
    assert.equal(newB.name, "新B景点");
    assert.equal(newB.location?.latitude, 30.02);
    assert.match(newB.note ?? "", /评分4\.7（待核实）｜人均约¥35/);

    // 调序：B 上移与 A 交换位置，时间槽跟着槽位走
    assert.equal((await edit({ title: "编辑测试", day: 1, item_id: "b", op: "move", direction: "up" })).status, 200);
    plan = await loadPlan();
    const items = plan.days[0].items;
    assert.equal(items[0].id, "b");
    assert.equal(items[0].time, "09:00");
    assert.equal(items[0].end_time, "10:00");
    assert.equal(items[2].id, "a");
    assert.equal(items[2].time, "10:20");

    // 删除一个午餐候选
    assert.equal((await edit({ title: "编辑测试", day: 1, item_id: "m4", op: "remove" })).status, 200);
    plan = await loadPlan();
    assert.ok(!plan.days[0].items.some((item) => item.id === "m4"));

    // Markdown 与质量报告随编辑重生成
    assert.match(await readFile(join(root, "plans", "编辑测试.md"), "utf8"), /新B景点/);
    const quality = JSON.parse(await readFile(join(root, "plans", "编辑测试.quality.json"), "utf8")) as { score: number };
    assert.equal(typeof quality.score, "number");

    // 非法操作 / 不存在的条目 → 400
    assert.equal((await edit({ title: "编辑测试", day: 1, item_id: "b", op: "explode" })).status, 400);
    assert.equal((await edit({ title: "编辑测试", day: 1, item_id: "不存在", op: "remove" })).status, 400);

    // 无高德 Key：推荐接口降级提示，不报错
    const degraded = await (await fetch(
      `${base}/api/plans/${encodeURIComponent("编辑测试")}/suggest?day=1&item_id=a`,
    )).json();
    assert.equal(degraded.available, false);
    assert.match(degraded.reason, /高德/);

    // 有（假）高德：就近推荐，且剔除已在行程中的同名地点
    setAmapKey("test-key", (async (url: string | URL | Request) => {
      const parsed = new URL(String(url));
      assert.match(parsed.pathname, /\/v3\/place\/text/);
      const keywords = parsed.searchParams.get("keywords") ?? "";
      const pois = keywords.includes("博物馆")
        ? []
        : [
            { id: "p1", name: "新B景点", location: "120.03,30.03", address: "测试地址1", biz_ext: { rating: "4.5" } },
            { id: "p2", name: "候选景点丙", location: "120.031,30.031", address: "测试地址2", biz_ext: { rating: "4.9" } },
          ];
      return new Response(JSON.stringify({ status: "1", infocode: "10000", pois }), { headers: { "Content-Type": "application/json" } });
    }) as typeof fetch);
    const suggested = await (await fetch(
      `${base}/api/plans/${encodeURIComponent("编辑测试")}/suggest?day=1&item_id=a`,
    )).json();
    setAmapKey(undefined);
    assert.equal(suggested.available, true);
    const names = suggested.options.map((option: { name: string }) => option.name);
    assert.ok(!names.includes("新B景点"), "已在行程中的地点不应再被推荐");
    assert.ok(names.includes("候选景点丙"));
  } finally {
    setAmapKey(undefined);
    await running.close();
  }
});

test("web: POI 照片接口（高德 photos，服务端缓存，无 Key 时明确不可用）", async () => {
  const root = await mkdtemp(join(tmpdir(), "minicode-web-photos-"));
  const running = await startWebServer({ rootDir: root, port: 0, auth: false, configOverrides: { provider: "mock" } });
  const base = `http://127.0.0.1:${running.port}`;
  let calls = 0;
  setAmapKey("test-key", (async (url: string | URL | Request) => {
    calls += 1;
    const parsed = new URL(String(url));
    assert.match(parsed.pathname, /\/v3\/place\/text/);
    assert.equal(parsed.searchParams.get("keywords"), "水亭门城墙");
    return new Response(
      JSON.stringify({
        status: "1",
        infocode: "10000",
        pois: [{
          id: "p1",
          name: "水亭门城墙",
          location: "118.8668,28.9621",
          photos: [{ url: "https://img.example/a.jpg" }],
        }],
      }),
      { headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch);

  try {
    const url = `${base}/api/poi-photos?name=${encodeURIComponent("水亭门城墙")}&lat=28.962&lng=118.867`;
    const first = await (await fetch(url)).json();
    assert.deepEqual(first.photos, ["https://img.example/a.jpg"]);
    const second = await (await fetch(url)).json();
    assert.deepEqual(second.photos, ["https://img.example/a.jpg"]);
    assert.equal(calls, 1, "第二次请求应命中服务端缓存");

    // 未配置高德 Key：明确返回 available=false
    setAmapKey(undefined);
    const missing = await (await fetch(`${base}/api/poi-photos?name=x&lat=1&lng=2`)).json();
    assert.equal(missing.available, false);
  } finally {
    setAmapKey(undefined);
    await running.close();
  }
});

test("web: 照片接口并发去重（同名同坐标只请求一次上游）", async () => {
  const root = await mkdtemp(join(tmpdir(), "minicode-web-photos2-"));
  const running = await startWebServer({ rootDir: root, port: 0, auth: false, configOverrides: { provider: "mock" } });
  let calls = 0;
  setAmapKey("test-key", (async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 50));
    return new Response(
      JSON.stringify({
        status: "1",
        infocode: "10000",
        pois: [{ id: "p", name: "测试点", location: "118.8,28.9", photos: [{ url: "https://img.example/p.jpg" }] }],
      }),
      { headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch);

  try {
    const url = `http://127.0.0.1:${running.port}/api/poi-photos?name=${encodeURIComponent("测试点")}&lat=28.9&lng=118.8`;
    const [d1, d2] = await Promise.all([fetch(url).then((r) => r.json()), fetch(url).then((r) => r.json())]);
    assert.deepEqual(d1.photos, ["https://img.example/p.jpg"]);
    assert.deepEqual(d2.photos, ["https://img.example/p.jpg"]);
    assert.equal(calls, 1, "并发同名请求应合并为一次上游调用");
  } finally {
    setAmapKey(undefined);
    await running.close();
  }
});

test("web: 删除行程接口（连带 Markdown 与质量报告）", async () => {
  const root = await mkdtemp(join(tmpdir(), "minicode-web-plans-"));
  await mkdir(join(root, "plans"), { recursive: true });
  const writePlan = (name: string, title: string) =>
    writeFile(join(root, "plans", name), JSON.stringify({ title, days: [{ items: [{ name: "x" }] }] }), "utf8");
  await writePlan("待删除.json", "待删除");
  await writeFile(join(root, "plans", "待删除.md"), "# 待删除", "utf8");
  await writeFile(join(root, "plans", "待删除.quality.json"), "{}", "utf8");
  await writeFile(join(root, "plans", "待删除.quality.md"), "# 质量报告", "utf8");
  await writePlan("保留.json", "保留");

  const running = await startWebServer({ rootDir: root, port: 0, auth: false, configOverrides: { provider: "mock" } });
  const base = `http://127.0.0.1:${running.port}`;
  const del = (body: unknown) =>
    fetch(`${base}/api/plans/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  try {
    const res = await del({ title: "待删除" });
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.found, true);
    assert.equal(data.deleted, 4);

    const remaining = (await readdir(join(root, "plans"))).sort();
    assert.deepEqual(remaining, ["保留.json"]);

    // 缺标题 → 400；不存在的行程 → found=false
    assert.equal((await del({})).status, 400);
    const missing = await (await del({ title: "不存在" })).json();
    assert.equal(missing.found, false);

    // 列表接口不再包含已删除项
    const list = await (await fetch(`${base}/api/plans`)).json();
    assert.ok(!list.plans.some((plan: { title: string }) => plan.title === "待删除"));
  } finally {
    await running.close();
  }
});

test("web: 审批模式——自动编辑（默认）下文件写入免确认", async () => {
  const root = await mkdtemp(join(tmpdir(), "minicode-approval-"));
  const provider = new ToolProvider([{ name: "write_file", arguments: JSON.stringify({ path: "auto.txt", content: "hi" }) }]);
  const running = await startWebServer({ rootDir: root, port: 0, auth: false, providerOverride: provider });
  const base = `http://127.0.0.1:${running.port}`;

  try {
    assert.equal((await (await fetch(`${base}/api/state`)).json()).approvalMode, "edits");
    const res = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "写个文件" }),
    });
    const stream = await collectSse(res);
    assert.doesNotMatch(stream, /"type":"permission"/);
    assert.match(stream, /"type":"done"/);
    assert.equal(await readFile(join(root, "auto.txt"), "utf8"), "hi");
  } finally {
    await running.close();
  }
});

test("web: 审批模式——逐条确认时文件写入需批准", async () => {
  const root = await mkdtemp(join(tmpdir(), "minicode-approval-"));
  const provider = new ToolProvider([{ name: "write_file", arguments: JSON.stringify({ path: "gated.txt", content: "ok" }) }]);
  const running = await startWebServer({ rootDir: root, port: 0, auth: false, providerOverride: provider });
  const base = `http://127.0.0.1:${running.port}`;

  try {
    await fetch(`${base}/api/approval`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "ask" }),
    });
    assert.equal((await (await fetch(`${base}/api/state`)).json()).approvalMode, "ask");

    const res = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "写个文件" }),
    });
    let sawPermission = false;
    await collectSse(res, async (event) => {
      if (event.type === "permission") {
        sawPermission = true;
        assert.equal(event.tool, "write_file");
        assert.equal(event.canAlways, true);
        await fetch(`${base}/api/permission`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: event.id, allowed: true }),
        });
      }
    });

    assert.equal(sawPermission, true);
    assert.equal(await readFile(join(root, "gated.txt"), "utf8"), "ok");
  } finally {
    await running.close();
  }
});

test("web: 审批模式——信任会话下 bash 变更命令免确认", async () => {
  const root = await mkdtemp(join(tmpdir(), "minicode-approval-"));
  const provider = new ToolProvider([{ name: "bash", arguments: JSON.stringify({ command: "echo trusted > t.txt" }) }]);
  const running = await startWebServer({ rootDir: root, port: 0, auth: false, providerOverride: provider });
  const base = `http://127.0.0.1:${running.port}`;

  try {
    await fetch(`${base}/api/approval`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "trust" }),
    });
    assert.equal((await (await fetch(`${base}/api/state`)).json()).approvalMode, "trust");

    const res = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "写文件" }),
    });
    const stream = await collectSse(res);
    assert.doesNotMatch(stream, /"type":"permission"/);
    assert.equal((await readFile(join(root, "t.txt"), "utf8")).trim(), "trusted");

    await fetch(`${base}/api/approval`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "edits" }),
    });
    assert.equal((await (await fetch(`${base}/api/state`)).json()).approvalMode, "edits");
  } finally {
    await running.close();
  }
});

test("web: bash 命令记忆——批准一次后同前缀命令免确认", async () => {
  const root = await mkdtemp(join(tmpdir(), "minicode-approval-"));
  const provider = new ToolProvider([
    { name: "bash", arguments: JSON.stringify({ command: "npm test" }) },
    { name: "bash", arguments: JSON.stringify({ command: "npm test --silent" }) },
  ]);
  const running = await startWebServer({ rootDir: root, port: 0, auth: false, providerOverride: provider });
  const base = `http://127.0.0.1:${running.port}`;

  try {
    const first = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "跑测试" }),
    });
    let commandKey = "";
    const firstStream = await collectSse(first, async (event) => {
      if (event.type === "permission") {
        commandKey = String(event.commandKey);
        await fetch(`${base}/api/permission`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: event.id, allowed: "always-command" }),
        });
      }
    });
    assert.equal(commandKey, "npm test");
    assert.match(firstStream, /"type":"permission"/);

    const second = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "再跑一次" }),
    });
    const secondStream = await collectSse(second);
    assert.doesNotMatch(secondStream, /"type":"permission"/);
    assert.match(secondStream, /"type":"done"/);
  } finally {
    await running.close();
  }
});

test("web: /api/approval 非法参数被拒绝", async () => {
  const { port, close } = await withMockServer();
  const base = `http://127.0.0.1:${port}`;
  try {
    const bad = await fetch(`${base}/api/approval`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "yolo" }),
    });
    assert.equal(bad.status, 400);
  } finally {
    await close();
  }
});

test("web: 恢复会话是快速纯加载（不再在切换时触发摘要 LLM 调用）", async () => {
  const root = await mkdtemp(join(tmpdir(), "minicode-resume-"));
  // 预置一个"超长"会话：旧逻辑会在 /api/resume 时同步压缩（调 LLM，数秒延迟）
  const store = new JsonFileSessionStore(join(root, ".minicode", "sessions"));
  const longSession = new Session("sess_long_resume");
  for (let i = 0; i < 12; i++) {
    longSession.add("user", `问题${i} ${"细节".repeat(80)}`);
    longSession.add("assistant", `回答${i} ${"内容".repeat(80)}`);
  }
  await store.save(longSession);

  let chatCalls = 0;
  const provider: ChatProvider = {
    name: "counting",
    async chat() {
      chatCalls += 1;
      return "不应被调用";
    },
  };
  const running = await startWebServer({ rootDir: root, port: 0, auth: false, providerOverride: provider });
  const base = `http://127.0.0.1:${running.port}`;

  try {
    const started = Date.now();
    const res = await fetch(`${base}/api/resume`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "sess_long_resume" }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.messages.length, 24, "历史完整返回（未压缩）");
    assert.equal(chatCalls, 0, "切换不得触发任何摘要/LLM 调用");
    assert.ok(Date.now() - started < 2000, "切换应远快于 LLM 往返（<2s）");
  } finally {
    await running.close();
  }
});
