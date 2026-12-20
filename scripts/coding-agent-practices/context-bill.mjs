#!/usr/bin/env node

import { stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseFrontmatter } from "../agent-customize/core/items.mjs";
import { HOST_CAPABILITIES, hostIdsFor, hostPipeList } from "../host-support/index.mjs";
import { parseArgs } from "../session-analysis/index.mjs";
import { estimateTokens, markdownTokens, readBoundedText, TOKEN_ESTIMATOR } from "./asset-eval/tokens.mjs";
import { collectProviderInventory } from "./inventory.mjs";

export const CONTEXT_BILL_KIND = "context-bill";
export const CONTEXT_BILL_SCHEMA_VERSION = 1;
const MAX_ITEMS_PER_SECTION = 200;
const MAX_CUT_LIST = 10;
const DEFAULT_TURNS = 10;
const MAX_TURNS = 100_000;
const ASSET_PRACTICE_HOSTS = hostIdsFor(HOST_CAPABILITIES.ASSET_PRACTICES);

// How each group of configured text reaches the model.
//   always      loaded in every session
//   listing     listed in every session; the body loads on invoke
//   conditional loaded only on invoke or on a follow-up read
//   delegation  loaded in full whenever a Custom Agent that names it starts
const SECTIONS = Object.freeze([
  { id: "rules", label: "Rules", load: "always" },
  { id: "skill-descriptions", label: "Skill descriptions", load: "listing" },
  { id: "agent-descriptions", label: "Custom Agent descriptions", load: "listing" },
  { id: "skill-bodies", label: "Skill bodies", load: "conditional" },
  { id: "preloaded-skills", label: "Skills preloaded by Custom Agents", load: "delegation" },
  { id: "agent-prompts", label: "Custom Agent prompts", load: "conditional" },
  { id: "commands", label: "Commands", load: "conditional" },
  { id: "deferred-references", label: "Skill deferred references", load: "conditional" },
]);
const PASSIVE_LOADS = new Set(["always", "listing"]);
// Hooks and MCP servers share one configuration file, so they are identified by
// their own id rather than by the file they come from.
const SHARED_FILE_TYPES = new Set(["hooks", "mcps"]);
// Claude Code leaves a skill out of its context listing when this frontmatter
// field is true, and cannot preload that skill into a Custom Agent. The field
// is Claude Code's own.
const CLAUDE_INVOCATION_OPT_OUT = "disable-model-invocation";
// Claude Code lists a skill's description and when_to_use as one text and cuts
// that text at this many characters.
const CLAUDE_LISTING_LIMIT = 1_536;
// Claude Code injects the full text of the skills a Custom Agent names in its
// `skills` list, up to this many distinct names per agent.
const CLAUDE_PRELOADED_SKILL_LIMIT = 32;
// A UserPromptSubmit hook runs on every prompt, so anything it injects repeats
// every turn.
const PER_TURN_HOOK_EVENT = "userpromptsubmit";

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u;

function rows(value) {
  return Array.isArray(value) ? value.filter(Boolean) : [];
}

function label(value, limit = 120) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, limit);
}

function splitFrontmatter(content) {
  const match = content.match(FRONTMATTER);
  return match
    ? { metadata: parseFrontmatter(content), body: content.slice(match[0].length), frontmatter: match[1] }
    : { metadata: {}, body: content, frontmatter: "" };
}

// A frontmatter list, written as "- item" lines under the key or as a flow
// sequence. Any other value is not a list and yields no items.
function frontmatterList(source, key) {
  const lines = String(source ?? "").split(/\r?\n/u);
  const keyLine = new RegExp(`^${key}:[ \\t]*(.*)$`, "u");
  const start = lines.findIndex((line) => keyLine.test(line));
  if (start < 0) return [];
  const inline = lines[start].match(keyLine)[1].trim();
  if (inline.startsWith("[")) return inline.replace(/^\[|\]$/gu, "").split(",").map(listItem).filter(Boolean);
  if (inline && !inline.startsWith("#")) return [];
  const items = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const item = lines[index].match(/^[ \t]+-[ \t]+(.+)$/u);
    if (!item) break;
    items.push(listItem(item[1]));
  }
  return items.filter(Boolean);
}

function listItem(value) {
  return value.trim().replace(/[ \t]+#.*$/u, "").trim().replace(/^["']|["']$/gu, "");
}

// The text a session lists for a skill or a Custom Agent.
function listedText(entry, metadata, body, provider, type) {
  const description = label(metadata.description, 10_000);
  if (provider !== "claude" || type !== "skills") return description ? `${entry.name} ${description}` : "";
  // Claude Code appends when_to_use to the description and cuts the combined
  // text. A skill with no description is listed by its first body line.
  const text = [
    description || label(body.match(/^[ \t]*(\S.*)$/mu)?.[1], CLAUDE_LISTING_LIMIT),
    label(metadata.when_to_use, 10_000),
  ]
    .filter(Boolean)
    .join(" ")
    .slice(0, CLAUDE_LISTING_LIMIT);
  return text ? `${entry.name} ${text}` : "";
}

// Claude Code preloads the first 32 distinct names in each Custom Agent's
// `skills` list. Map each of those skill names to the agents that preload it.
function skillPreloaders(preloadLists) {
  const preloaders = new Map();
  for (const { agent, skills } of preloadLists) {
    const names = [...new Set(skills.map((skill) => skill.toLowerCase()))];
    for (const name of names.slice(0, CLAUDE_PRELOADED_SKILL_LIMIT)) {
      preloaders.set(name, [...(preloaders.get(name) ?? []), agent]);
    }
  }
  return preloaders;
}

// A report path is workspace- or home-relative. A path that escapes its root
// stays unnamed rather than leading out of the workspace.
function reportPath(item) {
  const relative = label(item?.relativePath, 400).split(path.sep).join("/");
  return relative && !path.isAbsolute(relative) && !relative.startsWith("../") && relative !== ".."
    ? relative
    : undefined;
}

function itemsOfType(inventory, type) {
  const seen = new Set();
  const items = [];
  for (const surface of rows(inventory?.surfaces)) {
    if (surface?.type !== type) continue;
    for (const item of rows(surface.items)) {
      const filePath = item.path ?? item.filePath;
      const key = SHARED_FILE_TYPES.has(type)
        ? item.id ?? `${filePath}:${item.name}`
        : filePath ?? item.id ?? item.name;
      if (!key || seen.has(key)) continue;
      seen.add(key);
      items.push({ ...item, filePath });
    }
  }
  return items;
}

function itemEntry(item) {
  return {
    name: label(item.displayName ?? item.name),
    path: reportPath(item),
    scope: item.scope,
  };
}

async function ruleItems(inventory) {
  const items = [];
  for (const item of itemsOfType(inventory, "rules")) {
    if (!item.filePath) continue;
    const metadata = await stat(item.filePath).catch(() => null);
    if (!metadata) continue;
    const tokens = metadata.isDirectory()
      ? await markdownTokens(item.filePath)
      : estimateTokens(await readBoundedText(item.filePath));
    items.push({ ...itemEntry(item), tokens });
  }
  return items;
}

async function profiledMarkdownItems(inventory, type, provider, preloaders = new Map()) {
  const listed = [];
  const bodies = [];
  const preloaded = [];
  const preloadLists = [];
  for (const item of itemsOfType(inventory, type)) {
    if (!item.filePath) continue;
    const content = await readBoundedText(item.filePath);
    if (!content) continue;
    const { metadata, body, frontmatter } = splitFrontmatter(content);
    const entry = itemEntry(item);
    if (type === "agents" && provider === "claude") {
      preloadLists.push({ agent: entry.name, skills: frontmatterList(frontmatter, "skills") });
    }
    const optedOut = provider === "claude"
      && type === "skills"
      && String(metadata[CLAUDE_INVOCATION_OPT_OUT]).trim().toLowerCase() === "true";
    const text = listedText(entry, metadata, body, provider, type);
    if (text && !optedOut) listed.push({ ...entry, tokens: estimateTokens(text) });
    const bodyTokens = estimateTokens(body);
    if (bodyTokens === 0) continue;
    // A skill is matched to a Custom Agent's `skills` list by its frontmatter
    // name or by its directory name.
    const skillNames = new Set(
      [entry.name, metadata.name, path.basename(path.dirname(item.filePath))]
        .map((name) => String(name ?? "").trim().toLowerCase())
        .filter(Boolean),
    );
    const agents = type === "skills" && !optedOut
      ? [...new Set([...skillNames].flatMap((name) => preloaders.get(name) ?? []))]
      : [];
    if (agents.length > 0) preloaded.push({ ...entry, tokens: bodyTokens, agents });
    else bodies.push({ ...entry, tokens: bodyTokens });
  }
  return { listed, bodies, preloaded, preloadLists };
}

async function commandItems(inventory) {
  const items = [];
  for (const item of itemsOfType(inventory, "commands")) {
    if (!item.filePath) continue;
    const tokens = estimateTokens(await readBoundedText(item.filePath));
    if (tokens > 0) items.push({ ...itemEntry(item), tokens });
  }
  return items;
}

async function deferredReferenceItems(inventory) {
  const items = [];
  for (const item of itemsOfType(inventory, "skills")) {
    if (!item.filePath) continue;
    const tokens = await markdownTokens(path.join(path.dirname(item.filePath), "references"));
    if (tokens > 0) items.push({ ...itemEntry(item), tokens });
  }
  return items;
}

function section(definition, items) {
  const sorted = [...items].sort((left, right) => right.tokens - left.tokens || left.name.localeCompare(right.name));
  return {
    id: definition.id,
    label: definition.label,
    load: definition.load,
    count: sorted.length,
    tokens: sorted.reduce((sum, item) => sum + item.tokens, 0),
    items: sorted.slice(0, MAX_ITEMS_PER_SECTION),
    truncated: sorted.length > MAX_ITEMS_PER_SECTION,
  };
}

function unmeasured(inventory) {
  const hooks = itemsOfType(inventory, "hooks");
  const servers = itemsOfType(inventory, "mcps");
  const toolCounts = servers.map((item) => Number(item.toolCount));
  return [
    {
      id: "hooks",
      count: hooks.length,
      perTurn: hooks.filter((item) => String(item.step ?? "").replace(/[\s_-]/gu, "").toLowerCase() === PER_TURN_HOOK_EVENT).length,
      note: "Hook output can add context. Its size is unknown without running the Hook.",
    },
    {
      id: "mcp",
      count: servers.length,
      toolCount: servers.length > 0 && toolCounts.every((count) => Number.isFinite(count))
        ? toolCounts.reduce((sum, count) => sum + count, 0)
        : null,
      note: "Tool definitions load when a server connects. Their schema sizes are not in the configuration.",
    },
  ];
}

export async function buildContextBill({
  inventory = null,
  provider = "qoder",
  turns = DEFAULT_TURNS,
  passiveBudget = null,
  check = false,
  ...scope
} = {}) {
  if (!Number.isInteger(turns) || turns < 1 || turns > MAX_TURNS) {
    throw new Error(`--turns must be an integer from 1 to ${MAX_TURNS}.`);
  }
  if (passiveBudget !== null && passiveBudget !== undefined && (!Number.isInteger(passiveBudget) || passiveBudget < 1)) {
    throw new Error("--passive-budget must be a positive integer of tokens.");
  }
  if (check && (passiveBudget === null || passiveBudget === undefined)) {
    throw new Error("--check needs --passive-budget <tokens>.");
  }
  // Validation is complete before any host configuration is read.
  const snapshot = inventory ?? await collectProviderInventory({ ...scope, provider, platform: provider });
  // Custom Agents are read first: their `skills` lists decide which skill
  // bodies count as loaded on delegation.
  const agents = await profiledMarkdownItems(snapshot, "agents", provider);
  const preloaders = skillPreloaders(agents.preloadLists);
  const skills = await profiledMarkdownItems(snapshot, "skills", provider, preloaders);
  const collected = {
    rules: await ruleItems(snapshot),
    "skill-descriptions": skills.listed,
    "agent-descriptions": agents.listed,
    "skill-bodies": skills.bodies,
    "preloaded-skills": skills.preloaded,
    "agent-prompts": agents.bodies,
    commands: await commandItems(snapshot),
    "deferred-references": await deferredReferenceItems(snapshot),
  };
  const sections = SECTIONS.map((definition) => section(definition, collected[definition.id]));
  const sum = (predicate) => sections.filter(predicate).reduce((total, entry) => total + entry.tokens, 0);
  const alwaysLoaded = sum((entry) => entry.load === "always");
  const listing = sum((entry) => entry.load === "listing");
  const passive = alwaysLoaded + listing;
  const cutList = sections
    .filter((entry) => PASSIVE_LOADS.has(entry.load))
    .flatMap((entry) => entry.items.map((item) => ({ section: entry.id, name: item.name, path: item.path, tokens: item.tokens })))
    .sort((left, right) => right.tokens - left.tokens || left.name.localeCompare(right.name))
    .slice(0, MAX_CUT_LIST)
    .map((item) => ({ ...item, share: passive === 0 ? 0 : Number((item.tokens / passive).toFixed(4)) }));
  return {
    kind: CONTEXT_BILL_KIND,
    schemaVersion: CONTEXT_BILL_SCHEMA_VERSION,
    provider,
    evidence: "static-estimate",
    estimator: TOKEN_ESTIMATOR,
    notice: "Sized from configured files. No session was read, so nothing here is observed context usage.",
    assumptions: assumptions(provider),
    turns,
    totals: {
      alwaysLoaded,
      listing,
      passive,
      conditional: sum((entry) => entry.load === "conditional"),
      delegation: sum((entry) => entry.load === "delegation"),
      repeatedPassive: passive * turns,
    },
    sections,
    cutList,
    unmeasured: unmeasured(snapshot),
    budget: {
      tokens: passiveBudget ?? null,
      status: check ? (passive > passiveBudget ? "over-budget" : "within-budget") : "unchecked",
    },
  };
}

// What the sizes assume about the host. Only behaviors checked against the
// host's own documentation belong here.
function assumptions(provider) {
  return [
    "Rules load in every session.",
    "Skill and Custom Agent descriptions are listed in every session; their bodies load on invoke.",
    "Commands count whole. No verified source shows that command descriptions are listed in context.",
    ...(provider === "claude"
      ? [
        "Claude Code lists a skill's description and when_to_use as one text and cuts it at 1,536 characters. A skill with no description is listed by its first body line.",
        "Claude Code caps the skill listing at 1% of the model's context window and drops descriptions, least invoked first, when the listing overflows. That cap is not modeled; every description is counted in full.",
        "A skill named in a Custom Agent's skills list is injected in full whenever that agent starts. It is counted under delegation and not counted again under invoke.",
        "Every Custom Agent loads the CLAUDE.md files again unless it sets omitClaudeMd. That repeated load is not counted.",
      ]
      : []),
  ];
}

function count(value) {
  return value.toLocaleString("en-US");
}

// The bounded subset of a bill a public report embeds: totals, the cut list
// capped at MAX_CUT_LIST, unmeasured counts, and the assumptions. Item lists
// and file bodies never travel with it. A bill with nothing to report yields
// null, so the report field stays absent instead of an empty shell.
export function contextBillReportFact(bill) {
  const totals = bill?.totals;
  if (!totals) return null;
  const values = ["alwaysLoaded", "listing", "passive", "conditional", "delegation", "repeatedPassive"]
    .map((field) => Number(totals[field]));
  if (!values.every((value) => Number.isInteger(value) && value >= 0)) return null;
  const [alwaysLoaded, listing, passive, conditional, delegation, repeatedPassive] = values;
  if (passive === 0 && conditional === 0 && delegation === 0) return null;
  return {
    kind: CONTEXT_BILL_KIND,
    schemaVersion: CONTEXT_BILL_SCHEMA_VERSION,
    provider: label(bill.provider, 64),
    evidence: bill.evidence,
    turns: bill.turns,
    totals: { alwaysLoaded, listing, passive, conditional, delegation, repeatedPassive },
    unmeasured: rows(bill.unmeasured).map((entry) => ({
      id: label(entry?.id, 64),
      count: entry?.count,
      ...(Number.isInteger(entry?.perTurn) ? { perTurn: entry.perTurn } : {}),
      ...(entry?.toolCount === null || Number.isInteger(entry?.toolCount) ? { toolCount: entry.toolCount } : {}),
      note: label(entry?.note, 300),
    })),
    assumptions: rows(bill.assumptions).map((entry) => label(entry, 400)),
    cutList: rows(bill.cutList)
      .slice(0, MAX_CUT_LIST)
      .map((item) => ({
        section: label(item?.section, 64),
        name: label(item?.name, 200),
        ...(item?.path ? { path: label(item.path, 400) } : {}),
        tokens: item?.tokens,
        share: item?.share,
      })),
  };
}

// Build the report fact for a workspace. The boundary is the target workspace
// only: no user-home assets are read. Any failure yields null; a report is
// never blocked by the bill.
export async function contextBillReportFactForWorkspace({ workspace, provider, turns = DEFAULT_TURNS } = {}) {
  try {
    return contextBillReportFact(await buildContextBill({ workspace, provider, turns }));
  } catch {
    return null;
  }
}

function unmeasuredLine(entry) {
  const detail = entry.id === "mcp" && entry.toolCount !== null
    ? ` (tools ${count(entry.toolCount)})`
    : entry.id === "hooks" && entry.perTurn > 0
      ? ` (${count(entry.perTurn)} per turn)`
      : "";
  return `- ${entry.id}: ${count(entry.count)}${detail}. ${entry.note}`;
}

export function formatContextBillMarkdown(bill) {
  return [
    "# Context Bill",
    "",
    "Estimate only. Sized from configured files; no session was read, so nothing here is observed context usage.",
    "",
    `- Provider: ${bill.provider}`,
    `- Passive per session: ${count(bill.totals.passive)} tokens (always ${count(bill.totals.alwaysLoaded)}, listing ${count(bill.totals.listing)})`,
    `- Conditional on invoke: ${count(bill.totals.conditional)} tokens`,
    `- Loaded on delegation: ${count(bill.totals.delegation)} tokens`,
    `- Passive context passed over ${count(bill.turns)} turns: ${count(bill.totals.repeatedPassive)} tokens`,
    `- Budget: ${bill.budget.tokens === null ? "none declared" : `${count(bill.budget.tokens)} tokens (${bill.budget.status})`}`,
    "",
    "| Section | Load | Items | Tokens |",
    "|---|---|---:|---:|",
    ...bill.sections.map((entry) => `| ${entry.label} | ${entry.load} | ${count(entry.count)} | ${count(entry.tokens)} |`),
    "",
    "## Cut List",
    "",
    "Largest passive items. Each is re-sent every turn until it is removed or shortened.",
    "",
    "| Section | Item | Tokens | Share |",
    "|---|---|---:|---:|",
    ...(bill.cutList.length === 0
      ? ["| none | none | 0 | 0% |"]
      : bill.cutList.map((item) => `| ${item.section} | ${item.name} | ${count(item.tokens)} | ${(item.share * 100).toFixed(1)}% |`)),
    "",
    "## Not Measured",
    "",
    ...bill.unmeasured.map(unmeasuredLine),
    "",
    "## Assumptions",
    "",
    ...bill.assumptions.map((entry) => `- ${entry}`),
    "",
  ].join("\n");
}

const USAGE = `Usage: better-harness coding-agent-practices context-bill [${hostPipeList(ASSET_PRACTICE_HOSTS)}] [options]

Estimate the context a configured harness loads passively. Read-only; sized from
configured files, never from sessions.

Options:
  --workspace <path>        Target workspace (default: cwd)
  --include-user-home       Include authorized user/global assets
  --turns <n>               Turns for the repeated passive total (default: ${DEFAULT_TURNS})
  --check                   Fail when passive context exceeds --passive-budget
  --passive-budget <tokens> Passive token budget to check against
  --format <json|markdown>  Output format (default: json)
  --json                    Emit JSON
  -h, --help                Print this help
`;

async function runCli(argv) {
  if (argv.includes("-h") || argv.includes("--help")) {
    process.stdout.write(USAGE);
    return 0;
  }
  const { command, options } = parseArgs(argv);
  const {
    turns: turnsOption,
    "passive-budget": budgetOption,
    check,
    format,
    json,
    provider: providerOption,
    platform: platformOption,
    ...scope
  } = options;
  if (check !== undefined && check !== true) {
    throw new Error("--check takes no value; pass the budget with --passive-budget <tokens>.");
  }
  const provider = providerOption ?? platformOption ?? command ?? "qoder";
  const bill = await buildContextBill({
    ...scope,
    provider,
    turns: turnsOption === undefined ? DEFAULT_TURNS : Number(turnsOption),
    passiveBudget: budgetOption === undefined ? null : Number(budgetOption),
    check: check === true,
  });
  const outputFormat = json ? "json" : format ?? "json";
  if (outputFormat === "markdown") process.stdout.write(formatContextBillMarkdown(bill));
  else if (outputFormat === "json") process.stdout.write(`${JSON.stringify(bill)}\n`);
  else throw new Error(`Unsupported format: ${outputFormat}. Supported formats: json, markdown.`);
  return bill.budget.status === "over-budget" ? 1 : 0;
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
