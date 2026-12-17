# 织旅 · ZhiTravel

[![CI](https://github.com/Void11-16/minicode/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Void11-16/minicode/actions/workflows/ci.yml)
[![MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/Node.js-22.18%2B-43853d)](https://nodejs.org/)

一个可以反复修改的旅行规划 Agent。输入出行日期、预算和必去景点，织旅会按天安排景点、住宿和交通。临时想把第二天的结束时间提前到 16:15，它会重排受影响的时段，检查路线和其他日期，列出仍需确认的事项。

**[打开交互演示](https://void11-16.github.io/minicode/)** · [查看对照实验](benchmarks/README.md) · [阅读故障复盘](docs/case-studies.md) · [使用手册](docs/guide.md) · [版本变化](CHANGELOG.md)

[![织旅执行回放，左侧是按天的行程版本，右侧显示每轮工具调用、耗时及验收结果](docs/assets/replay.png)](https://void11-16.github.io/minicode/)

在线演示使用 2026 年 11 月的脱敏评测记录，无需注册或密钥。建议先看**北京**，切换修改前后检查游览时长，再看**苏州**，观察为什么景点调序完成了仍未通过验收。

## 在本地运行

需要 Node.js 22.18 或更新版本，推荐 Node.js 24。仓库和包名保留 `minicode`。

```bash
git clone https://github.com/Void11-16/minicode.git
cd minicode
npm run demo       # http://127.0.0.1:4173/，静态回放，无需安装依赖
```

### 生成自己的行程

```bash
npm ci
npm run web        # http://localhost:3000
# 也可以用 npm run chat 启动 CLI
```

首次打开 Web 时注册本地账号，在模型设置中添加 DeepSeek 或 OpenAI 兼容模型。也可在启动前设置 `DEEPSEEK_API_KEY` 等环境变量。未配置模型时，Mock 只模拟流式回复。实际检索和路线可用性取决于地图、搜索等服务配置，调用外部接口可能收费。详见[模型与数据源配置](docs/guide.md)。

> 试试「杭州亲子两日游，两大一小，住同一家酒店，必去西湖，第二天下午返程」。保存后继续说「西湖想逛足三小时，只改第一天」。

<details>
<summary>查看 Web 首页、结构化输入和移动端</summary>

![织旅 Web 首页](docs/assets/neumorphism-desktop.png)
<img src="docs/assets/neumorphism-form.png" alt="行程需求表单" width="66%">
<img src="docs/assets/neumorphism-mobile.png" alt="移动端" width="28%">

</details>

## 从需求到可验证的行程

```mermaid
flowchart TD
  UI[Web / CLI] --> R[会话调度与执行预算]
  R --> T{旅行任务分流}
  T -->|新建或全局重排| P[规划 Agent]
  T -->|已有行程局部修改| M[修订 Agent]
  P -->|初稿| V[读取保存版本并核对有效需求]
  V -->|仍有缺口且允许修复| M
  M -->|受限写入| V
  V -->|通过或预算耗尽| O[行程 / 质量报告 / 待确认项]
  P & M --> L[模型调用与工具回填循环]
  L --> G[ToolRegistry · 参数校验与权限控制]
  G --> D[地点和路线证据 / 版本化行程]
  D --> V
  MCP[外部 MCP 客户端] -->|stdio| G
```

| 设计决策 | 处理的具体问题 | 代码入口 |
| --- | --- | --- |
| 规划、修订分别维护执行历史 | 修订只接收有效需求、已有行程和证据，避免从头重查。模型仍需为变更后的路线补证 | [任务分流](src/agent/travel-agent.ts) · [修订边界](docs/travel-revision-acceptance.md) |
| 工具按需激活，提交前核对参数与证据 | 区分参数可解析、证据适用和写入成功。25 个注册工具中含通用工作区工具，运行时另有 3 个目录操作 | [工具契约](src/tools/tool-contract.ts) · [动态加载](docs/context-and-tools.md) |
| 按日期维护任务状态与上下文 | 历史归档、摘要和长工具结果外置后，仍保留当前日期的需求与相邻日边界 | [任务状态](src/core/day-tasks.ts) · [上下文](src/core/travel-context.ts) |
| 从落盘版本判定完成 | 区分调用失败、提交失败、质量不达标，保留待确认信息 | [收尾](src/agent/travel-finalization.ts) · [提交恢复](docs/tool-execution-recovery.md) |

技术栈包括 TypeScript、Node.js、LLM Function Calling、JSON Schema / Ajv、stdio MCP 和本地 Trace。LangSmith 可选。MCP 将工具暴露给外部客户端，客户端自行负责模型与上下文调度。[双 Agent 设计](docs/dual-travel-agent.md) · [模块详解](docs/core-architecture.md)

## 独立修订 Agent 值得吗？

历史实验中，两组使用相同的 12 份初稿，其中 8 份直接通过，另外 4 份进入修复。两组都隔离旧历史，对照的是通用上下文与专门修订策略。

| 方案 | 最终严格通过 | 修复阶段总 Token | 实际修复平均耗时 | 工具请求 |
| --- | ---: | ---: | ---: | ---: |
| 通用 Agent 重开上下文 | 9/12 | 1,267,592 | 42.33 s | 120 |
| 独立修订 Agent | 10/12 | 788,228 | 36.55 s | 146 |

专门修订在这批任务中多修好 1 例，修复阶段总 Token 下降 37.8%，工具请求增加 26 次。另一次对 8 份已通过行程追加修改，两组均通过 6 例，专门修订反而更慢。样本小且外部搜索结果会变动，不能据此推断线上成功率。

```bash
npm run benchmark              # 从公开样本重算两组历史结果
npm run eval:world -- --inspect # 检查固定西安场景
npm run typecheck
npm run lint
npm test
```

[逐例数据与实验边界](benchmarks/README.md) · [固定世界评测](docs/frozen-world-eval.md) · [版本看板](docs/evaluation-dashboard.md)

## 使用边界

- 严格通过代表已满足适用的程序检查。预约、临时闭馆、实时票价与车次仍需出行前确认。
- Web 适用于本机运行。行程和会话主要采用本地文件，尚未验证多实例并发。文件与命令工具只应在可信工作区使用。
- 密钥、真实行程、会话、原始 Trace 与评测输出留在本地。请勿把 `.minicode/`、`plans/`、`eval/runs/` 或终端日志上传至公开仓库。

[贡献指南](CONTRIBUTING.md) · [MIT 许可](LICENSE)
