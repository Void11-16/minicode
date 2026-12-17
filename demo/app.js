const el = id => document.getElementById(id);
function add(parent, tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  parent.append(node);
  return node;
}
const labels = {
  save_travel_brief: "更新需求单", activate_tools: "激活工具", search_attractions: "搜索景点",
  search_stays: "查询住宿", search_restaurants: "查询餐厅", save_itinerary: "提交行程",
  get_place_visit_info: "核对参观信息", load_itinerary: "读取行程", plan_day_routes: "计算分段路线",
  read_file: "读取文件", validate_itinerary: "检查行程",
};
let current, index, timer;
function itinerary(key) {
  const {items, version} = current[key];
  for (const id of ["before", "final"]) el(id).setAttribute("aria-pressed", id === key);
  el("day").textContent = "第 " + current.day + " 天 · v" + version;
  el("route").textContent = items.filter(i => i.kind === "visit").map(i => i.name).join(" → ");
  el("items").replaceChildren();
  for (const i of items) {
    const row = add(el("items"), "li", "");
    row.className = i.kind;
    add(row, "time", i.start + (i.end ? "–" + i.end : ""));
    add(row, "span", i.name);
  }
}
function stop() {
  clearInterval(timer);
  timer = null;
  el("play").textContent = "自动回放";
}
function move(n) {
  index = n;
  const count = current.tools.length;
  const t = current.tools[n];
  el("step").textContent = "工具调用 " + (n + 1) + " / " + count;
  Array.from(el("steps").children).forEach((b, i) => b.setAttribute("aria-pressed", n === i));
  const detail = el("detail");
  detail.replaceChildren();
  add(detail, "b", labels[t.tool] ?? t.tool);
  add(detail, "code", t.tool);
  const state = t.execution === "blocked" ? "拦截" : t.execution === "cache_hit" ? "缓存命中" : t.outcome === "ok" ? "成功" : "出错";
  add(detail, "small", "第 " + t.round + " 轮 · " + state + " · " + t.ms + " ms");
  el("next").disabled = n === count - 1;
  el("prev").disabled = n === 0;
  if (n === count - 1) stop();
}
function select(c, i) {
  stop();
  current = c;
  Array.from(el("cities").children).forEach((b, j) => b.setAttribute("aria-pressed", j === i));
  el("status").classList.toggle("fail", !c.passed);
  el("status").textContent = c.passed ? "验收通过" : "未通过";
  for (const id of ["request", "comment"]) el(id).textContent = c[id];
  el("heading").textContent = i === 0 ? "初次规划记录" : "修订记录";
  el("quality").textContent = Object.entries(c.issues).map(([k,v]) => k + " × " + v).join("　");
  el("stats").replaceChildren();
  for (const [name, value] of [["模型请求", c.requests], ["Token", c.tokens.toLocaleString("en-US")], ["耗时", c.seconds + " s"]]) {
    const box = add(el("stats"), "div", "");
    add(box, "b", value);
    add(box, "small", name);
  }
  el("steps").replaceChildren();
  c.tools.forEach((t, n) => {
    const b = add(el("steps"), "button", "");
    b.title = (n + 1) + " · " + t.tool + " · " + t.outcome;
    b.setAttribute("aria-label", b.title);
    b.classList.toggle("error", t.outcome !== "ok");
    b.onclick = () => { stop(); move(n); };
  });
  itinerary("final");
  move(0);
}
el("before").onclick = () => itinerary("before");
el("final").onclick = () => itinerary("final");
el("next").onclick = () => { stop(); move(index + 1); };
el("prev").onclick = () => { stop(); move(index - 1); };
el("play").onclick = () => {
  if (timer) return stop();
  if (index === current.tools.length - 1) move(0);
  el("play").textContent = "暂停回放";
  timer = setInterval(() => move(index + 1), 1150);
};
fetch("cases.json").then(r => r.json()).then(cases => {
  cases.forEach((c,i) => {
    add(el("cities"), "button", c.city + " · " + c.title).onclick = () => select(c,i);
  });
  select(cases[0], 0);
}).catch(() => { el("request").textContent = "无法读取快照。请运行 npm run demo 并从本地服务打开。"; });
