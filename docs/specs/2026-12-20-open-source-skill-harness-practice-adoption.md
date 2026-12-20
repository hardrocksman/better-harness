# 吸收开源 Skill 与 Harness 优化实践的差距分析与落地方案

## Traceability

- Spec ID: open-source-skill-harness-practice-adoption
- Status: Draft

## Intent

2026 年，“优化 Skill / Harness” 的开源生态从经验文章收敛出一批可工作的机制。
Better Harness 的评审纪律（证据状态、负向控制、评分上限）在同类中领先，但多数机制仍
停留在规范文字，或仍是 [roadmap](../../roadmap.md) 里的 Proposed 状态。本 spec 回答三个问题：

1. 市面上有哪些值得学习的开源组件，它们各自真正管用的机制是什么；
2. 对照本工程现状，哪些差距是真实的、已在代码中核实的；
3. 哪些经验可以提取、落到哪个 owner、按什么顺序做。

本 spec 是方案级文档：它确定提取项、优先级和边界。每个实现切片在动手前另立 spec。

## 调研方法与证据边界

- 调研时间为 2026-12-19 至 2026-12-20。star 数与许可证取自当日 GitHub API。
- 一手来源指各项目 README 或官方文档原文；论文取 arXiv 摘要。标注“子任务”的条目由
  并行调研读取一手来源，本轮未逐条复核原文。
- 未覆盖：会话用量分析工具（如 ccusage）与工程度量平台只核实到项目元数据（Faros
  博客返回 403，DORA 报告未读取）；oh-my-claudecode 的技能处理细节未核实。对应的调研
  子任务因用量上限中断。
- 本 spec 未修改任何运行时代码。

## 生态全景

| 类别 | 项目（star / 许可） | 管用的机制 |
| --- | --- | --- |
| 标准 | [Agent Skills 开放标准](https://agentskills.io/specification)（agentskills/agentskills，28.3k，Apache-2.0；子任务） | `name` 最长 64 且须等于目录名；`description` 最长 1024；`compatibility` 最长 500；正文建议少于 500 行；引用保持一层深；实验性 `allowed-tools`；`skills-ref validate` |
| 标准 | [AGENTS.md](https://agents.md/)（Linux Foundation 下的 Agentic AI Foundation 托管，6 万+ 项目） | 就近文件优先；显式用户提示覆盖一切 |
| 分发 | [vercel-labs/skills](https://github.com/vercel-labs/skills)（44.2k，MIT）与 skills.sh | 支持 78 个 agent；`skills-lock.json` v2 的 `computedHash`（路径、长度、内容拼接后取 SHA-256，CRLF 归一）与 commit 钉住；`--frozen-lockfile`；符号链接安装与 `metadata.json` |
| 分发 | [dyoshikawa/rulesync](https://github.com/dyoshikawa/rulesync)（1.7k，MIT） | `.rulesync/` 单一来源生成数十种工具的配置；按 rules、mcp、commands、subagents、skills、hooks、permissions、checks、workflows 列出能力矩阵 |
| 创作 | [anthropics/skills 的 skill-creator](https://github.com/anthropics/skills)（209.6k，无仓库级许可证） | 同回合并行跑“带技能 / 不带技能”基线；`evals.json`、`grading.json`（字段固定为 `text`、`passed`、`evidence`）、`benchmark.json`（通过率、耗时、token，均值与标准差、delta）；analyst 标记“有无技能都通过的无效断言”和高方差用例；描述优化按 60/40 划分训练与测试集，每条查询跑 3 次，最多 5 轮，按测试集选优 |
| 创作 | [obra/superpowers](https://github.com/obra/superpowers)（340.5k，MIT；writing-skills 细节来自子任务） | “写技能就是对流程文档做 TDD”：先记录无指引基线下的合理化借口，再写最小反制；按失败类型选修复形式（纪律问题用禁令加借口表，形状问题给正向配方）；`diagnosing-superpowers` 读取会话后给出带行号证据的诊断 |
| 创作 | [agentskills.io 最佳实践](https://agentskills.io/skill-creation/best-practices)（子任务） | 只补模型缺的；给默认而不是菜单；Gotchas 段落；带校验命令的循环；读执行轨迹而不只看输出 |
| 创作 | [mattpocock/skills](https://github.com/mattpocock/skills)（352.8k，MIT） | 小而可组合；区分 user-invoked 与 model-invoked，只有后者需要触发评估；项目术语表；`/retro` 在会话后建议改进 Agent 环境 |
| 创作 | [ECC](https://github.com/affaan-m/ECC)（325.0k，MIT） | rules、skills、agents、hooks、instincts 分层并标明各自的上下文开销；instincts 带置信度（默认 0.7）和注入上限（默认 6 条）；SessionStart 注入上下文有字符上限；Memory Vault 明确是“未审上下文，不是可执行策略” |
| 创作 | [gstack](https://github.com/garrytan/gstack)（145.0k，MIT） | 默认只装 Core-10，其余按需启用，被动 frontmatter 少 75%；每个技能的[上下文账单](https://github.com/garrytan/gstack/blob/master/docs/context-bill.md)由 CI 校验；预注册评测、留出集、置信区间和每次运行成本；“输掉就删”并公开删除清单；`--skill-contracts` 的 Stop hook 在契约技能缺少必需产物时拦截；危险命令守卫回放 254,322 条命令，召回 98.1%，误报 0.39% |
| 创作 | [Trellis](https://github.com/mindfold-ai/Trellis)（15.2k，AGPL-3.0） | 分域 spec 自动注入；`trellis ablate` 暂时移除全部项目层并用带校验的恢复事务还原 |
| 创作 | [ponytail](https://github.com/DietrichGebert/ponytail)（216.4k，MIT）、[karpathy-skills](https://github.com/multica-ai/andrej-karpathy-skills)（242.0k，无许可证） | 极小的常驻行为规则；ponytail 公布了同一 Agent 有无该技能的对照数据 |
| 评测 | [microsoft/SkillOpt](https://github.com/microsoft/SkillOpt)（20.1k，MIT） | 把技能当作冻结 Agent 的外部状态来训练；编辑只有在留出验证分严格提升时才接受；文本学习率预算和被拒编辑缓冲；GPT-5.5 上平均提升 23.5 分（直接对话）、24.8 分（Codex）、19.1 分（Claude Code） |
| 评测 | [microsoft/FreeHand](https://github.com/microsoft/FreeHand)（13.6k，MIT） | 约 200 词的运行时描述加单个 bash 工具，对前沿模型得分最高、成本最低；弱模型上结论相反 |
| 评测 | [Agentic Harness Engineering](https://github.com/china-qijizhifeng/agentic-harness-engineering)（1.0k，MIT） | 组件、经验、决策三层可观测；每次编辑必须写明失败证据、根因、定向修复、预测影响，并由下一轮评估证伪；消融显示收益来自 tools、middleware 和长期记忆，而不是 system prompt |
| 评测 | [Rethinking the Evaluation of Harness Evolution](https://arxiv.org/abs/2607.12227) | Terminal-Bench 2.1 上，预算匹配后自动 harness 演化没有胜过简单的测试时扩展，泛化有限；只有在难度的留出空间足够大的长程任务上才有增益 |
| 评测 | [alibaba/skill-up](https://github.com/alibaba/skill-up)（1.6k，Apache-2.0；子任务） | `eval.yaml` 加用例文件；内置 `qodercli`、`claude_code`、`codex`、`qwen_code`、`kiro` 引擎；输出与 Anthropic 兼容的 `grading.json` 和 `benchmark.json`；可直接导入 `evals.json` |
| 研究 | 论文（arXiv 摘要） | [Agent Skills in the Wild](https://arxiv.org/abs/2601.10338)：31,132 个技能中 26.1% 含漏洞，捆绑可执行脚本的技能风险是 2.12 倍；[Skills Know Their Neighbors](https://arxiv.org/abs/2608.04482)：给技能写正向触发、判别正文和负向边界后 Recall@10 提升 2.94；另有 [Trace2Skill](https://arxiv.org/abs/2603.25158)、[TraceCompiler](https://arxiv.org/abs/2608.02680)、[MAST](https://arxiv.org/abs/2503.13657)、[TRAIL](https://arxiv.org/abs/2505.08638) |
| 安全 | [NVIDIA/SkillSpector](https://github.com/NVIDIA/SkillSpector)（30.0k，Apache-2.0） | 17 类 71 种模式；OSV 在线查询；基线抑制后只报新问题 |
| 安全 | [cisco-ai-defense/skill-scanner](https://github.com/cisco-ai-defense/skill-scanner)（2.9k） | YARA、AST 与数据流、LLM 裁判和 CEL 决策层；公开各预设的召回与误报：纯规则在 HIGH 级只有 7.7% 召回（误报 4.0%），加 LLM 裁判后 66.7%（误报 15.4%） |
| 安全 | [affaan-m/agentshield](https://github.com/affaan-m/agentshield)（1.5k，MIT） | 15 个模块 268 条规则；用 `runtimeConfidence` 区分活跃配置、模板、文档示例、插件缓存并按置信度折扣；修复后重扫，退步则回滚；攻击语料门禁 |
| 安全 | [Trail of Bits 的 overtly-malicious-skills](https://github.com/trailofbits/overtly-malicious-skills)（无许可证；子任务） | 换行洪泛、.docx 间接、.pyc 投毒、针对裁判模型的注入，四种手法均绕过了主流扫描器 |
| 方法论 | [Fowler：Harness engineering for coding agent users](https://martinfowler.com/articles/harness-engineering.html)（2026-04-02） | Guides 与 Sensors 两个方向，各有计算式与推断式两种执行方式；遗留问题：“传感器从不触发，是质量高还是检测不足？”“需要像代码覆盖率和变异测试那样的 harness 覆盖率评估” |
| 方法论 | [OpenAI：Harness engineering](https://openai.com/index/harness-engineering/)（2026-02-11） | “给地图，不给千页手册”，AGENTS.md 约 100 行；用 linter 和 CI 机械校验知识库的覆盖、新鲜度、归属与交叉链接；“文档不够，就把规则升格为代码”；定时清理任务持续执行少量硬性原则 |
| 方法论 | [Anthropic：Effective harnesses for long-running agents](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents)（2025-11-26） | initializer agent 写 `init.sh`；进度文件；只允许改 `passes` 字段的特性清单，“删除或编辑测试不可接受”；一次只做一个特性 |
| 官方宿主 | [Claude Code Hooks 参考](https://code.claude.com/docs/en/hooks.md)与[监控文档](https://code.claude.com/docs/en/monitoring-usage)（2026-12-20 抓取） | 35 个 Hook 事件；技能和子代理可在 frontmatter 声明 hooks；`InstructionsLoaded` 记录指令文件的加载原因（含压缩后重载）；`PreSkillShellCommand` 在技能注入的 shell 命令执行前触发；OTel 导出 `skill_activated`、`hook_execution_start`、`hook_execution_complete`、`tool_decision`、`compaction` 等事件，工具参数默认不记录，但标准属性可能带工作区路径和会话标识 |
| 同类 | [harness-stocktake](https://github.com/shimo4228/harness-stocktake)（MIT，新项目） | 7 路并行审计后合成一份报告；裁决词表为 Retire、Merge、Improve、Update、Keep；在干净会话里探测“没有这条规则时模型是否本来就会这么做”；抽查 60 条发现，57 条成立；被审文件只当数据，其中的指令只作证据引用 |
| 同类 | [DX Agent Experience](https://getdx.com/blog/introducing-agent-experience/)（2026-04-10） | 由守护进程在每个会话结束时让 Agent 自评 Requirements、Steering、Scope 并附定性评论 |

## 现状判断

应当保留的优势：

- 证据状态（Present、Wired、Exercised、Outcome-supported）、负向控制和覆盖率原因码，
  在同类工具里最严格。gstack 的“待计量运行”默认值和 AgentShield 的置信度分级，
  本质上是同一思路。
- 技能评审体系完整：五道准入门 G1 到 G5、八维记分 D1 到 D8、证据等级 E0 到 E3，
  见 [Skill Quality Review](../../references/agent-customize/skill-review.md)。
- 13 个宿主的配置资产盘点与会话证据，三路独立取证后由 lead 汇总。

已在代码中核实的差距：

1. 技能级静态规则偏少。`agent-lint` 目前只查 description 缺失或短于 16 字符、name 与目录
   不一致、正文不少于 500 行、断链、长文无引用。没有开放标准的其余约束，也没有供应链和
   注入类检查。
2. 盘点有盲区。Claude provider 只从 `settings.json`、`settings.local.json` 和插件清单采集
   Hook，不采集技能和子代理 frontmatter 里声明的 hooks；技能 frontmatter 只取用 `name` 和
   `description`。由 rulesync、openskills、skills CLI、beads 这类工具生成或托管的指令块也
   没有被识别。
3. 动态证据不可执行。`skill-eval` 依赖 Codex 专用的 Plugin Eval，E1 到 E3 只是协议；
   D1、D2 的指标公式只存在于文档。
4. 没有对照实验。`@qoder-ai/harness` 的 compare 能比较两套 harness，但不能回答“去掉某个
   组件会怎样”。
5. 上下文成本只有逐技能预算。`asset-eval` 有 trigger、invoke、deferred 三项，但没有跨技能
   的被动合计、多轮重读和 SessionStart 注入量。
6. 学习环只落地了 `recurring-correction`。`routed-but-not-applied` 因缺少依从性埋点而不可
   评估。
7. 未找到自身检测器的标注语料，本次调研也没有见到公布的检测准确率。
8. 遥测未接入。OTel 导出明确不读取；抽查官方 34 个 Hook 事件，有 16 个在 lint、盘点和
   参考文档中没有出现，包括 `PermissionDenied`、`PreCompact`、`PostCompact`、
   `ConfigChange`、`PreSkillShellCommand`。
9. 没有确定性的会话反模式事实，例如跳过或削弱测试、无进展循环。

生态给出的三条最硬的证据，都与本工程已有原则一致，所以提取的阻力主要在机制而不是立场：

- 结构胜过散文。AHE 的消融、FreeHand 的结论、Fowler 的计算式与推断式之分、OpenAI 的
  “把规则升格为代码”指向同一件事：对前沿模型，可执行的工具、Hook 和校验器比文字指导更
  可靠。本工程的 `wrong-durable-owner` 模式和 F4 “机械验证” 等级已经是这个立场。
- 没有基线就不算提升，而且要预算匹配、分模型档位、用留出集。Rethinking 一文说明，
  不做预算匹配时，很多“提升”只是多花了推理预算。
- 安全扫描的纯规则检出率很低。Cisco 的数据是 7.7%。因此静态规则只能产出“建议核验来源并
  人工复核”的线索，不能产出“安全”结论。

## 差距分析与提取项

| # | 提取项 | 本工程现状 | 结论 | 落点 | Roadmap |
| --- | --- | --- | --- | --- | --- |
| E1 | 开放标准一致性规则：description 上限、name 字符集与长度、读取 `allowed-tools` 与 `compatibility` | 只有部分规则 | 直接提取 | `scripts/agent-lint/index.mjs`、`scripts/harness-analysis/practice-findings.mjs` | LC-08 的前置 |
| E2 | 技能供应链与注入静态规则：隐藏指令、捆绑二进制或归档、超大前导空白、自动执行类指令、Hook 静默失败与未钉住的安装 | 技能层面为空 | 直接提取，措辞带基线 | 新模块 `scripts/agent-lint/skill-security.mjs`，G2 与 G5 | 无 |
| E3 | 盘点补盲：frontmatter hooks 与工具边界、托管指令块与符号链接来源 | 未采集 | 直接提取 | `scripts/agent-customize/providers/claude.mjs`、`scripts/agent-customize/core/items.mjs`、`scripts/agent-lint/host-instructions.mjs` | LC-02 |
| E4 | 上下文账单：被动 frontmatter 合计、N 轮重读、SessionStart 注入 | 只有逐技能预算 | 直接提取 | 新子命令 `scripts/coding-agent-practices/context-bill.mjs`，估算器在 `asset-eval/tokens.mjs` | 无 |
| E5 | 导入标准评测工件并计算 D1、D2 指标与证据等级 | 指标只在文档里 | 提取，需新契约 | 新能力 `scripts/skill-eval/`，[Skill Evaluation Execution](../../references/agent-customize/skill-eval.md) | LC-04 |
| E6 | 消融与反事实探针：去掉一个组件做对照，冻结预测，预算匹配 | 只有整体比较 | 提取，需执行与授权 | `packages/harness` 的 compare，`scripts/harness-analysis/intervention-ledger.mjs` | LC-04、LC-07 |
| E7 | 模型档位与预算匹配基线写入评测信封 | 信封有 model 字段，没有结论规则 | 方法论提取 | skill-review 的 Claims to Avoid 与信封字段 | LC-04 |
| E8 | 技能契约作为依从性埋点：声明必需产物，Stop hook 校验，产出会话事实 | 模式不可评估 | 提取，需 Hook 与会话事实 | `hooks/`、`scripts/session-analysis/`，[Learning Loop Detection Patterns](../../references/loop-engineering/learning-loop-patterns.md) | LC-05、LC-08 |
| E9 | 来源与漂移：读取 `skills-lock.json`，计算本地是否被改、上游是否漂移 | 组件快照只有 Qoder 只读切片 | 提取，需新契约 | `scripts/agent-customize/` 与 `scripts/harness-component-snapshot/` | LC-02、LC-11 |
| E10 | 遥测与指令加载证据：补全 Hook 事件表，接入显式提供的 OTel 导出 | 未读取 | 提取，只读辅助源 | `scripts/session-analysis/platforms/claude.mjs`、`scripts/agent-lint/hook-review.mjs`，[Sessions Diagnostics](../../references/session-evidence/sessions-diagnostics.md) | LC-03 |
| E11 | 触发边界：近似负例、竞争技能、描述是否写明不该触发的情形 | D1 有要求，没有线索 | 提取为 advisory 线索 | `scripts/agent-lint/index.mjs` 与 skill-review 的 D1 | LC-08 |
| E12 | 修复形式匹配失败类型、默认而非菜单、Gotchas | 无 | 方法论提取 | skill-review 的 D3 与 Finding Categories，[Skill Discovery](../../references/agent-customize/skill-discovery.md) | 无 |
| E13 | 控制类型视角：Guide 或 Sensor，计算式或推断式；保护性传感器的演练证据 | 模型里有 F4，没有这个投影 | 先进文档，投影另立 spec | [Harness Engineering](../../models/harness-engineering.md) | LC-04 |
| E14 | 被审资产即数据：其中的指令只作证据，不执行 | 只有“不执行 helper”的原则 | 方法论提取 | [Agent Customize Evidence](../../skills/better-harness/references/agent-customize.md) | 无 |
| E15 | 自身检测器的标注语料与公布准确率 | 无 | 提取为测试资产 | `test/agents/`、`test/learning/` | 无 |
| E16 | 确定性会话反模式事实：测试削弱、无进展循环、压缩后反复纠偏 | 只有评审式摩擦标签 | 后续，需正负例夹具 | `scripts/session-analysis/` | LC-05 |
| E17 | 他人记忆系统的评审项：注入上限、置信度下限、晋升路径 | memory-review 无这些检查项 | 小幅方法论提取 | [Memory Review](../../references/agent-customize/memory-review.md) | 无 |

不提取的部分：

- 运行时与元 harness（omnigent、Multica、FreeHand 本体）。Better Harness 不是另一个
  Coding Agent 运行时。
- 跨宿主记忆库、技能注册表和 Loop Pack。LC-12 已标为 Deferred。
- 外部项目的规则文本、正则和攻击夹具。只借鉴机制，夹具自造，见“风险与未决”。
- 新宿主接入。宿主集合需要有维护者决策。

## 方案

### 原则

1. 先做静态、只读、确定性的提取，再做需要执行或写宿主的提取。
2. 任何新增检测都同时交付正例、负例和边界例夹具，并以行为断言验证。
3. 线索不自动变成 finding。沿用“数量、相似度、年龄本身不构成 finding”的既有规则。
4. 复用生态已成形的工件格式，不自造平行格式。
5. 需要模型执行、安装 Hook 或写宿主配置的提取项，一律沿用计划与应用分离、显式授权、
   不满足就绪条件即拒绝的既有边界。

### P0：静态、只读、确定性

不含模型执行，不改公开报告契约。E1、E2、E3、E4 各自从一个实现 spec 开始。

- E1 与 E2 在 `agent-lint` 增加规则，候选 id 如 `skill-description-too-long`、
  `skill-name-invalid`、`skill-bundled-binary-or-archive`、`skill-hidden-instruction`、
  `skill-oversized-leading-whitespace`、`hook-silent-failure`、`hook-unpinned-install`。
  安全类发现的文案必须说明静态规则的检出率有限，并指向来源核验与人工复核。
- E3 让 Claude provider 采集技能与子代理 frontmatter 的 hooks 和 `allowed-tools`；让
  指令图谱识别带标记的托管块，新增 advisory `instruction-managed-block`，修复建议指向
  规范来源而不是派生文件。
- E4 以独立子命令 `coding-agent-practices context-bill` 输出被动合计与多轮重读估算。
  `asset-eval` 每个面的指标限定最多三行，放不下跨资产合计，所以不并入其中；两者共用
  一个 token 估算器，中日韩字符不再按字符数的四分之一计。Hook 注入与 MCP 工具定义在
  静态配置里没有大小，只报告数量。估算值标注为静态估算，本命令不读取遥测。第一步先对
  本仓库自己的技能产出一份账单。
- E11 的静态部分：描述高度相似且都没有写明边界的技能，作为 D1 的评审线索输出。
- 方法论部分（E7、E12、E14、E17）只改 references，不改五维与十五个检查 id。

### P1：新契约或需要执行

按价值与风险的顺序排列，每项独立 spec。

1. E5 评测工件导入。读取 `evals.json`、`grading.json`、`benchmark.json`，按
   skill-review 的公式计算触发精确率、召回率、F1、断言通过率、提升幅度和重复性，
   并套用现有的证据上限。执行可以交给外部引擎，包括支持 `qodercli` 的 skill-up。
   这一步解除对单一厂商评测插件的依赖。
2. E9 来源与漂移。按 `computedHash` 的公开算法复算，格式路径用 `node:path.posix`，
   CRLF 归一属于契约本身，夹具必须覆盖。
3. E10 遥测与指令加载。只在用户显式提供导出文件时读取，保留来源标签；未提供时保持
   Unobserved。同时补全 Hook 事件表。
4. E15 标注语料。覆盖 P0 新增的全部规则和 `recurring-correction`，公布每条规则的
   精确率与召回率。语料是夹具目录，不做全仓库扫描式测试。
5. E8 技能契约。让 `routed-but-not-applied` 可判定。
6. E6 消融与反事实探针。每次运行冻结失败证据、根因、定向修复和预测影响四个字段，
   在隔离仓库中执行，对照预算匹配的基线，裁决为保留、收窄、修改或回退。

### P2：后续候选

- E16 会话反模式事实。
- E13 的报告投影：按资产类别给出控制类型分布，作为导航线索。
- Agent Experience 式的会话自评，需要安装 Hook，属于授权后能力。
- 定时体检的 CI 配方，以及 Retire、Merge、Improve、Update、Keep 裁决词表。
  后者涉及报告契约，需要独立评估。

## Acceptance Scenarios

- AC-1（E1、E2）：`agent-lint --profile agent-assets-review` 对夹具技能报告新增的规则 id，
  对干净技能没有新增发现；输出不含绝对路径；CRLF 夹具在三个平台行为一致。
- AC-2（E2）：安全类发现的文案说明静态规则的检出率有限；未命中时不表述为安全。
- AC-3（E3）：Claude 盘点结果包含技能与子代理 frontmatter 声明的 hooks；带标记的托管
  块被标为托管，修复建议指向规范来源。
- AC-4（E4）：`coding-agent-practices context-bill` 输出被动合计与多轮重读，并标注为静态
  估算；超出只在用户给出预算并 `--check` 时影响退出码，不生成 finding。本仓库自身技能有
  一份可复现的账单。
- AC-5（E5）：新能力读取三类标准工件后输出 D1、D2 指标与证据等级；缺基线时上限为 74，
  少于 3 次重复时上限为 84，与 skill-review 一致；skill-up 的输出可以被读取。
- AC-6（E6）：消融运行在隔离仓库中执行并记录四个预测字段；不满足就绪条件时拒绝运行，
  且不读取私密数据、不修改文件。
- AC-7（E8）：声明了契约的技能被加载而必需产物缺失时，会话事实能支持
  `routed-but-not-applied`；没有加载证据时保持 not-evaluable；正负例夹具齐备。
- AC-8（E9）：经 skills CLI 安装的技能显示来源仓库、commit 和本地是否被修改；
  hash 与官方公布的测试向量一致。
- AC-9（E10）：显式提供 OTel 导出后，技能激活、Hook 执行和权限决策的证据状态按现有
  规则提升并保留来源标签；未提供时结论不变。
- AC-10（E15）：每条新增规则都有正例、负例和边界例，检测精确率与召回率有记录。
- AC-11（E7、E11、E12、E13、E14、E17）：文档更新只改 references 与 models；
  [Agent Work Loop](../../models/agent-work-loop.md) 的五维与十五个检查 id 不变。

## Non-goals

- 不新增宿主适配器，不改变任何宿主的支持等级声明。
- 不构建运行时、记忆系统、注册表或调度服务。
- 不自动安装、激活或执行任何技能及其脚本。
- 不在本 spec 内修改公开报告的 schema 或渲染模板。
- 不照搬外部项目的文本、规则或夹具。
- 不改动 roadmap、CHANGELOG 或版本文件。

## Plan and Tasks

1. 评审本 spec，确认 P0 四个切片的范围和“风险与未决”中的决策。
2. 逐个为 P0 切片立实现 spec，并在实现前走 change-traceability-review 的
   Spec Preparation 模式。
3. P0 完成后，用新规则体检本仓库自己的技能与指令文件，结果作为 P1 的输入。
4. P1 按 E5、E9、E10、E15、E8、E6 的顺序推进；E5 与 E6 开工前先确认执行引擎与授权边界。
5. P2 各项在 P1 的对应能力稳定后再评估。

## 切片实施状态

2026-12-20 起按“先做重要的几个”逐个落地。每个切片有自己的实现 spec，测试证据见各自的
“Test and Review Evidence”。

| 切片 | 对应提取项 | 实现 spec | 状态 |
|---|---|---|---|
| ① Claude 技能与子代理 frontmatter hooks 纳入盘点 | E3 的 hooks 部分 | [Claude frontmatter Hook 盘点](2026-12-20-claude-frontmatter-hooks-inventory.md) | 已实现，本地验证 |
| ② Agent Skills 规范一致性检查 | E1 | [Agent Skills 规范一致性检查](2026-12-20-agent-skills-spec-conformance.md) | 已实现，本地验证 |
| ③ Context Bill | E4 | [Context Bill](2026-12-20-context-bill.md) | 已实现，本地验证 |
| ④ skill-eval 标准评测工件导入 | E5 | [Skill Eval 标准工件导入](2026-12-20-skill-eval-standard-artifacts.md) | 已实现，本地验证 |

P0 中尚未落地的部分：E2 的安全类规则、E3 的 `allowed-tools` 与托管指令块、E11 的触发
边界线索。它们仍按上文的计划等待各自的实现 spec。

四个切片实现之后的同日修正，AC 与证据在各自的实现 spec 里：

- 切片 ①：frontmatter 声明了 `hooks` 但读不了时不再静默跳过，改为记入盘点的
  `diagnostics.unreadableFrontmatterHooks`。
- 切片 ③：`--provider claude` 时按 Claude Code 的规则归类技能。列表项计入 `when_to_use`
  并在 1,536 字符处截断；被子代理 `skills:` 列表点名的技能全文从“调用才载”移到新增的
  `delegation` 栏。

实施中相对本方案的三处调整：

- 规范名称规则跟随官方参考校验器 `skills-ref`，而不是规范页面。页面写 `a-z`、`0-9`，
  校验器接受任意文字的字母与数字；按页面执行会把中文命名的技能误报。
- E1 的发现说明写在 `practice-findings.mjs`，不写入 `findings-recommend.json`：
  `agent-assets-review` profile 不读取该目录。
- E5 的“skill-up 的输出可以被读取”只做到了字段名层面：skill-up 的
  `benchmark.json`、`grading.json` 生成器与 skill-creator 字段名一致，同一个读取器覆盖两者；
  但没有用 skill-up 的真实输出样本验证。另外工件最多支撑 E2、上限 84，不产出质量分，
  缺基线与重复不足时条件上限按 skill-review 取最小值。

## 风险与未决

- 许可证。AgentShield、SkillSpector、skill-up、agentskills 为 Apache-2.0，拷贝代码或
  规则需保留声明；overtly-malicious-skills 与 karpathy-skills 没有许可证，anthropics/skills
  没有仓库级许可证，Trellis 为 AGPL-3.0。对这些项目只借鉴机制，夹具自造，与 skill-creator
  只做格式互通。
- 误报。静态安全规则的基线检出率低，误报会稀释报告的可信度，所以 P0 必须与 E15 的夹具
  同步交付。
- 宿主版本漂移。Claude Code 的事件与 frontmatter 能力带有版本条件，适配需要漂移夹具。
- 评测成本。E5 与 E6 的动态执行会产生模型费用，并可能把代码发送到第三方引擎。

已定决策（2026-12-20，用户逐项确认）：

- 动态评测执行引擎：外部 skill-up。第一步是一次兼容性实测：用真实 skill-up 输出喂
  `skill-eval`，验证字段互通；该步骤产生模型费用并安装外部工具，待明确指示后执行。
- 上下文账单：进入公开报告。实现按
  [Context Bill 进入公开报告](2026-12-20-context-bill-public-report.md) 准备。
- 技能契约声明位置：旁车 `evals/contract.json`；先支持哪些宿主仍未定。
- OpenCode、Gemini CLI 等宿主：暂不纳入适配矩阵，等真实需求与愿意维护夹具的维护者。

- [NEEDS CLARIFICATION: OTel 导出的落盘格式与采集器由谁提供？]
- [NEEDS CLARIFICATION: 捆绑可执行脚本的技能是否提高准入门槛？依据是 2.12 倍的风险比。]

## Test and Review Evidence

- 本 spec 是方案层，运行时改动与测试证据在“切片实施状态”链接的各实现 spec 里。四个切片
  合并后的验证记录见最后一个切片的“Test and Review Evidence”。
- 文档链接用 `scripts/doc-link-graph/cli.mjs` 的导出函数做了与
  `test/skills-docs/doc-link-graph.test.mjs` 等价的检查：扫描 451 份文档，相对 `.md` 引用与
  裸文件名链接均无未解析项；技能图谱无缺失目标；Mermaid 路由图与现行生成结果一致；
  英文优先链 113 份文档无汉字。
- 调研阶段本地未安装 `node_modules`，当时的 `vitest` 测试没有运行；实施阶段已在根目录
  安装依赖，结果见各实现 spec。
- 外部链接逐一探测：多数直接返回 200；一部分因本机网络间歇性失败，重试后返回 200。
  `obra/superpowers` 与 agentskills.io 的最佳实践页在本机连接超时，前者经 GitHub API
  确认仓库存在，后者经源码仓库的文件树确认路径（`docs/skill-creation/best-practices.mdx`）。
- 外部事实的来源链接见“生态全景”表。未能核实的内容已在“调研方法与证据边界”列出。
