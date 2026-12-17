import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractOpeningFacts, openingHoursFor, type OpeningSource } from "../src/tools/opening-facts.ts";
import { filterPlaceSources } from "../src/tools/place-search.ts";
import { openingArticle, openingPageSnippet } from "../src/tools/opening-page.ts";
import { TravelEvidenceStore } from "../src/tools/travel-evidence.ts";
import { createVisitInfoTool } from "../src/tools/place-visit-info.ts";
import { ToolRegistry } from "../src/tools/tool.ts";
import { createSaveItineraryTool, createLoadItineraryTool } from "../src/tools/itinerary.ts";

const url = "http://xmmuseum.com/zx/kfsj/";
const fixture = async () => readFile(new URL("fixtures/xiamen-opening-20261120.html", import.meta.url), "utf8");

test("真实厦门官网：未指定馆区的主馆仍隔离分馆，保留周末与最后入馆", async () => {
  const place = "厦门市博物馆", city = "厦门";
  const excerpt = openingPageSnippet(openingArticle(await fixture()), 4000, { name: place, city })!;
  assert.match(excerpt, /厦门市博物馆[（(]主馆[）)]/);
  assert.match(excerpt, /厦门郑成功纪念馆/);
  const facts = extractOpeningFacts(city, place, [{ title: place, snippet: excerpt, url, content_kind: "page" }], ["hours", "closure", "last_admission"]);
  const hours = facts.find((f) => f.field === "hours"), admission = facts.find((f) => f.field === "last_admission");
  assert.equal(openingHoursFor(hours, "2026-11-21", admission)?.closes, "20:00");
  assert.equal(openingHoursFor(hours, "2026-11-21", admission)?.last_admission, "19:30");
  assert.equal(openingHoursFor(hours, "2026-11-20", admission)?.closes, "17:30");
  assert.doesNotMatch(hours?.sources[0]?.quote ?? "", /郑成功|18:00|17:00.*周二至周日/);
});

test("显式异地地址不能被同名场馆或城市关键词带入证据", async () => {
  const data = JSON.parse(await readFile(new URL("fixtures/search-confusion-20261120.json", import.meta.url), "utf8"));
  const source = data.wrong_city as OpeningSource;
  assert.equal(filterPlaceSources([source], "杨虎城将军纪念馆", "西安", true, true).length, 0);
  const facts = extractOpeningFacts("西安", "杨虎城将军纪念馆", [{ ...source, snippet: source.snippet + "\n开放时间：周一至周日08:00-17:00", content_kind: "page" }], ["hours"]);
  assert.notEqual(facts[0]?.status, "verified");
  const local = { title: "杨虎城将军纪念馆", url: "https://venue.example/visit", snippet: "地址：陕西省西安市青年路117号。开放时间09:00-17:00" };
  assert.equal(extractOpeningFacts("西安", local.title, [local], ["hours"])[0]?.status, "verified");
});

test("真实南京旧公告：跨句日期范围不丢失，2024规则不能用于2026", async () => {
  const data = JSON.parse(await readFile(new URL("fixtures/search-confusion-20261120.json", import.meta.url), "utf8"));
  const sample = data.nanjing_old_notice;
  const facts = extractOpeningFacts(sample.city, sample.name, sample.sources, ["hours", "closure"], undefined, Date.parse("2026-11-20T12:00:00+08:00"));
  const hours = facts.find((f) => f.field === "hours");
  assert.equal(openingHoursFor(hours, "2026-11-20"), undefined);
  assert.equal(openingHoursFor(hours, "2024-07-10")?.closes, "18:00");
  assert.ok(hours?.field === "hours" && hours.value?.every((r) => r.end_date === "2024-08-31"));
  const closure = facts.find((f) => f.field === "closure");
  assert.ok(closure?.field !== "closure" || closure.status !== "verified" || closure.value?.end_date === "2024-08-31");
});

test("文库标题隐藏平台名或自称官网，也不能仅凭摘要核实字段", () => {
  for (const title of ["某市博物馆2026最新参观指南", "某市博物馆官方网站"]) {
    const facts = extractOpeningFacts("某市", "某市博物馆", [{ title, url: "https://wenku.baidu.com/view/document.html", snippet: "开放时间09:00-18:00；周一闭馆；17:30停止入馆" }], ["hours", "closure", "last_admission"]);
    assert.ok(facts.every((f) => f.status !== "verified"), title);
  }
});

test("同一来源的星期范围重叠但时段不同，不按更早闭园静默选取", () => {
  const facts = extractOpeningFacts("某市", "某市博物馆", [{ title: "某市博物馆", url: "https://museum.example/visit", snippet: "开放时间\n周二至周五09:00-17:30\n周二至周日09:00-17:00", content_kind: "page" }], ["hours"]);
  assert.notEqual(facts[0]?.status, "verified");
});

test("地标写在酒店或餐厅店名里，商户营业时段不能成为地标开放时间", () => {
  const candidate = { title: "维也纳酒店（大雁塔店）", snippet: "大雁塔附近酒店，营业时间00:00-24:00", url: "https://hotel.example/visit" };
  assert.equal(filterPlaceSources([candidate], "大雁塔", "西安", true, true).length, 0);
  assert.notEqual(extractOpeningFacts("西安", "大雁塔", [candidate], ["hours"])[0]?.status, "verified");
});

test("搜索卡片匹配不能替代落地页身份，不用查询名给无关正文重新命名", async () => {
  const tool = createVisitInfoTool(async (input) => String(input) === "https://venue.example/visit"
    ? new Response("<title>其他服务</title><article><p>开放时间08:00-22:00</p></article>") : new Response("没有相关结果"),
  { name: "fixture", async search() { return [{ title: "目标博物馆", snippet: "参观详情见正文", url: "https://venue.example/visit" }]; } });
  const evidence = new TravelEvidenceStore();
  await tool.execute({ place: "目标博物馆", city: "某市", fields: ["hours"] }, { workspace: ".", evidence });
  assert.notEqual(evidence.openingFactsFor("某市", "目标博物馆").hours?.status, "verified");
});

test("正文额度不足时场馆标题与时段整体取舍，不输出脱离主语的时刻", () => {
  const html = Array.from({ length: 30 }, (_, i) => `<h2>第${i}博物馆</h2><h3>开放时间</h3><p>09:00-${i === 0 ? "17:00" : "23:00"}</p>`).join("");
  for (const limit of [50, 100, 200]) {
    const text = openingPageSnippet(html, limit, { name: "第0博物馆", city: "某市" })!;
    let venue = "";
    for (const line of text.split("\n")) {
      if (/博物馆/.test(line)) venue = line;
      if (/09:00-/.test(line)) assert.ok(venue, text);
    }
    const [hours] = extractOpeningFacts("某市", "第0博物馆", [{ title: "第0博物馆", url: "https://venue.example", snippet: text, content_kind: "page" }], ["hours"]);
    assert.equal(openingHoursFor(hours)?.closes, "17:00");
  }
});

test("真实官网经过工具、证据持久化、行程保存及重新加载仍保留主馆时段", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "opening-identity-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const html = await fixture();
  const provider = { name: "fixture", async search() { return [{ title: "厦门市博物馆", snippet: "场馆开放安排详见正文", url }]; } };
  const registry = new ToolRegistry(root).register(createVisitInfoTool(async (input) => {
    assert.equal(String(input), url); return new Response(html);
  }, provider)).register(createSaveItineraryTool(root)).register(createLoadItineraryTool(root));
  const args = { city: "厦门", place: "厦门市博物馆", fields: ["hours", "closure", "last_admission"], visit_date: "2026-11-21" };
  await registry.execute("get_place_visit_info", JSON.stringify(args));
  await registry.execute("save_itinerary", JSON.stringify({ title: "主馆身份回归", constraints: { destination: "厦门" }, days: [{ date: "2026-11-21", items: [{ id: "museum", type: "visit", name: args.place, time: "18:00", end_time: "19:00" }] }] }));
  const saved = JSON.parse(await readFile(join(root, "plans/主馆身份回归.json"), "utf8"));
  assert.equal(saved.days[0].items[0].opening_hours.closes, "20:00");
  assert.equal(saved.days[0].items[0].opening_hours.last_admission, "19:30");
  const fresh = new TravelEvidenceStore(root); await fresh.load();
  const item = fresh.bind(saved.days[0].items[0], "厦门", "2026-11-21");
  assert.equal(item.opening_hours?.closes, "20:00");
  assert.equal(item.opening_hours?.last_admission, "19:30");
});
