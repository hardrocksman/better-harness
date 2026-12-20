import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";

import {
  contextBillReportFact,
  contextBillReportFactForWorkspace,
} from "../../scripts/coding-agent-practices/context-bill.mjs";
import { analyzeHarnessEvidence } from "../../scripts/harness-analysis/report-run.mjs";
import { createHarnessReportSource } from "../../scripts/harness-analysis/report-source.mjs";
import {
  projectTaskLoopReportFacts,
  taskLoopCanvasFromSummaryFacts,
  validateCompactTaskLoopFindings,
} from "../../scripts/harness-analysis/task-loop-report.mjs";
import { renderHtml } from "../../scripts/harness-analysis/renderers/html.mjs";
import { renderMarkdown } from "../../scripts/harness-analysis/renderers/markdown.mjs";
import { buildObservationManifest } from "../../scripts/session-analysis/observation-manifest.mjs";

async function writeText(filePath, content) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content);
}

async function workspaceWithAssets() {
  const root = await mkdtemp(path.join(os.tmpdir(), "better-harness-bill-report-"));
  await writeText(path.join(root, "AGENTS.md"), "# Rules\nKeep reports bounded.\n");
  await writeText(path.join(root, ".claude", "skills", "api-conventions", "SKILL.md"),
    "---\nname: api-conventions\ndescription: API conventions.\nwhen_to_use: Use when writing an endpoint.\n---\n# API conventions\n\nUse REST names.\n");
  await writeText(path.join(root, ".claude", "agents", "reviewer.md"),
    "---\nname: reviewer\ndescription: Reviews a change.\nskills:\n  - api-conventions\n---\nReview the diff.\n");
  return root;
}

function reportFactFixture(overrides = {}) {
  return {
    kind: "context-bill",
    schemaVersion: 1,
    provider: "qoder",
    evidence: "static-estimate",
    turns: 10,
    totals: {
      alwaysLoaded: 100,
      listing: 40,
      passive: 140,
      conditional: 60,
      delegation: 0,
      repeatedPassive: 1400,
    },
    unmeasured: [
      { id: "hooks", count: 2, perTurn: 1, note: "Hook output can add context." },
      { id: "mcp", count: 1, toolCount: null, note: "Tool definitions load when a server connects." },
    ],
    assumptions: ["Rules load in every session."],
    cutList: [
      { section: "rules", name: "AGENTS.md", path: "AGENTS.md", tokens: 100, share: 0.7143 },
    ],
    ...overrides,
  };
}

function observationManifest(workspace, eligibleCount = 1) {
  return buildObservationManifest({
    scope: { platform: "qoder", workspace },
    eligibleCount,
    analyzedCount: eligibleCount,
    selectionStrategy: "all-eligible",
    adapterVersion: "fixture-v2",
  });
}

test("the report fact embeds a bounded subset and disappears on an empty workspace", async () => {
  const root = await workspaceWithAssets();
  try {
    const fact = await contextBillReportFactForWorkspace({ workspace: root, provider: "claude" });
    assert.ok(fact, "a workspace with rules and skills yields a fact");
    assert.equal(fact.kind, "context-bill");
    assert.equal(fact.schemaVersion, 1);
    assert.equal(fact.provider, "claude");
    assert.equal(fact.evidence, "static-estimate");
    assert.equal(fact.turns, 10);
    assert.equal(fact.totals.passive, fact.totals.alwaysLoaded + fact.totals.listing);
    assert.ok(fact.totals.passive > 0);
    // The preloading agent moves the skill body out of invoke into delegation;
    // the agent's own prompt stays on invoke.
    assert.ok(fact.totals.delegation > 0);
    assert.ok(fact.totals.conditional > 0 && fact.totals.conditional !== fact.totals.delegation);
    assert.ok(fact.totals.repeatedPassive === fact.totals.passive * 10);
    assert.ok(Array.isArray(fact.unmeasured) && fact.unmeasured.length === 2);
    assert.ok(fact.assumptions.length > 0 && fact.assumptions.every((entry) => typeof entry === "string"));
    assert.ok(fact.cutList.length <= 10);
    for (const item of fact.cutList) {
      assert.ok(item.tokens <= fact.totals.passive);
      assert.ok(item.share >= 0 && item.share <= 1);
      assert.doesNotMatch(item.path ?? "", /^(?:[A-Za-z]:[\\/]|\/|\\\\)/u);
    }
    const serialized = JSON.stringify(fact);
    assert.doesNotMatch(serialized, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"), "no absolute path reaches the fact");
    assert.doesNotMatch(serialized, /REST names|Reviews the diff/u, "file bodies never reach the fact");

    const empty = await mkdtemp(path.join(os.tmpdir(), "better-harness-bill-empty-"));
    try {
      assert.equal(await contextBillReportFactForWorkspace({ workspace: empty, provider: "qoder" }), null);
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the direct fact projection drops a zero bill but keeps a populated one", () => {
  assert.equal(contextBillReportFact({ totals: { alwaysLoaded: 0, listing: 0, passive: 0, conditional: 0, delegation: 0, repeatedPassive: 0 } }), null);
  assert.equal(contextBillReportFact(null), null);
  const fact = contextBillReportFact({
    provider: "qoder",
    evidence: "static-estimate",
    turns: 5,
    totals: { alwaysLoaded: 4, listing: 0, passive: 4, conditional: 0, delegation: 0, repeatedPassive: 20 },
    unmeasured: [],
    assumptions: [],
    cutList: [],
  });
  assert.equal(fact.totals.passive, 4);
  assert.equal(fact.turns, 5);
  assert.deepEqual(fact.cutList, []);
});

test("analyze embeds the bill as a summary fact only when assets are countable", async () => {
  const root = await workspaceWithAssets();
  const empty = await mkdtemp(path.join(os.tmpdir(), "better-harness-bill-analyze-"));
  try {
    const source = () => createHarnessReportSource({ manifest: observationManifest(root) });
    const result = await analyzeHarnessEvidence({
      workspace: root,
      platform: "qoder",
      format: "json",
      sourceInput: source(),
    });
    assert.equal(result.summaryFacts.contextBill.kind, "context-bill");
    assert.equal(result.summaryFacts.contextBill.provider, "qoder");
    assert.equal(result.summaryFacts.contextBill.totals.passive, result.summaryFacts.contextBill.totals.alwaysLoaded + result.summaryFacts.contextBill.totals.listing);
    assert.ok(result.summaryFacts.contextBill.totals.passive > 0);

    const emptyResult = await analyzeHarnessEvidence({
      workspace: empty,
      platform: "qoder",
      format: "json",
      sourceInput: createHarnessReportSource({ manifest: observationManifest(empty) }),
    });
    assert.equal(emptyResult.summaryFacts.contextBill, undefined);
    const emptyFact = await contextBillReportFactForWorkspace({ workspace: empty, provider: "qoder" });
    assert.equal(emptyFact, null);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(empty, { recursive: true, force: true });
  }
});

test("projected facts carry the bill into canvas and keep it absent without one", () => {
  const fact = reportFactFixture();
  // An eligible count of zero skips the usage-fact requirement that pairs with
  // a nonzero session population, keeping this fixture about the bill alone.
  const source = createHarnessReportSource({
    manifest: observationManifest("/workspace/bill-fixture", 0),
    sessionEvents: { contextBill: fact },
  });
  const summaryFacts = projectTaskLoopReportFacts(source);
  assert.deepEqual(summaryFacts.contextBill, fact);
  const canvas = taskLoopCanvasFromSummaryFacts(summaryFacts);
  assert.deepEqual(canvas.summary.contextBill, fact);

  const withoutBill = projectTaskLoopReportFacts(createHarnessReportSource({
    manifest: observationManifest("/workspace/bill-fixture", 0),
  }));
  assert.equal(withoutBill.contextBill, undefined);
  assert.equal(taskLoopCanvasFromSummaryFacts(withoutBill).summary.contextBill, undefined);
});

test("malformed context bills are rejected with named reasons", () => {
  const rejects = (fact, expected) => {
    assert.throws(
      () => taskLoopCanvasFromSummaryFacts({
        evidenceMode: "session-limited",
        evidenceBoundary: {},
        semanticFacets: [],
        learningCapture: {},
        contextBill: fact,
      }),
      (error) => error.code === "INVALID_REPORT_FACTS" && error.message.includes(expected),
      `expected rejection: ${expected}`,
    );
  };
  rejects({ ...reportFactFixture(), mysteryFact: 1 }, "unsupported field: mysteryFact");
  rejects({ ...reportFactFixture(), kind: "other" }, "kind must be context-bill");
  rejects({ ...reportFactFixture(), schemaVersion: 2 }, "schemaVersion must be 1");
  rejects({ ...reportFactFixture(), evidence: "observed" }, "evidence must be static-estimate");
  rejects({ ...reportFactFixture(), turns: 0 }, "turns must be an integer from 1 to 100000");
  rejects({ ...reportFactFixture(), totals: { ...reportFactFixture().totals, passive: 99 } }, "passive must equal alwaysLoaded + listing");
  rejects({ ...reportFactFixture(), unmeasured: [{ id: "hooks", count: -1, note: "x" }] }, "count must be a non-negative integer");
  rejects({ ...reportFactFixture(), assumptions: [""] }, "assumptions must be an array of non-empty strings");
  rejects({ ...reportFactFixture(), cutList: Array.from({ length: 11 }, (_, index) => ({ section: "rules", name: `n${index}`, tokens: 1, share: 0 })) }, "at most 10 rows");
  rejects({ ...reportFactFixture(), cutList: [{ section: "rules", name: "AGENTS.md", tokens: 999, share: 0.5 }] }, "tokens must not exceed totals.passive");
  rejects({ ...reportFactFixture(), cutList: [{ section: "rules", name: "AGENTS.md", tokens: 10, share: 1.5 }] }, "share must be a number from 0 to 1");
  rejects({ ...reportFactFixture(), cutList: [{ section: "rules", name: "AGENTS.md", tokens: 10, share: 0.5, path: "/etc/passwd" }] }, "path must stay root-relative");
  rejects({ ...reportFactFixture(), cutList: [{ section: "rules", name: "AGENTS.md", tokens: 10, share: 0.5, path: "../outside.md" }] }, "path must stay root-relative");
  // A well-formed fact passes.
  taskLoopCanvasFromSummaryFacts({
    evidenceMode: "session-limited",
    evidenceBoundary: {},
    semanticFacets: [],
    learningCapture: {},
    contextBill: reportFactFixture(),
  });
});

test("the findings summary allows the context bill field and rejects unknown ones", () => {
  const errorsFor = (summaryExtra) => validateCompactTaskLoopFindings({
    summary: { contextBill: reportFactFixture(), ...summaryExtra },
    findings: [],
  });
  assert.ok(!errorsFor({}).some((error) => error.includes("unsupported field: contextBill")), "contextBill is an allowed summary field");
  assert.ok(errorsFor({ mysteryFact: 1 }).some((error) => error.includes("unsupported field: mysteryFact")));
  assert.ok(!errorsFor({ contextBill: { ...reportFactFixture(), cutList: [{ section: "rules", name: "x", tokens: 9999, share: 0 }] } })
    .some((error) => error.includes("unsupported field")), "a malformed bill still fails on its own terms");
  assert.ok(errorsFor({ contextBill: { ...reportFactFixture(), cutList: [{ section: "rules", name: "x", tokens: 9999, share: 0 }] } })
    .some((error) => error.includes("tokens must not exceed totals.passive")));
});

test("markdown and html render the bill beside usage evidence only when supplied", () => {
  const fact = reportFactFixture();
  const taskLoopSummary = (extra = {}) => ({
    modelId: "agent-work-loop-v4",
    locale: "en",
    projectName: "Demo",
    reportContractVersion: 26,
    overview: "Demo overview.",
    dimensions: [{ id: "context", label: "Context", findingRefs: [] }],
    ...extra,
  });

  const withBill = renderMarkdown({
    summary: taskLoopSummary({ contextBill: fact }),
    findings: [],
  });
  assert.match(withBill, /## Context Bill/u);
  assert.match(withBill, /Static estimate from configured files/u);
  assert.match(withBill, /AGENTS\.md \(rules\): 100 tokens · 71\.4%/u);
  assert.match(withBill, /`AGENTS\.md`/u);
  assert.match(withBill, /Not measured: hooks × 2/u);

  const withUnmeasured = renderMarkdown({
    summary: taskLoopSummary({
      contextBill: { ...fact, unmeasured: [{ id: "hooks", count: 2, note: "Hook output can add context." }] },
    }),
    findings: [],
  });
  assert.match(withUnmeasured, /Not measured: hooks × 2/u);

  const withoutBill = renderMarkdown({ summary: taskLoopSummary(), findings: [] });
  assert.doesNotMatch(withoutBill, /## Context Bill/u);

  const htmlWithBill = renderHtml({
    language: "en",
    target: { name: "demo" },
    summary: taskLoopSummary({ contextBill: fact }),
    findings: [],
  });
  assert.match(htmlWithBill, /data-context-bill/u);
  assert.match(htmlWithBill, /Static estimate from configured files/u);
  assert.match(htmlWithBill, /Loaded on delegation/u);
  assert.match(htmlWithBill, new RegExp(fact.provider, "u"));

  const htmlWithoutBill = renderHtml({
    language: "en",
    target: { name: "demo" },
    summary: taskLoopSummary(),
    findings: [],
  });
  assert.doesNotMatch(htmlWithoutBill, /data-context-bill/u);
});
