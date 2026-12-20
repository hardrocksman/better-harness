# Context Bill 进入公开报告

## Traceability

- Spec ID: context-bill-public-report
- Status: Spec Preparation（待评审后实现）
- Umbrella: [Open Source Skill/Harness 实践吸收方案](2026-12-20-open-source-skill-harness-practice-adoption.md)（切片 ③ Context Bill 的后续）
- 决策：2026-12-20 用户决定把 context-bill 纳入公开报告。此前助手建议“暂不进报告、先 CLI 使用一段时间”，用户选择了相反方向；本 spec 按用户的决定准备。

## Intent

`coding-agent-practices context-bill` 目前只能命令行查看。公开报告（AI 产出的
`findings.json` 经 `harness render` 渲染为 HTML、Markdown、Qoder/Cursor Canvas）是
Agent Work Loop 的对外界面，读者在那里看不到“配置资产每会话被动载入多少上下文、哪几项
最值得先削减”这类跨资产合计。

本变更把账单作为**机器事实**（machine summary fact）进入报告：由脚本在证据采集时算出，
AI 只引用不编造。它和已有的 `summaryFacts.contextUsage` 并存但严格分开——后者是 Cursor
原生画布的**观测值**，前者是配置文件的**静态估算**，证据等级不同，永不合并。

报告契约版本保持 26：新增的是可选加性字段，缺省时报告完全合法，旧报告继续可读。

## Acceptance Scenarios

- AC-1: 证据采集对本次运行的 provider 调用 `buildContextBill`，把有界子集写入
  `summaryFacts.contextBill`：`kind: "context-bill"`、`schemaVersion: 1`、`provider`、
  `evidence: "static-estimate"`、`turns`、六个 totals（`alwaysLoaded`、`listing`、
  `passive`、`conditional`、`delegation`、`repeatedPassive`）、`unmeasured`（hooks 与
  mcp 计数）、`assumptions`（原样嵌入，均为短句）、`cutList`（最多 10 项：`section`、
  `name`、可选 `path`（根相对）、`tokens`、`share`）。
- AC-2: `summaryFacts.contextBill` 是可选字段。工作区没有可计资产、provider 不在
  ASSET_PRACTICES 支持集内、或构建失败时，字段缺席，采集与渲染均不报错。
- AC-3: 校验器拒绝畸形事实：未知字段、schemaVersion 非正整数、provider 非字符串、totals
  或 turns 非负整数、`share` 不在 0 到 1、`cutList` 超过 10 项、`passive` 不等于
  `alwaysLoaded + listing`、`cutList` 各项 `tokens` 超过 `passive`、字段值包含绝对路径或
  `../` 前缀的路径。校验错误进入报告校验输出，不抛出未处理异常。
- AC-4: `contextBill` 与 `contextUsage` 互不影响：前者缺席不影响后者的既有校验；后者的
  `evidence` 枚举保持 Cursor 原生来源，不新增估算值。
- AC-5: HTML 报告在上下文用量区旁渲染 Context Bill 块：totals、削减清单前几项（含
  share 百分比）、“静态估算、非观测值”的显式标注、未测量项计数。字段缺席时不渲染该块，
  不留空壳。
- AC-6: Markdown 报告渲染同等内容；Canvas（Qoder 与 Cursor）把 `contextBill` 随既有机器
  事实一起透传，画布校验接受该字段并拒绝畸形值。
- AC-7: 报告契约版本保持 26：`reportContractVersion` 不变；无该字段的 v26 报告校验与
  渲染结果与变更前一致（回归保证）。
- AC-8: 事实里不出现文件正文、绝对路径与 `../` 路径（沿 CLI 的既有隐私边界）。

## Non-goals

- 不让账单影响评分、维度、finding 或建议的生成。它是信息性事实；是否按阈值产出 finding
  属于后续决策，届时另立 spec。
- 不改动 `contextUsage` 的语义、校验与渲染。
- 不改动 context-bill CLI 的输出 schema（`CONTEXT_BILL_SCHEMA_VERSION` 仍为 1）。
- 不新增导出格式，不把账单写入 CHANGELOG、roadmap 或版本文件。
- 不建模技能列表预算与子代理重载规则文件——这两个未建模项继续只体现在 `assumptions`
  里（与 CLI 一致）。

## Plan and Tasks

1. `scripts/harness-analysis/report-run.mjs`：`analyze` 的 JSON 路径在投影前构建账单事实
   （text 模式不构建，不多付一次盘点成本）。fact 构建器 `contextBillReportFact` 与
   `contextBillReportFactForWorkspace` 落在 `scripts/coding-agent-practices/context-bill.mjs`，
   两条 source 来源（会话采集与测试注入）在此收敛，故不落 `task-loop-source.mjs`。
2. `scripts/harness-analysis/task-loop-report.mjs`：`TASK_LOOP_MACHINE_SUMMARY_FACT_FIELDS`
   与 `TASK_LOOP_CANVAS_SUMMARY_FIELDS` 加入 `contextBill`；`projectTaskLoopReportFacts`
   投影；新增 `contextBillErrors` 校验，接入 `taskLoopSummaryFactsErrors` 与
   `validateCompactTaskLoopFindings` 两个入口。
3. `scripts/harness-analysis/renderers/html.mjs` 与 `renderers/markdown.mjs`：渲染
   Context Bill 块。Canvas 的透传由既有投影与校验覆盖：`taskLoopCanvasFromSummaryFacts`
   原样携带 summaryFacts，`mergeTaskLoopCanvasData` 按 machine 字段清单合并并校验，
   Canvas 模板不感知新字段，无需改动。
4. [Glossary](../glossary.md)：新增 Context bill 词条（静态估算、与观测值
   `contextUsage` 的边界）。`skills/better-harness/SKILL.md` 的报告契约段原有
   “analyzer `summaryFacts` verbatim” 引用规则已覆盖机器事实的引用纪律，且该文件贴着
   12,000 字节提示预算，故不新增文字。
5. 测试：
   - `test/reporting/context-bill-report.test.mjs`（新增）：fact 构建与空工作区缺席、
     analyze 集成、投影与 canvas 往返、畸形校验逐项、findings.json 字段准入、
     HTML/Markdown 渲染与缺席。
   - 回归：全量 `npx vitest run`、`test/skills-docs/doc-link-graph.test.mjs`；冻结 CLI
     契约不受影响（无新命令）。

## Design Notes

- **机器事实，不是 AI 产出。** `findings.json` 的 summary 事实里已有“机器生成”一类
  （`usageActivity`、`usageEfficiency`、`contextUsage`）。账单属于同类：脚本算、校验器
  守、渲染器读，AI 不参与数值。这避免了“AI 编造 token 数”的证据等级问题。
- **为什么不并入 `contextUsage`。** `contextUsage.evidence` 被校验器限定为 Cursor 原生
  上下文画布，`status` 只有 `observed`/`unobserved` 两个值——它从结构上就是观测通道。
  账单是估算，硬塞进去要么破坏枚举要么造出第三种身份不明的状态。并列两个字段、各自带
  `evidence` 标注，读者一眼能分。
- **为什么不升契约版本。** 版本 26 的门槛检查是 `reportContractVersion >= 26`，加性可选
  字段不影响它；仓库先例是字段以 legacy 清单渐进演进，只有结构性破坏（如 v26 的 durable
  finding target）才升版。备选方案是升 27 并保留 26 可读，代价是所有渲染与校验路径要加
  版本分支；在没有结构变化的加性字段上，这笔成本没有对应收益。
- **嵌入子集而不是整个 CLI 输出。** findings.json 是有界工件，CLI 输出的 `sections`
  全量条目（最多 200 项每栏）不适合整体嵌入。totals、cutList 前 10 项、unmeasured 计数
  与 assumptions 已够读者做削减决策；要看全量仍可跑 CLI。
- **turns 固定默认值。** 报告不是预算检查场景，`--turns` 的自定义没有消费方；固定 10 并
  在事实里写明，数字可复现。

## Test and Review Evidence

环境：macOS（darwin 25.6.0 arm64），Node v22.23.1，根目录依赖已安装。

| AC | 测试 | 结果 |
|---|---|---|
| AC-1、AC-2、AC-8 | `test/reporting/context-bill-report.test.mjs` “the report fact embeds a bounded subset and disappears on an empty workspace”：形状、totals 一致性、委托与调用才载分离、隐私（无绝对路径、无正文）、空工作区返回无 | 通过 |
| AC-1 | 同文件 “the direct fact projection drops a zero bill but keeps a populated one” | 通过 |
| AC-2 | 同文件 “analyze embeds the bill as a summary fact only when assets are countable”，经 `analyzeHarnessEvidence`（含 `sourceInput` 注入路径） | 通过 |
| AC-4、AC-7 | 同文件 “projected facts carry the bill into canvas and keep it absent without one”：投影、canvas 原样携带、缺席时整字段缺席 | 通过 |
| AC-3 | 同文件 “malformed context bills are rejected with named reasons”：未知字段、kind、schemaVersion、evidence、turns、totals 一致性、unmeasured、assumptions、cutList 条数/tokens/share/path 共 13 种畸形各得其名 | 通过 |
| AC-3（findings.json 准入） | 同文件 “the findings summary allows the context bill field and rejects unknown ones” | 通过 |
| AC-5、AC-6、AC-8 | 同文件 “markdown and html render the bill beside usage evidence only when supplied”：HTML `data-context-bill` 块、Markdown 节、削减清单与未测量行、缺席不渲染、无绝对路径 | 通过 |
| 既有报告契约回归 | `test/reporting/task-loop-report.test.mjs`、`harness-report-run`、`harness-report-render-cli`、`harness-canvas-validation`、`cursor-canvas-report`（173 项）与全量 `npx vitest run`（2026-12-20：126 个测试文件，1887 项通过，7 项跳过） | 通过 |
| AC-7 | 无 `contextBill` 的既有报告在全量回归中原样通过；`reportContractVersion` 未改，仍为 26 | 通过 |

- 实跑（2026-12-20）：临时工作区（AGENTS.md + 带 `when_to_use` 的技能 + `skills:` 预载
  技能的子代理）经根 CLI 门面 `harness analyze --platform claude --format json` 输出：
  `contextBill.totals` 为 always 13 / listing 23 / passive 36 / conditional 12 /
  delegation 15 / repeated 360，cutList 前三项为技能列表、规则、子代理 prompt，与
  context-bill CLI 的建模一致；空工作区字段缺席。
- 本机未安装 Playwright，HTML 块的浏览器截图与控制台检查未取得。块复用既有
  `.long-session-review`、`.stacked-metrics`、`.usage-list` 等已验证样式组件；视觉复核
  待 PR/CI 或下一次人工打开报告时补。
- 未取得 Windows 与 Linux 的 CI 回执。
- 冻结 CLI 契约未动（无新命令）；`test/governance/scripts-refactor-contract.test.mjs`
  在全量回归中原样通过。
- 评审：待 Review Readiness Check。
