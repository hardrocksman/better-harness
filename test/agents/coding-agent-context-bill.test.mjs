import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";

import { evaluateAgentAssetSurfaces } from "../../scripts/coding-agent-practices/asset-eval/index.mjs";
import { estimateTokens } from "../../scripts/coding-agent-practices/asset-eval/tokens.mjs";
import { buildContextBill, formatContextBillMarkdown } from "../../scripts/coding-agent-practices/context-bill.mjs";

const script = path.join(process.cwd(), "scripts", "coding-agent-practices", "context-bill.mjs");
const facade = path.join(process.cwd(), "scripts", "better-harness.mjs");

async function writeText(filePath, content) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content);
}

function run(args, env = process.env) {
  return spawnSync(process.execPath, args, { encoding: "utf8", env, timeout: 30_000 });
}

test("token estimate counts Latin text per four characters and CJK text per character", () => {
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens(undefined), 0);
  assert.equal(estimateTokens("abcd"), 1);
  assert.equal(estimateTokens("abcde"), 2);
  assert.equal(estimateTokens("中文"), 2);
  assert.equal(estimateTokens("かな한글"), 4);
  assert.equal(estimateTokens("a中文"), 3);
});

test("context bill sizes passive and conditional context from configured files", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "better-harness-context-bill-"));
  const rulesText = "# Rules\nKeep command output parser-safe in machine modes.\n";
  const alphaDescription = "Ship a bounded release safely.";
  const alphaBody = "\n# Alpha\n\nRun the release checks in order.\n";
  const cjkDescription = "用于发布前的边界验证";
  const cjkBody = "\n按顺序执行检查，失败时停止并报告。\n";
  const reviewerPrompt = "Review the diff and return concise evidence.\n";
  const shipText = "---\ndescription: Ship the project\n---\nRun the release workflow.\n";
  const runbookText = "# Runbook\n\nStep one, then step two.\n";

  try {
    const files = {
      agents: path.join(root, "AGENTS.md"),
      alpha: path.join(root, "skills", "alpha", "SKILL.md"),
      runbook: path.join(root, "skills", "alpha", "references", "runbook.md"),
      beta: path.join(root, "skills", "beta", "SKILL.md"),
      reviewer: path.join(root, "agents", "reviewer.md"),
      ship: path.join(root, "commands", "ship.md"),
      settings: path.join(root, "settings.json"),
      mcp: path.join(root, "mcp.json"),
    };
    await writeText(files.agents, rulesText);
    await writeText(files.alpha, `---\nname: alpha\ndescription: ${alphaDescription}\n---${alphaBody}`);
    await writeText(files.runbook, runbookText);
    await writeText(files.beta, `---\nname: beta\ndescription: ${cjkDescription}\n---${cjkBody}`);
    await writeText(files.reviewer, `---\nname: reviewer\ndescription: Review a change.\n---\n${reviewerPrompt}`);
    await writeText(files.ship, shipText);

    const inventory = { surfaces: [
      {
        type: "rules",
        items: [
          { id: "rule-1", name: "AGENTS.md", filePath: files.agents, relativePath: "AGENTS.md", scope: "project" },
          // A path that escapes its root stays unnamed.
          { id: "rule-2", name: "Foreign.md", filePath: path.join(root, "foreign", "AGENTS.md"), relativePath: "../foreign/AGENTS.md", scope: "inherited" },
        ],
      },
      {
        type: "skills",
        items: [
          { id: "skill-alpha", name: "alpha", filePath: files.alpha, relativePath: "skills/alpha/SKILL.md", scope: "project" },
          { id: "skill-beta", name: "beta", filePath: files.beta, relativePath: path.join("skills", "beta", "SKILL.md"), scope: "project" },
        ],
      },
      { type: "agents", items: [{ id: "agent-reviewer", name: "reviewer", filePath: files.reviewer, relativePath: "agents/reviewer.md", scope: "project" }] },
      { type: "commands", items: [{ id: "command-ship", name: "ship", filePath: files.ship, relativePath: "commands/ship.md", scope: "project" }] },
      {
        type: "hooks",
        // Hooks share one configuration file, so they stay separate items.
        items: [
          { id: "hook-1", name: "hook-1", path: files.settings, step: "PreToolUse" },
          { id: "hook-2", name: "hook-2", path: files.settings, step: "UserPromptSubmit" },
          { id: "hook-3", name: "hook-3", path: files.settings, step: "UserPromptSubmit" },
          { id: "hook-4", name: "hook-4", path: files.settings, step: "SessionStart" },
        ],
      },
      { type: "mcps", items: [{ id: "mcp-docs", name: "docs", path: files.mcp }] },
    ] };

    const bill = await buildContextBill({ inventory, provider: "qoder", turns: 4 });
    const byId = Object.fromEntries(bill.sections.map((entry) => [entry.id, entry]));

    assert.equal(bill.kind, "context-bill");
    assert.equal(bill.schemaVersion, 1);
    assert.equal(bill.evidence, "static-estimate");
    assert.deepEqual(bill.estimator, { latinCharactersPerToken: 4, cjkTokensPerCharacter: 1 });
    assert.deepEqual(bill.sections.map((entry) => `${entry.id}:${entry.load}`), [
      "rules:always",
      "skill-descriptions:listing",
      "agent-descriptions:listing",
      "skill-bodies:conditional",
      "preloaded-skills:delegation",
      "agent-prompts:conditional",
      "commands:conditional",
      "deferred-references:conditional",
    ]);

    // Only the readable rule contributes; the missing foreign file adds nothing.
    assert.deepEqual(byId.rules.items.map((item) => [item.name, item.path, item.tokens]), [
      ["AGENTS.md", "AGENTS.md", estimateTokens(rulesText)],
    ]);
    assert.deepEqual(byId["skill-descriptions"].items.map((item) => [item.name, item.tokens]), [
      ["beta", estimateTokens(`beta ${cjkDescription}`)],
      ["alpha", estimateTokens(`alpha ${alphaDescription}`)],
    ]);
    assert.deepEqual(byId["skill-bodies"].items.map((item) => [item.name, item.tokens]), [
      ["beta", estimateTokens(cjkBody)],
      ["alpha", estimateTokens(alphaBody)],
    ]);
    assert.deepEqual(byId["agent-descriptions"].items.map((item) => item.tokens), [estimateTokens(`reviewer Review a change.`)]);
    assert.deepEqual(byId["agent-prompts"].items.map((item) => item.tokens), [estimateTokens(reviewerPrompt)]);
    assert.deepEqual(byId.commands.items.map((item) => item.tokens), [estimateTokens(shipText)]);
    assert.deepEqual(byId["deferred-references"].items.map((item) => [item.path, item.tokens]), [
      ["skills/alpha/SKILL.md", estimateTokens(runbookText)],
    ]);
    // A native separator in the report path is normalized to the portable form.
    assert.equal(byId["skill-descriptions"].items.find((item) => item.name === "beta").path, "skills/beta/SKILL.md");

    const conditional = ["skill-bodies", "agent-prompts", "commands", "deferred-references"]
      .reduce((sum, id) => sum + byId[id].tokens, 0);
    assert.equal(bill.totals.alwaysLoaded, estimateTokens(rulesText));
    assert.equal(bill.totals.listing, estimateTokens(`alpha ${alphaDescription}`) + estimateTokens(`beta ${cjkDescription}`) + estimateTokens("reviewer Review a change."));
    assert.equal(bill.totals.passive, bill.totals.alwaysLoaded + bill.totals.listing);
    assert.equal(bill.totals.conditional, conditional);
    assert.equal(bill.totals.delegation, 0);
    assert.equal(bill.totals.repeatedPassive, bill.totals.passive * 4);

    assert.deepEqual(bill.cutList.map((item) => item.section), ["rules", "skill-descriptions", "skill-descriptions", "agent-descriptions"]);
    assert.ok(bill.cutList.every((item, index) => index === 0 || bill.cutList[index - 1].tokens >= item.tokens));
    assert.ok(bill.cutList.reduce((sum, item) => sum + item.share, 0) <= 1);
    assert.equal(bill.cutList[0].share, Number((bill.totals.alwaysLoaded / bill.totals.passive).toFixed(4)));

    assert.deepEqual(bill.unmeasured, [
      { id: "hooks", count: 4, perTurn: 2, note: bill.unmeasured[0].note },
      { id: "mcp", count: 1, toolCount: null, note: bill.unmeasured[1].note },
    ]);
    assert.deepEqual(bill.budget, { tokens: null, status: "unchecked" });

    const serialized = JSON.stringify(bill);
    assert.doesNotMatch(serialized, /parser-safe|Run the release checks|按顺序执行/u, "file bodies never reach the output");
    assert.doesNotMatch(serialized, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"), "no absolute path reaches the output");
    assert.doesNotMatch(serialized, /\.\.\//u);

    const markdown = formatContextBillMarkdown(bill);
    assert.match(markdown, new RegExp(`Passive per session: ${bill.totals.passive.toLocaleString("en-US")} tokens`));
    assert.match(markdown, /hooks: 4 \(2 per turn\)/u);
    assert.match(markdown, /mcp: 1\. /u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("context bill drops an opted-out skill description only for Claude Code", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "better-harness-context-bill-optout-"));
  try {
    const manual = path.join(root, "skills", "manual", "SKILL.md");
    await writeText(manual, "---\nname: manual\ndescription: Run only when the user asks.\ndisable-model-invocation: true\n---\nFollow the manual steps.\n");
    const inventory = { surfaces: [{ type: "skills", items: [{ id: "skill-manual", name: "manual", filePath: manual, relativePath: "skills/manual/SKILL.md" }] }] };

    const claude = await buildContextBill({ inventory, provider: "claude" });
    assert.deepEqual(claude.sections.find((entry) => entry.id === "skill-descriptions").items, []);
    assert.deepEqual(claude.sections.find((entry) => entry.id === "skill-bodies").items.map((item) => item.tokens), [estimateTokens("\nFollow the manual steps.\n")]);

    const qoder = await buildContextBill({ inventory, provider: "qoder" });
    assert.deepEqual(qoder.sections.find((entry) => entry.id === "skill-descriptions").items.map((item) => item.tokens), [estimateTokens("manual Run only when the user asks.")]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("context bill models Claude Code's skill listing and preloaded skills", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "better-harness-context-bill-claude-"));
  const description = "Ship a bounded release safely.";
  const whenToUse = "Use when a release is queued.";
  const apiBody = "\n# API conventions\n\nUse REST names and one error envelope.\n";
  const fillers = Array.from({ length: 32 }, (_, index) => `  - filler-${index}`);
  const files = {
    plain: path.join(root, "skills", "plain", "SKILL.md"),
    queued: path.join(root, "skills", "queued", "SKILL.md"),
    long: path.join(root, "skills", "long", "SKILL.md"),
    unnamed: path.join(root, "skills", "unnamed", "SKILL.md"),
    api: path.join(root, "skills", "api-conventions", "SKILL.md"),
    manual: path.join(root, "skills", "manual", "SKILL.md"),
    reviewer: path.join(root, "agents", "reviewer.md"),
    auditor: path.join(root, "agents", "auditor.md"),
    early: path.join(root, "agents", "early.md"),
    late: path.join(root, "agents", "late.md"),
    scout: path.join(root, "agents", "scout.md"),
  };
  const skill = (id, file) => ({ id: `skill-${id}`, name: id, filePath: file, relativePath: path.relative(root, file) });
  const agent = (id) => ({ id: `agent-${id}`, name: id, filePath: files[id], relativePath: path.join("agents", `${id}.md`) });

  try {
    await writeText(files.plain, `---\nname: plain\ndescription: ${description}\n---\nRun the checks.\n`);
    await writeText(files.queued, `---\nname: queued\ndescription: ${description}\nwhen_to_use: ${whenToUse}\n---\nRun the checks.\n`);
    await writeText(files.long, `---\nname: long\ndescription: ${"a".repeat(2_000)}\n---\nRun the checks.\n`);
    await writeText(files.unnamed, "---\nname: unnamed\n---\n\nFollow the deploy runbook.\n");
    await writeText(files.api, `---\nname: api-conventions\ndescription: API conventions\n---${apiBody}`);
    await writeText(files.manual, `---\nname: manual\ndescription: Run only when asked.\ndisable-model-invocation: true\n---\nFollow the manual steps.\n`);
    // A block list on CRLF lines with a quoted and a repeated name, and a flow list.
    await writeText(files.reviewer, ["---", "name: reviewer", "description: Reviews a change.", "skills:", '  - "api-conventions"', "  - manual", "  - api-conventions", "---", "Review it.", ""].join("\r\n"));
    await writeText(files.auditor, "---\nname: auditor\ndescription: Audits a release.\nskills: [api-conventions, manual]\n---\nAudit it.\n");
    await writeText(files.early, `---\nname: early\ndescription: Preloads early.\nskills:\n  - api-conventions\n${fillers.join("\n")}\n---\nStart.\n`);
    // The 33rd distinct name is past Claude Code's preload limit.
    await writeText(files.late, `---\nname: late\ndescription: Preloads late.\nskills:\n${fillers.join("\n")}\n  - api-conventions\n---\nStart.\n`);
    // A plain string is not a list.
    await writeText(files.scout, "---\nname: scout\ndescription: Names one skill.\nskills: api-conventions\n---\nLook.\n");

    const inventory = { surfaces: [
      { type: "skills", items: [skill("plain", files.plain), skill("queued", files.queued), skill("long", files.long), skill("unnamed", files.unnamed), skill("api-conventions", files.api), skill("manual", files.manual)] },
      { type: "agents", items: [agent("reviewer"), agent("auditor"), agent("early"), agent("late"), agent("scout")] },
    ] };

    const claude = await buildContextBill({ inventory, provider: "claude" });
    const byId = Object.fromEntries(claude.sections.map((entry) => [entry.id, entry]));
    const listing = Object.fromEntries(byId["skill-descriptions"].items.map((item) => [item.name, item.tokens]));
    assert.equal(listing.plain, estimateTokens(`plain ${description}`));
    // when_to_use is appended to the listing text, and the combined text is cut at 1,536 characters.
    assert.equal(listing.queued, estimateTokens(`queued ${description} ${whenToUse}`));
    assert.equal(listing.long, estimateTokens(`long ${"a".repeat(1_536)}`));
    // A skill with no description is listed by its first body line.
    assert.equal(listing.unnamed, estimateTokens("unnamed Follow the deploy runbook."));
    assert.equal(listing.manual, undefined);

    // Only a skill named in a Custom Agent's list, within the first 32 names, and not opted out is preloaded.
    assert.deepEqual(byId["preloaded-skills"].items.map((item) => [item.name, item.path, item.agents, item.tokens]), [
      ["api-conventions", "skills/api-conventions/SKILL.md", ["reviewer", "auditor", "early"], estimateTokens(apiBody)],
    ]);
    assert.deepEqual(byId["skill-bodies"].items.map((item) => item.name).sort(), ["long", "manual", "plain", "queued", "unnamed"]);
    assert.equal(claude.totals.delegation, estimateTokens(apiBody));
    // Each configured text is counted exactly once.
    const total = claude.sections.reduce((sum, entry) => sum + entry.tokens, 0);
    assert.equal(total, claude.totals.passive + claude.totals.conditional + claude.totals.delegation);
    assert.ok(claude.assumptions.some((entry) => entry.includes("1,536")));
    assert.match(formatContextBillMarkdown(claude), new RegExp(`Loaded on delegation: ${estimateTokens(apiBody).toLocaleString("en-US")} tokens`));
    assert.doesNotMatch(JSON.stringify(claude), /error envelope|Follow the manual steps/u, "file bodies never reach the output");

    // Another provider keeps the plain description and counts every skill body as loaded on invoke.
    const qoder = await buildContextBill({ inventory, provider: "qoder" });
    const qoderById = Object.fromEntries(qoder.sections.map((entry) => [entry.id, entry]));
    const qoderListing = Object.fromEntries(qoderById["skill-descriptions"].items.map((item) => [item.name, item.tokens]));
    assert.equal(qoderListing.queued, estimateTokens(`queued ${description}`));
    assert.ok(qoderListing.long > listing.long);
    assert.equal(qoderListing.unnamed, undefined);
    assert.equal(qoderListing.manual, estimateTokens("manual Run only when asked."));
    assert.deepEqual(qoderById["preloaded-skills"].items, []);
    assert.ok(qoderById["skill-bodies"].items.some((item) => item.name === "api-conventions" && item.agents === undefined));
    assert.equal(qoder.totals.delegation, 0);
    assert.ok(qoder.assumptions.every((entry) => !entry.includes("Claude Code")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("context bill reports an empty harness as zero without errors", async () => {
  const bill = await buildContextBill({ inventory: { surfaces: [] }, provider: "qoder" });
  assert.deepEqual(bill.totals, { alwaysLoaded: 0, listing: 0, passive: 0, conditional: 0, delegation: 0, repeatedPassive: 0 });
  assert.deepEqual(bill.cutList, []);
  assert.ok(bill.sections.every((entry) => entry.count === 0 && entry.tokens === 0));
  assert.match(formatContextBillMarkdown(bill), /\| none \| none \| 0 \| 0% \|/u);
});

test("context bill validates options and checks only against a declared budget", async () => {
  const inventory = { surfaces: [{ type: "rules", items: [] }] };
  await assert.rejects(buildContextBill({ inventory, turns: 0 }), /--turns must be an integer/u);
  await assert.rejects(buildContextBill({ inventory, turns: Number.NaN }), /--turns must be an integer/u);
  await assert.rejects(buildContextBill({ inventory, passiveBudget: -5 }), /--passive-budget must be a positive integer/u);
  await assert.rejects(buildContextBill({ inventory, check: true }), /--check needs --passive-budget/u);

  const passive = (await buildContextBill({ inventory, check: true, passiveBudget: 1 })).budget;
  assert.deepEqual(passive, { tokens: 1, status: "within-budget" });
});

test("asset budget checks and the context bill share one token estimate", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "better-harness-context-bill-shared-"));
  const cjkBody = "\n按顺序执行检查，失败时停止并报告。\n";
  const runbook = "# 运行手册\n\n先执行第一步，再执行第二步。\n";
  try {
    const skill = path.join(root, "skills", "beta", "SKILL.md");
    const skillText = `---\nname: beta\ndescription: 用于发布前的边界验证\n---${cjkBody}`;
    await writeText(skill, skillText);
    await writeText(path.join(root, "skills", "beta", "references", "runbook.md"), runbook);
    const inventory = { surfaces: [{ type: "skills", items: [{ id: "skill-beta", name: "beta", filePath: skill, relativePath: "skills/beta/SKILL.md" }] }] };

    const evaluations = await evaluateAgentAssetSurfaces({ coverageRows: [{ surface: "Skills", count: 1 }], inventory });
    const bill = await buildContextBill({ inventory, provider: "qoder" });
    const metrics = evaluations.find((row) => row.surface === "Skills").evaluation.metrics;

    // Deferred references are the same quantity in both places.
    assert.equal(metrics.find((metric) => metric.id === "max-deferred-tokens").value, estimateTokens(runbook));
    assert.equal(bill.sections.find((entry) => entry.id === "deferred-references").items[0].tokens, estimateTokens(runbook));
    // The invoke cost counts the whole file; the bill lists the body on its own.
    assert.equal(metrics.find((metric) => metric.id === "max-invoke-tokens").value, estimateTokens(skillText));
    assert.equal(bill.sections.find((entry) => entry.id === "skill-bodies").items[0].tokens, estimateTokens(cjkBody));
    // The old characters-divided-by-four estimate would have reported a fraction of this.
    assert.ok(estimateTokens(cjkBody) > Math.ceil(cjkBody.length / 4) * 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("context bill CLI emits JSON and markdown, honors budgets, and returns help before validation", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "better-harness-context-bill-cli-"));
  const workspace = path.join(root, "workspace", "demo");
  const qoderHome = path.join(root, ".qoder");
  const sharedCache = path.join(root, "SharedClientCache", "cache");
  try {
    await writeText(path.join(workspace, "AGENTS.md"), "# Project Agent Rules\n");
    await writeText(path.join(workspace, ".agents", "skills", "mirror", "SKILL.md"), "---\nname: mirror\ndescription: mirrored\n---\nMirror a skill.\n");
    const env = { ...process.env, HOME: root, USERPROFILE: root };
    const base = [
      facade,
      "coding-agent-practices",
      "context-bill",
      "qoder",
      "--workspace",
      workspace,
      "--qoder-home",
      qoderHome,
      "--shared-cache",
      sharedCache,
    ];

    const json = run([...base, "--turns", "3", "--json"], env);
    assert.equal(json.status, 0, json.stderr);
    const bill = JSON.parse(json.stdout);
    assert.equal(bill.provider, "qoder");
    assert.equal(bill.turns, 3);
    assert.equal(bill.sections.find((entry) => entry.id === "rules").tokens, estimateTokens("# Project Agent Rules\n"));
    assert.doesNotMatch(json.stdout, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));

    const markdown = run([...base, "--format", "markdown"], env);
    assert.equal(markdown.status, 0, markdown.stderr);
    assert.match(markdown.stdout, new RegExp(`Passive per session: ${bill.totals.passive.toLocaleString("en-US")} tokens`));
    assert.match(markdown.stdout, /Loaded on delegation: 0 tokens/u);

    const over = run([...base, "--check", "--passive-budget", "1"], env);
    assert.equal(over.status, 1, over.stderr);
    assert.equal(JSON.parse(over.stdout).budget.status, "over-budget");

    const within = run([...base, "--check", "--passive-budget", "100000"], env);
    assert.equal(within.status, 0, within.stderr);
    assert.equal(JSON.parse(within.stdout).budget.status, "within-budget");

    const unchecked = run([...base, "--check"], env);
    assert.equal(unchecked.status, 1);
    assert.match(unchecked.stderr, /--check needs --passive-budget/u);

    // Help answers before options are validated or any host configuration is read.
    const help = run([script, "--help", "--turns", "0"], { ...env, HOME: path.join(root, "absent-home") });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /Usage: better-harness coding-agent-practices context-bill/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
