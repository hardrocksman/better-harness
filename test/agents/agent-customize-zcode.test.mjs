import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

import { MANAGE_TABS } from "../../scripts/agent-customize/constants.mjs";
import { collectZcodeCustomizeInventory, resolveZcodeDataRoot } from "../../scripts/agent-customize/providers/zcode.mjs";

const betterHarnessCliPath = fileURLToPath(new URL("../../scripts/better-harness.mjs", import.meta.url));

// Planted canary secrets. None of these may ever reach serialized output under
// any option combination (AC-15).
const CANARIES = Object.freeze({
  mcpEnv: "zk-canary-user-env-secret",
  mcpHeader: "zk-canary-header-secret",
  mcpUrlCred: "zk-canary-url-credential",
  mcpArgToken: "zk-canary-mcp-arg-token",
  hookArg: "zk-canary-hook-arg-secret",
  pluginUrl: "zk-canary-plugin-url-credential",
  pluginHookArg: "zk-canary-plugin-hook-secret",
  fileBody: "zk-canary-file-body-secret",
});
const CANARY_VALUES = Object.freeze(Object.values(CANARIES));

async function writeText(filePath, text) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, text);
}

async function writeJson(filePath, value) {
  await writeText(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

async function skillAt(root, dirName, name, description) {
  await writeText(
    path.join(root, dirName, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\nBody reference ${CANARIES.fileBody}.\n`,
  );
}

async function writeUserConfig(dataRoot, config) {
  await writeJson(path.join(dataRoot, "cli", "config.json"), config);
}

async function makeZcodeFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "better-harness-agent-customize-zcode-"));
  const dataRoot = path.join(root, ".zcode");
  const workspace = path.join(root, "workspace");

  await writeUserConfig(dataRoot, {
    mcp: {
      servers: {
        "user-tools": {
          type: "stdio",
          command: "npx",
          args: ["-y", "@zcode/tools-mcp", "--token", CANARIES.mcpArgToken],
          env: { ZCODE_TOOLS_TOKEN: CANARIES.mcpEnv },
        },
        "user-http": {
          type: "http",
          url: `https://mcp.example.invalid/sse?api_key=${CANARIES.mcpUrlCred}`,
          headers: { Authorization: `Bearer ${CANARIES.mcpHeader}` },
        },
        "legacy-server": { command: "node", args: ["legacy.mjs"] },
      },
    },
    hooks: {
      enabled: true,
      events: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [{
              type: "command",
              command: `node \${ZCODE_PROJECT_DIR}/scripts/guard.mjs --secret ${CANARIES.hookArg}`,
              timeout: 30,
            }],
          },
        ],
        Stop: [
          { hooks: [{ type: "process", command: "zk-runner", timeoutMs: 1200 }] },
        ],
      },
    },
    plugins: {
      enabledPlugins: {
        "review-kit@zcode-plugins-official": true,
        "legacy-pack@zcode-plugins-official": false,
        "second-plugin@other-market": true,
      },
    },
    skills: { enabled: true },
  });

  const official = path.join(dataRoot, "cli", "plugins", "cache", "zcode-plugins-official");
  const reviewKit = path.join(official, "review-kit");
  const reviewKitVersion = path.join(reviewKit, "0.3.1");
  await writeJson(path.join(reviewKitVersion, ".zcode-plugin", "plugin.json"), {
    name: "review-kit",
    description: "Review kit plugin.",
    version: "0.3.1",
  });
  await skillAt(reviewKitVersion, path.join("skills", "review-flow"), "review-flow", "Review flow skill.");
  await writeText(
    path.join(reviewKitVersion, "commands", "review.md"),
    `# Review command\n\n${CANARIES.fileBody}\n`,
  );
  await writeText(
    path.join(reviewKitVersion, "agents", "reviewer.md"),
    "---\nname: review-agent\ndescription: Reviews staged changes.\n---\n",
  );
  await writeJson(path.join(reviewKitVersion, "hooks", "hooks.json"), {
    hooks: {
      PostToolUse: [
        {
          matcher: "Edit",
          hooks: [{
            type: "command",
            command: `node hooks/notify.mjs --token ${CANARIES.pluginHookArg}`,
          }],
        },
      ],
    },
  });
  await writeJson(path.join(reviewKitVersion, ".mcp.json"), {
    mcpServers: {
      "review-mcp": { type: "sse", url: `https://mcp.example.invalid/review?key=${CANARIES.pluginUrl}` },
    },
  });
  // An older cached version of the same plugin must not contribute assets.
  await skillAt(path.join(reviewKit, "0.2.9"), path.join("skills", "stale-flow"), "stale-flow", "Stale cached version.");
  // A registered-but-unextracted marketplace entry stays unexpanded.
  await writeText(path.join(official, "pending.zip"), "not extracted");

  await writeJson(path.join(official, "legacy-pack", "0.1.0", ".codex-plugin", "plugin.json"), {
    name: "legacy-pack",
    description: "Legacy manifest location.",
  });
  await writeJson(path.join(dataRoot, "cli", "plugins", "cache", "other-market", "second-plugin", "1.0.0", ".claude-plugin", "plugin.json"), {
    name: "second-plugin",
    description: "Claude-compatible manifest location.",
  });
  // A cached directory without any recognized manifest stays out of the records.
  await writeText(path.join(official, "unrecognized", "0.1.0", "notes.txt"), "no manifest");

  await skillAt(path.join(dataRoot, "skills"), "user-skill", "user-skill", "User scoped ZCode skill.");
  await skillAt(path.join(root, ".agents", "skills"), "agents-skill", "agents-skill", "Shared agents skill.");
  await writeText(
    path.join(dataRoot, "agents", "helper.md"),
    "---\nname: code-helper\ndescription: Runs helper tasks.\n---\n",
  );
  await writeText(path.join(dataRoot, "commands", "run-audit.md"), "# Run audit\n");
  await writeText(path.join(root, ".agents", "commands", "global-note.md"), "# Global note\n");
  await writeText(path.join(dataRoot, "AGENTS.md"), `# ZCode global guidance\n\n${CANARIES.fileBody}\n`);

  await writeJson(path.join(workspace, ".zcode", "config.json"), {
    mcp: {
      servers: {
        "project-db": { type: "stdio", command: "npx", args: ["-y", "db-mcp"] },
      },
    },
    hooks: {
      enabled: true,
      events: {
        SessionStart: [{ hooks: [{ type: "command", command: "node scripts/start.mjs" }] }],
      },
    },
  });
  await skillAt(path.join(workspace, ".zcode", "skills"), "project-flow", "project-flow", "Project flow skill.");
  await skillAt(path.join(workspace, ".agents", "skills"), "shared-standard", "shared-standard", "Shared standard skill.");
  await writeText(path.join(workspace, ".zcode", "commands", "deploy.md"), "# Deploy\n");
  await writeText(path.join(workspace, ".agents", "commands", "audit.md"), "# Audit\n");
  await writeText(path.join(workspace, "AGENTS.md"), `# ZCode project instructions\n\n${CANARIES.fileBody}\n`);

  return { root, dataRoot, workspace };
}

function assertNoCanaries(inventory) {
  const serialized = JSON.stringify(inventory);
  for (const canary of CANARY_VALUES) {
    assert.equal(serialized.includes(canary), false, `canary leaked: ${canary}`);
  }
}

function scopesOf(inventory) {
  const scopes = new Set();
  const visit = (value) => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!value || typeof value !== "object") return;
    if (typeof value.scope === "string") scopes.add(value.scope);
    for (const child of Object.values(value)) visit(child);
  };
  visit(inventory);
  return scopes;
}

// Collect every path-bearing string (file paths, roots, evidence targets) so a
// user-domain leak can be asserted structurally; the envelope legitimately
// carries `zcodeHome` itself, so a raw substring check would be wrong.
function pathStringsOf(value, out = []) {
  if (Array.isArray(value)) {
    value.forEach((item) => pathStringsOf(item, out));
    return out;
  }
  if (!value || typeof value !== "object") return out;
  for (const [key, child] of Object.entries(value)) {
    if (typeof child === "string" && ["filePath", "rootPath", "scriptPath", "path"].includes(key)) {
      out.push(child);
    } else {
      pathStringsOf(child, out);
    }
  }
  return out;
}

test("zcode home resolution: explicit home wins over ZCODE_STORAGE_DIR and never falls back to ~/.zcode", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "better-harness-zcode-home-explicit-"));
  const dataRoot = path.join(root, ".zcode");
  try {
    const resolved = await resolveZcodeDataRoot({
      zcodeHome: dataRoot,
      env: { ZCODE_STORAGE_DIR: path.join(root, "from-env") },
      homeDir: root,
    });
    assert.equal(resolved.dataRoot, path.resolve(dataRoot));
    assert.equal(resolved.resolution, "explicit-zcode-home");
    assert.notEqual(resolved.dataRoot, path.join(os.homedir(), ".zcode"));
    // The full collector keeps the same override semantics.
    const inventory = await collectZcodeCustomizeInventory({
      zcodeHome: dataRoot,
      workspace: root,
      env: { ZCODE_STORAGE_DIR: path.join(root, "from-env") },
      homeDir: root,
    });
    assert.equal(inventory.zcodeHome, path.resolve(dataRoot));
    assert.equal(inventory.diagnostics.dataRootResolution, "explicit-zcode-home");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("zcode home resolution: env, config storage.dir (absolute, ~/, relative), default, and corrupt config", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "better-harness-zcode-home-resolution-"));
  const homeDir = path.join(root, "home");
  try {
    const fromEnv = await resolveZcodeDataRoot({
      env: { ZCODE_STORAGE_DIR: path.join(root, "env-root") },
      homeDir,
    });
    assert.equal(fromEnv.dataRoot, path.resolve(path.join(root, "env-root")));
    assert.equal(fromEnv.resolution, "env-zcode-storage-dir");

    const configPath = path.join(homeDir, ".zcode", "cli", "config.json");

    await writeJson(configPath, { storage: { dir: path.join(root, "absolute-root") } });
    const absolute = await resolveZcodeDataRoot({ env: {}, homeDir });
    assert.equal(absolute.dataRoot, path.resolve(path.join(root, "absolute-root")));
    assert.equal(absolute.resolution, "user-config-storage-dir");

    await writeJson(configPath, { storage: { dir: "~/zcode-data" } });
    const tilde = await resolveZcodeDataRoot({ env: {}, homeDir });
    assert.equal(tilde.dataRoot, path.join(homeDir, "zcode-data"));

    await writeJson(configPath, { storage: { dir: "zcode-relative" } });
    const relative = await resolveZcodeDataRoot({ env: {}, homeDir });
    assert.equal(relative.dataRoot, path.resolve(homeDir, "zcode-relative"));

    await writeJson(configPath, { mcp: { servers: {} } });
    const defaulted = await resolveZcodeDataRoot({ env: {}, homeDir });
    assert.equal(defaulted.dataRoot, path.join(homeDir, ".zcode"));
    assert.equal(defaulted.resolution, "default-user-home");

    // A corrupt user config must not throw: resolution falls back to the
    // default and the collector reports the parse failure.
    await writeText(configPath, "{ broken json");
    const corrupt = await resolveZcodeDataRoot({ env: {}, homeDir });
    assert.equal(corrupt.dataRoot, path.join(homeDir, ".zcode"));
    const inventory = await collectZcodeCustomizeInventory({
      zcodeHome: path.join(homeDir, ".zcode"),
      workspace: root,
      env: {},
      homeDir,
    });
    assert.equal(inventory.diagnostics.userConfigParseFailed, true);
    assert.deepEqual(inventory.manage.mcps.filter((item) => item.scope === "user"), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("collectZcodeCustomizeInventory returns the exact envelope with user and project assets and cached plugins", async () => {
  const fixture = await makeZcodeFixture();
  try {
    const inventory = await collectZcodeCustomizeInventory({
      zcodeHome: fixture.dataRoot,
      workspace: fixture.workspace,
    });

    assert.deepEqual(Object.keys(inventory), [
      "generatedAt",
      "provider",
      "zcodeHome",
      "workspace",
      "tabs",
      "plugins",
      "manage",
      "diagnostics",
      "unsupported",
    ]);
    assert.equal(inventory.provider, "zcode");
    assert.equal(inventory.zcodeHome, path.resolve(fixture.dataRoot));
    assert.equal(inventory.workspace, path.resolve(fixture.workspace));
    assert.deepEqual(inventory.tabs, MANAGE_TABS);

    // Cached plugins: recognized manifests in probe order, versions aggregated.
    assert.deepEqual(
      inventory.plugins.map((plugin) => `${plugin.name}@${plugin.marketplace}:${plugin.enabled}`),
      ["legacy-pack@zcode-plugins-official:false", "review-kit@zcode-plugins-official:true", "second-plugin@other-market:true"],
    );
    const reviewKit = inventory.plugins.find((plugin) => plugin.name === "review-kit");
    assert.equal(reviewKit.installMatch, "zcode-plugin-cache");
    assert.deepEqual(reviewKit.versions, ["0.2.9", "0.3.1"]);
    assert.equal(reviewKit.rootPath, path.join(fixture.dataRoot, "cli", "plugins", "cache", "zcode-plugins-official", "review-kit", "0.3.1"));
    assert.equal(path.basename(path.dirname(reviewKit.evidence.path)), ".zcode-plugin");
    assert.deepEqual(reviewKit.skills.map((skill) => skill.name), ["review-flow"]);
    assert.deepEqual(reviewKit.commands.map((command) => command.name), ["review"]);
    assert.deepEqual(reviewKit.subagents.map((subagent) => subagent.name), ["review-agent"]);
    assert.deepEqual(reviewKit.hooks.map((hook) => hook.step), ["PostToolUse"]);
    assert.deepEqual(reviewKit.mcpServers.map((server) => server.name), ["review-mcp"]);
    assert.equal(inventory.plugins.find((plugin) => plugin.name === "legacy-pack").evidence.path.includes(path.join(".codex-plugin", "plugin.json")), true);
    assert.equal(inventory.plugins.find((plugin) => plugin.name === "second-plugin").evidence.path.includes(path.join(".claude-plugin", "plugin.json")), true);
    // The stale cached version must not contribute assets.
    assert.equal(inventory.manage.skills.some((skill) => skill.name === "stale-flow"), false);

    // User-domain skills, commands, subagents, and rules.
    assert.deepEqual(
      inventory.manage.skills.filter((item) => item.scope === "user").map((item) => item.name).sort(),
      ["agents-skill", "user-skill"],
    );
    assert.deepEqual(
      inventory.manage.commands.filter((item) => item.scope === "user").map((item) => item.name).sort(),
      ["global-note", "run-audit"],
    );
    assert.deepEqual(
      inventory.manage.subagents.filter((item) => item.scope === "user").map((item) => item.name),
      ["code-helper"],
    );
    const userRule = inventory.manage.rules.find((item) => item.scope === "user");
    assert.ok(userRule);
    assert.equal(userRule.name, "AGENTS.md");
    assert.equal(userRule.filePath, path.join(fixture.dataRoot, "AGENTS.md"));

    // Project-domain skills, commands, and rules.
    assert.deepEqual(
      inventory.manage.skills.filter((item) => item.scope === "project").map((item) => item.name).sort(),
      ["project-flow", "shared-standard"],
    );
    assert.deepEqual(
      inventory.manage.commands.filter((item) => item.scope === "project").map((item) => item.name).sort(),
      ["audit", "deploy"],
    );
    const projectRule = inventory.manage.rules.find((item) => item.scope === "project");
    assert.ok(projectRule);
    assert.equal(projectRule.filePath, path.join(fixture.workspace, "AGENTS.md"));

    // MCP: user servers (including a legacy entry without a type), project
    // server, plugin server; env/headers keep key names only.
    const userMcps = inventory.manage.mcps.filter((item) => item.scope === "user");
    assert.deepEqual(userMcps.map((item) => item.name).sort(), ["legacy-server", "user-http", "user-tools"]);
    const userTools = userMcps.find((item) => item.name === "user-tools");
    assert.equal(userTools.enabled, true);
    assert.deepEqual(userTools.envKeys, ["ZCODE_TOOLS_TOKEN"]);
    assert.equal(userTools.args.includes("<redacted>"), true);
    const userHttp = userMcps.find((item) => item.name === "user-http");
    assert.equal(userHttp.url, "https://mcp.example.invalid/sse");
    assert.equal(userMcps.find((item) => item.name === "legacy-server").type, undefined);
    assert.deepEqual(
      inventory.manage.mcps.filter((item) => item.scope === "project").map((item) => item.name),
      ["project-db"],
    );
    assert.deepEqual(
      inventory.manage.mcps.filter((item) => item.scope === "plugin").map((item) => item.name),
      ["review-mcp"],
    );

    // Hooks: user config (enabled), project config (enabled), plugin manifest.
    const userHooks = inventory.manage.hooks.filter((item) => item.scope === "user");
    assert.deepEqual(userHooks.map((item) => item.step).sort(), ["PreToolUse", "Stop"]);
    const preToolUse = userHooks.find((item) => item.step === "PreToolUse");
    assert.equal(preToolUse.enabled, true);
    assert.equal(preToolUse.matcher, "Bash");
    assert.equal(preToolUse.timeoutMs, 30000);
    assert.equal(preToolUse.command, undefined);
    assert.equal(preToolUse.commandDisplay, "node guard.mjs");
    const stopHook = userHooks.find((item) => item.step === "Stop");
    assert.equal(stopHook.enabled, true);
    assert.equal(stopHook.handlerType, "process");
    assert.equal(stopHook.timeoutMs, 1200);
    const projectHook = inventory.manage.hooks.find((item) => item.scope === "project");
    assert.ok(projectHook);
    assert.equal(projectHook.step, "SessionStart");
    assert.equal(projectHook.enabled, true);

    // Diagnostics describe the plugin cache and both hook gates.
    assert.equal(inventory.diagnostics.installedPluginState, "zcode-plugin-cache");
    assert.equal(inventory.diagnostics.cachedMarketplaceCount, 2);
    assert.equal(inventory.diagnostics.cachedPluginDirCount, 4);
    assert.equal(inventory.diagnostics.cachedVersionDirCount, 5);
    assert.equal(inventory.diagnostics.recognizedPluginCount, 3);
    assert.equal(inventory.diagnostics.unrecognizedPluginCount, 1);
    assert.deepEqual(inventory.diagnostics.unrecognizedPluginSample, ["zcode-plugins-official/unrecognized"]);
    assert.equal(inventory.diagnostics.enabledPluginCount, 2);
    assert.equal(inventory.diagnostics.userHooksEnabled, true);
    assert.equal(inventory.diagnostics.projectHooksEnabled, true);
    assert.equal(inventory.diagnostics.projectMcpFallbackUsed, false);
    assert.deepEqual(inventory.diagnostics.installedPluginRecordFiles, [
      path.join(fixture.dataRoot, "cli", "config.json"),
    ]);

    assertUnsupportedCoversRequiredTopics(inventory.unsupported);
    assertNoCanaries(inventory);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

function assertUnsupportedCoversRequiredTopics(unsupported) {
  const joined = unsupported.join("\n");
  for (const [label, pattern] of [
    ["unexpanded marketplace entries", /not extracted into cli\/plugins\/cache/u],
    ["built-in app plugins", /built-in plugins shipped inside the application install directory/u],
    ["hook execution results", /actual hook execution results/u],
    ["system-scope MCP", /system-scope MCP sources/u],
    ["desktop v2 settings", /desktop v2 settings/u],
    ["disable overrides", /skillOverrides|skills\.enabled/u],
  ]) {
    assert.ok(pattern.test(joined), `unsupported must cover ${label}: ${joined}`);
  }
}

test("plugin enabled follows the master switch and enabledPlugins across all four combinations", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "better-harness-zcode-plugin-matrix-"));
  const dataRoot = path.join(root, ".zcode");
  const workspace = path.join(root, "workspace");
  const official = path.join(dataRoot, "cli", "plugins", "cache", "m");
  for (const name of ["p1", "p2", "p3"]) {
    await writeJson(path.join(official, name, "1.0.0", ".zcode-plugin", "plugin.json"), { name, description: `${name}.` });
  }
  await mkdir(workspace, { recursive: true });

  try {
    // Master on: listed true -> enabled; listed false -> disabled; unlisted -> disabled.
    await writeUserConfig(dataRoot, {
      plugins: { enabledPlugins: { "p1@m": true, "p2@m": false } },
    });
    const masterOn = await collectZcodeCustomizeInventory({ zcodeHome: dataRoot, workspace });
    assert.deepEqual(
      masterOn.plugins.map((plugin) => `${plugin.name}:${plugin.enabled}`),
      ["p1:true", "p2:false", "p3:false"],
    );
    assert.equal(masterOn.diagnostics.masterPluginsEnabled, true);
    assert.equal(masterOn.diagnostics.enabledPluginCount, 1);

    // Master off: every plugin disabled regardless of its enabledPlugins entry.
    await writeUserConfig(dataRoot, {
      plugins: { enabled: false, enabledPlugins: { "p1@m": true, "p2@m": false } },
    });
    const masterOff = await collectZcodeCustomizeInventory({ zcodeHome: dataRoot, workspace });
    assert.deepEqual(
      masterOff.plugins.map((plugin) => `${plugin.name}:${plugin.enabled}`),
      ["p1:false", "p2:false", "p3:false"],
    );
    assert.equal(masterOff.diagnostics.masterPluginsEnabled, false);
    assert.equal(masterOff.diagnostics.enabledPluginCount, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("hooks enabled follows hooks.enabled === true across true, false, and absent", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "better-harness-zcode-hooks-enabled-"));
  const dataRoot = path.join(root, ".zcode");
  const workspace = path.join(root, "workspace");
  await mkdir(workspace, { recursive: true });
  const events = { Stop: [{ hooks: [{ type: "command", command: "node scripts/stop.mjs" }] }] };

  try {
    await writeUserConfig(dataRoot, { hooks: { enabled: true, events } });
    const enabled = await collectZcodeCustomizeInventory({ zcodeHome: dataRoot, workspace });
    assert.equal(enabled.diagnostics.userHooksEnabled, true);
    assert.deepEqual(
      enabled.manage.hooks.filter((item) => item.scope === "user").map((item) => `${item.step}:${item.enabled}`),
      ["Stop:true"],
    );

    await writeUserConfig(dataRoot, { hooks: { enabled: false, events } });
    const disabled = await collectZcodeCustomizeInventory({ zcodeHome: dataRoot, workspace });
    assert.equal(disabled.diagnostics.userHooksEnabled, false);
    assert.deepEqual(
      disabled.manage.hooks.filter((item) => item.scope === "user").map((item) => `${item.step}:${item.enabled}`),
      ["Stop:false"],
    );

    await writeUserConfig(dataRoot, { hooks: { events } });
    const absent = await collectZcodeCustomizeInventory({ zcodeHome: dataRoot, workspace });
    assert.equal(absent.diagnostics.userHooksEnabled, false);
    assert.deepEqual(
      absent.manage.hooks.filter((item) => item.scope === "user").map((item) => `${item.step}:${item.enabled}`),
      ["Stop:false"],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("includeUserHome: false keeps user-domain and plugin content out of the output", async () => {
  const fixture = await makeZcodeFixture();
  try {
    const projectOnly = await collectZcodeCustomizeInventory({
      zcodeHome: fixture.dataRoot,
      workspace: fixture.workspace,
      includeUserHome: false,
    });

    assert.deepEqual(projectOnly.plugins, []);
    assert.equal(projectOnly.diagnostics.userCollectionSkipped, "include-user-home-disabled");
    assert.equal(projectOnly.diagnostics.userConfigPath, null);
    assert.equal(projectOnly.diagnostics.pluginCacheRoot, null);
    assert.equal(projectOnly.diagnostics.installedPluginState, "skipped");
    assert.equal(scopesOf(projectOnly).has("user"), false);
    assert.equal(scopesOf(projectOnly).has("plugin"), false);

    // Project content survives.
    assert.deepEqual(
      projectOnly.manage.skills.filter((item) => item.scope === "project").map((item) => item.name).sort(),
      ["project-flow", "shared-standard"],
    );
    assert.deepEqual(
      projectOnly.manage.mcps.filter((item) => item.scope === "project").map((item) => item.name),
      ["project-db"],
    );
    assert.ok(projectOnly.manage.hooks.some((item) => item.scope === "project" && item.step === "SessionStart"));

    // No user-domain path may appear in any path-bearing field.
    const userRoots = [fixture.dataRoot, path.join(fixture.root, ".agents")];
    const pathStrings = pathStringsOf(projectOnly);
    for (const value of pathStrings) {
      for (const userRoot of userRoots) {
        assert.equal(
          value === userRoot || value.startsWith(`${userRoot}${path.sep}`),
          false,
          `user-domain path leaked: ${value}`,
        );
      }
    }
    assert.ok(pathStrings.length > 0, "expected project-domain paths in the output");
    assertNoCanaries(projectOnly);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("project MCP falls back to .agents/mcp.json and corrupt configs report diagnostics without throwing", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "better-harness-zcode-fallback-"));
  const dataRoot = path.join(root, ".zcode");
  const workspace = path.join(root, "workspace");
  await mkdir(workspace, { recursive: true });
  await writeUserConfig(dataRoot, {});
  await writeJson(path.join(workspace, ".agents", "mcp.json"), {
    mcpServers: { "fallback-mcp": { command: "npx", args: ["-y", "fb-mcp"] } },
  });

  try {
    // No configured project MCP servers -> fallback file supplies them.
    await writeJson(path.join(workspace, ".zcode", "config.json"), {
      hooks: { enabled: true, events: { Stop: [{ hooks: [{ type: "command", command: "node stop.mjs" }] }] } },
    });
    const withFallback = await collectZcodeCustomizeInventory({ zcodeHome: dataRoot, workspace });
    assert.equal(withFallback.diagnostics.projectMcpFallbackUsed, true);
    const fallbackServer = withFallback.manage.mcps.find((item) => item.name === "fallback-mcp");
    assert.ok(fallbackServer);
    assert.equal(fallbackServer.filePath, path.join(workspace, ".agents", "mcp.json"));
    assert.equal(withFallback.diagnostics.projectHooksEnabled, true);

    // A corrupt project config reports the diagnostic and keeps working.
    await writeText(path.join(workspace, ".zcode", "config.json"), "{ broken");
    const corrupt = await collectZcodeCustomizeInventory({ zcodeHome: dataRoot, workspace });
    assert.equal(corrupt.diagnostics.projectConfigParseFailed, true);
    assert.deepEqual(corrupt.manage.hooks.filter((item) => item.scope === "project"), []);
    assert.ok(corrupt.manage.mcps.some((item) => item.name === "fallback-mcp"));
    assertNoCanaries(corrupt);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("agent-customize CLI honours --zcode-home end to end without touching the real home", async () => {
  const fixture = await makeZcodeFixture();
  try {
    const result = spawnSync(process.execPath, [
      betterHarnessCliPath,
      "agent-customize",
      "inventory",
      "--provider",
      "zcode",
      "--workspace",
      fixture.workspace,
      "--zcode-home",
      fixture.dataRoot,
    ], { encoding: "utf8", cwd: process.cwd() });

    assert.equal(result.status, 0, result.stderr);
    const inventory = JSON.parse(result.stdout);
    assert.equal(inventory.provider, "zcode");
    assert.equal(inventory.zcodeHome, path.resolve(fixture.dataRoot));
    assert.notEqual(inventory.zcodeHome, path.join(os.homedir(), ".zcode"));
    assert.ok(inventory.manage.skills.some((item) => item.name === "user-skill" && item.scope === "user"));
    assert.ok(inventory.plugins.some((plugin) => plugin.name === "review-kit" && plugin.enabled));
    assertNoCanaries(inventory);

    const manage = spawnSync(process.execPath, [
      betterHarnessCliPath,
      "agent-customize",
      "manage",
      "--provider",
      "zcode",
      "--workspace",
      fixture.workspace,
      "--zcode-home",
      fixture.dataRoot,
      "--tab",
      "skills",
    ], { encoding: "utf8", cwd: process.cwd() });

    assert.equal(manage.status, 0, manage.stderr);
    const summary = JSON.parse(manage.stdout);
    assert.equal(summary.zcodeHome, path.resolve(fixture.dataRoot));
    assert.equal(summary.provider, "zcode");
    assert.ok(summary.count > 0);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});
