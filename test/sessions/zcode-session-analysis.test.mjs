import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "vitest";

import { HOST_CAPABILITIES, getHostDescriptor, hostIdsFor } from "../../scripts/host-support/index.mjs";
import { SUPPORTED_SESSION_PLATFORMS } from "../../scripts/session-analysis/analyzer.mjs";
import { runProviderCommand } from "../../scripts/session-analysis/provider-runner.mjs";
import {
  ZcodeSessionAnalyzer,
  resolveZcodePaths,
} from "../../scripts/session-analysis/platforms/zcode.mjs";

// Facts mode adds an implicit `until` at the current wall clock, so fixture
// timestamps must stay strictly in the past regardless of timezone or suite
// start time. Anchor one hour before the real current time and accept the
// small chance that a long run crosses midnight backwards (never forwards).
const BASE_TIME = (() => {
  const anchor = new Date(Date.now() - 60 * 60 * 1000);
  return Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), anchor.getUTCDate(), anchor.getUTCHours(), 0, 0);
})();

const CANARY = Object.freeze({
  userText: "ZCANARY-USER-PROMPT-0d0f",
  injectedText: "ZCANARY-INJECTED-MESSAGE-1e1f",
  assistantText: "ZCANARY-ASSISTANT-TEXT-2d2f",
  reasoning: "ZCANARY-REASONING-TEXT-3d3f",
  toolInput: "ZCANARY-TOOL-INPUT-4d4f",
  toolOutput: "ZCANARY-TOOL-OUTPUT-5e5f",
  toolError: "ZCANARY-TOOL-ERROR-6f6f",
  title: "ZCANARY-SESSION-TITLE-7a7f",
  summary: "ZCANARY-SESSION-SUMMARY-8b8f",
  payload: "ZCANARY-SESSION-INPUT-PAYLOAD-9c9f",
  entryData: "ZCANARY-SESSION-ENTRY-DATA-adaf",
  errorMessage: "ZCANARY-MODEL-ERROR-MESSAGE-bebf",
});

const CANARY_VALUES = Object.values(CANARY);
const USER_CANARIES = new Set([CANARY.userText]);

function canariesOutsideUserPrompt(value) {
  if (typeof value !== "string") return [];
  return CANARY_VALUES.filter((canary) => value.includes(canary) && !USER_CANARIES.has(canary));
}

async function withTempDir(name, fn) {
  const root = await mkdtemp(path.join(os.tmpdir(), `bh-zcode-${name}-`));
  try {
    return await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function writeJson(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value)}\n`);
}

function epoch(offsetMinutes) {
  return BASE_TIME + offsetMinutes * 60_000;
}

function createSchema(db, { tables = null } = {}) {
  const omitted = new Set(tables ?? []);
  db.exec(`
    create table session (
      id text primary key,
      directory text not null,
      time_created integer not null,
      time_updated integer not null,
      parent_id text,
      version text,
      task_type text,
      time_deleted integer
    );
    create table message (
      id text primary key,
      session_id text not null,
      sequence integer not null,
      time_created integer not null,
      time_updated integer,
      data text not null
    );
    create table part (
      id text primary key,
      session_id text not null,
      message_id text not null,
      sequence integer not null,
      time_created integer not null,
      time_updated integer,
      data text not null
    );
  `);
  if (!omitted.has("model_usage")) {
    db.exec(`
      create table model_usage (
        id text primary key,
        session_id text not null,
        assistant_message_id text,
        query_source text,
        model_id text,
        agent text,
        mode text,
        status text not null,
        error_type text,
        error_message text,
        retry_count integer,
        started_at integer not null,
        input_tokens integer,
        output_tokens integer,
        reasoning_tokens integer,
        cache_creation_input_tokens integer,
        cache_read_input_tokens integer,
        computed_total_tokens integer
      );
      create index idx_model_usage_session on model_usage(session_id, started_at);
    `);
  }
  if (!omitted.has("tool_usage")) {
    db.exec(`
      create table tool_usage (
        id text primary key,
        session_id text not null,
        tool_call_id text not null,
        tool_name text,
        status text,
        started_at integer not null,
        completed_at integer,
        duration_ms integer,
        read_only integer,
        destructive integer,
        approval_status text,
        retry_count integer,
        truncated integer,
        unique (session_id, tool_call_id)
      );
    `);
  }
  if (!omitted.has("session_input")) {
    db.exec(`
      create table session_input (
        id text primary key,
        session_id text not null,
        kind text,
        delivery text,
        status text,
        payload text,
        time_created integer not null
      );
    `);
  }
  if (!omitted.has("session_entry")) {
    db.exec(`
      create table session_entry (
        id text primary key,
        session_id text not null,
        type text,
        data text,
        time_created integer not null
      );
    `);
  }
}

function insertSession(db, session) {
  db.prepare(`
    insert into session (id, directory, time_created, time_updated, parent_id, version, task_type, time_deleted)
    values (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    session.id,
    session.directory,
    session.created ?? epoch(0),
    session.updated ?? epoch(30),
    session.parentId ?? null,
    session.version ?? "0.18.4",
    session.taskType ?? "interactive",
    session.deleted ?? null,
  );
}

function insertMessage(db, sessionId, message) {
  db.prepare(`
    insert into message (id, session_id, sequence, time_created, time_updated, data)
    values (?, ?, ?, ?, ?, ?)
  `).run(
    message.id,
    sessionId,
    message.sequence,
    message.time ?? epoch(1),
    null,
    JSON.stringify(message.data),
  );
}

function insertPart(db, sessionId, part) {
  db.prepare(`
    insert into part (id, session_id, message_id, sequence, time_created, time_updated, data)
    values (?, ?, ?, ?, ?, ?, ?)
  `).run(
    part.id,
    sessionId,
    part.messageId,
    part.sequence,
    part.time ?? epoch(2),
    null,
    JSON.stringify(part.data),
  );
}

function insertModelUsage(db, sessionId, row) {
  db.prepare(`
    insert into model_usage (
      id, session_id, assistant_message_id, query_source, model_id, agent, mode,
      status, error_type, error_message, retry_count, started_at,
      input_tokens, output_tokens, reasoning_tokens,
      cache_creation_input_tokens, cache_read_input_tokens, computed_total_tokens
    ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.id,
    sessionId,
    row.assistantMessageId ?? null,
    row.querySource ?? "main_turn",
    row.modelId ?? "glm-5.3",
    row.agent ?? null,
    row.mode ?? null,
    row.status,
    row.errorType ?? null,
    row.errorMessage ?? CANARY.errorMessage,
    row.retryCount ?? 0,
    row.startedAt ?? epoch(3),
    row.inputTokens ?? null,
    row.outputTokens ?? null,
    row.reasoningTokens ?? 0,
    row.cacheCreation ?? 0,
    row.cacheRead ?? 0,
    row.totalTokens ?? null,
  );
}

function insertToolUsage(db, sessionId, row) {
  db.prepare(`
    insert into tool_usage (
      id, session_id, tool_call_id, tool_name, status, started_at, completed_at,
      duration_ms, read_only, destructive, approval_status, retry_count, truncated
    ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.id,
    sessionId,
    row.toolCallId,
    row.toolName ?? "Read",
    row.status ?? "completed",
    row.startedAt ?? epoch(2),
    row.completedAt ?? epoch(3),
    row.durationMs ?? null,
    row.readOnly ?? 1,
    row.destructive ?? 0,
    row.approvalStatus ?? null,
    row.retryCount ?? 0,
    row.truncated ?? 0,
  );
}

function insertSessionInput(db, sessionId, row) {
  db.prepare(`
    insert into session_input (id, session_id, kind, delivery, status, payload, time_created)
    values (?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.id,
    sessionId,
    row.kind ?? "prompt",
    row.delivery ?? "stdio",
    row.status ?? "delivered",
    row.payload ?? JSON.stringify({ text: CANARY.payload }),
    row.time ?? epoch(1),
  );
}

function insertSessionEntry(db, sessionId, row) {
  db.prepare(`
    insert into session_entry (id, session_id, type, data, time_created)
    values (?, ?, ?, ?, ?)
  `).run(
    row.id,
    sessionId,
    row.type ?? "checkpoint",
    row.data ?? JSON.stringify({ text: CANARY.entryData }),
    row.time ?? epoch(2),
  );
}

async function createSessionDb(filePath, {
  tables = null,
  sessions = [],
  messages = [],
  parts = [],
  modelUsage = [],
  toolUsage = [],
  sessionInputs = [],
  sessionEntries = [],
  walMode = false,
} = {}) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await rm(filePath, { force: true });
  await rm(`${filePath}-wal`, { force: true });
  await rm(`${filePath}-shm`, { force: true });
  const db = new DatabaseSync(filePath);
  try {
    createSchema(db, { tables });
    if (walMode) db.exec("pragma journal_mode = wal");
    for (const session of sessions) insertSession(db, session);
    for (const message of messages) insertMessage(db, message.sessionId, message);
    for (const part of parts) insertPart(db, part.sessionId, part);
    for (const row of modelUsage) insertModelUsage(db, row.sessionId, row);
    for (const row of toolUsage) insertToolUsage(db, row.sessionId, row);
    for (const row of sessionInputs) insertSessionInput(db, row.sessionId, row);
    for (const row of sessionEntries) insertSessionEntry(db, row.sessionId, row);
  } finally {
    db.close();
  }
}

function standardFrame(sessionId) {
  return {
    sessions: [{ id: sessionId, directory: process.cwd(), created: epoch(0), updated: epoch(30) }],
    messages: [
      {
        id: `${sessionId}-m1`,
        sessionId,
        sequence: 1,
        data: {
          role: "user",
          semantics: { origin: "real_user", kind: "user_message" },
          tools: { Bash: {} },
          modelSelection: { options: { reasoningLevel: "medium" }, modelId: "glm-5.3" },
          summary: { title: CANARY.title },
        },
      },
    ],
    parts: [
      {
        id: `${sessionId}-p1`,
        sessionId,
        messageId: `${sessionId}-m1`,
        sequence: 1,
        data: { type: "text", text: CANARY.userText },
      },
      {
        id: `${sessionId}-p2`,
        sessionId,
        messageId: `${sessionId}-m1`,
        sequence: 2,
        data: {
          type: "tool",
          tool: "Read",
          callID: `${sessionId}-call-1`,
          state: {
            status: "completed",
            time: { start: epoch(2), end: epoch(3) },
            input: { file_path: path.join(process.cwd(), "README.md") },
            output: CANARY.toolOutput,
          },
        },
      },
    ],
    toolUsage: [
      {
        id: `${sessionId}-tu1`,
        sessionId,
        toolCallId: `${sessionId}-call-1`,
        durationMs: 421,
        readOnly: 1,
        truncated: 0,
      },
    ],
    modelUsage: [
      {
        id: `${sessionId}-mu1`,
        sessionId,
        assistantMessageId: null,
        querySource: "session_title",
        status: "completed",
        inputTokens: 10,
        outputTokens: 5,
        reasoningTokens: 3,
        cacheRead: 2,
        totalTokens: 15,
        startedAt: epoch(4),
      },
    ],
    sessionInputs: [
      { id: `${sessionId}-si1`, sessionId, payload: "will-be-overwritten" },
    ],
    sessionEntries: [
      { id: `${sessionId}-se1`, sessionId, data: "will-be-overwritten" },
    ],
  };
}

async function analyzeDb(filePath, command, options = {}) {
  const analyzer = new ZcodeSessionAnalyzer();
  return analyzer.analyze({
    platform: "zcode",
    workspace: process.cwd(),
    // Explicit home makes the adapter read <home>/cli/db/db.sqlite without
    // consulting user config or ZCODE_* environment variables.
    home: path.dirname(path.dirname(filePath)),
    command,
    ...options,
  });
}

async function analyzeDbAtHome(home, command, options = {}) {
  if (command === "show" || command === "events") {
    // show/events run through the shared command wrapper, which owns the
    // session-id narrowing contract and always attaches hydrated events.
    const analyzer = new ZcodeSessionAnalyzer();
    return runProviderCommand(analyzer, command, {
      platform: "zcode",
      workspace: process.cwd(),
      home,
      ...options,
    });
  }
  const analyzer = new ZcodeSessionAnalyzer();
  return analyzer.analyze({
    platform: "zcode",
    workspace: process.cwd(),
    home,
    command,
    ...options,
  });
}

test("AC-1: zcode is registered across host-derived entry points without checkup", async () => {
  const descriptor = getHostDescriptor("zcode");
  assert.ok(descriptor);
  assert.equal(descriptor.homeOption, "zcode-home");
  assert.ok(SUPPORTED_SESSION_PLATFORMS.includes("zcode"));
  assert.ok(hostIdsFor(HOST_CAPABILITIES.SESSION_ANALYSIS).includes("zcode"));
  assert.ok(hostIdsFor(HOST_CAPABILITIES.AGENT_CUSTOMIZE).includes("zcode"));
  assert.ok(hostIdsFor(HOST_CAPABILITIES.EVIDENCE_BUNDLE).includes("zcode"));
  assert.ok(hostIdsFor(HOST_CAPABILITIES.REPORT_RENDERING).includes("zcode"));
  assert.ok(hostIdsFor(HOST_CAPABILITIES.CHECKUP).includes("zcode") === false);

  const previous = process.env.ZCODE_SESSION_ID;
  process.env.ZCODE_SESSION_ID = "env-session";
  try {
    assert.equal(new ZcodeSessionAnalyzer().currentSessionId(), "env-session");
  } finally {
    if (previous === undefined) delete process.env.ZCODE_SESSION_ID;
    else process.env.ZCODE_SESSION_ID = previous;
  }
});

test("AC-2: explicit home, env, config, and invalid relative db paths resolve independently", async () => {
  await withTempDir("paths", async (root) => {
    const envHome = path.join(root, "env-home");
    const configHome = path.join(root, "config-home");
    const configDb = path.join(root, "custom.sqlite");
    const explicitDb = path.join(root, "explicit.sqlite");
    await mkdtemp(envHome);
    await mkdtemp(configHome);
    const userHome = await mkdtemp(path.join(root, "user-home"));
    await writeJson(path.join(configHome, "cli", "config.json"), {
      storage: { sessionDbPath: explicitDb },
    });
    await writeJson(path.join(userHome, ".zcode", "cli", "config.json"), {
      storage: { dir: path.dirname(configHome), sessionDbPath: configDb },
    });

    const explicit = resolveZcodePaths({ home: configHome }, { env: {}, homeDir: userHome });
    assert.equal(explicit.sessionDbPath, path.normalize(explicitDb));
    assert.equal(explicit.homeSource, "option");

    const env = resolveZcodePaths({}, {
      env: { ZCODE_STORAGE_DIR: envHome },
      homeDir: userHome,
    });
    assert.equal(env.dataRoot, envHome);
    assert.equal(env.homeSource, "env:ZCODE_STORAGE_DIR");
    assert.equal(env.sessionDbPath, configDb);

    const envDb = resolveZcodePaths({}, {
      env: { ZCODE_SESSION_DB: explicitDb },
      homeDir: userHome,
    });
    assert.equal(envDb.sessionDbPath, path.normalize(explicitDb));
    assert.equal(envDb.dbSource, "env:ZCODE_SESSION_DB");

    const noEnv = resolveZcodePaths({}, { env: {}, homeDir: userHome });
    // The user config's storage.dir is relative to the user home, not an
    // absolute root, and config:storage.dir wins over the ~/.zcode default.
    assert.equal(noEnv.dataRoot, path.dirname(configHome));
    assert.equal(noEnv.homeSource, "config:storage.dir");
    assert.equal(noEnv.sessionDbPath, configDb);

    const relative = resolveZcodePaths({}, { env: {}, homeDir: userHome });
    await writeJson(path.join(userHome, ".zcode", "cli", "config.json"), {
      storage: { sessionDbPath: "relative.sqlite" },
    });
    const unresolved = resolveZcodePaths({}, { env: {}, homeDir: userHome });
    assert.equal(unresolved.sessionDbPath, path.join(userHome, ".zcode", "cli", "db", "db.sqlite"));
    assert.ok(unresolved.diagnostics.some((entry) => entry.code === "zcode-session-db-path-unresolved"));

    const missingExplicit = resolveZcodePaths({ home: path.join(root, "missing-home") }, {
      env: { ZCODE_SESSION_DB_PATH: explicitDb },
      homeDir: userHome,
    });
    assert.equal(missingExplicit.sessionDbPath, path.join(root, "missing-home", "cli", "db", "db.sqlite"));
    assert.notEqual(missingExplicit.sessionDbPath, explicitDb);
  });
});

test("AC-3: discovery honors workspace scope, deletion, and time windows on POSIX paths", async () => {
  await withTempDir("discovery", async (root) => {
    const home = path.join(root, "home");
    const dbPath = path.join(home, "cli", "db", "db.sqlite");
    const inside = process.cwd();
    const outside = path.join(root, "outside-workspace");
    await createSessionDb(dbPath, {
      sessions: [
        { id: "inside", directory: inside, created: epoch(0), updated: epoch(10) },
        { id: "deleted", directory: inside, created: epoch(0), updated: epoch(10), deleted: epoch(11) },
        { id: "outside", directory: outside, created: epoch(0), updated: epoch(10) },
        { id: "old-active", directory: inside, created: epoch(-100), updated: epoch(5) },
        { id: "new", directory: inside, created: epoch(20), updated: epoch(25) },
      ],
    });
    const analyzer = new ZcodeSessionAnalyzer();
    const scope = await analyzer.resolveScope({
      workspace: inside,
      home,
      since: new Date(epoch(1)).toISOString(),
      until: new Date(epoch(15)).toISOString(),
    });
    const roots = await analyzer.discoverSourceRoots(scope);
    const sessions = await analyzer.discoverSessions(scope, roots);
    assert.deepEqual(
      sessions.map((session) => session.sessionId).sort(),
      ["inside", "old-active"],
    );
    // Discovery matched three live workspace sessions; the time window
    // excludes only the session created after `until`.
    assert.equal(scope._zcodeSourceCoverage.transcript.workspaceSessions, 3);
  });
});

test("AC-3: workspace topology classifies Windows session directories without splitting on /", async () => {
  const requested = "C:\\repo\\packages\\app";
  const topology = {
    kind: "better-harness.workspace-topology",
    schemaVersion: 1,
    requestedWorkspace: requested,
    gitRoot: "C:\\repo",
    target: {
      kind: "workspace-member",
      route: "packages/app",
      memberRoute: "packages/app",
      memberMatch: "exact",
    },
  };
  const analyzer = new ZcodeSessionAnalyzer();
  const scope = await analyzer.resolveScope({
    workspace: requested,
    topology,
    home: path.join(os.tmpdir(), "bh-zcode-windows-home"),
  });
  // resolveScope normalizes the requested workspace against the host path
  // API, while discovery classification uses the topology's preserved
  // Windows convention for session.directory values.
  const directoryCases = new Map([
    ["C:\\repo\\packages\\app", "inside"],
    ["C:\\repo\\packages\\app\\nested", "inside"],
    ["C:\\repo", "root-candidate"],
    ["C:\\repo\\packages\\other", "outside"],
    ["D:\\other\\repo", "outside"],
  ]);

  await withTempDir("windows", async (root) => {
    const home = path.join(root, "home");
    const dbPath = path.join(home, "cli", "db", "db.sqlite");
    await createSessionDb(dbPath, {
      sessions: [...directoryCases].map(([directory], index) => ({
        id: `win-${index}`,
        directory,
        created: epoch(0),
        updated: epoch(1),
      })),
    });
    const windowsAnalyzer = new ZcodeSessionAnalyzer();
    const windowsScope = await windowsAnalyzer.resolveScope({
      workspace: requested,
      topology,
      home,
    });
    const roots = await windowsAnalyzer.discoverSourceRoots(windowsScope);
    const sessions = await windowsAnalyzer.discoverSessions(windowsScope, roots);
    const byDirectory = new Map(sessions.map((session) => [
      session.sourceRefs[0].cwd,
      session.sessionId,
    ]));
    assert.ok(byDirectory.has("C:\\repo\\packages\\app"));
    assert.ok(byDirectory.has("C:\\repo\\packages\\app\\nested"));
    // A git-root session stays discoverable as a root candidate; the shared
    // workspace qualification later decides whether it is admitted.
    assert.ok(byDirectory.has("C:\\repo"));
    assert.equal(byDirectory.has("C:\\repo\\packages\\other"), false);
    assert.equal(byDirectory.has("D:\\other\\repo"), false);
  });
});

test("AC-4: an unreadable database fails closed with a warning and no sessions", async () => {
  await withTempDir("unreadable", async (root) => {
    const home = path.join(root, "home");
    const dbPath = path.join(home, "cli", "db", "db.sqlite");
    await createSessionDb(dbPath, {
      sessions: [{ id: "blocked", directory: process.cwd() }],
    });
    await chmod(dbPath, 0o000);
    try {
      const result = await analyzeDbAtHome(home, "sources");
      assert.equal(result.sources[0].exists, true);
      assert.deepEqual(result.sessions, []);
      assert.ok(result.warnings.some((warning) => warning.code === "zcode-session-db-unreadable"));
    } finally {
      await chmod(dbPath, 0o600);
    }
  });
});

test("AC-4: missing usage tables degrade to partial transcript coverage with warnings", async () => {
  await withTempDir("missing-tables", async (root) => {
    const home = path.join(root, "home");
    const dbPath = path.join(home, "cli", "db", "db.sqlite");
    await createSessionDb(dbPath, {
      tables: ["model_usage", "tool_usage"],
      sessions: [{ id: "plain", directory: process.cwd() }],
      messages: [
        {
          id: "m1",
          sessionId: "plain",
          sequence: 1,
          data: { role: "user", semantics: { origin: "real_user", kind: "user_message" } },
        },
      ],
      parts: [
        {
          id: "p1",
          sessionId: "plain",
          messageId: "m1",
          sequence: 1,
          data: {
            type: "step-finish",
            reason: "stop",
            tokens: { input: 12, output: 3, total: 15 },
          },
        },
      ],
    });
    const result = await analyzeDbAtHome(home, "facts", { limit: 5 });
    assert.equal(result.kind, "session-core-facts");
    assert.equal(result.sourceCoverage.status, "partial");
    assert.ok(result.warningCodes.includes("zcode-usage-tables-missing"));
    assert.ok(result.warningCodes.includes("zcode-tool-usage-table-missing"));
    assert.equal(result.warningCodes.includes("zcode-session-db-unreadable"), false);
  });
});

test("AC-5: one real user input plus four injected messages yields exactly one user event", async () => {
  const analyzer = new ZcodeSessionAnalyzer();
  const sourceRef = {
    kind: "zcode-session-db",
    path: "unused.sqlite",
    sessionId: "ac5",
    cwd: process.cwd(),
  };
  const injectedKinds = [
    ["system_reminder", "system_reminder"],
    ["todo_reminder", "todo_reminder"],
    ["background_notification", "background_notification"],
    ["compact_summary", "compact_summary"],
  ];
  const frames = [
    {
      message: {
        id: "m1",
        sequence: 1,
        time_created: epoch(1),
        role: "user",
        has_semantics: 1,
        semantics_origin: "real_user",
        tool_catalog_size: 7,
        reasoning_effort: "medium",
        selected_model_primary: "glm-5.3",
      },
      parts: [{ part_type: "text", text_length: 27 }],
      sessionHasModelUsage: true,
      toolUsageByCallId: new Map(),
    },
    ...injectedKinds.map(([origin, kind], index) => ({
      message: {
        id: `mi${index}`,
        sequence: index + 2,
        time_created: epoch(2),
        role: "user",
        has_semantics: 1,
        semantics_origin: origin,
        semantics_kind: kind,
      },
      parts: [{ part_type: "text", text_length: 20 }],
      sessionHasModelUsage: true,
      toolUsageByCallId: new Map(),
    })),
    {
      message: {
        id: "legacy",
        sequence: 10,
        time_created: epoch(3),
        role: "user",
        has_semantics: 0,
        has_runtime_message: 1,
      },
      parts: [{ part_type: "text", text_length: 30 }],
      sessionHasModelUsage: true,
      toolUsageByCallId: new Map(),
    },
  ];
  const events = frames.flatMap((frame) => analyzer.normalizeEvents(frame, sourceRef, {}));
  const userEvents = events.filter((event) => event.type === "user");
  assert.equal(userEvents.length, 1);
  assert.equal(userEvents[0].toolCatalogSize, 7);
  assert.equal(userEvents[0].reasoningEffort, "medium");
  assert.equal(userEvents[0].selectedModel, "glm-5.3");
  assert.equal(userEvents[0].userPrompt, true);
  assert.ok(events.some((event) => event.type === "metadata.system_reminder"));
  assert.ok(events.some((event) => event.type === "metadata.todo_reminder"));
  assert.ok(events.some((event) => event.type === "metadata.background_notification"));
  assert.ok(events.some((event) => event.type === "metadata.compact_summary"));

  // Contract: `semantics.origin` is authoritative. If a host record claims
  // real_user with an injected kind, it still marks a real user turn.
  const originConflict = analyzer.normalizeEvents({
    message: {
      sequence: 20,
      time_created: epoch(5),
      role: "user",
      has_semantics: 1,
      semantics_origin: "real_user",
      semantics_kind: "system_reminder",
    },
    parts: [{ part_type: "text", text_length: 30 }],
    sessionHasModelUsage: true,
  }, sourceRef, {});
  assert.equal(originConflict.length, 1);
  assert.equal(originConflict[0].type, "user");

  const noText = analyzer.normalizeEvents({
    message: {
      sequence: 20,
      time_created: epoch(4),
      role: "user",
      has_semantics: 1,
      semantics_origin: "real_user",
      tool_catalog_size: 2,
    },
    parts: [],
    sessionHasModelUsage: true,
  }, sourceRef, {});
  assert.equal(noText.length, 1);
  assert.equal(noText[0].userPrompt, undefined);
  assert.equal(noText[0].contentLength, undefined);
});

test("AC-6: tool parts map terminal states without fabricating running results", async () => {
  await withTempDir("tool-states", async (root) => {
    const home = path.join(root, "home");
    const dbPath = path.join(home, "cli", "db", "db.sqlite");
    await createSessionDb(dbPath, {
      sessions: [{ id: "tools", directory: process.cwd() }],
      messages: [
        { id: "m1", sessionId: "tools", sequence: 1, data: { role: "user", semantics: { origin: "real_user", kind: "user_message" } } },
      ],
      parts: [
        {
          id: "p-completed",
          sessionId: "tools",
          messageId: "m1",
          sequence: 1,
          data: { type: "tool", tool: "Read", callID: "call-completed", state: { status: "completed", time: { start: epoch(1), end: epoch(2) } } },
        },
        {
          id: "p-error",
          sessionId: "tools",
          messageId: "m1",
          sequence: 2,
          data: { type: "tool", tool: "Bash", callID: "call-error", state: { status: "error", time: { start: epoch(3), end: epoch(4) } } },
        },
        {
          id: "p-cancelled",
          sessionId: "tools",
          messageId: "m1",
          sequence: 3,
          data: { type: "tool", tool: "Bash", callID: "call-cancelled", state: { status: "cancelled", time: { start: epoch(5), end: epoch(6) } } },
        },
        {
          id: "p-running",
          sessionId: "tools",
          messageId: "m1",
          sequence: 4,
          data: { type: "tool", tool: "Bash", callID: "call-running", state: { status: "running", time: { start: epoch(7) } } },
        },
      ],
      toolUsage: [
        { id: "tu1", sessionId: "tools", toolCallId: "call-completed", durationMs: 100, readOnly: 1, approvalStatus: "auto-approved", retryCount: 0 },
        {
          id: "tu2",
          sessionId: "tools",
          toolCallId: "call-error",
          status: "error",
          durationMs: 250,
          destructive: 1,
          truncated: 1,
        },
      ],
    });
    // Corrupt the matched row's status in place: a completed part must not
    // take destructive/duration enrichment from a row claiming error.
    const corruptDb = new DatabaseSync(dbPath);
    try {
      corruptDb
        .prepare("update tool_usage set status = ?, duration_ms = ?, destructive = ? where tool_call_id = ?")
        .run("error", 999, 1, "call-completed");
    } finally {
      corruptDb.close();
    }
    const result = await analyzeDbAtHome(home, "events", { "session-id": "tools" });
    const events = result.sessions[0].events;
    const calls = events.filter((event) => event.type === "tool.call");
    const results = events.filter((event) => event.type === "tool.result");
    assert.equal(calls.length, 4);
    assert.equal(results.length, 3);
    const completed = results.find((event) => event.toolInvocationId === "call-completed");
    const failed = results.find((event) => event.toolInvocationId === "call-error");
    const cancelled = results.find((event) => event.toolInvocationId === "call-cancelled");
    assert.equal(completed.success, true);
    assert.equal(completed.durationMs, undefined);
    assert.equal(completed.readOnly, undefined);
    assert.equal(completed.approvalStatus, undefined);
    assert.equal(completed.destructive, undefined);
    assert.equal(failed.success, false);
    assert.equal(failed.hasError, true);
    assert.equal(failed.durationMs, 250);
    assert.equal(failed.destructive, true);
    assert.equal(failed.truncated, true);
    assert.equal(cancelled.success, false);
    assert.ok(events.some((event) => event.type === "metadata.tool_unterminated" && event.toolInvocationId === "call-running"));
    assert.ok(results.every((event) => !event.toolInvocationId || calls.some((call) => call.toolInvocationId === event.toolInvocationId)));
  });
});

test("AC-7: model_usage is the usage basis and step-finish is only a fallback", async () => {
  await withTempDir("usage-basis", async (root) => {
    const home = path.join(root, "home");
    const dbPath = path.join(home, "cli", "db", "db.sqlite");
    await createSessionDb(dbPath, {
      sessions: [{ id: "model-usage-session", directory: process.cwd() }],
      messages: [
        { id: "m1", sessionId: "model-usage-session", sequence: 1, data: { role: "user", semantics: { origin: "real_user", kind: "user_message" } } },
        { id: "m2", sessionId: "model-usage-session", sequence: 2, data: { role: "assistant", modelId: "glm-5.3", finish: "stop" } },
      ],
      parts: [
        {
          id: "p1",
          sessionId: "model-usage-session",
          messageId: "m2",
          sequence: 1,
          data: { type: "step-finish", reason: "stop", tokens: { input: 99, output: 88, total: 187 } },
        },
      ],
      modelUsage: [
        {
          id: "mu1",
          sessionId: "model-usage-session",
          assistantMessageId: "m2",
          status: "completed",
          querySource: "main_turn",
          inputTokens: 20,
          outputTokens: 10,
          reasoningTokens: 5,
          cacheRead: 4,
          totalTokens: 30,
          startedAt: epoch(2),
        },
        {
          id: "mu2",
          sessionId: "model-usage-session",
          assistantMessageId: null,
          status: "completed",
          querySource: "session_title",
          inputTokens: 7,
          outputTokens: 3,
          reasoningTokens: 0,
          totalTokens: 10,
          startedAt: epoch(3),
        },
      ],
    });
    const result = await analyzeDbAtHome(home, "events", { "session-id": "model-usage-session" });
    const usage = result.sessions[0].events.filter((event) => event.type === "model.response.completed");
    assert.equal(usage.length, 2);
    assert.ok(usage.every((event) => event.usageSource === "zcode-model-usage"));
    assert.deepEqual(
      usage.map((event) => event.querySource).sort(),
      ["main_turn", "session_title"],
    );
    const mainTurn = usage.find((event) => event.querySource === "main_turn");
    assert.equal(mainTurn.modelUsage.totalTokens, 30);
    assert.equal(mainTurn.modelUsage.reasoningOutputTokens, 5);
    const title = usage.find((event) => event.querySource === "session_title");
    assert.equal(title.modelUsage.totalTokens, 10);

    const facts = await analyzeDbAtHome(home, "facts", { limit: 5 });
    // Facts mode hydrates with model_usage rows available, so the adapter must
    // not report the step-finish fallback warning.
    assert.equal(facts.warningCodes.includes("zcode-usage-tables-missing"), false);
    assert.equal(facts.warningCodes.includes("zcode-tool-usage-table-missing"), false);
  });

  await withTempDir("usage-fallback", async (root) => {
    const home = path.join(root, "home");
    const dbPath = path.join(home, "cli", "db", "db.sqlite");
    await createSessionDb(dbPath, {
      tables: ["model_usage"],
      sessions: [{ id: "fallback-session", directory: process.cwd() }],
      messages: [
        { id: "m1", sessionId: "fallback-session", sequence: 1, data: { role: "assistant", modelId: "glm-5.3", finish: "stop" } },
      ],
      parts: [
        {
          id: "p1",
          sessionId: "fallback-session",
          messageId: "m1",
          sequence: 1,
          data: { type: "step-finish", reason: "stop", tokens: { input: 40, output: 12, total: 52 } },
        },
      ],
    });
    const result = await analyzeDbAtHome(home, "events", { "session-id": "fallback-session" });
    const usage = result.sessions[0].events.filter((event) => event.type === "model.response.completed");
    assert.equal(usage.length, 1);
    assert.equal(usage[0].usageSource, "zcode-step-finish");
    const facts = await analyzeDbAtHome(home, "facts", { limit: 5 });
    // The missing model_usage table is surfaced to consumers as a warning;
    // facts candidates are privacy-projected and never carry usage events.
    assert.ok(facts.warningCodes.includes("zcode-usage-tables-missing"));
    assert.equal(JSON.stringify(facts).includes("zcode-step-finish"), false);
  });
});

test("AC-8: failed and cancelled model requests become metadata events without usage", async () => {
  await withTempDir("model-failures", async (root) => {
    const home = path.join(root, "home");
    const dbPath = path.join(home, "cli", "db", "db.sqlite");
    await createSessionDb(dbPath, {
      sessions: [{ id: "failures", directory: process.cwd() }],
      modelUsage: [
        {
          id: "mu-error",
          sessionId: "failures",
          status: "error",
          errorType: "rate_limited",
          retryCount: 2,
          querySource: "main_turn",
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
        },
        {
          id: "mu-cancelled",
          sessionId: "failures",
          status: "cancelled",
          querySource: "compact",
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          startedAt: epoch(4),
        },
      ],
    });
    const result = await analyzeDbAtHome(home, "events", { "session-id": "failures" });
    const events = result.sessions[0].events;
    const failures = events.filter((event) => event.type === "metadata.model_request_failed");
    assert.equal(failures.length, 2);
    assert.deepEqual(
      failures.map((event) => event.status).sort(),
      ["cancelled", "error"],
    );
    assert.equal(failures.find((event) => event.status === "error").errorType, "rate_limited");
    assert.equal(failures.find((event) => event.status === "error").retryCount, 2);
    assert.equal(events.filter((event) => event.type === "model.response.completed").length, 0);
    assert.equal(JSON.stringify(events).includes(CANARY.errorMessage), false);
  });
});

test("AC-9: cache and reasoning accounting are decided per usage row", async () => {
  const analyzer = new ZcodeSessionAnalyzer();
  const sourceRef = {
    kind: "zcode-session-db",
    path: "unused.sqlite",
    sessionId: "ac9",
    cwd: process.cwd(),
  };
  const completedRow = (values) => ({
    status: "completed",
    started_at: epoch(1),
    query_source: "main_turn",
    model_id: "glm-5.3",
    ...values,
  });
  const events = [
    completedRow({ id: "included", input_tokens: 20, output_tokens: 5, reasoning_tokens: 3, cache_read_input_tokens: 10, computed_total_tokens: 25 }),
    completedRow({ id: "unknown-cache", input_tokens: 5, output_tokens: 5, reasoning_tokens: 3, cache_read_input_tokens: 50, computed_total_tokens: 10 }),
    completedRow({ id: "additive", input_tokens: 10, output_tokens: 5, reasoning_tokens: 4, computed_total_tokens: 19 }),
    completedRow({ id: "not-reported", input_tokens: 10, output_tokens: 5, reasoning_tokens: 0, computed_total_tokens: 15 }),
  ].flatMap((row) => analyzer.normalizeEvents({ usage: [row] }, sourceRef, {}));
  const byId = new Map(events.map((event) => [event.responseId, event]));
  assert.equal(byId.get("included").cacheAccountingMode, "included-in-input");
  assert.equal(byId.get("included").reasoningTokenAccounting, "included-in-output");
  assert.deepEqual(byId.get("included").modelUsage, {
    inputTokens: 20,
    outputTokens: 5,
    reasoningOutputTokens: 3,
    cacheReadInputTokens: 10,
    totalTokens: 25,
  });
  assert.equal(byId.get("included").cacheCreationInputTokens, undefined);
  assert.equal(byId.get("unknown-cache").cacheAccountingMode, "relationship-unknown");
  assert.equal(byId.get("additive").reasoningTokenAccounting, "additive");
  assert.equal(byId.get("not-reported").reasoningTokenAccounting, "not-reported");
  assert.equal(byId.get("not-reported").reasoningOutputTokens, undefined);
  assert.ok(events.every((event) => event.processedTokens === undefined));
});

test("AC-10: compaction, timeline, and unknown parts map to documented event types", async () => {
  const analyzer = new ZcodeSessionAnalyzer();
  const sourceRef = {
    kind: "zcode-session-db",
    path: "unused.sqlite",
    sessionId: "ac10",
    cwd: process.cwd(),
  };
  const events = analyzer.normalizeEvents({
    message: { sequence: 1, time_created: epoch(1), role: "assistant", finish: "length" },
    parts: [
      { part_type: "timeline", time_created: epoch(2), timeline_type: "context_compaction" },
      { part_type: "compaction", time_created: epoch(3), pre_compact_tokens: 1000, post_compact_tokens: 400 },
      { part_type: "timeline", time_created: epoch(4), timeline_type: "model_change", timeline_to_model: "glm-5.3", timeline_from_model: "gpt-5.6" },
      { part_type: "timeline", time_created: epoch(5), timeline_type: "session_fork", timeline_parent_session_id: "parent" },
      { part_type: "brand-new-part", time_created: epoch(6) },
    ],
    sessionHasModelUsage: true,
  }, sourceRef, {});
  const compacted = events.find((event) => event.type === "compacted");
  assert.equal(compacted.compactionBoundary, true);
  assert.equal(compacted.usageProgressionExcluded, true);
  const compaction = events.find((event) => event.type === "metadata.compaction");
  assert.deepEqual(Object.keys(compaction).filter((key) => key.toLowerCase().includes("token")), [
    "preCompactTokenCount",
    "postCompactTokenCount",
  ]);
  assert.equal(compaction.preCompactTokenCount, 1000);
  assert.equal(compaction.postCompactTokenCount, 400);
  const modelChange = events.find((event) => event.type === "metadata.model_change");
  assert.equal(modelChange.toModel, "glm-5.3");
  assert.equal(modelChange.fromModel, "gpt-5.6");
  const fork = events.find((event) => event.type === "metadata.session_fork");
  assert.equal(fork.parentSessionId, "parent");
  assert.ok(events.some((event) => event.type === "metadata.brand-new-part"));
  assert.ok(events.some((event) => event.type === "metadata.assistant_finish" && event.finish === "length"));
});

test("AC-11: unknown semantics, finishes, and session entries are preserved as metadata", async () => {
  const analyzer = new ZcodeSessionAnalyzer();
  const sourceRef = {
    kind: "zcode-session-db",
    path: "unused.sqlite",
    sessionId: "ac11",
    cwd: process.cwd(),
  };
  const events = analyzer.normalizeEvents({
    message: {
      sequence: 1,
      time_created: epoch(1),
      role: "user",
      has_semantics: 1,
      semantics_origin: "new_origin",
      semantics_kind: "new_kind",
    },
    parts: [],
    sessionHasModelUsage: true,
  }, sourceRef, {});
  assert.equal(events[0].type, "metadata.new_kind");

  const assistant = analyzer.normalizeEvents({
    message: { sequence: 2, time_created: epoch(2), role: "assistant", finish: "new_finish" },
    parts: [{ part_type: "text", text_length: 4 }],
    sessionHasModelUsage: true,
  }, sourceRef, {});
  assert.ok(assistant.some((event) => event.type === "metadata.assistant_finish" && event.finish === "new_finish"));

  const entry = analyzer.normalizeEvents({
    sessionEntries: [{ id: "se1", type: "brand_new_entry", time_created: epoch(3) }],
  }, sourceRef, {});
  assert.equal(entry[0].type, "metadata.session_entry.brand_new_entry");
  assert.equal(entry[0].sessionEntryType, "brand_new_entry");
});

test("AC-12: subagent sessions are independent and fork sessions are not subagents", async () => {
  await withTempDir("subagent", async (root) => {
    const home = path.join(root, "home");
    const dbPath = path.join(home, "cli", "db", "db.sqlite");
    await createSessionDb(dbPath, {
      sessions: [
        { id: "parent", directory: process.cwd(), taskType: "interactive" },
        { id: "child", directory: process.cwd(), taskType: "subagent_child", parentId: "parent" },
        { id: "forked", directory: process.cwd(), taskType: "fork", parentId: "parent" },
      ],
      modelUsage: [
        { id: "mu-parent", sessionId: "parent", status: "completed", inputTokens: 5, outputTokens: 5, totalTokens: 10 },
        { id: "mu-child", sessionId: "child", status: "completed", inputTokens: 50, outputTokens: 50, totalTokens: 100 },
      ],
    });
    const result = await analyzeDbAtHome(home, "sessions");
    const byId = new Map(result.sessions.map((session) => [session.sessionId, session]));
    assert.equal(byId.get("child").isSubagent, true);
    assert.equal(byId.get("child").parentSessionId, "parent");
    assert.equal(byId.get("forked").isSubagent, false);
    assert.equal(byId.get("forked").forkedFromSessionId, "parent");
    assert.equal(byId.get("parent").totalTokens ?? undefined, undefined);

    const child = await analyzeDbAtHome(home, "events", { "session-id": "child" });
    const childUsage = child.sessions[0].events.filter((event) => event.type === "model.response.completed");
    assert.equal(childUsage.length, 1);
    assert.equal(childUsage[0].modelUsage.totalTokens, 100);
    const parent = await analyzeDbAtHome(home, "events", { "session-id": "parent" });
    const parentUsage = parent.sessions[0].events.filter((event) => event.type === "model.response.completed");
    assert.equal(parentUsage.length, 1);
    assert.equal(parentUsage[0].modelUsage.totalTokens, 10);
  });
});

test("AC-13: default show/events output excludes every canary outside the user prompt", async () => {
  await withTempDir("privacy-show", async (root) => {
    const home = path.join(root, "home");
    const dbPath = path.join(home, "cli", "db", "db.sqlite");
    const frame = standardFrame("privacy");
    frame.messages.push({
      id: "privacy-m2",
      sessionId: "privacy",
      sequence: 2,
      data: {
        role: "user",
        semantics: { origin: "system_reminder", kind: "system_reminder" },
      },
    });
    frame.parts.push({
      id: "privacy-p3",
      sessionId: "privacy",
      messageId: "privacy-m2",
      sequence: 3,
      data: { type: "text", text: CANARY.injectedText },
    });
    frame.messages.push({
      id: "privacy-m3",
      sessionId: "privacy",
      sequence: 3,
      data: { role: "assistant", modelId: "glm-5.3", finish: "stop" },
    });
    frame.parts.push(
      { id: "privacy-p4", sessionId: "privacy", messageId: "privacy-m3", sequence: 4, data: { type: "text", text: CANARY.assistantText } },
      { id: "privacy-p5", sessionId: "privacy", messageId: "privacy-m3", sequence: 5, data: { type: "reasoning", text: CANARY.reasoning } },
    );
    await createSessionDb(dbPath, frame);
    const result = await analyzeDbAtHome(home, "show", { "session-id": "privacy", "include-events": true });
    const serialized = JSON.stringify(result);
    const leaked = canariesOutsideUserPrompt(serialized);
    assert.deepEqual(leaked, []);
    const events = result.sessions[0].events;
    assert.ok(events.some((event) => event.type === "user" && event.userPrompt === true));
    assert.ok(events.some((event) => event.type === "metadata.system_reminder"));
    assert.ok(events.some((event) => event.type === "assistant"));
    assert.equal(events.filter((event) => event.type === "user").length, 1);
  });
});

test("AC-13: facts, insights, facets, and file-reads never disclose non-user canaries", async () => {
  await withTempDir("privacy-facts", async (root) => {
    const home = path.join(root, "home");
    const dbPath = path.join(home, "cli", "db", "db.sqlite");
    const frame = standardFrame("privacy-facts");
    await createSessionDb(dbPath, frame);
    for (const command of ["facts", "insights", "facets", "file-reads"]) {
      const result = await analyzeDbAtHome(home, command, { limit: 5 });
      const leaked = canariesOutsideUserPrompt(JSON.stringify(result));
      assert.deepEqual(leaked, [], `${command} leaked canaries: ${leaked.join(", ")}`);
    }
    const facts = await analyzeDbAtHome(home, "facts", { limit: 5 });
    assert.equal(facts.kind, "session-core-facts");
    const facets = await analyzeDbAtHome(home, "facets", { limit: 5 });
    assert.equal(facets.facets.sessionCount, 1);
    const fileReads = await analyzeDbAtHome(home, "file-reads", { limit: 5 });
    assert.equal(fileReads.fileReads.sample.fileAccessCount, 2);
  });
});

test("AC-13: sources and sessions default output contains no session text", async () => {
  await withTempDir("privacy-index", async (root) => {
    const home = path.join(root, "home");
    const dbPath = path.join(home, "cli", "db", "db.sqlite");
    const frame = standardFrame("privacy-index");
    await createSessionDb(dbPath, frame);
    for (const command of ["sources", "sessions"]) {
      const result = await analyzeDbAtHome(home, command);
      assert.deepEqual(canariesOutsideUserPrompt(JSON.stringify(result)), []);
    }
  });
});

test("AC-13: explicit text flags remain opt-in and bounded to the requested projection", async () => {
  await withTempDir("privacy-opt-in", async (root) => {
    const home = path.join(root, "home");
    const dbPath = path.join(home, "cli", "db", "db.sqlite");
    const frame = standardFrame("opt-in");
    frame.messages.push({
      id: "opt-in-m2",
      sessionId: "opt-in",
      sequence: 2,
      data: { role: "assistant", modelId: "glm-5.3", finish: "stop" },
    });
    frame.parts.push({
      id: "opt-in-p3",
      sessionId: "opt-in",
      messageId: "opt-in-m2",
      sequence: 3,
      data: { type: "text", text: CANARY.assistantText },
    });
    await createSessionDb(dbPath, frame);
    const userResult = await analyzeDbAtHome(home, "show", {
      "session-id": "opt-in",
      "include-events": true,
      "include-user-text": true,
    });
    assert.ok(JSON.stringify(userResult).includes(CANARY.userText));
    assert.equal(JSON.stringify(userResult).includes(CANARY.assistantText), false);

    const contentResult = await analyzeDbAtHome(home, "show", {
      "session-id": "opt-in",
      "include-events": true,
      "include-content": true,
    });
    assert.ok(JSON.stringify(contentResult).includes(CANARY.userText));
    assert.ok(JSON.stringify(contentResult).includes(CANARY.assistantText));
    assert.equal(JSON.stringify(contentResult).includes(CANARY.toolOutput), false);
  });
});

test("AC-2/AC-13: scoped show never silently falls back to the newest session", async () => {
  await withTempDir("scope-session", async (root) => {
    const home = path.join(root, "home");
    const dbPath = path.join(home, "cli", "db", "db.sqlite");
    await createSessionDb(dbPath, {
      sessions: [
        { id: "newest", directory: process.cwd(), created: epoch(50), updated: epoch(60) },
        { id: "target", directory: process.cwd(), created: epoch(0), updated: epoch(10) },
      ],
    });
    const missing = await analyzeDbAtHome(home, "show", { "session-id": "missing-session" });
    assert.deepEqual(missing.sessions, []);

    // Positional and camelCase forms exercise resolveScope narrowing directly;
    // runProviderCommand only accepts the documented kebab-case flag.
    const positionalScope = await new ZcodeSessionAnalyzer().resolveScope({
      workspace: process.cwd(),
      home,
      command: "sessions",
      _: ["target"],
    });
    assert.equal(positionalScope.sessionId, "target");
    assert.deepEqual((await new ZcodeSessionAnalyzer().discoverSessions(
      positionalScope,
      await new ZcodeSessionAnalyzer().discoverSourceRoots(positionalScope),
    )).map((session) => session.sessionId), ["target"]);

    const camelCaseScope = await new ZcodeSessionAnalyzer().resolveScope({
      workspace: process.cwd(),
      home,
      command: "sessions",
      sessionId: "target",
    });
    assert.equal(camelCaseScope.sessionId, "target");
    assert.deepEqual((await new ZcodeSessionAnalyzer().discoverSessions(
      camelCaseScope,
      await new ZcodeSessionAnalyzer().discoverSourceRoots(camelCaseScope),
    )).map((session) => session.sessionId), ["target"]);
  });
});

test("AC-4/WAL: a WAL-mode database is read without checkpointing or changing its bytes", async () => {
  await withTempDir("wal", async (root) => {
    const home = path.join(root, "home");
    const dbPath = path.join(home, "cli", "db", "db.sqlite");
    await createSessionDb(dbPath, {
      walMode: true,
      sessions: [{ id: "wal-session", directory: process.cwd() }],
    });
    const before = await readFile(dbPath);
    const beforeStat = await stat(dbPath);
    const result = await analyzeDbAtHome(home, "events", { "session-id": "wal-session" });
    assert.equal(result.sessions.length, 1);
    const after = await readFile(dbPath);
    const afterStat = await stat(dbPath);
    assert.deepEqual([...before], [...after]);
    assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
    const sidecars = ["db.sqlite-wal", "db.sqlite-shm"]
      .map((name) => path.join(path.dirname(dbPath), name));
    const existingSidecars = [];
    for (const sidecar of sidecars) {
      try {
        await stat(sidecar);
        existingSidecars.push(sidecar);
      } catch {
        // sidecars are tolerated, not required
      }
    }
    assert.ok(existingSidecars.length <= 2);
  });
});

test("AC-8: an assistant error frame with fallback tokens stays a failure, never usage", async () => {
  await withTempDir("assistant-error-fallback", async (root) => {
    const home = path.join(root, "home");
    const dbPath = path.join(home, "cli", "db", "db.sqlite");
    await createSessionDb(dbPath, {
      tables: ["model_usage"],
      sessions: [{ id: "error-fallback", directory: process.cwd() }],
      messages: [
        {
          id: "m1",
          sessionId: "error-fallback",
          sequence: 1,
          data: { role: "assistant", modelId: "glm-5.3", error: { name: "rate_limited" }, finish: "error" },
        },
      ],
      parts: [
        {
          id: "p1",
          sessionId: "error-fallback",
          messageId: "m1",
          sequence: 1,
          data: { type: "step-finish", reason: "error", tokens: { input: 20, output: 10, total: 30 } },
        },
      ],
    });
    const result = await analyzeDbAtHome(home, "events", { "session-id": "error-fallback" });
    const events = result.sessions[0].events;
    assert.equal(events.filter((event) => event.type === "metadata.model_request_failed").length, 1);
    assert.equal(events.filter((event) => event.type === "model.response.completed").length, 0);
  });
});

test("AC-4/AC-7: a broken model_usage query fails closed instead of switching basis", async () => {
  await withTempDir("broken-model-usage", async (root) => {
    const home = path.join(root, "home");
    const dbPath = path.join(home, "cli", "db", "db.sqlite");
    await createSessionDb(dbPath, {
      sessions: [{ id: "broken-usage", directory: process.cwd() }],
      messages: [
        { id: "m1", sessionId: "broken-usage", sequence: 1, data: { role: "assistant", modelId: "glm-5.3", finish: "stop" } },
      ],
      parts: [
        {
          id: "p1",
          sessionId: "broken-usage",
          messageId: "m1",
          sequence: 1,
          data: { type: "step-finish", reason: "stop", tokens: { input: 40, output: 12, total: 52 } },
        },
      ],
      modelUsage: [
        {
          id: "mu1",
          sessionId: "broken-usage",
          assistantMessageId: "m1",
          status: "completed",
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
        },
      ],
    });
    // Drop a column the projection cannot adapt away (started_at is always
    // selected and orders the rows). A missing required column must fail the
    // hydration read closed instead of silently switching the usage basis.
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("drop index idx_model_usage_session");
      db.exec("alter table model_usage drop column started_at");
    } finally {
      db.close();
    }
    const result = await analyzeDbAtHome(home, "events", { "session-id": "broken-usage" });
    // The read fails closed: no events, and never a step-finish usage event.
    const session = result.sessions[0];
    assert.deepEqual(session.events, []);
    assert.deepEqual(session.eventCounts, {});
    const facets = await analyzeDbAtHome(home, "facets", { limit: 5 });
    assert.equal(facets.sessions.length, 1);
    assert.equal(facets.facets.analyzedSessionCount, 1);
    assert.equal(
      facets.facets.topEventTypes.some((entry) => entry[0] === "model.response.completed")
        || facets.facets.topEventTypes.some((entry) => entry.type === "model.response.completed"),
      false,
    );
  });
});

test("AC-13/CLI: default events output from the CLI carries no non-user canaries", async () => {
  await withTempDir("cli-privacy", async (root) => {
    const home = path.join(root, "home");
    const dbPath = path.join(home, "cli", "db", "db.sqlite");
    const frame = standardFrame("cli-privacy");
    await createSessionDb(dbPath, frame);
    const cli = spawnSync(process.execPath, [
      "scripts/session-analysis/platforms/zcode.mjs",
      "events",
      "--session-id", "cli-privacy",
      "--workspace", process.cwd(),
      "--zcode-home", home,
    ], { cwd: process.cwd(), encoding: "utf8" });
    assert.equal(cli.status, 0, cli.stderr);
    assert.deepEqual(canariesOutsideUserPrompt(cli.stdout), []);
  });
});
