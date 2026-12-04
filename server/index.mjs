import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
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
  readCodexUserSettings,
} from './providers/codex.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = fs.existsSync(path.join(__dirname, '..', 'plugin.json'))
  ? path.resolve(__dirname, '..')
  : path.resolve(__dirname, '..', '..');

const APP_URI = 'ui://agy-claude-codex/app.html';
const APP_MIME = 'text/html;profile=mcp-app';

function parseArg(prefix, fallback) {
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

const DEFAULT_DATA_DIR = path.join(os.homedir(), '.gemini', 'config', 'agy-claude-codex');
const DATA_DIR = parseArg('--data-dir=', process.env.AGY_CLAUDE_CODEX_DATA_DIR || DEFAULT_DATA_DIR);
const LEGACY_DATA_DIR = parseArg('--legacy-data-dir=', process.env.PLUGIN_DATA || '');
const RUNS_DIR = path.join(DATA_DIR, 'runs');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const CONVERSATION_CWDS_FILE = path.join(DATA_DIR, 'conversation-cwds.json');
const UI_HTML_PATH =
  process.env.AGY_CLAUDE_CODEX_APP_HTML || path.join(PLUGIN_ROOT, 'ui', 'dist', 'app.html');

fs.mkdirSync(RUNS_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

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
    // never block server startup
  }
}

migrateLegacyData(LEGACY_DATA_DIR, DATA_DIR);

// Release the Windows directory handle on PLUGIN_ROOT (which Antigravity sets as the MCP server's
// initial cwd) so uninstalling or upgrading the plugin never fails with EBUSY/unlinkat errors.
try {
  const curCwd = path.resolve(process.cwd()).toLowerCase();
  const rootAbs = path.resolve(PLUGIN_ROOT).toLowerCase();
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
    findExecutable: findClaudeExecutable,
    readUserSettings: readClaudeUserSettings,
  },
  codex: {
    label: 'Codex',
    validEfforts: CODEX_VALID_EFFORTS,
    validModes: CODEX_VALID_MODES,
    defaultEffort: 'high',
    defaultMode: 'workspace-write',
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
/** @type {Map<string, Set<Function>>} */
const finishWaiters = new Map();
/** @type {Map<string, NodeJS.Timeout>} */
const saveTimers = new Map();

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

function persistRunNow(run) {
  const existing = saveTimers.get(run.id);
  if (existing) {
    clearTimeout(existing);
    saveTimers.delete(run.id);
  }
  try {
    const file = path.join(RUNS_DIR, `${run.id}.json`);
    const snapshot = { ...run, _streamBlocks: undefined, _configWarnings: undefined };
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

const providerInstances = {
  claude: createClaudeProvider({
    pushEvent,
    bumpRevision,
    schedulePersistRun,
    onRevision,
  }),
  codex: createCodexProvider({
    pushEvent,
    bumpRevision,
    schedulePersistRun,
  }),
};

function providerFor(id) {
  return providerInstances[isProviderId(id) ? id : 'claude'];
}

function providerMeta(id) {
  return PROVIDER_META[isProviderId(id) ? id : 'claude'];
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

function defaultProviderConfig(providerId) {
  const meta = PROVIDER_META[providerId];
  const settings = discoveredSettings[providerId];
  return {
    model:
      typeof settings.defaultModel === 'string' && settings.defaultModel.trim()
        ? settings.defaultModel.trim()
        : '',
    effort: meta.validEfforts.has(settings.defaultEffort) ? settings.defaultEffort : meta.defaultEffort,
    permissionMode: meta.defaultMode,
    ...(providerId === 'claude' ? { ultracode: false } : {}),
  };
}

function normalizeProviderConfig(providerId, saved) {
  const meta = PROVIDER_META[providerId];
  const fallback = defaultProviderConfig(providerId);
  const raw = saved && typeof saved === 'object' ? saved : {};
  const legacyUltracode = providerId === 'claude' && raw.effort === 'ultracode';
  return {
    model: typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : fallback.model,
    effort: meta.validEfforts.has(raw.effort) ? raw.effort : fallback.effort,
    permissionMode: meta.validModes.has(raw.permissionMode) ? raw.permissionMode : fallback.permissionMode,
    ...(providerId === 'claude' ? { ultracode: Boolean(raw.ultracode || legacyUltracode) } : {}),
  };
}

function loadConfig() {
  let saved = {};
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      saved = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    }
  } catch {
    saved = {};
  }
  const savedCwd = typeof saved.defaultCwd === 'string' ? saved.defaultCwd.trim() : '';
  const validSavedCwd = savedCwd && fs.existsSync(savedCwd) && !isPluginInternalDir(savedCwd) ? savedCwd : '';

  const activeProvider = isProviderId(saved.activeProvider) ? saved.activeProvider : 'claude';
  const providers = {};
  for (const id of PROVIDER_IDS) {
    providers[id] = normalizeProviderConfig(id, saved.providers?.[id]);
  }

  return {
    activeProvider,
    defaultCwd: validSavedCwd || os.homedir(),
    followConversationCwd: saved.followConversationCwd !== false,
    providers,
  };
}

let currentConfig = loadConfig();

function persistConfig() {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(currentConfig, null, 2), 'utf8');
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

  if (typeof patch.model === 'string' && patch.model.trim()) providerCfg.model = patch.model.trim();
  if (typeof patch.effort === 'string' && meta.validEfforts.has(patch.effort)) providerCfg.effort = patch.effort;
  if (targetProvider === 'claude' && typeof patch.ultracode === 'boolean') {
    providerCfg.ultracode = patch.ultracode;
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
    if (!isPluginInternalDir(resolved) && fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      return resolved;
    }
  } catch {
    // ignore
  }
  return '';
}

function syncConversationCwds() {
  try {
    if (!fs.existsSync(CONVERSATION_CWDS_FILE)) return;
    const mtime = fs.statSync(CONVERSATION_CWDS_FILE).mtimeMs;
    if (mtime === convCwdCache.mtime) return;
    const raw = JSON.parse(fs.readFileSync(CONVERSATION_CWDS_FILE, 'utf8'));
    if (raw && typeof raw === 'object') {
      convCwdCache = {
        mtime,
        latest: raw.latest || null,
        byConversation: raw.byConversation && typeof raw.byConversation === 'object' ? raw.byConversation : {},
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
  const latest = { conversationId: convId || convCwdCache.latest?.conversationId || '', cwd, updatedAt: now };
  const store = { latest, byConversation };
  try {
    fs.writeFileSync(CONVERSATION_CWDS_FILE, JSON.stringify(store, null, 2), 'utf8');
    const mtime = fs.statSync(CONVERSATION_CWDS_FILE).mtimeMs;
    convCwdCache = { mtime, latest, byConversation };
    globalRevision += 1;
  } catch {
    // ignore
  }
}

function getRequestConversationId(req, extra) {
  const meta = req?.params?._meta || extra?._meta || {};
  const id = meta['antigravity.google/conversation_id'];
  return typeof id === 'string' ? id.trim() : '';
}

function resolveConfigForConversation(convId) {
  syncConversationCwds();
  const follow = currentConfig.followConversationCwd !== false;
  let conversationCwd = '';
  let cwdSource = 'manual';

  if (convId) {
    conversationCwd = normalizeValidDir(convCwdCache.byConversation?.[convId]?.cwd);
    if (follow && conversationCwd) {
      cwdSource = 'conversation';
    }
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
    permissionMode: active.permissionMode,
    providers: currentConfig.providers,
    defaultCwd: currentConfig.defaultCwd,
    followConversationCwd: currentConfig.followConversationCwd,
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
      const scriptPath = path.join(PLUGIN_ROOT, 'scripts', 'pick-folder.ps1');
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
        ? `POSIX path of (choose folder with prompt "选择工作目录" default location POSIX file "${esc(safeInitial)}")`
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
      ['zenity', ['--file-selection', '--directory', '--title=选择工作目录', ...(safeInitial ? [`--filename=${safeInitial}/`] : [])]],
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
      return a.it.relPath.length - b.it.relPath.length || a.it.relPath.localeCompare(b.it.relPath);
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
  const rawName = path.basename(String(name || 'attachment')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
  const safeName = rawName || 'attachment';
  const ext = path.extname(safeName).toLowerCase();
  const id = `up_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const storedName = `${id}_${safeName}`;
  const destPath = path.join(UPLOADS_DIR, storedName);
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
  const uploadsRoot = path.resolve(UPLOADS_DIR);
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
    if (run.archived) continue;
    if (!best || (run.createdAt || 0) > (best.createdAt || 0)) best = run;
  }
  latestRunId = best?.id || null;
  return latestRunId;
}

function loadPersistedRuns() {
  try {
    const files = fs.readdirSync(RUNS_DIR).filter((f) => f.endsWith('.json'));
    const loaded = [];
    for (const file of files) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(RUNS_DIR, file), 'utf8'));
        if (data && data.id) {
          if (data.status === 'running') {
            data.status = 'stopped';
            data.liveStatus = '上次服务重启时已终止';
            data.finishedAt = data.finishedAt || Date.now();
          }
          // Legacy runs predate the multi-provider merge and were all Claude Code.
          if (!isProviderId(data.provider)) data.provider = 'claude';
          data.archived = Boolean(data.archived);
          data.archivedAt = data.archived ? data.archivedAt || data.finishedAt || data.createdAt || null : null;
          data.revision = globalRevision;
          loaded.push(data);
        }
      } catch {
        // skip corrupted file
      }
    }
    const activeLoaded = loaded
      .filter((item) => !item.archived)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .slice(0, 60);
    const archivedLoaded = loaded
      .filter((item) => item.archived)
      .sort((a, b) => (b.archivedAt || b.createdAt || 0) - (a.archivedAt || a.createdAt || 0))
      .slice(0, 100);
    for (const item of [...activeLoaded, ...archivedLoaded]) {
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
    if (run.archived) continue;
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
  permissionMode,
  source = 'antigravity',
  attachments = [],
}) {
  const providerId = isProviderId(provider) ? provider : 'claude';
  const providerImpl = providerFor(providerId);
  const meta = providerMeta(providerId);
  const cfg = currentConfig.providers[providerId];

  const effModel = (model && model.trim()) || cfg.model;
  const effEffort = (effort && meta.validEfforts.has(effort) ? effort : cfg.effort) || meta.defaultEffort;
  const effUltracode =
    providerId === 'claude'
      ? typeof ultracode === 'boolean'
        ? ultracode
        : effort === 'ultracode'
        ? true
        : Boolean(cfg.ultracode)
      : false;
  const effMode =
    (permissionMode && meta.validModes.has(permissionMode) ? permissionMode : cfg.permissionMode) ||
    meta.defaultMode;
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
    rawPrompt || (cleanAttachments.length ? `查看附件：${cleanAttachments.map((a) => a.name).join('、')}` : '');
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

  // Resuming an archived session brings the whole thread back into active history
  // so earlier turns and the new turn stay together in one conversation.
  if (resumeSessionId) {
    for (const prev of runs.values()) {
      if (prev.archived && prev.provider === providerId && prev.sessionId === resumeSessionId) {
        prev.archived = false;
        prev.archivedAt = null;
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
    permissionMode: effMode,
    resumeFrom: resumeSessionId || null,
    sessionId: resumeSessionId || null,
    archived: false,
    archivedAt: null,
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
    modifiedFiles: [],
    events: [],
    revision: globalRevision + 1,
    _streamBlocks: new Map(),
    _configWarnings: new Set(),
  };

  runs.set(runId, run);
  latestRunId = runId;
  bumpRevision(run);
  persistRunNow(run);

  const cli = providerImpl.findExecutable();
  const resolvedCwd = path.resolve(fs.existsSync(effCwd) ? effCwd : process.cwd());
  const args = providerImpl.buildArgs({
    resolvedCwd,
    model: effModel,
    effort: effEffort,
    ultracode: effUltracode,
    permissionMode: effMode,
    resumeSessionId,
    attachments: cleanAttachments,
  });

  let child;
  try {
    child = spawn(cli.command, args, {
      cwd: resolvedCwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: cli.useShell,
      env: { ...process.env },
    });
  } catch (err) {
    run.status = 'failed';
    run.isError = true;
    run.error = `启动 ${meta.label} 失败: ${err.message}`;
    run.liveStatus = '启动失败';
    run.finishedAt = Date.now();
    pushEvent(run, { kind: 'stderr', text: run.error });
    persistRunNow(run);
    notifyFinishWaiters(runId);
    return run;
  }

  activeChildren.set(runId, child);

  // Feed prompt via UTF-8 stdin cleanly
  try {
    child.stdin.write(effectivePrompt, 'utf8');
    child.stdin.end();
  } catch {
    // ignore
  }

  let stdoutBuf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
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
    activeChildren.delete(runId);
    if (run.status === 'running') {
      run.status = 'failed';
      run.isError = true;
      run.error = `进程异常: ${err.message}`;
      run.liveStatus = '进程异常';
      run.finishedAt = Date.now();
      run.durationMs = run.finishedAt - run.startedAt;
      pushEvent(run, { kind: 'stderr', text: run.error });
      persistRunNow(run);
      notifyFinishWaiters(runId);
    }
  });

  child.on('close', (code) => {
    activeChildren.delete(runId);
    if (stdoutBuf.trim()) {
      providerImpl.handleStreamLine(run, stdoutBuf);
      stdoutBuf = '';
    }
    if (stderrBuf.trim()) {
      const line = stderrBuf.trim();
      stderrBuf = '';
      providerImpl.handleStderrLine(run, line);
    }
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
      if (code === 0 && !run.isError) {
        run.status = 'completed';
        run.liveStatus = '已完成';
      } else {
        run.status = 'failed';
        run.isError = true;
        run.error = run.error || `${meta.label} 退出码 ${code}`;
        run.liveStatus = `执行失败 (exit ${code})`;
      }
      pushEvent(run, {
        kind: 'result',
        isError: run.status !== 'completed',
        numTurns: run.numTurns,
        durationMs: run.durationMs,
        text: run.status === 'completed' ? '任务执行完成' : run.error,
      });
    }
    bumpRevision(run);
    persistRunNow(run);
    notifyFinishWaiters(runId);
  });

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
  pushEvent(run, { kind: 'system', text: '任务已被用户或编排器手动停止。' });

  if (child) {
    activeChildren.delete(runId);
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
  runs.delete(runId);
  try {
    const file = path.join(RUNS_DIR, `${runId}.json`);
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
    if (wasArchived === nextArchived) continue;
    run.archived = nextArchived;
    run.archivedAt = nextArchived ? now : null;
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
    status: run.status,
    liveStatus: run.liveStatus,
    createdAt: run.createdAt,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    durationMs: run.status === 'running' ? Date.now() - run.startedAt : run.durationMs,
    numTurns: run.numTurns,
    modifiedFiles: run.modifiedFiles,
    eventCount: run.events.length,
    revision: run.revision,
  };
}

function serializeFullRun(run) {
  if (!run) return null;
  return {
    ...summarizeRun(run),
    prompt: run.prompt,
    attachments: run.attachments || [],
    resumeFrom: run.resumeFrom,
    isError: run.isError,
    error: run.error,
    resultText: run.resultText,
    usage: run.usage || null,
    events: run.events.slice(-250),
  };
}

function listRunSummaries() {
  return Array.from(runs.values())
    .filter((run) => !run.archived)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, 40)
    .map(summarizeRun);
}

function listArchivedRunSummaries() {
  return Array.from(runs.values())
    .filter((run) => Boolean(run.archived))
    .sort((a, b) => (b.archivedAt || b.createdAt || 0) - (a.archivedAt || a.createdAt || 0))
    .slice(0, 100)
    .map(summarizeRun);
}

async function waitForRun(runId, timeoutSec = 45) {
  const run = runs.get(runId);
  if (!run) return null;
  if (run.status !== 'running') return run;

  const clampedMs = Math.max(2, Math.min(55, Number(timeoutSec) || 45)) * 1000;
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
const WATCHED_PLUGIN_FILES = [
  __filename,
  path.join(PLUGIN_ROOT, 'ui', 'dist', 'app.html'),
];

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
    const raw = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf8'));
    return typeof raw.version === 'string' ? raw.version : '';
  } catch {
    return '';
  }
}

// Namespaced as <plugin>_<server> by the host; "runner" is the key in mcp_config.json.
function hostServerName() {
  return (
    process.env.AGY_CLAUDE_CODEX_MCP_SERVER_NAME || `${path.basename(PLUGIN_ROOT)}_runner`
  );
}

function getPluginStatus() {
  const changed = WATCHED_PLUGIN_FILES.filter((p) => fileMtime(p) > (loadedFileMtimes.get(p) || 0));
  return {
    pid: process.pid,
    version: readPluginVersion(),
    serverName: hostServerName(),
    startedAt: PLUGIN_STARTED_AT,
    serverCodeChanged: changed.some((p) => p.endsWith('index.mjs')),
    uiChanged: changed.some((p) => p.endsWith('app.html')),
    uiMtime: fileMtime(WATCHED_PLUGIN_FILES[1]),
    activeRuns: activeChildren.size,
    canHostRestart: Boolean(process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN),
  };
}

// Ask the Antigravity language server (documented RefreshMcpServers RPC) to restart just this
// MCP server. Uses only the address/CSRF token the host itself put in our environment. The call
// is deferred so this tool result reaches the panel before the process is replaced.
function scheduleHostRestart() {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const token = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !token) {
    return { scheduled: false, reason: '宿主未向服务进程提供刷新接口凭据（ANTIGRAVITY_LS_ADDRESS / CSRF）' };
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
          process.stderr.write(`[agy-claude-codex] RefreshMcpServers HTTP ${res.statusCode}\n`);
        }
      }
    );
    req.on('error', (err) =>
      process.stderr.write(`[agy-claude-codex] RefreshMcpServers failed: ${err.message}\n`)
    );
    req.end(body);
  }, 400);
  return { scheduled: true, serverName: hostServerName() };
}

// ---------------------------------------------------------------------------
// MCP Server definition
// ---------------------------------------------------------------------------

const server = new Server(
  {
    name: 'agy-claude-codex-runner',
    version: '1.0.0',
  },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  }
);

const PANE_META = {
  ui: { resourceUri: APP_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'agy-Claude/Codex' },
      { type: 'global', title: 'agy-Claude/Codex' },
    ],
  },
};

const APP_ONLY_META = {
  ui: { visibility: ['app'] },
};

const MODEL_ONLY_META = {
  ui: { visibility: ['model'] },
};

const CLAUDE_EFFORT_ENUM = Array.from(CLAUDE_VALID_EFFORTS);
const CLAUDE_MODE_ENUM = Array.from(CLAUDE_VALID_MODES);
const CODEX_EFFORT_ENUM = Array.from(CODEX_VALID_EFFORTS);
const CODEX_MODE_ENUM = Array.from(CODEX_VALID_MODES);

const TOOLS = [
  {
    name: 'open_panel',
    title: 'agy-Claude/Codex',
    description:
      'Open or refresh the unified agy-Claude/Codex control & live monitor panel. Optionally switch the active engine (provider) and/or focus a specific run. All parameters are optional.',
    inputSchema: {
      type: 'object',
      properties: {
        provider: {
          type: 'string',
          enum: ['claude', 'codex'],
          description: 'Optional engine to switch to and persist as activeProvider.',
        },
        runId: { type: 'string', description: 'Optional run ID to focus in the panel.' },
      },
    },
    _meta: PANE_META,
  },
  {
    name: 'claude_start_task',
    title: 'Start Claude Code Task',
    description:
      'Start a Claude Code execution task asynchronously using the model, effort, and permission mode selected in the Claude Code UI (unless explicitly overridden). Returns immediately with runId and switches the panel to the Claude engine so the user can watch in real time. Follow up with claude_wait_task.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'Clear, structured task instructions, constraints, and acceptance criteria for Claude Code.',
        },
        title: {
          type: 'string',
          description: 'Short human-readable task title shown in the panel.',
        },
        cwd: {
          type: 'string',
          description: 'Working directory absolute path for Claude Code. Defaults to panel setting or current workspace.',
        },
        resumeSessionId: {
          type: 'string',
          description: 'Optional Claude Code sessionId to resume (--resume) in the same conversation context.',
        },
        model: {
          type: 'string',
          description: 'Optional model override. Omit to respect the user selection in the UI.',
        },
        effort: {
          type: 'string',
          enum: CLAUDE_EFFORT_ENUM,
          description: 'Optional effort override. Omit to respect the user selection in the UI.',
        },
        ultracode: {
          type: 'boolean',
          description: 'Optional Ultracode mode override. Omit to respect the user toggle in the UI.',
        },
        permissionMode: {
          type: 'string',
          enum: CLAUDE_MODE_ENUM,
          description: 'Optional permission mode override. Omit to respect the user selection in the UI.',
        },
      },
      required: ['prompt'],
    },
    _meta: MODEL_ONLY_META,
  },
  {
    name: 'claude_wait_task',
    title: 'Wait for Claude Code Task',
    description:
      'Wait up to timeoutSec seconds (default 45, max 55) for a running Claude Code task to complete, returning its latest status, sessionId, modifiedFiles, recent steps, and final result. If status is still "running", call this tool again.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'The runId returned by claude_start_task.' },
        timeoutSec: {
          type: 'number',
          description: 'Max seconds to wait before returning a progress checkpoint (2-55, default 45).',
        },
      },
      required: ['runId'],
    },
    _meta: MODEL_ONLY_META,
  },
  {
    name: 'claude_stop_task',
    title: 'Stop Claude Code Task',
    description: 'Stop a currently running Claude Code task cleanly.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'The runId to stop.' },
      },
      required: ['runId'],
    },
    _meta: MODEL_ONLY_META,
  },
  {
    name: 'claude_get_config',
    title: 'Get Claude Code Panel Config',
    description:
      'Get the active Claude Code model, effort level, permission mode, defaultCwd, and available models currently configured in the panel.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    _meta: MODEL_ONLY_META,
  },
  {
    name: 'codex_start_task',
    title: 'Start Codex Task',
    description:
      'Start a Codex execution task asynchronously using the model, reasoning effort, and sandbox permission mode selected in the Codex UI (unless explicitly overridden). Returns immediately with runId and switches the panel to the Codex engine so the user can watch in real time. Follow up with codex_wait_task.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'Clear, structured task instructions, constraints, and acceptance criteria for Codex.',
        },
        title: {
          type: 'string',
          description: 'Short human-readable task title shown in the panel.',
        },
        cwd: {
          type: 'string',
          description: 'Working directory absolute path for Codex. Defaults to panel setting or current workspace.',
        },
        resumeSessionId: {
          type: 'string',
          description: 'Optional Codex thread/session id to resume (codex exec resume) in the same conversation context.',
        },
        model: {
          type: 'string',
          description: 'Optional model override. Omit to respect the user selection in the UI.',
        },
        effort: {
          type: 'string',
          enum: CODEX_EFFORT_ENUM,
          description: 'Optional reasoning effort override. Omit to respect the user selection in the UI.',
        },
        permissionMode: {
          type: 'string',
          enum: CODEX_MODE_ENUM,
          description: 'Optional sandbox permission mode override. Omit to respect the user selection in the UI.',
        },
      },
      required: ['prompt'],
    },
    _meta: MODEL_ONLY_META,
  },
  {
    name: 'codex_wait_task',
    title: 'Wait for Codex Task',
    description:
      'Wait up to timeoutSec seconds (default 45, max 55) for a running Codex task to complete, returning its latest status, sessionId, modifiedFiles, recent steps, and final result. If status is still "running", call this tool again.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'The runId returned by codex_start_task.' },
        timeoutSec: {
          type: 'number',
          description: 'Max seconds to wait before returning a progress checkpoint (2-55, default 45).',
        },
      },
      required: ['runId'],
    },
    _meta: MODEL_ONLY_META,
  },
  {
    name: 'codex_stop_task',
    title: 'Stop Codex Task',
    description: 'Stop a currently running Codex task cleanly.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'The runId to stop.' },
      },
      required: ['runId'],
    },
    _meta: MODEL_ONLY_META,
  },
  {
    name: 'codex_get_config',
    title: 'Get Codex Panel Config',
    description:
      'Get the active Codex model, reasoning effort, sandbox permission mode, defaultCwd, and available models currently configured in the panel.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    _meta: MODEL_ONLY_META,
  },
  // ---------------- App-only tools ----------------
  {
    name: 'app_get_state',
    title: 'App Get State',
    description:
      'Fetch current active engine config, available models, skills, run list, and active run events for the MCP App UI.',
    inputSchema: {
      type: 'object',
      properties: {
        selectedRunId: { type: 'string' },
        knownRevision: { type: 'number' },
        knownCwd: { type: 'string' },
        knownProvider: { type: 'string' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_save_config',
    title: 'App Save Config',
    description:
      'Persist activeProvider, the active engine model/effort/permissionMode, defaultCwd, and followConversationCwd selected in the UI. Engine configs never overwrite each other.',
    inputSchema: {
      type: 'object',
      properties: {
        activeProvider: { type: 'string', enum: ['claude', 'codex'] },
        provider: { type: 'string', enum: ['claude', 'codex'] },
        model: { type: 'string' },
        effort: { type: 'string' },
        ultracode: { type: 'boolean' },
        permissionMode: { type: 'string' },
        defaultCwd: { type: 'string' },
        followConversationCwd: { type: 'boolean' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_pick_directory',
    title: 'App Pick Directory',
    description: 'Open native OS folder picker dialog and save the chosen working directory.',
    inputSchema: {
      type: 'object',
      properties: {
        initialDir: { type: 'string' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_start_run',
    title: 'App Start Run',
    description:
      'Start or resume a run directly from the UI panel. When resuming, the provider of the historical run is reused automatically.',
    inputSchema: {
      type: 'object',
      properties: {
        provider: { type: 'string', enum: ['claude', 'codex'] },
        prompt: { type: 'string' },
        title: { type: 'string' },
        cwd: { type: 'string' },
        resumeSessionId: { type: 'string' },
        attachments: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              kind: { type: 'string' },
              name: { type: 'string' },
              relPath: { type: 'string' },
              path: { type: 'string' },
              isDir: { type: 'boolean' },
              isImage: { type: 'boolean' },
              size: { type: 'number' },
            },
          },
        },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_stop_run',
    title: 'App Stop Run',
    description: 'Stop a running task from the UI panel.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
      },
      required: ['runId'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_delete_run',
    title: 'App Delete Run',
    description: 'Delete a run from history.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
        keepSelectedRunId: { type: 'string' },
      },
      required: ['runId'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_archive_runs',
    title: 'App Archive Runs',
    description: 'Archive or unarchive one or more runs (and all runs sharing the same conversation session).',
    inputSchema: {
      type: 'object',
      properties: {
        runIds: {
          type: 'array',
          items: { type: 'string' },
        },
        runId: { type: 'string' },
        archived: { type: 'boolean' },
        keepSelectedRunId: { type: 'string' },
      },
      required: ['archived'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_get_plugin_status',
    title: 'App Get Plugin Status',
    description: 'Report MCP server process info and whether on-disk plugin files changed since start.',
    inputSchema: { type: 'object', properties: {} },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_refresh_plugin',
    title: 'App Refresh Plugin',
    description:
      'Reload models/skills, then ask the Antigravity host to restart this MCP server so updated plugin code takes effect.',
    inputSchema: {
      type: 'object',
      properties: {
        restartServer: { type: 'boolean' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_get_ui_html',
    title: 'App Get UI HTML',
    description: 'Return the latest built app HTML from disk so the running panel can hot-reload itself.',
    inputSchema: { type: 'object', properties: {} },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_reload_models',
    title: 'App Reload Models',
    description: 'Reload available models for the active engine (Claude ~/.claude/settings.json or Codex ~/.codex catalog).',
    inputSchema: {
      type: 'object',
      properties: {
        provider: { type: 'string', enum: ['claude', 'codex'] },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_list_skills',
    title: 'App List Skills',
    description: 'Discover usable skills/commands for the active engine from project and user directories.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        provider: { type: 'string', enum: ['claude', 'codex'] },
        refresh: { type: 'boolean' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_list_workspace_files',
    title: 'App List Workspace Files',
    description: 'Search workspace files and directories for adding context.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        query: { type: 'string' },
        refresh: { type: 'boolean' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_upload_file',
    title: 'App Upload File',
    description: 'Save a locally uploaded file or pasted image into the plugin uploads folder.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        mimeType: { type: 'string' },
        base64: { type: 'string' },
      },
      required: ['name', 'base64'],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_delete_upload',
    title: 'App Delete Upload',
    description: 'Remove an uploaded temporary file from the plugin uploads folder.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
      },
      required: ['path'],
    },
    _meta: APP_ONLY_META,
  },
];

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: APP_URI,
      name: 'agy-Claude/Codex Panel',
      description: 'Interactive Claude Code / Codex control & live execution monitor UI.',
      mimeType: APP_MIME,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
  if (req.params.uri !== APP_URI) {
    throw new Error(`Unknown resource: ${req.params.uri}`);
  }
  let html;
  if (fs.existsSync(UI_HTML_PATH)) {
    html = fs.readFileSync(UI_HTML_PATH, 'utf8');
  } else {
    html = `<!doctype html><html><body style="font-family:sans-serif;padding:16px"><h3>agy-Claude/Codex UI 尚未构建</h3><p>缺少文件: ${UI_HTML_PATH}</p></body></html>`;
  }
  return {
    contents: [
      {
        uri: APP_URI,
        mimeType: APP_MIME,
        text: html,
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  };
});

function providerSkills(providerId, cwd) {
  return providerFor(providerId).discoverSkills(cwd, currentConfig.defaultCwd);
}

function buildUiPayload(selectedRunId, convId = '') {
  const resolvedConfig = resolveConfigForConversation(convId);
  const activeProvider = resolvedConfig.activeProvider;
  const targetId = (selectedRunId && runs.has(selectedRunId) ? selectedRunId : latestRunId) || null;
  const activeRun = targetId ? serializeFullRun(runs.get(targetId)) : null;
  return {
    revision: globalRevision,
    activeProvider,
    config: resolvedConfig,
    availableModels: discoveredSettings[activeProvider]?.availableModels || [],
    skills: providerSkills(activeProvider, resolvedConfig.effectiveCwd),
    runs: listRunSummaries(),
    archivedRuns: listArchivedRunSummaries(),
    activeRun,
    latestRunId,
    latestRunIds: latestRunIdsByProvider(),
  };
}

function providerConfigPayload(providerId, convId) {
  const resolvedConfig = resolveConfigForConversation(convId);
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
      permissionMode: cfg.permissionMode,
      defaultCwd: currentConfig.defaultCwd,
      followConversationCwd: currentConfig.followConversationCwd,
      effectiveCwd: resolvedConfig.effectiveCwd,
      conversationCwd: resolvedConfig.conversationCwd,
      cwdSource: resolvedConfig.cwdSource,
      conversationId: resolvedConfig.conversationId,
      availableModes: Array.from(meta.validModes),
      availableEfforts: Array.from(meta.validEfforts),
    },
    availableModels: discoveredSettings[providerId]?.availableModels || [],
  };
}

function waitSummary(run) {
  const recentTools = run.events
    .filter((e) => e.kind === 'tool_use')
    .slice(-8)
    .map((e) => `${e.name}: ${e.summary}`);

  return {
    runId: run.id,
    provider: run.provider || 'claude',
    status: run.status,
    liveStatus: run.liveStatus,
    sessionId: run.sessionId,
    model: run.model,
    effort: run.effort,
    permissionMode: run.permissionMode,
    numTurns: run.numTurns,
    elapsedMs: run.status === 'running' ? Date.now() - run.startedAt : run.durationMs,
    modifiedFiles: run.modifiedFiles,
    recentTools,
    error: run.error,
    resultText: run.status === 'running' ? '' : truncateText(run.resultText, 6000),
  };
}

function startProviderTask({ provider, args, convId }) {
  if (!args.prompt || typeof args.prompt !== 'string') {
    return {
      isError: true,
      content: [{ type: 'text', text: 'Missing required argument: prompt' }],
    };
  }
  if (args.cwd && convId) {
    recordConversationCwd(convId, args.cwd);
  }
  // Switching to the engine being launched lets the user watch the live stream immediately.
  saveConfig({ activeProvider: provider });
  const resolvedConfig = resolveConfigForConversation(convId);
  const run = startRun({
    provider,
    prompt: args.prompt,
    title: args.title,
    cwd: args.cwd || resolvedConfig.effectiveCwd,
    resumeSessionId: args.resumeSessionId,
    model: args.model,
    effort: args.effort,
    ultracode: args.ultracode,
    permissionMode: args.permissionMode,
    source: 'antigravity',
  });
  const payload = buildUiPayload(run.id, convId);
  const label = providerMeta(provider).label;
  const waitTool = provider === 'codex' ? 'codex_wait_task' : 'claude_wait_task';
  const effortDesc = `${run.effort}${run.ultracode ? ' + Ultracode' : ''}`;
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

server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
  const name = req.params.name;
  const args = req.params.arguments || {};
  const convId = getRequestConversationId(req, extra);

  // ---------------- Unified entrypoint ----------------
  if (name === 'open_panel') {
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

    const payload = buildUiPayload(selectedId, convId);
    const activeText = payload.activeRun
      ? `当前任务: ${payload.activeRun.title} (${payload.activeRun.status})`
      : '当前无活动任务';
    const label = providerMeta(currentConfig.activeProvider).label;
    return {
      content: [
        {
          type: 'text',
          text: `agy-Claude/Codex 面板已就绪。引擎: ${label} | 模型: ${payload.config.model} | 强度: ${payload.config.effort}${payload.config.ultracode ? ' + Ultracode' : ''} | 权限模式: ${payload.config.permissionMode} | 目录: ${payload.config.effectiveCwd} | ${activeText}`,
        },
      ],
      structuredContent: payload,
    };
  }

  // ---------------- Claude model tools ----------------
  if (name === 'claude_get_config') {
    reloadDiscoveredSettings('claude');
    const data = providerConfigPayload('claude', convId);
    return {
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      structuredContent: data,
    };
  }

  if (name === 'claude_start_task') {
    return startProviderTask({ provider: 'claude', args, convId });
  }

  if (name === 'claude_wait_task' || name === 'codex_wait_task') {
    const runId = args.runId;
    if (!runId || !runs.has(runId)) {
      return {
        isError: true,
        content: [{ type: 'text', text: `未找到任务: ${runId}` }],
      };
    }
    const run = await waitForRun(runId, args.timeoutSec ?? 45);
    const summaryObj = waitSummary(run);
    return {
      content: [{ type: 'text', text: JSON.stringify(summaryObj, null, 2) }],
      structuredContent: summaryObj,
    };
  }

  if (name === 'claude_stop_task' || name === 'codex_stop_task') {
    const res = stopRun(args.runId);
    return {
      content: [{ type: 'text', text: JSON.stringify(res) }],
      structuredContent: res,
    };
  }

  // ---------------- Codex model tools ----------------
  if (name === 'codex_get_config') {
    reloadDiscoveredSettings('codex');
    const data = providerConfigPayload('codex', convId);
    return {
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      structuredContent: data,
    };
  }

  if (name === 'codex_start_task') {
    return startProviderTask({ provider: 'codex', args, convId });
  }

  // ---------------- App-only handlers ----------------
  if (name === 'app_get_state') {
    const resolvedConfig = resolveConfigForConversation(convId);
    const targetId = args.selectedRunId || latestRunId;
    const anyRunning = Array.from(runs.values()).some((r) => r.status === 'running');
    const cwdSame = !args.knownCwd || args.knownCwd === resolvedConfig.effectiveCwd;
    const providerSame = !args.knownProvider || args.knownProvider === currentConfig.activeProvider;
    if (
      typeof args.knownRevision === 'number' &&
      args.knownRevision === globalRevision &&
      !anyRunning &&
      cwdSame &&
      providerSame &&
      (!args.selectedRunId || args.selectedRunId === targetId)
    ) {
      return {
        content: [{ type: 'text', text: 'unchanged' }],
        structuredContent: { unchanged: true, revision: globalRevision },
      };
    }
    const payload = buildUiPayload(args.selectedRunId, convId);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: payload,
    };
  }

  if (name === 'app_save_config') {
    const prevEffective = resolveConfigForConversation(convId).effectiveCwd;
    const prevProvider = currentConfig.activeProvider;
    saveConfig(args);
    const resolvedConfig = resolveConfigForConversation(convId);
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
        revision: globalRevision,
      },
    };
  }

  if (name === 'app_pick_directory') {
    const baseCwd = args.initialDir || resolveConfigForConversation(convId).effectiveCwd;
    try {
      const picked = await pickDirectoryNative(baseCwd);
      if (picked.canceled || !picked.path) {
        return {
          content: [{ type: 'text', text: 'canceled' }],
          structuredContent: { canceled: true },
        };
      }
      const prevEffective = resolveConfigForConversation(convId).effectiveCwd;
      saveConfig({ defaultCwd: picked.path, followConversationCwd: false });
      const resolvedConfig = resolveConfigForConversation(convId);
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

  if (name === 'app_start_run') {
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
      const sourceRun = Array.from(runs.values()).find((r) => r.sessionId === args.resumeSessionId);
      if (sourceRun && isProviderId(sourceRun.provider)) {
        provider = sourceRun.provider;
      }
    }
    if (provider !== currentConfig.activeProvider) {
      saveConfig({ activeProvider: provider });
    }

    const resolvedConfig = resolveConfigForConversation(convId);
    const run = startRun({
      provider,
      prompt: promptStr,
      title: args.title,
      cwd: args.cwd || resolvedConfig.effectiveCwd,
      resumeSessionId: args.resumeSessionId,
      attachments,
      source: 'user',
    });
    const payload = buildUiPayload(run.id, convId);
    return {
      content: [{ type: 'text', text: 'started' }],
      structuredContent: payload,
    };
  }

  if (name === 'app_stop_run') {
    stopRun(args.runId);
    const payload = buildUiPayload(args.runId, convId);
    return {
      content: [{ type: 'text', text: 'stopped' }],
      structuredContent: payload,
    };
  }

  if (name === 'app_delete_run') {
    deleteRun(args.runId);
    const keepId =
      typeof args.keepSelectedRunId === 'string' && runs.has(args.keepSelectedRunId)
        ? args.keepSelectedRunId
        : null;
    const payload = buildUiPayload(keepId, convId);
    return {
      content: [{ type: 'text', text: 'deleted' }],
      structuredContent: payload,
    };
  }

  if (name === 'app_archive_runs') {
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
      const payload = buildUiPayload(keepId, convId);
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
        content: [{ type: 'text', text: err?.message || (archived ? '归档失败' : '取消归档失败') }],
      };
    }
  }

  if (name === 'app_get_plugin_status') {
    const status = getPluginStatus();
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { status },
    };
  }

  if (name === 'app_refresh_plugin') {
    // 1) Always refresh in-process data (models, commands/skills) for both engines.
    reloadDiscoveredSettings();
    workspaceIndexCache.clear();
    const resolvedConfig = resolveConfigForConversation(convId);
    if (resolvedConfig.activeProvider === 'claude') {
      await providerFor('claude')
        .probeCommands(resolvedConfig.effectiveCwd, true)
        .catch(() => null);
    }
    globalRevision += 1;
    // 2) Optionally ask the host to restart this server process.
    const status = getPluginStatus();
    const restart = args.restartServer === false ? { scheduled: false, reason: 'skipped' } : scheduleHostRestart();
    return {
      content: [{ type: 'text', text: restart.scheduled ? 'restarting' : 'reloaded' }],
      structuredContent: { status, restart },
    };
  }

  if (name === 'app_get_ui_html') {
    if (!fs.existsSync(UI_HTML_PATH)) {
      return {
        isError: true,
        content: [{ type: 'text', text: `未找到界面文件: ${UI_HTML_PATH}` }],
      };
    }
    try {
      const html = fs.readFileSync(UI_HTML_PATH, 'utf8');
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: { html, uiMtime: fileMtime(UI_HTML_PATH) },
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: `读取界面文件失败: ${err?.message || err}` }],
      };
    }
  }

  if (name === 'app_reload_models') {
    const providerId = isProviderId(args.provider) ? args.provider : currentConfig.activeProvider;
    reloadDiscoveredSettings(providerId);
    globalRevision += 1;
    const payload = buildUiPayload(null, convId);
    return {
      content: [{ type: 'text', text: 'reloaded' }],
      structuredContent: payload,
    };
  }

  if (name === 'app_list_skills') {
    const providerId = isProviderId(args.provider) ? args.provider : currentConfig.activeProvider;
    const skillsCwd = args.cwd || resolveConfigForConversation(convId).effectiveCwd;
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

  if (name === 'app_list_workspace_files') {
    const res = searchWorkspaceFiles(
      args.cwd || resolveConfigForConversation(convId).effectiveCwd,
      args.query || '',
      Boolean(args.refresh)
    );
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: res,
    };
  }

  if (name === 'app_upload_file') {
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

  if (name === 'app_delete_upload') {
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
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`agy-claude-codex-runner fatal: ${err?.stack || err}\n`);
  process.exit(1);
});
