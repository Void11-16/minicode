# 四个影响行程交付的故障

[回到首页](../README.md) · [交互回放](https://void11-16.github.io/minicode/) · [实验口径](../benchmarks/README.md)

## 福州 · 参数看起来像数组，实际是字符串

四日游要求避开鼓山。模型把 `avoid` 传成字符串 `'["鼓山"]'`，保存需求单失败。后续步骤缺少可靠的结构化排除条件。

[工具契约](../src/tools/tool-contract.ts)先对明确允许的字段做有限转换，再交给 Ajv 校验。校验失败时反馈字段路径、是否已提交和纠正方向，避免下游假定保存成功。[回归测试](../test/tool-contract.test.ts)同时读取会话和磁盘需求单，核对两处都得到数组。这项验证只覆盖参数和持久化。

## 北京 · 起点相同，终点不同

五日行程中，酒店至天安门的证据无法支持酒店至国家博物馆的路段。即使两个终点相近，耗时也可能受入口和交通方式影响。

[路线修复](../src/tools/itinerary-route-repair.ts)核对端点、坐标和出行方式，只在证据适用时局部重排。2026-11-03 用原始证据离线回放，路线问题由 9 项降至 2 项，P1 由 10 项降至 3 项，评分从 89 升至 95。最后一天的晚餐与 18:30 硬截止冲突，候选被拒绝，严格验收仍未通过。[路线测试](../test/route-repair.test.ts)

## 故宫 · 同一网页包含多个开放范围

故宫官网中的季节性开放时间没有提取成功，武英殿的局部公告却被用于全院。仅提高搜索次数会反复拿到同一份内容。

[网页处理](../src/tools/opening-page.ts)和[规则提取](../src/tools/opening-facts.ts)保留表格上下文，区分季节和适用场馆。2026-11-03 对同一查询前后各调用一次工具，官网响应哈希相同，来源 HTTP 请求从 4 次降为 1 次。这个数字仅代表当次查询。[多场馆回归](../test/opening-identity-regression.test.ts)

## 衢州 · 第一天下午到达，第二天却被判改动

用户只调整第一天的抵达窗口。保存流程重新绑定全程证据，刷新了第二天的核验时间戳，范围检查把内部刷新判为越权编辑。

[修订验收](travel-revision-acceptance.md)在绑定证据前检查原始修改范围，再复用锁定日期的已有条目。回归同时覆盖合法局部修改和真实越权参数。后者仍须拒绝。[范围保护测试](../test/travel-revision.test.ts)

## 本地复核

```bash
npm ci
node --test test/tool-contract.test.ts test/route-repair.test.ts test/opening-identity-regression.test.ts test/travel-revision.test.ts
```

这些测试验证对应规则。历史数字来自当时的单次回放，原始日志和私有目录未随仓库分发。
