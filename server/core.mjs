import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CLAUDE_VALID_EFFORTS,
  CLAUDE_VALID_MODES,
  createClaudeProvider,
  findClaudeExecutable,
  readClaudeUserSettings,
} from './providers/claude.mjs';
import {
  CODEX_VALID_EFFORTS,
  CODEX_VALID_MODES,
  createCodexProvider,
  findCodexExecutable,
  normalizeCodexEffort,
  readCodexUserSettings,
} from './providers/codex.mjs';
import {
  applyPluginUpdate,
  checkPluginUpdate,
  isAllowedGithubUrl,
  openExternalUrl,
  readPluginMeta,
  readStoredUpdateMeta,
} from './updater.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_WAIT_TIMEOUT_SEC = 45;
export const MIN_WAIT_TIMEOUT_SEC = 5;
export const MAX_WAIT_TIMEOUT_SEC = 120;

/**
 * Normalize a wait-interval value (seconds) into the valid [5, 120] integer range.
 * Non-numeric / non-finite / empty values fall back to `fallback` (default 45).
 */
export function normalizeWaitTimeoutSec(raw, fallback = DEFAULT_WAIT_TIMEOUT_SEC) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_WAIT_TIMEOUT_SEC, Math.max(MIN_WAIT_TIMEOUT_SEC, n));
}

/** Coerce a value into a positive integer token count, else null. */
function toPositiveInt(value) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Resolve the context window / auto-compact limit for a model from the provider's
 * discovered settings. Model ids may carry a `[1m]`-style suffix, so fall back to a
 * base-id match before the provider's default window.
 */
function resolveContextMeta(settings, modelId) {
  const models = Array.isArray(settings?.availableModels) ? settings.availableModels : [];
  const wanted = String(modelId || '').trim();
  const baseOf = (id) => String(id || '').replace(/\[[^\]]+\]$/, '');
  let entry = wanted ? models.find((m) => m && m.model === wanted) : null;
  if (!entry && wanted) {
    const base = baseOf(wanted);
    entry = models.find((m) => m && (m.model === base || baseOf(m.model) === base)) || null;
  }
  return {
    contextWindow:
      toPositiveInt(entry?.contextWindow) || toPositiveInt(settings?.defaultContextWindow) || null,
    autoCompactWindow:
      toPositiveInt(entry?.autoCompactWindow) || toPositiveInt(settings?.autoCompactWindow) || null,
  };
}

export function defaultPluginRoot() {
  return fs.existsSync(path.join(__dirname, '..', 'plugin.json'))
    ? path.resolve(__dirname, '..')
    : path.resolve(__dirname, '..', '..');
}

export function defaultDataDir() {
  return path.join(os.homedir(), '.gemini', 'config', 'agy-claude-codex');
}

// Non-destructive one-time migration from host-managed ${PLUGIN_DATA} (which Antigravity deletes
// on plugin uninstall) into ~/.gemini/config/agy-claude-codex/ so history survives uninstall/reinstall.
function migrateLegacyData(legacyDir, targetDir) {
  if (!legacyDir) return;
  try {
    const srcRoot = path.resolve(legacyDir);
    const dstRoot = path.resolve(targetDir);
    if (srcRoot.toLowerCase() === dstRoot.toLowerCase() || !fs.existsSync(srcRoot)) return;

    const copyIfMissing = (src, dst) => {
      try {
        if (!fs.existsSync(src) || fs.existsSync(dst)) return;
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
      } catch {
        // ignore single-file errors
      }
    };

    const copyDirMissing = (srcDir, dstDir) => {
      if (!fs.existsSync(srcDir)) return;
      fs.mkdirSync(dstDir, { recursive: true });
      for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
        const s = path.join(srcDir, entry.name);
        const d = path.join(dstDir, entry.name);
        if (entry.isDirectory()) {
          copyDirMissing(s, d);
        } else if (entry.isFile()) {
          copyIfMissing(s, d);
        }
      }
    };

    copyIfMissing(path.join(srcRoot, 'config.json'), path.join(dstRoot, 'config.json'));
    copyIfMissing(
      path.join(srcRoot, 'conversation-cwds.json'),
      path.join(dstRoot, 'conversation-cwds.json')
    );
    copyDirMissing(path.join(srcRoot, 'runs'), path.join(dstRoot, 'runs'));
    copyDirMissing(path.join(srcRoot, 'uploads'), path.join(dstRoot, 'uploads'));
  } catch {
    // never block engine startup
  }
}

/**
 * Shared, dependency-free runner engine used by both:
 * - the thin MCP stdio bridge (server/index.mjs), and
 * - the local Antigravity sidecar process (sidecars/agy_claude_codex/server.mjs).
 *
 * options:
 *   pluginRoot   – plugin installation root (defaults to the repo/plugin root)
 *   dataDir      – persistent data directory (~/.gemini/config/agy-claude-codex)
 *   legacyDataDir– optional host-managed ${PLUGIN_DATA} for one-time migration
 *   watchedFiles – files whose mtime drives "refresh plugin" warnings
 */
export function createRunnerEngine(options = {}) {
  const pluginRoot = path.resolve(options.pluginRoot || defaultPluginRoot());
  const dataDir = path.resolve(
    options.dataDir || process.env.AGY_CLAUDE_CODEX_DATA_DIR || defaultDataDir()
  );
  const legacyDataDir = options.legacyDataDir || '';
  const runsDir = path.join(dataDir, 'runs');
  const uploadsDir = path.join(dataDir, 'uploads');
  const configFile = path.join(dataDir, 'config.json');
  const conversationCwdsFile = path.join(dataDir, 'conversation-cwds.json');

  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(uploadsDir, { recursive: true });

  migrateLegacyData(legacyDataDir, dataDir);

  // Release the Windows directory handle on pluginRoot (which Antigravity may set as the
  // process cwd) so uninstalling or upgrading the plugin never fails with EBUSY/unlinkat errors.
  try {
    const curCwd = path.resolve(process.cwd()).toLowerCase();
    const rootAbs = path.resolve(pluginRoot).toLowerCase();
    if (curCwd === rootAbs || curCwd.startsWith(rootAbs + path.sep)) {
      process.chdir(os.homedir());
    }
  } catch {
    // ignore
  }

  const PROVIDER_IDS = ['claude', 'codex'];
  const PROVIDER_META = {
    claude: {
      label: 'Claude Code',
      validEfforts: CLAUDE_VALID_EFFORTS,
      validModes: CLAUDE_VALID_MODES,
      defaultEffort: 'high',
      defaultMode: 'auto',
      installCommand: 'npm install -g @anthropic-ai/claude-code',
      findExecutable: findClaudeExecutable,
      readUserSettings: readClaudeUserSettings,
    },
    codex: {
      label: 'Codex',
      validEfforts: CODEX_VALID_EFFORTS,
      validModes: CODEX_VALID_MODES,
      defaultEffort: 'high',
      defaultMode: 'workspace-write',
      installCommand: 'npm install -g @openai/codex',
      findExecutable: findCodexExecutable,
      readUserSettings: readCodexUserSettings,
    },
  };

  function isProviderId(value) {
    return value === 'claude' || value === 'codex';
  }

  // ---------------------------------------------------------------------------
  // Shared run-store primitives (injected into both providers)
  // ---------------------------------------------------------------------------

  /** @type {Map<string, any>} */
  const runs = new Map();
  /** @type {Map<string, import('node:child_process').ChildProcess>} */
  const activeChildren = new Map();
  /** @type {Map<string, NodeJS.Timeout>} */
  const graceKillTimers = new Map();
  /** @type {Map<string, Set<Function>>} */
  const finishWaiters = new Map();
  /** @type {Map<string, NodeJS.Timeout>} */
  const saveTimers = new Map();

  function clearGraceKillTimer(runId) {
    const t = graceKillTimers.get(runId);
    if (t) {
      clearTimeout(t);
      graceKillTimers.delete(runId);
    }
  }

  function killChildProcessTree(child) {
    if (!child) return;
    try {
      if (process.platform === 'win32' && child.pid) {
        spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      } else {
        child.kill('SIGTERM');
      }
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  }

  let globalRevision = 1;
  let latestRunId = null;

  function bumpRevision(run) {
    globalRevision += 1;
    if (run) run.revision = globalRevision;
  }

  function truncateText(text, maxLen = 4000) {
    if (typeof text !== 'string') return '';
    if (text.length <= maxLen) return text;
    return text.slice(0, maxLen) + `\n... [已截断，共 ${text.length} 字符]`;
  }

  function stripRuntimeFields(obj) {
    if (!obj || typeof obj !== 'object') return obj;
    const out = {};
    for (const [key, value] of Object.entries(obj)) {
      if (key.startsWith('_')) continue;
      out[key] = value;
    }
    if (Array.isArray(out.subagents)) {
      out.subagents = out.subagents.map((sub) => stripRuntimeFields(sub));
    }
    return out;
  }

  function persistRunNow(run) {
    const existing = saveTimers.get(run.id);
    if (existing) {
      clearTimeout(existing);
      saveTimers.delete(run.id);
    }
    if (runs.get(run.id) !== run) return;
    try {
      const file = path.join(runsDir, `${run.id}.json`);
      const snapshot = stripRuntimeFields(run);
      fs.writeFileSync(file, JSON.stringify(snapshot, null, 2), 'utf8');
    } catch {
      // ignore disk errors
    }
  }

  function schedulePersistRun(run) {
    if (saveTimers.has(run.id)) return;
    const t = setTimeout(() => {
      saveTimers.delete(run.id);
      persistRunNow(run);
    }, 800);
    saveTimers.set(run.id, t);
  }

  /**
   * When a run ends, a streaming rate estimate is no longer "live". Clear the flag
   * so the UI shows the settled value (or the last exact one) before persisting.
   */
  function settleContextUsage(run) {
    if (run?.contextUsage?.rateEstimated) {
      run.contextUsage.rateEstimated = false;
      run.contextUsage.updatedAt = Date.now();
    }
  }

  function pushEvent(run, ev) {
    const seq = (run.events.length ? run.events[run.events.length - 1].seq : 0) + 1;
    const item = { seq, ts: Date.now(), ...ev };
    run.events.push(item);
    bumpRevision(run);
    schedulePersistRun(run);
    return item;
  }

  function onRevision() {
    globalRevision += 1;
  }

  function writeRunStdin(run, data) {
    const child = run ? activeChildren.get(run.id) : null;
    if (!child || !child.stdin || child.stdin.destroyed || !child.stdin.writable) return false;
    try {
      child.stdin.write(data);
      return true;
    } catch {
      return false;
    }
  }

  function closeRunStdin(run) {
    const child = run ? activeChildren.get(run.id) : null;
    if (!child || !child.stdin || child.stdin.destroyed) return;
    try {
      if (child.stdin.writable) child.stdin.end();
    } catch {
      // ignore
    }
  }

  function closeAndGraceKillRun(run, graceMs = 1500) {
    if (!run) return;
    const child = activeChildren.get(run.id);
    if (!child) return;
    closeRunStdin(run);
    clearGraceKillTimer(run.id);
    const timer = setTimeout(() => {
      graceKillTimers.delete(run.id);
      if (activeChildren.get(run.id) !== child) return;
      activeChildren.delete(run.id);
      killChildProcessTree(child);
    }, Math.max(100, Number(graceMs) || 1500));
    timer.unref?.();
    graceKillTimers.set(run.id, timer);
  }

  function finalizeRun(run, { status = 'completed', error = null, exitCode = null, closeGraceMs = 1500 } = {}) {
    if (!run) return;
    const meta = providerMeta(run.provider);
    const providerImpl = providerFor(run.provider);

    // Mark any open streaming blocks as done
    for (const ev of run.events) {
      if (ev.done === false) ev.done = true;
    }
    // Extract fallback resultText from last text event
    if (!run.resultText) {
      for (let i = run.events.length - 1; i >= 0; i--) {
        if (run.events[i].kind === 'text' && run.events[i].text?.trim()) {
          run.resultText = run.events[i].text.trim();
          break;
        }
      }
    }

    if (run.status === 'running') {
      run.finishedAt = Date.now();
      run.durationMs = run.durationMs || run.finishedAt - run.startedAt;
      if (exitCode !== null && exitCode !== undefined) {
        run.exitCode = exitCode;
      }
      if (status === 'completed' && !run.isError) {
        run.status = 'completed';
        run.liveStatus = '已完成';
      } else if (status === 'stopped') {
        run.status = 'stopped';
        run.liveStatus = '已手动停止';
        if (error) run.error = error;
      } else {
        run.status = 'failed';
        run.isError = true;
        run.error =
          error ||
          run.error ||
          (exitCode !== null && exitCode !== undefined
            ? `${meta.label} 退出码 ${exitCode}`
            : `${meta.label} 执行失败`);
        run.liveStatus =
          exitCode !== null && exitCode !== undefined
            ? `执行失败 (exit ${exitCode})`
            : '执行失败';
      }
      pushEvent(run, {
        kind: 'result',
        isError: run.status !== 'completed',
        numTurns: run.numTurns,
        durationMs: run.durationMs,
        text: run.status === 'completed' ? '任务执行完成' : run.error,
      });
    }

    // Final watcher flush + converge unfinished subagents and clear pending interactions.
    providerImpl.cleanupRunWatchers?.(run, { flush: true });
    run.pendingInteractions = [];
    // Flush any final usage event before settling the streaming-rate flag.
    settleContextUsage(run);
    bumpRevision(run);
    persistRunNow(run);
    notifyFinishWaiters(run.id);

    if (closeGraceMs > 0 && activeChildren.has(run.id)) {
      closeAndGraceKillRun(run, closeGraceMs);
    }
  }

  const providerInstances = {
    claude: createClaudeProvider({
      pushEvent,
      bumpRevision,
      schedulePersistRun,
      onRevision,
      notifyWaiters: (runId) => notifyFinishWaiters(runId),
      writeRunStdin,
      closeRunStdin,
    }),
    codex: createCodexProvider({
      pushEvent,
      bumpRevision,
      schedulePersistRun,
      notifyWaiters: (runId) => notifyFinishWaiters(runId),
      writeRunStdin,
      closeRunStdin,
      finishRun: (run, opts) => finalizeRun(run, opts),
    }),
  };

  function providerFor(id) {
    return providerInstances[isProviderId(id) ? id : 'claude'];
  }

  function providerMeta(id) {
    return PROVIDER_META[isProviderId(id) ? id : 'claude'];
  }

  // ---------------------------------------------------------------------------
  // Local CLI installation status (pure filesystem/PATH probing, short TTL cache)
  // ---------------------------------------------------------------------------

  const CLI_STATUS_TTL_MS = 15 * 1000;
  let cliStatusCache = null; // { ts, data }

  function detectProviderCli(providerId) {
    const id = isProviderId(providerId) ? providerId : 'claude';
    const meta = PROVIDER_META[id];
    let cli = null;
    try {
      cli = meta.findExecutable();
    } catch {
      cli = null;
    }
    return {
      installed: Boolean(cli?.found),
      executablePath: cli?.executablePath || null,
      source: cli?.source || 'not-found',
      installCommand: meta.installCommand,
      brokenReason: cli?.brokenReason || null,
    };
  }

  function getCliStatus(force = false) {
    if (!force && cliStatusCache && Date.now() - cliStatusCache.ts < CLI_STATUS_TTL_MS) {
      return cliStatusCache.data;
    }
    const data = {};
    for (const id of PROVIDER_IDS) {
      data[id] = detectProviderCli(id);
    }
    cliStatusCache = { ts: Date.now(), data };
    return data;
  }

  function missingCliMessage(providerId, cliInfo = null) {
    const meta = PROVIDER_META[providerId];
    if (cliInfo?.source === 'broken' || cliInfo?.brokenReason) {
      if (providerId === 'codex') {
        return `检测到 ${meta.label} 本机 CLI 安装残缺（${cliInfo.brokenReason || '缺少平台原生二进制'}），且未找到可用的 Codex Desktop / 编辑器扩展备用程序。请重新安装：${meta.installCommand}@latest，安装后在面板点击「重新检测」再试。`;
      }
      return `检测到 ${meta.label} 本机 CLI 安装残缺（${cliInfo.brokenReason || '缺少原生二进制'}）。请重新安装：${meta.installCommand}@latest，安装后在面板点击「重新检测」再试。`;
    }
    return `未检测到 ${meta.label} 本机 CLI，任务未启动。请先安装：${meta.installCommand}，安装后在面板点击「重新检测」再试。`;
  }

  // ---------------------------------------------------------------------------
  // User-settings discovery per provider
  // ---------------------------------------------------------------------------

  const discoveredSettings = {
    claude: readClaudeUserSettings(),
    codex: readCodexUserSettings(),
  };

  function reloadDiscoveredSettings(providerId = null) {
    const ids = providerId && isProviderId(providerId) ? [providerId] : PROVIDER_IDS;
    for (const id of ids) {
      discoveredSettings[id] = PROVIDER_META[id].readUserSettings();
    }
  }

  function isPluginInternalDir(p) {
    if (!p) return true;
    const norm = path.resolve(p).toLowerCase();
    return norm.includes(path.join('.gemini', 'config', 'plugins').toLowerCase());
  }

  // ---------------------------------------------------------------------------
  // Persistent config: activeProvider + independent per-provider selections
  // ---------------------------------------------------------------------------

  function normalizeEffortFor(providerId, value) {
    if (providerId === 'codex') return normalizeCodexEffort(value);
    const meta = PROVIDER_META[providerId];
    return typeof value === 'string' && meta.validEfforts.has(value) ? value : null;
  }

  function defaultProviderConfig(providerId) {
    const meta = PROVIDER_META[providerId];
    const settings = discoveredSettings[providerId];
    return {
      model:
        typeof settings.defaultModel === 'string' && settings.defaultModel.trim()
          ? settings.defaultModel.trim()
          : '',
      effort: normalizeEffortFor(providerId, settings.defaultEffort) || meta.defaultEffort,
      permissionMode: meta.defaultMode,
      ...(providerId === 'claude' ? { ultracode: false } : {}),
      ...(providerId === 'codex' ? { fastMode: Boolean(settings.defaultFastMode) } : {}),
    };
  }

  function normalizeProviderConfig(providerId, saved) {
    const meta = PROVIDER_META[providerId];
    const fallback = defaultProviderConfig(providerId);
    const raw = saved && typeof saved === 'object' ? saved : {};
    const legacyUltracode = providerId === 'claude' && raw.effort === 'ultracode';
    return {
      model: typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : fallback.model,
      effort: normalizeEffortFor(providerId, raw.effort) || fallback.effort,
      permissionMode: meta.validModes.has(raw.permissionMode)
        ? raw.permissionMode
        : fallback.permissionMode,
      ...(providerId === 'claude' ? { ultracode: Boolean(raw.ultracode || legacyUltracode) } : {}),
      ...(providerId === 'codex'
        ? { fastMode: typeof raw.fastMode === 'boolean' ? raw.fastMode : Boolean(fallback.fastMode) }
        : {}),
    };
  }

  function loadConfig() {
    let saved = {};
    try {
      if (fs.existsSync(configFile)) {
        saved = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      }
    } catch {
      saved = {};
    }
    const savedCwd = typeof saved.defaultCwd === 'string' ? saved.defaultCwd.trim() : '';
    const validSavedCwd =
      savedCwd && fs.existsSync(savedCwd) && !isPluginInternalDir(savedCwd) ? savedCwd : '';

    let activeProvider = isProviderId(saved.activeProvider) ? saved.activeProvider : null;
    if (!activeProvider) {
      // First launch (no saved engine yet): pick Codex when Claude Code is not installed
      // but Codex is, so the panel opens on an engine that can actually run tasks.
      const cliStatus = getCliStatus();
      activeProvider =
        !cliStatus.claude.installed && cliStatus.codex.installed ? 'codex' : 'claude';
    }
    const providers = {};
    for (const id of PROVIDER_IDS) {
      providers[id] = normalizeProviderConfig(id, saved.providers?.[id]);
    }

    return {
      activeProvider,
      defaultCwd: validSavedCwd || os.homedir(),
      followConversationCwd: saved.followConversationCwd !== false,
      notifyUpdates: saved.notifyUpdates !== false,
      waitTimeoutSec: normalizeWaitTimeoutSec(saved.waitTimeoutSec),
      providers,
    };
  }

  let currentConfig = loadConfig();

  function persistConfig() {
    fs.writeFileSync(configFile, JSON.stringify(currentConfig, null, 2), 'utf8');
  }

  function saveConfig(patch = {}) {
    const next = {
      ...currentConfig,
      providers: {
        claude: { ...currentConfig.providers.claude },
        codex: { ...currentConfig.providers.codex },
      },
    };

    // Which provider's model/effort/permissionMode does this patch target?
    const targetProvider = isProviderId(patch.provider)
      ? patch.provider
      : isProviderId(patch.activeProvider)
      ? patch.activeProvider
      : currentConfig.activeProvider;
    const meta = PROVIDER_META[targetProvider];
    const providerCfg = next.providers[targetProvider];

    if (typeof patch.model === 'string' && patch.model.trim())
      providerCfg.model = patch.model.trim();
    const normalizedPatchEffort = normalizeEffortFor(targetProvider, patch.effort);
    if (normalizedPatchEffort) providerCfg.effort = normalizedPatchEffort;
    if (targetProvider === 'claude' && typeof patch.ultracode === 'boolean') {
      providerCfg.ultracode = patch.ultracode;
    }
    if (targetProvider === 'codex' && typeof patch.fastMode === 'boolean') {
      providerCfg.fastMode = patch.fastMode;
    }
    if (typeof patch.permissionMode === 'string' && meta.validModes.has(patch.permissionMode)) {
      providerCfg.permissionMode = patch.permissionMode;
    }

    if (typeof patch.defaultCwd === 'string' && patch.defaultCwd.trim()) {
      next.defaultCwd = patch.defaultCwd.trim();
    }
    if (typeof patch.followConversationCwd === 'boolean') {
      next.followConversationCwd = patch.followConversationCwd;
    }
    if (typeof patch.notifyUpdates === 'boolean') {
      next.notifyUpdates = patch.notifyUpdates;
    }
    if (patch.waitTimeoutSec !== undefined) {
      next.waitTimeoutSec = normalizeWaitTimeoutSec(
        patch.waitTimeoutSec,
        currentConfig.waitTimeoutSec
      );
    }
    if (isProviderId(patch.activeProvider)) {
      next.activeProvider = patch.activeProvider;
    }

    currentConfig = next;
    persistConfig();
    return currentConfig;
  }

  function activeProviderConfig() {
    return currentConfig.providers[currentConfig.activeProvider];
  }

  // ---------------------------------------------------------------------------
  // Antigravity conversation working directory tracking (populated by hooks/track-cwd.mjs)
  // ---------------------------------------------------------------------------

  let convCwdCache = { mtime: 0, latest: null, byConversation: {} };

  function normalizeValidDir(p) {
    if (typeof p !== 'string' || !p.trim()) return '';
    try {
      const resolved = path.resolve(p.trim());
      if (
        !isPluginInternalDir(resolved) &&
        fs.existsSync(resolved) &&
        fs.statSync(resolved).isDirectory()
      ) {
        return resolved;
      }
    } catch {
      // ignore
    }
    return '';
  }

  function syncConversationCwds() {
    try {
      if (!fs.existsSync(conversationCwdsFile)) return;
      const mtime = fs.statSync(conversationCwdsFile).mtimeMs;
      if (mtime === convCwdCache.mtime) return;
      const raw = JSON.parse(fs.readFileSync(conversationCwdsFile, 'utf8'));
      if (raw && typeof raw === 'object') {
        convCwdCache = {
          mtime,
          latest: raw.latest || null,
          byConversation:
            raw.byConversation && typeof raw.byConversation === 'object'
              ? raw.byConversation
              : {},
        };
        globalRevision += 1;
      }
    } catch {
      // ignore transient read error while hook is writing
    }
  }

  function recordConversationCwd(convId, rawCwd) {
    const cwd = normalizeValidDir(rawCwd);
    if (!cwd) return;
    syncConversationCwds();
    const prev = convId ? convCwdCache.byConversation?.[convId] : null;
    if (prev && prev.cwd === cwd) return;
    const now = Date.now();
    const byConversation = { ...(convCwdCache.byConversation || {}) };
    if (convId) {
      byConversation[convId] = { cwd, workspacePaths: [cwd], updatedAt: now };
    }
    const latest = {
      conversationId: convId || convCwdCache.latest?.conversationId || '',
      cwd,
      updatedAt: now,
    };
    const store = { latest, byConversation };
    try {
      fs.writeFileSync(conversationCwdsFile, JSON.stringify(store, null, 2), 'utf8');
      const mtime = fs.statSync(conversationCwdsFile).mtimeMs;
      convCwdCache = { mtime, latest, byConversation };
      globalRevision += 1;
    } catch {
      // ignore
    }
  }

  // workspaceCwd is the live host workspace pushed by the Sidecar preload
  // (window.sidecar.getWorkspaceUris / onWorkspaceChange). When no conversationId
  // is bound (global Aux Pane view), prefer the live host workspace over the stale
  // `latest` hook entry so switching folders in Antigravity takes effect immediately
  // even before sending a message in the main Antigravity chat.
  function resolveConfigForConversation(convId, workspaceCwd = '') {
    syncConversationCwds();
    const follow = currentConfig.followConversationCwd !== false;
    const sidecarCwd = normalizeValidDir(workspaceCwd);
    let conversationCwd = '';
    let cwdSource = 'manual';

    if (convId) {
      conversationCwd = normalizeValidDir(convCwdCache.byConversation?.[convId]?.cwd);
      if (conversationCwd) {
        if (follow) cwdSource = 'conversation';
      } else if (sidecarCwd) {
        conversationCwd = sidecarCwd;
        if (follow) cwdSource = 'sidecar-workspace';
      }
    } else if (sidecarCwd) {
      conversationCwd = sidecarCwd;
      if (follow) cwdSource = 'sidecar-workspace';
    } else {
      conversationCwd = normalizeValidDir(convCwdCache.latest?.cwd);
      if (follow && conversationCwd) {
        cwdSource = 'latest-conversation';
      }
    }

    const effectiveCwd = follow && conversationCwd ? conversationCwd : currentConfig.defaultCwd;
    const activeProvider = currentConfig.activeProvider;
    const active = currentConfig.providers[activeProvider];
    return {
      activeProvider,
      model: active.model,
      effort: active.effort,
      ultracode: activeProvider === 'claude' ? Boolean(active.ultracode) : false,
      fastMode: activeProvider === 'codex' ? Boolean(active.fastMode) : false,
      permissionMode: active.permissionMode,
      providers: currentConfig.providers,
      defaultCwd: currentConfig.defaultCwd,
      followConversationCwd: currentConfig.followConversationCwd,
      notifyUpdates: currentConfig.notifyUpdates !== false,
      waitTimeoutSec: currentConfig.waitTimeoutSec,
      effectiveCwd,
      conversationCwd: conversationCwd || '',
      cwdSource,
      conversationId: convId || null,
    };
  }

  // ---------------------------------------------------------------------------
  // Native OS folder picker (Windows IFileDialog / macOS osascript / Linux zenity)
  // ---------------------------------------------------------------------------

  let activeDirPickPromise = null;

  function runPickerCommand(command, args, envExtra = {}) {
    return new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      let child;
      try {
        child = spawn(command, args, {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          env: { ...process.env, ...envExtra },
        });
      } catch (err) {
        reject(err);
        return;
      }
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          child.kill();
        } catch {
          // ignore
        }
        reject(new Error('选择文件夹超时'));
      }, 300_000);
      child.stdout.on('data', (d) => {
        stdout += d.toString('utf8');
      });
      child.stderr.on('data', (d) => {
        stderr += d.toString('utf8');
      });
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });
  }

  async function pickDirectoryNative(initialDir) {
    if (activeDirPickPromise) {
      return activeDirPickPromise;
    }
    const safeInitial = normalizeValidDir(initialDir) || '';
    const job = (async () => {
      if (process.platform === 'win32') {
        const scriptPath = path.join(pluginRoot, 'scripts', 'pick-folder.ps1');
        if (!fs.existsSync(scriptPath)) {
          throw new Error('缺少目录选择脚本: scripts/pick-folder.ps1');
        }
        const { code, stdout, stderr } = await runPickerCommand(
          'powershell.exe',
          ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
          {
            AGY_PICK_INITIAL_DIR: safeInitial,
            AGY_PICK_TITLE: '选择工作目录',
          }
        );
        if (code !== 0) {
          throw new Error((stderr || stdout || `exit ${code}`).trim());
        }
        const line = stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .pop();
        if (!line) return { canceled: true, path: '' };
        const parsed = JSON.parse(line);
        if (parsed.canceled || !parsed.path) return { canceled: true, path: '' };
        return { canceled: false, path: path.resolve(String(parsed.path)) };
      }

      if (process.platform === 'darwin') {
        const esc = (s) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        const script = safeInitial
          ? `POSIX path of (choose folder with prompt "选择工作目录" default location POSIX file "${esc(
              safeInitial
            )}")`
          : 'POSIX path of (choose folder with prompt "选择工作目录")';
        const { code, stdout, stderr } = await runPickerCommand('osascript', ['-e', script]);
        if (code !== 0) {
          if (/User canceled|-128/i.test(stderr)) return { canceled: true, path: '' };
          throw new Error((stderr || `osascript exit ${code}`).trim());
        }
        const picked = stdout.trim().replace(/\/+$/, '') || '/';
        return { canceled: false, path: picked };
      }

      // Linux: try zenity, then kdialog
      const linuxAttempts = [
        [
          'zenity',
          [
            '--file-selection',
            '--directory',
            '--title=选择工作目录',
            ...(safeInitial ? [`--filename=${safeInitial}/`] : []),
          ],
        ],
        ['kdialog', ['--getexistingdirectory', safeInitial || os.homedir(), '--title', '选择工作目录']],
      ];
      let lastErr = null;
      for (const [cmd, args] of linuxAttempts) {
        try {
          const { code, stdout, stderr } = await runPickerCommand(cmd, args);
          if (code === 0 && stdout.trim()) {
            return { canceled: false, path: path.resolve(stdout.trim()) };
          }
          if (code === 1) {
            return { canceled: true, path: '' };
          }
          lastErr = new Error((stderr || `${cmd} exit ${code}`).trim());
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr || new Error('当前系统未找到 zenity 或 kdialog 文件夹选择工具');
    })().finally(() => {
      activeDirPickPromise = null;
    });

    activeDirPickPromise = job;
    return job;
  }

  // ---------------------------------------------------------------------------
  // Workspace context indexing & local file uploads
  // ---------------------------------------------------------------------------

  const MAX_UPLOAD_BYTES = 15 * 1024 * 1024; // 15 MiB per file
  const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg']);
  const IGNORED_DIRS = new Set([
    '.git',
    'node_modules',
    '.next',
    '.nuxt',
    'dist',
    'build',
    'out',
    'target',
    '__pycache__',
    '.venv',
    'venv',
    '.idea',
    '.cache',
    'coverage',
    '.turbo',
    '.parcel-cache',
    '.svelte-kit',
    'bin',
    'obj',
  ]);
  const VISIBLE_DOT_DIRS = new Set(['.claude', '.codex', '.agents', '.env.example']);

  const workspaceIndexCache = new Map(); // cwd -> { ts, items, truncated }

  function indexWorkspace(cwd, forceRefresh = false) {
    const effCwd = (cwd && cwd.trim()) || currentConfig.defaultCwd || '';
    if (!effCwd || !fs.existsSync(effCwd)) {
      return { cwd: effCwd, items: [], truncated: false };
    }
    const resolvedRoot = path.resolve(effCwd);
    const cached = workspaceIndexCache.get(resolvedRoot);
    if (!forceRefresh && cached && Date.now() - cached.ts < 8000) {
      return { cwd: resolvedRoot, items: cached.items, truncated: cached.truncated };
    }

    const items = [];
    const maxItems = 2500;
    const maxDepth = 6;
    let truncated = false;

    const queue = [{ dir: resolvedRoot, rel: '', depth: 0 }];
    while (queue.length > 0 && items.length < maxItems) {
      const { dir, rel, depth } = queue.shift();
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      for (const ent of entries) {
        if (ent.name.startsWith('.') && !VISIBLE_DOT_DIRS.has(ent.name)) {
          if (IGNORED_DIRS.has(ent.name)) continue;
        }
        if (ent.isDirectory() && IGNORED_DIRS.has(ent.name)) continue;
        const fullPath = path.join(dir, ent.name);
        const relPath = rel ? `${rel}/${ent.name}` : ent.name;
        const isDir = ent.isDirectory();
        const ext = isDir ? '' : path.extname(ent.name).toLowerCase();
        items.push({
          name: ent.name,
          relPath,
          path: fullPath,
          isDir,
          ext,
          isImage: IMAGE_EXTS.has(ext),
        });
        if (items.length >= maxItems) {
          truncated = true;
          break;
        }
        if (isDir && depth < maxDepth) {
          queue.push({ dir: fullPath, rel: relPath, depth: depth + 1 });
        }
      }
    }

    workspaceIndexCache.set(resolvedRoot, { ts: Date.now(), items, truncated });
    return { cwd: resolvedRoot, items, truncated };
  }

  function searchWorkspaceFiles(cwd, query = '', forceRefresh = false) {
    const { cwd: resolvedCwd, items, truncated } = indexWorkspace(cwd, forceRefresh);
    const q = String(query || '').trim().toLowerCase();
    let matched;
    if (!q) {
      // Prefer files near root first
      matched = [...items].sort((a, b) => {
        const da = a.relPath.split('/').length;
        const db = b.relPath.split('/').length;
        if (da !== db) return da - db;
        if (a.isDir !== b.isDir) return a.isDir ? 1 : -1;
        return a.relPath.localeCompare(b.relPath);
      });
    } else {
      const scored = [];
      for (const it of items) {
        const nameL = it.name.toLowerCase();
        const relL = it.relPath.toLowerCase();
        let score = -1;
        if (nameL === q) score = 0;
        else if (nameL.startsWith(q)) score = 1;
        else if (nameL.includes(q)) score = 2;
        else if (relL.includes(q)) score = 3;
        if (score >= 0) {
          scored.push({ it, score });
        }
      }
      scored.sort((a, b) => {
        if (a.score !== b.score) return a.score - b.score;
        if (a.it.isDir !== b.it.isDir) return a.it.isDir ? 1 : -1;
        return (
          a.it.relPath.length - b.it.relPath.length ||
          a.it.relPath.localeCompare(b.it.relPath)
        );
      });
      matched = scored.map((s) => s.it);
    }
    return {
      cwd: resolvedCwd,
      files: matched.slice(0, 60),
      total: items.length,
      truncated,
    };
  }

  function saveUploadedFile({ name, mimeType, base64 }) {
    if (!base64 || typeof base64 !== 'string') {
      throw new Error('缺少文件内容');
    }
    const cleanB64 = base64.includes(',') ? base64.slice(base64.indexOf(',') + 1) : base64;
    const buf = Buffer.from(cleanB64, 'base64');
    if (buf.length === 0) {
      throw new Error('文件为空');
    }
    if (buf.length > MAX_UPLOAD_BYTES) {
      throw new Error(`文件超过 15MB 限制 (${(buf.length / 1024 / 1024).toFixed(1)}MB)`);
    }
    const rawName = path
      .basename(String(name || 'attachment'))
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
    const safeName = rawName || 'attachment';
    const ext = path.extname(safeName).toLowerCase();
    const id = `up_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const storedName = `${id}_${safeName}`;
    const destPath = path.join(uploadsDir, storedName);
    fs.writeFileSync(destPath, buf);
    const isImage = Boolean((mimeType && mimeType.startsWith('image/')) || IMAGE_EXTS.has(ext));
    return {
      id,
      kind: 'upload',
      name: safeName,
      path: destPath,
      size: buf.length,
      mimeType: mimeType || '',
      isImage,
    };
  }

  function deleteUploadedFile(filePath) {
    if (!filePath || typeof filePath !== 'string') return;
    const resolved = path.resolve(filePath);
    const uploadsRoot = path.resolve(uploadsDir);
    if (!resolved.startsWith(uploadsRoot + path.sep)) return;
    try {
      if (fs.existsSync(resolved)) fs.unlinkSync(resolved);
    } catch {
      // ignore
    }
  }

  function normalizeAttachments(attachments) {
    if (!Array.isArray(attachments)) return [];
    const clean = [];
    for (const a of attachments) {
      if (!a || typeof a.path !== 'string' || !a.path.trim()) continue;
      const absPath = path.resolve(a.path.trim());
      if (!fs.existsSync(absPath)) continue;
      const ext = path.extname(absPath).toLowerCase();
      clean.push({
        id: typeof a.id === 'string' ? a.id : crypto.randomBytes(4).toString('hex'),
        kind: a.kind === 'upload' ? 'upload' : 'context',
        name: (typeof a.name === 'string' && a.name.trim()) || path.basename(absPath),
        relPath: typeof a.relPath === 'string' ? a.relPath : '',
        path: absPath,
        isDir: Boolean(a.isDir),
        isImage: Boolean(a.isImage || IMAGE_EXTS.has(ext)),
        size: typeof a.size === 'number' ? a.size : 0,
      });
    }
    return clean;
  }

  function buildEffectivePrompt(userPrompt, attachments) {
    const base = (userPrompt || '').trim();
    if (!attachments || attachments.length === 0) return base;
    const header = base || '请查看并分析以下附加的文件或上下文：';
    const lines = attachments.map((a) => {
      if (a.kind === 'upload') {
        const tag = a.isImage ? '上传图片（请使用 Read 工具查看图片内容）' : '上传文件';
        return `- [${tag}] ${a.name} → ${a.path}`;
      }
      const tag = a.isDir ? '工作区目录' : a.isImage ? '工作区图片（可用 Read 工具查看）' : '工作区文件';
      const label = a.relPath || a.name;
      return `- [${tag}] ${label} → ${a.path}`;
    });
    return `${header}\n\n<attached_context>\n${lines.join('\n')}\n</attached_context>`;
  }

  // ---------------------------------------------------------------------------
  // Run store persistence & summaries
  // ---------------------------------------------------------------------------

  function recomputeLatestRunId() {
    let best = null;
    for (const run of runs.values()) {
      if (run.archived || run.trashed) continue;
      if (!best || (run.createdAt || 0) > (best.createdAt || 0)) best = run;
    }
    latestRunId = best?.id || null;
    return latestRunId;
  }

  function loadPersistedRuns() {
    try {
      const files = fs.readdirSync(runsDir).filter((f) => f.endsWith('.json'));
      const loaded = [];
      for (const file of files) {
        try {
          const data = JSON.parse(fs.readFileSync(path.join(runsDir, file), 'utf8'));
          if (data && data.id) {
            if (data.status === 'running') {
              data.status = 'stopped';
              data.liveStatus = '上次服务重启时已终止';
              data.finishedAt = data.finishedAt || Date.now();
              if (data.contextUsage?.rateEstimated) {
                data.contextUsage.rateEstimated = false;
                data.contextUsage.updatedAt = Date.now();
              }
            }
            // Legacy runs predate the multi-provider merge and were all Claude Code.
            if (!isProviderId(data.provider)) data.provider = 'claude';
            data.archived = Boolean(data.archived);
            data.archivedAt = data.archived
              ? data.archivedAt || data.finishedAt || data.createdAt || null
              : null;
            data.trashed = Boolean(data.trashed);
            data.trashedAt = data.trashed
              ? data.trashedAt || data.finishedAt || data.createdAt || null
              : null;
            if (data.trashed) {
              data.archived = false;
              data.archivedAt = null;
            }
            // Drop any legacy runtime fields and normalize new persisted collections.
            for (const key of Object.keys(data)) {
              if (key.startsWith('_')) delete data[key];
            }
            if (!Array.isArray(data.subagents)) data.subagents = [];
            data.pendingInteractions = [];
            for (const sub of data.subagents) {
              for (const key of Object.keys(sub || {})) {
                if (key.startsWith('_')) delete sub[key];
              }
              if (!Array.isArray(sub.events)) sub.events = [];
              if (sub.status === 'running') {
                sub.status = data.status === 'completed' ? 'completed' : 'failed';
                sub.finishedAt = sub.finishedAt || data.finishedAt || Date.now();
                sub.liveStatus = sub.status === 'completed' ? '已完成' : '已结束';
              }
            }
            data.revision = globalRevision;
            loaded.push(data);
          }
        } catch {
          // skip corrupted file
        }
      }
      const activeLoaded = loaded
        .filter((item) => !item.archived && !item.trashed)
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .slice(0, 60);
      const archivedLoaded = loaded
        .filter((item) => item.archived && !item.trashed)
        .sort(
          (a, b) =>
            (b.archivedAt || b.createdAt || 0) - (a.archivedAt || a.createdAt || 0)
        )
        .slice(0, 100);
      const trashedLoaded = loaded
        .filter((item) => item.trashed)
        .sort(
          (a, b) =>
            (b.trashedAt || b.createdAt || 0) - (a.trashedAt || a.createdAt || 0)
        )
        .slice(0, 100);
      for (const item of [...activeLoaded, ...archivedLoaded, ...trashedLoaded]) {
        runs.set(item.id, item);
      }
      recomputeLatestRunId();
    } catch {
      // ignore
    }
  }

  loadPersistedRuns();

  function latestRunIdForProvider(providerId) {
    let best = null;
    for (const run of runs.values()) {
      if (run.archived || run.trashed) continue;
      if (run.provider !== providerId) continue;
      if (!best || (run.createdAt || 0) > (best.createdAt || 0)) best = run;
    }
    return best?.id || null;
  }

  function latestRunIdsByProvider() {
    return {
      claude: latestRunIdForProvider('claude'),
      codex: latestRunIdForProvider('codex'),
    };
  }

  // ---------------------------------------------------------------------------
  // Unified run lifecycle
  // ---------------------------------------------------------------------------

  function notifyFinishWaiters(runId) {
    const set = finishWaiters.get(runId);
    if (!set) return;
    finishWaiters.delete(runId);
    for (const fn of set) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  }

  function startRun({
    provider = 'claude',
    prompt,
    title,
    cwd,
    resumeSessionId,
    model,
    effort,
    ultracode,
    fastMode,
    permissionMode,
    source = 'antigravity',
    attachments = [],
  }) {
    const providerId = isProviderId(provider) ? provider : 'claude';
    const providerImpl = providerFor(providerId);
    const meta = providerMeta(providerId);
    const cfg = currentConfig.providers[providerId];

    const effModel = (model && model.trim()) || cfg.model;
    const effEffort =
      normalizeEffortFor(providerId, effort) ||
      normalizeEffortFor(providerId, cfg.effort) ||
      meta.defaultEffort;
    const effUltracode =
      providerId === 'claude'
        ? typeof ultracode === 'boolean'
          ? ultracode
          : effort === 'ultracode'
          ? true
          : Boolean(cfg.ultracode)
        : false;
    const effFastMode =
      providerId === 'codex'
        ? typeof fastMode === 'boolean'
          ? fastMode
          : Boolean(cfg.fastMode)
        : false;
    const effMode =
      (permissionMode && meta.validModes.has(permissionMode)
        ? permissionMode
        : cfg.permissionMode) || meta.defaultMode;
    const effCwd = (cwd && cwd.trim()) || currentConfig.defaultCwd || process.cwd();
    if (
      cwd &&
      cwd.trim() &&
      fs.existsSync(cwd.trim()) &&
      !isPluginInternalDir(cwd.trim()) &&
      (isPluginInternalDir(currentConfig.defaultCwd) || currentConfig.defaultCwd === os.homedir())
    ) {
      saveConfig({ defaultCwd: cwd.trim() });
    }

    const cleanAttachments = normalizeAttachments(attachments);
    const rawPrompt = typeof prompt === 'string' ? prompt.trim() : '';
    const displayPrompt =
      rawPrompt ||
      (cleanAttachments.length
        ? `查看附件：${cleanAttachments.map((a) => a.name).join('、')}`
        : '');
    const effectivePrompt = buildEffectivePrompt(rawPrompt, cleanAttachments);

    const runId = `run_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const autoTitle =
      (title && title.trim()) ||
      displayPrompt
        .replace(/^#+\s*/gm, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 48) ||
      (providerId === 'codex' ? 'Codex 任务' : 'Claude Code 任务');

    // Resuming an archived or trashed session brings the whole thread back into active history
    // so earlier turns and the new turn stay together in one conversation.
    if (resumeSessionId) {
      for (const prev of runs.values()) {
        if (
          (prev.archived || prev.trashed) &&
          prev.provider === providerId &&
          prev.sessionId === resumeSessionId
        ) {
          prev.archived = false;
          prev.archivedAt = null;
          prev.trashed = false;
          prev.trashedAt = null;
          bumpRevision(prev);
          persistRunNow(prev);
        }
      }
    }

    const run = {
      id: runId,
      provider: providerId,
      source,
      title: autoTitle,
      prompt: displayPrompt,
      attachments: cleanAttachments,
      cwd: effCwd,
      model: effModel,
      effort: effEffort,
      ultracode: effUltracode,
      fastMode: effFastMode,
      permissionMode: effMode,
      resumeFrom: resumeSessionId || null,
      sessionId: resumeSessionId || null,
      archived: false,
      archivedAt: null,
      trashed: false,
      trashedAt: null,
      status: 'running',
      liveStatus: providerId === 'codex' ? '正在启动 Codex...' : '正在启动 Claude Code...',
      createdAt: Date.now(),
      startedAt: Date.now(),
      finishedAt: null,
      durationMs: null,
      numTurns: 0,
      isError: false,
      error: null,
      resultText: '',
      usage: null,
      contextUsage: null,
      modifiedFiles: [],
      events: [],
      subagents: [],
      pendingInteractions: [],
      revision: globalRevision + 1,
      _streamBlocks: new Map(),
      _configWarnings: new Set(),
      _usageState: null,
      _contextMeta: resolveContextMeta(discoveredSettings[providerId], effModel),
    };

    runs.set(runId, run);
    latestRunId = runId;
    bumpRevision(run);
    persistRunNow(run);

    const cli = providerImpl.findExecutable();
    // Fallback guard: callers should have rejected earlier, but if a run reaches this
    // point without a CLI we fail it with a clear Chinese hint instead of spawning
    // cmd.exe / hitting a raw ENOENT.
    if (!cli.found) {
      run.status = 'failed';
      run.isError = true;
      run.error = missingCliMessage(providerId, cli);
      run.liveStatus =
        cli.source === 'broken' ? '启动失败：本机 CLI 安装残缺' : '启动失败：未检测到本机 CLI';
      run.finishedAt = Date.now();
      run.durationMs = run.finishedAt - run.startedAt;
      pushEvent(run, { kind: 'stderr', text: run.error });
      persistRunNow(run);
      notifyFinishWaiters(runId);
      return run;
    }
    const resolvedCwd = path.resolve(fs.existsSync(effCwd) ? effCwd : process.cwd());
    const launchCtx = {
      resolvedCwd,
      model: effModel,
      effort: effEffort,
      ultracode: effUltracode,
      fastMode: effFastMode,
      permissionMode: effMode,
      resumeSessionId,
      attachments: cleanAttachments,
      effectivePrompt,
      useFallback: false,
    };

    const quoteWinCmdToken = (token, isCommand = false) => {
      const str = String(token ?? '');
      if (!str) return '""';
      if (isCommand) {
        return /[\s&|<>^()]/.test(str) && !(str.startsWith('"') && str.endsWith('"'))
          ? `"${str.replace(/"/g, '')}"`
          : str;
      }
      if (!/[\s"&|<>^()]/.test(str)) return str;
      return `"${str.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
    };

    function spawnRunChild(ctx) {
      const args =
        ctx.useFallback && typeof providerImpl.buildFallbackArgs === 'function'
          ? providerImpl.buildFallbackArgs(ctx)
          : providerImpl.buildArgs(ctx);
      const finalArgs = [...(Array.isArray(cli.argsPrefix) ? cli.argsPrefix : []), ...args];

      let child;
      try {
        const spawnEnv = { ...process.env };
        if (cli.env && typeof cli.env === 'object') {
          for (const [key, value] of Object.entries(cli.env)) {
            if (value === undefined || value === null) delete spawnEnv[key];
            else spawnEnv[key] = String(value);
          }
        }
        const spawnOpts = {
          cwd: resolvedCwd,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          env: spawnEnv,
        };
        if (process.platform === 'win32' && cli.useShell) {
          const cmdLine = [
            quoteWinCmdToken(cli.command, true),
            ...finalArgs.map((a) => quoteWinCmdToken(a, false)),
          ].join(' ');
          child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${cmdLine}"`], {
            ...spawnOpts,
            shell: false,
            windowsVerbatimArguments: true,
          });
        } else {
          child = spawn(cli.command, finalArgs, {
            ...spawnOpts,
            shell: Boolean(cli.useShell),
          });
        }
      } catch (err) {
        run.status = 'failed';
        run.isError = true;
        run.error = `启动 ${meta.label} 失败: ${err.message}`;
        run.liveStatus = '启动失败';
        run.finishedAt = Date.now();
        pushEvent(run, { kind: 'stderr', text: run.error });
        persistRunNow(run);
        notifyFinishWaiters(runId);
        return false;
      }

      activeChildren.set(runId, child);

      // Feed prompt via UTF-8 stdin cleanly. Providers with custom lifecycle (Codex app-server)
      // or bidirectional stream-json (Claude Code) keep stdin open; one-shot providers close immediately.
      try {
        child.stdin.on('error', () => {});
      } catch {
        // ignore
      }
      const handledStdin =
        !ctx.useFallback && typeof providerImpl.onChildStarted === 'function'
          ? Boolean(providerImpl.onChildStarted(run, ctx))
          : false;
      if (!handledStdin) {
        try {
          if (providerImpl.usesStreamJsonInput) {
            const line =
              typeof providerImpl.formatStdinMessage === 'function'
                ? providerImpl.formatStdinMessage(ctx.effectivePrompt)
                : JSON.stringify({ type: 'user', message: { role: 'user', content: ctx.effectivePrompt } }) + '\n';
            child.stdin.write(line, 'utf8');
          } else {
            child.stdin.write(ctx.effectivePrompt, 'utf8');
            child.stdin.end();
          }
        } catch {
          // ignore
        }
      }

      let stdoutBuf = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        if (activeChildren.get(runId) !== child) return;
        stdoutBuf += chunk;
        let idx;
        while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, idx);
          stdoutBuf = stdoutBuf.slice(idx + 1);
          providerImpl.handleStreamLine(run, line);
        }
      });

      let stderrBuf = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        if (activeChildren.get(runId) !== child) return;
        stderrBuf += chunk;
        let idx;
        while ((idx = stderrBuf.indexOf('\n')) !== -1) {
          const line = stderrBuf.slice(0, idx).trim();
          stderrBuf = stderrBuf.slice(idx + 1);
          if (!line) continue;
          providerImpl.handleStderrLine(run, line);
        }
      });

      child.on('error', (err) => {
        if (activeChildren.get(runId) === child) {
          activeChildren.delete(runId);
          clearGraceKillTimer(runId);
        }
        settleContextUsage(run);
        if (run.status === 'running') {
          const installHint =
            err?.code === 'ENOENT'
              ? `（未找到 ${meta.label} 可执行文件，请确认已安装：${meta.installCommand}）`
              : '';
          run.status = 'failed';
          run.isError = true;
          run.error = `进程异常: ${err.message}${installHint}`;
          run.liveStatus = '进程异常';
          run.finishedAt = Date.now();
          run.durationMs = run.finishedAt - run.startedAt;
          providerImpl.cleanupRunWatchers?.(run, { flush: false });
          run.pendingInteractions = [];
          pushEvent(run, { kind: 'stderr', text: run.error });
          persistRunNow(run);
          notifyFinishWaiters(runId);
        }
      });

      child.on('close', (code) => {
        const isCurrent = activeChildren.get(runId) === child;
        if (isCurrent) {
          activeChildren.delete(runId);
          clearGraceKillTimer(runId);
        }
        if (stdoutBuf.trim()) {
          providerImpl.handleStreamLine(run, stdoutBuf);
          stdoutBuf = '';
        }
        if (stderrBuf.trim()) {
          const line = stderrBuf.trim();
          stderrBuf = '';
          providerImpl.handleStderrLine(run, line);
        }

        if (
          isCurrent &&
          !ctx.useFallback &&
          run.status === 'running' &&
          typeof providerImpl.shouldFallbackToExec === 'function' &&
          providerImpl.shouldFallbackToExec(run, code)
        ) {
          providerImpl.resetForExecFallback?.(run);
          pushEvent(run, {
            kind: 'system',
            text: `${meta.label} CLI 不支持 app-server 流式协议，已自动回退至 exec 模式`,
          });
          spawnRunChild({ ...ctx, useFallback: true });
          return;
        }

        if (run.status === 'running') {
          finalizeRun(run, {
            status: code === 0 && !run.isError ? 'completed' : 'failed',
            error: run.error || `${meta.label} 退出码 ${code}`,
            exitCode: code,
            closeGraceMs: 0,
          });
        }
      });

      return true;
    }

    spawnRunChild(launchCtx);
    return run;
  }

  function stopRun(runId) {
    const run = runs.get(runId);
    if (!run) return { ok: false, message: `未找到任务 ${runId}` };
    const child = activeChildren.get(runId);
    if (run.status !== 'running' && !child) {
      return { ok: true, message: '任务已不在运行中', status: run.status };
    }
    run.status = 'stopped';
    run.liveStatus = '已手动停止';
    run.finishedAt = Date.now();
    run.durationMs = run.finishedAt - run.startedAt;
    settleContextUsage(run);
    providerFor(run.provider).cleanupRunWatchers?.(run, { flush: true });
    run.pendingInteractions = [];
    pushEvent(run, { kind: 'system', text: '任务已被用户或编排器手动停止。' });

    if (child) {
      try {
        providerFor(run.provider).onStopRun?.(run);
      } catch {
        // ignore interrupt errors
      }
      clearGraceKillTimer(runId);
      activeChildren.delete(runId);
      killChildProcessTree(child);
    }
    bumpRevision(run);
    persistRunNow(run);
    notifyFinishWaiters(runId);
    return { ok: true, message: '已停止任务', status: 'stopped' };
  }

  function deleteRun(runId) {
    const run = runs.get(runId);
    if (!run) return { ok: false };
    if (run.status === 'running') {
      stopRun(runId);
    }
    clearGraceKillTimer(runId);
    providerFor(run.provider).cleanupRunWatchers?.(run, { flush: false });
    if (Array.isArray(run.pendingInteractions)) run.pendingInteractions = [];
    const pendingSave = saveTimers.get(runId);
    if (pendingSave) {
      clearTimeout(pendingSave);
      saveTimers.delete(runId);
    }
    runs.delete(runId);
    try {
      const file = path.join(runsDir, `${runId}.json`);
      if (fs.existsSync(file)) fs.unlinkSync(file);
    } catch {
      // ignore
    }
    if (latestRunId === runId) {
      recomputeLatestRunId();
    }
    globalRevision += 1;
    return { ok: true };
  }

  function setRunsArchived(rawRunIds, archived) {
    const seedIds = Array.isArray(rawRunIds)
      ? rawRunIds.filter((id) => typeof id === 'string' && id.trim())
      : typeof rawRunIds === 'string' && rawRunIds.trim()
      ? [rawRunIds.trim()]
      : [];
    if (seedIds.length === 0) {
      return { ok: false, updatedIds: [] };
    }

    const targetRuns = new Map();
    const sessionKeys = new Set();
    for (const id of seedIds) {
      const run = runs.get(id);
      if (!run) continue;
      targetRuns.set(run.id, run);
      if (run.sessionId) {
        sessionKeys.add(`${run.provider || 'claude'}:${run.sessionId}`);
      }
    }
    if (sessionKeys.size > 0) {
      for (const run of runs.values()) {
        if (run.sessionId && sessionKeys.has(`${run.provider || 'claude'}:${run.sessionId}`)) {
          targetRuns.set(run.id, run);
        }
      }
    }
    if (targetRuns.size === 0) {
      return { ok: false, updatedIds: [] };
    }

    const nextArchived = Boolean(archived);
    if (nextArchived) {
      for (const run of targetRuns.values()) {
        if (run.status === 'running') {
          throw new Error('运行中的对话暂不可归档，请等待完成或先停止');
        }
      }
    }

    const now = Date.now();
    const updatedIds = [];
    for (const run of targetRuns.values()) {
      const wasArchived = Boolean(run.archived);
      if (wasArchived === nextArchived && !(nextArchived && run.trashed)) continue;
      run.archived = nextArchived;
      run.archivedAt = nextArchived ? now : null;
      if (nextArchived) {
        run.trashed = false;
        run.trashedAt = null;
      }
      bumpRevision(run);
      persistRunNow(run);
      updatedIds.push(run.id);
    }

    recomputeLatestRunId();
    if (updatedIds.length > 0) {
      globalRevision += 1;
    }
    return { ok: true, updatedIds };
  }

  function setRunsTrashed(rawRunIds, trashed) {
    const seedIds = Array.isArray(rawRunIds)
      ? rawRunIds.filter((id) => typeof id === 'string' && id.trim())
      : typeof rawRunIds === 'string' && rawRunIds.trim()
      ? [rawRunIds.trim()]
      : [];
    const targetRuns = new Map();
    const sessionKeys = new Set();
    for (const id of seedIds) {
      const run = runs.get(id);
      if (!run) continue;
      targetRuns.set(run.id, run);
      if (run.sessionId) {
        sessionKeys.add(`${run.provider || 'claude'}:${run.sessionId}`);
      }
    }
    if (sessionKeys.size > 0) {
      for (const run of runs.values()) {
        if (run.sessionId && sessionKeys.has(`${run.provider || 'claude'}:${run.sessionId}`)) {
          targetRuns.set(run.id, run);
        }
      }
    }

    const nextTrashed = Boolean(trashed);
    const now = Date.now();
    const updatedIds = [];
    for (const run of targetRuns.values()) {
      if (
        Boolean(run.trashed) === nextTrashed &&
        (!nextTrashed || (!run.archived && run.archivedAt === null && run.status !== 'running'))
      ) continue;
      if (nextTrashed && run.status === 'running') {
        stopRun(run.id);
      }
      run.trashed = nextTrashed;
      run.trashedAt = nextTrashed ? now : null;
      if (nextTrashed) {
        run.archived = false;
        run.archivedAt = null;
      }
      bumpRevision(run);
      persistRunNow(run);
      updatedIds.push(run.id);
    }

    recomputeLatestRunId();
    if (updatedIds.length > 0) {
      globalRevision += 1;
    }
    return { ok: true, updatedIds };
  }

  function emptyTrash() {
    const deletedIds = Array.from(runs.values())
      .filter((run) => run.trashed === true)
      .map((run) => run.id);
    for (const id of deletedIds) {
      deleteRun(id);
    }
    return { ok: true, deletedIds };
  }

  function summarizeRun(run) {
    return {
      id: run.id,
      provider: run.provider || 'claude',
      source: run.source,
      title: run.title,
      cwd: run.cwd,
      model: run.model,
      effort: run.effort,
      permissionMode: run.permissionMode,
      sessionId: run.sessionId,
      archived: Boolean(run.archived),
      archivedAt: run.archived ? run.archivedAt || null : null,
      trashed: Boolean(run.trashed),
      trashedAt: run.trashed ? run.trashedAt || null : null,
      status: run.status,
      liveStatus: run.liveStatus,
      createdAt: run.createdAt,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      durationMs:
        run.status === 'running' ? Date.now() - run.startedAt : run.durationMs,
      numTurns: run.numTurns,
      contextUsage: run.contextUsage || null,
      modifiedFiles: run.modifiedFiles,
      eventCount: run.events.length,
      subagentCount: Array.isArray(run.subagents) ? run.subagents.length : 0,
      runningSubagentCount: Array.isArray(run.subagents)
        ? run.subagents.filter((s) => s && s.status === 'running').length
        : 0,
      revision: run.revision,
    };
  }

  function serializeFullRun(run) {
    if (!run) return null;
    const clean = stripRuntimeFields(run);
    return {
      ...summarizeRun(run),
      prompt: run.prompt,
      attachments: run.attachments || [],
      resumeFrom: run.resumeFrom,
      isError: run.isError,
      error: run.error,
      resultText: run.resultText,
      usage: run.usage || null,
      subagents: Array.isArray(clean.subagents) ? clean.subagents : [],
      pendingInteractions: Array.isArray(clean.pendingInteractions) ? clean.pendingInteractions : [],
      events: run.events.slice(-250),
    };
  }

  function listRunSummaries() {
    return Array.from(runs.values())
      .filter((run) => !run.archived && !run.trashed)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .slice(0, 40)
      .map(summarizeRun);
  }

  function listArchivedRunSummaries() {
    return Array.from(runs.values())
      .filter((run) => Boolean(run.archived) && !run.trashed)
      .sort((a, b) => (b.archivedAt || b.createdAt || 0) - (a.archivedAt || a.createdAt || 0))
      .slice(0, 100)
      .map(summarizeRun);
  }

  function listTrashedRunSummaries() {
    return Array.from(runs.values())
      .filter((run) => Boolean(run.trashed))
      .sort((a, b) => (b.trashedAt || b.createdAt || 0) - (a.trashedAt || a.createdAt || 0))
      .slice(0, 100)
      .map(summarizeRun);
  }

  async function waitForRun(runId, timeoutSec = currentConfig.waitTimeoutSec) {
    const run = runs.get(runId);
    if (!run) return null;
    if (run.status !== 'running') return run;

    const clampedMs = normalizeWaitTimeoutSec(timeoutSec) * 1000;
    await new Promise((resolve) => {
      let set = finishWaiters.get(runId);
      if (!set) {
        set = new Set();
        finishWaiters.set(runId, set);
      }
      const done = () => {
        clearTimeout(timer);
        set.delete(done);
        resolve();
      };
      const timer = setTimeout(done, clampedMs);
      set.add(done);
    });
    return runs.get(runId) || run;
  }

  // ---------------------------------------------------------------------------
  // Plugin self-management: status + host-assisted restart (RefreshMcpServers)
  // ---------------------------------------------------------------------------

  const PLUGIN_STARTED_AT = Date.now();
  const uiHtmlFallbackPath = path.join(pluginRoot, 'ui', 'dist', 'app.html');
  const defaultWatchedFiles = [
    path.join(pluginRoot, 'server', 'core.mjs'),
    path.join(pluginRoot, 'server', 'updater.mjs'),
    path.join(pluginRoot, 'server', 'dist', 'index.mjs'),
    uiHtmlFallbackPath,
  ];
  const WATCHED_PLUGIN_FILES =
    Array.isArray(options.watchedFiles) && options.watchedFiles.length
      ? options.watchedFiles.map((p) => path.resolve(p))
      : defaultWatchedFiles;

  function fileMtime(p) {
    try {
      return fs.statSync(p).mtimeMs;
    } catch {
      return 0;
    }
  }

  const loadedFileMtimes = new Map(WATCHED_PLUGIN_FILES.map((p) => [p, fileMtime(p)]));

  function readPluginVersion() {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'plugin.json'), 'utf8'));
      return typeof raw.version === 'string' ? raw.version : '';
    } catch {
      return '';
    }
  }

  function uiHtmlPath() {
    return process.env.AGY_CLAUDE_CODEX_APP_HTML || uiHtmlFallbackPath;
  }

  function getUiHtml() {
    const target = uiHtmlPath();
    try {
      if (fs.existsSync(target)) {
        return fs.readFileSync(target, 'utf8');
      }
    } catch {
      // fall through to the inline error page
    }
    return `<!doctype html><html><body style="font-family:sans-serif;padding:16px"><h3>agy-Claude/Codex UI 尚未构建</h3><p>缺少文件: ${target}</p></body></html>`;
  }

  // Namespaced as <plugin>_<server> by the host; "runner" is the key in mcp_config.json.
  function hostServerName() {
    return (
      process.env.AGY_CLAUDE_CODEX_MCP_SERVER_NAME || `${path.basename(pluginRoot)}_runner`
    );
  }

  let lastUpdateCheck = null;

  function getPluginStatus() {
    const changed = WATCHED_PLUGIN_FILES.filter(
      (p) => fileMtime(p) > (loadedFileMtimes.get(p) || 0)
    );
    const uiMtime = fileMtime(uiHtmlFallbackPath);
    const meta = readPluginMeta(pluginRoot);
    const storedUpdate = readStoredUpdateMeta(pluginRoot);
    return {
      pid: process.pid,
      version: meta.version || readPluginVersion(),
      githubUrl: meta.githubUrl,
      updateBranch: meta.branch,
      localCommit: storedUpdate?.commitSha || lastUpdateCheck?.localCommit || null,
      localShortCommit: storedUpdate?.shortSha || lastUpdateCheck?.localShortCommit || null,
      localUpdatedAt: storedUpdate?.updatedAt || lastUpdateCheck?.localUpdatedAt || null,
      lastUpdateCheck,
      serverName: hostServerName(),
      startedAt: PLUGIN_STARTED_AT,
      serverCodeChanged: changed.some((p) => /\.mjs$/i.test(p)),
      uiChanged: changed.some((p) => p.endsWith('app.html')),
      uiMtime,
      activeRuns: activeChildren.size,
      canHostRestart: Boolean(
        process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN
      ),
    };
  }

  // Ask the Antigravity language server (documented RefreshMcpServers RPC) to restart just this
  // MCP server. Uses only the address/CSRF token the host itself put in our environment. The call
  // is deferred so the tool result / HTTP response reaches the caller before the process is replaced.
  function scheduleHostRestart(delayMs = 400) {
    const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
    const token = process.env.ANTIGRAVITY_CSRF_TOKEN;
    if (!addr || !token) {
      return {
        scheduled: false,
        reason: '宿主未向服务进程提供刷新接口凭据（ANTIGRAVITY_LS_ADDRESS / CSRF）',
      };
    }
    let hostname = addr;
    let port = 80;
    const m = addr.match(/^(?:https?:\/\/)?([^/:]+)(?::(\d+))?/);
    if (m) {
      hostname = m[1];
      port = m[2] ? Number(m[2]) : 80;
    }
    const body = JSON.stringify({ serverName: hostServerName() });
    setTimeout(() => {
      const req = http.request(
        {
          hostname,
          port,
          method: 'POST',
          path: '/exa.language_server_pb.LanguageServerService/RefreshMcpServers',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            'x-codeium-csrf-token': token,
          },
          timeout: 15000,
        },
        (res) => {
          res.resume();
          if (res.statusCode && res.statusCode >= 400) {
            process.stderr.write(
              `[agy-claude-codex] RefreshMcpServers HTTP ${res.statusCode}\n`
            );
          }
        }
      );
      req.on('error', (err) =>
        process.stderr.write(`[agy-claude-codex] RefreshMcpServers failed: ${err.message}\n`)
      );
      req.end(body);
    }, Math.max(0, Number(delayMs) || 400));
    return { scheduled: true, serverName: hostServerName() };
  }

  // ---------------------------------------------------------------------------
  // Sidecar focus request: open_panel / *_start_task make the already-open panel
  // switch engines and focus the given run on its next poll.
  // ---------------------------------------------------------------------------

  let focusSeq = 0;
  let focusRequest = null;

  function makeFocusRequest(provider, runId) {
    focusSeq += 1;
    focusRequest = {
      seq: focusSeq,
      provider: isProviderId(provider) ? provider : currentConfig.activeProvider,
      runId: runId || null,
    };
    // Force the next app_get_state poll (even a knownRevision short-circuit) to
    // carry the focus request instead of "unchanged".
    globalRevision += 1;
    return focusRequest;
  }

  // ---------------------------------------------------------------------------
  // UI payload builders
  // ---------------------------------------------------------------------------

  function providerSkills(providerId, cwd) {
    return providerFor(providerId).discoverSkills(cwd, currentConfig.defaultCwd);
  }

  function buildUiPayload(selectedRunId, convId = '', workspaceCwd = '') {
    const resolvedConfig = resolveConfigForConversation(convId, workspaceCwd);
    const activeProvider = resolvedConfig.activeProvider;
    const targetId =
      (selectedRunId && runs.has(selectedRunId) ? selectedRunId : latestRunId) || null;
    const activeRun = targetId ? serializeFullRun(runs.get(targetId)) : null;
    return {
      revision: globalRevision,
      activeProvider,
      config: resolvedConfig,
      availableModels: discoveredSettings[activeProvider]?.availableModels || [],
      skills: providerSkills(activeProvider, resolvedConfig.effectiveCwd),
      runs: listRunSummaries(),
      archivedRuns: listArchivedRunSummaries(),
      trashedRuns: listTrashedRunSummaries(),
      activeRun,
      latestRunId,
      latestRunIds: latestRunIdsByProvider(),
      cliStatus: getCliStatus(),
      focusRequest,
    };
  }

  function providerConfigPayload(providerId, convId, workspaceCwd = '') {
    const resolvedConfig = resolveConfigForConversation(convId, workspaceCwd);
    const cfg = currentConfig.providers[providerId];
    const meta = providerMeta(providerId);
    return {
      provider: providerId,
      config: {
        activeProvider: currentConfig.activeProvider,
        provider: providerId,
        model: cfg.model,
        effort: cfg.effort,
        ...(providerId === 'claude' ? { ultracode: Boolean(cfg.ultracode) } : {}),
        ...(providerId === 'codex' ? { fastMode: Boolean(cfg.fastMode) } : {}),
        permissionMode: cfg.permissionMode,
        defaultCwd: currentConfig.defaultCwd,
        followConversationCwd: currentConfig.followConversationCwd,
        waitTimeoutSec: currentConfig.waitTimeoutSec,
        effectiveCwd: resolvedConfig.effectiveCwd,
        conversationCwd: resolvedConfig.conversationCwd,
        cwdSource: resolvedConfig.cwdSource,
        conversationId: resolvedConfig.conversationId,
        availableModes: Array.from(meta.validModes),
        availableEfforts: Array.from(meta.validEfforts),
      },
      availableModels: discoveredSettings[providerId]?.availableModels || [],
      cliStatus: getCliStatus(true)[providerId],
    };
  }

  function waitSummary(run) {
    const toolEvents = run.events.filter((e) => e.kind === 'tool_use');
    const recentTools = toolEvents
      .slice(-8)
      .map((e) => `${e.name}: ${e.summary}`);
    const lastToolEv = toolEvents.length ? toolEvents[toolEvents.length - 1] : null;
    const lastTool = lastToolEv
      ? { name: lastToolEv.name, summary: lastToolEv.summary, done: lastToolEv.done !== false }
      : null;
    const lastEventAt = run.events.length
      ? run.events[run.events.length - 1].ts || run.startedAt
      : run.startedAt;
    const idleSinceLastEventSec = Math.max(0, Math.round((Date.now() - lastEventAt) / 1000));

    return {
      runId: run.id,
      provider: run.provider || 'claude',
      status: run.status,
      liveStatus: run.liveStatus,
      transport: run._transport || null,
      sessionId: run.sessionId,
      model: run.model,
      effort: run.effort,
      permissionMode: run.permissionMode,
      numTurns: run.numTurns,
      elapsedMs: run.status === 'running' ? Date.now() - run.startedAt : run.durationMs,
      modifiedFiles: run.modifiedFiles,
      recentTools,
      lastTool,
      lastEventAt,
      idleSinceLastEventSec,
      pendingInteractions: Array.isArray(run.pendingInteractions)
        ? run.pendingInteractions
        : [],
      error: run.error,
      resultText: run.status === 'running' ? '' : truncateText(run.resultText, 6000),
    };
  }

  function startProviderTask({ provider, args, convId, workspaceCwd }) {
    if (!args.prompt || typeof args.prompt !== 'string') {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Missing required argument: prompt' }],
      };
    }
    // Real-time installation check before creating any run, so a missing CLI never
    // leaves behind an empty failed task or clears the panel's composer input.
    const activeCliStatus = getCliStatus(true)[provider];
    if (!activeCliStatus.installed) {
      return {
        isError: true,
        content: [{ type: 'text', text: missingCliMessage(provider, activeCliStatus) }],
      };
    }
    if (args.cwd && convId) {
      recordConversationCwd(convId, args.cwd);
    }
    // Switching to the engine being launched lets the user watch the live stream immediately.
    saveConfig({ activeProvider: provider });
    const resolvedConfig = resolveConfigForConversation(convId, workspaceCwd);
    const run = startRun({
      provider,
      prompt: args.prompt,
      title: args.title,
      cwd: args.cwd || resolvedConfig.effectiveCwd,
      resumeSessionId: args.resumeSessionId,
      model: args.model,
      effort: args.effort,
      ultracode: args.ultracode,
      fastMode: args.fastMode,
      permissionMode: args.permissionMode,
      source: 'antigravity',
    });
    makeFocusRequest(provider, run.id);
    const payload = buildUiPayload(run.id, convId, workspaceCwd);
    const label = providerMeta(provider).label;
    const waitTool = provider === 'codex' ? 'codex_wait_task' : 'claude_wait_task';
    const effortDesc = `${run.effort}${run.ultracode ? ' + Ultracode' : ''}${run.fastMode ? ' · 1.5x 快速' : ''}`;
    return {
      content: [
        {
          type: 'text',
          text: `已派发任务给 ${label}（runId: ${run.id}，模型: ${run.model}，强度: ${effortDesc}，权限模式: ${run.permissionMode}，目录: ${run.cwd}）。用户可在 agy-Claude/Codex 侧边栏实时查看执行过程。请调用 ${waitTool}(runId="${run.id}") 等待完成。`,
        },
      ],
      structuredContent: payload,
    };
  }

  // ---------------------------------------------------------------------------
  // Unified tool dispatcher (model tools + app_* panel tools)
  // ---------------------------------------------------------------------------

  async function handleToolCall(name, args = {}, callOptions = {}) {
    const conversationId =
      typeof callOptions.conversationId === 'string' ? callOptions.conversationId.trim() : '';
    const workspaceCwd =
      typeof callOptions.workspaceCwd === 'string' ? callOptions.workspaceCwd.trim() : '';
    const resolveCfg = (cid = conversationId) =>
      resolveConfigForConversation(cid, workspaceCwd);

    const tool = name === 'app_reload_plugin' ? 'app_refresh_plugin' : name;

    // ---------------- Unified entrypoint ----------------
    if (tool === 'open_panel') {
      const explicitProvider = isProviderId(args.provider) ? args.provider : null;
      const focusRun = args.runId && runs.has(args.runId) ? runs.get(args.runId) : null;

      let nextProvider = explicitProvider;
      if (!nextProvider && focusRun && isProviderId(focusRun.provider)) {
        nextProvider = focusRun.provider;
      }
      if (nextProvider && nextProvider !== currentConfig.activeProvider) {
        saveConfig({ activeProvider: nextProvider });
      }
      reloadDiscoveredSettings(currentConfig.activeProvider);

      // Without an explicit runId, focus the active engine's most recent run (or its empty state).
      let selectedId = args.runId || null;
      if (!selectedId) {
        selectedId = latestRunIdForProvider(currentConfig.activeProvider);
      }

      makeFocusRequest(currentConfig.activeProvider, selectedId);
      const payload = buildUiPayload(selectedId, conversationId, workspaceCwd);
      const activeText = payload.activeRun
        ? `当前任务: ${payload.activeRun.title} (${payload.activeRun.status})`
        : '当前无活动任务';
      const label = providerMeta(currentConfig.activeProvider).label;
      const activeCli = payload.cliStatus?.[currentConfig.activeProvider];
      const cliHint = activeCli && !activeCli.installed ? ' | ⚠️ 未检测到本机 CLI' : '';
      return {
        content: [
          {
            type: 'text',
            text: `agy-Claude/Codex 面板已就绪。引擎: ${label} | 模型: ${payload.config.model} | 强度: ${payload.config.effort}${payload.config.ultracode ? ' + Ultracode' : ''}${payload.config.fastMode ? ' · 1.5x 快速' : ''} | 权限模式: ${payload.config.permissionMode} | 目录: ${payload.config.effectiveCwd} | ${activeText}${cliHint}`,
          },
        ],
        structuredContent: payload,
      };
    }

    // ---------------- Claude model tools ----------------
    if (tool === 'claude_get_config') {
      reloadDiscoveredSettings('claude');
      const data = providerConfigPayload('claude', conversationId, workspaceCwd);
      return {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
        structuredContent: data,
      };
    }

    if (tool === 'claude_start_task') {
      return startProviderTask({
        provider: 'claude',
        args,
        convId: conversationId,
        workspaceCwd,
      });
    }

    if (tool === 'claude_wait_task' || tool === 'codex_wait_task') {
      const runId = args.runId;
      if (!runId || !runs.has(runId)) {
        return {
          isError: true,
          content: [{ type: 'text', text: `未找到任务: ${runId}` }],
        };
      }
      // The wait interval is always governed by the panel setting (waitTimeoutSec).
      // Any caller-provided timeoutSec is deliberately ignored so the model can't
      // override the user's panel preference out of habit (e.g. always passing 45).
      const run = await waitForRun(runId, currentConfig.waitTimeoutSec);
      const summaryObj = waitSummary(run);
      return {
        content: [{ type: 'text', text: JSON.stringify(summaryObj, null, 2) }],
        structuredContent: summaryObj,
      };
    }

    if (tool === 'claude_stop_task' || tool === 'codex_stop_task') {
      const res = stopRun(args.runId);
      return {
        content: [{ type: 'text', text: JSON.stringify(res) }],
        structuredContent: res,
      };
    }

    // ---------------- Codex model tools ----------------
    if (tool === 'codex_get_config') {
      reloadDiscoveredSettings('codex');
      const data = providerConfigPayload('codex', conversationId, workspaceCwd);
      return {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
        structuredContent: data,
      };
    }

    if (tool === 'codex_start_task') {
      return startProviderTask({
        provider: 'codex',
        args,
        convId: conversationId,
        workspaceCwd,
      });
    }

    // ---------------- App-only handlers ----------------
    if (tool === 'app_get_state') {
      const resolvedConfig = resolveCfg();
      const targetId = args.selectedRunId || latestRunId;
      const anyRunning = Array.from(runs.values()).some((r) => r.status === 'running');
      const cwdSame =
        args.knownCwd === undefined || args.knownCwd === resolvedConfig.effectiveCwd;
      const cwdSourceSame =
        args.knownCwdSource === undefined || args.knownCwdSource === resolvedConfig.cwdSource;
      const providerSame = !args.knownProvider || args.knownProvider === currentConfig.activeProvider;
      if (
        typeof args.knownRevision === 'number' &&
        args.knownRevision === globalRevision &&
        !anyRunning &&
        cwdSame &&
        cwdSourceSame &&
        providerSame &&
        (!args.selectedRunId || args.selectedRunId === targetId) &&
        !focusRequest
      ) {
        return {
          content: [{ type: 'text', text: 'unchanged' }],
          structuredContent: { unchanged: true, revision: globalRevision },
        };
      }
      const payload = buildUiPayload(args.selectedRunId, conversationId, workspaceCwd);
      // Deliver the focus request exactly once; the panel de-dupes by seq and
      // subsequent polls can return to the cheap "unchanged" fast path.
      focusRequest = null;
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: payload,
      };
    }

    if (tool === 'app_save_config') {
      const prevEffective = resolveCfg().effectiveCwd;
      const prevProvider = currentConfig.activeProvider;
      saveConfig(args);
      const resolvedConfig = resolveCfg();
      if (resolvedConfig.effectiveCwd !== prevEffective) {
        workspaceIndexCache.clear();
      }
      if (resolvedConfig.activeProvider !== prevProvider) {
        reloadDiscoveredSettings(resolvedConfig.activeProvider);
      }
      globalRevision += 1;
      return {
        content: [{ type: 'text', text: 'saved' }],
        structuredContent: {
          activeProvider: resolvedConfig.activeProvider,
          config: resolvedConfig,
          availableModels: discoveredSettings[resolvedConfig.activeProvider]?.availableModels || [],
          skills: providerSkills(resolvedConfig.activeProvider, resolvedConfig.effectiveCwd),
          latestRunIds: latestRunIdsByProvider(),
          cliStatus: getCliStatus(true),
          revision: globalRevision,
        },
      };
    }

    if (tool === 'app_check_cli_status') {
      const previous = cliStatusCache?.data || null;
      const cliStatus = getCliStatus(true);
      // If a CLI became available since the last check, refresh models/skills and
      // publish a revision bump so every open panel picks up the new state.
      const newlyInstalled =
        previous &&
        PROVIDER_IDS.some((id) => cliStatus[id].installed && !previous[id]?.installed);
      if (newlyInstalled) {
        reloadDiscoveredSettings();
        globalRevision += 1;
      }
      const resolvedConfig = resolveCfg();
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: {
          cliStatus,
          activeProvider: resolvedConfig.activeProvider,
          config: resolvedConfig,
          availableModels: discoveredSettings[resolvedConfig.activeProvider]?.availableModels || [],
          skills: providerSkills(resolvedConfig.activeProvider, resolvedConfig.effectiveCwd),
          latestRunIds: latestRunIdsByProvider(),
          revision: globalRevision,
        },
      };
    }

    if (tool === 'app_pick_directory') {
      const baseCwd = args.initialDir || resolveCfg().effectiveCwd;
      try {
        const picked = await pickDirectoryNative(baseCwd);
        if (picked.canceled || !picked.path) {
          return {
            content: [{ type: 'text', text: 'canceled' }],
            structuredContent: { canceled: true },
          };
        }
        const prevEffective = resolveCfg().effectiveCwd;
        saveConfig({ defaultCwd: picked.path, followConversationCwd: false });
        const resolvedConfig = resolveCfg();
        if (resolvedConfig.effectiveCwd !== prevEffective) {
          workspaceIndexCache.clear();
        }
        globalRevision += 1;
        return {
          content: [{ type: 'text', text: picked.path }],
          structuredContent: {
            canceled: false,
            path: picked.path,
            config: resolvedConfig,
            skills: providerSkills(resolvedConfig.activeProvider, resolvedConfig.effectiveCwd),
            revision: globalRevision,
          },
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: `打开文件夹选择器失败: ${err?.message || err}` }],
        };
      }
    }

    if (tool === 'app_start_run') {
      const promptStr = typeof args.prompt === 'string' ? args.prompt.trim() : '';
      const attachments = Array.isArray(args.attachments) ? args.attachments : [];
      if (!promptStr && attachments.length === 0) {
        return {
          isError: true,
          content: [{ type: 'text', text: '请输入任务内容或添加附件' }],
        };
      }

      // Resuming must stay on the engine that produced the session, otherwise the wrong CLI
      // would be asked to resume an unknown thread.
      let provider = isProviderId(args.provider) ? args.provider : currentConfig.activeProvider;
      if (!isProviderId(args.provider) && args.resumeSessionId) {
        const sourceRun = Array.from(runs.values()).find(
          (r) => r.sessionId === args.resumeSessionId
        );
        if (sourceRun && isProviderId(sourceRun.provider)) {
          provider = sourceRun.provider;
        }
      }
      // Refuse to start when the engine's local CLI is missing. Returning before
      // saveConfig/startRun keeps the user's composer input and creates no failed run.
      const activeCliStatus = getCliStatus(true)[provider];
      if (!activeCliStatus.installed) {
        return {
          isError: true,
          content: [{ type: 'text', text: missingCliMessage(provider, activeCliStatus) }],
        };
      }
      if (provider !== currentConfig.activeProvider) {
        saveConfig({ activeProvider: provider });
      }

      const resolvedConfig = resolveCfg();
      const run = startRun({
        provider,
        prompt: promptStr,
        title: args.title,
        cwd: args.cwd || resolvedConfig.effectiveCwd,
        resumeSessionId: args.resumeSessionId,
        attachments,
        source: 'user',
      });
      const payload = buildUiPayload(run.id, conversationId, workspaceCwd);
      return {
        content: [{ type: 'text', text: 'started' }],
        structuredContent: payload,
      };
    }

    if (tool === 'app_respond_interaction') {
      const run = runs.get(args.runId);
      if (!run) {
        return {
          isError: true,
          content: [{ type: 'text', text: `未找到任务: ${args.runId}` }],
        };
      }
      const pending = Array.isArray(run.pendingInteractions) ? run.pendingInteractions : [];
      const requestId = typeof args.requestId === 'string' ? args.requestId.trim() : '';
      const idx = requestId
        ? pending.findIndex((p) => p && p.requestId === requestId)
        : pending.length
        ? 0
        : -1;
      if (idx < 0) {
        return {
          isError: true,
          content: [
            { type: 'text', text: `未找到挂起的交互请求: ${requestId || '(无)'}` },
          ],
        };
      }
      const interaction = pending[idx];
      const action = args.action === 'deny' ? 'deny' : args.action === 'allow' ? 'allow' : '';
      if (!action) {
        return {
          isError: true,
          content: [{ type: 'text', text: '参数 action 必须为 allow 或 deny' }],
        };
      }
      const provider = providerFor(run.provider);
      if (typeof provider.buildControlResponse !== 'function') {
        return {
          isError: true,
          content: [{ type: 'text', text: '当前引擎不支持交互式控制请求' }],
        };
      }
      const decision = {
        action,
        ...(args.answers && typeof args.answers === 'object' ? { answers: args.answers } : {}),
        ...(typeof args.message === 'string' ? { message: args.message } : {}),
        ...(args.updatedInput && typeof args.updatedInput === 'object'
          ? { updatedInput: args.updatedInput }
          : {}),
      };
      const child = activeChildren.get(run.id);
      if (!child || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
        return {
          isError: true,
          content: [{ type: 'text', text: '任务进程未在运行，无法回应交互请求' }],
        };
      }
      let line;
      try {
        line = provider.buildControlResponse(interaction, decision);
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: `构造交互响应失败: ${err?.message || err}` }],
        };
      }
      try {
        child.stdin.write(line, 'utf8');
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: `写入交互响应失败: ${err?.message || err}` }],
        };
      }
      pending.splice(idx, 1);
      run.pendingInteractions = pending;

      // Record a human-readable decision/answer summary for history display.
      const answers = decision.answers || null;
      let summaryText = '';
      if (interaction.kind === 'question') {
        if (action === 'deny') {
          summaryText = decision.message || '用户跳过/取消了提问';
        } else if (answers) {
          summaryText = Object.entries(answers)
            .map(([q, a]) => `${q} → ${a}`)
            .join('；');
        } else {
          summaryText = '已提交回答';
        }
      } else if (interaction.kind === 'plan_exit') {
        summaryText =
          action === 'allow'
            ? '用户允许退出计划模式'
            : decision.message || '用户拒绝退出计划模式';
      } else {
        const toolLabel = interaction.displayName || interaction.toolName || '工具';
        summaryText =
          action === 'allow'
            ? `用户允许执行 ${toolLabel}`
            : `用户拒绝执行 ${toolLabel}${decision.message ? `：${decision.message}` : ''}`;
      }
      if (interaction.toolUseId) {
        for (let i = run.events.length - 1; i >= 0; i--) {
          const ev = run.events[i];
          if (ev.kind === 'tool_use' && ev.toolUseId === interaction.toolUseId) {
            if (action === 'allow' && answers) ev.answers = answers;
            ev.interactionAction = action;
            ev.interactionMessage = decision.message || '';
            break;
          }
        }
      }
      pushEvent(run, {
        kind: 'interaction',
        interactionKind: interaction.kind,
        requestId: interaction.requestId,
        toolName: interaction.toolName,
        toolUseId: interaction.toolUseId || '',
        parentToolUseId: interaction.parentToolUseId || '',
        action,
        answers,
        message: decision.message || null,
        input: interaction.input || {},
        text: summaryText,
      });

      if (pending.length) {
        const next = pending[0];
        run.liveStatus =
          next.kind === 'question'
            ? '等待用户回答问题...'
            : next.kind === 'plan_exit'
            ? '等待确认退出计划模式...'
            : `等待权限确认: ${next.displayName || next.toolName || '工具'}`;
      } else if (run._resultReceived) {
        run.liveStatus = '已完成';
        closeRunStdin(run);
      } else if (run.status === 'running') {
        run.liveStatus =
          action === 'allow' ? '已允许，继续执行...' : '已拒绝，继续执行...';
      }
      bumpRevision(run);
      schedulePersistRun(run);
      notifyFinishWaiters(run.id);
      const payload = buildUiPayload(args.runId, conversationId, workspaceCwd);
      return {
        content: [{ type: 'text', text: action === 'allow' ? 'allowed' : 'denied' }],
        structuredContent: payload,
      };
    }

    if (tool === 'app_stop_run') {
      stopRun(args.runId);
      const payload = buildUiPayload(args.runId, conversationId, workspaceCwd);
      return {
        content: [{ type: 'text', text: 'stopped' }],
        structuredContent: payload,
      };
    }

    if (tool === 'app_delete_run') {
      const ids = Array.isArray(args.runIds) ? args.runIds : [args.runId];
      const deletedIds = [];
      for (const id of new Set(ids)) {
        if (deleteRun(id).ok) deletedIds.push(id);
      }
      const keepId =
        typeof args.keepSelectedRunId === 'string' && runs.has(args.keepSelectedRunId)
          ? args.keepSelectedRunId
          : null;
      const payload = buildUiPayload(keepId, conversationId, workspaceCwd);
      return {
        content: [{ type: 'text', text: 'deleted' }],
        structuredContent: { ...payload, deletedIds },
      };
    }

    if (tool === 'app_trash_runs') {
      const ids = Array.isArray(args.runIds)
        ? args.runIds
        : typeof args.runId === 'string' && args.runId.trim()
        ? [args.runId.trim()]
        : [];
      const trashed = Boolean(args.trashed);
      const res = setRunsTrashed(ids, trashed);
      const keepId =
        typeof args.keepSelectedRunId === 'string' && runs.has(args.keepSelectedRunId)
          ? args.keepSelectedRunId
          : null;
      const payload = buildUiPayload(keepId, conversationId, workspaceCwd);
      return {
        content: [{ type: 'text', text: trashed ? 'trashed' : 'restored' }],
        structuredContent: { ...payload, updatedIds: res.updatedIds },
      };
    }

    if (tool === 'app_empty_trash') {
      const res = emptyTrash();
      const keepId =
        typeof args.keepSelectedRunId === 'string' && runs.has(args.keepSelectedRunId)
          ? args.keepSelectedRunId
          : null;
      const payload = buildUiPayload(keepId, conversationId, workspaceCwd);
      return {
        content: [{ type: 'text', text: 'trash emptied' }],
        structuredContent: { ...payload, deletedIds: res.deletedIds },
      };
    }

    if (tool === 'app_archive_runs') {
      const ids = Array.isArray(args.runIds)
        ? args.runIds
        : typeof args.runId === 'string' && args.runId.trim()
        ? [args.runId.trim()]
        : [];
      const archived = Boolean(args.archived);
      try {
        const res = setRunsArchived(ids, archived);
        const keepId =
          typeof args.keepSelectedRunId === 'string' && runs.has(args.keepSelectedRunId)
            ? args.keepSelectedRunId
            : null;
        const payload = buildUiPayload(keepId, conversationId, workspaceCwd);
        return {
          content: [{ type: 'text', text: archived ? 'archived' : 'unarchived' }],
          structuredContent: {
            ...payload,
            updatedIds: res.updatedIds,
          },
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            { type: 'text', text: err?.message || (archived ? '归档失败' : '取消归档失败') },
          ],
        };
      }
    }

    if (tool === 'app_get_plugin_status') {
      const status = getPluginStatus();
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: { status },
      };
    }

    if (tool === 'app_open_external_url') {
      const meta = readPluginMeta(pluginRoot);
      const targetUrl =
        typeof args.url === 'string' && args.url.trim() ? args.url.trim() : meta.githubUrl;
      if (!isAllowedGithubUrl(targetUrl, meta)) {
        return {
          isError: true,
          content: [{ type: 'text', text: '仅允许打开当前插件对应的 GitHub 仓库地址' }],
        };
      }
      try {
        await openExternalUrl(targetUrl);
        return {
          content: [{ type: 'text', text: targetUrl }],
          structuredContent: { ok: true, url: targetUrl },
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: `打开浏览器失败: ${err?.message || err}` }],
        };
      }
    }

    if (tool === 'app_check_plugin_update') {
      try {
        const update = await checkPluginUpdate(pluginRoot);
        lastUpdateCheck = update;
        return {
          content: [{ type: 'text', text: update.status }],
          structuredContent: { update, status: getPluginStatus() },
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: `检查更新失败: ${err?.message || err}` }],
        };
      }
    }

    if (tool === 'app_apply_plugin_update') {
      try {
        const result = await applyPluginUpdate({
          pluginRoot,
          dataDir,
          force: Boolean(args.force),
        });
        if (result.afterCommit || result.releaseKey) {
          lastUpdateCheck = {
            checkedAt: Date.now(),
            channel: 'release',
            tag: result.tag || 'latest',
            branch: result.branch,
            githubUrl: result.githubUrl,
            releaseUrl: result.releaseUrl || `${result.githubUrl}/releases/latest`,
            version: result.version,
            remoteVersion: result.version,
            mode: 'copy',
            dirty: false,
            localCommit: result.afterCommit || null,
            localShortCommit: result.shortCommit || null,
            remoteCommit: result.afterCommit || null,
            remoteShortCommit: result.shortCommit || null,
            releaseKey: result.releaseKey || '',
            publishedAt: result.publishedAt || '',
            status: 'up-to-date',
            hasUpdate: false,
          };
        }
        return {
          content: [{ type: 'text', text: result.updated ? 'updated' : 'up-to-date' }],
          structuredContent: {
            ...result,
            status: getPluginStatus(),
          },
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: `更新插件失败: ${err?.message || err}` }],
        };
      }
    }

    if (tool === 'app_refresh_plugin') {
      // 1) Always refresh in-process data (models, commands/skills) for both engines.
      reloadDiscoveredSettings();
      const cliStatus = getCliStatus(true);
      workspaceIndexCache.clear();
      const resolvedConfig = resolveCfg();
      if (resolvedConfig.activeProvider === 'claude') {
        await providerFor('claude')
          .probeCommands(resolvedConfig.effectiveCwd, true)
          .catch(() => null);
      }
      globalRevision += 1;
      // 2) Optionally ask the host to restart this server process.
      const status = getPluginStatus();
      const restart =
        args.restartServer === false
          ? { scheduled: false, reason: 'skipped' }
          : scheduleHostRestart();
      return {
        content: [{ type: 'text', text: restart.scheduled ? 'restarting' : 'reloaded' }],
        structuredContent: { status, restart, cliStatus },
      };
    }

    if (tool === 'app_get_ui_html') {
      const html = getUiHtml();
      if (!html || !html.includes('<html')) {
        return {
          isError: true,
          content: [{ type: 'text', text: `未找到界面文件: ${uiHtmlPath()}` }],
        };
      }
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: { html, uiMtime: fileMtime(uiHtmlFallbackPath) },
      };
    }

    if (tool === 'app_reload_models') {
      const providerId = isProviderId(args.provider) ? args.provider : currentConfig.activeProvider;
      reloadDiscoveredSettings(providerId);
      const cliStatus = getCliStatus(true);
      globalRevision += 1;
      const payload = buildUiPayload(null, conversationId, workspaceCwd);
      return {
        content: [{ type: 'text', text: 'reloaded' }],
        structuredContent: { ...payload, cliStatus },
      };
    }

    if (tool === 'app_list_skills') {
      const providerId = isProviderId(args.provider) ? args.provider : currentConfig.activeProvider;
      const skillsCwd = args.cwd || resolveCfg().effectiveCwd;
      // Wait for Claude's own command list (cached unless refresh requested); never fail on probe errors.
      if (providerId === 'claude') {
        await providerFor('claude')
          .probeCommands(skillsCwd, Boolean(args.refresh))
          .catch(() => null);
      }
      const skills = providerSkills(providerId, skillsCwd);
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: { provider: providerId, skills },
      };
    }

    if (tool === 'app_list_workspace_files') {
      const res = searchWorkspaceFiles(
        args.cwd || resolveCfg().effectiveCwd,
        args.query || '',
        Boolean(args.refresh)
      );
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: res,
      };
    }

    if (tool === 'app_upload_file') {
      try {
        const saved = saveUploadedFile({
          name: args.name,
          mimeType: args.mimeType,
          base64: args.base64,
        });
        return {
          content: [{ type: 'text', text: 'uploaded' }],
          structuredContent: { file: saved },
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: err?.message || '上传失败' }],
        };
      }
    }

    if (tool === 'app_delete_upload') {
      deleteUploadedFile(args.path);
      return {
        content: [{ type: 'text', text: 'deleted' }],
        structuredContent: { ok: true },
      };
    }

    return {
      isError: true,
      content: [{ type: 'text', text: `Unknown tool: ${name}` }],
    };
  }

  function dispose() {
    for (const runId of Array.from(finishWaiters.keys())) {
      notifyFinishWaiters(runId);
    }
    for (const t of graceKillTimers.values()) {
      clearTimeout(t);
    }
    graceKillTimers.clear();
    for (const [runId, child] of Array.from(activeChildren.entries())) {
      activeChildren.delete(runId);
      killChildProcessTree(child);
    }
    for (const t of saveTimers.values()) {
      clearTimeout(t);
    }
    saveTimers.clear();
    for (const run of runs.values()) {
      if (run.status === 'running') {
        run.status = 'stopped';
        run.liveStatus = '服务已关闭';
        run.finishedAt = run.finishedAt || Date.now();
      }
      providerFor(run.provider).cleanupRunWatchers?.(run, { flush: false });
      if (Array.isArray(run.pendingInteractions)) run.pendingInteractions = [];
    }
    for (const t of saveTimers.values()) {
      clearTimeout(t);
    }
    saveTimers.clear();
  }

  return {
    pluginRoot,
    dataDir,
    activeChildren,
    handleToolCall,
    getUiHtml,
    getPluginStatus,
    requestHostRefresh: (delayMs = 400) => scheduleHostRestart(delayMs),
    dispose,
  };
}
