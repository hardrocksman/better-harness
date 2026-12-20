# Claude 技能与子代理 frontmatter Hook 纳入配置资产盘点

## Traceability

- Spec ID: claude-frontmatter-hooks-inventory
- Status: Implemented; local validation
- Umbrella: [Open Source Skill/Harness 实践吸收方案](2026-12-20-open-source-skill-harness-practice-adoption.md)（切片 ①）

## Intent

Claude Code 支持在 `SKILL.md` 和子代理 Markdown 的 frontmatter 里直接声明 hooks，格式与
settings 中的 hooks 相同（见官方文档 Hooks 参考的 “Hooks in skills and agents” 一节）。
Better Harness 的 Claude provider 此前只从 `settings.json`、`settings.local.json` 和插件清单
采集 Hook，这类 Hook 不进入盘点，Hook 数量、事件扇出、Hook 安全评审和运行时归因都看不到
它们。本变更把它们纳入 `agent-customize` 盘点，并带上来源标记，使后续评审能区分来源。

## Acceptance Scenarios

- AC-1: 用户级或项目级技能的 `SKILL.md` frontmatter 声明 hooks 时，盘点结果的
  `manage.hooks` 包含对应条目，`carrier` 为 `skill`，`carrierName` 为技能目录名，
  `evidence.path` 指向该 `SKILL.md`。
- AC-2: 用户级或项目级子代理 Markdown 的 frontmatter hooks 同样被采集，`carrier` 为
  `subagent`，`carrierName` 为该子代理名称。
- AC-3: 插件内技能与子代理的 frontmatter hooks 归入该插件的 `hooks`，与插件清单声明的
  Hook 并存，并沿用插件 Hook 的变量与脚本根解析。
- AC-4: 这类 Hook 沿用 Claude Hook 的既有处理：`timeout` 按秒归一为 `timeoutMs`，`command`
  不输出，`commandDisplay` 脱敏。
- AC-5: frontmatter 没有 hooks、hooks 不是映射、hooks 块不属于受支持的块式 YAML，或 YAML
  本身无法解析时，不产生条目且不抛错。
- AC-6: 未授权用户目录（`includeUserHome: false`）时，不采集用户级技能与子代理的
  frontmatter hooks。
- AC-7: 技能与子代理都没有声明 frontmatter hooks 时，盘点结果与变更前一致。
- AC-8: 解析出的条目不是 `{ matcher?, hooks: [...] }` 形态时（例如纯字符串、缺少 hooks
  列表），该条目不产生 Hook，也不被报告为 unknown handler。
- AC-9: 在没有 `node_modules` 的 Git 源码插件安装中，Claude 路由照常盘点 frontmatter
  hooks。provider 模块不引入 npm 依赖。
- AC-10: 对于受支持的块式写法，零依赖解析器的结果与 `yaml` 包对同一 frontmatter 正文的
  解析结果逐值一致。
- AC-12: frontmatter 声明了 `hooks` 但读不了时（写法不受支持、YAML 非法、值不是映射，或
  没有任何可注册条目），`diagnostics.unreadableFrontmatterHooks` 记一条，带相对于所属根的
  路径、载体类型、名称与读取器停下的构造；`unreadableFrontmatterHookCount` 是总数，超过 20
  条时列表截断并由 `unreadableFrontmatterHooksTruncated` 标明。没有声明 hooks 的文件不产生
  诊断。诊断不含 Hook 命令，也不含绝对路径。

## Non-goals

- 不为 Claude 之外的宿主声称支持 frontmatter hooks。
- 不判断这类 Hook 是否已在会话中运行。它们在技能或子代理被调用前处于休眠状态。
- 不改变 Hook 评审规则、数量阈值或公开报告的 schema。
- 不支持 flow 集合（`[...]`、`{...}`）、块标量（`|`、`>`）、锚点、别名、标签、多行标量和
  引号键。以这些写法声明的 hooks 不进入盘点，但按 AC-12 在诊断里报告，不会被静默跳过。

## Plan and Tasks

1. `scripts/agent-customize/core/items.mjs`：新增 `parseFrontmatterHooks`，一个零依赖的
   块式 YAML 子集解析器。它只读顶层 `hooks:` 键下方的块，所以同一 frontmatter 里的其他键
   （如多行 `description`、flow 风格的 `tools`）可以用任意 YAML 写法。
2. `scripts/agent-customize/providers/claude.mjs`：读取技能与子代理的 frontmatter hooks，
   只保留 Claude Code 会注册的条目形态，复用 `collectHooksFromConfig`，在用户、项目、插件
   三处合并，并抽取插件 Hook 选项。
3. `references/agent-customize/platforms/claude.md`：在来源表中补充 frontmatter hooks，
   说明其休眠语义与解析范围。
4. 测试：
   - `test/agents/agent-customize.test.mjs` 覆盖 AC-1 到 AC-8。
   - `test/agents/agent-customize-frontmatter-hooks.test.mjs` 以 `yaml` 包为基准覆盖 AC-5 与
     AC-10。
   - `test/cli/source-plugin-runtime.test.mjs` 在无 `node_modules` 的脚本副本上覆盖 AC-9。

## Design Notes

- **为什么不用 `yaml` 包。** `providers/index.mjs` 静态导入除 DSH 之外的全部 provider，
  `agent-customize` 运行时约定为零依赖。Claude Code 通过 marketplace 安装本插件时是 Git
  源码直接克隆，没有 `node_modules`。在 `claude.mjs` 顶层导入 `yaml` 会让所有宿主路由在
  这种安装方式下启动即失败，`source-plugin-runtime` 测试对此直接报错。
- **宁缺勿错。** 解析器只在能够确定与 YAML 语义一致时返回值；遇到不支持的写法或非法
  YAML 时整个文件的 frontmatter hooks 报为无。这样不会把解析错误变成虚假的 Hook 条目。
- **读不了要留痕。** 只返回“无”会让漏采看不见：作者以为 Hook 在盘点里，其实没有。所以
  读取器记录它停在哪个构造上，由 provider 汇总成诊断。原因只陈述遇到的构造，不断言
  YAML 是否合法。路径相对于所属根（工作区、Claude 主目录或插件根），不输出绝对路径。
  诊断是盘点事实，不是 finding；是否需要评审由后续流程决定。
- **解析范围。** 支持嵌套映射与序列、单行 plain / 单引号 / 双引号标量、注释与空行、
  CRLF、与父键同缩进的序列（`Stop:` 下一行直接 `- ...`）。与 `yaml` 包一致地处理
  plain 标量规则：不能以指示符开头，含 `: ` 或以 `:` 结尾即视为映射，` #` 起注释。

## Test and Review Evidence

环境：macOS（darwin 25.6.0 arm64），Node v22.23.1，根目录依赖已安装。

| AC | 测试 | 结果 |
|---|---|---|
| AC-1 到 AC-8 | `test/agents/agent-customize.test.mjs` “Claude inventory includes hooks declared in skill and subagent frontmatter” | 通过 |
| AC-5、AC-10 | `test/agents/agent-customize-frontmatter-hooks.test.mjs`：10 个受支持写法（含 CRLF + BOM）与 `yaml` 包逐值相等，23 个不支持或非法写法返回无 | 33 项通过 |
| AC-9 | `test/cli/source-plugin-runtime.test.mjs` “a Git source plugin reads Claude frontmatter hooks without npm dependencies” | 通过 |
| AC-12 | `test/agents/agent-customize.test.mjs` “Claude inventory includes hooks declared in skill and subagent frontmatter” 的诊断断言（用户级与插件级各一条 flow 写法、值不是映射、无可注册条目；未授权用户目录时为 0）与 “Claude inventory bounds unreadable frontmatter hook diagnostics without leaking content”（23 条截断到 20 条） | 通过 |
| AC-12 | `test/agents/agent-customize-frontmatter-hooks.test.mjs`：18 种读不了的写法各自带预期原因，4 种未声明的写法不产生诊断 | 33 项通过 |
| 回归 | `npx vitest run test/agents test/cli test/learning test/skills-docs` | 35 个文件通过，460 项通过，5 项跳过 |
| 回归 | 引用 `agent-customize` 的其余 4 个测试文件（reporting ×2、plugins、sessions） | 98 项通过，1 项跳过 |

- 解析器开发中做过一次不入库的随机对照：5 个种子 × 2 万份随机块结构文档。解析器返回值的
  场合与 `yaml` 包零分歧，也不接受 `yaml` 包拒绝的输入；其中约 2.3 万份被 `yaml` 接受的
  普通块式文档读取结果全部一致。该过程中发现并修复了 5 类缺陷（键的指示符校验、失败哨兵
  泄漏、映射指示符、十六进制与八进制、显式 null 与嵌套块混淆），对应形态已固化为回归用例。
  读取器改为同时返回“读不了”及原因之后，用同一脚本重跑一次，结果相同。
- 未取得 Windows 与 Linux 的 CI 回执，跨平台结论仅限本地 macOS。
- 评审：待 Review Readiness Check。
