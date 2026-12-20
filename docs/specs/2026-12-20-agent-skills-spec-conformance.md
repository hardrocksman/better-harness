# Agent Skills 规范一致性检查纳入 agent-lint

## Traceability

- Spec ID: agent-skills-spec-conformance
- Status: Implemented; local validation
- Umbrella: [Open Source Skill/Harness 实践吸收方案](2026-12-20-open-source-skill-harness-practice-adoption.md)（切片 ②）

## Intent

Agent Skills 是多家宿主实现的开放规范（Claude Code、Codex、Cursor 等）。`agent-lint` 的
`agent-assets-review` profile 目前只报告 description 缺失或过短、frontmatter 名称与目录不一致，
不检查规范公布的字段硬限制。超出限制的 Skill 在实现该规范的宿主上可能被拒绝加载、截断或
改名，而作者在主宿主上看不到任何异常。本变更补齐这三条可静态判定的规则，把可移植性风险
在评审阶段暴露出来。

规范原文（`agentskills/agentskills` 仓库 `docs/specification.mdx`，2026-12-20 复核）：

| 字段 | 必填 | 限制 |
|---|---|---|
| `name` | 是 | 1–64 字符；小写；字母、数字、连字符；不得以连字符开头或结尾；不得有连续连字符；须等于父目录名 |
| `description` | 是 | 1–1024 字符 |
| `compatibility` | 否 | 若提供则 1–500 字符 |

规范页面把 `name` 的字符集写作 `a-z`、`0-9`，但它指定的官方参考校验器
`skills-ref validate`（`skills-ref/src/skills_ref/validator.py`，同日复核）实现为
`c.isalnum() or c == "-"`，即接受任意文字的字母与数字，并单独要求小写。两者不一致时
本变更跟随可执行校验器：按页面严格执行会把中文等非英文命名的技能误报为不合规。校验器
用 Python `len()` 计长，即按 Unicode 码点计数。

## Acceptance Scenarios

- AC-1: frontmatter `name` 或技能目录名违反名称规则（超过 64 字符、含字母数字连字符以外的
  字符、含大写字母、首尾连字符、连续连字符）时，报告一条 `skill-name-invalid`，逐项说明
  违反原因。
- AC-2: 名称为 1 或 64 字符、小写、仅含字母数字与单个连字符（含非英文字母），且
  frontmatter 名称等于目录名时，不报告 `skill-name-invalid`。
- AC-3: description 为 1024 字符时不报告；1025 字符时报告 `skill-description-too-long`。
  字符数按 Unicode 码点计。
- AC-4: `compatibility` 为 500 字符或未提供时不报告；501 字符时报告
  `skill-compatibility-too-long`。
- AC-5: 完全符合规范的 Skill 不产生任何新发现，原有发现的 id 与严重级别不变。
- AC-6: frontmatter 没有 `name` 字段时不报告 `skill-name-invalid` 的“声明名称”部分；目录名
  违规时仍然报告。
- AC-7: 新发现在 zh-CN 报告里有可读的中文说明。

## Non-goals

- 不新增“`name` 缺失”规则。规范把 `name` 列为必填，但 Claude Code 官方文档写明其
  frontmatter 字段全部可选、`name` 默认取目录名；把它报告为问题会与主宿主的实际行为相悖。
- 不把条目写入 `findings-recommend.json`。`agent-assets-review` profile 不读取该目录，只有
  `agents-md-review` 走 `withAgentsMdRecommendation`；写入的是无人消费的数据。
- 不调整既有规则的严重级别，不改动 500 行硬上限，不提供自动改名或自动裁剪。
- 不声称某条违规会让特定宿主加载失败。发现只陈述与规范的不一致。
- 不校验 `metadata`、`allowed-tools`、`license` 的取值。

## Plan and Tasks

1. `scripts/agent-lint/index.mjs`：在 `skillDescriptionFinding` 增加超长分支；在
   `reviewSkillAsset` 读取 frontmatter，校验 `name` 与目录名、`compatibility` 长度。
2. `scripts/harness-analysis/practice-findings.mjs`：补充三条新发现的中文说明。
3. `references/agent-customize/skill-review.md`：在 G1 下说明规范限制与对应发现。
4. `test/agents/agent-lint.test.mjs`：违规、边界与合规三组行为用例。

## Design Notes

- **严重级别。** `skill-description-too-long` 为 `warning`：超过 1024 字符的触发描述本身
  已失去简洁性。`skill-name-invalid` 与 `skill-compatibility-too-long` 为 `advisory`：规范的
  名称限制严于主宿主的实际行为。Claude Code 只拒绝零宽字符、控制字符、尖括号这类名称，
  插件内技能目录名里的这类字符还会被替换成连字符后照常加载（官方 Skills 文档
  “Characters a skill name can't hold” 一节，2026-12-20 复核）。`compatibility` 是可选字段。
  两者属于可移植性提示而非缺陷。
- **名称以文件为准。** 盘点条目的 `declaredName` 在没有 `name` 字段时可能来自正文标题，
  拿它判定“声明名称”会失实。评审时直接读 frontmatter 的 `name`，目录名取条目的 `name`。
- **按码点计数，名称规则跟随校验器。** 校验器用 Python `len()` 计长并先做 NFKC 归一与
  去首尾空白，本检查照做。名称先做 NFKC 归一再判定。按 UTF-16 计长度的宿主在遇到增补
  平面字符时可能多算，本检查未对此做对齐。

## Test and Review Evidence

环境：macOS（darwin 25.6.0 arm64），Node v22.23.1，根目录依赖已安装。

| AC | 测试 | 结果 |
|---|---|---|
| AC-1 | `test/agents/agent-lint.test.mjs` “agent-assets-review reports Agent Skills specification limit violations”：65 字符名称、下划线、大写字母、首连字符、连续连字符，各自命中所列原因 | 通过 |
| AC-2、AC-3、AC-4、AC-5 | 同文件 “agent-assets-review accepts Skills at the Agent Skills specification limits”：1 与 64 字符名称、中文名称、1024 字符 description、500 字符 compatibility 均不报告 | 通过 |
| AC-6 | 两处：未声明 `name` 且正文标题与目录不同的技能，不报告“声明名称”部分；目录名违规时仍报告目录部分 | 通过 |
| AC-7 | `test/reporting/practice-findings.test.mjs` “Agent Skills specification findings read as Chinese practice reasons” | 通过 |
| 回归 | `npx vitest run test/agents test/cli test/learning test/skills-docs test/reporting` | 63 个文件通过，980 项通过，6 项跳过 |
| 冒烟 | 根 CLI `agent-lint --profile agent-assets-review --skill <path> --json`：仓库内 `skill-review` 无发现；临时违规技能产出上表三条发现 | 通过 |

- 变异检验：把 `declaredName` 临时改回取盘点条目的 `skill.declaredName` 后，AC-6 的两条用例
  均失败；还原后恢复。说明用例确实约束了“以文件 frontmatter 为准”这一设计。
- 既有抖动：`test/skills-docs/dsh-host-shell.test.mjs` 的 “the Skill watcher arms, fires on
  change, and disposes without leaking”（3 秒等待）在五个目录并行运行时偶发失败。归因验证：
  用 `git stash` 暂存本次全部改动后，同一条命令在干净工作树上 4 次运行中同样有 2 次在该
  用例失败；单独运行 3 次全过。属于既有的并行负载时序抖动，本次未改动。
- 未取得 Windows 与 Linux 的 CI 回执。
- 评审：待 Review Readiness Check。
