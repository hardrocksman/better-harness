# ZCode 宿主适配器：会话证据与配置资产接入设计

## Traceability

- Spec ID: zcode-host-adapter
- Status: In review（PR1/PR2 已本地验证，PR3 文档与最终评审进行中）

## Intent

让 Better Harness 把 ZCode（ZCode Desktop 内置的 CLI 运行时）作为一等宿主：
`session-analysis --platform zcode` 能分析它的会话轨迹，`agent-customize --provider zcode`
能清点它的配置资产，evidence bundle 与 harness report 可用，HTML 报告写入
`<workspace>/.zcode/better-harness/`。目前仓库对 ZCode 没有任何覆盖。

这件事不能靠改写现有适配器完成，因为 ZCode 的原生存储有三处结构性差异：

1. 会话证据在一个关系型 SQLite 库里（默认 `~/.zcode/cli/db/db.sqlite`），不是按会话
   切分的 JSONL；一次工具调用是一条完整记录，而不是请求、结果两条。
2. `role=user` 的消息里只有约四成是真实用户输入，其余是运行时注入的提醒与通知。
   全部当作用户请求会把任务数放大约 2.5 倍，并切错任务边界。
3. 用量口径随模型提供方变化（reasoning 是否已含在 output 里），且存在不进入转录的
   隐藏模型请求（标题生成、上下文压缩）。

[贡献指南](../adapters/contributing-new-coding-agent.md) 要求原生契约来自宿主自身的证据。
本 spec 的契约观测来源如下。全部为只读，只取结构、键名与计数，没有把任何会话内容带入
仓库：

- ZCode Desktop 4.2.0（Linux x64）的内置文档：zcode-guide 0.3.0、plugin-creator 0.1.1。
- 运行时包 `/opt/ZCode/resources/glm/zcode.cjs`（sha256
  `cef22d5b7c8fd5dcc068a6638fe1c588b07c65a1e84b75565d5b221569357c9b`）的静态阅读：
  配置键与默认值、环境变量映射、存储路径解析。
- 本机 `~/.zcode` 的目录结构，以及会话库只读快照上的表结构与聚合查询：159 个会话、
  5779 条消息、21471 个 part、2528 条 `model_usage` 行；会话记录的运行时版本覆盖
  0.15.2 到 0.18.4，库迁移 0001 到 0027。

本 spec 只定义设计与验收标准，不含实现。

## Acceptance Scenarios

- AC-1: `zcode` 出现在所有由宿主描述符派生的入口：`session-analysis --platform`、
  `agent-customize --provider`、`harness evidence-bundle --platform`、
  `harness render --platform`。接受 `--zcode-home <dir>`。`checkup` 不对 zcode 开放。
  各命令的 `--help` 在不读取 HOME 和数据库的情况下输出，并把 zcode 列入平台列表与
  home 覆盖说明。设置 `ZCODE_SESSION_ID` 时 `currentSessionId()` 返回它。
- AC-2: 主目录解析。显式 `--zcode-home` 优先，并使 `ZCODE_*` 环境变量失效；否则依次取
  `ZCODE_STORAGE_DIR`、默认位置 `~/.zcode/cli/config.json` 的 `storage.dir`、
  `~/.zcode`。相对的 `storage.dir` 按用户主目录解析，`~/` 前缀展开。会话库路径：给了
  显式主目录时，取 `<home>/cli/config.json` 的 `storage.sessionDbPath`，否则
  `<home>/cli/db/db.sqlite`；未给显式主目录时，依次取 `ZCODE_SESSION_DB_PATH` 或
  `ZCODE_SESSION_DB`、用户配置的 `storage.sessionDbPath`、
  `~/.zcode/cli/db/db.sqlite`。`storage.sessionDbPath` 只接受绝对路径与 `~/` 前缀，
  相对值视为未解析并给出 warning。显式主目录下没有库时返回空结果且 `exists: false`，
  不回退到 `~/.zcode`。结果不受测试环境里的 `ZCODE_*` 变量影响。路径一律用
  `node:path` 构造。
- AC-3: 只接纳 `session.directory` 经共享 workspace-match 规则（工作区、成员目录、
  git 根）命中的会话，其它工作区的会话不出现。`time_deleted` 非空的会话排除。
  `--since`、`--until` 按 `time_updated` 判定，创建早于窗口但窗口内仍有活动的会话能被
  发现。POSIX 与 Windows 两套路径语义都有用例，不按 `/` 切分原生路径。
- AC-4: 库以只读短连接打开。被锁、迁移中或无法读取时，`sources` 报告该根
  `exists: true`，`warnings` 含 `zcode-session-db-unreadable`，会话数为 0，不抛错、
  不复制、不产生临时文件、不写入。缺少 `model_usage` 或 `tool_usage` 表时降级为仅
  转录覆盖：`factsSourceCoverage` 报 `partial` 并附 warning。
- AC-5: 只有 `semantics.origin` 为 `real_user` 的 user 消息产生 `user` 事件；
  `system_reminder`、`todo_reminder`、`background_notification`、`compact_summary`、
  `fork_notice` 归一为 `metadata.*`。缺少 `semantics` 的旧消息按内容回退。没有文本
  part 的 user 消息不带 `userPrompt`。真实用户事件带当回合的 `toolCatalogSize`、
  `reasoningEffort`、`selectedModel`，取值缺失时省略。合成样本里 1 条真实输入加 4 条
  注入消息，只得到 1 个 `user` 事件。
- AC-6: 一条工具 part 产生一个 `tool.call` 和至多一个 `tool.result`，两者
  `toolInvocationId` 相同。`completed` 为成功，`error` 为失败，`cancelled` 为未成功
  结果；`running` 只产生 `tool.call` 与 `metadata.tool_unterminated`，没有伪造结果。
  工具事件数只由工具 part 决定：有 `tool_usage` 行的会话得到增强字段（`durationMs`、
  只读、破坏性、审批状态、重试、截断），事件数不变。文件工具输出 `filePath`，
  `Skill` 工具输出 `skillName`；其它工具输入不读取。
- AC-7: 有 `model_usage` 行的会话，每个计数非零的 `completed` 行产生一个
  `model.response.completed`，包括 `query_source` 为 `session_title`、`compact` 且
  没有助手消息的行。没有 `model_usage` 行的会话改用 `step-finish` 的观测 token，并在
  coverage 标注回退。同一会话两种来源不混用。`totalTokens` 取
  `computed_total_tokens`，缺失字段保持未观测，不补零。
- AC-8: `status` 为 `error` 或 `cancelled` 的 `model_usage` 行产生
  `metadata.model_request_failed`，带 `status`、`errorType`、`retryCount`、
  `querySource`，不产生用量事件。`error_message` 不读取。没有 `model_usage` 行的会话
  由带 `error` 的助手消息产生同类事件，只取 `error.name`。
- AC-9: `cacheAccountingMode` 逐条判定：`cache_read` 不大于 `input` 为
  `included-in-input`，否则为 `relationship-unknown`。`reasoningTokenAccounting` 逐条
  判定，取值见 D7：在总量恒等于 `input + output` 且 reasoning 大于 0 的样本上得到
  `included-in-output`；在 reasoning 为 0 的样本上得到 `not-reported`。
  `reasoningOutputTokens` 与 `cacheCreationInputTokens` 只在大于 0 时输出。不派生
  `processedTokens`。
- AC-10: `timelineType` 为 `context_compaction` 的 part 产生带 `compactionBoundary` 与
  `usageProgressionExcluded` 的 `compacted` 事件。`compaction` part 产生只含数值的
  `metadata.compaction`。`model_change`、`session_fork` 产生对应的 `metadata.*`。
- AC-11: 未映射的 `part.data.type`、`semantics.kind`、`finish`、`session_entry.type`
  取值保留为 `metadata.<type>`，不丢弃、不猜测。加入新枚举值的合成样本不影响其余
  事件。
- AC-12: `task_type` 为 `subagent_child` 的会话是独立会话，事件带 `isSubagent: true`
  与 `parentSessionId`。`fork` 会话 `isSubagent: false`，并记录来源会话。子会话用量
  不计入父会话。
- AC-13: 任何输出模式下，归一化事件不含工具输入输出、reasoning 文本、消息文本、
  会话标题与摘要、`session_input.payload`、`session_entry.data` 内容、
  `error_message` 或 MCP 环境变量值；只有显式的 `--include-user-text`、
  `--include-content`、`--include-command-text` 才带文本。未带这些开关时，SQL 只取
  D5 列出的标量字段，外加 `parseResultFacts` 用的 8KB 输出尾段（只保留数值聚合）。
  合成库中埋入的 canary 字符串在默认 JSON 输出里不出现。
- AC-14: `collectZcodeCustomizeInventory` 对合成的主目录与工作区返回用户域与项目域
  的技能、命令、MCP、hooks、规则、子代理，以及 `cli/plugins/cache` 下带
  `.zcode-plugin`、`.claude-plugin`、`.codex-plugin` 清单的插件。插件的 `enabled` 由
  `plugins.enabledPlugins["<name>@<marketplace>"] === true` 与总开关共同决定；hooks
  的 `enabled` 为 `hooks.enabled === true`。
- AC-15: `includeUserHome: false` 时输出不含用户域路径。MCP 的 `env`、`headers` 与
  hook 命令参数经既有清理函数处理，合成样本里的 canary 密钥不出现在输出中。
- AC-16: 默认报告模式为可移植 HTML，输出根为 `.zcode/better-harness`。不支持的
  `--platform` 仍然关闭失败，`--help` 可用。
- AC-17: 文档同步：两份适配器矩阵、`sessions-diagnostics.md` 的 `### ZCode` 与平台
  列表、agent-customize 路由、安装指南、README 的 More adapters 列表。支持等级写
  “适配器支持”，在记录原生安装冒烟之前不提升。文档链接检查通过。
- AC-18: `plugin status`、`plugin plan`、`plugin verify` 对 zcode 以 `UNKNOWN_HOST`
  关闭，行为与 Kimi、Grok 一致。

## Non-goals

- 不实现代码，不含提交。
- 不声明 `checkup`；不改 `scripts/memory` 的宿主列表。ZCode 有原生记忆
  （`~/.zcode/cli/memories/projects/<name>-<hash>/memory/`），是否接入需要另立 spec。
- 不新增生命周期 profile、`.zcode-plugin` 外壳或 npm 打包条目。
- 不读取这些来源：`cli/rollout/`（完整模型 I/O，会被轮转删除）、`cli/artifacts/`、
  `cli/agents/` 的输出、`cli/log/`（事件以库为准）、`v2/` 桌面存储、
  `credentials.json`、`provider_config.json`、`certs/`。
- 不写任何 ZCode 配置（hooks、MCP、插件启用态）。hooks 只出现在建议里。
- 不做 Canvas 模式；不同步 Rust 桌面端与 Studio 的宿主列表。
- 不改变其它宿主的行为。
- 不声称 Windows 或 macOS 已验证。

## Plan and Tasks

### 能力切片

支持等级定为“适配器支持”，与 Grok、Kimi 同级。

| 切片 | 本切片 | 落点 |
| --- | --- | --- |
| 原生契约 | 已核验，待澄清项见第 8 节 | 本 spec |
| Shell / discovery | 部分：技能经 `~/.zcode/skills` 或 `<repo>/.agents/skills` 软链安装 | `skills/better-harness` 与安装指南 |
| 配置资产 | 声明支持 | `scripts/agent-customize/providers/zcode.mjs` |
| 会话证据 | 声明支持 | `scripts/session-analysis/platforms/zcode.mjs` |
| 共享注册 | 声明支持 | 宿主描述符与两个能力内注册表 |
| 插件生命周期 | 不可用，以 `UNKNOWN_HOST` 关闭 | 待澄清 2 |
| 输出 | 声明支持：可移植 HTML，`.zcode/better-harness` | `render-report.mjs` 的通用路径 |
| 打包（npm 外壳） | 不可用 | 无 |
| 文档 | 声明支持 | 矩阵、诊断、安装指南 |

### 1. 原生契约（已核验）

| 项 | 取值 | 证据 |
| --- | --- | --- |
| 数据根 | 环境变量 `ZCODE_STORAGE_DIR`，然后是配置键 `storage.dir`，最后是 `~/.zcode`。相对的 `storage.dir` 按用户主目录解析。不存在 `ZCODE_HOME` 存储覆盖项 | 运行时默认配置与路径解析函数 |
| 用户配置 | `~/.zcode/cli/config.json`（权限 0600）：`mcp.servers`、`hooks`、`plugins`、技能与命令的禁用项 | 内置文档、本机目录 |
| 工作区配置 | `<repo>/.zcode/config.json` 或 `<repo>/zcode.json` | 内置文档 |
| 会话库 | 配置键 `storage.sessionDbPath`；环境变量 `ZCODE_SESSION_DB_PATH` 或 `ZCODE_SESSION_DB`；默认 `~/.zcode/cli/db/db.sqlite`。它与 `storage.dir` 是两个独立默认值，改数据根不会改会话库位置 | 运行时默认配置、环境变量映射、`getSessionDbPath` |
| 时间戳 | 全部为 epoch 毫秒，库内各表刻度一致 | 快照上的列范围 |
| 技能 | `~/.zcode/skills`、`~/.agents/skills`、`<repo>/.zcode/skills`、`<repo>/.agents/skills`、已启用的插件；同名时先发现的生效 | 内置文档；本会话同时加载了 `~/.zcode/skills` 与 `<repo>/.agents/skills` |
| 命令 | `~/.zcode/commands`、`~/.agents/commands`、`<repo>/.zcode/commands`、`<repo>/.agents/commands` | 内置文档 |
| MCP | `mcp.servers`（stdio、http、sse）；工作区回退到 `.agents/mcp.json` 的 `mcpServers`；严格 schema；插件服务器命名为 `plugin:<plugin>:<server>` | 内置文档、本机配置键 |
| Hooks | 恰好七个事件；配置文件里的 hooks 需要 `hooks.enabled: true` 才生效；类型为 `command` 或 `process` | 内置文档、本机配置键 |
| 插件 | 清单 `.zcode-plugin/plugin.json`，兼容 `.claude-plugin/`、`.codex-plugin/`（按此顺序探测）；启用态在 `plugins.enabledPlugins`，总开关 `plugins.enabled`；已安装缓存在 `cli/plugins/cache/<marketplace>/<plugin>/<version>/` | 内置文档、本机目录结构 |
| 指令文件 | `~/.zcode/AGENTS.md` 先加载，`<repo>/AGENTS.md` 向上查到项目根 | 内置文档 |
| 子代理定义 | `~/.zcode/agents/*.md` | 本机目录 |
| 报告根 | `<workspace>/.zcode/better-harness/`，模式 `html` | 仓库通用路由 |
| 无头 CLI | 包内入口 `resources/glm/zcode.cjs`，含 `plugins validate`（JSON 输出）。PATH 上的 `zcode` 是桌面应用：`zcode --version` 与 `zcode --help` 会启动图形界面，不能当探测手段 | 设计期间的实测副作用 |

### 2. 关键设计决策

**D1 会话库只读访问。** 用 `node:sqlite` 的 `DatabaseSync(path, { readOnly: true })`，
与 `cursor-state.mjs`、`agent-customize/storage.mjs` 的既有做法一致，不新增依赖。
发现与读取各自打开短连接并在 `finally` 关闭；不复制、不 checkpoint、不写临时文件。
任何失败都按 AC-4 关闭，绝不回退到别的目录。查询全部走已验证的索引：
`message(session_id, sequence, …)`、`part(session_id, message_id, sequence)`、
`model_usage(session_id, turn_id)`、`tool_usage(session_id, tool_call_id)`（唯一）。
发现阶段只读 `session` 表。会话库是跨工作区的共享存储，source root 标
`workspaceScoped: false`，与 Codex、Copilot 的做法一致；工作区限定在发现阶段由
`session.directory` 完成，因此不需要 `readWorkspacePreflight`。

**D2 SQL 侧投影是隐私边界，也是性能边界。** `part` 表约 82% 的字节是工具的输入与
输出（6122 条、47MB、单条最大 202KB）。适配器在 SQL 里用 `json_extract` 只取状态、
时间、调用 ID、截断标记与长度，以及 D5 的三处输入投影，工具 I/O 正文不进入 JS。
`json_extract` 遇到非法 JSON 会报错，所以先过 `json_valid`。文本与 reasoning 正文只在
三个显式开关下取出。

**D3 归一化单元是“消息帧”。** `normalizeEvents(raw, sourceRef, options)` 的 `raw`
定义为一条消息及其 part 与用量行组成的帧（`{ message, parts, usage }`），`readSession`
负责 SQL。`normalizeEvent` 契约不变，且能用合成帧直接测试。会话条目带
`runtimeVersion`（`session.version`）、`taskType` 与 `parentSessionId`，供 coverage
说明哪些会话有用量证据。

**D4 用户回合判定。** 只有 `semantics.origin` 为 `real_user` 的 user 消息产生 `user`
事件，文本来自它的 `text` part，只记长度。本机 1300 条 user 消息里这类只有 528 条。
`user` 事件额外带三个非文本字段：当回合可用工具数 `toolCatalogSize`（本机 5 到 331）、
用户选择的 `reasoningEffort`（max、medium、enabled）、`selectedModel`。它们是优化建议
最常调整的三个杠杆，ZCode 原生就有记录。

**D5 工具生命周期。** 一条 `part`（`type` 为 `tool`）产生 `tool.call`（取
`state.time.start`）和至多一条 `tool.result`（取 `state.time.end`），共用
`toolInvocationId = state.callID`。终态集合沿用 Grok 适配器。工具总体是 `part` 的工具
行；`tool_usage` 只按 `(session_id, tool_call_id)` 增强，不增加也不替换事件。本机
6122 条工具 part 里只有 3710 条能关联到 `tool_usage`，两表相加会重复计数。

从工具输入里只做三处标量投影，规则与 Claude 适配器一致：

- 工具名匹配 read、edit、write、file、notebook 时，依次尝试
  `state.input.file_path`、`filePath`、`path`，取到的值作为 `filePath`。它是不受开关
  门控的路径事实，供 file-reads 与工作区限定使用。
- `Skill` 工具取 `state.input.skill` 作为 `skillName`。
- `--include-command-text` 下，工具名匹配 bash、shell、exec、terminal 时取
  `state.input.command` 作为 `commandText`。

内置工具名（Bash、Read、Edit、Write、Agent、WebFetch、WebSearch、Skill、TodoWrite、
EnterPlanMode、ExitPlanMode 等）与现有宿主同名，共享启发式不需要改名；MCP 工具形如
`mcp__<server>__<tool>`。

**D6 用量基准与失败请求。** 每个会话二选一：有 `model_usage` 行就以它为准；没有就
每个 `step-finish` 发一个用量事件，并在 coverage 里标注回退。本机只有运行时 0.16.9
及以后的会话有用量表行，适配器以表和行是否存在为准，不按版本号判断。`model_usage`
是超集：它比转录多出标题生成与压缩的请求（本机 35 行），只读转录会漏掉这部分成本。
`totalTokens` 直接取 `computed_total_tokens`，与 `usage-records.mjs`“不重新推导总量”
的约定一致。

用量事件同时带 `modelUsage` 与 `modelInvocationUsage`、`usageFieldsObserved`、
`usageBasis: "model-inference"`、`usageSource`、`responseId`（行 ID）、`querySource`、
`mode`、`agent`、`retryCount`，以及 `currentContextUsage`（`usedTokens` 取
`inputTokens`，`basis` 为 `prompt-tokens`；库里没有上下文窗口大小，不报
`windowTokens`）。

失败与取消的请求全部计数为 0（本机 104 行 error、32 行 cancelled），会被共享规则判为
占位记录。它们不产生用量事件，改为 `metadata.model_request_failed`：`error_type` 是
枚举（本机以 `rate_limited` 为主），`retry_count` 大于 0 的行本机有 174 条，这是限流与
重试分析的直接证据。

**D7 缓存与 reasoning 口径逐条推导。** 本机 2528 行用量全部满足
`total = input + output`，且缓存读取量恒不超过 input，没有任何一行把缓存另计。
差别在 reasoning：gpt-5.6-sol 与 glm-5.2 上 reasoning 大于 0 且不额外累加，其余模型
没有上报 reasoning。所以不能做全局假设：

- `cacheAccountingMode`：`cache_read` 不大于 `input` 为 `included-in-input`，否则为
  `relationship-unknown`。
- 不调用 `additiveUsageAccounting`。缓存计入 input，计数重叠，派生 `processedTokens`
  会把缓存算两遍。
- `reasoningOutputTokens` 与 `cacheCreationInputTokens` 只在大于 0 时输出。计数列没有
  空值，未上报记为 0，无法与真实的 0 区分，按未观测处理。
- `reasoningTokenAccounting`（本适配器的逐条附加字段）：`total = input + output` 且
  reasoning 大于 0 为 `included-in-output`；`total = input + output + reasoning` 且
  reasoning 大于 0 为 `additive`；reasoning 为 0 为 `not-reported`；其余为
  `relationship-unknown`。

**D8 子代理与分叉。** `task_type` 为 `subagent_child` 的会话是独立会话（本机 79 个），
事件带 `isSubagent: true` 与 `parentSessionId`（既有字段名），用量记在子会话而不是父
会话。`task_type` 为 `fork` 的会话不是子代理。适配器不做跨会话汇总，见待澄清 7。

**D9 主目录与库路径。** 见 AC-2。显式 `--zcode-home` 使环境变量失效，与 Grok 适配器
处理 `GROK_HOME` 的方式一致，测试因此不受运行环境影响。

**D10 生命周期 profile。** 本切片不新增 profile，与 Kimi、Grok 一致。

**D11 配置资产只读。** `~/.zcode/cli/config.json` 可能与其它工具共用（本机的 hooks
即如此）。未来的任何写入路径都必须合并而不能覆盖，且不在本切片内。

### 3. 会话证据映射

| 原生行 | 归一化事件 | 说明 |
| --- | --- | --- |
| `session` | 会话条目，`cwd` 取 `directory` | 排除 `time_deleted` 非空；时间窗按 `time_updated`；标题与摘要不读 |
| `message`（user，`origin` 为 `real_user`）及其 `text` part | `user` | `userPrompt` 取决于文本长度；附加字段见 D4 |
| `message`（user，其它 `semantics.kind`） | `metadata.<kind>` | 不作任务边界 |
| `part`（`text`，属助手消息） | `assistant` | 只记长度；`model` 取消息的 `modelId` |
| `message`（assistant）的 `finish` | `stop`、`tool-calls` 不发事件；其它取值发 `metadata.assistant_finish` | 本机 6 种其它取值，164 条为空 |
| `part`（`tool`） | `tool.call` 与 `tool.result` | 见 D5 |
| `part`（`step-finish`） | 无 `model_usage` 时发用量；否则 `reason` 不是 `stop`、`tool-calls` 时发 `metadata.step_finish` | 避免重复计量；本机另有 2 条其它 reason |
| `part`（`timeline`，`context_compaction`） | `compacted` | 见 AC-10 |
| `part`（`compaction`） | `metadata.compaction` | 压缩前后的 token 数与阈值 |
| `part`（`timeline`，`model_change`、`session_fork`） | `metadata.model_change`、`metadata.session_fork` | 只含模型 ID 与时间 |
| `part`（`reasoning`、`step-start`） | 不发事件 | 已知类型且无消费者；reasoning 文本属模型内部 |
| `part`（`file`）与未知 `type` | `metadata.<type>` | 保留 |
| `model_usage`（`completed`） | `model.response.completed` | 见 D6、D7 |
| `model_usage`（`error`、`cancelled`） | `metadata.model_request_failed` | 见 AC-8 |
| `message`（assistant，带 `error`） | 无 `model_usage` 时发 `metadata.model_request_failed` | 只取 `error.name` |
| `session_input` | `metadata.session_input` | 只取 kind、delivery、status 与时间；`payload` 不读 |
| `session_entry` | `metadata.session_entry.<type>` | 只取类型与时间；`data` 不读 |

### 4. 配置资产映射

信封为 `{ generatedAt, provider: "zcode", zcodeHome, workspace, tabs, plugins, manage,
diagnostics, unsupported }`。共享的 `.agents` 目录（`~/.agents/skills`、
`~/.agents/commands`）以数据根的上级目录为用户主目录，与 WorkBuddy 适配器的做法一致，
测试因此能用临时主目录隔离。

| 资产 | 用户域 | 项目域 | 说明 |
| --- | --- | --- | --- |
| 技能 | `~/.zcode/skills`、`~/.agents/skills` | `<ws>/.zcode/skills`、`<ws>/.agents/skills` | 同名遮蔽按发现顺序标注 |
| 命令 | `~/.zcode/commands`、`~/.agents/commands` | `<ws>/.zcode/commands`、`<ws>/.agents/commands` | 复用 `collectMarkdownItems` |
| MCP | `~/.zcode/cli/config.json` 的 `mcp.servers` | `<ws>/.zcode/config.json` 的 `mcp.servers`，回退 `<ws>/.agents/mcp.json` | 复用 `collectMcpFromValue`、`sanitizeMcpItems`，传输类型取 `type` 字段；`env` 与 `headers` 只留键 |
| Hooks | `~/.zcode/cli/config.json` 的 `hooks` | `<ws>/.zcode/config.json` 的 `hooks` | 先把 `hooks.events` 整形为 `collectHooksFromConfig` 期望的输入；`enabled` 的定义见 AC-14 |
| 规则 | `~/.zcode/AGENTS.md` | `<ws>/AGENTS.md` | `agentsMarkdownRuleSource` |
| 子代理 | `~/.zcode/agents/*.md` | 无 | 读 frontmatter 的 name 与 description |
| 插件 | `cli/plugins/cache/<marketplace>/<plugin>/<version>/` 加 `plugins.enabledPlugins` | 无 | 清单探测顺序见第 1 节 |

`unsupported` 至少列明：未解压的 marketplace 目录项、应用安装目录里的内置插件、
hooks 的实际执行结果、系统域 MCP 来源、桌面端 `v2` 设置、技能与命令的禁用覆盖项。

### 5. 改动清单

建议拆成三个 PR，全部挂在本 spec 下。

**PR 1：注册与会话证据（AC-1 到 AC-13、AC-18）**

1. `scripts/host-support/index.mjs`：增加 `zcode` 描述符，能力为 `COMMON_CAPABILITIES`，
   `sessionScopeTokens` 为 `[".zcode", "zcode"]`。平台列表、`--zcode-home` 选项名、
   `RENDER_REPORT_PLATFORMS` 都由它派生。
2. 新建 `scripts/session-analysis/platforms/zcode.mjs`：`ZcodeSessionAnalyzer`，
   `adapterVersion: "zcode-v1"`，带模块级 `main`。
3. `scripts/session-analysis/analyzer.mjs`：`PLATFORM_MODULES` 增加字面量 thunk 条目；
   `SESSION_ANALYSIS_HELP` 与 `--help` 的 Options 行各补一条 home 覆盖说明。
4. 新增 `test/sessions/zcode-session-analysis.test.mjs`。测试时用 `node:sqlite` 在
   `os.tmpdir()` 下建最小 schema 的合成库，不提交任何库文件。
5. 更新冻结的帮助夹具 `test/fixtures/scripts-refactor-contract/*.txt`，以及
   `test/governance/scripts-refactor-contract.test.mjs` 里的哈希。

**PR 2：配置资产（AC-14、AC-15）**

1. 新建 `scripts/agent-customize/providers/zcode.mjs`，导出
   `collectZcodeCustomizeInventory`。
2. `scripts/agent-customize/providers/index.mjs` 注册；
   `scripts/agent-customize/cli.mjs` 的 `summarize()` 增加 `zcodeHome`。
3. 四处静态帮助行各加一条：
   `scripts/harness-analysis/evidence-bundle/cli.mjs`、
   `scripts/coding-agent-practices/inventory.mjs`、`asset-baseline.mjs`、
   `asset-integrity.mjs`。
4. 新增 `test/agents/agent-customize-zcode.test.mjs`。

**PR 3：文档（AC-16、AC-17）**

1. `docs/adapters/README.md`、`docs/docs/hosts/adapter-matrix.md`，以及 zh-Hans 副本
   `docs/i18n/zh-Hans/docusaurus-plugin-content-docs/current/hosts/adapter-matrix.md`：
   矩阵行、能力说明、`### ZCode` 小节。
2. `references/session-evidence/sessions-diagnostics.md`：`### ZCode`、命令里的
   平台列表、Supported platforms 句，并同步
   `test/skills-docs/coding-agent-platform-notes.test.mjs`。
3. `references/agent-customize/routing.md`、`docs/docs/installation.mdx`、README 的
   More adapters 列表。
4. 显式枚举宿主的用例补上 zcode，例如
   `test/reporting/harness-report-render-cli.test.mjs`。

**明确不改的地方**

- `scripts/memory/cli.mjs` 的宿主封闭列表与 `coding-agent-practices` 的记忆告警门：
  属于原生记忆切片。
- checkup 的环境表：不声明 `checkup`。
- Canvas 宿主列表：Canvas 不在范围内。
- 仓库证据里的宿主点目录正则：`.agents/skills` 已覆盖；`<repo>/.zcode/skills` 暂不识别。
- `scripts/workspace-topology/manifests.mjs` 的 AGENTS.md 归属行：ZCode 原生读取
  AGENTS.md，但补归属行是独立的行为改动，留到后续切片。
- Rust 桌面端与 Studio 的宿主列表：见 Non-goals 与待澄清 11。

### 6. 已声明的近似

- 技能“更深目录优先”的规则只支持工作区根一级。
- 工作区配置里的 `storage.dir`、`storage.sessionDbPath` 不解析。
- 相对的 `storage.sessionDbPath` 不解析（观测到的运行时调用点按进程工作目录解析，
  与数据根无关）。
- beta 通道（数据根为 `~/.zcode-beta`）不做特殊处理。
- 会话内工作目录的变化不追踪，以 `session.directory` 为准。
- 应用安装目录里的内置插件不进入清单。
- `turn_usage` 不读取，逐轮统计由事件推导。
- 真实的 0 与未上报无法区分的计数（reasoning、缓存写入）一律按未观测处理。

### 7. 后续切片候选

每项都需要自己的 spec：生命周期 profile 与插件外壳；原生记忆来源；AGENTS.md 归属行
与 `.zcode/skills` 的仓库证据识别；从 CLI 结构化日志取 hooks 与 MCP 的运行期证据；
截断工具结果对应的 `cli/artifacts/`；Rust 桌面端与 Studio 同步；checkup 环境表；
每回合的环境快照与注入量（`contextSnapshot`、`runtimeMessage`）。

### 8. 待澄清

- [NEEDS CLARIFICATION: 宿主准入。AGENTS.md 要求新增宿主适配器须有维护者的明确决定或既有 issue/spec。是否已有对应 issue？没有的话，请维护者在本 spec 上给出接受结论。]
- [NEEDS CLARIFICATION: 生命周期 profile。本切片建议不加，与 Kimi、Grok 一致。另一种做法是加一个全部操作为 `unavailable` 的 profile（WorkBuddy 的写法），让 Studio 能列出该宿主。需要维护者选择。]
- [NEEDS CLARIFICATION: 插件外壳。ZCode 按文档会识别 `.claude-plugin/` 与 `.codex-plugin/` 清单。现有外壳能否经本地 marketplace 被 ZCode 实际发现，需要一次原生安装冒烟；结果决定是否需要 `.zcode-plugin/`。]
- [NEEDS CLARIFICATION: 工作区配置里的存储键。`<repo>/.zcode/config.json` 或 `zcode.json` 里的 `storage.dir`、`storage.sessionDbPath` 相对环境变量与用户配置的优先级未核验。]
- [NEEDS CLARIFICATION: beta 通道。`ZCODE_ENV=beta` 时数据根变为 `~/.zcode-beta`，其会话库位置未核验。]
- [NEEDS CLARIFICATION: Windows 与 macOS。本机证据只有 Linux，Windows 上的数据根位置未核验。]
- [NEEDS CLARIFICATION: 子代理成本汇总。子会话用量独立计量。报告是否应沿 `parentSessionId` 把子会话成本并入父任务，属于共享管线的决定。]
- [NEEDS CLARIFICATION: 系统域 MCP。文档里的覆盖顺序含 system 一级，其配置文件位置未核验，本切片不读取。]
- [NEEDS CLARIFICATION: `reasoningTokenAccounting` 是否应进入共享用量契约，而不只是本适配器的附加字段？需要契约 owner 决定。]
- [NEEDS CLARIFICATION: 无头 CLI 冒烟。包内入口 `resources/glm/zcode.cjs` 的 `plugins validate` 能否安全调用未验证；PATH 上的 `zcode` 不能用。]
- [NEEDS CLARIFICATION: 桌面端同步。Rust `evidence-host` 的 `PORTED` 列表现在覆盖全部会话宿主，`UNPORTED` 为空。zcode 是否必须与 CLI 切片同批移植，还是先登记为未移植？]

## Test and Review Evidence

**设计阶段已取得的证据（只读，未改动仓库代码）**

- 契约来源见 Intent。本机快照上的关键聚合如下，实现时可用来核对映射：
  - 会话 159 个：`interactive` 78、`subagent_child` 79、`fork` 2；`directory` 无空值。
  - user 消息 1300 条，其中 `real_user` 528 条；注入类 757 条；缺 `semantics` 的 15 条
    全部来自运行时 0.15.2 且都带文本。
  - 工具 part 6122 条：`completed` 6029、`error` 90、`running` 3；能关联到
    `tool_usage` 的 3710 条，全部来自运行时 0.16.9 及以后的会话。
  - `model_usage` 2528 行：`completed` 2392、`error` 104、`cancelled` 32；
    `main_turn` 1578、`subagent` 915、`session_title` 30、`compact` 5。失败与取消的行
    计数全部为 0，`error_type` 以 `rate_limited`（76）为主；`retry_count` 大于 0 的
    行共 174 条。
  - `step-finish` 4188 条，token 数与所在助手消息逐条一致，可作为回退来源。
  - 缓存写入在列与原始用量里全部为 0；缓存读取量在全部行上不超过 input。
- `node:sqlite` 在 Node 22.22.3 上自带 SQLite 3.51.3：`json_extract` 可用，非法 JSON
  抛 `malformed JSON`，`json_valid` 可用于保护，`substr(…, -8192)` 可用。
- 仓库侧已核对：描述符工厂、`PLATFORM_MODULES`、`PROVIDER_COLLECTORS`、`summarize()`、
  source root 的公开投影、`render-report.mjs` 的路由、`usage-records.mjs` 的全部约定
  （不重新推导总量、计数重叠时不派生 `processedTokens`、全零记录判为占位）、Claude
  适配器的 `filePath`、`commandText`、`skillName` 规则、`cursor-state.mjs` 的只读
  SQLite 先例。
- 相关先例：[Grok 宿主 spec](2026-08-02-grok-host-adapter.md)（同为无 profile、无外壳
  的适配器支持宿主）、[Augment 会话证据 spec](2026-08-29-augment-session-inspector-support.md)
  （“未观测不补零”的边界写法）、[适配器矩阵](../adapters/README.md)、
  [架构说明](../ARCHITECTURE.md)、
  [会话诊断](../../references/session-evidence/sessions-diagnostics.md)。
- 设计阶段校验（2026-12-13，Linux，Node 22.22.3）：`npx vitest run test/skills-docs`
  8 个文件、42 个用例全部通过，其中包含“仓库内所有相对 Markdown 链接可解析”和
  “生成的路由图是最新的”；`node scripts/doc-link-graph/cli.mjs skills/better-harness`
  重新生成后无差异。该检出没有安装依赖，锁定的 vitest 4.1.11 与 yaml 2.9.1 装在仓库外
  的临时目录，经临时软链运行；没有执行全量 `npm test`。

**实现后必须补齐的证据（按 AC）**

- AC-1、AC-16、AC-18：注册派生面、输出路由、生命周期关闭的用例；冻结帮助夹具重新
  生成后的哈希。
- AC-2 到 AC-13：`test/sessions/zcode-session-analysis.test.mjs`，每个 AC 至少一个
  行为断言（调用适配器并检查返回值），不做源码文本匹配。
- AC-14、AC-15：`test/agents/agent-customize-zcode.test.mjs`，含 canary 密钥不外泄的
  断言。
- AC-17：文档链接检查与矩阵用例。
- 真实库对账：在装有 ZCode 的机器上对默认主目录跑 `sources` 与 `facets`，与直接
  SQL 计数比对（接纳的会话数、工具事件数、用量事件数、失败事件数），只记录数字。
- 提交前按 AGENTS.md 做 Review Readiness Check。

**实现阶段证据（2026-12-13，Linux，Node 22.22.3，未提交）**

- PR1 测试：`test/sessions/zcode-session-analysis.test.mjs` 21 个用例全部通过，
  AC-1 到 AC-13 每项至少一条行为断言；合成 SQLite 库建在 `os.tmpdir()`，用后删除。
  覆盖矩阵：主目录/库路径解析、POSIX 时间窗与 Windows topology 匹配、不可读库
  fail-closed、缺表降级、WAL 字节不变、1 真实输入 + 4 注入 → 1 user 事件、工具终态
  矩阵、用量基准/回退隔离、失败事件、逐行 cache/reasoning 口径、compaction/未知
  枚举/子代理、canary 全量扫描（除用户提示词共享脱敏投影外零出现）。
- PR1 测试暴露并修复了三个实现缺陷：(1) `partSelect` 引用不存在的 `m.role` 列，
  SQL 错误被 catch 吞掉导致 `readSession` 恒为空，改为从 `m.data` 投影 role；
  (2) `modelUsageSelect` 漏投影 `error_type`，AC-8 的 `errorType` 丢失；(3) 文本开关
  只读 camelCase，`--include-user-text` 等 kebab-case CLI 标志失效，统一经
  `includeTextFlags()` 接受两种键形。
- PR1 验收：`DatabaseSync(path, { readOnly: true, timeout })` 短连接并在 `finally`
  关闭；SQL 投影只取标量/状态/时间/ID/长度与 D5 三处工具输入投影；所有
  `json_extract` 先过 `json_valid`；WAL 用例证明库文件字节与 mtime 不变、无
  checkpoint、边车容忍。
- PR1 六个已核实偏差：`callID` 位于 part 顶层；`reasoningLevel` 在
  `modelSelection.options` 下而 `modelId` 有两条候选路径；`tool_usage` 有
  `(session_id, tool_call_id)` UNIQUE 约束但实现仍容忍重复（首行胜出）；文件工具
  输入经 `file_path`/`filePath`/`path` 三处投影；只读打开会在快照目录残留
  `-shm`/`-wal` 边车（删除前先 `rm -f`）；facts 的用户请求摘要走共享
  `privacySafeUserInputEvidence` 脱敏投影。
- PR2 证据：`test/agents/agent-customize-zcode.test.mjs` 8 个用例全部通过（含 canary
  密钥不外泄）。PR2 六个已核实偏差：插件按 marketplace/plugin 聚合多版本；hook 原始
  命令不序列化；hook `enabled` 逐条标注；用户域 MCP 回退未实现；插件 hooks 存在双
  形状；版本选择取字典序。
- 真实库对账（同一只读快照一次性完成，边车与快照目录用后清理）：
  - 快照总计：166 个未删除会话；本仓库工作区接纳 14 个（interactive 5、
    subagent_child 9、fork 0），其中 12 个有 `model_usage` 行。
  - SQL 参考 vs 适配器：工具 part 1291 vs `tool.call` 1291；完成态用量 954 vs
    `model.response.completed` 954；失败/取消 13 vs `metadata.model_request_failed` 13；
    `running` 1 vs `metadata.tool_unterminated` 1。
  - 事件总数 4721；`tool.result` 1290（= 1285 completed + 5 error）；真实用户消息
    25 vs `user` 事件 25；`compacted` 5、`metadata.compaction` 8、
    `metadata.model_change` 11，与 SQL 参考一致。
  - 默认 `show --include-events`、`sources`、`sessions` canary 扫描：除
    sessionId/工具名等 ID-枚举探针误报外，无内容泄漏；`facts`/`insights` 的
    `request.summary` 命中属于用户提示词经共享脱敏投影的允许项；
    `sensitivity_with_include_flags` 非零证明探针有效。
- 回归：`npx vitest run test/sessions` 28 文件 492 用例全绿；providers、
  workspace-match、contract、evidence-bundle、plugin-lifecycle、agent-customize 定向
  回归全绿；`doc-link-graph` 通过；`git diff --check` 干净。
  `test/reporting/harness-report-render-cli.test.mjs` 的 3 个 `VALIDATION_FAILED`
  已在 stash 后的干净 `main` 上复现，为既有失败，与 ZCode 改动无关。
- AC-17 文档同步完成：README More adapters、两份适配器矩阵与 zh-Hans 副本、
  sessions-diagnostics、agent-customize 路由、安装指南、templates/reporting 路由均已补
  ZCode；支持等级保持“适配器支持”。`coding-agent-platform-notes` 4/4、doc-link-graph
  8/8、`git diff --check` 通过；`docs/src/pages/index.js` 与 `assets/*.svg` 按刻意不
  同步约束未改动。
- Code review（bug 优先）后修复两项并新增行为断言：`model_usage` 查询失败现在向上
  抛出，readSession fail-closed 为空事件，不再静默切换到 `step-finish` 回退基准；
  无 `model_usage` 会话里带 `error` 的助手帧不再同时产生失败事件与 `step-finish`
  用量（AC-8 语义），新增两个回归用例（套件现 23 个，全绿）。评审同时记录的
  “事件级时间过滤与 discovery 边界可能不一致”属共享管线边界语义，未在本切片改动；
  后续如需统一窗口语义应另立 spec。
- 评审遗留增强完成：`dedupeEvents` 现在为无 `callID` 事件生成稳定回退键；
  `tool_usage` 增强在行状态与 part 状态冲突时整行拒绝而非混合投影；
  `origin=real_user` + 注入 `kind` 的优先级已用行为断言固定；
  `pluginCacheRoot === null` 已加入 includeUserHome:false 隐私断言。
- 提交后补验证：全量 `npm test` 基线 1821/6 失败；失败根因一是本机 Qoder SDK
  移除 `AreaChart`/`CollapsibleSection`/`Dialog` 导出（模板迁移到
  `LineChart`/`CollapsibleCard`，验证器与测试声明同步），二是 Antigravity Markdown
  closure 不解析 `.mdx` 候选（ZCode 安装链接指向 `installation.mdx`，候选解析补
  `.mdx`）。修复后 `npm test` 全量通过（见最终收尾记录），`npm run pack:verify`
  通过（npm 751 entries / runtime zip 1012 entries）。
- 与设计阶段口径的两处现实出入：设计阶段记录的接纳会话数为 9（3 interactive/
  6 subagent），实现时对账同快照为 14（5/9/0）——两次观测的库内容不同，实现以
  对账当刻快照为准；设计阶段样本里 `reasoningLevel` 的路径描述较宽，实现按
  `modelSelection.options.reasoningLevel` 固定取值并以 `modelId`/`model.modelID`
  作为模型选择回退。

```bash
npx vitest run test/skills-docs/doc-link-graph.test.mjs
node scripts/doc-link-graph/cli.mjs skills/better-harness
npm test
npm run pack:verify
git diff --check

node scripts/session-analysis.mjs sources --platform zcode --workspace <path>
node scripts/better-harness.mjs agent-customize inventory --provider zcode --workspace <path>
node scripts/better-harness.mjs harness evidence-bundle --platform zcode --workspace <path> --depth quick --format json
```

**风险**

- R1（AC-4、AC-6）：会话库在 ZCode 运行时处于 WAL 模式。需要在一个正在运行的 ZCode
  旁边验证只读短连接既读得到、也不干扰写入方。
- R2（AC-7、AC-9）：库仍在迁移（目前到 0027）。按列是否存在取值，缺列为未观测，新列
  忽略。
- R3（AC-13、AC-15）：隐私。合成库与合成配置里埋 canary，默认输出必须不含。
- R4（AC-3）：平台。本机只有 Linux 证据；Windows 路径语义靠用例复现，结论以对应的
  GitHub Actions 任务为准。
- R5（AC-17）：支持等级写高。在原生安装冒烟有记录之前，矩阵保持“适配器支持”。
