import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

// Read-only import of the eval artifacts that skill-creator writes and that
// skill-up declares compatible. Field names follow the producers' source; see
// docs/specs/2026-12-20-skill-eval-standard-artifacts.md for what was verified.
// Nothing here runs a model, and the artifacts bound a quality score without
// producing one.
export const SKILL_EVALUATION_KIND = "skill-evaluation";
export const SKILL_EVALUATION_SCHEMA_VERSION = 1;
// Evidence ceilings from references/agent-customize/skill-review.md. Artifacts
// cannot establish E3.
export const EVIDENCE_LEVEL_CEILINGS = Object.freeze({ E0: 59, E1: 69, E2: 84, E3: 100 });
export const MIN_REPEATED_RUNS = 3;
const WITHOUT_BASELINE_CEILING = 74;
const WITHOUT_REPEATS_CEILING = 84;
const WITH_SKILL = "with_skill";
const WITHOUT_SKILL = "without_skill";
const MAX_LISTED_EXPECTATIONS = 10;
const MAX_LISTED_CASES = 20;
const MAX_ISSUES = 20;
const MAX_TEXT_LENGTH = 160;

function rows(value) {
  return Array.isArray(value) ? value.filter(Boolean) : [];
}

function finite(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function integer(value) {
  const number = finite(value);
  return number !== null && Number.isInteger(number) ? number : null;
}

function nonNegative(value) {
  const number = finite(value);
  return number !== null && number >= 0 ? number : null;
}

function cleanText(value, limit = MAX_TEXT_LENGTH) {
  return typeof value === "string"
    ? value.replace(/[\u0000-\u001f\u007f]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, limit)
    : "";
}

// A producer's template placeholder carries no information.
function factText(value, limit = MAX_TEXT_LENGTH) {
  const text = cleanText(value, limit);
  return text && !/^<.*>$/u.test(text) ? text : null;
}

function round(value, digits = 4) {
  return Number(value.toFixed(digits));
}

function mean(values) {
  return values.length > 0 ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function roundedMean(values) {
  const result = mean(values);
  return result === null ? null : round(result);
}

function evalKey(value) {
  return (typeof value === "number" && Number.isFinite(value)) || (typeof value === "string" && value.trim() !== "")
    ? String(value)
    : null;
}

async function isDirectory(target) {
  return (await stat(target).catch(() => null))?.isDirectory() === true;
}

async function isFile(target) {
  return (await stat(target).catch(() => null))?.isFile() === true;
}

async function readJson(filePath) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch {
    return undefined;
  }
}

async function subdirectories(target) {
  if (!(await isDirectory(target))) return [];
  const entries = await readdir(target, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}

// evals.json: the cases a skill declares.
export function declaredCasesFromEvals(value) {
  const issues = [];
  const evals = [];
  rows(value?.evals).forEach((item, index) => {
    if (evalKey(item?.id) === null) {
      issues.push(`evals[${index}] has no id.`);
      return;
    }
    evals.push({ id: item.id, expectationCount: rows(item?.expectations).length });
  });
  return {
    skillName: factText(value?.skill_name, 120),
    evals,
    issues,
  };
}

function normalizeExpectations(expectations) {
  return rows(expectations).map((item) => ({
    text: cleanText(item?.text),
    passed: item?.passed === true,
    // skill-up marks expectations a judge did not assess.
    skipped: item?.skipped === true,
  }));
}

function normalizeRun({
  evalId,
  evalName = undefined,
  configuration,
  runNumber,
  result,
  expectations,
  tokensBasis,
  unverifiedClaims = 0,
}) {
  const config = cleanText(configuration, 80);
  const key = evalKey(evalId);
  if (!config || key === null) return undefined;
  const normalizedExpectations = normalizeExpectations(expectations);
  const graded = normalizedExpectations.filter((item) => !item.skipped);
  const passed = integer(result?.passed) ?? graded.filter((item) => item.passed).length;
  const total = integer(result?.total) ?? graded.length;
  const declaredRate = finite(result?.pass_rate);
  const passRate = declaredRate ?? (total > 0 ? passed / total : null);
  return {
    evalId,
    evalName: factText(evalName, 120),
    configuration: config,
    runNumber: integer(runNumber),
    passed,
    total,
    // Full precision is kept until a metric is emitted, so paired lifts are not
    // shifted by rounding each run first.
    passRate: passRate === null ? null : Math.min(1, Math.max(0, passRate)),
    timeSeconds: nonNegative(result?.time_seconds),
    tokens: nonNegativeInteger(result?.tokens),
    tokensBasis,
    toolCalls: nonNegativeInteger(result?.tool_calls),
    errors: nonNegativeInteger(result?.errors),
    expectations: normalizedExpectations,
    unverifiedClaims: unverifiedClaims,
  };
}

function nonNegativeInteger(value) {
  const number = integer(value);
  return number !== null && number >= 0 ? number : null;
}

// benchmark.json, as aggregate_benchmark.py and skill-up's benchmark_anthropic.go
// write it.
export function runsFromBenchmark(value) {
  const issues = [];
  const metadata = value?.metadata && typeof value.metadata === "object" ? value.metadata : {};
  const runs = [];
  rows(value?.runs).forEach((run, index) => {
    const normalized = normalizeRun({
      evalId: run?.eval_id,
      evalName: run?.eval_name,
      configuration: run?.configuration,
      runNumber: run?.run_number,
      result: run?.result,
      expectations: run?.expectations,
      // The producer does not say whether tokens are a count or output characters.
      tokensBasis: "unspecified",
    });
    if (!normalized) {
      issues.push(`runs[${index}] has no configuration or eval_id.`);
      return;
    }
    if (!run?.result || typeof run.result !== "object") {
      issues.push(`runs[${index}] has no result object; its pass rate was taken from the expectations.`);
    }
    runs.push(normalized);
  });
  if (runs.length === 0) issues.push("benchmark.json contains no runs.");
  return {
    source: "benchmark.json",
    skillName: factText(metadata.skill_name, 120),
    executorModel: factText(metadata.executor_model, 120),
    timestamp: factText(metadata.timestamp, 64),
    runs,
    issues,
  };
}

function runNumber(name) {
  return integer(name.split("-")[1]);
}

// A benchmark directory in the layout aggregate_benchmark.py reads:
// eval-N/<configuration>/run-K/grading.json, optionally under runs/.
export async function runsFromBenchmarkDirectory(root) {
  const issues = [];
  const runs = [];
  const nested = path.join(root, "runs");
  const searchDirectory = (await isDirectory(nested)) ? nested : root;
  const evalDirectories = (await subdirectories(searchDirectory)).filter((name) => /^eval-/u.test(name));
  if (evalDirectories.length === 0) {
    issues.push("No eval directories were found.");
    return { source: "benchmark-directory", skillName: null, executorModel: null, timestamp: null, runs, issues };
  }
  // benchmark.json beside the runs names the skill; its aggregates are not used.
  const benchmark = await readJson(path.join(root, "benchmark.json"));
  const metadata = benchmark?.metadata && typeof benchmark.metadata === "object" ? benchmark.metadata : {};
  for (const [position, name] of evalDirectories.entries()) {
    const evalDirectory = path.join(searchDirectory, name);
    const evalMetadata = await readJson(path.join(evalDirectory, "eval_metadata.json"));
    const evalId = integer(evalMetadata?.eval_id) ?? runNumber(name) ?? position;
    const evalName = factText(evalMetadata?.eval_name, 120);
    for (const configuration of await subdirectories(evalDirectory)) {
      const configurationDirectory = path.join(evalDirectory, configuration);
      const runDirectories = (await subdirectories(configurationDirectory))
        .filter((directory) => /^run-/u.test(directory))
        .sort((left, right) => (runNumber(left) ?? 0) - (runNumber(right) ?? 0));
      for (const runDirectory of runDirectories) {
        const runPath = path.join(configurationDirectory, runDirectory);
        const label = `${name}/${configuration}/${runDirectory}`;
        if (!(await isFile(path.join(runPath, "grading.json")))) {
          issues.push(`${label} has no grading.json.`);
          continue;
        }
        const grading = await readJson(path.join(runPath, "grading.json"));
        if (!grading || typeof grading !== "object") {
          issues.push(`${label}/grading.json is not a JSON object.`);
          continue;
        }
        const timing = await readJson(path.join(runPath, "timing.json"));
        const execution = grading.execution_metrics && typeof grading.execution_metrics === "object"
          ? grading.execution_metrics
          : {};
        const timingTokens = nonNegativeInteger(timing?.total_tokens);
        const tokensBasis = timingTokens !== null ? "timing" : "output-chars";
        runs.push(normalizeRun({
          evalId,
          evalName,
          configuration,
          runNumber: runNumber(runDirectory),
          result: {
            passed: grading?.summary?.passed,
            total: grading?.summary?.total,
            pass_rate: grading?.summary?.pass_rate,
            time_seconds: nonNegative(grading?.timing?.total_duration_seconds) ?? nonNegative(timing?.total_duration_seconds),
            tokens: timingTokens ?? nonNegativeInteger(execution.output_chars),
            tool_calls: execution.total_tool_calls,
            errors: execution.errors_encountered,
          },
          expectations: grading?.expectations,
          tokensBasis,
          unverifiedClaims: rows(grading?.claims).filter((claim) => claim?.verified === false).length,
        }));
      }
    }
  }
  if (runs.length === 0 && issues.length === 0) issues.push("No graded run was found.");
  return {
    source: "benchmark-directory",
    skillName: factText(metadata.skill_name, 120),
    executorModel: factText(metadata.executor_model, 120),
    timestamp: factText(metadata.timestamp, 64),
    runs: runs.filter(Boolean),
    issues,
  };
}

function normalizeRoutingRows(list, issues) {
  const results = [];
  rows(list).forEach((item, index) => {
    const runs = integer(item?.runs);
    let triggers = integer(item?.triggers);
    const rate = finite(item?.trigger_rate);
    if (triggers === null && rate !== null && runs !== null) triggers = Math.round(rate * runs);
    if (runs === null || runs < 1 || triggers === null || triggers < 0 || triggers > runs || typeof item?.should_trigger !== "boolean") {
      issues.push(`results[${index}] has no runnable trigger outcome.`);
      return;
    }
    // The query text is not carried forward; it can quote a private workspace.
    results.push({ shouldTrigger: item.should_trigger, triggers, runs });
  });
  return results;
}

// run_eval.py prints { results }. run_loop.py saves { history, best_description },
// where each iteration's train_results and test_results are result arrays; the
// selected iteration's held-out results are the routing evidence.
export function routingFromTriggerResults(value) {
  const issues = [];
  const direct = normalizeRoutingRows(value?.results, issues);
  if (direct.length > 0) {
    return { source: "trigger-results", split: "unspecified", iteration: null, results: direct, issues };
  }
  const history = rows(value?.history);
  if (history.length === 0) return null;
  const bestDescription = typeof value.best_description === "string" ? value.best_description : null;
  const selected = bestDescription !== null
    ? (history.find((entry) => entry.description === bestDescription) ?? history[history.length - 1])
    : history[history.length - 1];
  const iteration = integer(selected?.iteration);
  const resultList = (entry) => (Array.isArray(entry) ? entry : rows(entry?.results));
  const holdout = normalizeRoutingRows(resultList(selected?.test_results), issues);
  if (holdout.length > 0) {
    return { source: "description-loop", split: "holdout", iteration, results: holdout, issues };
  }
  const train = normalizeRoutingRows(resultList(selected?.train_results), issues);
  return { source: "description-loop", split: "train", iteration, results: train, issues };
}

// D1 routing metrics. The confusion matrix follows run_loop.py's own tally:
// each run of a positive query that does not trigger is a miss, and each run of
// a negative query that triggers is a false positive.
export function computeRouting(routing) {
  if (!routing) return null;
  let truePositives = 0;
  let falsePositives = 0;
  let trueNegatives = 0;
  let falseNegatives = 0;
  let positives = 0;
  let negatives = 0;
  let repeated = 0;
  let stable = 0;
  let minimumRuns = null;
  let maximumRuns = null;
  for (const item of routing.results) {
    if (item.shouldTrigger) {
      positives += 1;
      truePositives += item.triggers;
      falseNegatives += item.runs - item.triggers;
    } else {
      negatives += 1;
      falsePositives += item.triggers;
      trueNegatives += item.runs - item.triggers;
    }
    minimumRuns = minimumRuns === null ? item.runs : Math.min(minimumRuns, item.runs);
    maximumRuns = maximumRuns === null ? item.runs : Math.max(maximumRuns, item.runs);
    if (item.runs > 1) {
      repeated += 1;
      if (item.triggers === 0 || item.triggers === item.runs) stable += 1;
    }
  }
  // An undefined ratio stays null; it is never read as a perfect score.
  const precision = truePositives + falsePositives > 0 ? round(truePositives / (truePositives + falsePositives)) : null;
  const recall = truePositives + falseNegatives > 0 ? round(truePositives / (truePositives + falseNegatives)) : null;
  const f1 = precision !== null && recall !== null && precision + recall > 0
    ? round((2 * precision * recall) / (precision + recall))
    : null;
  return {
    queries: routing.results.length,
    positiveQueries: positives,
    negativeQueries: negatives,
    runsPerQuery: { min: minimumRuns, max: maximumRuns },
    confusion: { truePositives, falsePositives, trueNegatives, falseNegatives },
    triggerPrecision: precision,
    triggerRecall: recall,
    triggerF1: f1,
    repeatedQueries: repeated,
    triggerStability: repeated > 0 ? round(stable / repeated) : null,
  };
}

function groupRunsByEval(runs, configuration) {
  const groups = new Map();
  for (const run of runs) {
    if (run.configuration !== configuration || run.total === 0 || run.passRate === null) continue;
    const key = evalKey(run.evalId);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(run);
  }
  return groups;
}

function expectationFindings(runs) {
  const stats = new Map();
  for (const run of runs) {
    const side = run.configuration === WITH_SKILL ? "with" : run.configuration === WITHOUT_SKILL ? "without" : null;
    if (!side) continue;
    for (const expectation of run.expectations) {
      if (!expectation.text || expectation.skipped) continue;
      const entry = stats.get(expectation.text) ?? { with: { passed: 0, total: 0 }, without: { passed: 0, total: 0 } };
      entry[side].total += 1;
      entry[side].passed += expectation.passed ? 1 : 0;
      stats.set(expectation.text, entry);
    }
  }
  const rate = (side) => (side.total > 0 ? side.passed / side.total : null);
  const entries = [...stats].map(([text, entry]) => ({
    text,
    withSkillPassRate: rate(entry.with),
    withoutSkillPassRate: rate(entry.without),
    runs: entry.with.total + entry.without.total,
  }));
  const bounded = (items, compare) => {
    const sorted = [...items].sort(compare);
    return {
      items: sorted.slice(0, MAX_LISTED_EXPECTATIONS).map((item) => ({
        ...item,
        withSkillPassRate: item.withSkillPassRate === null ? null : round(item.withSkillPassRate),
        withoutSkillPassRate: item.withoutSkillPassRate === null ? null : round(item.withoutSkillPassRate),
      })),
      count: sorted.length,
    };
  };
  const byText = (left, right) => left.text.localeCompare(right.text);
  const both = (item) => item.withSkillPassRate !== null && item.withoutSkillPassRate !== null;
  return {
    nonDifferentiating: bounded(
      entries.filter((item) => both(item) && item.withSkillPassRate === item.withoutSkillPassRate
        && (item.withSkillPassRate === 1 || item.withSkillPassRate === 0)),
      byText,
    ),
    regressed: bounded(
      entries.filter((item) => both(item) && item.withSkillPassRate < item.withoutSkillPassRate),
      (left, right) => left.withSkillPassRate - right.withSkillPassRate || byText(left, right),
    ),
    failingWithSkill: bounded(
      entries.filter((item) => item.withSkillPassRate !== null && item.withSkillPassRate < 1),
      (left, right) => left.withSkillPassRate - right.withSkillPassRate || byText(left, right),
    ),
  };
}

function tokenBasis(runs) {
  const bases = new Set(runs.map((run) => run.tokensBasis).filter(Boolean));
  return bases.size === 1 ? [...bases][0] : bases.size === 0 ? null : "mixed";
}

// D2 outcome metrics from graded runs.
export function computeOutcome(runSource) {
  const runs = rows(runSource?.runs);
  const configurations = {};
  const names = [...new Set(runs.map((run) => run.configuration))].sort();
  for (const name of names) {
    const configRuns = runs.filter((run) => run.configuration === name);
    const groups = groupRunsByEval(runs, name);
    const gradedRuns = configRuns.filter((run) => run.total > 0 && run.passRate !== null);
    const passed = gradedRuns.reduce((sum, run) => sum + run.passed, 0);
    const total = gradedRuns.reduce((sum, run) => sum + run.total, 0);
    const groupSizes = [...groups.values()].map((group) => group.length);
    let repeatedCases = 0;
    let inconsistentCases = 0;
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      repeatedCases += 1;
      if (new Set(group.map((run) => run.passed)).size > 1) inconsistentCases += 1;
    }
    configurations[name] = {
      runs: configRuns.length,
      gradedRuns: gradedRuns.length,
      evals: groups.size,
      minRunsPerCase: groupSizes.length > 0 ? Math.min(...groupSizes) : null,
      maxRunsPerCase: groupSizes.length > 0 ? Math.max(...groupSizes) : null,
      passed,
      total,
      assertionPassRate: total > 0 ? round(passed / total) : null,
      meanRunPassRate: roundedMean(gradedRuns.map((run) => run.passRate)),
      repeatability: {
        repeatedCases,
        inconsistentCases,
        rate: repeatedCases > 0 ? round(1 - inconsistentCases / repeatedCases) : null,
      },
      meanTokens: roundedMean(gradedRuns.filter((run) => run.tokens !== null).map((run) => run.tokens)),
      meanTimeSeconds: roundedMean(gradedRuns.filter((run) => run.timeSeconds !== null).map((run) => run.timeSeconds)),
      tokenBasis: tokenBasis(configRuns),
      unverifiedClaims: configRuns.reduce((sum, run) => sum + run.unverifiedClaims, 0),
    };
  }

  // Lift is paired: only cases graded in both configurations take part.
  const withGroups = groupRunsByEval(runs, WITH_SKILL);
  const withoutGroups = groupRunsByEval(runs, WITHOUT_SKILL);
  const paired = [...withGroups.keys()].filter((key) => withoutGroups.has(key));
  let lift;
  if (paired.length === 0) {
    lift = {
      pairedEvals: 0,
      absolutePassRateLift: null,
      relativeErrorReduction: null,
      reason: withGroups.size === 0
        ? "No graded with_skill run was found."
        : "No case was graded both with and without the skill.",
    };
  } else {
    const groupRate = (group) => mean(group.map((run) => run.passRate));
    const withSkill = mean(paired.map((key) => groupRate(withGroups.get(key))));
    const withoutSkill = mean(paired.map((key) => groupRate(withoutGroups.get(key))));
    const baselineError = 1 - withoutSkill;
    lift = {
      pairedEvals: paired.length,
      withSkillPassRate: round(withSkill),
      withoutSkillPassRate: round(withoutSkill),
      absolutePassRateLift: round(withSkill - withoutSkill),
      relativeErrorReduction: baselineError > 0 ? round((baselineError - (1 - withSkill)) / baselineError) : null,
    };
  }

  const pairedRuns = paired.flatMap((key) => [...withGroups.get(key), ...withoutGroups.get(key)]);
  const cost = (pick) => {
    const withValues = paired.flatMap((key) => withGroups.get(key).map(pick).filter((value) => value !== null));
    const withoutValues = paired.flatMap((key) => withoutGroups.get(key).map(pick).filter((value) => value !== null));
    const withMean = mean(withValues);
    const withoutMean = mean(withoutValues);
    return withMean === null || withoutMean === null
      ? { withSkill: null, withoutSkill: null, delta: null }
      : { withSkill: round(withMean, 2), withoutSkill: round(withoutMean, 2), delta: round(withMean - withoutMean, 2) };
  };
  const minimumPairedRuns = paired.length > 0
    ? Math.min(...paired.flatMap((key) => [withGroups.get(key).length, withoutGroups.get(key).length]))
    : null;

  return {
    configurations,
    lift,
    cost: {
      tokens: { ...cost((run) => run.tokens), basis: tokenBasis(pairedRuns) },
      timeSeconds: cost((run) => run.timeSeconds),
    },
    // Every case graded in both configurations has the minimum number of runs.
    repeatedEveryCase: minimumPairedRuns !== null && minimumPairedRuns >= MIN_REPEATED_RUNS,
    expectations: expectationFindings(runs),
  };
}

export function coverageOf(cases, runSource) {
  const runs = rows(runSource?.runs);
  const withKeys = new Set(runs.filter((run) => run.configuration === WITH_SKILL).map((run) => evalKey(run.evalId)));
  const withoutKeys = new Set(runs.filter((run) => run.configuration === WITHOUT_SKILL).map((run) => evalKey(run.evalId)));
  const uncovered = (keys) => cases.evals
    .filter((item) => !keys.has(evalKey(item.id)))
    .map((item) => item.id);
  const uncoveredWithSkill = uncovered(withKeys);
  const uncoveredWithoutSkill = uncovered(withoutKeys);
  return {
    declared: cases.evals.length,
    withSkillRuns: cases.evals.length - uncoveredWithSkill.length,
    withoutSkillRuns: cases.evals.length - uncoveredWithoutSkill.length,
    uncoveredWithSkill: uncoveredWithSkill.slice(0, MAX_LISTED_CASES),
    uncoveredWithoutSkill: uncoveredWithoutSkill.slice(0, MAX_LISTED_CASES),
  };
}

export function evidenceFor({ routing = null, outcome = null } = {}) {
  const configurations = outcome?.configurations ?? {};
  const withRuns = configurations[WITH_SKILL]?.runs ?? 0;
  const withoutRuns = configurations[WITHOUT_SKILL]?.runs ?? 0;
  const repeated = outcome?.repeatedEveryCase === true;
  const routingComplete = routing !== null && routing.positiveQueries > 0 && routing.negativeQueries > 0;
  const routingRepeated = routing !== null && routing.queries > 0 && routing.runsPerQuery.min >= MIN_REPEATED_RUNS;
  const dynamic = withRuns > 0 || (routing !== null && routing.queries > 0);
  let level = "E0";
  if (dynamic) {
    level = withoutRuns > 0 && withRuns > 0 && repeated && routingComplete && routingRepeated ? "E2" : "E1";
  }
  let scoreCeiling = EVIDENCE_LEVEL_CEILINGS[level];
  const limits = [];
  if (level === "E0") {
    limits.push("No dynamic evaluation artifact was provided; the ceiling is 59.");
  } else {
    if (withoutRuns === 0 || withRuns === 0) {
      scoreCeiling = Math.min(scoreCeiling, WITHOUT_BASELINE_CEILING);
      limits.push("No with/without baseline for the same cases; the ceiling is 74.");
    }
    if (!repeated) {
      scoreCeiling = Math.min(scoreCeiling, WITHOUT_REPEATS_CEILING);
      limits.push(`Fewer than ${MIN_REPEATED_RUNS} runs per case; the ceiling is 84.`);
    }
    if (!routingComplete) limits.push("Routing evidence lacks positive or negative queries.");
    if (!routingRepeated) limits.push(`Routing evidence has fewer than ${MIN_REPEATED_RUNS} runs per query.`);
  }
  limits.push("E3 is not derived from these artifacts. It needs a maintained regression suite, safety cases, and blinded review.");
  return { level, scoreCeiling, qualityScore: null, limits };
}

export async function evaluateSkillArtifacts({
  evals = null,
  benchmark = null,
  benchmarkDirectory = null,
  trigger = null,
} = {}) {
  const issues = [];
  const cases = evals ? declaredCasesFromEvals(evals) : null;
  if (cases) issues.push(...cases.issues);
  // A directory keeps more than benchmark.json does: the token source and claims.
  const runSource = benchmarkDirectory
    ? await runsFromBenchmarkDirectory(benchmarkDirectory)
    : benchmark
      ? runsFromBenchmark(benchmark)
      : null;
  if (runSource) issues.push(...runSource.issues);
  const routingInput = trigger ? routingFromTriggerResults(trigger) : null;
  if (trigger && !routingInput) issues.push("The trigger results contain neither results nor history.");
  const routing = routingInput
    ? { source: routingInput.source, split: routingInput.split, iteration: routingInput.iteration, ...computeRouting(routingInput) }
    : null;
  if (routingInput) issues.push(...routingInput.issues);
  const outcome = runSource?.runs.length > 0 ? computeOutcome(runSource) : null;
  return {
    kind: SKILL_EVALUATION_KIND,
    schemaVersion: SKILL_EVALUATION_SCHEMA_VERSION,
    skill: {
      name: cases?.skillName ?? runSource?.skillName ?? null,
      executorModel: runSource?.executorModel ?? null,
      benchmarkTimestamp: runSource?.timestamp ?? null,
    },
    inputs: {
      evals: cases !== null,
      runs: runSource?.source ?? null,
      routing: routing?.source ?? null,
    },
    declaredCases: cases ? { count: cases.evals.length, withExpectations: cases.evals.filter((item) => item.expectationCount > 0).length } : null,
    coverage: cases && runSource ? coverageOf(cases, runSource) : null,
    routing,
    outcome,
    evidence: evidenceFor({ routing, outcome }),
    issues: issues.slice(0, MAX_ISSUES),
  };
}

function percent(value) {
  return value === null ? "n/a" : `${(value * 100).toFixed(1)}%`;
}

function expectationLines(list) {
  return list.items.map((item) => `- ${item.text || "(empty assertion)"} (with ${percent(item.withSkillPassRate)}, without ${percent(item.withoutSkillPassRate)})`);
}

export function formatSkillEvaluationMarkdown(evaluation) {
  const lines = [
    "# Skill Evaluation",
    "",
    "Read from eval artifacts only. No model was run, and no quality score is produced.",
    "",
    `- Skill: ${evaluation.skill.name ?? "unknown"}`,
    `- Evidence: ${evaluation.evidence.level}; score ceiling ${evaluation.evidence.scoreCeiling}`,
    `- Inputs: ${evaluation.inputs.evals ? "evals.json" : "no evals.json"}, ${evaluation.inputs.runs ?? "no graded runs"}, ${evaluation.inputs.routing ?? "no routing results"}`,
    "",
    "## Limits",
    "",
    ...evaluation.evidence.limits.map((limit) => `- ${limit}`),
    "",
  ];
  const { routing, outcome, coverage } = evaluation;
  if (routing) {
    lines.push(
      "## Routing (D1)",
      "",
      `- Source: ${routing.source}, ${routing.split} split${routing.iteration === null ? "" : `, iteration ${routing.iteration}`}`,
      `- Queries: ${routing.queries} (${routing.positiveQueries} should trigger, ${routing.negativeQueries} should not)`,
      `- Confusion: TP ${routing.confusion.truePositives}, FP ${routing.confusion.falsePositives}, TN ${routing.confusion.trueNegatives}, FN ${routing.confusion.falseNegatives}`,
      `- Precision ${percent(routing.triggerPrecision)}, recall ${percent(routing.triggerRecall)}, F1 ${routing.triggerF1 === null ? "n/a" : routing.triggerF1.toFixed(3)}`,
      `- Trigger stability ${percent(routing.triggerStability)} over ${routing.repeatedQueries} repeated queries`,
      "",
    );
  }
  if (outcome) {
    lines.push(
      "## Outcome (D2)",
      "",
      "| Configuration | Runs | Cases | Assertion pass rate | Mean run pass rate | Repeatability |",
      "|---|---:|---:|---:|---:|---:|",
      ...Object.entries(outcome.configurations).map(([name, stats]) =>
        `| ${name} | ${stats.runs} | ${stats.evals} | ${percent(stats.assertionPassRate)} | ${percent(stats.meanRunPassRate)} | ${percent(stats.repeatability.rate)} |`),
      "",
    );
    if (outcome.lift.pairedEvals > 0) {
      lines.push(
        `- Paired lift over ${outcome.lift.pairedEvals} cases: ${percent(outcome.lift.absolutePassRateLift)} (${percent(outcome.lift.withoutSkillPassRate)} to ${percent(outcome.lift.withSkillPassRate)})`,
        `- Relative error reduction: ${percent(outcome.lift.relativeErrorReduction)}`,
        `- Cost: tokens ${outcome.cost.tokens.withSkill ?? "n/a"} vs ${outcome.cost.tokens.withoutSkill ?? "n/a"} (basis ${outcome.cost.tokens.basis ?? "unknown"}), seconds ${outcome.cost.timeSeconds.withSkill ?? "n/a"} vs ${outcome.cost.timeSeconds.withoutSkill ?? "n/a"}`,
        "",
      );
    } else {
      lines.push(`- Lift: not available. ${outcome.lift.reason}`, "");
    }
    lines.push("## Assertions", "");
    for (const [title, list] of [
      ["Failing with the skill", outcome.expectations.failingWithSkill],
      ["Regressed with the skill", outcome.expectations.regressed],
      ["Not differentiating", outcome.expectations.nonDifferentiating],
    ]) {
      lines.push(`${title} (${list.count}):`);
      lines.push(...(list.items.length > 0 ? expectationLines(list) : ["- none"]));
      lines.push("");
    }
  }
  if (coverage) {
    const uncovered = (ids) => (ids.length > 0 ? ids.join(", ") : "none");
    lines.push(
      "## Declared Cases",
      "",
      `- Declared: ${coverage.declared}; with with_skill runs: ${coverage.withSkillRuns}; with without_skill runs: ${coverage.withoutSkillRuns}`,
      `- No with_skill run: ${uncovered(coverage.uncoveredWithSkill)}`,
      `- No without_skill run: ${uncovered(coverage.uncoveredWithoutSkill)}`,
      "",
    );
  }
  if (evaluation.issues.length > 0) {
    lines.push("## Issues", "", ...evaluation.issues.map((issue) => `- ${issue}`), "");
  }
  return lines.join("\n");
}

// Resolves the default artifact locations under a skill directory.
export async function resolveSkillArtifacts(skillDirectory) {
  const evalsPath = path.join(skillDirectory, "evals", "evals.json");
  const benchmarks = await subdirectories(path.join(skillDirectory, "benchmarks"));
  // Benchmark directories are named by timestamp, so the last name is latest.
  const latest = benchmarks.length > 0 ? path.join(skillDirectory, "benchmarks", benchmarks[benchmarks.length - 1]) : null;
  const benchmarkPath = latest && await isFile(path.join(latest, "benchmark.json")) ? path.join(latest, "benchmark.json") : null;
  return {
    evals: (await isFile(evalsPath)) ? evalsPath : null,
    benchmark: benchmarkPath,
  };
}
