/**
 * ZCode configured-asset inventory.
 * Data root: explicit --zcode-home (disables ZCODE_* env vars), else
 * $ZCODE_STORAGE_DIR, else <home>/.zcode/cli/config.json `storage.dir`
 * (resolved against the user home; `~/` expands), else ~/.zcode.
 * Workspace: <workspace>/.zcode plus shared .agents directories.
 */
import { realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { expandHome, normalizeWorkspace, pathExists, walkFiles } from "../../session-analysis/index.mjs";
import { MANAGE_TABS } from "../constants.mjs";
import {
  buildManageCollections,
  collectHooksFromConfig,
  collectMarkdownItems,
  collectMcpFromConfig,
  collectMcpFromValue,
  collectRuleSources,
  collectSkillFiles,
  evidence,
  listDirectories,
  normalizePluginDisplayName,
  readJson,
  sanitizeMcpItems,
  sortByName,
  titleCase,
  workspaceSourceLabel,
} from "../core/items.mjs";

const PLUGIN_MANIFEST_CANDIDATES = Object.freeze([
  [".zcode-plugin", "plugin.json"],
  [".claude-plugin", "plugin.json"],
  [".codex-plugin", "plugin.json"],
]);
const UNRECOGNIZED_PLUGIN_SAMPLE_LIMIT = 8;
const PROJECT_CONFIG_CANDIDATES = Object.freeze([
  // When both exist, .zcode/config.json carries the higher precedence, matching
  // the runtime candidate order (zcode.json first, .zcode/config.json last).
  [".zcode", "config.json"],
  ["zcode.json"],
]);

function emptyPrimitives() {
  return { skills: [], subagents: [], rules: [], commands: [], hooks: [], mcps: [] };
}

async function resolveRealPath(filePath) {
  try {
    return await realpath(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

function sameRealPath(left, right) {
  return path.resolve(left) === path.resolve(right);
}

function objectRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Data-root resolution seam. `homeDir` and `env` are injectable so tests never
 * touch the real HOME or the ambient ZCODE_* environment: an explicit home
 * option wins and disables the environment entirely.
 */
export async function resolveZcodeDataRoot(options = {}) {
  const homeDir = path.resolve(expandHome(options.homeDir ?? os.homedir()));
  const env = options.env ?? process.env;
  const explicit = options.zcodeHome ?? options["zcode-home"] ?? options.home;
  if (typeof explicit === "string" && explicit.trim()) {
    return {
      dataRoot: path.resolve(expandHome(explicit)),
      resolution: "explicit-zcode-home",
    };
  }
  const storageDirEnv = typeof env.ZCODE_STORAGE_DIR === "string" ? env.ZCODE_STORAGE_DIR.trim() : "";
  if (storageDirEnv) {
    return {
      dataRoot: path.resolve(expandHome(storageDirEnv)),
      resolution: "env-zcode-storage-dir",
    };
  }
  const userConfigPath = path.join(homeDir, ".zcode", "cli", "config.json");
  const config = await readJson(userConfigPath);
  const configuredDir = objectRecord(config?.storage) && typeof config.storage.dir === "string"
    ? config.storage.dir.trim()
    : "";
  if (configuredDir) {
    // Runtime semantics: `~/` expands against the user home, absolute paths are
    // kept, relative values resolve against the user home.
    const dataRoot = configuredDir.startsWith("~/")
      ? path.join(homeDir, configuredDir.slice(2))
      : path.resolve(homeDir, configuredDir);
    return {
      dataRoot,
      resolution: "user-config-storage-dir",
    };
  }
  return {
    dataRoot: path.join(homeDir, ".zcode"),
    resolution: "default-user-home",
  };
}

async function readConfigState(filePath) {
  const exists = Boolean(filePath) && await pathExists(filePath);
  const config = exists ? await readJson(filePath) : undefined;
  return {
    path: filePath,
    exists,
    // readJson yields undefined both for missing and for corrupt files; the
    // corrupt case must not throw, only report a diagnostic.
    parseFailed: exists && config === undefined,
    config: objectRecord(config) ? config : {},
  };
}

async function readProjectConfigState(workspace) {
  let selectedPath;
  for (const segments of PROJECT_CONFIG_CANDIDATES) {
    const candidate = path.join(workspace, ...segments);
    if (await pathExists(candidate)) {
      selectedPath = candidate;
      break;
    }
  }
  return readConfigState(selectedPath);
}

function collectZcodeHooksFromConfig(config, context) {
  const hooksSection = objectRecord(config?.hooks) ? config.hooks : {};
  // ZCode hooks only take effect when hooks.enabled === true; events nest one
  // level deeper than the shared collector expects, so reshape before calling.
  const enabled = hooksSection.enabled === true;
  const events = objectRecord(hooksSection.events) ? hooksSection.events : {};
  const items = Object.keys(events).length > 0
    ? collectHooksFromConfig(
      { hooks: events },
      context,
      // Raw hook commands never serialize; only the sanitized display command
      // survives (arguments and inline secrets are dropped).
      { timeoutUnit: "seconds", includeCommand: false },
    )
    : [];
  return {
    enabled,
    items: items.map((item) => ({ ...item, enabled })),
  };
}

async function collectZcodeUserPrimitives(dataRoot, configState) {
  const agentsSkillsRoot = path.join(path.dirname(dataRoot), ".agents", "skills");
  const agentsCommandsRoot = path.join(path.dirname(dataRoot), ".agents", "commands");
  const servers = objectRecord(configState.config?.mcp?.servers) ? configState.config.mcp.servers : {};
  const hooks = collectZcodeHooksFromConfig(configState.config, {
    filePath: configState.path,
    scope: "user",
    sourceLabel: "User",
    rootForEvidence: dataRoot,
  });
  // Dedupe skills that appear both under <dataRoot>/skills and the shared
  // ~/.agents/skills via symlink.
  const byReal = new Map();
  for (const skill of [
    ...(await collectSkillFiles(path.join(dataRoot, "skills"), "user", "User", dataRoot)),
    ...(await collectSkillFiles(agentsSkillsRoot, "user", "User", agentsSkillsRoot)),
  ]) {
    const filePath = skill?.filePath ?? skill?.evidence?.path;
    if (!filePath) continue;
    const key = await resolveRealPath(filePath);
    if (!byReal.has(key)) byReal.set(key, skill);
  }
  return {
    skills: [...byReal.values()].sort(sortByName),
    subagents: await collectMarkdownItems(
      path.join(dataRoot, "agents"), "subagent", "user", "User", dataRoot,
    ),
    rules: await collectRuleSources([{
      type: "file",
      filePath: path.join(dataRoot, "AGENTS.md"),
      scope: "user",
      sourceLabel: "User",
      rootForEvidence: dataRoot,
      name: "AGENTS.md",
      sourceKind: "agents-md-compat",
      precedence: "before-project-rules",
      useHeading: true,
    }]),
    commands: [
      ...(await collectMarkdownItems(path.join(dataRoot, "commands"), "command", "user", "User", dataRoot)),
      ...(await collectMarkdownItems(agentsCommandsRoot, "command", "user", "User", agentsCommandsRoot)),
    ].sort(sortByName),
    hooks: hooks.items,
    mcps: sanitizeMcpItems(
      collectMcpFromValue(servers, "user", "User", configState.path, dataRoot),
    ),
    userHooksEnabled: hooks.enabled,
  };
}

async function collectZcodeWorkspacePrimitives(workspace, projectConfigState, dataRoot) {
  const sourceLabel = await workspaceSourceLabel(workspace);
  const projectZcodeRoot = path.join(workspace, ".zcode");
  const agentsSkillsRoot = path.join(workspace, ".agents", "skills");
  const agentsCommandsRoot = path.join(workspace, ".agents", "commands");
  // Do not double-count a shared tree as both user and project scope when the
  // workspace is the user home (or otherwise aliases the data root).
  const zcodeRootIsDataRoot = sameRealPath(
    await resolveRealPath(projectZcodeRoot),
    await resolveRealPath(dataRoot),
  );
  const agentsSkillsShared = sameRealPath(
    await resolveRealPath(agentsSkillsRoot),
    await resolveRealPath(path.join(path.dirname(dataRoot), ".agents", "skills")),
  );
  const hooks = collectZcodeHooksFromConfig(projectConfigState.config, {
    filePath: projectConfigState.path,
    scope: "project",
    sourceLabel,
    rootForEvidence: workspace,
  });
  const configuredServers = objectRecord(projectConfigState.config?.mcp?.servers)
    ? projectConfigState.config.mcp.servers
    : {};
  const hasConfiguredServers = Object.keys(configuredServers).length > 0;
  const fallbackPath = path.join(workspace, ".agents", "mcp.json");
  const projectMcps = hasConfiguredServers
    ? sanitizeMcpItems(
      collectMcpFromValue(configuredServers, "project", sourceLabel, projectConfigState.path, workspace),
    )
    : sanitizeMcpItems(
      await collectMcpFromConfig(fallbackPath, "project", sourceLabel, workspace),
    );
  return {
    skills: [
      ...(zcodeRootIsDataRoot
        ? []
        : await collectSkillFiles(path.join(projectZcodeRoot, "skills"), "project", sourceLabel, workspace)),
      ...(agentsSkillsShared
        ? []
        : await collectSkillFiles(agentsSkillsRoot, "project", sourceLabel, workspace)),
    ].sort(sortByName),
    subagents: [],
    rules: await collectRuleSources([{
      type: "file",
      filePath: path.join(workspace, "AGENTS.md"),
      scope: "project",
      sourceLabel,
      rootForEvidence: workspace,
      name: "AGENTS.md",
      sourceKind: "agents-md-compat",
      precedence: "after-provider-rules",
      useHeading: true,
    }]),
    commands: [
      ...(zcodeRootIsDataRoot
        ? []
        : await collectMarkdownItems(path.join(projectZcodeRoot, "commands"), "command", "project", sourceLabel, workspace)),
      ...(agentsSkillsShared
        ? []
        : await collectMarkdownItems(agentsCommandsRoot, "command", "project", sourceLabel, workspace)),
    ].sort(sortByName),
    hooks: hooks.items,
    mcps: projectMcps,
    projectHooksEnabled: hooks.enabled,
    projectMcpFallbackUsed: !hasConfiguredServers,
    projectMcpFallbackPath: fallbackPath,
  };
}

async function readZcodePluginManifest(pluginRoot) {
  let parseFailedPath;
  for (const segments of PLUGIN_MANIFEST_CANDIDATES) {
    const manifestPath = path.join(pluginRoot, ...segments);
    if (!(await pathExists(manifestPath))) continue;
    const manifest = await readJson(manifestPath);
    if (objectRecord(manifest)) {
      return { manifest, manifestPath };
    }
    // A malformed manifest must not mask a valid fallback candidate.
    parseFailedPath ??= manifestPath;
  }
  return { manifest: null, manifestPath: parseFailedPath ?? null };
}

// Probe the cached versions in selection order until one carries a recognized
// manifest; any of the cached versions identifies the plugin. versionDirs
// entries are full version-root paths (listDirectories contract).
async function readZcodePluginManifestAcrossVersions(versionDirs) {
  for (const versionRoot of versionDirs) {
    const { manifest, manifestPath } = await readZcodePluginManifest(versionRoot);
    if (manifest) return { manifest, manifestPath };
  }
  return { manifest: null, manifestPath: null };
}

async function collectZcodePlugin({ pluginDirName, marketplaceName, versionDirs, manifestResult, masterPluginsEnabled, enabledPlugins }) {
  const { manifest, manifestPath } = manifestResult;
  const name = typeof manifest?.name === "string" && manifest.name.trim()
    ? manifest.name.trim()
    : pluginDirName;
  const displayName = normalizePluginDisplayName(
    manifest?.displayName || titleCase(name),
    name,
  );
  const rootPath = versionDirs.at(-1);
  const selectedVersion = path.basename(rootPath);
  const plugin = {
    id: `zcode/plugins/${marketplaceName}/${pluginDirName}`,
    rootPath,
    scope: "plugin",
    sourceLabel: displayName,
    name,
    displayName,
    description: typeof manifest?.description === "string" ? manifest.description : "",
    version: typeof manifest?.version === "string" ? manifest.version : selectedVersion,
    marketplace: marketplaceName,
    versions: versionDirs.map((versionRoot) => path.basename(versionRoot)),
    installSources: ["user"],
    installSource: "user",
    originSource: "marketplace",
    installMatch: "zcode-plugin-cache",
    installType: "marketplace",
    // Plugin enablement: master switch on AND an explicit true for
    // "<manifest name>@<marketplace>" in plugins.enabledPlugins.
    enabled: masterPluginsEnabled && enabledPlugins[`${name}@${marketplaceName}`] === true,
    evidence: evidence(manifestPath ?? rootPath, rootPath),
  };
  plugin.skills = (await collectSkillFiles(rootPath, "plugin", displayName, rootPath)).sort(sortByName);
  plugin.commands = await collectMarkdownItems(
    path.join(rootPath, "commands"), "command", "plugin", displayName, rootPath,
  );
  plugin.subagents = await collectMarkdownItems(
    path.join(rootPath, "agents"), "subagent", "plugin", displayName, rootPath,
  );
  plugin.rules = [];
  const hookConfigs = await collectZcodePluginHookConfigs(rootPath);
  plugin.hooks = hookConfigs.flatMap(({ filePath, hooksMap }) =>
    collectHooksFromConfig(
      { hooks: hooksMap },
      { filePath, scope: "plugin", sourceLabel: displayName, rootForEvidence: rootPath },
      { timeoutUnit: "seconds", includeCommand: false },
    ),
  ).sort(sortByName);
  plugin.mcpServers = sanitizeMcpItems(
    await collectMcpFromConfig(path.join(rootPath, ".mcp.json"), "plugin", displayName, rootPath),
  );
  return plugin;
}

// ZCode plugin manifests keep hooks either as a hooks.json at the plugin root
// or as *.json files inside a hooks/ directory; the file body maps events to
// records with nested hooks[] (a flat event map is accepted as well).
async function collectZcodePluginHookConfigs(rootPath) {
  const candidates = [path.join(rootPath, "hooks.json")];
  const hooksDir = path.join(rootPath, "hooks");
  if (await pathExists(hooksDir)) {
    const files = await walkFiles(hooksDir, {
      maxDepth: 2,
      limit: 500,
      match: (filePath) => path.extname(filePath) === ".json",
    });
    candidates.push(...files);
  }
  const configs = [];
  for (const filePath of candidates) {
    if (!(await pathExists(filePath))) continue;
    const config = await readJson(filePath);
    if (!objectRecord(config)) continue;
    const hooksMap = objectRecord(config.hooks)
      ? config.hooks
      : Object.values(config).some(Array.isArray)
        ? config
        : {};
    if (Object.keys(hooksMap).length > 0) {
      configs.push({ filePath, hooksMap });
    }
  }
  return configs;
}

async function collectZcodePlugins(dataRoot, userConfigState, projectConfigState) {
  const cacheRoot = path.join(dataRoot, "cli", "plugins", "cache");
  const userPlugins = objectRecord(userConfigState.config?.plugins?.enabledPlugins)
    ? userConfigState.config.plugins.enabledPlugins
    : {};
  const projectPlugins = objectRecord(projectConfigState.config?.plugins?.enabledPlugins)
    ? projectConfigState.config.plugins.enabledPlugins
    : {};
  const enabledPlugins = { ...userPlugins, ...projectPlugins };
  const masterPluginsEnabled = userConfigState.config?.plugins?.enabled !== false
    && projectConfigState.config?.plugins?.enabled !== false;
  const plugins = [];
  const diagnostics = {
    pluginCacheRoot: cacheRoot,
    cachedMarketplaceCount: 0,
    cachedPluginDirCount: 0,
    cachedVersionDirCount: 0,
    recognizedPluginCount: 0,
    unrecognizedPluginCount: 0,
    unrecognizedPluginSample: [],
    enabledPluginCount: 0,
    masterPluginsEnabled,
  };
  const marketplaces = await listDirectories(cacheRoot);
  for (const marketplaceDir of marketplaces) {
    diagnostics.cachedMarketplaceCount += 1;
    const marketplaceName = path.basename(marketplaceDir);
    for (const pluginDir of await listDirectories(marketplaceDir)) {
      diagnostics.cachedPluginDirCount += 1;
      const versionDirs = await listDirectories(pluginDir);
      diagnostics.cachedVersionDirCount += versionDirs.length;
      if (versionDirs.length === 0) continue;
      const pluginDirName = path.basename(pluginDir);
      const manifestResult = await readZcodePluginManifestAcrossVersions(versionDirs);
      if (!manifestResult.manifest) {
        diagnostics.unrecognizedPluginCount += 1;
        if (diagnostics.unrecognizedPluginSample.length < UNRECOGNIZED_PLUGIN_SAMPLE_LIMIT) {
          diagnostics.unrecognizedPluginSample.push(`${marketplaceName}/${pluginDirName}`);
        }
        continue;
      }
      diagnostics.recognizedPluginCount += 1;
      plugins.push(await collectZcodePlugin({
        pluginDirName,
        marketplaceName,
        versionDirs,
        manifestResult,
        masterPluginsEnabled,
        enabledPlugins,
      }));
    }
  }
  diagnostics.enabledPluginCount = plugins.filter((plugin) => plugin.enabled).length;
  return {
    plugins: plugins.sort(sortByName),
    diagnostics,
    enabledPlugins,
    recordFiles: Object.keys(enabledPlugins).length > 0 ? [userConfigState.path] : [],
  };
}

export async function collectZcodeCustomizeInventory(options = {}) {
  const { dataRoot, resolution } = await resolveZcodeDataRoot(options);
  const zcodeHome = dataRoot;
  const workspace = normalizeWorkspace(options.workspace ?? process.cwd());
  const includeUserHome = options.includeUserHome !== false;
  const userConfigPath = includeUserHome
    ? path.join(zcodeHome, "cli", "config.json")
    : null;
  const [userConfigState, projectConfigState] = await Promise.all([
    includeUserHome ? readConfigState(userConfigPath) : Promise.resolve({ path: null, exists: false, parseFailed: false, config: {} }),
    readProjectConfigState(workspace),
  ]);
  const [pluginPack, user, project] = await Promise.all([
    includeUserHome
      ? collectZcodePlugins(zcodeHome, userConfigState, projectConfigState)
      : Promise.resolve({
        plugins: [],
        diagnostics: {
          pluginCacheRoot: null,
          cachedMarketplaceCount: 0,
          cachedPluginDirCount: 0,
          cachedVersionDirCount: 0,
          recognizedPluginCount: 0,
          unrecognizedPluginCount: 0,
          unrecognizedPluginSample: [],
          enabledPluginCount: 0,
          masterPluginsEnabled: undefined,
        },
        enabledPlugins: {},
        recordFiles: [],
      }),
    includeUserHome
      ? collectZcodeUserPrimitives(zcodeHome, userConfigState)
      : Promise.resolve(emptyPrimitives()),
    collectZcodeWorkspacePrimitives(workspace, projectConfigState, zcodeHome),
  ]);
  const plugins = pluginPack.plugins;
  return {
    generatedAt: new Date().toISOString(),
    provider: "zcode",
    zcodeHome,
    workspace,
    tabs: MANAGE_TABS,
    plugins,
    manage: buildManageCollections(plugins, user, project),
    diagnostics: {
      dataRootResolution: resolution,
      userConfigPath,
      userConfigExists: userConfigState.exists,
      userConfigParseFailed: userConfigState.parseFailed,
      projectConfigPath: projectConfigState.path,
      projectConfigExists: projectConfigState.exists,
      projectConfigParseFailed: projectConfigState.parseFailed,
      projectMcpFallbackPath: project.projectMcpFallbackPath,
      projectMcpFallbackUsed: project.projectMcpFallbackUsed,
      ...(includeUserHome
        ? { userHooksEnabled: user.userHooksEnabled }
        : { userCollectionSkipped: "include-user-home-disabled" }),
      projectHooksEnabled: project.projectHooksEnabled,
      pluginCacheRoot: pluginPack.diagnostics.pluginCacheRoot,
      installedPluginState: plugins.length > 0
        ? "zcode-plugin-cache"
        : includeUserHome ? "missing" : "skipped",
      cachedMarketplaceCount: pluginPack.diagnostics.cachedMarketplaceCount,
      cachedPluginDirCount: pluginPack.diagnostics.cachedPluginDirCount,
      cachedVersionDirCount: pluginPack.diagnostics.cachedVersionDirCount,
      recognizedPluginCount: pluginPack.diagnostics.recognizedPluginCount,
      unrecognizedPluginCount: pluginPack.diagnostics.unrecognizedPluginCount,
      unrecognizedPluginSample: pluginPack.diagnostics.unrecognizedPluginSample,
      enabledPluginCount: pluginPack.diagnostics.enabledPluginCount,
      masterPluginsEnabled: pluginPack.diagnostics.masterPluginsEnabled,
      installedPluginRecordFiles: includeUserHome ? pluginPack.recordFiles : [],
      remotePluginInstallMarkersRequired: false,
    },
    unsupported: [
      "marketplace entries that are registered but not extracted into cli/plugins/cache",
      "built-in plugins shipped inside the application install directory",
      "actual hook execution results (configuration inventory only)",
      "system-scope MCP sources (overlay layer above the user config)",
      "desktop v2 settings (desktop app storage is never read)",
      "skill and command disable overrides (skills.enabled, skillOverrides, commandOverrides)",
      "ZCODE.md and CLAUDE.md instruction files",
      "workspace hook trust gating (project hooks stay execution-blocked until trusted)",
      "cached plugin version selection by directory-name order rather than the runtime pin",
    ],
  };
}
