# Context Bill：被动上下文估算与削减清单

## Traceability

- Spec ID: context-bill
- Status: Implemented; local validation
- Umbrella: [Open Source Skill/Harness 实践吸收方案](2026-12-20-open-source-skill-harness-practice-adoption.md)（切片 ③）

## Intent

Harness 里有一部分内容每个会话、每一轮都会进入上下文：规则文件、技能与子代理的
description 列表。作者通常看不到它们的合计，也看不出哪几项最值得先削减。现有的
`asset-eval` 只给出逐技能预算，每个面的指标又限定最多三行，放不下跨资产的合计。

本变更新增 `coding-agent-practices context-bill` 子命令，只读配置资产，按加载方式分栏估算
token，给出被动合计、N 轮累计经过量与按占比排序的削减清单。全部数字标注为静态估算：
不读取会话，不代表观测到的上下文用量。

## Acceptance Scenarios

- AC-1: 工作区含规则、技能、子代理、命令时，账单按八个栏输出条目与 token；被动合计等于
  必载与列表两栏之和，条件合计等于四个“调用才载”栏之和，委托合计等于委托栏；
  `repeatedPassive` 等于被动合计乘以轮数。
- AC-2: 输出标注 `evidence: "static-estimate"` 并带上估算器参数；不读取会话，不输出任何
  文件正文。
- AC-3: 输出不包含绝对路径，也不包含工作区之外的家目录路径。
- AC-4: 中日韩字符按每字 1 token 估算，其余字符按每 4 字符 1 token；`asset-eval` 的技能与
  子代理预算使用同一个估算器：同一技能的延迟引用 token 在两处相等，中文正文在两处都不再
  按字符数的四分之一计。
- AC-5: 削减清单只取必载与列表两栏，按 token 降序，`share` 为该项占被动合计的比例。
- AC-11: `--provider claude` 时，frontmatter 声明 `disable-model-invocation: true` 的技能
  不计入列表栏，也不能被预载，其全文计入条件栏；其他 provider 不应用这条规则。
- AC-12: `--provider claude` 时，技能列表项的文本是 `description` 与 `when_to_use` 合并后在
  1,536 字符处截断；没有 `description` 的技能按正文首个非空行计入列表。其他 provider 仍只按
  `description` 计入且不截断。
- AC-13: `--provider claude` 时，子代理 frontmatter `skills:` 列表（块式或 flow 式）中前 32 个
  不同名称对应的技能，正文计入 `preloaded-skills` 栏（加载方式 `delegation`），条目的
  `agents` 列出预载它的子代理；这些正文不再计入“调用才载”。列表之外的写法（如单个字符串）
  不视为列表。其他 provider 不应用这条规则。
- AC-14: 每份配置文本只计一次：各栏 token 之和等于被动合计、条件合计与委托合计之和。
- AC-15: `--provider claude` 时，`assumptions` 写明两处已核实但未建模的宿主行为：技能列表的
  预算与溢出丢弃、子代理重载规则文件；其他 provider 不带这些条目。
- AC-6: 会向上下文注入内容的 Hook 事件与 MCP 只报告数量并归入 `unmeasured`，不估算 token。
- AC-7: `--check` 搭配 `--passive-budget <tokens>` 时，超出则 `budget.status` 为
  `over-budget` 且退出码为 1，未超出则退出 0；不带 `--check` 时不检查。`--check` 未给预算
  时报错退出。
- AC-8: `--help` 不读取任何宿主清单，退出码为 0。
- AC-9: `--format markdown` 输出与 JSON 相同的合计数字。
- AC-10: 没有可计资产的工作区输出全零账单且不报错。

## Non-goals

- 不读取会话、遥测或宿主日志；不声称任何数字是观测值。
- 不估算 Hook 注入内容或 MCP 工具定义的 token。静态配置里没有它们的大小。
- 不改变公开报告的 schema，不改变 `asset-eval` 的阈值或指标数量。
- 不提供自动裁剪或改写。
- 不估算技能列表超出预算后的实际大小。预算取决于模型的上下文窗口，丢弃顺序取决于调用
  频次，静态配置里都没有。
- 不计算每次委托重载的规则文件，也不建模 `context: fork`、`skillOverrides`、`omitClaudeMd`
  等 Claude Code 的其他字段。
- 不为 Claude 之外的宿主声称 `when_to_use` 或技能预载行为。
- 中日韩以外的非拉丁文字（西里尔、阿拉伯、泰文等）仍按每 4 字符 1 token，属于低估。

## Plan and Tasks

1. `scripts/coding-agent-practices/asset-eval/tokens.mjs`（新增）：`estimateTokens` 与
   `markdownTokens`，带导出的校准常量。
2. `scripts/coding-agent-practices/asset-eval/index.mjs`：技能与子代理预算改用共享估算器。
3. `scripts/coding-agent-practices/context-bill.mjs`（新增）：`buildContextBill`、
   `formatContextBillMarkdown` 与 CLI 入口；在根 CLI 注册表登记为
   `coding-agent-practices context-bill`。`--provider claude` 时按 Claude Code 的列表规则与
   子代理预载规则归类技能。
4. `references/agent-customize/routing.md`：在证据规则处说明何时使用账单及其边界。
5. `test/agents/coding-agent-context-bill.test.mjs`（新增）与
   `test/agents/coding-agent-asset-eval.test.mjs`（补 CJK 用例）。

## Design Notes

- **为什么校准到中日韩。** 原估算器是字符数除以 4。OpenAI 帮助文档给出英文约 4 字符 1
  token，并注明其他语言的关系不同。Tokened 对中文散文的实测约为：100k 词表 1.10 token
  每字，200k 词表 0.64，中文优化词表 0.6。沿用除以 4 会把中文低估 2.4 到 4.4 倍。本变更
  取保守端，每字 1 token；200k 与中文优化词表下实际约为其六成。该系数是估算，集中为一个
  导出常量，便于日后重新校准。
- **四档加载方式。** `always`：规则文件，每个会话必载。`listing`：技能与子代理的
  description，宿主在列表里每会话展示，正文在调用时才载入。`conditional`：技能正文、
  子代理 prompt、命令全文、技能的延迟引用。`delegation`：被 Claude Code 子代理 `skills:`
  列表点名的技能全文，子代理每次启动时注入。
- **分类依据。** Claude Code 官方文档（2026-12-20 复核）写明：常规会话里技能
  description 载入上下文、完整内容只在调用时载入，技能列表每一轮都计入上下文；子代理的
  description 占用上下文、system prompt 只在调用时载入；`disable-model-invocation: true`
  的技能 description 不进上下文。Agent Skills 规范同样写明所有技能的 `name` 与
  `description` 在启动时载入。命令的 description 是否被预载没有找到可核实的来源，所以命令
  全文计入条件栏，并在输出里说明这一点。`disable-model-invocation` 是 Claude Code 的字段，
  只在 `--provider claude` 时生效。
- **列表文本按 Claude Code 的规则拼。** Claude Code 官方文档的 frontmatter 参考写明：
  `when_to_use` 在技能列表里追加到 `description` 后面，合并文本在 1,536 字符处截断（可用
  `skillListingMaxDescChars` 调整）；`description` 缺省时取正文首个非空行（2026-12-20 复核）。
  只按 `description` 计会漏掉 `when_to_use`，超长描述又会高估。合并文本先规范化空白再截断，
  与宿主实现可能相差个别字符。
- **预载是委托成本。** 同一文档的子代理页写明：子代理 `skills` 字段里的技能在启动时注入
  全文，最多取列表前 32 个不同名称，`disable-model-invocation: true` 的技能不能预载。把这样
  的技能留在“调用才载”会低估它的载入频率：子代理每跑一次就载一次。所以单列 `delegation`
  一栏，并从“调用才载”里移走。
- **移走而不是重复计。** 预载的技能在主会话里仍然可以被调用，两条路径都成立。但账单回答的
  是“配置了多少文本”，同一份正文计两次会让合计虚高；触发条件写在加载方式和条目的
  `agents` 字段里，读者能看到它随哪个子代理载入。
- **没建模的行为写进假设。** 同两页文档写明：技能列表的预算是模型上下文窗口的 1%，溢出时
  从最少调用的技能开始丢弃 description；子代理启动时会重载主会话载入的 `CLAUDE.md`，除非
  设置 `omitClaudeMd`。前者需要模型窗口与调用频次，后者需要委托次数，静态配置里都没有。
  账单不猜这两个数，而是在 `assumptions` 里说明它们没有被计入。
- **N 轮累计经过量。** `passive × turns` 表示被动内容被重新经过的总量，不是计费 token：
  提示缓存会降低实际费用。
- **预算是用户声明的。** 子命令没有默认预算。超出只在 `--check` 且用户给出
  `--passive-budget` 时影响退出码，不产生 finding。
- **延迟引用改为按字符估算。** 原实现按 UTF-8 字节除以 4，与其他两项按字符除以 4 不一致；
  ASCII 内容下数值不变。
- **正文与调用成本是两个量。** 账单的“技能正文”只计 frontmatter 之后的正文，因为规范写明
  技能激活时载入的是 body，description 已经计入列表栏。`asset-eval` 的 invoke 成本按整个
  `SKILL.md` 文件计，比正文多出 frontmatter 的部分。两者保持各自的定义，不强行对齐。

## Test and Review Evidence

环境：macOS（darwin 25.6.0 arm64），Node v22.23.1，根目录依赖已安装。

| AC | 测试 | 结果 |
|---|---|---|
| AC-4 | `test/agents/coding-agent-context-bill.test.mjs` “token estimate counts Latin text per four characters and CJK text per character” 与 “asset budget checks and the context bill share one token estimate” | 通过 |
| AC-1、AC-2、AC-3、AC-5、AC-6、AC-9 | 同文件 “context bill sizes passive and conditional context from configured files”：八栏加载方式、各栏 token、合计关系、削减清单顺序与占比、Hook 与 MCP 计数、正文与绝对路径不外泄、Markdown 合计 | 通过 |
| AC-11 | 同文件 “context bill drops an opted-out skill description only for Claude Code” | 通过 |
| AC-12、AC-13、AC-14、AC-15 | 同文件 “context bill models Claude Code's skill listing and preloaded skills”：`when_to_use` 计入、1,536 截断、缺省 description 取正文首行、块式（CRLF、带引号、重复名）与 flow 式 `skills:` 列表、第 33 个名称不预载、纯字符串不算列表、退出调用的技能不预载、各栏之和等于三个合计、其他 provider 不变 | 通过 |
| AC-13 | 实跑：临时工作区里一个预载技能的 Claude 子代理，经根 CLI 门面输出 | 通过。见下 |
| AC-10 | 同文件 “context bill reports an empty harness as zero without errors” | 通过 |
| AC-7 | 同文件 “context bill validates options and checks only against a declared budget” 与 CLI 用例的退出码 | 通过 |
| AC-8、AC-9 | 同文件 “context bill CLI emits JSON and markdown, honors budgets, and returns help before validation”，经根 CLI 门面执行 | 通过 |
| 回归 | `npx vitest run test/agents test/cli test/learning test/skills-docs test/reporting test/plugins --exclude test/skills-docs/dsh-host-shell.test.mjs` | 76 个文件通过，1109 项通过，7 项跳过 |
| 回归 | 被排除的 `test/skills-docs/dsh-host-shell.test.mjs` 单独运行 | 9 项通过。它是上文已归因的既有并行时序抖动用例 |
| 实跑 | `node scripts/better-harness.mjs coding-agent-practices context-bill --workspace . --format markdown` | 通过。见下 |

- 本仓库自身的账单（`--provider qoder`，2026-12-20）：被动上下文 14,136 token，其中必载
  规则 13,804（`DESIGN.md` 11,112，占被动合计 78.6%；`AGENTS.md` 2,692），技能 description
  列表 332；调用才载 9,357；默认 10 轮累计经过 141,360。该结果只说明配置文件的大小，不
  说明任何一次会话的实际用量。
- 既有 `asset-eval` 的 7 项测试在估算器替换后不改断言即通过；延迟引用由“UTF-8 字节除以 4”
  改为按字符估算，ASCII 夹具下数值不变。
- Claude 预载实跑（2026-12-20）：临时工作区里 `api-conventions` 技能带 `when_to_use`，
  `reviewer` 子代理的 `skills:` 列表点名它和一个 `disable-model-invocation: true` 的 `manual`
  技能。`--provider claude --json` 输出里，`api-conventions` 的列表项 25 token，
  `preloaded-skills` 栏 17 token 并带 `agents: ["reviewer"]`；`manual` 留在调用才载，也不进
  列表。同一工作区换 `--provider qoder` 时委托栏为空。
- 未取得 Windows 与 Linux 的 CI 回执。
- 评审：待 Review Readiness Check。
- 最终全量回归与冻结 CLI 契约基线的修订记录见
  [Skill Eval 标准工件导入](2026-12-20-skill-eval-standard-artifacts.md)。
