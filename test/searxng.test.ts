import assert from "node:assert/strict";
import { test } from "node:test";
import { createSearxngProvider } from "../src/tools/searxng.ts";
import { PlaceSourceClient } from "../src/tools/place-sources.ts";
import { createVisitInfoTool } from "../src/tools/place-visit-info.ts";
import { createDefaultRegistry } from "../src/tools/all.ts";
import { ToolDiagnostics } from "../src/core/tool-diagnostics.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const args = { place: "测试博物馆", city: "某市", fields: ["hours", "closure"] };
const result = { title: "测试博物馆参观指南", content: "开放时间09:00-17:00；周一闭馆", url: "https://museum.example/visit", engines: ["yahoo"] };

test("SearXNG JSON有界转换保留原始URL、引擎来源，拒绝无效条目与伪造分级", async () => {
  let queried: URL | undefined;
  const provider = createSearxngProvider({ url: "http://127.0.0.1:18888/prefix/", engines: "yahoo,yandex", fetch: async (input) => {
    queried = new URL(String(input));
    return Response.json({ results: [{ title: "invalid", url: "file:///etc/passwd" }, { ...result, kind: "official", title: "<b>测试博物馆参观指南</b>" }, { title: 42, content: "09:00-17:00", url: "https://bad.example/" }] });
  } })!;
  const sources = await provider.search("测试博物馆 某市 开放时间", { maxResults: 5 });
  assert.equal(queried?.pathname, "/prefix/search");
  assert.equal(queried?.searchParams.get("q"), "测试博物馆 某市 开放时间");
  assert.equal(queried?.searchParams.get("format"), "json");
  assert.equal(queried?.searchParams.get("engines"), "yahoo,yandex");
  assert.equal(sources.length, 1); assert.equal(sources[0]?.url, result.url);
  assert.equal(sources[0]?.engine, "searxng:yahoo"); assert.equal(sources[0]?.kind, undefined);
  assert.equal(sources[0]?.title, result.title);
});

test("默认Registry配置SearXNG后优先使用，已满足字段不访问旧搜索", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "searxng-registry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0]) => {
    requests.push(String(input));
    assert.match(String(input), /^http:\/\/127\.0\.0\.1:18888\/search\?/);
    return Response.json({ results: [result] });
  });
  const registry = createDefaultRegistry({ workspace: root, writeRoot: root, search: { searxngUrl: "http://127.0.0.1:18888" } });
  const output = await registry.execute("get_place_visit_info", JSON.stringify(args));
  assert.match(output, /开放时段.*closes/); assert.match(output, /每周闭馆.*Monday/);
  assert.equal(requests.length, 1);
});

test("聚合结果先做地点匹配再选前五条，无关排名不能挤掉第六条有效来源", async () => {
  let requested = 0;
  const provider = { name: "fixture", async search(_query: string, options: { maxResults: number }) {
    requested = options.maxResults;
    return [...Array.from({ length: 5 }, (_, i) => ({ title: `无关词典${i}`, snippet: "没有地点内容", url: `https://irrelevant.example/${i}` })),
      { title: args.place, snippet: result.content, url: result.url }];
  } };
  const output = await createVisitInfoTool(async () => { throw new Error("不应读取补充来源"); }, provider).execute(args);
  assert.equal(requested, 20); assert.match(output, /hours: verified/); assert.match(output, /closure: verified/);
});

test("无新增相关结果的补充搜索不能重读旧候选，必须给下一引擎留预算", async () => {
  const requests: string[] = [];
  const provider = { name: "fixture", async search() { return [1, 2].map((n) => ({ title: `${args.place}参观指南${n}`, snippet: "资料详见正文", url: `https://venue.example/${n}` })); } };
  const tool = createVisitInfoTool(async (input) => {
    const url = String(input); requests.push(url);
    if (url.includes("venue.example")) return new Response(`<title>${args.place}</title><p>资料准备中</p>`);
    if (url.includes("bing.com")) return new Response("没有相关结果");
    assert.match(url, /baidu\.com/);
    return new Response(`<div class="result"><h3><a href="https://museum.example/visit">${args.place}</a></h3><div class="c-abstract">${result.content}</div></div>`);
  }, provider);
  const output = await tool.execute(args);
  assert.equal(requests.length, 3);
  assert.equal(requests.filter((url) => url.includes("venue.example")).length, 1);
  assert.match(output, /hours: verified/);
});

test("SearXNG故障后同轮使用旧搜索，冷却期下一调用不再浪费聚合请求", async () => {
  let aggregate = 0, legacy = 0;
  const provider = createSearxngProvider({ url: "http://127.0.0.1:18888", fetch: async () => { aggregate++; return new Response("down", { status: 503 }); } })!;
  const client = new PlaceSourceClient(async (input) => {
    legacy++; assert.match(String(input), /bing\.com/);
    return new Response(`<li class="b_algo"><h2><a href="${result.url}">${args.place}</a></h2><p>${result.content}</p></li>`);
  }, provider);
  const tool = createVisitInfoTool(undefined, undefined, client), diagnostics = new ToolDiagnostics();
  for (let i = 0; i < 2; i++) {
    const value = await diagnostics.run({ id: `fallback-${i}`, name: tool.name, arguments: "{}" }, 1,
      async () => ({ output: await tool.execute(args, { workspace: ".", queryAttempts: new Map() }) }));
    assert.match(value.output, /hours: verified/);
  }
  assert.equal(aggregate, 1); assert.equal(legacy, 2);
  assert.deepEqual(diagnostics.records.map((r) => r.place_lookup?.requests), [2, 1]);
  assert.ok(diagnostics.records[1]?.provider_errors.some((p) => p.provider === "searxng" && p.code === "CIRCUIT_OPEN"));
});

test("聚合响应schema错误、全上游故障不能冒充已查无结果", async () => {
  for (const payload of [{ answer: "generated text" }, { results: [], unresponsive_engines: [["yandex", "CAPTCHA"]] }]) {
    const provider = createSearxngProvider({ url: "http://127.0.0.1:18888", fetch: async () => Response.json(payload) })!;
    const output = await createVisitInfoTool(async () => new Response("无结果"), provider).execute(args);
    assert.match(output, /搜索失败/); assert.doesNotMatch(output, /hours: not_found/);
  }
});

test("单个上游受阻但还有有效结果时继续使用，并记录上游错误", async () => {
  const provider = createSearxngProvider({ url: "http://127.0.0.1:18888", fetch: async () => Response.json({ results: [result], unresponsive_engines: [["yandex", "CAPTCHA"]] }) })!;
  const diagnostics = new ToolDiagnostics(), tool = createVisitInfoTool(async () => { throw new Error("不应降级"); }, provider);
  const value = await diagnostics.run({ id: "partial-engine", name: tool.name, arguments: "{}" }, 1, async () => ({ output: await tool.execute(args) }));
  assert.match(value.output, /hours: verified/);
  assert.ok(diagnostics.records[0]?.provider_errors.some((p) => p.provider === "searxng-yandex" && p.code === "CAPTCHA"));
});

test("用户取消不会触发所有会话的SearXNG熔断", async () => {
  const provider = createSearxngProvider({ url: "http://127.0.0.1:18888", fetch: async () => { throw new Error("不应联网"); } })!;
  const controller = new AbortController(); controller.abort();
  await assert.rejects(() => provider.search("test", { maxResults: 5, signal: controller.signal }), { name: "AbortError" });
  assert.equal(provider.available?.(), true);
});

test("SearXNG端点未配置不启用；协议、凭据和参数不从模型或URL注入", () => {
  assert.equal(createSearxngProvider(), undefined);
  for (const url of ["file:///tmp/search", "http://user:password@example.com", "https://example.com/?q=x"]) assert.throws(() => createSearxngProvider({ url }));
});
