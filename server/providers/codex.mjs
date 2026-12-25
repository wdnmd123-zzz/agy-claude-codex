// OpenAI Codex provider: CLI discovery, ~/.codex config/catalog reading (never secrets),
// skill/prompt discovery, argument building and JSONL event parsing.
//
// Pure provider logic; the shared run store lives in server/index.mjs and is injected
// through createCodexProvider() so this module has no circular imports.

import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

// Full Codex reasoning effort ladder (matching models_cache.json / ~/.codex/config.toml).
export const CODEX_EFFORT_ORDER = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent',
];
export const CODEX_VALID_EFFORTS = new Set(CODEX_EFFORT_ORDER);
export const CODEX_DEFAULT_EFFORT_IDS = ['low', 'medium', 'high', 'xhigh'];
export const CODEX_VALID_MODES = new Set([
  'workspace-write',
  'approve-for-me',
  'read-only',
  'danger-full-access',
  'bypass',
]);
export const CODEX_DEFAULT_EFFORT = 'high';
export const CODEX_DEFAULT_MODE = 'workspace-write';

export function normalizeCodexEffort(value) {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return raw && CODEX_VALID_EFFORTS.has(raw) ? raw : null;
}

export function isFastServiceTier(value) {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return raw === 'fast' || raw === 'priority';
}

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg']);
const CODEX_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const SENSITIVE_KEY_RE = /(api[_-]?key|token|secret|password|credential|bearer)/i;
const CODEX_DEFAULT_CONTEXT_WINDOW = 272000;

function toPositiveInt(value) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n > 0 ? n : null;
}

function toTokenCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Cheap streaming-only output-token estimate (CJK ~1.5 chars/token, ASCII ~4).
 * The exact `turn.completed` usage replaces it once the turn settles.
 */
function estimateTokens(text) {
  if (typeof text !== 'string' || !text) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (const ch of text) {
    if (ch.codePointAt(0) <= 0x7f) ascii += 1;
    else nonAscii += 1;
  }
  return nonAscii / 1.5 + ascii / 4;
}

function ensureContextUsage(run) {
  if (!run.contextUsage) {
    const meta = run._contextMeta || {};
    run.contextUsage = {
      usedTokens: 0,
      contextWindow: toPositiveInt(meta.contextWindow) || CODEX_DEFAULT_CONTEXT_WINDOW,
      autoCompactWindow: toPositiveInt(meta.autoCompactWindow),
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 0,
      totalOutputTokens: 0,
      tokensPerSec: null,
      rateEstimated: false,
      model: run.model || '',
      updatedAt: Date.now(),
    };
  }
  return run.contextUsage;
}

function resetUsageState(run) {
  const prev = run._usageState;
  run._usageState = {
    turnStartedAt: Date.now(),
    firstDeltaAt: 0,
    firstChunkEstTokens: 0,
    postFirstEstTokens: 0,
    estOutputTokens: 0,
    activeGenMs: 0,
    activeGenItems: new Map(),
    itemLens: new Map(),
    lastRateUpdateAt: 0,
    smoothRate: null,
    estScale: Number.isFinite(prev?.estScale) ? prev.estScale : 1,
    rolloutPath: prev?.rolloutPath || null,
    rolloutOffset: prev?.rolloutOffset || 0,
    rolloutBuf: prev?.rolloutBuf || '',
    rolloutCheckedAt: prev?.rolloutCheckedAt || 0,
    rolloutSearchAt: prev?.rolloutSearchAt || 0,
    hasRolloutUsage: Boolean(prev?.hasRolloutUsage),
  };
  return run._usageState;
}

/**
 * Locate Codex's live rollout JSONL file (`~/.codex/sessions/YYYY/MM/DD/rollout-*-<threadId>.jsonl`)
 * which emits per-API-call `token_count` events with exact `last_token_usage` and `model_context_window`.
 */
function findCodexRolloutFile(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid || /[\\/]/.test(sid)) return null;
  const sessionsRoot = path.join(getCodexHome(), 'sessions');
  if (!isDir(sessionsRoot)) return null;

  const suffix = `-${sid}.jsonl`;
  const scanDayDir = (dirPath) => {
    try {
      const entries = fs.readdirSync(dirPath);
      for (let i = entries.length - 1; i >= 0; i--) {
        if (entries[i].endsWith(suffix)) return path.join(dirPath, entries[i]);
      }
    } catch {
      // ignore unreadable dir
    }
    return null;
  };

  // Fast path: check today's local and UTC date directories first.
  const now = new Date();
  const pad2 = (n) => String(n).padStart(2, '0');
  const fastDirs = new Set([
    path.join(sessionsRoot, String(now.getFullYear()), pad2(now.getMonth() + 1), pad2(now.getDate())),
    path.join(sessionsRoot, String(now.getUTCFullYear()), pad2(now.getUTCMonth() + 1), pad2(now.getUTCDate())),
  ]);
  for (const dir of fastDirs) {
    if (!isDir(dir)) continue;
    const hit = scanDayDir(dir);
    if (hit) return hit;
  }

  // Fallback for resumed sessions from earlier dates: scan newest date dirs first (bounded).
  try {
    let checked = 0;
    const years = fs.readdirSync(sessionsRoot).filter((x) => /^\d{4}$/.test(x)).sort().reverse();
    for (const y of years) {
      const yDir = path.join(sessionsRoot, y);
      const months = fs.readdirSync(yDir).filter((x) => /^\d{2}$/.test(x)).sort().reverse();
      for (const m of months) {
        const mDir = path.join(yDir, m);
        const days = fs.readdirSync(mDir).filter((x) => /^\d{2}$/.test(x)).sort().reverse();
        for (const d of days) {
          const dDir = path.join(mDir, d);
          if (fastDirs.has(dDir)) continue;
          const hit = scanDayDir(dDir);
          if (hit) return hit;
          if (++checked >= 45) return null;
        }
      }
    }
  } catch {
    // ignore scan errors
  }
  return null;
}

/**
 * Incrementally read newly appended lines of Codex's rollout JSONL and apply
 * `token_count.info.last_token_usage` (actual single-request context occupancy)
 * plus `model_context_window` so context usage updates live on every tool call.
 */
function syncCodexRolloutUsage(run, { force = false } = {}) {
  const sid = run?.sessionId;
  if (!sid) return false;
  const us = run._usageState || resetUsageState(run);
  const now = Date.now();
  if (!force && us.rolloutCheckedAt && now - us.rolloutCheckedAt < 350) {
    return false;
  }
  us.rolloutCheckedAt = now;

  if (!us.rolloutPath) {
    if (!force && us.rolloutSearchAt && now - us.rolloutSearchAt < 1500) {
      return false;
    }
    us.rolloutSearchAt = now;
    us.rolloutPath = findCodexRolloutFile(sid);
    if (!us.rolloutPath) return false;
  }

  let size = 0;
  try {
    size = fs.statSync(us.rolloutPath).size;
  } catch {
    return false;
  }
  if (size <= us.rolloutOffset) return false;

  let text = '';
  let fd = null;
  try {
    fd = fs.openSync(us.rolloutPath, 'r');
    const chunks = [];
    let pos = us.rolloutOffset;
    while (pos < size) {
      const toRead = Math.min(size - pos, 262144);
      const buf = Buffer.allocUnsafe(toRead);
      const bytesRead = fs.readSync(fd, buf, 0, toRead, pos);
      if (bytesRead <= 0) break;
      chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
      pos += bytesRead;
    }
    us.rolloutOffset = pos;
    text = Buffer.concat(chunks).toString('utf8');
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }

  if (!text) return false;
  const combined = (us.rolloutBuf || '') + text;
  const lines = combined.split(/\r?\n/);
  us.rolloutBuf = lines.pop() || '';

  let latestInfo = null;
  for (const rawLine of lines) {
    if (!rawLine || !rawLine.includes('"token_count"')) continue;
    try {
      const ev = JSON.parse(rawLine);
      if (
        ev?.type === 'event_msg' &&
        ev?.payload?.type === 'token_count' &&
        ev?.payload?.info?.last_token_usage
      ) {
        latestInfo = ev.payload.info;
      }
    } catch {
      // skip malformed line
    }
  }
  if (!latestInfo) return false;

  const last = latestInfo.last_token_usage;
  const total = latestInfo.total_token_usage;
  const usedTokens = toTokenCount(last.input_tokens);
  if (usedTokens <= 0) return false;

  const cu = ensureContextUsage(run);
  const cacheReadTokens = Math.min(usedTokens, toTokenCount(last.cached_input_tokens));
  const cacheCreationTokens = toTokenCount(last.cache_write_input_tokens);
  const lastOutput = toTokenCount(last.output_tokens);
  const totalOutput = toTokenCount(total?.output_tokens);
  const reportedWindow = toPositiveInt(latestInfo.model_context_window);
  const meta = run._contextMeta || {};

  cu.usedTokens = usedTokens;
  cu.inputTokens = Math.max(0, usedTokens - cacheReadTokens);
  cu.cacheReadTokens = cacheReadTokens;
  cu.cacheCreationTokens = cacheCreationTokens;
  if (lastOutput > 0) cu.outputTokens = lastOutput;
  if (totalOutput > 0) {
    cu.totalOutputTokens = Math.max(cu.totalOutputTokens || 0, totalOutput);
  }
  cu.contextWindow =
    reportedWindow ||
    toPositiveInt(meta.contextWindow) ||
    cu.contextWindow ||
    CODEX_DEFAULT_CONTEXT_WINDOW;
  if (!cu.autoCompactWindow) {
    cu.autoCompactWindow = toPositiveInt(meta.autoCompactWindow);
  }
  if (run.model) cu.model = run.model;
  cu.updatedAt = Date.now();
  us.hasRolloutUsage = true;
  return true;
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function truncateText(text, maxLen = 4000) {
  if (typeof text !== 'string') return '';
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen) + `\n... [已截断，共 ${text.length} 字符]`;
}

function parseFrontmatter(content) {
  const result = {};
  if (typeof content !== 'string') return result;
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return result;
  const lines = match[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    let val = kv[2].trim();
    if (val === '>' || val === '>-' || val === '|' || val === '|-') {
      const chunks = [];
      for (let j = i + 1; j < lines.length; j++) {
        if (/^[ \t]+/.test(lines[j])) {
          chunks.push(lines[j].trim());
          i = j;
        } else if (lines[j].trim() === '') {
          chunks.push('');
          i = j;
        } else {
          break;
        }
      }
      val = chunks.join(val.startsWith('|') ? '\n' : ' ').trim();
    } else if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    result[key] = val;
  }
  return result;
}

function extractFirstHeadingOrParagraph(content) {
  if (typeof content !== 'string') return '';
  const body = content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
  const lines = body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const l of lines) {
    if (l.startsWith('#')) {
      return l.replace(/^#+\s*/, '').trim();
    }
    return l.slice(0, 140);
  }
  return '';
}

function baseName(filePath) {
  if (!filePath) return '';
  const parts = String(filePath).split(/[/\\]/);
  return parts[parts.length - 1] || filePath;
}

// Codex on Windows often wraps commands in PowerShell; show the meaningful command.
function cleanShellCommand(command) {
  let cmd = String(command || '').replace(/\s+/g, ' ').trim();
  const ps = cmd.match(
    /^(?:"[^"]*powershell(?:\.exe)?"|powershell(?:\.exe)?|pwsh(?:\.exe)?)\s+(?:(?:-NoProfile|-NonInteractive|-NoLogo|-ExecutionPolicy\s+\S+)\s+)*(?:-Command|-c)\s+([\s\S]*)$/i
  );
  if (ps) cmd = ps[1].trim();
  const cmdWrap =
    cmd.match(/^cmd(?:\.exe)?\s+\/d\s+\/s\s+\/c\s+([\s\S]*)$/i) ||
    cmd.match(/^cmd(?:\.exe)?\s+\/c\s+([\s\S]*)$/i);
  if (cmdWrap) cmd = cmdWrap[1].trim();
  if ((cmd.startsWith('"') && cmd.endsWith('"')) || (cmd.startsWith("'") && cmd.endsWith("'"))) {
    cmd = cmd.slice(1, -1);
  }
  return cmd;
}

const CODEX_PLATFORM_TARGETS = {
  win32: {
    x64: { triple: 'x86_64-pc-windows-msvc', pkg: '@openai/codex-win32-x64' },
    arm64: { triple: 'aarch64-pc-windows-msvc', pkg: '@openai/codex-win32-arm64' },
  },
  darwin: {
    x64: { triple: 'x86_64-apple-darwin', pkg: '@openai/codex-darwin-x64' },
    arm64: { triple: 'aarch64-apple-darwin', pkg: '@openai/codex-darwin-arm64' },
  },
  linux: {
    x64: { triple: 'x86_64-unknown-linux-musl', pkg: '@openai/codex-linux-x64' },
    arm64: { triple: 'aarch64-unknown-linux-musl', pkg: '@openai/codex-linux-arm64' },
  },
};

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isPnpmOwnedCodexInstall(nodeModulesDir, codexPackageRoot) {
  if (!isFile(path.join(nodeModulesDir, '.modules.yaml'))) return false;
  try {
    return fs.realpathSync(path.join(nodeModulesDir, '@openai', 'codex')) === codexPackageRoot;
  } catch {
    return false;
  }
}

function isVitePlusOwnedCodexInstall(packagesDir, codexPackageRoot) {
  if (path.basename(packagesDir) !== 'packages') return false;
  try {
    const metadata = JSON.parse(
      fs.readFileSync(path.join(packagesDir, '@openai', 'codex.json'), 'utf8')
    );
    if (metadata?.name !== '@openai/codex') return false;
    const installId = metadata.installId || '';
    const installDir = installId.startsWith('#')
      ? path.join(packagesDir, `@openai/codex${installId}`)
      : path.join(packagesDir, '@openai/codex', installId);
    for (const nodeModulesDir of [
      path.join(installDir, 'lib', 'node_modules'),
      path.join(installDir, 'node_modules'),
    ]) {
      const packageRoot = path.join(nodeModulesDir, '@openai', 'codex');
      if (isDir(packageRoot) && safeRealpath(packageRoot) === codexPackageRoot) {
        return true;
      }
    }
  } catch {
    // ignore missing or unreadable ownership metadata
  }
  return false;
}

function detectCodexPackageManager(codexPackageRoot, scriptPath) {
  const entrypointDir = path.dirname(path.resolve(scriptPath));
  for (const startDir of new Set([codexPackageRoot, entrypointDir])) {
    const filesystemRoot = path.parse(startDir).root;
    for (
      let currentDir = startDir;
      currentDir !== filesystemRoot;
      currentDir = path.dirname(currentDir)
    ) {
      if (isVitePlusOwnedCodexInstall(currentDir, codexPackageRoot)) return 'vite-plus';
      if (isPnpmOwnedCodexInstall(path.join(currentDir, 'node_modules'), codexPackageRoot)) {
        return 'pnpm';
      }
    }
    if (isPnpmOwnedCodexInstall(path.join(filesystemRoot, 'node_modules'), codexPackageRoot)) {
      return 'pnpm';
    }
  }

  const normalized = String(scriptPath || '').replace(/\\/g, '/').toLowerCase();
  if (normalized.includes('/.bun/install/global/')) return 'bun';
  return 'npm';
}

// Resolve `@openai/codex/bin/codex.js` directly to its native platform binary (`codex.exe` /
// `codex`). On Windows, `codex.js` re-spawns `codex.exe` without `windowsHide: true`, which
// makes Windows allocate a visible console/Terminal window even though our outer `node.exe`
// was spawned hidden. Launching the native binary directly avoids the flash/popup window while
// preserving the `CODEX_MANAGED_*` env vars `codex.js` would set.
function unwrapCodexNodeWrapper(scriptPath) {
  const realScript = safeRealpath(scriptPath);
  const codexPackageRoot = path.resolve(path.dirname(realScript), '..');

  let pkgJson = null;
  try {
    pkgJson = JSON.parse(
      fs.readFileSync(path.join(codexPackageRoot, 'package.json'), 'utf8')
    );
  } catch {
    // not a codex package wrapper or unreadable package.json
  }
  const isOfficialCodexPkg = pkgJson?.name === '@openai/codex';
  const isCodexPkg = isOfficialCodexPkg || path.basename(realScript).toLowerCase() === 'codex.js';
  if (!isCodexPkg) return null;

  const target = CODEX_PLATFORM_TARGETS[process.platform]?.[process.arch];
  if (!target) return null;

  const vendorRoots = [];
  const pushVendor = (dir) => {
    if (dir && !vendorRoots.includes(dir)) vendorRoots.push(dir);
  };

  try {
    const pkgRequire = createRequire(realScript);
    const platformPkgJson = pkgRequire.resolve(`${target.pkg}/package.json`);
    pushVendor(path.join(path.dirname(platformPkgJson), 'vendor'));
  } catch {
    // fall back to direct node_modules/vendor path probing
  }

  const [scope, pkgName] = target.pkg.split('/');
  pushVendor(path.join(codexPackageRoot, 'node_modules', scope, pkgName, 'vendor'));
  pushVendor(path.join(codexPackageRoot, '..', pkgName, 'vendor'));
  pushVendor(path.join(codexPackageRoot, 'vendor'));

  const binName = process.platform === 'win32' ? 'codex.exe' : 'codex';
  for (const vendorRoot of vendorRoots) {
    const candidates = [
      path.join(vendorRoot, target.triple, 'bin', binName),
      path.join(vendorRoot, target.triple, 'codex', binName),
    ];
    for (const binaryPath of candidates) {
      if (!isFile(binaryPath)) continue;
      const pm = detectCodexPackageManager(codexPackageRoot, scriptPath);
      const pmEnvKey =
        pm === 'bun'
          ? 'CODEX_MANAGED_BY_BUN'
          : pm === 'pnpm'
            ? 'CODEX_MANAGED_BY_PNPM'
            : pm === 'vite-plus'
              ? 'CODEX_MANAGED_BY_VITE_PLUS'
              : 'CODEX_MANAGED_BY_NPM';
      const env = {
        CODEX_MANAGED_PACKAGE_ROOT: codexPackageRoot,
        CODEX_MANAGED_BY_NPM: null,
        CODEX_MANAGED_BY_BUN: null,
        CODEX_MANAGED_BY_PNPM: null,
        CODEX_MANAGED_BY_VITE_PLUS: null,
        [pmEnvKey]: '1',
      };
      const legacyPathDir = path.join(vendorRoot, target.triple, 'path');
      if (isDir(legacyPathDir)) {
        const curPath = process.env.PATH || process.env.Path || '';
        const parts = curPath.split(path.delimiter).filter(Boolean);
        const alreadyInPath = parts.some((p) =>
          process.platform === 'win32'
            ? p.toLowerCase() === legacyPathDir.toLowerCase()
            : p === legacyPathDir
        );
        if (!alreadyInPath) {
          env.PATH = [legacyPathDir, curPath].filter(Boolean).join(path.delimiter);
        }
      }
      return {
        command: binaryPath,
        argsPrefix: [],
        useShell: false,
        env,
        resolvedBinaryPath: binaryPath,
      };
    }
  }
  const expectsPlatformPkg = Boolean(
    isOfficialCodexPkg &&
      pkgJson?.optionalDependencies &&
      Object.prototype.hasOwnProperty.call(pkgJson.optionalDependencies, target.pkg)
  );
  let mentionsPlatformTarget = false;
  if (isOfficialCodexPkg && !expectsPlatformPkg) {
    try {
      const src = fs.readFileSync(realScript, 'utf8');
      mentionsPlatformTarget = src.includes(target.pkg) || src.includes(target.triple);
    } catch {
      // ignore unreadable script
    }
  }
  if (expectsPlatformPkg || mentionsPlatformTarget) {
    return {
      broken: true,
      brokenReason: `Missing optional dependency ${target.pkg}`,
      missingPackage: target.pkg,
      executablePath: realScript,
    };
  }
  return null;
}

function resolveJsTarget(scriptPath, shimDir) {
  const nativeCodex = unwrapCodexNodeWrapper(scriptPath);
  if (nativeCodex) return nativeCodex;
  return { command: resolveNodeForShim(shimDir), argsPrefix: [scriptPath], useShell: false };
}

function resolveNodeForShim(shimDir) {
  if (process.platform === 'win32') {
    const sibling = path.join(shimDir, 'node.exe');
    if (isFile(sibling)) return sibling;
  }
  return process.execPath;
}

// Unwrap Windows npm/pnpm/yarn `.cmd`/`.bat` shims so we can spawn the native `codex.exe`
// (or `node.exe <script.js>` as fallback) directly with `shell: false`. This avoids cmd.exe
// splitting paths containing spaces (e.g. `C:\Program Files\nodejs\codex.cmd`), mangling
// quoted flags like `-c model_reasoning_effort="medium"`, and popping up a console window via
// `@openai/codex/bin/codex.js`'s unhidden inner spawn.
function unwrapWindowsCmdShim(filePath) {
  const dir = path.dirname(filePath);
  const ignoredRuntimeExes = new Set(['node.exe', 'cmd.exe', 'powershell.exe', 'pwsh.exe']);
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    const matches = content.matchAll(/"%(?:~?dp0)%?[\\/]+([^"\r\n]+?\.(?:[cm]?js|exe))"/gi);
    let fallbackExe = null;
    for (const m of matches) {
      const rel = m[1].replace(/[\\/]+/g, path.sep);
      const target = path.resolve(dir, rel);
      if (!isFile(target)) continue;
      const targetExt = path.extname(target).toLowerCase();
      if (targetExt === '.exe') {
        if (!ignoredRuntimeExes.has(path.basename(target).toLowerCase()) && !fallbackExe) {
          fallbackExe = target;
        }
        continue;
      }
      return resolveJsTarget(target, dir);
    }
    if (fallbackExe) {
      return { command: fallbackExe, argsPrefix: [], useShell: false };
    }
  } catch {
    // fall through to conventional sibling lookup
  }

  const conventionalJs = path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  if (isFile(conventionalJs)) {
    return resolveJsTarget(conventionalJs, dir);
  }
  const conventionalExe = path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.exe');
  if (isFile(conventionalExe)) {
    return { command: conventionalExe, argsPrefix: [], useShell: false };
  }
  return null;
}

function executableFor(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (process.platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
    const unwrapped = unwrapWindowsCmdShim(filePath);
    if (unwrapped) return unwrapped;
    return { command: filePath, argsPrefix: [], useShell: true };
  }
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    return resolveJsTarget(filePath, path.dirname(filePath));
  }
  if (!ext) {
    const real = safeRealpath(filePath);
    const realExt = path.extname(real).toLowerCase();
    if (realExt === '.js' || realExt === '.mjs' || realExt === '.cjs') {
      const nativeCodex = unwrapCodexNodeWrapper(real);
      if (nativeCodex) return nativeCodex;
    }
  }
  return { command: filePath, argsPrefix: [], useShell: ext === '.cmd' || ext === '.bat' };
}

function stripPathQuotes(value) {
  return String(value || '')
    .trim()
    .replace(/^"+|"+$/g, '');
}

function codexExecutableFor(filePath, source) {
  const exec = executableFor(filePath);
  if (exec?.broken) {
    return {
      ...exec,
      found: false,
      broken: true,
      executablePath: filePath,
      source,
    };
  }
  return {
    ...exec,
    found: true,
    executablePath: exec.resolvedBinaryPath || filePath,
    source,
  };
}

function findCodexInPathCandidates() {
  const dirs = String(process.env.PATH || '')
    .split(path.delimiter)
    .map((dir) => stripPathQuotes(dir))
    .filter(Boolean);
  // Omit extensionless `codex` on Windows so a broken `codex.cmd` never falls through
  // to npm's POSIX `#!/bin/sh` shim.
  const names =
    process.platform === 'win32'
      ? ['codex.exe', 'codex.cmd', 'codex.bat']
      : ['codex'];
  const out = [];
  for (const dir of dirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      if (isFile(full)) out.push(full);
    }
  }
  return out;
}

function versionParts(name) {
  const m = String(name).match(/^openai\.chatgpt-(.+)$/i);
  if (!m) return [];
  const version = m[1].split('-')[0];
  return version.split('.').map((n) => {
    const v = parseInt(n, 10);
    return Number.isFinite(v) ? v : 0;
  });
}

function compareVersionsDesc(a, b) {
  const av = versionParts(a);
  const bv = versionParts(b);
  const len = Math.max(av.length, bv.length);
  for (let i = 0; i < len; i++) {
    const diff = (bv[i] || 0) - (av[i] || 0);
    if (diff !== 0) return diff;
  }
  return String(b).localeCompare(String(a));
}

function extensionCodexCandidates(extRoots) {
  const installs = [];
  for (const extRoot of extRoots) {
    let entries;
    try {
      entries = fs.readdirSync(extRoot, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.isDirectory() && /^openai\.chatgpt-/i.test(ent.name)) {
        installs.push({ root: extRoot, name: ent.name });
      }
    }
  }
  // Newest installed extension wins, regardless of which editor owns it.
  installs.sort((a, b) => compareVersionsDesc(a.name, b.name));

  const relPaths =
    process.platform === 'win32'
      ? [
          path.join('bin', 'windows-x86_64', 'codex.exe'),
          path.join('bin', 'windows-aarch64', 'codex.exe'),
        ]
      : process.platform === 'darwin'
      ? [path.join('bin', 'macos-aarch64', 'codex'), path.join('bin', 'macos-x86_64', 'codex')]
      : [path.join('bin', 'linux-x86_64', 'codex'), path.join('bin', 'linux-aarch64', 'codex')];

  const out = [];
  for (const install of installs) {
    for (const rel of relPaths) {
      out.push(path.join(install.root, install.name, rel));
    }
  }
  return out;
}

function readCodexConfigCliPath(codexHome) {
  const configPath = path.join(codexHome, 'config.toml');
  let raw;
  try {
    if (!isFile(configPath)) return null;
    raw = fs.readFileSync(configPath, 'utf8');
  } catch {
    return null;
  }
  const expectedBase = process.platform === 'win32' ? 'codex.exe' : 'codex';
  for (const line of raw.split(/\r?\n/)) {
    const match = line.match(/^\s*CODEX_CLI_PATH\s*=\s*(.+)$/);
    if (!match) continue;
    const val = parseTomlScalar(match[1]);
    if (
      val &&
      path.isAbsolute(val) &&
      path.basename(val).toLowerCase() === expectedBase &&
      isFile(val)
    ) {
      return val;
    }
  }
  return null;
}

function collectBinDirCandidates(binDir, binName) {
  const hits = [];
  const pushIfFile = (file) => {
    try {
      const st = fs.statSync(file);
      if (st.isFile()) hits.push({ file, mtimeMs: st.mtimeMs || 0 });
    } catch {
      // ignore missing/unreadable candidate
    }
  };

  pushIfFile(path.join(binDir, binName));
  try {
    const entries = fs.readdirSync(binDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        pushIfFile(path.join(binDir, entry.name, binName));
      }
    }
  } catch {
    // ignore missing/unreadable bin dir
  }

  hits.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return hits.map((h) => h.file);
}

function desktopCodexCandidates() {
  const out = [];
  const fromConfig = readCodexConfigCliPath(getCodexHome());
  if (fromConfig) out.push(fromConfig);

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    out.push(...collectBinDirCandidates(path.join(localAppData, 'OpenAI', 'Codex', 'bin'), 'codex.exe'));
  } else if (process.platform === 'darwin') {
    out.push('/Applications/Codex.app/Contents/Resources/codex');
    out.push(path.join(os.homedir(), 'Applications', 'Codex.app', 'Contents', 'Resources', 'codex'));
    out.push(
      ...collectBinDirCandidates(
        path.join(os.homedir(), 'Library', 'Application Support', 'OpenAI', 'Codex', 'bin'),
        'codex'
      )
    );
  } else {
    out.push(
      ...collectBinDirCandidates(
        path.join(os.homedir(), '.local', 'share', 'OpenAI', 'Codex', 'bin'),
        'codex'
      )
    );
  }
  return out;
}

function npmGlobalCandidates() {
  const out = [];
  const nodeDir = path.dirname(process.execPath);
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    out.push(path.join(appData, 'npm', 'codex.cmd'));
    out.push(path.join(appData, 'npm', 'codex.exe'));
    out.push(path.join(appData, 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js'));
    out.push(path.join(appData, 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.exe'));
    out.push(path.join(nodeDir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'));
    out.push(path.join(nodeDir, 'node_modules', '@openai', 'codex', 'bin', 'codex.exe'));
    out.push(
      path.join('C:\\Program Files\\nodejs', 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
    );
    out.push(
      path.join('C:\\Program Files\\nodejs', 'node_modules', '@openai', 'codex', 'bin', 'codex.exe')
    );
  } else {
    out.push('/usr/local/bin/codex');
    out.push('/opt/homebrew/bin/codex');
    out.push(path.join(os.homedir(), '.npm-global', 'bin', 'codex'));
    out.push(path.join(os.homedir(), '.local', 'bin', 'codex'));
    out.push(path.join(nodeDir, 'codex'));
  }
  return out;
}

export function findCodexExecutable() {
  const seen = new Set();
  let firstBroken = null;

  const tryCandidate = (filePath, source) => {
    if (!filePath || !isFile(filePath)) return null;
    const real = safeRealpath(filePath);
    const key = process.platform === 'win32' ? real.toLowerCase() : real;
    if (seen.has(key)) return null;
    seen.add(key);

    const resolved = codexExecutableFor(filePath, source);
    if (resolved.broken) {
      if (!firstBroken) firstBroken = resolved;
      return null;
    }
    if (firstBroken) {
      resolved.skippedBroken = firstBroken.executablePath;
    }
    return resolved;
  };

  for (const envName of ['AGY_CODEX_BIN', 'CODEX_BIN']) {
    const raw = process.env[envName];
    if (raw && raw.trim()) {
      const resolved = tryCandidate(path.resolve(stripPathQuotes(raw)), 'env');
      if (resolved) return resolved;
    }
  }

  for (const candidate of findCodexInPathCandidates()) {
    const resolved = tryCandidate(candidate, 'path');
    if (resolved) return resolved;
  }

  for (const candidate of desktopCodexCandidates()) {
    const resolved = tryCandidate(candidate, 'desktop');
    if (resolved) return resolved;
  }

  const extRoots = [
    path.join(os.homedir(), '.vscode', 'extensions'),
    path.join(os.homedir(), '.antigravity', 'extensions'),
    path.join(os.homedir(), '.cursor', 'extensions'),
    path.join(os.homedir(), '.windsurf', 'extensions'),
  ];
  for (const candidate of extensionCodexCandidates(extRoots)) {
    const resolved = tryCandidate(candidate, 'extension');
    if (resolved) return resolved;
  }

  for (const candidate of npmGlobalCandidates()) {
    const resolved = tryCandidate(candidate, 'npm');
    if (resolved) return resolved;
  }

  if (firstBroken) {
    return {
      command: 'codex',
      useShell: process.platform === 'win32',
      found: false,
      executablePath: firstBroken.executablePath || null,
      source: 'broken',
      brokenReason: firstBroken.brokenReason || 'Codex CLI 安装残缺',
      missingPackage: firstBroken.missingPackage || null,
    };
  }

  return {
    command: 'codex',
    useShell: process.platform === 'win32',
    found: false,
    executablePath: null,
    source: 'not-found',
  };
}

function getCodexHome() {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

function parseTomlScalar(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1);
  }
  return value.replace(/\s+#.*$/, '').trim();
}

function readCodexConfigToml(codexHome) {
  const configPath = path.join(codexHome, 'config.toml');
  const out = { found: false, model: '', effort: '', serviceTier: '', catalogPath: '' };
  let raw;
  try {
    if (!isFile(configPath)) return out;
    raw = fs.readFileSync(configPath, 'utf8');
    out.found = true;
  } catch {
    return out;
  }

  // Only the root table matters; root keys must appear before any [table] header.
  let topLevel = true;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('[')) {
      topLevel = false;
      continue;
    }
    if (!topLevel || /^\s/.test(line)) continue;
    const match = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/);
    if (!match) continue;
    const key = match[1];
    if (SENSITIVE_KEY_RE.test(key)) continue;

    if (key === 'model') out.model = parseTomlScalar(match[2]);
    else if (key === 'model_reasoning_effort') out.effort = parseTomlScalar(match[2]);
    else if (key === 'service_tier') out.serviceTier = parseTomlScalar(match[2]);
    else if (key === 'model_catalog_json') out.catalogPath = parseTomlScalar(match[2]);
  }
  return out;
}

function readModelCatalog(codexHome, catalogPath) {
  const candidates = [];
  if (catalogPath) {
    candidates.push(path.isAbsolute(catalogPath) ? catalogPath : path.join(codexHome, catalogPath));
  }
  candidates.push(path.join(codexHome, 'models_cache.json'));

  for (const candidate of candidates) {
    if (!candidate || !isFile(candidate)) continue;
    try {
      const data = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      const list = Array.isArray(data) ? data : Array.isArray(data?.models) ? data.models : null;
      if (list) return list;
    } catch {
      // try next candidate
    }
  }
  return null;
}

function normalizeCatalogEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (entry.visibility === 'hide') return null;
  const model = String(entry.slug || entry.id || entry.model || '').trim();
  if (!model) return null;

  const rawSupported = new Set(
    Array.isArray(entry.supported_reasoning_levels)
      ? entry.supported_reasoning_levels
          .map((level) => normalizeCodexEffort(typeof level === 'string' ? level : level?.effort))
          .filter(Boolean)
      : []
  );
  const supported = CODEX_EFFORT_ORDER.filter((id) => rawSupported.has(id));
  const suggested = normalizeCodexEffort(entry.default_reasoning_level);
  const serviceTiers = Array.isArray(entry.service_tiers) ? entry.service_tiers : [];
  const additionalSpeedTiers = Array.isArray(entry.additional_speed_tiers)
    ? entry.additional_speed_tiers
    : [];
  const supportsFastMode = Boolean(
    serviceTiers.some(
      (tier) =>
        isFastServiceTier(tier?.id) ||
        isFastServiceTier(tier?.name)
    ) ||
      additionalSpeedTiers.some((tier) => isFastServiceTier(tier))
  );

  return {
    model,
    label: String(entry.display_name || entry.slug || model),
    description: typeof entry.description === 'string' ? entry.description : '',
    suggestedEffort: suggested,
    supportedReasoningLevels: supported,
    supportsFastMode,
    contextWindow: Number(entry.context_window || entry.max_context_window) || null,
    autoCompactWindow: Number(entry.auto_compact_token_limit) || null,
  };
}

function fallbackCodexModels() {
  return [
    { model: 'gpt-5.4', label: 'GPT-5.4', description: 'Codex 默认旗舰模型', contextWindow: 272000 },
    { model: 'gpt-5.3-codex', label: 'GPT-5.3 Codex', description: '面向编码优化的模型', contextWindow: 272000 },
    { model: 'gpt-5.2-codex', label: 'GPT-5.2 Codex', description: '稳定的编码模型', contextWindow: 272000 },
    { model: 'o3', label: 'o3', description: 'OpenAI o3 推理模型', contextWindow: 200000 },
  ].map((m) => ({
    ...m,
    suggestedEffort: null,
    supportedReasoningLevels: [],
    supportsFastMode: true,
    autoCompactWindow: null,
  }));
}

export function readCodexUserSettings() {
  const codexHome = getCodexHome();
  const toml = readCodexConfigToml(codexHome);
  const catalog = readModelCatalog(codexHome, toml.catalogPath);

  let availableModels = [];
  if (catalog) {
    for (const entry of catalog) {
      const normalized = normalizeCatalogEntry(entry);
      if (normalized) availableModels.push(normalized);
    }
  }
  if (availableModels.length === 0) {
    availableModels = fallbackCodexModels();
  }

  if (toml.model) {
    const existing = availableModels.find((m) => m.model === toml.model);
    if (!existing) {
      availableModels.unshift({
        model: toml.model,
        label: toml.model,
        description: 'config.toml 中的默认模型',
        suggestedEffort: normalizeCodexEffort(toml.effort),
        supportedReasoningLevels: [],
        supportsFastMode: true,
        contextWindow: null,
        autoCompactWindow: null,
      });
    }
  }

  const defaultModel = toml.model || availableModels[0]?.model || 'gpt-5.4';
  const defaultEntry = availableModels.find((m) => m.model === defaultModel) || availableModels[0];
  const defaultEffort =
    normalizeCodexEffort(toml.effort) ||
    normalizeCodexEffort(defaultEntry?.suggestedEffort) ||
    CODEX_DEFAULT_EFFORT;
  const defaultFastMode = isFastServiceTier(toml.serviceTier);

  return {
    availableModels,
    defaultModel,
    defaultEffort,
    defaultFastMode,
    settingsFound: Boolean(toml.found || catalog),
    codexHome,
  };
}

function useAppServerTransport() {
  return String(process.env.AGY_CODEX_TRANSPORT || '').trim().toLowerCase() !== 'exec';
}

export function createCodexProvider({
  pushEvent,
  bumpRevision,
  schedulePersistRun,
  notifyWaiters,
  writeRunStdin,
  closeRunStdin,
  finishRun,
}) {
  function scanCodexSkillsDir(dirPath, source, seen, out) {
    if (!dirPath || !fs.existsSync(dirPath)) return;
    let entries;
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      const skillDir = path.join(dirPath, ent.name);
      const skillFile = path.join(skillDir, 'SKILL.md');
      if (!fs.existsSync(skillFile)) continue;
      try {
        const content = fs.readFileSync(skillFile, 'utf8');
        const fm = parseFrontmatter(content);
        if (String(fm['user-invocable'] || '').toLowerCase() === 'false') continue;
        const name = (fm.name || ent.name).trim();
        if (!name || seen.has(name)) continue;
        seen.add(name);
        const description = (fm.description || extractFirstHeadingOrParagraph(content) || '').replace(/\s+/g, ' ').trim();
        out.push({
          name,
          command: `$${name}`,
          description: truncateText(description, 160),
          source,
          filePath: skillFile,
        });
      } catch {
        // skip unreadable skill
      }
    }
  }

  function scanCodexPromptsDir(baseDir, source, seen, out, prefix = '') {
    if (!baseDir || !fs.existsSync(baseDir)) return;
    let entries;
    try {
      entries = fs.readdirSync(baseDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(baseDir, ent.name);
      if (ent.isDirectory()) {
        const nextPrefix = prefix ? `${prefix}:${ent.name}` : ent.name;
        scanCodexPromptsDir(full, source, seen, out, nextPrefix);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.md')) {
        const stem = ent.name.slice(0, -3);
        const fallbackName = prefix ? `${prefix}:${stem}` : stem;
        try {
          const content = fs.readFileSync(full, 'utf8');
          const fm = parseFrontmatter(content);
          if (String(fm['user-invocable'] || '').toLowerCase() === 'false') continue;
          const name = (fm.name || fallbackName).trim();
          if (!name || seen.has(name)) continue;
          seen.add(name);
          const description = (fm.description || extractFirstHeadingOrParagraph(content) || '').replace(/\s+/g, ' ').trim();
          out.push({
            name,
            command: `$${name}`,
            description: truncateText(description, 160),
            source,
            filePath: full,
          });
        } catch {
          // skip unreadable prompt
        }
      }
    }
  }

  function discoverSkills(cwd, defaultCwd = '') {
    const effCwd = (cwd && cwd.trim()) || defaultCwd || '';
    const codexHome = getCodexHome();
    const seen = new Set();
    const skills = [];

    if (effCwd && fs.existsSync(effCwd)) {
      scanCodexSkillsDir(path.join(effCwd, '.codex', 'skills'), 'project', seen, skills);
      scanCodexSkillsDir(path.join(effCwd, '.agents', 'skills'), 'project', seen, skills);
      scanCodexPromptsDir(path.join(effCwd, '.codex', 'prompts'), 'project', seen, skills);
    }

    scanCodexSkillsDir(path.join(codexHome, 'skills'), 'user', seen, skills);
    scanCodexSkillsDir(path.join(os.homedir(), '.agents', 'skills'), 'user', seen, skills);
    scanCodexPromptsDir(path.join(codexHome, 'prompts'), 'user', seen, skills);

    scanCodexSkillsDir(path.join(codexHome, 'skills', '.system'), 'system', seen, skills);

    if (!seen.has('clear')) {
      seen.add('clear');
      skills.push({
        name: 'clear',
        command: '/clear',
        description: '清空当前上下文，新建独立会话',
        source: 'builtin',
        action: 'new',
      });
    }

    return skills;
  }

  function resolveRunPath(run, rawPath) {
    const raw = typeof rawPath === 'string' ? rawPath.trim() : '';
    if (!raw) return '';
    return path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(run.cwd || process.cwd(), raw);
  }

  function recordModifiedFile(run, filePath) {
    if (!filePath) return;
    const resolved = resolveRunPath(run, filePath);
    if (!resolved) return;
    if (!run.modifiedFiles.includes(resolved)) {
      run.modifiedFiles.push(resolved);
    }
  }

  function streamEntry(run, id) {
    if (!(run._streamBlocks instanceof Map)) run._streamBlocks = new Map();
    const key = String(id || crypto.randomBytes(4).toString('hex'));
    let entry = run._streamBlocks.get(key);
    if (!entry) {
      entry = {};
      run._streamBlocks.set(key, entry);
    }
    return entry;
  }

  function isNonFatalConfigWarning(text) {
    const t = String(text || '').toLowerCase();
    return t.includes('unrecognized configuration setting') && t.includes('ignor');
  }

  function noteConfigWarning(run, text) {
    if (!(run._configWarnings instanceof Set)) run._configWarnings = new Set();
    const message = String(text || '').trim();
    if (!message || run._configWarnings.has(message)) return false;
    run._configWarnings.add(message);
    pushEvent(run, {
      kind: 'system',
      text: `Codex 配置提示（已忽略，不影响执行）: ${truncateText(message, 320)}`,
    });
    return true;
  }

  function upsertDiagnosticNotice(run, key, text) {
    if (!(run._diagnosticNotices instanceof Map)) run._diagnosticNotices = new Map();
    let entry = run._diagnosticNotices.get(key);
    if (!entry) {
      const ev = pushEvent(run, { kind: 'system', text });
      entry = { ev, count: 1 };
      run._diagnosticNotices.set(key, entry);
      return entry;
    }
    entry.count += 1;
    if (entry.ev.text !== text) {
      entry.ev.text = text;
      bumpRevision(run);
      schedulePersistRun(run);
    }
    return entry;
  }

  function extractReconnectReason(raw) {
    const cleaned = String(raw || '')
      .replace(/^stream disconnected before completion:\s*/i, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned) return '';
    return cleaned.length > 80 ? `${cleaned.slice(0, 79)}…` : cleaned;
  }

  function ensureDiagnosticState(run) {
    if (!run._diagnosticState || typeof run._diagnosticState !== 'object') {
      run._diagnosticState = {
        modelsRefreshCount: 0,
        modelsCacheCount: 0,
        transport: {
          wsFailures: 0,
          retries: 0,
          lastStep: '',
          lastReason: '',
          fellBackToHttps: false,
        },
      };
    }
    return run._diagnosticState;
  }

  function handleNonFatalDiagnostic(run, rawText) {
    const message = String(rawText || '').trim();
    if (!message) return false;

    if (isNonFatalConfigWarning(message)) {
      noteConfigWarning(run, message);
      return true;
    }

    if (/codex_models_manager::manager:\s*failed to refresh available models\b/i.test(message)) {
      const state = ensureDiagnosticState(run);
      state.modelsRefreshCount += 1;
      const text =
        state.modelsRefreshCount > 1
          ? `Codex 后台刷新模型列表超时/失败（继续使用本地缓存，不影响执行 · 共 ${state.modelsRefreshCount} 次）`
          : 'Codex 后台刷新模型列表超时/失败（继续使用本地缓存，不影响执行）';
      upsertDiagnosticNotice(run, 'models_refresh', text);
      return true;
    }

    if (/codex_models_manager::manager:\s*failed to load models cache\b/i.test(message)) {
      const state = ensureDiagnosticState(run);
      state.modelsCacheCount += 1;
      const text =
        state.modelsCacheCount > 1
          ? `Codex 模型缓存读取异常（已自动重新获取，不影响执行 · 共 ${state.modelsCacheCount} 次）`
          : 'Codex 模型缓存读取异常（已自动重新获取，不影响执行）';
      upsertDiagnosticNotice(run, 'models_cache', text);
      return true;
    }

    if (
      /codex_api::endpoint::responses_websocket:\s*failed to connect to Responses WebSocket\b/i.test(
        message
      )
    ) {
      const state = ensureDiagnosticState(run);
      const t = state.transport;
      t.wsFailures += 1;
      if (!t.fellBackToHttps) {
        const text = t.lastStep
          ? `Codex 网络波动：WebSocket 连接失败，正在重连 (${t.lastStep}${t.lastReason ? ` · ${t.lastReason}` : ''})…`
          : `Codex 网络波动：WebSocket 连接失败，正在重试${t.wsFailures > 1 ? `（第 ${t.wsFailures} 次）` : ''}…`;
        upsertDiagnosticNotice(run, 'transport_retry', text);
        if (run.status === 'running') {
          run.liveStatus = '网络波动，正在重连 Codex...';
        }
      }
      return true;
    }

    const reconnectMatch = message.match(
      /^(?:(?:\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+)?(?:WARN|ERROR|INFO)\s+\S+:\s*)?Reconnecting\.\.\.\s*(\d+\/\d+)(?:\s*\((.+)\))?/i
    );
    if (reconnectMatch) {
      const state = ensureDiagnosticState(run);
      const t = state.transport;
      const step = reconnectMatch[1];
      const reason = reconnectMatch[2] ? extractReconnectReason(reconnectMatch[2]) : '';
      t.retries += 1;
      t.lastStep = step;
      if (reason) t.lastReason = reason;
      if (!t.fellBackToHttps) {
        const text = `Codex 网络波动：正在重连 (${step}${reason ? ` · ${reason}` : ''})…`;
        upsertDiagnosticNotice(run, 'transport_retry', text);
        if (run.status === 'running') {
          run.liveStatus = `网络波动，正在重连 Codex (${step})...`;
        }
      }
      return true;
    }

    if (/Falling back from WebSockets to HTTPS transport/i.test(message)) {
      const state = ensureDiagnosticState(run);
      const t = state.transport;
      t.fellBackToHttps = true;
      const attempts = Math.max(t.retries, t.wsFailures);
      const detail = attempts > 0 ? `（重试 ${attempts} 次后切换）` : '';
      const text = `Codex 网络波动：WebSocket 握手不稳定，已自动回退至 HTTPS 传输${detail}`;
      upsertDiagnosticNotice(run, 'transport_retry', text);
      if (run.status === 'running') {
        run.liveStatus = '已自动回退至 HTTPS 传输，继续执行...';
      }
      return true;
    }

    return false;
  }

  function extractMcpOutput(item) {
    const raw = item?.result ?? item?.output ?? item?.error;
    if (raw == null) return '';
    if (typeof raw === 'string') return raw;
    if (Array.isArray(raw?.content)) {
      return raw.content
        .map((part) => (typeof part === 'string' ? part : part?.text || JSON.stringify(part)))
        .join('\n');
    }
    if (typeof raw?.content === 'string') return raw.content;
    try {
      return JSON.stringify(raw, null, 2);
    } catch {
      return String(raw);
    }
  }

  function changeKind(change) {
    const rawKind =
      change?.kind && typeof change.kind === 'object' ? change.kind.type : change?.kind;
    const kind = String(rawKind || change?.type || 'update').toLowerCase();
    if (kind === 'add' || kind === 'create' || kind === 'created') return 'add';
    if (kind === 'delete' || kind === 'remove' || kind === 'deleted') return 'delete';
    return 'update';
  }

  function computeFallbackTps(us, outputTokens, now, explicitStartMs = 0) {
    if (!(outputTokens > 0)) return null;
    if (explicitStartMs > 0 && now - explicitStartMs >= 350) {
      const elapsed = Math.max(0.5, (now - explicitStartMs) / 1000);
      return Math.round((outputTokens / elapsed) * 10) / 10;
    }
    const firstDeltaUsable =
      us.firstDeltaAt > 0 && (now - us.firstDeltaAt >= 1000 || us.postFirstEstTokens > 0);
    const start = firstDeltaUsable ? us.firstDeltaAt : us.turnStartedAt || now;
    const elapsed = Math.max(1.0, (now - start) / 1000);
    return Math.round((outputTokens / elapsed) * 10) / 10;
  }

  function appendCappedOutput(entry, delta, maxKeep = 16384) {
    const prev = typeof entry.rawOutput === 'string' ? entry.rawOutput : '';
    const next = prev + delta;
    entry.rawOutput = next.length > maxKeep ? next.slice(next.length - maxKeep) : next;
    return entry.rawOutput;
  }

  // Track active model generation time per reasoning / agent_message item only
  // (never counting shell/tool execution pauses) and skip first-chunk burst skew.
  function updateStreamingEstimate(run, id, text, completed = false, timing = null) {
    const us = run._usageState || resetUsageState(run);
    const now = Date.now();
    const full = typeof text === 'string' ? text : '';
    const prevLen = us.itemLens.get(id) || 0;
    let span = us.activeGenItems.get(id);
    if (!span) {
      span = {
        startedAt:
          timing && Number(timing.startedAtMs) > 0 ? Number(timing.startedAtMs) : now,
        firstAt: 0,
        lastAt: now,
      };
      us.activeGenItems.set(id, span);
    } else if (timing && Number(timing.startedAtMs) > 0 && span.startedAt > Number(timing.startedAtMs)) {
      span.startedAt = Number(timing.startedAtMs);
    }

    if (full.length > prevLen) {
      const est = estimateTokens(full.slice(prevLen));
      us.itemLens.set(id, full.length);
      if (!span.firstAt) {
        span.firstAt = now;
        if (!us.firstDeltaAt) us.firstDeltaAt = now;
        const endTs =
          timing && Number(timing.completedAtMs) > 0 ? Number(timing.completedAtMs) : now;
        // If Codex delivered the full item on `item.completed`, use its recorded span when valid.
        const itemElapsed = endTs - span.startedAt;
        if (completed && itemElapsed >= 350 && itemElapsed < 600000) {
          us.activeGenMs += itemElapsed;
          us.postFirstEstTokens += est;
        } else {
          us.firstChunkEstTokens += est;
        }
      } else {
        const gap = now - span.lastAt;
        if (gap > 0 && gap < 5000) {
          us.activeGenMs += gap;
        }
        us.postFirstEstTokens += est;
      }
      span.lastAt = now;
      us.estOutputTokens = us.firstChunkEstTokens + us.postFirstEstTokens;
    }

    if (
      us.postFirstEstTokens >= 8 &&
      us.activeGenMs >= 350 &&
      (!us.lastRateUpdateAt || now - us.lastRateUpdateAt >= 250)
    ) {
      const scale = us.estScale || 1;
      const rawTps = (us.postFirstEstTokens * scale) / (us.activeGenMs / 1000);
      if (Number.isFinite(rawTps) && rawTps > 0) {
        const nextTps =
          us.smoothRate !== null ? us.smoothRate * 0.6 + rawTps * 0.4 : rawTps;
        us.smoothRate = nextTps;
        const cu = ensureContextUsage(run);
        cu.tokensPerSec = Math.round(nextTps * 10) / 10;
        cu.rateEstimated = true;
        cu.outputTokens = Math.max(1, Math.round(us.estOutputTokens * scale));
        cu.updatedAt = now;
        us.lastRateUpdateAt = now;
        bumpRevision(run);
      }
    }
  }

  function sendRpc(run, payload) {
    if (typeof writeRunStdin !== 'function') return false;
    return Boolean(writeRunStdin(run, JSON.stringify(payload) + '\n'));
  }

  function resolveServiceTier(fastMode) {
    if (fastMode === true) return 'fast';
    if (fastMode === false) {
      const toml = readCodexConfigToml(getCodexHome());
      if (isFastServiceTier(toml.serviceTier)) return 'default';
    }
    return undefined;
  }

  function resolveThreadAuthParams(permissionMode) {
    switch (permissionMode) {
      case 'read-only':
        return { sandbox: 'read-only', approvalPolicy: 'never' };
      case 'danger-full-access':
      case 'bypass':
        return { sandbox: 'danger-full-access', approvalPolicy: 'never' };
      case 'approve-for-me':
        return {
          sandbox: 'workspace-write',
          approvalPolicy: 'on-request',
          approvalsReviewer: 'auto_review',
        };
      case 'workspace-write':
      default:
        return { sandbox: 'workspace-write', approvalPolicy: 'never' };
    }
  }

  function collectExtraAttachmentDirs(resolvedCwd, attachments) {
    const extraDirs = new Set();
    for (const att of attachments || []) {
      const dir = att.isDir ? att.path : path.dirname(att.path);
      const normDir = path.resolve(dir);
      if (normDir !== resolvedCwd && !normDir.startsWith(resolvedCwd + path.sep)) {
        extraDirs.add(normDir);
      }
    }
    return Array.from(extraDirs);
  }

  function resolveTurnSandboxPolicy(permissionMode, resolvedCwd, attachments) {
    if (permissionMode !== 'workspace-write' && permissionMode !== 'approve-for-me') {
      return undefined;
    }
    const extraDirs = collectExtraAttachmentDirs(resolvedCwd, attachments);
    if (!extraDirs.length) return undefined;
    return {
      type: 'workspaceWrite',
      writableRoots: [resolvedCwd, ...extraDirs],
      networkAccess: false,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    };
  }

  function buildTurnInput(effectivePrompt, attachments) {
    const input = [{ type: 'text', text: String(effectivePrompt ?? ''), text_elements: [] }];
    for (const att of attachments || []) {
      if (isRasterImage(att)) {
        input.push({ type: 'localImage', path: att.path });
      }
    }
    return input;
  }

  function announceCodexSession(run) {
    if (run._appServer?.sessionAnnounced) return;
    if (run._appServer) run._appServer.sessionAnnounced = true;
    pushEvent(run, {
      kind: 'system',
      text: `已启动 Codex 会话${run.sessionId ? ` (${run.sessionId})` : ''} · 目录 ${run.cwd}`,
    });
  }

  function onChildStarted(run, launchCtx) {
    if (!useAppServerTransport() || launchCtx?.useFallback) {
      run._transport = 'exec';
      return false;
    }
    run._transport = 'app-server';
    const st = {
      nextId: 1,
      initialized: false,
      sawStdout: false,
      sessionAnnounced: false,
      threadId: launchCtx.resumeSessionId || null,
      turnId: null,
      launchCtx,
      pendingRequests: new Map(),
      startStderr: [],
      completed: false,
    };
    run._appServer = st;
    run.liveStatus = '正在初始化 Codex 服务...';
    bumpRevision(run);

    const initId = st.nextId++;
    st.pendingRequests.set(initId, 'initialize');
    sendRpc(run, {
      jsonrpc: '2.0',
      id: initId,
      method: 'initialize',
      params: {
        clientInfo: { name: 'agy-claude-codex', version: '1.0.15' },
        capabilities: { experimentalApi: false },
      },
    });
    return true;
  }

  function shouldFallbackToExec(run, exitCode) {
    if (run._transport !== 'app-server') return false;
    const st = run._appServer;
    if (!st || st.initialized) return false;
    if (exitCode === 0) return false;
    const joined = (st.startStderr || []).join('\n');
    if (
      /unrecognized subcommand|unknown (?:sub)?command|unexpected argument|no such subcommand/i.test(
        joined
      )
    ) {
      return true;
    }
    return exitCode === 2 && !st.sawStdout;
  }

  function resetForExecFallback(run) {
    run._transport = 'exec';
    delete run._appServer;
    if (run._streamBlocks instanceof Map) run._streamBlocks.clear();
    run.liveStatus = '已回退至 Codex exec 模式，正在启动...';
    bumpRevision(run);
  }

  function onStopRun(run) {
    const st = run?._appServer;
    if (run?._transport === 'app-server' && st && st.threadId && st.turnId && !st.completed) {
      sendRpc(run, {
        jsonrpc: '2.0',
        id: st.nextId++,
        method: 'turn/interrupt',
        params: { threadId: st.threadId, turnId: st.turnId },
      });
    }
  }

  function buildControlResponse(interaction, decision = {}) {
    const rpcId = interaction?.rpcId ?? interaction?.requestId;
    const method = interaction?.rpcMethod || '';
    const allow = decision?.action === 'allow';
    const isLegacy = method === 'execCommandApproval' || method === 'applyPatchApproval';
    const decisionValue = isLegacy
      ? allow
        ? 'approved'
        : 'denied'
      : allow
      ? 'accept'
      : 'decline';
    return (
      JSON.stringify({
        jsonrpc: '2.0',
        id: rpcId,
        result: { decision: decisionValue },
      }) + '\n'
    );
  }

  function applyAppServerUsage(run, tokenUsage) {
    if (!tokenUsage || typeof tokenUsage !== 'object') return;
    const last = tokenUsage.last || tokenUsage.total;
    if (!last || typeof last !== 'object') return;
    const total = tokenUsage.total || {};
    const us = run._usageState || resetUsageState(run);
    const cu = ensureContextUsage(run);
    const meta = run._contextMeta || {};
    const now = Date.now();

    const usedTokens = toTokenCount(last.inputTokens);
    const cacheReadTokens = Math.min(usedTokens, toTokenCount(last.cachedInputTokens));
    const cacheCreationTokens = toTokenCount(last.cacheWriteInputTokens);
    const lastOutput = toTokenCount(last.outputTokens);
    const totalOutput = toTokenCount(total.outputTokens);
    const reportedWindow = toPositiveInt(tokenUsage.modelContextWindow);

    if (usedTokens > 0) {
      cu.usedTokens = usedTokens;
      cu.inputTokens = Math.max(0, usedTokens - cacheReadTokens);
      cu.cacheReadTokens = cacheReadTokens;
      cu.cacheCreationTokens = cacheCreationTokens;
    }
    if (lastOutput > 0) cu.outputTokens = lastOutput;
    if (totalOutput > 0) {
      cu.totalOutputTokens = Math.max(cu.totalOutputTokens || 0, totalOutput);
    }
    cu.contextWindow =
      reportedWindow ||
      toPositiveInt(meta.contextWindow) ||
      cu.contextWindow ||
      CODEX_DEFAULT_CONTEXT_WINDOW;
    if (!cu.autoCompactWindow) {
      cu.autoCompactWindow = toPositiveInt(meta.autoCompactWindow);
    }
    if (run.model) cu.model = run.model;

    run.usage = {
      input_tokens: toTokenCount(total.inputTokens || last.inputTokens),
      cached_input_tokens: toTokenCount(total.cachedInputTokens || last.cachedInputTokens),
      cache_write_input_tokens: toTokenCount(
        total.cacheWriteInputTokens || last.cacheWriteInputTokens
      ),
      output_tokens: totalOutput || lastOutput,
      reasoning_output_tokens: toTokenCount(
        total.reasoningOutputTokens || last.reasoningOutputTokens
      ),
    };

    if (lastOutput >= 30 && us.estOutputTokens >= 20) {
      const sampleScale = Math.min(2.0, Math.max(0.5, lastOutput / us.estOutputTokens));
      us.estScale = (us.estScale || 1) * 0.7 + sampleScale * 0.3;
    }

    const activeSec = (us.activeGenMs || 0) / 1000;
    let computedTps = null;
    if (lastOutput > 0) {
      if (activeSec >= 0.35 && lastOutput >= 15 && us.postFirstEstTokens > 0) {
        const totalEst = us.estOutputTokens || 0;
        const firstFrac =
          totalEst > 0 ? Math.min(0.85, Math.max(0, us.firstChunkEstTokens / totalEst)) : 0;
        const streamedTokens = lastOutput * (1 - firstFrac);
        if (streamedTokens >= 5) {
          computedTps = Math.round((streamedTokens / activeSec) * 10) / 10;
        }
      } else if (cu.tokensPerSec == null) {
        computedTps = computeFallbackTps(us, lastOutput, now);
      }
    }
    if (computedTps !== null && Number.isFinite(computedTps) && computedTps > 0) {
      cu.tokensPerSec = computedTps;
      cu.rateEstimated = false;
    }
    cu.updatedAt = now;
    us.hasLiveTokenUsage = true;
    bumpRevision(run);
    schedulePersistRun(run);
  }

  function extractReasoningText(item) {
    if (!item || typeof item !== 'object') return '';
    if (Array.isArray(item.summary) && item.summary.some((s) => typeof s === 'string' && s.trim())) {
      return item.summary.filter((s) => typeof s === 'string').join('\n\n').trim();
    }
    if (Array.isArray(item.content) && item.content.some((s) => typeof s === 'string' && s.trim())) {
      return item.content.filter((s) => typeof s === 'string').join('\n\n').trim();
    }
    if (typeof item.text === 'string' && item.text.trim()) {
      return item.text.trim();
    }
    return '';
  }

  function handleAppServerResponse(run, obj) {
    const st = run._appServer;
    if (!st) return;
    const reqKind = st.pendingRequests.get(obj.id);
    st.pendingRequests.delete(obj.id);
    if (!reqKind) return;

    const fail = (fallbackMsg) => {
      const msg = obj.error?.message || fallbackMsg;
      run.isError = true;
      run.error = msg;
      pushEvent(run, { kind: 'stderr', text: truncateText(String(msg), 1200) });
      if (typeof finishRun === 'function') {
        finishRun(run, { status: 'failed', error: msg, closeGraceMs: 1500 });
      }
    };

    if (reqKind === 'initialize') {
      if (obj.error) {
        fail('Codex app-server 初始化失败');
        return;
      }
      st.initialized = true;
      sendRpc(run, { method: 'initialized' });
      const ctx = st.launchCtx;
      const auth = resolveThreadAuthParams(ctx.permissionMode);
      const serviceTier = resolveServiceTier(ctx.fastMode);
      const isResume = Boolean(ctx.resumeSessionId);
      const params = {
        cwd: ctx.resolvedCwd,
        ...auth,
      };
      if (ctx.model && ctx.model !== 'default') params.model = ctx.model;
      if (serviceTier) params.serviceTier = serviceTier;
      if (isResume) {
        params.threadId = ctx.resumeSessionId;
        params.excludeTurns = true;
      }
      const nextId = st.nextId++;
      st.pendingRequests.set(nextId, isResume ? 'thread/resume' : 'thread/start');
      run.liveStatus = isResume ? '正在恢复 Codex 会话...' : '正在创建 Codex 会话...';
      bumpRevision(run);
      sendRpc(run, {
        jsonrpc: '2.0',
        id: nextId,
        method: isResume ? 'thread/resume' : 'thread/start',
        params,
      });
      return;
    }

    if (reqKind === 'thread/start' || reqKind === 'thread/resume') {
      if (obj.error) {
        fail(reqKind === 'thread/resume' ? 'Codex 恢复会话失败' : 'Codex 创建会话失败');
        return;
      }
      const ctx = st.launchCtx;
      const threadId = obj.result?.thread?.id || ctx.resumeSessionId;
      if (threadId) {
        st.threadId = threadId;
        run.sessionId = threadId;
      }
      announceCodexSession(run);
      const auth = resolveThreadAuthParams(ctx.permissionMode);
      const serviceTier = resolveServiceTier(ctx.fastMode);
      const sandboxPolicy = resolveTurnSandboxPolicy(
        ctx.permissionMode,
        ctx.resolvedCwd,
        ctx.attachments
      );
      const params = {
        threadId: st.threadId,
        input: buildTurnInput(ctx.effectivePrompt, ctx.attachments),
        cwd: ctx.resolvedCwd,
        ...auth,
      };
      if (ctx.model && ctx.model !== 'default') params.model = ctx.model;
      if (ctx.effort) params.effort = ctx.effort;
      if (serviceTier) params.serviceTier = serviceTier;
      if (sandboxPolicy) params.sandboxPolicy = sandboxPolicy;
      const nextId = st.nextId++;
      st.pendingRequests.set(nextId, 'turn/start');
      run.liveStatus = '正在发送任务给 Codex...';
      bumpRevision(run);
      sendRpc(run, {
        jsonrpc: '2.0',
        id: nextId,
        method: 'turn/start',
        params,
      });
      return;
    }

    if (reqKind === 'turn/start') {
      if (obj.error) {
        fail('Codex 启动轮次失败');
        return;
      }
      if (obj.result?.turn?.id) {
        st.turnId = obj.result.turn.id;
      }
    }
  }

  function handleAppServerRequest(run, obj) {
    const method = obj.method;
    const params = obj.params && typeof obj.params === 'object' ? obj.params : {};
    const rpcId = obj.id;

    if (
      method === 'item/commandExecution/requestApproval' ||
      method === 'execCommandApproval' ||
      method === 'item/fileChange/requestApproval' ||
      method === 'applyPatchApproval'
    ) {
      const isFile =
        method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval';
      const displayName = isFile ? '文件修改' : 'Shell 命令';
      const interaction = {
        requestId: String(rpcId),
        rpcId,
        rpcMethod: method,
        kind: 'permission',
        toolName: isFile ? 'FileChange' : 'Shell',
        displayName,
        toolUseId: params.itemId || params.callId || '',
        input: params,
        decisionReason: params.reason || '',
        createdAt: Date.now(),
      };
      if (!Array.isArray(run.pendingInteractions)) run.pendingInteractions = [];
      run.pendingInteractions.push(interaction);
      run.liveStatus = `等待权限确认: ${displayName}`;
      bumpRevision(run);
      schedulePersistRun(run);
      notifyWaiters?.(run.id);
      return;
    }

    if (method === 'mcpServer/elicitation/request') {
      sendRpc(run, {
        jsonrpc: '2.0',
        id: rpcId,
        result: { action: 'decline', content: null, _meta: null },
      });
      return;
    }

    if (method === 'item/permissions/requestApproval') {
      sendRpc(run, {
        jsonrpc: '2.0',
        id: rpcId,
        result: { permissions: {}, scope: 'turn' },
      });
      return;
    }

    if (method === 'item/tool/requestUserInput') {
      sendRpc(run, {
        jsonrpc: '2.0',
        id: rpcId,
        result: { answers: {} },
      });
      return;
    }

    sendRpc(run, {
      jsonrpc: '2.0',
      id: rpcId,
      error: { code: -32601, message: `Unsupported client request method: ${method}` },
    });
  }

  function handleAppServerItemEvent(run, item, completed) {
    if (!item || typeof item !== 'object') return;
    const id = String(item.id || '');
    if (!id) return;
    const kind = item.type;
    if (kind === 'userMessage' || kind === 'hookPrompt') return;
    const entry = streamEntry(run, id);
    const timing = {
      startedAtMs: item.startedAtMs || 0,
      completedAtMs: item.completedAtMs || 0,
    };

    if (kind === 'reasoning') {
      const us = run._usageState || resetUsageState(run);
      if (!us.activeGenItems.has(id)) {
        us.activeGenItems.set(id, {
          startedAt: timing.startedAtMs > 0 ? timing.startedAtMs : Date.now(),
          firstAt: 0,
          lastAt: Date.now(),
        });
      }
      const extracted = extractReasoningText(item);
      if (extracted) {
        updateStreamingEstimate(run, id, extracted, completed, timing);
        const ev =
          entry.use ||
          (entry.use = pushEvent(run, { kind: 'thinking', blockKey: id, text: '', done: false }));
        if (extracted.length >= (ev.text || '').length) ev.text = extracted;
        ev.done = completed;
      } else if (entry.use) {
        entry.use.done = completed;
      }
      run.liveStatus = completed
        ? `第 ${run.numTurns || 1} 轮 · 思考完成，继续处理中...`
        : `第 ${run.numTurns || 1} 轮 · 深度思考中...`;
      bumpRevision(run);
      schedulePersistRun(run);
      return;
    }

    if (kind === 'agentMessage') {
      const ev =
        entry.use ||
        (entry.use = pushEvent(run, { kind: 'text', blockKey: id, text: '', done: false }));
      if (completed) {
        if (typeof item.text === 'string' && item.text.length > 0) {
          ev.text = item.text;
        }
        ev.done = true;
        updateStreamingEstimate(run, id, ev.text, true, timing);
        if (ev.text && ev.text.trim()) {
          run.resultText = ev.text.trim();
        }
        run.liveStatus = `第 ${run.numTurns || 1} 轮 · 回复输出完成，继续处理...`;
      } else {
        const us = run._usageState || resetUsageState(run);
        if (!us.activeGenItems.has(id)) {
          us.activeGenItems.set(id, {
            startedAt: timing.startedAtMs > 0 ? timing.startedAtMs : Date.now(),
            firstAt: 0,
            lastAt: Date.now(),
          });
        }
        if (typeof item.text === 'string' && item.text.length > (ev.text || '').length) {
          ev.text = item.text;
          updateStreamingEstimate(run, id, ev.text, false, timing);
        }
        run.liveStatus = `第 ${run.numTurns || 1} 轮 · 输出回复中...`;
      }
      bumpRevision(run);
      schedulePersistRun(run);
      return;
    }

    if (kind === 'commandExecution') {
      const prevCommand = entry.use?.input?.command;
      const command =
        typeof item.command === 'string'
          ? item.command
          : typeof prevCommand === 'string'
          ? prevCommand
          : '';
      const summary = truncateText(cleanShellCommand(command), 160) || 'Shell';
      const ev =
        entry.use ||
        (entry.use = pushEvent(run, {
          kind: 'tool_use',
          blockKey: id,
          toolUseId: id,
          name: 'Shell',
          summary,
          input: { command },
          done: false,
        }));
      ev.input = { command };
      ev.summary = summary;
      ev.done = completed;
      run.liveStatus = completed
        ? 'Shell 执行完毕，模型继续推理中...'
        : `执行 Shell: ${truncateText(summary, 60)}`;

      const output =
        typeof item.aggregatedOutput === 'string'
          ? item.aggregatedOutput
          : typeof entry.rawOutput === 'string'
          ? entry.rawOutput
          : '';
      const hasFailed =
        item.status === 'failed' ||
        item.status === 'declined' ||
        (typeof item.exitCode === 'number' && item.exitCode !== 0);
      if (output || completed) {
        const truncated = truncateText(output, 4000);
        if (!entry.result) {
          entry.result = pushEvent(run, {
            kind: 'tool_result',
            toolUseId: id,
            output: truncated,
            isError: hasFailed,
          });
        } else {
          entry.result.output = truncated;
          entry.result.isError = hasFailed;
        }
      }
      bumpRevision(run);
      schedulePersistRun(run);
      return;
    }

    if (kind === 'fileChange') {
      const prevChanges = entry.use?.input?.changes;
      const changes = Array.isArray(item.changes)
        ? item.changes
        : Array.isArray(prevChanges)
        ? prevChanges
        : [];
      const resolvedChanges = changes.map((change) => ({
        kind: changeKind(change),
        path: resolveRunPath(run, change?.path),
      }));
      const paths = resolvedChanges.map((c) => c.path).filter(Boolean);
      for (const p of paths) recordModifiedFile(run, p);
      const summary = paths.length
        ? truncateText(paths.map((p) => baseName(p)).join(', '), 160)
        : '文件变更';
      const ev =
        entry.use ||
        (entry.use = pushEvent(run, {
          kind: 'tool_use',
          blockKey: id,
          toolUseId: id,
          name: 'FileChange',
          summary,
          input: { changes },
          filePath: paths[0] || null,
          done: false,
        }));
      ev.summary = summary;
      ev.input = { changes };
      ev.filePath = paths[0] || ev.filePath || null;
      ev.done = completed;
      run.liveStatus = completed
        ? '文件修改完成，模型继续推理中...'
        : `修改文件: ${truncateText(summary, 60)}`;

      if (completed) {
        const text =
          resolvedChanges
            .filter((c) => c.path)
            .map((c) => `${c.kind} ${c.path}`)
            .join('\n') ||
          (typeof entry.rawOutput === 'string' ? truncateText(entry.rawOutput, 4000) : '');
        const failed = item.status === 'failed' || item.status === 'declined';
        if (!entry.result) {
          entry.result = pushEvent(run, {
            kind: 'tool_result',
            toolUseId: id,
            output: text || '(无文件变更)',
            isError: failed,
          });
        } else {
          entry.result.output = text || '(无文件变更)';
          entry.result.isError = failed;
        }
      }
      bumpRevision(run);
      schedulePersistRun(run);
      return;
    }

    if (kind === 'mcpToolCall') {
      const toolName = item.server ? `MCP:${item.server}/${item.tool || 'tool'}` : item.tool || 'MCP';
      const prevInput = entry.use?.input;
      const input =
        item.arguments && typeof item.arguments === 'object'
          ? item.arguments
          : prevInput && typeof prevInput === 'object'
          ? prevInput
          : {};
      const summary = truncateText(JSON.stringify(input || {}), 140);
      const ev =
        entry.use ||
        (entry.use = pushEvent(run, {
          kind: 'tool_use',
          blockKey: id,
          toolUseId: id,
          name: toolName,
          summary,
          input,
          done: false,
        }));
      ev.name = toolName;
      ev.input = input;
      ev.summary = summary;
      ev.done = completed;
      run.liveStatus = completed
        ? `${toolName} 执行完毕，模型继续推理中...`
        : `调用 ${toolName}...`;

      if (completed) {
        const output = truncateText(
          item.error?.message ? String(item.error.message) : extractMcpOutput(item),
          4000
        );
        const failed = Boolean(item.error) || item.status === 'failed';
        if (!entry.result) {
          entry.result = pushEvent(run, {
            kind: 'tool_result',
            toolUseId: id,
            output,
            isError: failed,
          });
        } else {
          entry.result.output = output;
          entry.result.isError = failed;
        }
      }
      bumpRevision(run);
      schedulePersistRun(run);
      return;
    }

    if (kind === 'webSearch') {
      const prevQuery = entry.use?.input?.query;
      const query =
        typeof item.query === 'string'
          ? item.query
          : typeof prevQuery === 'string'
          ? prevQuery
          : '';
      const ev =
        entry.use ||
        (entry.use = pushEvent(run, {
          kind: 'tool_use',
          blockKey: id,
          toolUseId: id,
          name: 'WebSearch',
          summary: query,
          input: { query },
          done: false,
        }));
      ev.summary = query;
      ev.input = { query };
      ev.done = completed;
      run.liveStatus = completed
        ? '搜索完成，模型继续推理中...'
        : `联网搜索: ${truncateText(query, 60)}`;
      bumpRevision(run);
      schedulePersistRun(run);
      return;
    }

    if (kind === 'plan') {
      const planText = typeof item.text === 'string' ? item.text : '';
      const ev =
        entry.use ||
        (entry.use = pushEvent(run, {
          kind: 'tool_use',
          blockKey: id,
          toolUseId: id,
          name: 'Plan',
          summary: '更新执行计划',
          input: { text: '' },
          done: false,
        }));
      if (planText) {
        ev.input = { text: planText };
        ev.summary = truncateText(planText.split(/\r?\n/).find((l) => l.trim()) || '更新执行计划', 120);
      }
      ev.done = completed;
      run.liveStatus = completed ? '计划更新完成，继续执行...' : '正在更新执行计划...';
      bumpRevision(run);
      schedulePersistRun(run);
      return;
    }

    if (kind === 'contextCompaction') {
      if (completed) {
        pushEvent(run, { kind: 'system', text: 'Codex 已自动压缩上下文以继续执行' });
        run.liveStatus = '上下文压缩完成，继续推理中...';
      } else {
        run.liveStatus = '正在自动压缩上下文...';
      }
      bumpRevision(run);
      schedulePersistRun(run);
    }
  }

  function handleAppServerMessage(run, obj) {
    if (run._appServer) run._appServer.sawStdout = true;

    // 1. JSON-RPC responses to our requests
    if (obj.id !== undefined && !obj.method) {
      handleAppServerResponse(run, obj);
      return;
    }

    // 2. Server-initiated requests expecting a client response
    if (obj.id !== undefined && typeof obj.method === 'string') {
      handleAppServerRequest(run, obj);
      return;
    }

    const method = obj.method;
    const params = obj.params && typeof obj.params === 'object' ? obj.params : {};
    if (!method) return;

    if (method === 'serverRequest/resolved') {
      const reqId = String(params.requestId ?? '');
      if (reqId && Array.isArray(run.pendingInteractions)) {
        const idx = run.pendingInteractions.findIndex((p) => p.requestId === reqId);
        if (idx >= 0) {
          run.pendingInteractions.splice(idx, 1);
          if (!run.pendingInteractions.length && run.status === 'running') {
            run.liveStatus = '权限请求已处理，继续执行...';
          }
          bumpRevision(run);
          schedulePersistRun(run);
        }
      }
      return;
    }

    if (method === 'mcpServer/startupStatus/updated') {
      const name = params.name || 'MCP';
      if (params.status === 'starting' && !run.numTurns) {
        run.liveStatus = `正在启动 MCP 服务 (${name})...`;
        bumpRevision(run);
      } else if (params.status === 'failed' && params.error) {
        upsertDiagnosticNotice(
          run,
          `mcp_${name}`,
          `MCP 服务 ${name} 启动失败（已忽略，继续执行）: ${truncateText(String(params.error), 200)}`
        );
      }
      return;
    }

    if (method === 'thread/started') {
      const tid = params.thread?.id;
      if (typeof tid === 'string' && tid.trim() && !run.sessionId) {
        run.sessionId = tid.trim();
        if (run._appServer) run._appServer.threadId = run.sessionId;
      }
      announceCodexSession(run);
      return;
    }

    if (method === 'turn/started') {
      run.numTurns = (run.numTurns || 0) + 1;
      if (run._appServer && params.turn?.id) run._appServer.turnId = params.turn.id;
      run.liveStatus = `第 ${run.numTurns} 轮推理中...`;
      resetUsageState(run);
      bumpRevision(run);
      return;
    }

    if (method === 'item/agentMessage/delta') {
      const itemId = String(params.itemId || '');
      const delta = typeof params.delta === 'string' ? params.delta : '';
      if (!itemId || !delta) return;
      const entry = streamEntry(run, itemId);
      const ev =
        entry.use ||
        (entry.use = pushEvent(run, { kind: 'text', blockKey: itemId, text: '', done: false }));
      ev.text = (ev.text || '') + delta;
      updateStreamingEstimate(run, itemId, ev.text, false);
      run.liveStatus = `第 ${run.numTurns || 1} 轮 · 输出回复中...`;
      bumpRevision(run);
      schedulePersistRun(run);
      return;
    }

    if (method === 'item/reasoning/summaryPartAdded') {
      const itemId = String(params.itemId || '');
      if (!itemId) return;
      const entry = streamEntry(run, itemId);
      if (entry.use && entry.use.text && !entry.use.text.endsWith('\n\n')) {
        entry.use.text += '\n\n';
        bumpRevision(run);
      }
      return;
    }

    if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
      const itemId = String(params.itemId || '');
      const delta = typeof params.delta === 'string' ? params.delta : '';
      if (!itemId || !delta) return;
      const entry = streamEntry(run, itemId);
      const ev =
        entry.use ||
        (entry.use = pushEvent(run, { kind: 'thinking', blockKey: itemId, text: '', done: false }));
      ev.text = (ev.text || '') + delta;
      updateStreamingEstimate(run, itemId, ev.text, false);
      run.liveStatus = `第 ${run.numTurns || 1} 轮 · 深度思考中...`;
      bumpRevision(run);
      schedulePersistRun(run);
      return;
    }

    if (method === 'item/commandExecution/outputDelta') {
      const itemId = String(params.itemId || '');
      const delta = typeof params.delta === 'string' ? params.delta : '';
      if (!itemId || !delta) return;
      const entry = streamEntry(run, itemId);
      const combined = appendCappedOutput(entry, delta);
      const truncated = truncateText(combined, 4000);
      if (!entry.result) {
        entry.result = pushEvent(run, {
          kind: 'tool_result',
          toolUseId: itemId,
          output: truncated,
          isError: false,
        });
      } else {
        entry.result.output = truncated;
      }
      bumpRevision(run);
      schedulePersistRun(run);
      return;
    }

    if (method === 'item/fileChange/outputDelta') {
      const itemId = String(params.itemId || '');
      const delta = typeof params.delta === 'string' ? params.delta : '';
      if (!itemId || !delta) return;
      const entry = streamEntry(run, itemId);
      const combined = appendCappedOutput(entry, delta);
      const truncated = truncateText(combined, 4000);
      if (!entry.result) {
        entry.result = pushEvent(run, {
          kind: 'tool_result',
          toolUseId: itemId,
          output: truncated,
          isError: false,
        });
      } else {
        entry.result.output = truncated;
      }
      bumpRevision(run);
      schedulePersistRun(run);
      return;
    }

    if (method === 'item/plan/delta') {
      const itemId = String(params.itemId || '');
      const delta = typeof params.delta === 'string' ? params.delta : '';
      if (!itemId || !delta) return;
      const entry = streamEntry(run, itemId);
      const ev =
        entry.use ||
        (entry.use = pushEvent(run, {
          kind: 'tool_use',
          blockKey: itemId,
          toolUseId: itemId,
          name: 'Plan',
          summary: '正在更新执行计划...',
          input: { text: '' },
          done: false,
        }));
      const nextText = (ev.input?.text || '') + delta;
      ev.input = { text: nextText };
      const firstLine = nextText.split(/\r?\n/).find((l) => l.trim());
      if (firstLine) ev.summary = truncateText(firstLine, 120);
      run.liveStatus = '正在更新执行计划...';
      bumpRevision(run);
      schedulePersistRun(run);
      return;
    }

    if (method === 'turn/plan/updated') {
      const steps = Array.isArray(params.plan) ? params.plan : [];
      const key = `plan_${params.turnId || run.numTurns || 1}`;
      const entry = streamEntry(run, key);
      const doneCount = steps.filter(
        (t) => t && (t.status === 'completed' || t.completed === true || t.done === true)
      ).length;
      const summary = steps.length ? `计划 ${doneCount}/${steps.length} 已完成` : '更新任务计划';
      const ev =
        entry.use ||
        (entry.use = pushEvent(run, {
          kind: 'tool_use',
          blockKey: key,
          toolUseId: key,
          name: 'Plan',
          summary,
          input: { items: steps },
          done: false,
        }));
      ev.summary = summary;
      ev.input = { items: steps };
      bumpRevision(run);
      schedulePersistRun(run);
      return;
    }

    if (method === 'item/mcpToolCall/progress') {
      const msg = typeof params.message === 'string' ? params.message.trim() : '';
      if (msg && run.status === 'running') {
        run.liveStatus = `MCP 进度: ${truncateText(msg, 60)}`;
        bumpRevision(run);
      }
      return;
    }

    if (method === 'item/started' || method === 'item/completed') {
      handleAppServerItemEvent(run, params.item, method === 'item/completed');
      return;
    }

    if (method === 'thread/tokenUsage/updated') {
      applyAppServerUsage(run, params.tokenUsage);
      return;
    }

    if (method === 'thread/compacted') {
      pushEvent(run, { kind: 'system', text: 'Codex 已自动压缩上下文以继续执行' });
      run.liveStatus = '上下文压缩完成，继续推理中...';
      bumpRevision(run);
      schedulePersistRun(run);
      return;
    }

    if (method === 'configWarning') {
      const text = [params.summary, params.details].filter(Boolean).join(' — ');
      if (text) noteConfigWarning(run, text);
      return;
    }

    if (method === 'warning') {
      const text = String(params.message || '').trim();
      if (text && !handleNonFatalDiagnostic(run, text)) {
        upsertDiagnosticNotice(run, 'codex_warning', `Codex 提示: ${truncateText(text, 240)}`);
      }
      return;
    }

    if (method === 'error') {
      const msg = String(params.error?.message || params.message || 'Codex error').trim();
      if (params.willRetry === true) {
        if (!handleNonFatalDiagnostic(run, msg)) {
          upsertDiagnosticNotice(
            run,
            'transport_retry',
            `Codex 网络/服务端波动，正在自动重试：${truncateText(msg, 120)}`
          );
          if (run.status === 'running') {
            run.liveStatus = '网络波动，正在自动重试 Codex...';
          }
        }
        return;
      }
      pushEvent(run, { kind: 'stderr', text: truncateText(msg, 1200) });
      return;
    }

    if (method === 'turn/completed') {
      const st = run._appServer;
      if (st?.completed) return;
      if (st) st.completed = true;
      const turn = params.turn && typeof params.turn === 'object' ? params.turn : {};
      const turnStatus = turn.status || 'completed';

      if (!run.resultText && Array.isArray(turn.items)) {
        for (let i = turn.items.length - 1; i >= 0; i--) {
          const it = turn.items[i];
          if (it && it.type === 'agentMessage' && typeof it.text === 'string' && it.text.trim()) {
            run.resultText = it.text.trim();
            break;
          }
        }
      }

      if (turnStatus === 'failed') {
        const errMsg = turn.error?.message || run.error || 'Codex turn failed';
        run.isError = true;
        run.error = errMsg;
        pushEvent(run, { kind: 'stderr', text: truncateText(String(errMsg), 1200) });
        finishRun?.(run, { status: 'failed', error: errMsg, closeGraceMs: 1500 });
      } else if (turnStatus === 'interrupted') {
        finishRun?.(run, {
          status: 'stopped',
          error: turn.error?.message || null,
          closeGraceMs: 1500,
        });
      } else {
        finishRun?.(run, { status: 'completed', closeGraceMs: 1500 });
      }
    }
  }

  function handleStreamLine(run, line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!obj || typeof obj !== 'object') return;

    if (
      run._transport === 'app-server' ||
      obj.jsonrpc === '2.0' ||
      typeof obj.method === 'string' ||
      obj.id !== undefined
    ) {
      handleAppServerMessage(run, obj);
      return;
    }

    // 1. Thread / turn lifecycle (legacy `codex exec --json`)
    if (obj.type === 'thread.started') {
      if (typeof obj.thread_id === 'string' && obj.thread_id.trim()) {
        run.sessionId = obj.thread_id.trim();
      }
      run.liveStatus = 'Codex 会话已初始化，等待模型响应...';
      pushEvent(run, {
        kind: 'system',
        text: `已启动 Codex 会话${run.sessionId ? ` (${run.sessionId})` : ''} · 目录 ${run.cwd}`,
      });
      return;
    }

    if (obj.type === 'turn.started') {
      run.numTurns = (run.numTurns || 0) + 1;
      run.liveStatus = `第 ${run.numTurns} 轮推理中...`;
      resetUsageState(run);
      bumpRevision(run);
      return;
    }

    if (obj.type === 'turn.completed') {
      // Pull any final per-request `token_count` entries from Codex's rollout log first.
      // Rollout `last_token_usage` reflects the real single-request context window occupancy,
      // whereas `turn.completed.usage` is the cumulative sum across all tool calls in the turn.
      syncCodexRolloutUsage(run, { force: true });
      if (obj.usage && typeof obj.usage === 'object') {
        run.usage = obj.usage;
        const us = run._usageState || resetUsageState(run);
        const now = Date.now();
        const cu = ensureContextUsage(run);
        const outputTokens = toTokenCount(obj.usage.output_tokens);
        const meta = run._contextMeta || {};

        if (!us.hasRolloutUsage) {
          // Fallback when rollout JSONL is unavailable (e.g. unit tests or older CLI):
          // OpenAI Responses / Codex `input_tokens` already includes `cached_input_tokens`.
          const usedTokens = toTokenCount(obj.usage.input_tokens);
          const cachedRaw =
            obj.usage.cached_input_tokens ??
            obj.usage.input_tokens_details?.cached_tokens ??
            obj.usage.prompt_tokens_details?.cached_tokens;
          const cacheReadTokens = Math.min(usedTokens, toTokenCount(cachedRaw));
          cu.usedTokens = usedTokens;
          cu.inputTokens = Math.max(0, usedTokens - cacheReadTokens);
          cu.cacheReadTokens = cacheReadTokens;
          cu.cacheCreationTokens = 0;
          cu.outputTokens = outputTokens;
          cu.contextWindow =
            toPositiveInt(meta.contextWindow) || cu.contextWindow || CODEX_DEFAULT_CONTEXT_WINDOW;
          cu.autoCompactWindow = toPositiveInt(meta.autoCompactWindow);
        } else if (!cu.outputTokens && outputTokens > 0) {
          cu.outputTokens = outputTokens;
        }
        if (run.model) cu.model = run.model;

        if (outputTokens >= 30 && us.estOutputTokens >= 20) {
          const sampleScale = Math.min(2.0, Math.max(0.5, outputTokens / us.estOutputTokens));
          us.estScale = (us.estScale || 1) * 0.7 + sampleScale * 0.3;
        }

        let computedTps = null;
        if (outputTokens > 0) {
          const activeSec = (us.activeGenMs || 0) / 1000;
          if (activeSec >= 0.35 && outputTokens >= 15 && us.postFirstEstTokens > 0) {
            const totalEst = us.estOutputTokens || 0;
            const firstFrac =
              totalEst > 0 ? Math.min(0.85, Math.max(0, us.firstChunkEstTokens / totalEst)) : 0;
            const streamedTokens = outputTokens * (1 - firstFrac);
            if (streamedTokens >= 5) {
              computedTps = Math.round((streamedTokens / activeSec) * 10) / 10;
            }
          } else if (cu.tokensPerSec == null) {
            computedTps = computeFallbackTps(us, outputTokens, now);
          }
        }
        if (computedTps !== null && Number.isFinite(computedTps) && computedTps > 0) {
          cu.tokensPerSec = computedTps;
        }
        cu.rateEstimated = false;
        cu.totalOutputTokens = Math.max(
          cu.totalOutputTokens || 0,
          outputTokens
        );
        cu.updatedAt = now;
      }
      run.liveStatus = '本轮结果已返回，继续处理...';
      bumpRevision(run);
      schedulePersistRun(run);
      return;
    }

    if (obj.type === 'turn.failed') {
      run.isError = true;
      run.error = obj.error?.message || 'Codex turn failed';
      run.liveStatus = '本轮执行失败';
      pushEvent(run, { kind: 'stderr', text: run.error });
      return;
    }

    if (obj.type === 'error') {
      const message = obj.message || obj.error?.message || 'Codex error';
      const isFatal =
        obj.fatal === true || obj.level === 'fatal' || /\bfatal\b/i.test(String(message));
      if (!isFatal && handleNonFatalDiagnostic(run, message)) {
        return;
      }
      pushEvent(run, { kind: 'stderr', text: truncateText(String(message), 1200) });
      if (isFatal) {
        run.isError = true;
        run.error = String(message);
      }
      return;
    }

    // 2. Item lifecycle (started / updated / completed) — update in place by item.id
    if (obj.type === 'item.started' || obj.type === 'item.updated' || obj.type === 'item.completed') {
      // Refresh live per-request context usage from Codex's rollout JSONL (throttled ~350ms).
      if (syncCodexRolloutUsage(run)) {
        bumpRevision(run);
        schedulePersistRun(run);
      }
      const item = obj.item;
      if (!item || typeof item !== 'object') return;
      const id = String(item.id || '');
      if (!id) return;
      const entry = streamEntry(run, id);
      const completed = obj.type === 'item.completed';
      const kind = item.type;

      if (kind === 'reasoning') {
        updateStreamingEstimate(run, id, item.text, completed);
        const ev =
          entry.use ||
          (entry.use = pushEvent(run, { kind: 'thinking', blockKey: id, text: '', done: false }));
        ev.text = typeof item.text === 'string' ? item.text : ev.text || '';
        ev.done = completed;
        if (!completed) run.liveStatus = `第 ${run.numTurns} 轮 · 深度思考中...`;
        bumpRevision(run);
        schedulePersistRun(run);
        return;
      }

      if (kind === 'agent_message') {
        updateStreamingEstimate(run, id, item.text, completed);
        const ev =
          entry.use ||
          (entry.use = pushEvent(run, { kind: 'text', blockKey: id, text: '', done: false }));
        ev.text = typeof item.text === 'string' ? item.text : ev.text || '';
        ev.done = completed;
        if (!completed) run.liveStatus = `第 ${run.numTurns} 轮 · 输出回复中...`;
        bumpRevision(run);
        schedulePersistRun(run);
        return;
      }

      if (kind === 'command_execution') {
        const prevCommand = entry.use?.input?.command;
        const command =
          typeof item.command === 'string'
            ? item.command
            : typeof prevCommand === 'string'
            ? prevCommand
            : '';
        const summary = truncateText(cleanShellCommand(command), 160) || 'Shell';
        const ev =
          entry.use ||
          (entry.use = pushEvent(run, {
            kind: 'tool_use',
            blockKey: id,
            toolUseId: id,
            name: 'Shell',
            summary,
            input: { command },
            done: false,
          }));
        ev.input = { command };
        ev.summary = summary;
        ev.done = completed;
        run.liveStatus = completed
          ? 'Shell 执行完毕，模型继续推理中（exec 模式生成期间无增量回显）...'
          : `执行 Shell: ${truncateText(summary, 60)}`;

        const output = typeof item.aggregated_output === 'string' ? item.aggregated_output : '';
        const hasFailed =
          item.status === 'failed' || (typeof item.exit_code === 'number' && item.exit_code !== 0);
        if (output || completed) {
          const truncated = truncateText(output, 4000);
          if (!entry.result) {
            entry.result = pushEvent(run, {
              kind: 'tool_result',
              toolUseId: id,
              output: truncated,
              isError: hasFailed,
            });
          } else {
            entry.result.output = truncated;
            entry.result.isError = hasFailed;
          }
        }
        bumpRevision(run);
        schedulePersistRun(run);
        return;
      }

      if (kind === 'file_change') {
        const prevChanges = entry.use?.input?.changes;
        const changes = Array.isArray(item.changes)
          ? item.changes
          : Array.isArray(prevChanges)
          ? prevChanges
          : [];
        const resolvedChanges = changes.map((change) => ({
          kind: changeKind(change),
          path: resolveRunPath(run, change?.path),
        }));
        const paths = resolvedChanges.map((c) => c.path).filter(Boolean);
        for (const p of paths) recordModifiedFile(run, p);
        const summary = paths.length
          ? truncateText(paths.map((p) => baseName(p)).join(', '), 160)
          : '文件变更';
        const ev =
          entry.use ||
          (entry.use = pushEvent(run, {
            kind: 'tool_use',
            blockKey: id,
            toolUseId: id,
            name: 'FileChange',
            summary,
            input: { changes },
            filePath: paths[0] || null,
            done: false,
          }));
        ev.summary = summary;
        ev.input = { changes };
        ev.filePath = paths[0] || ev.filePath || null;
        ev.done = completed;
        run.liveStatus = completed
          ? '文件修改完成，模型继续推理中...'
          : `修改文件: ${truncateText(summary, 60)}`;

        if (completed) {
          const text = resolvedChanges
            .filter((c) => c.path)
            .map((c) => `${c.kind} ${c.path}`)
            .join('\n');
          if (!entry.result) {
            entry.result = pushEvent(run, {
              kind: 'tool_result',
              toolUseId: id,
              output: text || '(无文件变更)',
              isError: item.status === 'failed',
            });
          } else {
            entry.result.output = text || '(无文件变更)';
            entry.result.isError = item.status === 'failed';
          }
        }
        bumpRevision(run);
        schedulePersistRun(run);
        return;
      }

      if (kind === 'mcp_tool_call') {
        const toolName = item.server ? `MCP:${item.server}/${item.tool || 'tool'}` : item.tool || 'MCP';
        const prevInput = entry.use?.input;
        const input =
          item.arguments && typeof item.arguments === 'object'
            ? item.arguments
            : prevInput && typeof prevInput === 'object'
            ? prevInput
            : {};
        const summary = truncateText(JSON.stringify(input || {}), 140);
        const ev =
          entry.use ||
          (entry.use = pushEvent(run, {
            kind: 'tool_use',
            blockKey: id,
            toolUseId: id,
            name: toolName,
            summary,
            input,
            done: false,
          }));
        ev.name = toolName;
        ev.input = input;
        ev.summary = summary;
        ev.done = completed;
        run.liveStatus = completed
          ? `${toolName} 执行完毕，模型继续推理中...`
          : `调用 ${toolName}...`;

        if (completed) {
          const output = truncateText(extractMcpOutput(item), 4000);
          const failed = Boolean(item.error) || item.status === 'failed';
          if (!entry.result) {
            entry.result = pushEvent(run, {
              kind: 'tool_result',
              toolUseId: id,
              output,
              isError: failed,
            });
          } else {
            entry.result.output = output;
            entry.result.isError = failed;
          }
        }
        bumpRevision(run);
        schedulePersistRun(run);
        return;
      }

      if (kind === 'web_search') {
        const prevQuery = entry.use?.input?.query;
        const query =
          typeof item.query === 'string'
            ? item.query
            : typeof prevQuery === 'string'
            ? prevQuery
            : '';
        const ev =
          entry.use ||
          (entry.use = pushEvent(run, {
            kind: 'tool_use',
            blockKey: id,
            toolUseId: id,
            name: 'WebSearch',
            summary: query,
            input: { query },
            done: false,
          }));
        ev.summary = query;
        ev.input = { query };
        ev.done = completed;
        run.liveStatus = completed
          ? '搜索完成，模型继续推理中...'
          : `联网搜索: ${truncateText(query, 60)}`;
        bumpRevision(run);
        schedulePersistRun(run);
        return;
      }

      if (kind === 'todo_list') {
        const prevItems = entry.use?.input?.items;
        const items = Array.isArray(item.items)
          ? item.items
          : Array.isArray(prevItems)
          ? prevItems
          : [];
        const doneCount = items.filter(
          (t) => t && (t.completed === true || t.done === true || t.status === 'completed')
        ).length;
        const summary = items.length ? `计划 ${doneCount}/${items.length} 已完成` : '更新任务计划';
        const ev =
          entry.use ||
          (entry.use = pushEvent(run, {
            kind: 'tool_use',
            blockKey: id,
            toolUseId: id,
            name: 'Plan',
            summary,
            input: { items },
            done: false,
          }));
        ev.summary = summary;
        ev.input = { items };
        ev.done = completed;
        bumpRevision(run);
        schedulePersistRun(run);
        return;
      }

      if (kind === 'error') {
        const message = item.message || item.text || 'Codex item error';
        if (handleNonFatalDiagnostic(run, message)) {
          return;
        }
        pushEvent(run, { kind: 'stderr', text: truncateText(String(message), 1200) });
        return;
      }

      return;
    }
  }

  function buildExecArgs({
    resolvedCwd,
    model,
    effort,
    fastMode,
    permissionMode,
    resumeSessionId,
    attachments,
  }) {
    const args = resumeSessionId
      ? ['exec', 'resume', '--json', '--skip-git-repo-check']
      : ['exec', '--json', '--skip-git-repo-check', '-C', resolvedCwd];

    if (model && model !== 'default') {
      args.push('-m', model);
    }
    if (effort) {
      args.push('-c', `model_reasoning_effort="${effort}"`);
    }
    if (fastMode === true) {
      args.push('-c', 'service_tier="fast"');
    } else if (fastMode === false) {
      const toml = readCodexConfigToml(getCodexHome());
      if (isFastServiceTier(toml.serviceTier)) {
        args.push('-c', 'service_tier="default"');
      }
    }

    if (resumeSessionId) {
      switch (permissionMode) {
        case 'approve-for-me':
          args.push('-c', 'sandbox_mode="workspace-write"');
          break;
        case 'read-only':
          args.push('-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"');
          break;
        case 'danger-full-access':
          args.push('-c', 'sandbox_mode="danger-full-access"', '-c', 'approval_policy="never"');
          break;
        case 'bypass':
          args.push('--dangerously-bypass-approvals-and-sandbox');
          break;
        case 'workspace-write':
        default:
          args.push('-c', 'sandbox_mode="workspace-write"', '-c', 'approval_policy="never"');
          break;
      }
    } else {
      switch (permissionMode) {
        case 'approve-for-me':
          args.push('--approve-for-me');
          break;
        case 'read-only':
          args.push('-s', 'read-only', '-c', 'approval_policy="never"');
          break;
        case 'danger-full-access':
          args.push('-s', 'danger-full-access', '-c', 'approval_policy="never"');
          break;
        case 'bypass':
          args.push('--dangerously-bypass-approvals-and-sandbox');
          break;
        case 'workspace-write':
        default:
          args.push('-s', 'workspace-write', '-c', 'approval_policy="never"');
          break;
      }

      // `exec resume` does not accept --add-dir; only new tasks can extend the writable set.
      if (permissionMode !== 'read-only') {
        const extraDirs = new Set();
        for (const att of attachments) {
          const dir = att.isDir ? att.path : path.dirname(att.path);
          const normDir = path.resolve(dir);
          if (normDir !== resolvedCwd && !normDir.startsWith(resolvedCwd + path.sep)) {
            extraDirs.add(normDir);
          }
        }
        for (const dir of extraDirs) {
          args.push('--add-dir', dir);
        }
      }
    }

    for (const att of attachments) {
      if (isRasterImage(att)) {
        args.push('-i', att.path);
      }
    }

    if (resumeSessionId) {
      args.push(resumeSessionId, '-');
    } else {
      args.push('-');
    }

    return args;
  }

  function buildArgs(params) {
    if (!useAppServerTransport()) {
      return buildExecArgs(params);
    }
    return ['app-server', '--stdio'];
  }

  // Returns true when the line was consumed (turned into a system note) and should not be stderr.
  function handleStderrLine(run, line) {
    if (run._appServer && !run._appServer.initialized && run._appServer.startStderr.length < 20) {
      run._appServer.startStderr.push(String(line || ''));
    }
    if (handleNonFatalDiagnostic(run, line)) {
      return true;
    }
    pushEvent(run, { kind: 'stderr', text: truncateText(line, 1200) });
    return false;
  }

  return {
    id: 'codex',
    label: 'Codex',
    findExecutable: findCodexExecutable,
    readUserSettings: readCodexUserSettings,
    discoverSkills,
    buildArgs,
    buildFallbackArgs: buildExecArgs,
    onChildStarted,
    shouldFallbackToExec,
    resetForExecFallback,
    onStopRun,
    buildControlResponse,
    handleStreamLine,
    handleStderrLine,
    defaultEffort: CODEX_DEFAULT_EFFORT,
    defaultPermissionMode: CODEX_DEFAULT_MODE,
  };
}

export function isRasterImage(att) {
  return Boolean(att && att.isImage && CODEX_IMAGE_EXTS.has(path.extname(att.path).toLowerCase()));
}

// Kept for parity with the original standalone plugin.
export { IMAGE_EXTS as CODEX_IMAGE_EXTS_SET };
