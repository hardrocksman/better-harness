#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseArgs } from "../session-analysis/index.mjs";
import {
  evaluateSkillArtifacts,
  formatSkillEvaluationMarkdown,
  resolveSkillArtifacts,
} from "./index.mjs";

const USAGE = `Usage: better-harness skill-eval [options]

Read eval artifacts and compute routing and outcome metrics with the evidence
ceiling from Skill Quality Review. Read-only: no model runs and no quality
score is produced. Accepts the evals.json, benchmark.json, and grading.json
layouts that skill-creator writes and that skill-up declares compatible.

Options:
  --skill <dir>           Resolve evals/evals.json and the latest
                          benchmarks/*/benchmark.json under the Skill directory
  --evals <file>          evals.json
  --benchmark <file>      benchmark.json
  --benchmark-dir <dir>   eval-N/<configuration>/run-K/grading.json layout
  --trigger <file>        Trigger results from run_eval.py or run_loop.py
  --format <json|markdown>  Output format (default: json)
  --json                  Emit JSON
  -h, --help              Print this help
`;

async function readJsonOption(filePath, label) {
  const name = path.basename(filePath);
  let content;
  try {
    content = await readFile(filePath, "utf8");
  } catch {
    throw new Error(`${label} cannot be read: ${name}`);
  }
  try {
    return JSON.parse(content);
  } catch {
    throw new Error(`${label} is not valid JSON: ${name}`);
  }
}

export async function runCli(argv) {
  if (argv.includes("-h") || argv.includes("--help")) {
    process.stdout.write(USAGE);
    return 0;
  }
  const { options } = parseArgs(argv);
  const resolved = options.skill ? await resolveSkillArtifacts(path.resolve(options.skill)) : { evals: null, benchmark: null };
  const evalsPath = options.evals ? path.resolve(options.evals) : resolved.evals;
  const benchmarkPath = options.benchmark ? path.resolve(options.benchmark) : resolved.benchmark;
  const benchmarkDirectory = options["benchmark-dir"] ? path.resolve(options["benchmark-dir"]) : null;
  if (!evalsPath && !benchmarkPath && !benchmarkDirectory && !options.trigger) {
    throw new Error("No eval artifact was given. Pass --skill <dir>, --evals, --benchmark, --benchmark-dir, or --trigger.");
  }
  const evaluation = await evaluateSkillArtifacts({
    evals: evalsPath ? await readJsonOption(evalsPath, "evals.json") : null,
    benchmark: benchmarkPath ? await readJsonOption(benchmarkPath, "benchmark.json") : null,
    benchmarkDirectory,
    trigger: options.trigger ? await readJsonOption(path.resolve(options.trigger), "trigger results") : null,
  });
  const format = options.json ? "json" : options.format ?? "json";
  if (format === "markdown") process.stdout.write(formatSkillEvaluationMarkdown(evaluation));
  else if (format === "json") process.stdout.write(`${JSON.stringify(evaluation)}\n`);
  else throw new Error(`Unsupported format: ${format}. Supported formats: json, markdown.`);
  return 0;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  runCli(process.argv.slice(2)).then((exitCode) => {
    process.exitCode = exitCode;
  }).catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
