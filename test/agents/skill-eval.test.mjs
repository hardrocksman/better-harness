import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";

import {
  computeOutcome,
  computeRouting,
  evaluateSkillArtifacts,
  formatSkillEvaluationMarkdown,
  resolveSkillArtifacts,
  routingFromTriggerResults,
  runsFromBenchmark,
  runsFromBenchmarkDirectory,
} from "../../scripts/skill-eval/index.mjs";

const cli = path.join(process.cwd(), "scripts", "better-harness.mjs");

async function writeJson(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function triggerResult(shouldTrigger, triggers, runs = 3) {
  return { query: `private query ${Math.random()}`, should_trigger: shouldTrigger, triggers, runs, trigger_rate: triggers / runs };
}

function grading(passed, { toolCalls = 10, outputChars = 4000, unverified = 0 } = {}) {
  return {
    expectations: [
      { text: "Output is a PDF file", passed: true, evidence: "private evidence body" },
      { text: "The form has the fillable fields", passed: passed >= 2, evidence: "private evidence body" },
      { text: "Table rows are extracted", passed: passed >= 3, evidence: "private evidence body" },
    ],
    summary: { passed, failed: 3 - passed, total: 3, pass_rate: passed / 3 },
    execution_metrics: { total_tool_calls: toolCalls, output_chars: outputChars, errors_encountered: 0 },
    claims: Array.from({ length: unverified }, () => ({ claim: "a claim", verified: false })),
    timing: { total_duration_seconds: 40 },
  };
}

// eval 1: three runs per configuration; eval 2: two with-skill runs and one baseline run.
const plan = { 1: { with_skill: [3, 2, 2], without_skill: [1, 1, 1] }, 2: { with_skill: [3, 2], without_skill: [1] } };

function benchmarkRuns() {
  return Object.entries(plan).flatMap(([evalId, configurations]) =>
    Object.entries(configurations).flatMap(([configuration, passes]) =>
      passes.map((passed, index) => ({
        eval_id: Number(evalId),
        configuration,
        run_number: index + 1,
        result: { pass_rate: passed / 3, passed, failed: 3 - passed, total: 3, time_seconds: 40, tokens: 4000, tool_calls: 10 },
        expectations: grading(passed).expectations,
      })),
    ),
  );
}

async function makeBenchmarkDirectory(root, { nested = false } = {}) {
  const base = nested ? path.join(root, "runs") : root;
  for (const [evalId, configurations] of Object.entries(plan)) {
    const evalDirectory = path.join(base, `eval-${evalId}`);
    await writeJson(path.join(evalDirectory, "eval_metadata.json"), { eval_id: Number(evalId), eval_name: `Case ${evalId}` });
    for (const [configuration, passes] of Object.entries(configurations)) {
      for (const [index, passed] of passes.entries()) {
        const runDirectory = path.join(evalDirectory, configuration, `run-${index + 1}`);
        await writeJson(path.join(runDirectory, "grading.json"), grading(passed, { unverified: index }));
        // Only baseline runs carry timing.json; the rest fall back to output characters.
        if (configuration === "without_skill") {
          await writeJson(path.join(runDirectory, "timing.json"), { total_tokens: 2000 + index, total_duration_seconds: 30 });
        }
      }
    }
  }
  await writeJson(path.join(root, "benchmark.json"), {
    metadata: { skill_name: "pdf", skill_path: path.join(root, "skills", "pdf"), executor_model: "<model-name>", timestamp: "2026-12-20T10:30:00Z" },
    runs: [],
  });
  return root;
}

test("routing metrics follow the trigger tally and stay null when undefined", () => {
  const routing = { results: [
    triggerResult(true, 3), triggerResult(true, 2), triggerResult(true, 0),
    triggerResult(false, 0), triggerResult(false, 1), triggerResult(false, 3),
  ] };
  const metrics = computeRouting(routingFromTriggerResults(routing));
  assert.deepEqual(metrics.confusion, { truePositives: 5, falsePositives: 4, trueNegatives: 5, falseNegatives: 4 });
  assert.equal(metrics.triggerPrecision, 0.5556);
  assert.equal(metrics.triggerRecall, 0.5556);
  assert.equal(metrics.triggerF1, 0.5556);
  // Six queries repeat; four of them trigger the same way in every run.
  assert.equal(metrics.triggerStability, 0.6667);
  assert.deepEqual(metrics.runsPerQuery, { min: 3, max: 3 });

  // Nothing ever triggers: precision has no denominator, recall is a real zero, F1 is undefined.
  const silent = computeRouting(routingFromTriggerResults({ results: [triggerResult(true, 0), triggerResult(false, 0)] }));
  assert.equal(silent.triggerPrecision, null);
  assert.equal(silent.triggerRecall, 0);
  assert.equal(silent.triggerF1, null);
  const perfect = computeRouting(routingFromTriggerResults({ results: [triggerResult(true, 3), triggerResult(false, 0)] }));
  // One run per query supports no stability claim.
  const single = computeRouting(routingFromTriggerResults({ results: [triggerResult(true, 1, 1), triggerResult(false, 0, 1)] }));
  assert.equal(single.triggerStability, null);
  assert.deepEqual(single.runsPerQuery, { min: 1, max: 1 });
  assert.equal(perfect.triggerPrecision, 1);
  assert.equal(perfect.triggerRecall, 1);
});

test("trigger results are read from run_eval output or from the selected loop iteration", () => {
  const direct = routingFromTriggerResults({ skill_name: "pdf", results: [triggerResult(true, 3)] });
  assert.equal(direct.source, "trigger-results");
  assert.equal(direct.split, "unspecified");

  const loop = {
    best_description: "second",
    history: [
      { iteration: 1, description: "first", train_results: [triggerResult(true, 1)], test_results: null },
      { iteration: 2, description: "second", train_results: [triggerResult(true, 2)], test_results: [triggerResult(true, 3)] },
    ],
  };
  const heldOut = routingFromTriggerResults(loop);
  assert.equal(heldOut.source, "description-loop");
  assert.equal(heldOut.split, "holdout");
  assert.equal(heldOut.iteration, 2);
  assert.deepEqual(heldOut.results.map((item) => item.triggers), [3]);

  // Without held-out results the training split is used and labeled.
  const trainOnly = routingFromTriggerResults({ ...loop, best_description: "first" });
  assert.equal(trainOnly.split, "train");
  assert.equal(trainOnly.iteration, 1);
  assert.deepEqual(trainOnly.results.map((item) => item.triggers), [1]);

  assert.equal(routingFromTriggerResults({ history: [] }), null);
  const partial = routingFromTriggerResults({ results: [triggerResult(true, 3), { query: "broken" }] });
  assert.equal(partial.results.length, 1);
  assert.match(partial.issues[0], /results\[1\] has no runnable trigger outcome/u);
  // The query text never enters the routing input.
  assert.equal(JSON.stringify(partial).includes("private query"), false);
});

test("benchmark runs give per-configuration rates, paired lift, repeatability, and token basis", () => {
  const source = runsFromBenchmark({
    metadata: { skill_name: "pdf", executor_model: "test-model", timestamp: "2026-12-20T10:30:00Z" },
    runs: benchmarkRuns(),
  });
  assert.equal(source.skillName, "pdf");
  assert.equal(source.executorModel, "test-model");
  const outcome = computeOutcome(source);

  assert.deepEqual(Object.keys(outcome.configurations), ["with_skill", "without_skill"]);
  assert.equal(outcome.configurations.with_skill.runs, 5);
  assert.equal(outcome.configurations.with_skill.evals, 2);
  assert.equal(outcome.configurations.with_skill.assertionPassRate, 0.8, "12 of 15 assertions passed");
  assert.equal(outcome.configurations.with_skill.meanRunPassRate, 0.8);
  assert.equal(outcome.configurations.with_skill.repeatability.rate, 0);
  assert.equal(outcome.configurations.with_skill.tokenBasis, "unspecified");
  assert.equal(outcome.configurations.without_skill.assertionPassRate, 0.3333);
  assert.equal(outcome.configurations.without_skill.repeatability.rate, 1);

  // Paired per case: (0.7778 - 0.3333 + 0.8333 - 0.3333) / 2.
  assert.equal(outcome.lift.pairedEvals, 2);
  assert.equal(outcome.lift.withSkillPassRate, 0.8056);
  assert.equal(outcome.lift.withoutSkillPassRate, 0.3333);
  assert.equal(outcome.lift.absolutePassRateLift, 0.4722);
  assert.equal(outcome.lift.relativeErrorReduction, 0.7083);
  assert.equal(outcome.repeatedEveryCase, false, "eval 2 has one baseline run");
  assert.deepEqual(outcome.cost.tokens, { withSkill: 4000, withoutSkill: 4000, delta: 0, basis: "unspecified" });

  // Without a baseline there is no lift, and the reason says why.
  const withOnly = computeOutcome(runsFromBenchmark({ runs: benchmarkRuns().filter((run) => run.configuration === "with_skill") }));
  assert.equal(withOnly.lift.pairedEvals, 0);
  assert.equal(withOnly.lift.absolutePassRateLift, null);
  assert.match(withOnly.lift.reason, /No case was graded both with and without the skill/u);
});

test("benchmark directories in both layouts match the benchmark and label where tokens came from", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "better-harness-skill-eval-dir-"));
  try {
    for (const nested of [false, true]) {
      const directory = path.join(root, nested ? "legacy" : "workspace");
      await makeBenchmarkDirectory(directory, { nested });
      const source = await runsFromBenchmarkDirectory(directory);
      assert.equal(source.source, "benchmark-directory");
      assert.equal(source.skillName, "pdf");
      assert.equal(source.executorModel, null, "a template placeholder is not a model name");
      assert.deepEqual(source.issues, []);
      assert.deepEqual(
        source.runs.map((run) => [run.evalId, run.evalName, run.configuration, run.runNumber, run.passed, run.total]),
        runsFromBenchmark({ runs: benchmarkRuns() }).runs.map((run) => [run.evalId, null, run.configuration, run.runNumber, run.passed, run.total]).map(([evalId, , configuration, runNumber, passed, total]) => [evalId, `Case ${evalId}`, configuration, runNumber, passed, total]),
      );
      // Timing files give token counts; their absence falls back to output characters.
      assert.ok(source.runs.filter((run) => run.configuration === "without_skill").every((run) => run.tokensBasis === "timing" && run.tokens >= 2000));
      assert.ok(source.runs.filter((run) => run.configuration === "with_skill").every((run) => run.tokensBasis === "output-chars" && run.tokens === 4000));
      assert.equal(source.runs.reduce((sum, run) => sum + run.unverifiedClaims, 0), 7);
      assert.equal(computeOutcome(source).cost.tokens.basis, "mixed");
    }

    const empty = await runsFromBenchmarkDirectory(path.join(root, "absent"));
    assert.deepEqual(empty.runs, []);
    assert.match(empty.issues[0], /No eval directories were found/u);

    const incomplete = path.join(root, "incomplete", "eval-1", "with_skill", "run-1");
    await mkdir(incomplete, { recursive: true });
    const broken = await runsFromBenchmarkDirectory(path.join(root, "incomplete"));
    assert.deepEqual(broken.runs, []);
    assert.match(broken.issues[0], /eval-1\/with_skill\/run-1 has no grading\.json/u);
    assert.equal(JSON.stringify(broken).includes(root), false, "issues name run directories, not absolute paths");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("skill-up shaped artifacts parse with eval names and skipped expectations", () => {
  const source = runsFromBenchmark({
    metadata: { skill_name: "pdf", timestamp: "2026-12-20T10:30:00Z", evals_run: [7] },
    runs: [{
      eval_id: 7,
      eval_name: "Ocean",
      configuration: "with_skill",
      run_number: 1,
      result: { pass_rate: 0.5, passed: 1, failed: 1, total: 2, time_seconds: 12, tokens: 900, errors: 0 },
      expectations: [
        { text: "kept and passed", passed: true, evidence: "x" },
        { text: "kept and failed", passed: false, evidence: "x" },
        { text: "skipped by the judge", passed: false, skipped: true, evidence: "x" },
      ],
    }],
  });
  assert.equal(source.runs[0].evalName, "Ocean");
  assert.equal(source.runs[0].toolCalls, null);
  assert.equal(source.runs[0].passRate, 0.5);
  const outcome = computeOutcome(source);
  assert.equal(outcome.configurations.with_skill.assertionPassRate, 0.5);
  assert.deepEqual(outcome.expectations.failingWithSkill.items.map((item) => item.text), ["kept and failed"]);

  // A run without a result object takes its rate from the expectations and is reported.
  const derived = runsFromBenchmark({ runs: [{ eval_id: 1, configuration: "with_skill", run_number: 1, expectations: [{ text: "a", passed: true }, { text: "b", passed: false }] }] });
  assert.equal(derived.runs[0].passRate, 0.5);
  assert.match(derived.issues[0], /runs\[0\] has no result object/u);
});

test("evidence level and score ceiling follow the artifacts and never reach E3", async () => {
  const none = await evaluateSkillArtifacts({});
  assert.deepEqual(none.evidence, {
    level: "E0",
    scoreCeiling: 59,
    qualityScore: null,
    limits: none.evidence.limits,
  });
  assert.equal(none.evidence.limits.some((limit) => /E3 is not derived/.test(limit)), true);

  const withOnly = await evaluateSkillArtifacts({ benchmark: { runs: benchmarkRuns().filter((run) => run.configuration === "with_skill") } });
  assert.equal(withOnly.evidence.level, "E1");
  assert.equal(withOnly.evidence.scoreCeiling, 69);
  assert.ok(withOnly.evidence.limits.some((limit) => /ceiling is 74/u.test(limit)));
  assert.ok(withOnly.evidence.limits.some((limit) => /ceiling is 84/u.test(limit)));

  const repeatedPlan = { 1: { with_skill: [3, 3, 3], without_skill: [1, 1, 1] } };
  const repeated = Object.entries(repeatedPlan).flatMap(([evalId, configurations]) =>
    Object.entries(configurations).flatMap(([configuration, passes]) =>
      passes.map((passed, index) => ({ eval_id: Number(evalId), configuration, run_number: index + 1, result: { pass_rate: passed / 3, passed, total: 3 } })),
    ),
  );
  const positivesOnly = [triggerResult(true, 3), triggerResult(true, 3), triggerResult(false, 0)];
  const noRouting = await evaluateSkillArtifacts({ benchmark: { runs: repeated } });
  assert.equal(noRouting.evidence.level, "E1", "outcome runs alone do not establish routing");
  assert.equal(noRouting.evidence.scoreCeiling, 69);
  assert.ok(noRouting.evidence.limits.some((limit) => /Routing evidence lacks/u.test(limit)));

  const thinRouting = await evaluateSkillArtifacts({ benchmark: { runs: repeated }, trigger: { results: [triggerResult(true, 3, 1), triggerResult(false, 0, 1)] } });
  assert.equal(thinRouting.evidence.level, "E1");
  assert.ok(thinRouting.evidence.limits.some((limit) => /fewer than 3 runs per query/u.test(limit)));

  const benchmark = await evaluateSkillArtifacts({ benchmark: { runs: repeated }, trigger: { results: positivesOnly } });
  assert.equal(benchmark.evidence.level, "E2");
  assert.equal(benchmark.evidence.scoreCeiling, 84);
  assert.equal(benchmark.evidence.qualityScore, null);
  assert.equal(benchmark.evidence.limits.length, 1, "only the E3 limit remains");
});

test("declared cases, expectation lists, and privacy hold on a full evaluation", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "better-harness-skill-eval-full-"));
  try {
    const directory = await makeBenchmarkDirectory(path.join(root, "iteration-2"));
    const evaluation = await evaluateSkillArtifacts({
      evals: { skill_name: "pdf", evals: [
        { id: 1, prompt: "private prompt one", expectations: ["Output is a PDF file"] },
        { id: 2, prompt: "private prompt two", expectations: [] },
        { id: 3, prompt: "private prompt three", expectations: [] },
        { prompt: "private prompt without id" },
      ] },
      benchmarkDirectory: directory,
      trigger: { best_description: "b", history: [{ iteration: 1, description: "a", train_results: [] }, { iteration: 2, description: "b", train_results: [], test_results: [triggerResult(true, 3), triggerResult(false, 0)] }] },
    });

    assert.equal(evaluation.kind, "skill-evaluation");
    assert.equal(evaluation.skill.name, "pdf");
    assert.deepEqual(evaluation.inputs, { evals: true, runs: "benchmark-directory", routing: "description-loop" });
    assert.deepEqual(evaluation.declaredCases, { count: 3, withExpectations: 1 });
    assert.deepEqual(evaluation.coverage, { declared: 3, withSkillRuns: 2, withoutSkillRuns: 2, uncoveredWithSkill: [3], uncoveredWithoutSkill: [3] });
    assert.match(evaluation.issues[0], /evals\[3\] has no id/u);
    assert.equal(evaluation.routing.split, "holdout");
    assert.equal(evaluation.routing.triggerPrecision, 1);

    const { expectations } = evaluation.outcome;
    assert.deepEqual(expectations.failingWithSkill.items.map((item) => [item.text, item.withSkillPassRate]), [["Table rows are extracted", 0.4]]);
    assert.deepEqual(expectations.regressed.items, []);
    assert.deepEqual(expectations.nonDifferentiating.items.map((item) => item.text), ["Output is a PDF file"]);
    assert.equal(evaluation.outcome.cost.tokens.basis, "mixed");
    assert.equal(evaluation.outcome.configurations.with_skill.unverifiedClaims, 4);

    const serialized = JSON.stringify(evaluation) + formatSkillEvaluationMarkdown(evaluation);
    for (const privateText of ["private query", "private evidence body", "private prompt", root]) {
      assert.equal(serialized.includes(privateText), false, `${privateText} must not reach the output`);
    }
    const markdown = formatSkillEvaluationMarkdown(evaluation);
    assert.match(markdown, /Evidence: E1; score ceiling 69/u);
    assert.match(markdown, /## Routing \(D1\)/u);
    assert.match(markdown, /\| with_skill \| 5 \| 2 \| 80\.0% \|/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("skill-eval CLI resolves a skill directory, reports bad inputs, and returns help first", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "better-harness-skill-eval-cli-"));
  const run = (args) => spawnSync(process.execPath, [cli, "skill-eval", ...args], { encoding: "utf8", timeout: 30_000 });
  try {
    const skill = path.join(root, "skills", "pdf");
    await writeJson(path.join(skill, "evals", "evals.json"), { skill_name: "pdf", evals: [{ id: 1, prompt: "x", expectations: ["a"] }] });
    await writeJson(path.join(skill, "benchmarks", "2026-12-19T09-00-00", "benchmark.json"), { metadata: { skill_name: "stale" }, runs: [] });
    await writeJson(path.join(skill, "benchmarks", "2026-12-20T10-30-00", "benchmark.json"), {
      metadata: { skill_name: "pdf" },
      runs: [{ eval_id: 1, configuration: "with_skill", run_number: 1, result: { pass_rate: 1, passed: 1, total: 1 } }],
    });
    const triggerPath = path.join(root, "results.json");
    await writeJson(triggerPath, { results: [triggerResult(true, 3), triggerResult(false, 0)] });

    assert.deepEqual(await resolveSkillArtifacts(skill), {
      evals: path.join(skill, "evals", "evals.json"),
      benchmark: path.join(skill, "benchmarks", "2026-12-20T10-30-00", "benchmark.json"),
    });

    const json = run(["--skill", skill, "--trigger", triggerPath, "--json"]);
    assert.equal(json.status, 0, json.stderr);
    const evaluation = JSON.parse(json.stdout);
    assert.equal(evaluation.inputs.evals, true);
    assert.equal(evaluation.inputs.runs, "benchmark.json");
    assert.equal(evaluation.outcome.configurations.with_skill.runs, 1);
    assert.equal(evaluation.evidence.level, "E1");

    const markdown = run(["--skill", skill, "--format", "markdown"]);
    assert.equal(markdown.status, 0, markdown.stderr);
    assert.match(markdown.stdout, /Evidence: E1; score ceiling 69/u);

    const empty = run(["--skill", path.join(root, "skills", "bare")]);
    assert.equal(empty.status, 1);
    assert.match(empty.stderr, /No eval artifact was given/u);

    // A wrong or malformed artifact is reported and never read as a pass.
    const notABenchmark = run(["--benchmark", path.join(skill, "evals", "evals.json"), "--trigger", triggerPath]);
    assert.equal(notABenchmark.status, 0);
    const emptyRuns = JSON.parse(notABenchmark.stdout);
    assert.equal(emptyRuns.outcome, null);
    assert.match(emptyRuns.issues[0], /benchmark\.json contains no runs/u);

    await writeJson(path.join(root, "bad-benchmark.json"), { runs: [{ eval_id: 1, run_number: 1 }] });
    const broken = run(["--benchmark", path.join(root, "bad-benchmark.json")]);
    assert.equal(broken.status, 0);
    const tolerant = JSON.parse(broken.stdout);
    assert.equal(tolerant.outcome, null);
    assert.equal(tolerant.evidence.level, "E0");
    assert.match(tolerant.issues[0], /runs\[0\] has no configuration or eval_id/u);

    await writeFile(path.join(root, "broken.json"), "{not json");
    const invalid = run(["--trigger", path.join(root, "broken.json")]);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /trigger results is not valid JSON: broken\.json/u);

    // Help answers before anything is resolved or read.
    const help = run(["--help", "--skill", path.join(root, "absent")]);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /Usage: better-harness skill-eval \[options\]/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
