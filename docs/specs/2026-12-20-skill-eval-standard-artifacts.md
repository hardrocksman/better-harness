# Skill Eval：导入标准评测工件并计算 D1、D2 指标

## Traceability

- Spec ID: skill-eval-standard-artifacts
- Status: Implemented; local validation
- Umbrella: [Open Source Skill/Harness 实践吸收方案](2026-12-20-open-source-skill-harness-practice-adoption.md)（切片 ④）

## Intent

[Skill Quality Review](../../references/agent-customize/skill-review.md) 定义了 D1 路由与 D2 任务
效果的计算公式和 E0–E3 证据上限，但这些公式目前只存在于文档里，评审者需要手工计算。
生态里已经有事实上的标准工件：anthropics/skill-creator 产出 `evals.json`、`grading.json`、
`benchmark.json`，alibaba/skill-up 声明与其兼容并输出同名的 `grading.json`、
`benchmark.json`。Better Harness 没有读取它们的能力。

本变更新增只读能力 `skill-eval`：读取这些工件，按 skill-review 的公式计算 D1、D2 指标，
套用证据等级与分数上限。它不执行模型，不产生质量分，只把工件里已有的证据变成可核对的
数字和边界。

## Contract Sources

以下字段均于 2026-12-20 从源码第一手核对，不照搬其文本或夹具。

| 工件 | 生产者 | 关键字段 |
|---|---|---|
| `evals.json` | skill-creator `references/schemas.md` | `skill_name`；`evals[].id`、`prompt`、`expected_output`、`files`、`expectations` |
| `grading.json` | 同上；skill-up `internal/report/grading.go` | `expectations[].text/passed/evidence`（skill-up 另有 `skipped`）；`summary.passed/failed/total/pass_rate`；`execution_metrics`；`timing`；`claims` |
| `benchmark.json` | skill-creator `scripts/aggregate_benchmark.py`；skill-up `internal/report/benchmark_anthropic.go` | `metadata.skill_name/skill_path/executor_model/timestamp/evals_run/runs_per_configuration`；`runs[].eval_id/eval_name/configuration/run_number/result{pass_rate,passed,failed,total,time_seconds,tokens,tool_calls,errors}/expectations/notes`；`run_summary`；`notes` |
| 运行目录 | skill-creator `aggregate_benchmark.py` | `<bench>/eval-N/<config>/run-K/grading.json`，或其外多一层 `runs/`；`eval_metadata.json` 提供 `eval_id` |
| 触发评测输出 | skill-creator `scripts/run_eval.py`、`scripts/run_loop.py` | `results[].query/should_trigger/trigger_rate/triggers/runs/pass`；`run_loop` 另有 `history[]`、`best_description`、`holdout` |

核对中发现的两处文档与实现差异，以实现为准：

- `benchmark.json` 的 `runs[]` 不含 `eval_name`（skill-creator 的聚合脚本不写；skill-up 会写）。
  读取器把 `eval_name` 当可选字段。
- `aggregate_benchmark.py` 在缺少 `timing.json` 时用 `execution_metrics.output_chars` 充当
  `tokens`，并且把 `metadata.runs_per_configuration` 硬编码为 3。读取器不信任这两个值：
  从运行目录读取时标出 token 的来源，重复次数一律按实际运行数统计。

## Acceptance Scenarios

- AC-1: 触发评测输出可算出混淆矩阵、触发精确率、召回率、F1 与触发稳定性，与 skill-creator
  `run_loop.py` 的统计口径一致；分母为 0 时指标为 `null` 而不是 1。
- AC-2: 输入是 `run_loop.py` 的输出时，取与 `best_description` 对应的迭代，优先使用留出集
  结果；没有留出结果时退回训练集并标明 `split`。
- AC-3: `benchmark.json` 可算出每个配置的运行数、断言通过率、重复性，以及按用例配对的
  绝对提升与相对错误下降；缺少 `without_skill` 时提升为 `null` 并说明原因。
- AC-4: 运行目录（两种布局）读出的运行与同一批 `grading.json` 汇总出的 `benchmark.json`
  一致；token 来源被标为 `timing`、`output-chars` 或 `unspecified`。
- AC-5: skill-up 风格的 `benchmark.json`（含 `eval_name`，无 `tool_calls`、`executor_model`）
  与含 `skipped` 的期望按同一读取器解析。
- AC-6: 证据等级：没有任何动态工件为 E0（上限 59）；有运行但缺基线、重复或正负路由证据
  为 E1（上限 69）；基线、每例至少 3 次运行、正负路由齐备时为 E2（上限 84）。缺基线时
  上限再压到 74。工件不能推出 E3。`qualityScore` 恒为 `null`。
- AC-7: 与 `evals.json` 对照后列出有用例覆盖与未覆盖的声明用例。
- AC-8: 输出包含不分化的断言、带技能仍失败的断言和回归断言的有界清单，供 Fix First 使用。
- AC-9: 输出不含查询文本、期望的证据文本和 `skill_path`。
- AC-10: `--skill <dir>` 自动发现 `evals/evals.json` 与最新的 `benchmarks/*/benchmark.json`；
  缺失的可选输入按缺失处理而不是报错。`--help` 不读取任何文件。
- AC-11: 非法工件记入 `issues`，不抛错，也不被静默当作通过。

## Non-goals

- 不执行模型、不安装或触发技能、不产生遥测。动态评测交给外部引擎。
- 不计算 D3–D8，不给出质量分、准入结论或建议的分数。工件只提供上限。
- 不读取 Plugin Eval 的 `evaluation-result.json` 与 `benchmark-result.json`，那是另一套格式。
- 不计算硬负例特异度：skill-creator 的评测集只有 `should_trigger`，没有难例标记。
- 不计算“每新增一次成功的成本”：工件里没有成功任务的定义。
- 未用 skill-up 的真实输出样本验证，只核对了其生成器的字段名。

## Plan and Tasks

1. `scripts/skill-eval/index.mjs`（新增）：工件读取、指标、证据等级、校验与 Markdown 渲染。
2. `scripts/skill-eval/cli.mjs`（新增）：`skill-eval summarize`，在根 CLI 注册表登记。
3. `references/agent-customize/skill-eval.md`：新增导入标准工件的阶段，说明指标口径、上限
   与边界。
4. `test/agents/skill-eval.test.mjs`（新增）。

## Design Notes

- **配对提升。** 提升只在两个配置都出现过的用例上计算：先按用例求带技能与不带技能的
  平均通过率之差，再对用例取平均。两个配置的用例集合不同时，不做不配对的整体相减。
- **断言通过率按合并计数。** 分子是各次运行通过的断言数之和，分母是断言总数之和；另给
  出逐次运行通过率的均值，与 skill-creator 的 `run_summary` 口径对照。
- **重复性。** 一个“重复用例”指同一用例同一配置下至少两次运行；各次通过的断言数不完全
  相同即为不一致。
- **不分化断言。** 同一条断言文本在两个配置里通过率相同且都是全过或全不过。它与
  skill-creator 分析器提示的现象一致，只是线索，不是结论。
- **隐私。** 评测查询和评分证据可能来自真实工作区的转录，不进入输出。断言文本由作者
  撰写，仅在有界清单里保留截断后的文本。`metadata.skill_path` 是绝对路径，不输出。

## Test and Review Evidence

环境：macOS（darwin 25.6.0 arm64），Node v22.23.1，根目录依赖已安装。夹具按上文核对过的
字段自造，没有拷贝任何外部项目的文本或数据。

| AC | `test/agents/skill-eval.test.mjs` 中的用例 | 结果 |
|---|---|---|
| AC-1 | “routing metrics follow the trigger tally and stay null when undefined”：混淆矩阵、三项比率、稳定性、单次运行不声明稳定性 | 通过 |
| AC-2 | “trigger results are read from run_eval output or from the selected loop iteration”：留出集优先、退回训练集并标注、残缺输入记入 issues | 通过 |
| AC-3 | “benchmark runs give per-configuration rates, paired lift, repeatability, and token basis”：80% 与 33.3% 通过率、配对提升 0.4722、相对错误下降 0.7083、缺基线时的原因 | 通过 |
| AC-4、AC-5 | “benchmark directories in both layouts match the benchmark and label where tokens came from” 与 “skill-up shaped artifacts parse with eval names and skipped expectations” | 通过 |
| AC-6 | “evidence level and score ceiling follow the artifacts and never reach E3”：E0/59、E1/69、E2/84，以及上限 74、84 的触发条件 | 通过 |
| AC-7、AC-8、AC-9 | “declared cases, expectation lists, and privacy hold on a full evaluation”：覆盖、三类断言清单、查询与证据文本及绝对路径不外泄 | 通过 |
| AC-10、AC-11 | “skill-eval CLI resolves a skill directory, reports bad inputs, and returns help first”，经根 CLI 门面执行 | 通过 |

四个切片合并后的回归（2026-12-20 最终一轮）：

- `npx vitest run`（全量）：124 个文件通过，1 个跳过；1877 项通过，7 项跳过。
- `npx vitest run test/skills-docs/doc-link-graph.test.mjs`：通过；重新生成
  `docs/better-harness-doc-links.mmd` 后无差异。
- 冻结的 CLI 契约随命令登记一并修订：`test/governance/scripts-refactor-contract.test.mjs`
  固定 `commands --json` 与 `schema` 输出的哈希，并固定根 maintainer 帮助文本。修订前用
  `git archive HEAD` 导出的干净副本逐项对比，确认差异只有新增的
  `coding-agent-practices context-bill` 与 `skill-eval`：`commands --json` 与 `schema`
  只有新增行、没有删除行，`command describe harness --json` 输出不变，根帮助只多出这两项。
  随后更新了两个哈希与 `root-help.txt` 夹具。
- `test/skills-docs/dsh-host-shell.test.mjs` 的文件监听用例在并行负载下偶发失败，干净工作树
  上同样复现，归因见 [Agent Skills 规范一致性检查](2026-12-20-agent-skills-spec-conformance.md)。
  最终这一轮全量运行里它通过了，但抖动本身没有被修复。
- 冒烟：在临时目录按真实布局造一套工件后运行 `skill-eval --skill --benchmark-dir
  --trigger`，输出与手算一致（见 AC-3 的数字），隐私字符串命中 0。

切片 ① 与 ③ 的同日修正（读不了的 frontmatter hooks 进诊断；Claude 的技能列表与预载建模）
落地之后重跑：

- `npx vitest run`（全量）：124 个文件通过，1 个跳过；1880 项通过，7 项跳过。多出的 3 项是
  两个修正各自新增的用例，既有的文件监听抖动用例这一轮也通过。
- `test/skills-docs/doc-link-graph.test.mjs` 与平台说明测试共 12 项通过；重新生成路由图后无
  差异；改动的英文优先文档无汉字。
- 冻结的 CLI 契约未受影响：两个修正都没有改动命令登记与帮助文本，哈希与夹具保持上一轮的值。

证据边界：

- 契约字段核对自 skill-creator 与 skill-up 的源码（2026-12-20），未用 skill-up 的真实
  输出样本验证，只核对了其生成器的字段名。
- 未取得 Windows 与 Linux 的 CI 回执。
- 评审：待 Review Readiness Check。
