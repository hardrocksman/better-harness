#!/usr/bin/env node
/**
 * ZCode Desktop session evidence adapter.
 *
 * ZCode keeps every session in one SQLite database (default
 * ~/.zcode/cli/db/db.sqlite; overridable through storage.sessionDbPath,
 * ZCODE_SESSION_DB_PATH, or ZCODE_SESSION_DB). Sessions are scoped to a
 * workspace through session.directory at discovery time, so the source root is
 * marked workspaceScoped: false like Codex and Copilot.
 *
 * Privacy is enforced at the SQL projection layer. Without the explicit
 * --include-user-text / --include-content / --include-command-text flags the
 * adapter selects only scalars, statuses, timestamps, ids, and lengths — never
 * tool input/output bodies, reasoning text, message text, session titles or
 * summaries, session_input payloads, session_entry data, or error messages.
 * The one sanctioned body read is an 8KB tail of a tool result fed to
 * parseResultFacts; only its numeric aggregates survive normalization.
 *
 * Read-only access: every connection is opened read-only with a small busy
 * timeout and closed in a finally block. The adapter never copies, checkpoints,
 * or writes the database; a locked or unreadable database fails closed with a
 * warning instead of falling back to another directory.
 */
import { readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { SessionAnalyzer } from "../analyzer.mjs";
import { parseArgs, parseBooleanFlag } from "../cli.mjs";
import { normalizeWorkspace } from "../paths.mjs";
import {
  bindSessionWorkspaceCwds,
  emitProviderResult,
  markSessionReadCoverage,
  runProviderAnalysis,
  runProviderCommand,
  sessionWorkspaceCwd,
  workspaceMatchScopeFromOptions,
} from "../provider-runner.mjs";
import { parseResultFacts } from "../result-facts.mjs";
import { normalizeCliDate, normalizeTimestamp, timestampMillis, withinTimeRange } from "../time.mjs";
import { CACHE_ACCOUNTING_MODE, MODEL_RESPONSE_EVENT_TYPE } from "../usage-records.mjs";
import { WORKSPACE_CWD_MATCH, classifyWorkspaceCwd } from "../workspace-match.mjs";

const SQLITE_BUSY_TIMEOUT_MS = 250;
const RESULT_TAIL_CHARS = 8_192;
const LABEL_LIMIT = 64;
const MODEL_LABEL_LIMIT = 120;
const QUERY_SOURCE_LABEL_LIMIT = 40;

const TOOL_FILE_NAMES = ["read", "edit", "write", "file", "notebook"];
const TOOL_COMMAND_NAMES = ["bash", "shell", "exec", "terminal"];
const SKILL_TOOL_NAME = "skill";
// Terminal states follow the native CHECK constraint; Grok's terminal set.
const TERMINAL_TOOL_STATUSES = new Set(["completed", "error", "cancelled"]);
const FINISH_SILENT_STATUSES = new Set(["stop", "tool-calls"]);
const STEP_FINISH_SILENT_REASONS = new Set(["stop", "tool-calls"]);
const PERMISSION_TOKEN_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/u;
const LIFECYCLE_ORDER = Object.freeze({ request: 0, result: 1 });

const USAGE_SOURCE_MODEL_USAGE = "zcode-model-usage";
const USAGE_SOURCE_STEP_FINISH = "zcode-step-finish";

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function firstText(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

function boundedLabel(value, limit = LABEL_LIMIT) {
  if (typeof value !== "string" || value.length === 0) return null;
  return value.length > limit ? value.slice(0, limit) : value;
}

function expandTilde(value, homeDir) {
  if (value === "~") return homeDir;
  if (value.startsWith("~/") || value.startsWith("~\\")) return path.join(homeDir, value.slice(2));
  return null;
}

function isWorkspaceMatch(candidate, workspace) {
  if (!candidate) return false;
  const resolved = normalizeWorkspace(candidate);
  return resolved === workspace || resolved.startsWith(`${workspace}${path.sep}`);
}

function isScopedWorkspaceMatch(candidate, scope) {
  if (!scope?._workspaceMatchScope) return isWorkspaceMatch(candidate, scope.workspace);
  return classifyWorkspaceCwd(candidate, scope._workspaceMatchScope) !== WORKSPACE_CWD_MATCH.UNMATCHED;
}

// ---------------------------------------------------------------------------
// Home / data-root / session-database resolution (D9)
// ---------------------------------------------------------------------------

function readConfigJson(configPath, diagnostics) {
  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch (error) {
    if (error?.code !== "ENOENT") {
      diagnostics.push({
        code: "zcode-config-unreadable",
        message: "ZCode config.json could not be read or parsed; storage overrides are ignored",
      });
    }
    return null;
  }
}

function configuredString(value) {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/**
 * storage.sessionDbPath accepts absolute paths and ~/ prefixes only. A
 * relative value is reported as unresolved and never guessed; `fallback`
 * selects whether the default location applies (user-config resolution) or
 * the caller keeps no database path at all (explicit-home resolution, AC-2).
 */
function resolveSessionDbPath({ configuredDb, baseDir, homeDir, fallback, diagnostics, source }) {
  if (!configuredDb) {
    return fallback
      ? { sessionDbPath: path.join(baseDir, "cli", "db", "db.sqlite"), dbSource: "default" }
      : { sessionDbPath: null, dbSource: "default" };
  }
  const tilde = expandTilde(configuredDb, homeDir);
  if (path.isAbsolute(configuredDb)) {
    return { sessionDbPath: path.normalize(configuredDb), dbSource: source };
  }
  if (tilde) {
    return { sessionDbPath: path.resolve(tilde), dbSource: source };
  }
  diagnostics.push({
    code: "zcode-session-db-path-unresolved",
    message: "storage.sessionDbPath must be absolute or start with ~/; the relative value is ignored",
  });
  return fallback
    ? { sessionDbPath: path.join(baseDir, "cli", "db", "db.sqlite"), dbSource: "default" }
    : { sessionDbPath: null, dbSource: source };
}

/**
 * Pure ZCode home/data-root/session-database resolver (D9).
 *
 * An explicit --zcode-home (options.home / options.zcodeHome /
 * options["zcode-home"]) wins and disables every ZCODE_* environment variable.
 * Without it: data root is ZCODE_STORAGE_DIR, then the user config's
 * storage.dir, then ~/.zcode; the session database is ZCODE_SESSION_DB_PATH or
 * ZCODE_SESSION_DB, then the user config's storage.sessionDbPath, then
 * ~/.zcode/cli/db/db.sqlite. Relative storage.dir values resolve against the
 * user home directory; relative storage.sessionDbPath values are unresolved
 * (diagnostic), never guessed. An explicit home never falls back to ~/.zcode.
 */
export function resolveZcodePaths(options = {}, { env = process.env, homeDir = os.homedir() } = {}) {
  const diagnostics = [];
  const explicitRaw = options.home ?? options.zcodeHome ?? options["zcode-home"];
  const explicitHome = configuredString(explicitRaw);

  if (explicitHome) {
    const home = path.resolve(expandTilde(explicitHome, homeDir) ?? explicitHome);
    const config = readConfigJson(path.join(home, "cli", "config.json"), diagnostics) ?? {};
    const resolved = resolveSessionDbPath({
      configuredDb: configuredString(config.storage?.sessionDbPath),
      baseDir: home,
      homeDir,
      fallback: true,
      diagnostics,
      source: "config:storage.sessionDbPath",
    });
    return {
      home,
      dataRoot: home,
      sessionDbPath: resolved.sessionDbPath,
      explicitHome: true,
      homeSource: "option",
      dbSource: resolved.dbSource,
      diagnostics,
    };
  }

  const userConfig = readConfigJson(path.join(homeDir, ".zcode", "cli", "config.json"), diagnostics) ?? {};
  const defaultRoot = path.join(homeDir, ".zcode");

  let dataRoot;
  let homeSource;
  const envRoot = configuredString(env.ZCODE_STORAGE_DIR);
  if (envRoot) {
    dataRoot = path.resolve(expandTilde(envRoot, homeDir) ?? envRoot);
    homeSource = "env:ZCODE_STORAGE_DIR";
  } else {
    const configuredDir = configuredString(userConfig.storage?.dir);
    if (configuredDir) {
      const tilde = expandTilde(configuredDir, homeDir);
      dataRoot = path.isAbsolute(configuredDir)
        ? path.normalize(configuredDir)
        : path.resolve(tilde ?? homeDir, configuredDir);
      homeSource = "config:storage.dir";
    } else {
      dataRoot = defaultRoot;
      homeSource = "default";
    }
  }

  const envDbPath = configuredString(env.ZCODE_SESSION_DB_PATH);
  const envDb = configuredString(env.ZCODE_SESSION_DB);
  const envCandidate = envDbPath ?? envDb;
  let resolvedDb;
  if (envCandidate) {
    resolvedDb = {
      sessionDbPath: path.resolve(expandTilde(envCandidate, homeDir) ?? envCandidate),
      dbSource: envDbPath ? "env:ZCODE_SESSION_DB_PATH" : "env:ZCODE_SESSION_DB",
    };
  } else {
    resolvedDb = resolveSessionDbPath({
      configuredDb: configuredString(userConfig.storage?.sessionDbPath),
      baseDir: defaultRoot,
      homeDir,
      fallback: true,
      diagnostics,
      source: "config:storage.sessionDbPath",
    });
  }

  return {
    home: null,
    dataRoot,
    sessionDbPath: resolvedDb.sessionDbPath,
    explicitHome: false,
    homeSource,
    dbSource: resolvedDb.dbSource,
    diagnostics,
  };
}

// ---------------------------------------------------------------------------
// Read-only SQLite access (D1)
// ---------------------------------------------------------------------------

let sqliteModulePromise = null;

async function loadSqlite() {
  if (!sqliteModulePromise) sqliteModulePromise = import("node:sqlite");
  return sqliteModulePromise;
}

/**
 * Run one synchronous read pass over a short-lived read-only connection. The
 * busy timeout keeps a database locked by the running desktop app failing
 * fast; the caller converts any failure into a closed, warned result.
 */
async function withZcodeDatabase(dbPath, run) {
  const { DatabaseSync } = await loadSqlite();
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: SQLITE_BUSY_TIMEOUT_MS });
  try {
    return run(db);
  } finally {
    try { db.close(); } catch { /* close is best-effort */ }
  }
}

// ---------------------------------------------------------------------------
// SQL projections (D2 privacy boundary)
// ---------------------------------------------------------------------------

function sqlText(column, jsonPath) {
  return `case when json_valid(${column}) and json_type(${column}, '${jsonPath}') = 'text'`
    + ` then json_extract(${column}, '${jsonPath}') end`;
}

function sqlNumber(column, jsonPath) {
  return `case when json_valid(${column}) and json_type(${column}, '${jsonPath}') in ('integer','real')`
    + ` then json_extract(${column}, '${jsonPath}') end`;
}

function sqlPresent(column, jsonPath) {
  return `case when json_valid(${column}) and json_type(${column}, '${jsonPath}') is not null then 1 else 0 end`;
}

function sqlTrueFlag(column, jsonPath) {
  return `case when json_valid(${column}) and json_extract(${column}, '${jsonPath}') = 1 then 1 else 0 end`;
}

function sqlTextLength(column, jsonPath) {
  return `case when json_valid(${column}) and json_type(${column}, '${jsonPath}') = 'text'`
    + ` then length(json_extract(${column}, '${jsonPath}')) end`;
}

function sqlLikeAny(columnExpr, values) {
  return `(${values.map((value) => `${columnExpr} like '%${value}%'`).join(" or ")})`;
}

function messageSelect() {
  return `
    select
      id,
      sequence,
      time_created as time_created,
      time_updated as time_updated,
      ${sqlText("data", "$.role")} as role,
      ${sqlPresent("data", "$.semantics")} as has_semantics,
      ${sqlText("data", "$.semantics.origin")} as semantics_origin,
      ${sqlText("data", "$.semantics.kind")} as semantics_kind,
      ${sqlTrueFlag("data", "$.synthetic")} as synthetic,
      ${sqlPresent("data", "$.metadata.runtimeMessage")} as has_runtime_message,
      ${sqlPresent("data", "$.metadata.originMeta")} as has_origin_meta,
      ${sqlPresent("data", "$.summary")} as has_summary,
      case when json_valid(data) and json_type(data, '$.tools') = 'object'
        then (select count(*) from json_each(data, '$.tools')) end as tool_catalog_size,
      ${sqlText("data", "$.modelId")} as model_id,
      ${sqlText("data", "$.modelID")} as model_id_alt,
      ${sqlText("data", "$.modelSelection.modelId")} as selected_model_primary,
      ${sqlText("data", "$.model.modelID")} as selected_model_fallback,
      ${sqlText("data", "$.modelSelection.options.reasoningLevel")} as reasoning_effort,
      ${sqlText("data", "$.finish")} as finish,
      ${sqlText("data", "$.error.name")} as error_name
    from message
    where session_id = ?
    order by sequence, time_created, id`;
}

function partSelect({ includeUserText, includeContent, includeCommandText }) {
  const includeUser = includeUserText || includeContent ? 1 : 0;
  const includeAssistant = includeContent ? 1 : 0;
  const includeCommand = includeCommandText ? 1 : 0;
  const toolExpr = `lower(json_extract(p.data, '$.tool'))`;
  // The message join exposes the gated role projection as m.role so part rows
  // never depend on the raw message.data JSON text.
  const joinedRole = `case when json_valid(m.data) and json_type(m.data, '$.role') = 'text'`
    + ` then json_extract(m.data, '$.role') end`;
  const fileGate = `json_valid(p.data) and json_type(p.data, '$.tool') = 'text'`
    + ` and ${sqlLikeAny(toolExpr, TOOL_FILE_NAMES)}`;
  const skillGate = `json_valid(p.data) and ${toolExpr} = '${SKILL_TOOL_NAME}'`;
  const commandGate = `json_valid(p.data) and json_type(p.data, '$.tool') = 'text'`
    + ` and ${sqlLikeAny(toolExpr, TOOL_COMMAND_NAMES)}`;
  const textGate = `json_valid(p.data) and json_type(p.data, '$.type') = 'text'`;
  return `
    select
      p.id,
      p.message_id as message_id,
      p.sequence,
      p.time_created as time_created,
      p.time_updated as time_updated,
      ${sqlText("p.data", "$.type")} as part_type,
      ${sqlText("p.data", "$.callID")} as call_id,
      ${sqlText("p.data", "$.tool")} as tool_name,
      ${sqlText("p.data", "$.state.status")} as tool_status,
      ${sqlNumber("p.data", "$.state.time.start")} as tool_start,
      ${sqlNumber("p.data", "$.state.time.end")} as tool_end,
      case when ${fileGate} and json_type(p.data, '$.state.input.file_path') = 'text'
        then json_extract(p.data, '$.state.input.file_path') end as file_path,
      case when ${fileGate} and json_type(p.data, '$.state.input.filePath') = 'text'
        then json_extract(p.data, '$.state.input.filePath') end as file_path_camel,
      case when ${fileGate} and json_type(p.data, '$.state.input.path') = 'text'
        then json_extract(p.data, '$.state.input.path') end as file_path_short,
      case when ${skillGate} and json_type(p.data, '$.state.input.skill') = 'text'
        then json_extract(p.data, '$.state.input.skill') end as skill_name,
      case when ${includeCommand} = 1 and ${commandGate} and json_type(p.data, '$.state.input.command') = 'text'
        then json_extract(p.data, '$.state.input.command') end as command_text,
      case when json_valid(p.data) and json_type(p.data, '$.state.output') = 'text'
        then substr(json_extract(p.data, '$.state.output'), -${RESULT_TAIL_CHARS}) end as output_tail_text,
      case when json_valid(p.data) and json_type(p.data, '$.state.output') in ('object','array')
        then substr(json_extract(p.data, '$.state.output'), -${RESULT_TAIL_CHARS}) end as output_tail_json,
      case when ${textGate} and json_type(p.data, '$.text') = 'text'
        then length(json_extract(p.data, '$.text')) end as text_length,
      case when ${textGate} and json_type(p.data, '$.text') = 'text'
        and ${includeUser} = 1 and ${joinedRole} = 'user'
        then json_extract(p.data, '$.text') end as user_text,
      case when ${textGate} and json_type(p.data, '$.text') = 'text'
        and ${includeAssistant} = 1 and ${joinedRole} = 'assistant'
        then json_extract(p.data, '$.text') end as assistant_text,
      ${sqlText("p.data", "$.reason")} as step_reason,
      ${sqlNumber("p.data", "$.tokens.input")} as step_input_tokens,
      ${sqlNumber("p.data", "$.tokens.output")} as step_output_tokens,
      ${sqlNumber("p.data", "$.tokens.reasoning")} as step_reasoning_tokens,
      ${sqlNumber("p.data", "$.tokens.cache")} as step_cache_tokens,
      ${sqlNumber("p.data", "$.tokens.total")} as step_total_tokens,
      ${sqlText("p.data", "$.timelineType")} as timeline_type,
      ${sqlText("p.data", "$.toModel")} as timeline_to_model,
      ${sqlText("p.data", "$.fromModel")} as timeline_from_model,
      ${sqlText("p.data", "$.parentSessionId")} as timeline_parent_session_id,
      ${sqlNumber("p.data", "$.preCompactTokenCount")} as pre_compact_tokens,
      ${sqlNumber("p.data", "$.postCompactTokenCount")} as post_compact_tokens
    from part p
    join message m on m.id = p.message_id
    where p.session_id = ?
    order by m.sequence, p.sequence, p.id`;
}

function preflightSelect() {
  const toolExpr = `lower(json_extract(p.data, '$.tool'))`;
  const fileGate = `json_valid(p.data) and json_type(p.data, '$.tool') = 'text'`
    + ` and ${sqlLikeAny(toolExpr, TOOL_FILE_NAMES)}`;
  return `
    select
      p.id,
      p.sequence,
      p.time_created as time_created,
      ${sqlText("p.data", "$.callID")} as call_id,
      ${sqlText("p.data", "$.tool")} as tool_name,
      ${sqlNumber("p.data", "$.state.time.start")} as tool_start,
      case when ${fileGate} and json_type(p.data, '$.state.input.file_path') = 'text'
        then json_extract(p.data, '$.state.input.file_path') end as file_path,
      case when ${fileGate} and json_type(p.data, '$.state.input.filePath') = 'text'
        then json_extract(p.data, '$.state.input.filePath') end as file_path_camel,
      case when ${fileGate} and json_type(p.data, '$.state.input.path') = 'text'
        then json_extract(p.data, '$.state.input.path') end as file_path_short
    from part p
    where p.session_id = ?
      and json_valid(p.data)
      and json_type(p.data, '$.type') = 'tool'
    order by p.rowid
    limit ?`;
}

function sessionSelect(sessionColumns) {
  const has = (name) => sessionColumns.has(name) ? name : "null";
  return `
    select
      id,
      directory,
      time_created as time_created,
      time_updated as time_updated,
      ${has("parent_id")} as parent_id,
      ${has("version")} as version,
      ${has("task_type")} as task_type,
      ${has("time_deleted")} as time_deleted
    from session`;
}

function modelUsageSelect(columns) {
  const has = (name) => columns.has(name) ? name : "null";
  return `
    select
      id,
      ${has("assistant_message_id")} as assistant_message_id,
      ${has("query_source")} as query_source,
      ${has("model_id")} as model_id,
      ${has("agent")} as agent,
      ${has("mode")} as mode,
      status,
      ${has("error_type")} as error_type,
      started_at,
      ${has("input_tokens")} as input_tokens,
      ${has("output_tokens")} as output_tokens,
      ${has("reasoning_tokens")} as reasoning_tokens,
      ${has("cache_creation_input_tokens")} as cache_creation_input_tokens,
      ${has("cache_read_input_tokens")} as cache_read_input_tokens,
      ${has("computed_total_tokens")} as computed_total_tokens,
      ${has("retry_count")} as retry_count
    from model_usage
    where session_id = ?
    order by started_at, id`;
}

function toolUsageSelect(columns) {
  const has = (name) => columns.has(name) ? name : "null";
  return `
    select
      id,
      tool_call_id as tool_call_id,
      ${has("tool_name")} as tool_name,
      ${has("status")} as status,
      started_at,
      ${has("completed_at")} as completed_at,
      ${has("duration_ms")} as duration_ms,
      ${has("read_only")} as read_only,
      ${has("destructive")} as destructive,
      ${has("approval_status")} as approval_status,
      ${has("retry_count")} as retry_count,
      ${has("truncated")} as truncated
    from tool_usage
    where session_id = ?
    order by started_at, id`;
}

function sessionInputSelect(columns) {
  const has = (name) => columns.has(name) ? name : "null";
  return `select
      id,
      ${has("kind")} as kind,
      ${has("delivery")} as delivery,
      ${has("status")} as status,
      ${has("time_created")} as time_created
    from session_input
    where session_id = ?
    order by time_created, id`;
}

function sessionEntrySelect() {
  return `select id, type, time_created as time_created
    from session_entry
    where session_id = ?
    order by time_created, id`;
}

function probeSchema(db) {
  const tables = new Set(
    db.prepare("select name from sqlite_master where type = 'table'").all().map((row) => row.name),
  );
  const columns = new Map();
  for (const table of ["session", "model_usage", "tool_usage", "session_input", "session_entry"]) {
    if (!tables.has(table)) continue;
    columns.set(table, new Set(db.prepare(`pragma table_info(${table})`).all().map((row) => row.name)));
  }
  return { tables, columns };
}

// ---------------------------------------------------------------------------
// Event normalization (D3 message frames)
// ---------------------------------------------------------------------------

function evidenceRef(sourceRef, type, seq = null) {
  return {
    kind: sourceRef.kind,
    path: sourceRef.path,
    line: sourceRef.line ?? null,
    seq: seq ?? null,
    type,
  };
}

function frameBase(sourceRef, timestamp) {
  return {
    sessionId: sourceRef.sessionId,
    timestamp,
    sourceKind: sourceRef.kind,
    planningScope: "workspace",
    cwd: sourceRef.cwd ?? null,
    isSubagent: sourceRef.isSubagent === true,
    ...(sourceRef.isSubagent === true && sourceRef.parentSessionId
      ? { parentSessionId: sourceRef.parentSessionId }
      : {}),
    ...(sourceRef.forkedFromSessionId ? { forkedFromSessionId: sourceRef.forkedFromSessionId } : {}),
  };
}

function usageRecordFromRow(row) {
  const usage = {};
  const setNumber = (key, value) => {
    if (typeof value === "number" && Number.isFinite(value)) usage[key] = value;
  };
  setNumber("inputTokens", row.input_tokens);
  setNumber("outputTokens", row.output_tokens);
  if (typeof row.reasoning_tokens === "number" && row.reasoning_tokens > 0) {
    usage.reasoningOutputTokens = row.reasoning_tokens;
  }
  if (typeof row.cache_read_input_tokens === "number" && row.cache_read_input_tokens > 0) {
    usage.cacheReadInputTokens = row.cache_read_input_tokens;
  }
  if (typeof row.cache_creation_input_tokens === "number" && row.cache_creation_input_tokens > 0) {
    usage.cacheCreationInputTokens = row.cache_creation_input_tokens;
  }
  setNumber("totalTokens", row.computed_total_tokens);
  return usage;
}

function usageRecordFromStep(part) {
  const usage = {};
  const setNumber = (key, value) => {
    if (typeof value === "number" && Number.isFinite(value)) usage[key] = value;
  };
  setNumber("inputTokens", part.step_input_tokens);
  setNumber("outputTokens", part.step_output_tokens);
  if (typeof part.step_reasoning_tokens === "number" && part.step_reasoning_tokens > 0) {
    usage.reasoningOutputTokens = part.step_reasoning_tokens;
  }
  if (typeof part.step_cache_tokens === "number" && part.step_cache_tokens > 0) {
    usage.cacheReadInputTokens = part.step_cache_tokens;
  }
  setNumber("totalTokens", part.step_total_tokens);
  return usage;
}

function usageHasCounts(usage) {
  return Object.values(usage).some((value) => typeof value === "number" && value > 0);
}

/**
 * Per-row accounting (D7). Cache reads are only ever observed at or below the
 * input counter, so `cache_read <= input` reads as included-in-input even for
 * an observed zero; anything else stays relationship-unknown.
 */
function cacheAccountingModeFor(inputTokens, cacheReadTokens) {
  if (typeof inputTokens === "number" && typeof cacheReadTokens === "number"
    && cacheReadTokens <= inputTokens) {
    return CACHE_ACCOUNTING_MODE.INCLUDED_IN_INPUT;
  }
  return CACHE_ACCOUNTING_MODE.RELATIONSHIP_UNKNOWN;
}

/**
 * Reasoning accounting cannot be assumed per model, so every row decides for
 * itself: a positive reasoning count either equals the reported total minus
 * input+output (included-in-output), adds on top of it (additive), or shares
 * no verifiable relationship with the total.
 */
function reasoningTokenAccountingFor(inputTokens, outputTokens, reasoningTokens, totalTokens) {
  const reasoning = typeof reasoningTokens === "number" ? reasoningTokens : 0;
  if (!(reasoning > 0)) return "not-reported";
  if (typeof inputTokens === "number" && typeof outputTokens === "number" && typeof totalTokens === "number") {
    if (totalTokens === inputTokens + outputTokens) return "included-in-output";
    if (totalTokens === inputTokens + outputTokens + reasoning) return "additive";
  }
  return "relationship-unknown";
}

function usageEventFields({ usage, usageSource, responseId, querySource, mode, agent, retryCount }) {
  return {
    type: MODEL_RESPONSE_EVENT_TYPE,
    category: "model",
    modelUsage: usage,
    modelInvocationUsage: usage,
    usageFieldsObserved: true,
    usageBasis: "model-inference",
    usageSource,
    responseId,
    ...(boundedLabel(querySource, QUERY_SOURCE_LABEL_LIMIT)
      ? { querySource: boundedLabel(querySource, QUERY_SOURCE_LABEL_LIMIT) } : {}),
    ...(boundedLabel(mode, QUERY_SOURCE_LABEL_LIMIT)
      ? { mode: boundedLabel(mode, QUERY_SOURCE_LABEL_LIMIT) } : {}),
    ...(boundedLabel(agent, QUERY_SOURCE_LABEL_LIMIT)
      ? { agent: boundedLabel(agent, QUERY_SOURCE_LABEL_LIMIT) } : {}),
    ...(retryCount > 0 ? { retryCount } : {}),
    ...(typeof usage.inputTokens === "number"
      ? {
          currentContextUsage: {
            usedTokens: usage.inputTokens,
            basis: "prompt-tokens",
            source: usageSource,
            rawTextOmitted: true,
          },
        }
      : {}),
  };
}

function usageRowToEvents(row, sourceRef) {
  const base = frameBase(sourceRef, normalizeTimestamp(row.started_at));
  if (row.status === "completed") {
    const usage = usageRecordFromRow(row);
    if (!usageHasCounts(usage)) return []; // all-zero completed row: placeholder, not usage
    return [{
      ...base,
      model: boundedLabel(row.model_id, MODEL_LABEL_LIMIT),
      ...usageEventFields({
        usage,
        usageSource: USAGE_SOURCE_MODEL_USAGE,
        responseId: row.id,
        querySource: row.query_source,
        mode: row.mode,
        agent: row.agent,
        retryCount: row.retry_count,
      }),
      cacheAccountingMode: cacheAccountingModeFor(row.input_tokens, row.cache_read_input_tokens),
      reasoningTokenAccounting: reasoningTokenAccountingFor(
        row.input_tokens,
        row.output_tokens,
        row.reasoning_tokens,
        row.computed_total_tokens,
      ),
      evidenceRef: evidenceRef(sourceRef, MODEL_RESPONSE_EVENT_TYPE),
      summary: "ZCode model response completed",
    }];
  }
  if (row.status === "error" || row.status === "cancelled") {
    // error_message is never read; only enum-typed scalars survive.
    return [{
      ...base,
      type: "metadata.model_request_failed",
      category: "metadata",
      status: boundedLabel(row.status, 20),
      ...(boundedLabel(row.error_type) ? { errorType: boundedLabel(row.error_type) } : {}),
      ...(row.retry_count > 0 ? { retryCount: row.retry_count } : {}),
      ...(boundedLabel(row.query_source, QUERY_SOURCE_LABEL_LIMIT)
        ? { querySource: boundedLabel(row.query_source, QUERY_SOURCE_LABEL_LIMIT) } : {}),
      evidenceRef: evidenceRef(sourceRef, "metadata.model_request_failed"),
      summary: `model request ${row.status}`,
    }];
  }
  return [{
    ...base,
    type: "metadata.model_request_running",
    category: "metadata",
    status: boundedLabel(row.status, 20),
    ...(boundedLabel(row.query_source, QUERY_SOURCE_LABEL_LIMIT)
      ? { querySource: boundedLabel(row.query_source, QUERY_SOURCE_LABEL_LIMIT) } : {}),
    evidenceRef: evidenceRef(sourceRef, "metadata.model_request_running"),
    summary: "model request still running",
  }];
}

function toolEnrichment(usageRow, partStatus) {
  if (!usageRow) return {};
  // Enrichment and the transcript's terminal state must tell the same story;
  // a mismatched tool_usage row is untrusted rather than blended into the
  // event (success from part, destructive flags from an unrelated row).
  const rowStatus = typeof usageRow.status === "string" ? usageRow.status : null;
  if (rowStatus && partStatus && rowStatus !== partStatus) return {};
  const enrichment = {};
  if (typeof usageRow.duration_ms === "number" && Number.isFinite(usageRow.duration_ms)) {
    enrichment.durationMs = usageRow.duration_ms;
  }
  if (usageRow.read_only === 1) enrichment.readOnly = true;
  if (usageRow.destructive === 1) enrichment.destructive = true;
  if (typeof usageRow.approval_status === "string" && PERMISSION_TOKEN_PATTERN.test(usageRow.approval_status)) {
    enrichment.approvalStatus = usageRow.approval_status;
  }
  if (usageRow.retry_count > 0) enrichment.retryCount = usageRow.retry_count;
  if (usageRow.truncated === 1) enrichment.truncated = true;
  return enrichment;
}

function filePathOf(part) {
  return firstText(part.file_path, part.file_path_camel, part.file_path_short);
}

function pathProjection(part) {
  const filePath = filePathOf(part);
  return filePath ? { filePath } : {};
}

function skillProjection(part) {
  const skillName = typeof part.skill_name === "string" && part.skill_name.length > 0 ? part.skill_name : null;
  return skillName ? { skillName, skillNames: [skillName] } : {};
}

// CLI flags arrive in kebab case; library callers may use camel case.
function includeTextFlags(options = {}) {
  return {
    includeUserText: parseBooleanFlag(
      options["include-user-text"] ?? options.includeUserText ?? false,
    ),
    includeContent: parseBooleanFlag(
      options["include-content"] ?? options.includeContent ?? false,
    ),
    includeCommandText: parseBooleanFlag(
      options["include-command-text"] ?? options.includeCommandText ?? false,
    ),
  };
}

function commandProjection(part, options) {
  if (!includeTextFlags(options).includeCommandText) return {};
  const commandText = firstText(part.command_text);
  return commandText ? { commandText } : {};
}

function toolPartEvents(part, base, ref, options, toolUsageByCallId) {
  const events = [];
  const toolName = firstText(part.tool_name) ?? "unknown-tool";
  const toolInvocationId = firstText(part.call_id);
  const enrichment = toolEnrichment(
    toolInvocationId ? toolUsageByCallId.get(toolInvocationId) : null,
    firstText(part.tool_status),
  );
  const startedAt = normalizeTimestamp(part.tool_start) ?? base.timestamp;
  const shared = {
    toolName,
    ...(toolInvocationId ? { toolInvocationId } : {}),
    ...pathProjection(part),
    ...skillProjection(part),
    ...commandProjection(part, options),
    ...enrichment,
  };
  events.push({
    ...base,
    timestamp: startedAt,
    type: "tool.call",
    category: "tool",
    lifecyclePhase: "request",
    ...shared,
    evidenceRef: evidenceRef(ref, "tool.call", ref.seq),
    summary: `${toolName} request`,
  });

  const status = part.tool_status;
  if (TERMINAL_TOOL_STATUSES.has(status)) {
    const success = status === "completed";
    const endedAt = normalizeTimestamp(part.tool_end)
      ?? normalizeTimestamp(part.time_updated)
      ?? normalizeTimestamp(part.time_created)
      ?? startedAt;
    const tail = typeof part.output_tail_text === "string"
      ? part.output_tail_text
      : typeof part.output_tail_json === "string"
        ? part.output_tail_json
        : null;
    const result = {
      ...base,
      timestamp: endedAt,
      type: "tool.result",
      category: "tool",
      lifecyclePhase: "result",
      ...shared,
      success,
      hasError: status === "error",
      evidenceRef: evidenceRef(ref, "tool.result", ref.seq),
      summary: success ? "tool result" : `tool result ${status}`,
    };
    if (tail !== null) {
      const facts = parseResultFacts(tail);
      if (facts) result.resultFacts = facts;
    }
    events.push(result);
    return events;
  }
  // running or unknown status: never fabricate a result.
  events.push({
    ...base,
    timestamp: startedAt,
    type: "metadata.tool_unterminated",
    category: "metadata",
    ...shared,
    ...(status ? { status } : {}),
    evidenceRef: evidenceRef(ref, "metadata.tool_unterminated", ref.seq),
    summary: "tool call did not reach a terminal state",
  });
  return events;
}

function stepFinishEvents(part, base, ref, sessionHasModelUsage, model, requestFailed = false) {
  const usage = usageRecordFromStep(part);
  if (!sessionHasModelUsage && !requestFailed && usageHasCounts(usage)) {
    return [{
      ...base,
      model,
      ...usageEventFields({
        usage,
        usageSource: USAGE_SOURCE_STEP_FINISH,
        responseId: firstText(part.id),
        querySource: null,
        mode: null,
        agent: null,
        retryCount: 0,
      }),
      cacheAccountingMode: cacheAccountingModeFor(part.step_input_tokens, part.step_cache_tokens),
      reasoningTokenAccounting: reasoningTokenAccountingFor(
        part.step_input_tokens,
        part.step_output_tokens,
        part.step_reasoning_tokens,
        part.step_total_tokens,
      ),
      evidenceRef: evidenceRef(ref, MODEL_RESPONSE_EVENT_TYPE, ref.seq),
      summary: "ZCode step-finish usage fallback",
    }];
  }
  const reason = firstText(part.step_reason);
  if (reason && !STEP_FINISH_SILENT_REASONS.has(reason)) {
    return [{
      ...base,
      type: "metadata.step_finish",
      category: "metadata",
      reason,
      evidenceRef: evidenceRef(ref, "metadata.step_finish", ref.seq),
      summary: `step finish ${reason}`,
    }];
  }
  return [];
}

function timelineEvents(part, base, ref) {
  const timelineType = firstText(part.timeline_type);
  if (timelineType === "context_compaction") {
    return [{
      ...base,
      type: "compacted",
      category: "metadata",
      compactionBoundary: true,
      usageProgressionExcluded: true,
      evidenceRef: evidenceRef(ref, "compacted", ref.seq),
      summary: "ZCode context compaction boundary",
    }];
  }
  if (timelineType === "model_change") {
    const toModel = firstText(part.timeline_to_model);
    const fromModel = firstText(part.timeline_from_model);
    return [{
      ...base,
      type: "metadata.model_change",
      category: "metadata",
      ...(toModel ? { toModel } : {}),
      ...(fromModel ? { fromModel } : {}),
      evidenceRef: evidenceRef(ref, "metadata.model_change", ref.seq),
      summary: "model change",
    }];
  }
  if (timelineType === "session_fork") {
    const parentSessionId = firstText(part.timeline_parent_session_id);
    return [{
      ...base,
      type: "metadata.session_fork",
      category: "metadata",
      ...(parentSessionId ? { parentSessionId } : {}),
      evidenceRef: evidenceRef(ref, "metadata.session_fork", ref.seq),
      summary: "session fork",
    }];
  }
  return [{
    ...base,
    type: "metadata.timeline",
    category: "metadata",
    ...(timelineType ? { timelineType } : {}),
    evidenceRef: evidenceRef(ref, "metadata.timeline", ref.seq),
    summary: timelineType ?? "timeline",
  }];
}

function compactionStatsEvent(part, base, ref) {
  const fields = {};
  if (typeof part.pre_compact_tokens === "number" && Number.isFinite(part.pre_compact_tokens)) {
    fields.preCompactTokenCount = part.pre_compact_tokens;
  }
  if (typeof part.post_compact_tokens === "number" && Number.isFinite(part.post_compact_tokens)) {
    fields.postCompactTokenCount = part.post_compact_tokens;
  }
  return [{
    ...base,
    type: "metadata.compaction",
    category: "metadata",
    ...fields,
    evidenceRef: evidenceRef(ref, "metadata.compaction", ref.seq),
    summary: "context compaction stats",
  }];
}

function metadataEvent(base, ref, type, summary, seq = undefined) {
  return {
    ...base,
    type,
    category: "metadata",
    evidenceRef: evidenceRef(ref, type, seq === undefined ? ref.seq : seq),
    summary,
  };
}

function observedTextLength(parts) {
  let total = 0;
  for (const part of parts) {
    if (typeof part.text_length === "number" && Number.isFinite(part.text_length)) {
      total += part.text_length;
    }
  }
  return total;
}

function hasTextPart(parts) {
  return parts.some((part) => typeof part.text_length === "number");
}

function userEventFromFrame(message, parts, base, ref, options) {
  const flags = includeTextFlags(options);
  const content = parts
    .map((part) => part.user_text)
    .filter((text) => typeof text === "string")
    .join("\n");
  const textLength = observedTextLength(parts);
  const selectedModel = firstText(message.selected_model_primary, message.selected_model_fallback);
  return {
    ...base,
    type: "user",
    category: "user",
    evidenceRef: evidenceRef(ref, "user"),
    summary: textLength > 0 ? `user message (${textLength} chars)` : "user",
    // A real user turn without a text part records no userPrompt at all; the
    // length is observed in SQL even when the text itself is gated off.
    ...(hasTextPart(parts) ? { contentLength: textLength, userPrompt: textLength > 0 } : {}),
    ...(flags.includeUserText && content ? { userText: content } : {}),
    ...(flags.includeContent && content ? { content } : {}),
    ...(Number.isFinite(message.tool_catalog_size) ? { toolCatalogSize: message.tool_catalog_size } : {}),
    ...(firstText(message.reasoning_effort) ? { reasoningEffort: firstText(message.reasoning_effort) } : {}),
    ...(selectedModel ? { selectedModel } : {}),
  };
}

function assistantEventFromFrame(message, parts, base, ref, options) {
  if (!hasTextPart(parts)) return null;
  const flags = includeTextFlags(options);
  const content = parts
    .map((part) => part.assistant_text)
    .filter((text) => typeof text === "string")
    .join("\n");
  const textLength = observedTextLength(parts);
  return {
    ...base,
    type: "assistant",
    category: "assistant",
    evidenceRef: evidenceRef(ref, "assistant"),
    summary: `assistant message (${textLength} chars)`,
    contentLength: textLength,
    ...(textLength > 0 ? { userVisibleAssistantMessage: true } : {}),
    ...(flags.includeContent && content ? { content } : {}),
    model: firstText(message.model_id, message.model_id_alt),
  };
}

/**
 * Legacy user messages (runtime <= 0.15.2) carry no semantics object; the
 * fallback is structural, never content-based: synthetic or runtime-injected
 * messages are background notifications, summaries are compact markers, and
 * plain text is a real user turn.
 */
function legacyUserFallbackKind(message) {
  if (message.synthetic === 1 || message.has_runtime_message === 1 || message.has_origin_meta === 1) {
    return "background_notification";
  }
  if (message.has_summary === 1) return "compact_summary";
  return "real_user";
}

function messageFrameEvents(frame, sourceRef, options) {
  const message = frame.message ?? {};
  const parts = Array.isArray(frame.parts) ? frame.parts : [];
  const usageRows = Array.isArray(frame.usage) ? frame.usage : [];
  const events = [];
  const base = frameBase(sourceRef, normalizeTimestamp(message.time_created));
  const role = firstText(message.role);
  const ref = { ...sourceRef, line: message.sequence ?? null };

  if (role === "user") {
    const origin = firstText(message.semantics_origin);
    const kind = firstText(message.semantics_kind);
    if (message.has_semantics === 1) {
      if (origin === "real_user") {
        events.push(userEventFromFrame(message, parts, base, ref, options));
      } else {
        const label = kind ?? origin ?? "user_message";
        events.push(metadataEvent(base, ref, `metadata.${label}`, label));
      }
    } else {
      const legacy = legacyUserFallbackKind(message);
      if (legacy === "real_user") {
        events.push(userEventFromFrame(message, parts, base, ref, options));
      } else {
        events.push(metadataEvent(base, ref, `metadata.${legacy}`, legacy));
      }
    }
  } else if (role === "assistant") {
    const assistantEvent = assistantEventFromFrame(message, parts, base, ref, options);
    if (assistantEvent) events.push(assistantEvent);
    const finish = firstText(message.finish);
    if (finish && !FINISH_SILENT_STATUSES.has(finish)) {
      const finishEvent = metadataEvent(base, ref, "metadata.assistant_finish", `assistant finish ${finish}`);
      finishEvent.finish = finish;
      events.push(finishEvent);
    }
    // Sessions without model_usage rows fall back to the transcript: an
    // assistant message carrying an error object yields the failure event,
    // using only error.name.
    if (frame.sessionHasModelUsage === false && firstText(message.error_name)) {
      events.push({
        ...base,
        type: "metadata.model_request_failed",
        category: "metadata",
        status: "error",
        errorType: firstText(message.error_name),
        evidenceRef: evidenceRef(ref, "metadata.model_request_failed"),
        summary: "model request failed",
      });
    }
  } else {
    events.push(metadataEvent(base, ref, `metadata.${role || "message"}`, role || "message"));
  }

  for (const part of parts) {
    const partBase = {
      ...base,
      timestamp: normalizeTimestamp(part.time_created) ?? base.timestamp,
    };
    const partRef = { ...ref, seq: part.sequence ?? null };
    switch (part.part_type) {
      case "tool":
        events.push(...toolPartEvents(part, partBase, partRef, options, frame.toolUsageByCallId ?? new Map()));
        break;
      case "text":
      case "reasoning":
      case "step-start":
        // Consumed at message level (text) or intentionally eventless.
        break;
      case "step-finish":
        events.push(...stepFinishEvents(
          part,
          partBase,
          partRef,
          frame.sessionHasModelUsage !== false,
          firstText(message.model_id, message.model_id_alt),
          // A failed assistant turn must not also emit fallback usage for the
          // same request (AC-8: failure events, not usage, without model_usage).
          Boolean(frame.sessionHasModelUsage === false && firstText(message.error_name)),
        ));
        break;
      case "timeline":
        events.push(...timelineEvents(part, partBase, partRef));
        break;
      case "compaction":
        events.push(...compactionStatsEvent(part, partBase, partRef));
        break;
      case "file":
        // Type-only: filename, mime, url, and source bytes never leave SQL.
        events.push(metadataEvent(partBase, partRef, "metadata.file", "file part"));
        break;
      default:
        if (firstText(part.part_type)) {
          events.push(metadataEvent(partBase, partRef, `metadata.${part.part_type}`, part.part_type));
        }
        break;
    }
  }

  for (const row of usageRows) {
    events.push(...usageRowToEvents(row, { ...ref, seq: null }));
  }
  return events;
}

function sessionFrameEvents(frame, sourceRef) {
  const events = [];
  for (const row of Array.isArray(frame.usage) ? frame.usage : []) {
    events.push(...usageRowToEvents(row, sourceRef));
  }
  for (const row of Array.isArray(frame.sessionInputs) ? frame.sessionInputs : []) {
    const base = frameBase(sourceRef, normalizeTimestamp(row.time_created));
    const kind = firstText(row.kind) ?? "unknown";
    events.push({
      ...base,
      type: "metadata.session_input",
      category: "metadata",
      kind,
      ...(firstText(row.delivery) ? { delivery: firstText(row.delivery) } : {}),
      ...(firstText(row.status) ? { status: firstText(row.status) } : {}),
      evidenceRef: evidenceRef(sourceRef, "metadata.session_input"),
      summary: `session input ${kind}`,
    });
  }
  for (const row of Array.isArray(frame.sessionEntries) ? frame.sessionEntries : []) {
    const base = frameBase(sourceRef, normalizeTimestamp(row.time_created));
    const type = firstText(row.type) ?? "unknown";
    events.push({
      ...base,
      type: `metadata.session_entry.${type}`,
      category: "metadata",
      sessionEntryType: type,
      evidenceRef: evidenceRef(sourceRef, `metadata.session_entry.${type}`),
      summary: `session entry ${type}`,
    });
  }
  return events;
}

function compareEvents(left, right) {
  const leftTime = timestampMillis(left.timestamp) ?? 0;
  const rightTime = timestampMillis(right.timestamp) ?? 0;
  if (leftTime !== rightTime) return leftTime - rightTime;
  const leftLine = Number(left.evidenceRef?.line ?? 0);
  const rightLine = Number(right.evidenceRef?.line ?? 0);
  if (leftLine !== rightLine) return leftLine - rightLine;
  const leftSeq = Number(left.evidenceRef?.seq ?? 0);
  const rightSeq = Number(right.evidenceRef?.seq ?? 0);
  if (leftSeq !== rightSeq) return leftSeq - rightSeq;
  const leftPhase = LIFECYCLE_ORDER[left.lifecyclePhase] ?? 2;
  const rightPhase = LIFECYCLE_ORDER[right.lifecyclePhase] ?? 2;
  if (leftPhase !== rightPhase) return leftPhase - rightPhase;
  return String(left.type).localeCompare(String(right.type));
}

function dedupeEvents(events) {
  const seen = new Set();
  return events.filter((event) => {
    const key = event.toolInvocationId && event.lifecyclePhase
      ? `${event.sessionId}:${event.type}:${event.lifecyclePhase}:${event.toolInvocationId}`
      : `${event.sessionId}:${event.type}:${event.timestamp}:${event.evidenceRef?.line ?? ""}:${event.evidenceRef?.seq ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function hydrateSessionRows(db, sessionId, options) {
  const schema = probeSchema(db);
  let hasModelUsageRows = false;
  let usageRows = [];
    if (schema.tables.has("model_usage")) {
    try {
      hasModelUsageRows = Boolean(
        db.prepare("select 1 from model_usage where session_id = ? limit 1").get(sessionId),
      );
      if (hasModelUsageRows) {
        usageRows = db.prepare(modelUsageSelect(schema.columns.get("model_usage") ?? new Set())).all(sessionId);
      }
    } catch {
      // A broken model_usage query must not flip the session to the
      // step-finish fallback: rethrow so readSession fails closed instead of
      // double-counting a partial hydration as the wrong usage basis.
      throw new Error("Zcode model_usage query failed");
    }
  }
  const messages = db.prepare(messageSelect()).all(sessionId);
  const parts = db.prepare(partSelect(includeTextFlags(options))).all(sessionId);
  const partsByMessage = new Map();
  for (const part of parts) {
    const group = partsByMessage.get(part.message_id) ?? [];
    group.push(part);
    partsByMessage.set(part.message_id, group);
  }
  const toolUsageByCallId = new Map();
  if (schema.tables.has("tool_usage")) {
    try {
      const rows = db.prepare(toolUsageSelect(schema.columns.get("tool_usage") ?? new Set())).all(sessionId);
      // UNIQUE (session_id, tool_call_id) upstream; tolerate duplicates anyway
      // with first-row-by (started_at, id) wins.
      for (const row of rows) {
        if (!row.tool_call_id || toolUsageByCallId.has(row.tool_call_id)) continue;
        toolUsageByCallId.set(row.tool_call_id, row);
      }
    } catch {
      // enrichment is optional; a broken tool_usage table degrades silently
    }
  }
  const sessionInputs = schema.tables.has("session_input")
    ? db.prepare(sessionInputSelect(schema.columns.get("session_input") ?? new Set())).all(sessionId)
    : [];
  const sessionEntries = schema.tables.has("session_entry")
    ? db.prepare(sessionEntrySelect()).all(sessionId)
    : [];
  const messageIds = new Set(messages.map((entry) => entry.id));
  const orphanUsage = [];
  const usageByMessage = new Map();
  for (const row of usageRows) {
    const assistantMessageId = firstText(row.assistant_message_id);
    // Rows without an assistant message (title generation, compaction) and
    // rows pointing at a message this projection did not select are emitted
    // at the session level so no usage row is silently dropped.
    if (!assistantMessageId || !messageIds.has(assistantMessageId)) {
      orphanUsage.push(row);
      continue;
    }
    const group = usageByMessage.get(assistantMessageId) ?? [];
    group.push(row);
    usageByMessage.set(assistantMessageId, group);
  }
  return {
    schema,
    messages,
    partsByMessage,
    usageByMessage,
    orphanUsage,
    toolUsageByCallId,
    sessionInputs,
    sessionEntries,
    hasModelUsageRows,
  };
}

// ---------------------------------------------------------------------------
// Coverage
// ---------------------------------------------------------------------------

function buildZcodeSourceCoverage({ root, matched, inWindow, unreadable, schema, requestedWindow }) {
  const modelUsageTableObserved = Boolean(schema?.tables.has("model_usage"));
  const toolUsageTableObserved = Boolean(schema?.tables.has("tool_usage"));
  const timeUnobserved = matched.filter((entry) => !entry.firstSeen && !entry.lastSeen).length;
  let status = "observed";
  if (unreadable) status = "unobserved";
  else if (!root?.exists || matched.length === 0) status = "absent";
  else if (inWindow.length === 0 && requestedWindow && timeUnobserved === 0) status = "out-of-window";
  else if (inWindow.length === 0) status = "unobserved";
  else if (!modelUsageTableObserved || !toolUsageTableObserved) status = "partial";
  return {
    status,
    transcript: {
      sourceAvailable: Boolean(root?.exists),
      workspaceSessions: matched.length,
      inWindowSessions: inWindow.length,
      outOfWindowSessions: Math.max(matched.length - inWindow.length - timeUnobserved, 0),
      timeUnobservedSessions: timeUnobserved,
      relevantSessions: inWindow.length,
      withConversation: 0,
      withRequest: 0,
      // ZCode has no terminal-only source, so this is a measured zero.
      terminalOnly: 0,
      unreadable: unreadable ? 1 : 0,
      modelUsageTableObserved,
      toolUsageTableObserved,
    },
    usage: {
      modelUsageTableObserved,
      toolUsageTableObserved,
    },
  };
}

function buildInventoryCoverage(scope, ctx = {}) {
  const root = (Array.isArray(ctx.roots) ? ctx.roots : []).find((entry) => entry.kind === "zcode-session-db");
  const discovered = Array.isArray(ctx.discoveredSessions) ? ctx.discoveredSessions : [];
  const eligible = Array.isArray(ctx.eligibleSessions) ? ctx.eligibleSessions : discovered;
  const hasEvents = Array.isArray(ctx.events) && ctx.events.length > 0;
  const status = !root?.exists ? "absent" : hasEvents ? "observed" : "unobserved";
  return {
    status,
    transcript: {
      sourceAvailable: Boolean(root?.exists),
      workspaceSessions: discovered.length,
      inWindowSessions: eligible.length,
      outOfWindowSessions: 0,
      timeUnobservedSessions: 0,
      relevantSessions: eligible.length,
      withConversation: 0,
      withRequest: 0,
      terminalOnly: 0,
      unreadable: 0,
    },
    usage: {},
  };
}

// ---------------------------------------------------------------------------
// Analyzer
// ---------------------------------------------------------------------------

export class ZcodeSessionAnalyzer extends SessionAnalyzer {
  currentSessionId() {
    const value = process.env.ZCODE_SESSION_ID;
    return value && value.trim().length > 0 ? value : undefined;
  }

  async resolveScope(options = {}) {
    const since = normalizeCliDate(options.since, false);
    const until = normalizeCliDate(options.until, true);
    const workspace = normalizeWorkspace(options.workspace);
    const workspaceMatchScope = workspaceMatchScopeFromOptions(options);
    const paths = resolveZcodePaths(options);
    return {
      platform: "zcode",
      workspace,
      home: paths.dataRoot,
      sessionDbPath: paths.sessionDbPath,
      since: since.label,
      sinceTime: since.time,
      until: until.label,
      untilTime: until.time,
      sessionId: options["session-id"] ?? options.sessionId ?? options._?.[0] ?? null,
      includeGlobalCapabilities: parseBooleanFlag(options["include-global-capabilities"] ?? false),
      _workspaceMatchScope: workspaceMatchScope,
      _zcodePaths: paths,
    };
  }

  async discoverSourceRoots(scope) {
    const dbPath = scope.sessionDbPath;
    let exists = false;
    if (dbPath) {
      try {
        exists = statSync(dbPath).isFile();
      } catch {
        exists = false;
      }
    }
    return [{
      id: "zcode-session-db",
      kind: "zcode-session-db",
      role: "session-transcript",
      path: dbPath ?? "",
      paths: dbPath ? [dbPath] : [],
      optional: false,
      enabled: true,
      workspaceScoped: false,
      coverage: "primary",
      exists,
    }];
  }

  async discoverSessions(scope, roots) {
    const root = roots.find((entry) => entry.kind === "zcode-session-db");
    const dbPath = scope.sessionDbPath;
    const matched = [];
    let schema = null;
    let unreadable = false;
    if (root?.exists && dbPath) {
      try {
        const result = await withZcodeDatabase(dbPath, (db) => {
          const probed = probeSchema(db);
          const sessionColumns = probed.columns.get("session") ?? new Set();
          // Discovery reads only the session table (plus the schema probe);
          // titles, summaries, and message content are never touched here.
          const rows = db.prepare(sessionSelect(sessionColumns)).all();
          return { probed, rows };
        });
        schema = result.probed;
        for (const row of result.rows) {
          if (row.time_deleted !== null && row.time_deleted !== undefined) continue;
          if (scope.sessionId && row.id !== scope.sessionId) continue;
          if (!isScopedWorkspaceMatch(row.directory, scope)) continue;
          const firstSeen = normalizeTimestamp(row.time_created);
          const lastSeen = normalizeTimestamp(row.time_updated) ?? firstSeen;
          matched.push({ row, firstSeen, lastSeen });
        }
      } catch {
        unreadable = true;
        // AC-4: fail closed with an explicit warning; never fall back to
        // another directory and never throw.
        root.warnings = [{
          code: "zcode-session-db-unreadable",
          message: "ZCode session database could not be opened read-only",
          source: root.id,
        }];
      }
    }

    const requestedWindow = scope.sinceTime !== null || scope.untilTime !== null;
    const inWindow = matched.filter(({ firstSeen, lastSeen }) => {
      const timestamp = lastSeen ?? firstSeen;
      if (requestedWindow && !timestamp) return false;
      return withinTimeRange(timestamp, scope);
    });

    const sessions = inWindow.map(({ row, firstSeen, lastSeen }) => {
      const taskType = firstText(row.task_type) ?? "interactive";
      const isSubagent = taskType === "subagent_child";
      const parentSessionId = isSubagent && firstText(row.parent_id) ? firstText(row.parent_id) : null;
      const forkedFromSessionId = taskType === "fork" && firstText(row.parent_id)
        ? firstText(row.parent_id)
        : null;
      const session = {
        sessionId: row.id,
        workspace: scope.workspace,
        firstSeen,
        lastSeen,
        sourceKinds: ["zcode-session-db"],
        sourceRefs: [{
          kind: "zcode-session-db",
          role: "session-transcript",
          path: dbPath,
          cwd: row.directory,
          firstSeen,
          lastSeen,
        }],
        runtimeVersion: firstText(row.version),
        taskType,
        isSubagent,
        ...(parentSessionId ? { parentSessionId } : {}),
        ...(forkedFromSessionId ? { forkedFromSessionId } : {}),
      };
      return bindSessionWorkspaceCwds(session, [row.directory]);
    }).sort((left, right) => (timestampMillis(right.lastSeen) ?? 0) - (timestampMillis(left.lastSeen) ?? 0));

    scope._zcodeSchema = schema;
    scope._zcodeSourceCoverage = buildZcodeSourceCoverage({
      root,
      matched,
      inWindow: sessions,
      unreadable,
      schema,
      requestedWindow,
    });
    return sessions;
  }

  normalizeEvent(raw, sourceRef, options = {}) {
    return this.normalizeEvents(raw, sourceRef, options)[0] ?? null;
  }

  normalizeEvents(raw, sourceRef, options = {}) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    if (raw.message) return messageFrameEvents(raw, sourceRef, options);
    if (raw.sessionInputs || raw.sessionEntries || raw.usage) {
      return sessionFrameEvents(raw, sourceRef);
    }
    return [];
  }

  async readWorkspacePreflight(session, scope, options = {}) {
    const dbPath = session.sourceRefs?.[0]?.path ?? scope.sessionDbPath ?? null;
    if (!dbPath) return { events: [], truncated: true };
    const requested = Number(options.workspacePreflightMaxLines);
    const limit = Number.isFinite(requested) && requested > 0 ? Math.trunc(requested) : 2_000;
    const identityCwd = sessionWorkspaceCwd(session, scope._workspaceMatchScope);
    try {
      return await withZcodeDatabase(dbPath, (db) => {
        // Bounded projection: only trusted file-path facts for root-cwd
        // qualification; no command text, no content, no usage.
        const rows = db.prepare(preflightSelect()).all(session.sessionId, limit + 1);
        const events = rows.map((row) => {
          const filePath = filePathOf(row);
          return {
            sessionId: session.sessionId,
            timestamp: normalizeTimestamp(row.tool_start) ?? normalizeTimestamp(row.time_created),
            sourceKind: "zcode-session-db",
            planningScope: "workspace",
            cwd: identityCwd ?? null,
            type: "tool.call",
            category: "tool",
            lifecyclePhase: "request",
            toolName: firstText(row.tool_name) ?? "unknown-tool",
            ...(firstText(row.call_id) ? { toolInvocationId: firstText(row.call_id) } : {}),
            ...(filePath ? { filePath } : {}),
            evidenceRef: {
              kind: "zcode-session-db",
              path: dbPath,
              line: null,
              seq: row.sequence ?? null,
              type: "tool.call",
            },
            summary: "workspace preflight probe",
          };
        });
        return { events, truncated: rows.length > limit };
      });
    } catch {
      return { events: [], truncated: true };
    }
  }

  async readSession(session, scope, options = {}) {
    const dbPath = session.sourceRefs?.[0]?.path ?? scope.sessionDbPath ?? null;
    if (!dbPath) return markSessionReadCoverage([], { truncated: true });
    const identityCwd = sessionWorkspaceCwd(session, scope._workspaceMatchScope);
    const sourceRef = {
      kind: "zcode-session-db",
      path: dbPath,
      sessionId: session.sessionId,
      cwd: identityCwd ?? session.workspaceCwd ?? null,
      isSubagent: session.isSubagent === true,
      parentSessionId: session.parentSessionId ?? null,
      forkedFromSessionId: session.forkedFromSessionId ?? null,
    };
    let events;
    try {
      events = await withZcodeDatabase(dbPath, (db) => {
        const hydrated = hydrateSessionRows(db, session.sessionId, options);
        const events = [];
        for (const message of hydrated.messages) {
          events.push(...messageFrameEvents({
            message,
            parts: hydrated.partsByMessage.get(message.id) ?? [],
            usage: hydrated.usageByMessage.get(message.id) ?? [],
            sessionHasModelUsage: hydrated.hasModelUsageRows,
            toolUsageByCallId: hydrated.toolUsageByCallId,
          }, sourceRef, options));
        }
        events.push(...sessionFrameEvents({
          usage: hydrated.orphanUsage,
          sessionInputs: hydrated.sessionInputs,
          sessionEntries: hydrated.sessionEntries,
        }, sourceRef));
        return events.filter((event) => withinTimeRange(event.timestamp, scope));
      });
    } catch {
      // The database became unreadable between discovery and hydration; fail
      // closed to an empty truncated read instead of crashing the command.
      return markSessionReadCoverage([], { truncated: true });
    }
    const sorted = dedupeEvents(events).sort(compareEvents);
    return markSessionReadCoverage(sorted, { truncated: false });
  }

  async analysisWarnings(scope, _roots, _sessions) {
    const warnings = [];
    for (const diagnostic of scope._zcodePaths?.diagnostics ?? []) {
      warnings.push({ code: diagnostic.code, message: diagnostic.message });
    }
    const schema = scope._zcodeSchema;
    if (schema) {
      if (!schema.tables.has("model_usage")) {
        warnings.push({
          code: "zcode-usage-tables-missing",
          message: "ZCode session database has no model_usage table; usage falls back to step-finish tokens",
        });
      }
      if (!schema.tables.has("tool_usage")) {
        warnings.push({
          code: "zcode-tool-usage-table-missing",
          message: "ZCode session database has no tool_usage table; tool events are not enriched",
        });
      }
    }
    return warnings;
  }

  async factsSourceCoverage(scope, ctx = {}) {
    const base = scope._zcodeSourceCoverage ?? buildInventoryCoverage(scope, ctx);
    const eligible = Array.isArray(ctx.eligibleSessions) ? ctx.eligibleSessions : [];
    const eligibleIds = new Set(eligible.map((session) => session?.sessionId).filter(Boolean));
    const conversations = new Set();
    const requests = new Set();
    const fallbackSessions = new Set();
    let modelUsageRequests = 0;
    let stepFinishRequests = 0;
    for (const event of Array.isArray(ctx.events) ? ctx.events : []) {
      if (!eligibleIds.has(event?.sessionId)) continue;
      if (event.type === "user" && event.userPrompt === true) conversations.add(event.sessionId);
      if (event.type === MODEL_RESPONSE_EVENT_TYPE) {
        requests.add(event.sessionId);
        if (event.usageSource === USAGE_SOURCE_STEP_FINISH) {
          fallbackSessions.add(event.sessionId);
          stepFinishRequests += 1;
        } else {
          modelUsageRequests += 1;
        }
      }
    }
    const usageSource = modelUsageRequests > 0
      ? USAGE_SOURCE_MODEL_USAGE
      : stepFinishRequests > 0
        ? USAGE_SOURCE_STEP_FINISH
        : null;
    return {
      ...base,
      transcript: {
        ...base.transcript,
        withConversation: conversations.size,
        withRequest: requests.size,
      },
      usage: {
        ...base.usage,
        usageSource,
        fallbackUsageSessions: fallbackSessions.size,
      },
    };
  }

  async analyze(options = {}) {
    return runProviderAnalysis(this, options, { platform: "zcode", adapterVersion: "zcode-v1" });
  }
}

export async function main(argv = process.argv.slice(2)) {
  const { command = "sessions", options } = parseArgs(argv);
  const analyzer = new ZcodeSessionAnalyzer();
  const result = await runProviderCommand(analyzer, command, options);
  await emitProviderResult({ provider: "ZCode", command, options, result });
  return result;
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  main().catch((error) => {
    process.stderr.write(`zcode session-analysis failed: ${error.stack ?? error.message}\n`);
    process.exitCode = 1;
  });
}
