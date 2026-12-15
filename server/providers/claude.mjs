// Claude Code provider: CLI discovery, ~/.claude/settings.json reading (never secrets),
// skill/command discovery, argument building and stream-json parsing.
//
// Everything here is pure provider logic; the shared run store lives in server/index.mjs
// and is injected through createClaudeProvider() so this module has no circular imports.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CLAUDE_VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
export const CLAUDE_VALID_MODES = new Set([
  'auto',
  'acceptEdits',
  'plan',
  'manual',
  'dontAsk',
  'bypassPermissions',
]);
export const CLAUDE_DEFAULT_EFFORT = 'high';
export const CLAUDE_DEFAULT_MODE = 'auto';

const CLAUDE_DEFAULT_CONTEXT_WINDOW = 200000;

/** Coerce a settings value into a positive integer token count (else null). */
function toPositiveInt(value) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Resolve the context window for a Claude model id.
 * Explicit suffixes such as `[1m]`, `[2m]` or `[500k]` win, then the
 * CLAUDE_CODE_MAX_CONTEXT_TOKENS setting, then the 200k default.
 */
export function inferClaudeContextWindow(modelId, envMaxContextTokens) {
  const id = String(modelId || '');
  const match = id.match(/\[(\d+(?:\.\d+)?)([mk])\]$/i);
  if (match) {
    const amount = Number(match[1]);
    if (Number.isFinite(amount) && amount > 0) {
      const multiplier = match[2].toLowerCase() === 'm' ? 1000000 : 1000;
      return Math.round(amount * multiplier);
    }
  }
  const envMax = toPositiveInt(envMaxContextTokens);
  if (envMax) return envMax;
  return CLAUDE_DEFAULT_CONTEXT_WINDOW;
}

/**
 * Cheap, provider-agnostic output-token estimate used only while streaming.
 * CJK/non-ASCII text runs ~1.5 chars per token, ASCII ~4 chars per token.
 * The final `message_delta` / `assistant` usage always replaces the estimate.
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

function toTokenCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Create (or reuse) the persisted contextUsage object for a run. */
function ensureContextUsage(run, modelName) {
  if (!run.contextUsage) {
    const meta = run._contextMeta || {};
    const model = modelName || run.model || '';
    run.contextUsage = {
      usedTokens: 0,
      contextWindow:
        toPositiveInt(meta.contextWindow) || inferClaudeContextWindow(model, null),
      autoCompactWindow: toPositiveInt(meta.autoCompactWindow),
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 0,
      totalOutputTokens: 0,
      tokensPerSec: null,
      rateEstimated: false,
      model,
      updatedAt: Date.now(),
    };
  }
  return run.contextUsage;
}

/** Reset the per-turn streaming bookkeeping while preserving session-level calibration. */
function resetUsageState(run) {
  const prev = run._usageState;
  const now = Date.now();
  run._usageState = {
    requestStartedAt: prev?.pendingRequestStartedAt || now,
    pendingRequestStartedAt: 0,
    turnStartedAt: now,
    firstDeltaAt: 0,
    lastDeltaAt: 0,
    firstChunkEstTokens: 0,
    postFirstEstTokens: 0,
    estOutputTokens: 0,
    lastRateUpdateAt: 0,
    smoothRate: null,
    turnFinalized: false,
    // Running calibration factor (real output_tokens / estimated tokens), clamped to [0.5, 2.0].
    estScale: Number.isFinite(prev?.estScale) ? prev.estScale : 1,
  };
  return run._usageState;
}

/**
 * Merge a Claude `usage` object into run.contextUsage.
 * Zero-valued placeholder payloads (emitted on `message_start` and intermediate
 * `assistant` events by OpenAI-compatible gateways such as magpie) never wipe a
 * previously recorded real context occupancy.
 */
function applyClaudeUsage(run, usage) {
  if (!usage || typeof usage !== 'object') return null;
  const input = toTokenCount(usage.input_tokens);
  const cacheRead = toTokenCount(usage.cache_read_input_tokens);
  const cacheCreation = toTokenCount(usage.cache_creation_input_tokens);
  const totalInput = input + cacheCreation + cacheRead;
  const output = toTokenCount(usage.output_tokens);
  if (totalInput === 0 && output === 0) return null;

  const cu = ensureContextUsage(run, usage.model || run.model);
  if (totalInput > 0) {
    cu.inputTokens = input;
    cu.cacheReadTokens = cacheRead;
    cu.cacheCreationTokens = cacheCreation;
    cu.usedTokens = totalInput;
  }
  if (output > 0) {
    cu.outputTokens = output;
  }
  const meta = run._contextMeta || {};
  if (!cu.contextWindow) {
    cu.contextWindow =
      toPositiveInt(meta.contextWindow) || inferClaudeContextWindow(cu.model || run.model, null);
  }
  if (!cu.autoCompactWindow) {
    cu.autoCompactWindow = toPositiveInt(meta.autoCompactWindow);
  }
  if (run.model && !cu.model) cu.model = run.model;
  cu.updatedAt = Date.now();
  return cu;
}

function finalizeTurnRate(run, outputTokens, now) {
  const us = run._usageState;
  const cu = ensureContextUsage(run);

  // Calibrate the estimator scale from turns with substantial streamed output.
  if (us && outputTokens >= 30 && us.estOutputTokens >= 20) {
    const sampleScale = Math.min(2.0, Math.max(0.5, outputTokens / us.estOutputTokens));
    us.estScale = (us.estScale || 1) * 0.7 + sampleScale * 0.3;
  }

  let computedTps = null;
  if (us && outputTokens > 0) {
    // Use `now` if close to the last delta; otherwise stop at `lastDeltaAt` to exclude tail stalls.
    const streamEnd =
      us.lastDeltaAt && now - us.lastDeltaAt < 1000 ? now : us.lastDeltaAt || now;
    const streamSec = us.firstDeltaAt ? (streamEnd - us.firstDeltaAt) / 1000 : 0;

    if (streamSec >= 0.35 && outputTokens >= 15 && us.postFirstEstTokens > 0) {
      // Subtract the pre-buffered first chunk's share of tokens (already generated before
      // `firstDeltaAt` was stamped) so batched/short turns do not inflate 2-3x.
      const totalEst = us.estOutputTokens || 0;
      const firstFrac =
        totalEst > 0 ? Math.min(0.85, Math.max(0, us.firstChunkEstTokens / totalEst)) : 0;
      const streamedTokens = outputTokens * (1 - firstFrac);
      if (streamedTokens >= 5) {
        computedTps = Math.round((streamedTokens / streamSec) * 10) / 10;
      }
    } else if (cu.tokensPerSec == null) {
      // First tiny/single-chunk turn with no prior valid rate: use honest end-to-end throughput
      // instead of dividing by a tiny 50ms single-packet arrival window.
      const reqStart = us.requestStartedAt || us.turnStartedAt || now;
      const reqSec = Math.max(0.25, (now - reqStart) / 1000);
      computedTps = Math.round((outputTokens / reqSec) * 10) / 10;
    }
    // Tiny/single-chunk turns when a valid rate already exists intentionally keep the previous rate.
  }

  if (computedTps !== null && Number.isFinite(computedTps) && computedTps > 0) {
    cu.tokensPerSec = computedTps;
  }
  cu.rateEstimated = false;
  cu.updatedAt = now;
  if (us && !us.turnFinalized) {
    cu.totalOutputTokens = (cu.totalOutputTokens || 0) + outputTokens;
    us.turnFinalized = true;
  }
  return cu;
}

const CLAUDE_PROBE_TTL_MS = 10 * 60 * 1000;
const FALLBACK_BUILTIN_COMMANDS = [
  'clear', 'compact', 'context', 'cost', 'usage', 'init', 'review', 'security-review',
  'model', 'effort', 'config', 'mcp', 'agents', 'rename', 'recap', 'goal', 'insights',
  'simplify', 'debug', 'batch', 'loop', 'verify', 'code-review', 'deep-research',
];
const FALLBACK_TERMINAL_ONLY = ['doctor', 'color', 'focus', 'reload-plugins'];
const BUILTIN_DESCRIPTIONS = {
  clear: '清空当前上下文，新建独立会话',
  compact: '压缩当前会话上下文以节省 token',
  context: '查看当前上下文占用情况',
  cost: '查看本次会话花费',
  usage: '查看用量与额度',
  init: '分析项目并生成 CLAUDE.md',
  review: '审查 Pull Request / 当前改动',
  'security-review': '对当前改动做安全审查',
  'code-review': '对代码改动做深入审查',
  simplify: '审查并精简最近改动的代码',
  debug: '协助排查并调试问题',
  batch: '拆分大型任务并批量并行执行',
  loop: '按间隔循环执行某个提示或命令',
  verify: '验证最近的改动是否正确',
  'deep-research': '深度调研并输出带来源的报告',
  dataviz: '生成数据可视化',
  'update-config': '通过对话修改 Claude Code 配置 (settings.json)',
  'fewer-permission-prompts': '根据历史记录减少权限确认弹窗',
  'claude-api': '构建/调试基于 Claude API 的应用',
  model: '查看或切换模型',
  effort: '查看或调整思考强度',
  config: '查看或修改配置',
  mcp: '管理 MCP 服务器',
  agents: '管理子 Agent',
  'list-agents': '列出可用的子 Agent',
  rename: '重命名当前会话',
  recap: '总结当前会话进展',
  goal: '设定并追踪目标',
  insights: '生成使用洞察报告',
  autocompact: '配置自动压缩上下文',
  'output-style': '切换输出风格',
  fast: '切换 Fast 模式',
  'reload-skills': '重新加载 Skill',
  'auto-mode-setup': '配置 Auto 模式',
  'team-onboarding': '团队上手引导',
  run: '运行工作流/技能',
  'workflow-authoring': '编写工作流',
  'plugin-authoring': '编写 Claude Code 插件',
  'run-skill-generator': '生成可运行的 Skill',
  'workflow-launch-exec': '启动工作流执行',
  heapdump: '导出堆快照用于诊断',
};

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg']);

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

function normCwdKey(cwd) {
  return String(cwd || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function stripPathQuotes(value) {
  return String(value || '')
    .trim()
    .replace(/^"+|"+$/g, '');
}

function claudeUseShell(filePath) {
  if (process.platform !== 'win32') return false;
  const ext = path.extname(filePath).toLowerCase();
  return ext === '.cmd' || ext === '.bat';
}

function claudeExecutableFor(filePath, source) {
  return {
    command: filePath,
    useShell: claudeUseShell(filePath),
    found: true,
    executablePath: filePath,
    source,
  };
}

function findClaudeInPath() {
  const dirs = String(process.env.PATH || '')
    .split(path.delimiter)
    .map((dir) => stripPathQuotes(dir))
    .filter(Boolean);
  const names =
    process.platform === 'win32'
      ? ['claude.exe', 'claude.cmd', 'claude.bat', 'claude']
      : ['claude'];
  for (const dir of dirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      if (isFile(full)) return full;
    }
  }
  return null;
}

export function findClaudeExecutable() {
  // 1) Explicit override via environment variable.
  for (const envName of ['AGY_CLAUDE_BIN', 'CLAUDE_BIN']) {
    const raw = process.env[envName];
    if (raw && raw.trim()) {
      const resolved = path.resolve(stripPathQuotes(raw));
      if (isFile(resolved)) return claudeExecutableFor(resolved, 'env');
    }
  }

  // 2) Native Windows .exe installs (node_modules and per-user locations).
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || '';
    const nativeCandidates = [
      path.join(path.dirname(process.execPath), 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
      'C:\\Program Files\\nodejs\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe',
      path.join(appData, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
      path.join(os.homedir(), '.local', 'bin', 'claude.exe'),
      path.join(appData, 'npm', 'claude.exe'),
    ];
    for (const candidate of nativeCandidates) {
      if (candidate && isFile(candidate)) return claudeExecutableFor(candidate, 'native');
    }
  }

  // 3) PATH scan (prefer .exe before shell shims on Windows).
  const pathHit = findClaudeInPath();
  if (pathHit) return claudeExecutableFor(pathHit, 'path');

  // 4) Common global install locations.
  const globalCandidates =
    process.platform === 'win32'
      ? [
          { file: path.join(process.env.APPDATA || '', 'npm', 'claude.cmd'), source: 'npm' },
          { file: path.join(process.env.APPDATA || '', 'npm', 'claude.bat'), source: 'npm' },
          { file: path.join(os.homedir(), '.local', 'bin', 'claude.cmd'), source: 'native' },
        ]
      : [
          { file: path.join(os.homedir(), '.local', 'bin', 'claude'), source: 'native' },
          { file: '/usr/local/bin/claude', source: 'native' },
          { file: '/opt/homebrew/bin/claude', source: 'native' },
          { file: path.join(os.homedir(), '.npm-global', 'bin', 'claude'), source: 'npm' },
          { file: path.join(path.dirname(process.execPath), 'claude'), source: 'native' },
        ];
  for (const candidate of globalCandidates) {
    if (candidate.file && isFile(candidate.file)) {
      return claudeExecutableFor(candidate.file, candidate.source);
    }
  }

  return {
    command: 'claude',
    useShell: process.platform === 'win32',
    found: false,
    executablePath: null,
    source: 'not-found',
  };
}

export function readClaudeUserSettings() {
  const settingsPath = path.join(os.homedir(), '.claude', 'settings.json');
  const fallbackModels = [
    { model: 'sonnet', label: 'Sonnet (Default)', description: 'Claude Code default model' },
    { model: 'opus', label: 'Opus', description: 'Most capable model alias' },
    { model: 'haiku', label: 'Haiku', description: 'Fast lightweight model alias' },
  ];

  let envMaxContextTokens = null;
  let autoCompactWindow = null;
  // Attach the resolved context window / auto-compact limit to every model entry
  // so core.mjs can pick a model's metadata without re-reading settings per log line.
  const decorateModel = (entry) => ({
    ...entry,
    contextWindow: inferClaudeContextWindow(entry.model, envMaxContextTokens),
    autoCompactWindow,
  });
  const fallbackWithMeta = () => fallbackModels.map(decorateModel);

  try {
    if (!fs.existsSync(settingsPath)) {
      return {
        availableModels: fallbackWithMeta(),
        defaultModel: 'sonnet',
        defaultEffort: CLAUDE_DEFAULT_EFFORT,
        defaultContextWindow: CLAUDE_DEFAULT_CONTEXT_WINDOW,
        autoCompactWindow: null,
        envMaxContextTokens: null,
        settingsFound: false,
      };
    }
    const raw = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    envMaxContextTokens = toPositiveInt(raw.env?.CLAUDE_CODE_MAX_CONTEXT_TOKENS);
    autoCompactWindow = toPositiveInt(raw.autoCompactWindow);
    const modelSettings = raw.modelSettings || {};
    const options = Array.isArray(raw.modelPicker?.options) ? raw.modelPicker.options : [];
    const seen = new Set();
    const availableModels = [];

    const addModel = (modelId, label, description) => {
      if (!modelId || seen.has(modelId)) return;
      seen.add(modelId);
      const baseKey = modelId.replace(/\[[^\]]+\]$/, '');
      const eff = modelSettings[modelId]?.effortLevel || modelSettings[baseKey]?.effortLevel || null;
      availableModels.push(decorateModel({
        model: modelId,
        label: label || modelId,
        description: description || '',
        suggestedEffort: eff,
      }));
    };

    const envDefault =
      raw.env?.ANTHROPIC_DEFAULT_SONNET_MODEL ||
      raw.env?.ANTHROPIC_DEFAULT_OPUS_MODEL ||
      raw.env?.ANTHROPIC_MODEL ||
      '';

    if (envDefault) {
      const match = options.find((o) => o?.model === envDefault);
      addModel(envDefault, match?.label || envDefault, match?.description || 'Default in ~/.claude/settings.json');
    }

    for (const opt of options) {
      if (opt && typeof opt.model === 'string') {
        addModel(opt.model, opt.label, opt.description);
      }
    }

    if (availableModels.length === 0) {
      return {
        availableModels: fallbackWithMeta(),
        defaultModel: raw.model || 'sonnet',
        defaultEffort: raw.effortLevel || CLAUDE_DEFAULT_EFFORT,
        defaultContextWindow: inferClaudeContextWindow(raw.model || 'sonnet', envMaxContextTokens),
        autoCompactWindow,
        envMaxContextTokens,
        settingsFound: true,
      };
    }

    const defaultModel = envDefault || availableModels[0].model;
    const baseKey = defaultModel.replace(/\[[^\]]+\]$/, '');
    const defaultEffort =
      modelSettings[defaultModel]?.effortLevel ||
      modelSettings[baseKey]?.effortLevel ||
      raw.effortLevel ||
      CLAUDE_DEFAULT_EFFORT;

    return {
      availableModels,
      defaultModel,
      defaultEffort,
      defaultContextWindow: inferClaudeContextWindow(defaultModel, envMaxContextTokens),
      autoCompactWindow,
      envMaxContextTokens,
      settingsFound: true,
    };
  } catch {
    return {
      availableModels: fallbackWithMeta(),
      defaultModel: 'sonnet',
      defaultEffort: CLAUDE_DEFAULT_EFFORT,
      defaultContextWindow: CLAUDE_DEFAULT_CONTEXT_WINDOW,
      autoCompactWindow: null,
      envMaxContextTokens: null,
      settingsFound: false,
    };
  }
}

export function createClaudeProvider({
  pushEvent,
  bumpRevision,
  schedulePersistRun,
  onRevision,
  notifyWaiters,
  writeRunStdin,
  closeRunStdin,
}) {
  const claudeReportedCache = new Map(); // normalized cwd -> { ts, commands, skills:Set, terminal }
  let lastReportedClaude = null;
  const claudeProbeInflight = new Map();
  // discoverSkills runs on every UI poll; cache the filesystem/PATH lookup briefly so
  // the "is Claude installed?" gate stays cheap (probeCommands still re-checks fresh).
  const CLAUDE_PRESENCE_TTL_MS = 15 * 1000;
  let claudePresenceCache = { ts: 0, found: false };

  function isClaudeCliPresent() {
    if (Date.now() - claudePresenceCache.ts < CLAUDE_PRESENCE_TTL_MS) {
      return claudePresenceCache.found;
    }
    const found = findClaudeExecutable().found;
    claudePresenceCache = { ts: Date.now(), found };
    return found;
  }

  function scanSkillsDir(dirPath, source, seen, out) {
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
          command: `/${name}`,
          description: truncateText(description, 160),
          source,
          filePath: skillFile,
        });
      } catch {
        // skip unreadable skill
      }
    }
  }

  function scanCommandsDir(baseDir, source, seen, out, prefix = '') {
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
        scanCommandsDir(full, source, seen, out, nextPrefix);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.md')) {
        const stem = ent.name.slice(0, -3);
        const name = prefix ? `${prefix}:${stem}` : stem;
        if (!name || seen.has(name)) continue;
        try {
          const content = fs.readFileSync(full, 'utf8');
          const fm = parseFrontmatter(content);
          if (String(fm['user-invocable'] || '').toLowerCase() === 'false') continue;
          const resolvedName = (fm.name || name).trim();
          if (!resolvedName || seen.has(resolvedName)) continue;
          seen.add(resolvedName);
          const description = (fm.description || extractFirstHeadingOrParagraph(content) || '').replace(/\s+/g, ' ').trim();
          out.push({
            name: resolvedName,
            command: `/${resolvedName}`,
            description: truncateText(description, 160),
            source,
            filePath: full,
          });
        } catch {
          // skip unreadable command
        }
      }
    }
  }

  function scanInstalledClaudePluginSkills(seen, out) {
    const pluginsRoot = path.join(os.homedir(), '.claude', 'plugins');
    const installedFile = path.join(pluginsRoot, 'installed_plugins.json');
    if (!fs.existsSync(installedFile)) return;
    try {
      const data = JSON.parse(fs.readFileSync(installedFile, 'utf8'));
      const pluginMap = data?.plugins && typeof data.plugins === 'object' ? data.plugins : data;
      if (!pluginMap || typeof pluginMap !== 'object') return;
      for (const val of Object.values(pluginMap)) {
        const installs = Array.isArray(val) ? val : [val];
        for (const inst of installs) {
          const installPath = inst?.installPath;
          if (!installPath || !fs.existsSync(installPath)) continue;
          scanSkillsDir(path.join(installPath, 'skills'), 'plugin', seen, out);
          scanCommandsDir(path.join(installPath, 'commands'), 'plugin', seen, out);
        }
      }
    } catch {
      // ignore plugin scan errors
    }
  }

  function getReportedClaude(cwd) {
    return claudeReportedCache.get(normCwdKey(cwd)) || lastReportedClaude || null;
  }

  function recordClaudeInit(obj, cwd) {
    if (!obj || !Array.isArray(obj.slash_commands)) return;
    const entry = {
      ts: Date.now(),
      commands: obj.slash_commands.filter((x) => typeof x === 'string'),
      skills: new Set(Array.isArray(obj.skills) ? obj.skills.filter((x) => typeof x === 'string') : []),
      terminal: Array.isArray(obj.terminal_slash_commands)
        ? obj.terminal_slash_commands.filter((x) => typeof x === 'string')
        : FALLBACK_TERMINAL_ONLY,
    };
    claudeReportedCache.set(normCwdKey(cwd || obj.cwd), entry);
    lastReportedClaude = entry;
    onRevision?.();
  }

  // Spawn `claude -p` just long enough to read its `init` event (emitted before any model
  // request), then kill it. A local slash command is used as stdin so no model call is needed.
  function probeCommands(cwd, force = false) {
    // Never spawn a probe when the CLI is not installed; there is nothing to learn
    // and a missing executable would only produce ENOENT noise.
    if (!findClaudeExecutable().found) return Promise.resolve(null);
    const key = normCwdKey(cwd);
    const cached = claudeReportedCache.get(key);
    if (!force && cached && Date.now() - cached.ts < CLAUDE_PROBE_TTL_MS) return Promise.resolve(cached);
    if (claudeProbeInflight.has(key)) return claudeProbeInflight.get(key);

    const p = new Promise((resolve) => {
      const cli = findClaudeExecutable();
      const workDir = cwd && fs.existsSync(cwd) ? cwd : process.cwd();
      let child;
      let done = false;
      let buf = '';
      const finish = (val) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try {
          if (child) {
            if (process.platform === 'win32' && child.pid) {
              spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
            } else {
              child.kill('SIGTERM');
            }
          }
        } catch {
          // ignore
        }
        resolve(val);
      };
      const timer = setTimeout(() => finish(null), 20000);
      try {
        child = spawn(cli.command, ['-p', '--output-format', 'stream-json', '--verbose'], {
          cwd: workDir,
          stdio: ['pipe', 'pipe', 'ignore'],
          windowsHide: true,
          shell: cli.useShell,
          env: { ...process.env },
        });
      } catch {
        finish(null);
        return;
      }
      child.on('error', () => finish(null));
      child.on('exit', () => finish(null));
      child.stdout.on('data', (d) => {
        buf += d.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          try {
            const obj = JSON.parse(line);
            if (obj.type === 'system' && obj.subtype === 'init') {
              recordClaudeInit(obj, cwd);
              finish(claudeReportedCache.get(key) || lastReportedClaude);
              return;
            }
          } catch {
            // ignore non-JSON lines
          }
        }
      });
      try {
        child.stdin.on('error', () => {});
        child.stdin.end('/context', 'utf8');
      } catch {
        // ignore
      }
    }).finally(() => claudeProbeInflight.delete(key));

    claudeProbeInflight.set(key, p);
    return p;
  }

  function discoverSkills(cwd, defaultCwd = '') {
    const effCwd = (cwd && cwd.trim()) || defaultCwd || '';
    const seen = new Set();
    const skills = [];

    if (effCwd && fs.existsSync(effCwd)) {
      scanSkillsDir(path.join(effCwd, '.claude', 'skills'), 'project', seen, skills);
      scanCommandsDir(path.join(effCwd, '.claude', 'commands'), 'project', seen, skills);
    }

    const userClaudeDir = path.join(os.homedir(), '.claude');
    scanSkillsDir(path.join(userClaudeDir, 'skills'), 'user', seen, skills);
    scanCommandsDir(path.join(userClaudeDir, 'commands'), 'user', seen, skills);
    scanInstalledClaudePluginSkills(seen, skills);

    skills.sort((a, b) => a.name.localeCompare(b.name));

    // Built-in commands / bundled skills: prefer the list Claude Code itself reports in its
    // stream-json `init` event (authoritative, version-aware); fall back to a static list.
    const reported = getReportedClaude(effCwd);
    const builtinNames = reported ? reported.commands : FALLBACK_BUILTIN_COMMANDS;
    const terminalOnly = new Set(reported ? reported.terminal : FALLBACK_TERMINAL_ONLY);
    const builtins = [];
    for (const rawName of builtinNames) {
      const name = String(rawName || '').trim();
      if (!name || name.startsWith('__') || terminalOnly.has(name) || seen.has(name)) continue;
      seen.add(name);
      builtins.push({
        name,
        command: `/${name}`,
        description: BUILTIN_DESCRIPTIONS[name] || (reported?.skills?.has(name) ? 'Claude Code 内置 Skill' : 'Claude Code 内置命令'),
        source: 'builtin',
        ...(name === 'clear' ? { action: 'new', description: BUILTIN_DESCRIPTIONS.clear } : {}),
      });
    }
    builtins.sort((a, b) => a.name.localeCompare(b.name));
    skills.push(...builtins);

    // Refresh Claude's reported list in the background when stale (non-blocking).
    // Skip the probe entirely when the CLI is not installed, so we never spawn a
    // doomed child process (and cmd.exe ENOENT noise) on machines without Claude Code.
    if (!reported || Date.now() - reported.ts > CLAUDE_PROBE_TTL_MS) {
      if (isClaudeCliPresent()) probeCommands(effCwd).catch(() => {});
    }

    return skills;
  }

  function buildArgs({ resolvedCwd, model, effort, ultracode = false, permissionMode, resumeSessionId, attachments = [] }) {
    const args = [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--permission-prompt-tool',
      'stdio',
      '--forward-subagent-text',
      '--permission-mode',
      permissionMode,
    ];
    if (model && model !== 'default') {
      args.push('--model', model);
    }
    if (effort) {
      args.push('--effort', effort);
    }
    if (typeof ultracode === 'boolean') {
      args.push('--settings', JSON.stringify({ ultracode }));
    }
    if (resumeSessionId) {
      args.push('--resume', resumeSessionId);
    }

    // Grant Claude Code access to any attached upload directory or external path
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
    return args;
  }

  function extractToolSummary(name, input) {
    if (!input || typeof input !== 'object') {
      if (name === 'ListAgents') return { summary: '列出子代理', filePath: null };
      if (name === 'EnterPlanMode') return { summary: '进入计划模式', filePath: null };
      return { summary: name, filePath: null };
    }
    const filePath = input.file_path || input.path || input.notebook_path || null;
    if (name === 'Bash' || name === 'PowerShell') {
      const desc = input.description ? `${input.description} — ` : '';
      const cmd = typeof input.command === 'string' ? input.command.replace(/\s+/g, ' ').trim() : '';
      return { summary: truncateText(desc + cmd, 160), filePath: null };
    }
    if (name === 'Read' || name === 'Write' || name === 'Edit' || name === 'MultiEdit' || name === 'NotebookEdit') {
      return { summary: filePath ? String(filePath) : name, filePath: filePath ? String(filePath) : null };
    }
    if (name === 'Glob' || name === 'Grep') {
      const pat = input.pattern || input.query || '';
      const where = input.path ? ` in ${input.path}` : '';
      return { summary: truncateText(`${pat}${where}`, 140), filePath: null };
    }
    if (name === 'Agent' || name === 'Task') {
      const type = input.subagent_type || input.agent_type || input.type || '';
      const desc = input.description || input.title || input.name || '';
      const prompt = typeof input.prompt === 'string' ? input.prompt.replace(/\s+/g, ' ').trim() : '';
      const text = desc || prompt;
      const summary = type && text ? `[${type}] ${text}` : text || type || name;
      return { summary: truncateText(summary, 140), filePath: null };
    }
    if (name === 'Workflow') {
      const meta = input.meta && typeof input.meta === 'object' ? input.meta : {};
      const wfName = meta.name || input.name || input.workflow || '';
      const wfDesc = meta.description || input.description || '';
      const text = wfName && wfDesc ? `${wfName} — ${wfDesc}` : wfName || wfDesc || 'Workflow';
      return { summary: truncateText(text, 140), filePath: null };
    }
    if (name === 'AskUserQuestion') {
      const questions = Array.isArray(input.questions) ? input.questions : [];
      const first = questions[0]?.question || questions[0]?.header || '';
      const suffix = questions.length > 1 ? ` 等 ${questions.length} 个问题` : '';
      return { summary: truncateText(`${first}${suffix}` || '等待用户回答', 140), filePath: null };
    }
    if (name === 'ExitPlanMode') {
      const plan = typeof input.plan === 'string' ? input.plan : typeof input.planText === 'string' ? input.planText : '';
      const firstLine = plan.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
      return { summary: truncateText(firstLine ? `提交计划: ${firstLine}` : '退出计划模式确认', 140), filePath: null };
    }
    if (name === 'EnterPlanMode') {
      return { summary: truncateText(typeof input.reason === 'string' ? input.reason : '进入计划模式', 140), filePath: null };
    }
    if (name === 'SendMessage') {
      const to = input.recipient || input.to || input.agent || input.agentId || '';
      const msg = typeof input.message === 'string' ? input.message.replace(/\s+/g, ' ').trim() : '';
      const text = to && msg ? `→ ${to}: ${msg}` : msg || (to ? `→ ${to}` : '发送消息');
      return { summary: truncateText(text, 140), filePath: null };
    }
    if (name === 'ListAgents') {
      return { summary: '列出子代理', filePath: null };
    }
    return { summary: truncateText(JSON.stringify(input), 140), filePath: filePath ? String(filePath) : null };
  }

  function recordModifiedFile(run, toolName, filePath) {
    if (!filePath) return;
    if (!['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(toolName)) return;
    const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(run.cwd || process.cwd(), filePath);
    if (!run.modifiedFiles.includes(resolved)) {
      run.modifiedFiles.push(resolved);
    }
  }

  // -------------------------------------------------------------------------
  // Subagents (Ultra Agent/Task + Workflow workers) & interactive control
  // -------------------------------------------------------------------------

  function simpleHash(str) {
    let h = 5381;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
      h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    }
    return (h >>> 0).toString(36);
  }

  function parseTimestamp(value) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
    if (typeof value === 'string' && value.trim()) {
      const ms = Date.parse(value);
      if (Number.isFinite(ms) && ms > 0) return ms;
      const n = Number(value);
      if (Number.isFinite(n) && n > 0) return n;
    }
    return null;
  }

  function ensureRunRuntime(run) {
    if (!Array.isArray(run.subagents)) run.subagents = [];
    if (!Array.isArray(run.pendingInteractions)) run.pendingInteractions = [];
    if (!run._subagentRuntime) {
      run._subagentRuntime = {
        streamBlocks: new Map(), // subId -> Map(blockKey -> event)
        watchers: new Map(), // watcher key -> watcher
        seen: new Map(), // subId -> Set(dedupe keys)
      };
    }
    return run._subagentRuntime;
  }

  function getSubSeen(run, subId) {
    const rt = ensureRunRuntime(run);
    let set = rt.seen.get(subId);
    if (!set) {
      set = new Set();
      rt.seen.set(subId, set);
    }
    return set;
  }

  function updateSubagent(run, sub, patch) {
    if (!sub || !patch) return false;
    let changed = false;
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      if (sub[k] !== v) {
        sub[k] = v;
        changed = true;
      }
    }
    if (changed) {
      bumpRevision(run);
      schedulePersistRun(run);
    }
    return changed;
  }

  function ensureSubagent(run, init = {}) {
    ensureRunRuntime(run);
    const kind = init.kind || 'agent';
    const agentId = init.agentId || '';
    const parentToolUseId = init.parentToolUseId || '';
    const workflowId = init.workflowId || '';
    let sub = null;
    if (init.id) sub = run.subagents.find((s) => s.id === init.id) || null;
    if (!sub && agentId) {
      sub =
        run.subagents.find(
          (s) => s.agentId === agentId && (!workflowId || !s.workflowId || s.workflowId === workflowId)
        ) || null;
    }
    if (!sub && parentToolUseId && kind !== 'workflow') {
      sub = run.subagents.find((s) => s.parentToolUseId === parentToolUseId && s.kind === kind) || null;
    }
    if (!sub && parentToolUseId && kind === 'workflow' && !workflowId) {
      sub = run.subagents.find((s) => s.parentToolUseId === parentToolUseId && s.kind === 'workflow') || null;
    }
    if (!sub) {
      let id = init.id || '';
      if (!id) {
        if (kind === 'workflow') {
          id = `wf:${workflowId || parentToolUseId || 'run'}:${agentId || Math.random().toString(36).slice(2, 8)}`;
        } else {
          id = agentId
            ? `agent:${agentId}`
            : `agent:${parentToolUseId || `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`}`;
        }
      }
      const baseId = id;
      let n = 2;
      while (run.subagents.some((s) => s.id === id)) id = `${baseId}#${n++}`;
      sub = {
        id,
        kind,
        parentToolUseId: parentToolUseId || '',
        workflowId: workflowId || null,
        workflowName: init.workflowName || '',
        phase: init.phase || '',
        agentId: agentId || '',
        agentType: init.agentType || (kind === 'workflow' ? 'workflow' : 'agent'),
        title: init.title || '',
        status: init.status || 'running',
        liveStatus: init.liveStatus || '',
        startedAt: init.startedAt || Date.now(),
        finishedAt: init.finishedAt || null,
        events: [],
        resultText: init.resultText || '',
      };
      if (init.outputFile) sub.outputFile = init.outputFile;
      run.subagents.push(sub);
      bumpRevision(run);
      schedulePersistRun(run);
      return sub;
    }

    const patch = {};
    if (init.kind === 'workflow' && sub.kind !== 'workflow') patch.kind = 'workflow';
    if (agentId && !sub.agentId) patch.agentId = agentId;
    if (parentToolUseId && !sub.parentToolUseId) patch.parentToolUseId = parentToolUseId;
    if (workflowId && !sub.workflowId) patch.workflowId = workflowId;
    if (init.workflowName && !sub.workflowName) patch.workflowName = init.workflowName;
    if (init.phase) patch.phase = init.phase;
    if (init.agentType && (!sub.agentType || sub.agentType === 'agent' || sub.agentType === 'workflow')) {
      patch.agentType = init.agentType;
    }
    if (init.title && (!sub.title || init.forceTitle)) patch.title = init.title;
    if (init.outputFile && !sub.outputFile) patch.outputFile = init.outputFile;
    if (init.liveStatus && init.liveStatus !== sub.liveStatus && (init.forceStatus || !sub.liveStatus)) {
      patch.liveStatus = init.liveStatus;
    }
    if (init.status && init.status !== sub.status && (init.forceStatus || sub.status === 'running')) {
      patch.status = init.status;
    }
    if (init.resultText && init.resultText !== sub.resultText) patch.resultText = init.resultText;
    if (init.finishedAt && !sub.finishedAt) patch.finishedAt = init.finishedAt;
    if (init.startedAt && (!sub.startedAt || init.startedAt < sub.startedAt)) {
      patch.startedAt = init.startedAt;
    }
    updateSubagent(run, sub, patch);
    return sub;
  }

  function pushSubagentEvent(run, sub, ev) {
    if (!Array.isArray(sub.events)) sub.events = [];
    const seq = (sub.events.length ? sub.events[sub.events.length - 1].seq : 0) + 1;
    const item = { seq, ts: Date.now(), ...ev };
    sub.events.push(item);
    bumpRevision(run);
    schedulePersistRun(run);
    return item;
  }

  function subagentBlockDedupeKey(msgId, idx, kind, fallback) {
    if (msgId && msgId !== 'msg') return `block:${msgId}:${idx}`;
    return `block:${kind}:${simpleHash(String(fallback || ''))}`;
  }

  function findSubagentEvent(sub, predicate) {
    const events = sub.events || [];
    for (let i = events.length - 1; i >= 0; i--) {
      if (predicate(events[i])) return events[i];
    }
    return null;
  }

  /**
   * Ingest a stream-json / transcript object (stream_event, assistant, user)
   * into a subagent's private event list. Never touches main run.events,
   * run._streamBlocks, run.numTurns or run.contextUsage.
   */
  function ingestSubagentObj(run, sub, obj, sourceTag = '') {
    if (!obj || !sub) return;
    const rt = ensureRunRuntime(run);
    let blocks = rt.streamBlocks.get(sub.id);
    if (!blocks) {
      blocks = new Map();
      rt.streamBlocks.set(sub.id, blocks);
    }
    const seen = getSubSeen(run, sub.id);

    if (obj.type === 'stream_event' && obj.event) {
      const ev = obj.event;
      const msgId = obj.api_message_id || ev.message?.id || 'msg';
      if (ev.type === 'message_start') {
        blocks.clear();
        updateSubagent(run, sub, { liveStatus: '推理中...' });
        return;
      }
      if (ev.type === 'content_block_start' && ev.content_block) {
        const idx = ev.index ?? 0;
        const cb = ev.content_block;
        const key = `${msgId}:${idx}`;
        const dedupe = subagentBlockDedupeKey(msgId, idx, cb.type, cb.type === 'tool_use' ? cb.id : cb.text || cb.thinking || '');
        if (cb.type === 'thinking') {
          const item = pushSubagentEvent(run, sub, {
            kind: 'thinking',
            blockKey: key,
            text: cb.thinking || '',
            done: false,
          });
          blocks.set(key, item);
          seen.add(dedupe);
          updateSubagent(run, sub, { liveStatus: '深度思考中...' });
        } else if (cb.type === 'text') {
          const item = pushSubagentEvent(run, sub, {
            kind: 'text',
            blockKey: key,
            text: cb.text || '',
            done: false,
          });
          blocks.set(key, item);
          seen.add(dedupe);
          updateSubagent(run, sub, { liveStatus: '输出回复中...' });
        } else if (cb.type === 'tool_use') {
          const item = pushSubagentEvent(run, sub, {
            kind: 'tool_use',
            blockKey: key,
            toolUseId: cb.id || key,
            name: cb.name || 'Tool',
            summary: '正在生成参数...',
            inputJson: '',
            input: null,
            filePath: null,
            done: false,
          });
          blocks.set(key, item);
          if (cb.id) seen.add(`tool:${cb.id}`);
          seen.add(dedupe);
          updateSubagent(run, sub, { liveStatus: `准备调用 ${cb.name || 'Tool'}...` });
        }
        return;
      }
      if (ev.type === 'content_block_delta' && ev.delta) {
        const idx = ev.index ?? 0;
        const key = `${msgId}:${idx}`;
        const item = blocks.get(key);
        if (!item) return;
        if (ev.delta.type === 'thinking_delta' && typeof ev.delta.thinking === 'string') {
          item.text += ev.delta.thinking;
          bumpRevision(run);
          schedulePersistRun(run);
        } else if (ev.delta.type === 'text_delta' && typeof ev.delta.text === 'string') {
          item.text += ev.delta.text;
          bumpRevision(run);
          schedulePersistRun(run);
        } else if (ev.delta.type === 'input_json_delta' && typeof ev.delta.partial_json === 'string') {
          item.inputJson = (item.inputJson || '') + ev.delta.partial_json;
          if (item.inputJson.length < 300) {
            item.summary = truncateText(item.inputJson.replace(/\s+/g, ' '), 120);
          }
          bumpRevision(run);
        }
        return;
      }
      if (ev.type === 'content_block_stop') {
        const idx = ev.index ?? 0;
        const key = `${msgId}:${idx}`;
        const item = blocks.get(key);
        if (item) {
          item.done = true;
          if (item.kind === 'tool_use' && item.inputJson) {
            try {
              const parsed = JSON.parse(item.inputJson);
              item.input = parsed;
              const { summary, filePath } = extractToolSummary(item.name, parsed);
              item.summary = summary;
              item.filePath = filePath;
              updateSubagent(run, sub, { liveStatus: `执行 ${item.name}: ${truncateText(summary, 60)}` });
            } catch {
              // assistant event reconciles
            }
            delete item.inputJson;
          }
          bumpRevision(run);
          schedulePersistRun(run);
        }
        return;
      }
      return;
    }

    if (obj.type === 'assistant' && Array.isArray(obj.message?.content)) {
      const msgId = obj.message.id || 'msg';
      obj.message.content.forEach((cb, idx) => {
        if (!cb || typeof cb !== 'object') return;
        const key = `${msgId}:${idx}`;
        const byKey = blocks.get(key);
        if (cb.type === 'thinking') {
          const text = cb.thinking || '';
          if (!text) return;
          const dedupe = subagentBlockDedupeKey(msgId, idx, 'thinking', text);
          const existing =
            byKey?.kind === 'thinking'
              ? byKey
              : findSubagentEvent(sub, (e) => e.kind === 'thinking' && e.blockKey === key);
          if (existing) {
            if (text.length >= (existing.text || '').length) existing.text = text;
            existing.done = true;
            seen.add(dedupe);
            bumpRevision(run);
            schedulePersistRun(run);
            return;
          }
          if (seen.has(dedupe) || seen.has(`block:${key}`)) return;
          seen.add(dedupe);
          seen.add(`block:${key}`);
          pushSubagentEvent(run, sub, { kind: 'thinking', blockKey: key, text, done: true });
          return;
        }
        if (cb.type === 'text') {
          const text = cb.text || '';
          if (!text) return;
          const dedupe = subagentBlockDedupeKey(msgId, idx, 'text', text);
          const existing =
            byKey?.kind === 'text'
              ? byKey
              : findSubagentEvent(sub, (e) => e.kind === 'text' && e.blockKey === key);
          if (existing) {
            if (text.length >= (existing.text || '').length) existing.text = text;
            existing.done = true;
            seen.add(dedupe);
            bumpRevision(run);
            schedulePersistRun(run);
          } else {
            if (seen.has(dedupe) || seen.has(`block:${key}`)) {
              // fall through to resultText update only
            } else {
              seen.add(dedupe);
              seen.add(`block:${key}`);
              pushSubagentEvent(run, sub, { kind: 'text', blockKey: key, text, done: true });
            }
          }
          if (text.trim()) updateSubagent(run, sub, { resultText: truncateText(text, 4000) });
          return;
        }
        if (cb.type === 'tool_use') {
          const { summary, filePath } = extractToolSummary(cb.name, cb.input);
          const toolKey = cb.id ? `tool:${cb.id}` : subagentBlockDedupeKey(msgId, idx, 'tool_use', JSON.stringify(cb.input || {}));
          const existing =
            (cb.id && findSubagentEvent(sub, (e) => e.kind === 'tool_use' && e.toolUseId === cb.id)) ||
            (byKey?.kind === 'tool_use' ? byKey : null) ||
            findSubagentEvent(sub, (e) => e.kind === 'tool_use' && e.blockKey === key);
          if (existing) {
            let changed = false;
            if (cb.id && existing.toolUseId !== cb.id) {
              existing.toolUseId = cb.id;
              changed = true;
            }
            if (cb.name && existing.name !== cb.name) {
              existing.name = cb.name;
              changed = true;
            }
            if (cb.input && existing.input !== cb.input) {
              existing.input = cb.input;
              changed = true;
            }
            if (summary !== existing.summary) {
              existing.summary = summary;
              changed = true;
            }
            if (filePath !== existing.filePath) {
              existing.filePath = filePath;
              changed = true;
            }
            if (!existing.done) {
              existing.done = true;
              changed = true;
            }
            if (existing.inputJson) {
              delete existing.inputJson;
              changed = true;
            }
            seen.add(toolKey);
            if (changed) {
              bumpRevision(run);
              schedulePersistRun(run);
            }
          } else if (!seen.has(toolKey)) {
            seen.add(toolKey);
            pushSubagentEvent(run, sub, {
              kind: 'tool_use',
              blockKey: key,
              toolUseId: cb.id || key,
              name: cb.name || 'Tool',
              input: cb.input,
              summary,
              filePath,
              done: true,
            });
          }
          updateSubagent(run, sub, { liveStatus: `执行 ${cb.name || 'Tool'}: ${truncateText(summary, 60)}` });
          return;
        }
      });
      return;
    }

    if (obj.type === 'user' && Array.isArray(obj.message?.content)) {
      for (const cb of obj.message.content) {
        if (!cb || typeof cb !== 'object') continue;
        if (cb.type === 'tool_result') {
          const out = extractToolResultText(cb.content);
          const toolUseId = cb.tool_use_id || '';
          const dedupe = `tool_result:${toolUseId || simpleHash(out)}`;
          if (seen.has(dedupe)) continue;
          seen.add(dedupe);
          pushSubagentEvent(run, sub, {
            kind: 'tool_result',
            toolUseId,
            isError: Boolean(cb.is_error),
            output: truncateText(out, 4000),
          });
          updateSubagent(run, sub, { liveStatus: '已获取工具结果，继续推理...' });
        }
      }
      return;
    }
  }

  function extractToolResultText(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content
        .map((p) => (typeof p === 'string' ? p : p?.text || JSON.stringify(p)))
        .join('\n');
    }
    if (content != null) return JSON.stringify(content);
    return '';
  }

  function handleSubagentStreamLine(run, obj) {
    const agentId = obj.agent_id || obj.agentId || '';
    let sub = null;
    if (agentId) sub = run.subagents.find((s) => s.agentId === agentId) || null;
    if (!sub && obj.parent_tool_use_id) {
      sub =
        run.subagents.find(
          (s) => s.parentToolUseId === obj.parent_tool_use_id && s.kind === 'agent'
        ) || null;
    }
    if (!sub) {
      sub = ensureSubagent(run, {
        kind: 'agent',
        parentToolUseId: obj.parent_tool_use_id || '',
        agentId: agentId || '',
        title: '',
        liveStatus: '子线程运行中...',
      });
    } else if (agentId && !sub.agentId) {
      updateSubagent(run, sub, { agentId });
    }
    ingestSubagentObj(run, sub, obj, 'stdout');
  }

  // ----- Incremental file reading helper (byte-offset based) -----

  function readIncrementalLines(filePath, state, maxBytes = 4 * 1024 * 1024) {
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return null;
    }
    if (!stat.isFile() || stat.size <= state.offset) return [];
    const start = state.offset;
    const len = Math.min(stat.size - start, maxBytes);
    let fd;
    try {
      fd = fs.openSync(filePath, 'r');
      const buf = Buffer.alloc(len);
      const bytesRead = fs.readSync(fd, buf, 0, len, start);
      if (bytesRead <= 0) return [];
      const text = buf.subarray(0, bytesRead).toString('utf8');
      const lastNl = text.lastIndexOf('\n');
      if (lastNl < 0) return [];
      const complete = text.slice(0, lastNl + 1);
      state.offset = start + Buffer.byteLength(complete, 'utf8');
      return complete
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
    } catch {
      return null;
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
  }

  function locateAgentTranscriptFiles(run, agentId, outputFile) {
    const result = { jsonlPath: '', metaPath: '' };
    if (outputFile && fs.existsSync(outputFile)) {
      result.jsonlPath = outputFile;
      const dir = path.dirname(outputFile);
      const base = path.basename(outputFile);
      if (base.endsWith('.jsonl')) {
        const metaCandidate = path.join(dir, base.replace(/\.jsonl$/i, '.meta.json'));
        if (fs.existsSync(metaCandidate)) result.metaPath = metaCandidate;
      }
      if (agentId) {
        const metaCandidate2 = path.join(dir, `agent-${agentId}.meta.json`);
        if (!result.metaPath && fs.existsSync(metaCandidate2)) result.metaPath = metaCandidate2;
      }
    }
    if (!agentId || (result.jsonlPath && result.metaPath)) return result;

    const projectsRoot = path.join(os.homedir(), '.claude', 'projects');
    if (!fs.existsSync(projectsRoot)) return result;

    const checkSubagentsDir = (dir) => {
      try {
        const jsonl = path.join(dir, `agent-${agentId}.jsonl`);
        const meta = path.join(dir, `agent-${agentId}.meta.json`);
        if (!result.jsonlPath && fs.existsSync(jsonl)) result.jsonlPath = jsonl;
        if (!result.metaPath && fs.existsSync(meta)) result.metaPath = meta;
      } catch {
        // ignore
      }
    };

    // Fast path: project folder derived from cwd.
    if (run?.cwd) {
      const encoded = String(run.cwd).replace(/[^A-Za-z0-9]/g, '-');
      const projectDir = path.join(projectsRoot, encoded);
      checkSubagentsDir(path.join(projectDir, 'subagents'));
      try {
        if (fs.existsSync(projectDir)) {
          for (const ent of fs.readdirSync(projectDir, { withFileTypes: true })) {
            if (ent.isDirectory()) checkSubagentsDir(path.join(projectDir, ent.name, 'subagents'));
          }
        }
      } catch {
        // ignore
      }
    }
    if (result.jsonlPath && result.metaPath) return result;

    // Bounded recursive scan as fallback.
    const scanDir = (dir, depth) => {
      if (depth < 0 || (result.jsonlPath && result.metaPath)) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (result.jsonlPath && result.metaPath) return;
        if (!ent.isDirectory()) continue;
        const full = path.join(dir, ent.name);
        if (ent.name === 'subagents') {
          checkSubagentsDir(full);
          continue;
        }
        if (depth > 0) scanDir(full, depth - 1);
      }
    };
    scanDir(projectsRoot, 3);
    return result;
  }

  function applyAgentMeta(run, sub, meta) {
    if (!meta || typeof meta !== 'object') return;
    const title =
      meta.label || meta.title || meta.name || meta.description || meta.agentName || '';
    const agentType = meta.agentType || meta.agent_type || meta.subagent_type || meta.type || '';
    const phase = meta.phase || meta.stage || '';
    const patch = {};
    if (title && (!sub.title || sub.title === sub.agentId || sub.title !== title)) {
      patch.title = truncateText(String(title), 140);
    }
    if (agentType && (!sub.agentType || sub.agentType === 'agent' || sub.agentType === 'workflow')) {
      patch.agentType = String(agentType);
    }
    if (phase) patch.phase = String(phase);
    if (meta.agentId && !sub.agentId) patch.agentId = String(meta.agentId);
    updateSubagent(run, sub, patch);
  }

  function pollAgentFileWatcher(run, watcher) {
    if (watcher.stopped) return;
    const sub = run.subagents.find((s) => s.id === watcher.subId);
    if (!sub) return;
    if (!watcher.jsonlPath || !watcher.metaPath) {
      if (watcher.agentId && (watcher.pollCount <= 1 || watcher.pollCount % 5 === 0)) {
        const located = locateAgentTranscriptFiles(run, watcher.agentId, watcher.outputFile);
        if (located.jsonlPath && !watcher.jsonlPath) watcher.jsonlPath = located.jsonlPath;
        if (located.metaPath && !watcher.metaPath) watcher.metaPath = located.metaPath;
      }
    }
    if (watcher.metaPath) {
      try {
        const raw = fs.readFileSync(watcher.metaPath, 'utf8');
        if (raw !== watcher.lastMetaRaw) {
          watcher.lastMetaRaw = raw;
          const meta = JSON.parse(raw);
          applyAgentMeta(run, sub, meta);
        }
      } catch {
        // meta may be transiently incomplete
      }
    }
    if (!watcher.jsonlPath) return;
    const lines = readIncrementalLines(watcher.jsonlPath, watcher.jsonlState);
    if (!lines || !lines.length) return;
    for (const line of lines) {
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        // Plain-text output file fallback.
        if (line.trim()) {
          watcher.rawText = watcher.rawText ? `${watcher.rawText}\n${line}` : line;
          if (!sub.events.some((e) => e.kind === 'text' || e.kind === 'tool_use')) {
            updateSubagent(run, sub, { resultText: truncateText(watcher.rawText, 4000) });
          }
        }
        continue;
      }
      ingestSubagentObj(run, sub, obj, 'agent-file');
    }
  }

  function startAgentFileWatcher(run, sub, { outputFile = '', agentId = '' } = {}) {
    const rt = ensureRunRuntime(run);
    const aid = agentId || sub.agentId || '';
    const key = `agent-file:${sub.id}`;
    if (rt.watchers.has(key)) return;
    const located = locateAgentTranscriptFiles(run, aid, outputFile || sub.outputFile || '');
    const watcher = {
      key,
      type: 'agent-file',
      subId: sub.id,
      agentId: aid,
      outputFile: outputFile || sub.outputFile || '',
      jsonlPath: located.jsonlPath || '',
      metaPath: located.metaPath || '',
      jsonlState: { offset: 0 },
      lastMetaRaw: '',
      rawText: '',
      timer: null,
      stopped: false,
      pollCount: 0,
    };
    rt.watchers.set(key, watcher);
    const poll = () => {
      if (watcher.stopped) return;
      watcher.pollCount += 1;
      try {
        pollAgentFileWatcher(run, watcher);
      } catch {
        // never let a watcher crash the run
      }
    };
    poll();
    watcher.timer = setInterval(poll, 700);
    watcher.timer.unref?.();
  }

  // ----- Workflow transcript directory watcher -----

  function ensureWorkflowWorker(run, watcher, agentId, init = {}) {
    let sub =
      run.subagents.find((s) => s.agentId === agentId && s.kind === 'workflow') ||
      run.subagents.find((s) => s.agentId === agentId) ||
      run.subagents.find(
        (s) => s.id === `wf:${watcher.workflowId || watcher.parentToolUseId || 'run'}:${agentId}`
      );
    if (sub) {
      const patch = {};
      if (sub.kind !== 'workflow') patch.kind = 'workflow';
      if (!sub.workflowId && watcher.workflowId) patch.workflowId = watcher.workflowId;
      if (!sub.workflowName && watcher.workflowName) patch.workflowName = watcher.workflowName;
      if (!sub.parentToolUseId && watcher.parentToolUseId) patch.parentToolUseId = watcher.parentToolUseId;
      if (!sub.agentId) patch.agentId = agentId;
      if (!sub.agentType || sub.agentType === 'agent') patch.agentType = 'workflow';
      if (init.label && (!sub.title || sub.title === agentId)) patch.title = truncateText(init.label, 140);
      if (init.phase) patch.phase = init.phase;
      if (init.status && init.status !== 'running' && init.status !== sub.status) patch.status = init.status;
      if (init.liveStatus && init.liveStatus !== sub.liveStatus) patch.liveStatus = init.liveStatus;
      if (init.resultText && init.resultText !== sub.resultText) patch.resultText = init.resultText;
      if (init.finishedAt && !sub.finishedAt) patch.finishedAt = init.finishedAt;
      updateSubagent(run, sub, patch);
      return sub;
    }
    return ensureSubagent(run, {
      kind: 'workflow',
      id: `wf:${watcher.workflowId || watcher.parentToolUseId || 'run'}:${agentId}`,
      agentId,
      workflowId: watcher.workflowId,
      workflowName: watcher.workflowName,
      parentToolUseId: watcher.parentToolUseId,
      agentType: 'workflow',
      title: init.label ? truncateText(init.label, 140) : agentId,
      phase: init.phase || '',
      status: init.status || 'running',
      liveStatus: init.liveStatus || '运行中...',
      resultText: init.resultText || '',
      finishedAt: init.finishedAt || null,
    });
  }

  function pollWorkflowWatcher(run, watcher) {
    if (watcher.stopped) return;
    const dir = watcher.transcriptDir;
    if (!dir) return;
    const journalPath = path.join(dir, 'journal.jsonl');
    if (fs.existsSync(journalPath)) {
      const lines = readIncrementalLines(journalPath, watcher.journalState);
      if (lines && lines.length) {
        for (const line of lines) {
          let entry;
          try {
            entry = JSON.parse(line);
          } catch {
            continue;
          }
          const type = String(entry.type || entry.event || '').toLowerCase();
          const agentId = String(entry.agentId || entry.agent_id || entry.id || '').trim();
          if (!agentId) continue;
          const label = entry.label || entry.title || entry.name || '';
          const phase = entry.phase || entry.stage || '';
          const ts = parseTimestamp(entry.ts ?? entry.timestamp ?? entry.time);
          const sub = ensureWorkflowWorker(run, watcher, agentId, {
            label,
            phase,
            status:
              type === 'completed'
                ? 'completed'
                : type === 'failed'
                ? 'failed'
                : 'running',
            liveStatus:
              type === 'completed'
                ? '已完成'
                : type === 'failed'
                ? entry.error || '执行失败'
                : label || '运行中...',
            resultText: entry.result || entry.summary || entry.error || '',
            finishedAt: type === 'completed' || type === 'failed' ? ts || Date.now() : null,
          });
          if (type === 'started') {
            updateSubagent(run, sub, {
              status: 'running',
              liveStatus: label || '运行中...',
              ...(ts ? { startedAt: sub.startedAt || ts } : {}),
            });
          } else if (type === 'completed') {
            updateSubagent(run, sub, {
              status: 'completed',
              finishedAt: sub.finishedAt || ts || Date.now(),
              liveStatus: '已完成',
              ...(entry.result || entry.summary
                ? { resultText: truncateText(entry.result || entry.summary, 4000) }
                : {}),
            });
          } else if (type === 'failed') {
            updateSubagent(run, sub, {
              status: 'failed',
              finishedAt: sub.finishedAt || ts || Date.now(),
              liveStatus: entry.error || '执行失败',
              ...(entry.error || entry.result
                ? { resultText: truncateText(entry.error || entry.result, 4000) }
                : {}),
            });
          }
        }
      }
    }

    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      const name = ent.name;
      if (/^agent-.+\.meta\.json$/i.test(name)) {
        const agentId = name.replace(/^agent-/i, '').replace(/\.meta\.json$/i, '');
        const full = path.join(dir, name);
        let meta;
        try {
          meta = JSON.parse(fs.readFileSync(full, 'utf8'));
        } catch {
          continue;
        }
        const sub = ensureWorkflowWorker(run, watcher, agentId, {});
        applyAgentMeta(run, sub, meta);
      } else if (/^agent-.+\.jsonl$/i.test(name)) {
        const agentId = name.replace(/^agent-/i, '').replace(/\.jsonl$/i, '');
        const full = path.join(dir, name);
        const sub = ensureWorkflowWorker(run, watcher, agentId, {});
        let fstate = watcher.files.get(name);
        if (!fstate) {
          fstate = { offset: 0 };
          watcher.files.set(name, fstate);
        }
        const lines = readIncrementalLines(full, fstate);
        if (!lines || !lines.length) continue;
        for (const line of lines) {
          let obj;
          try {
            obj = JSON.parse(line);
          } catch {
            continue;
          }
          ingestSubagentObj(run, sub, obj, `workflow:${agentId}`);
        }
      }
    }
  }

  function startWorkflowWatcher(run, { transcriptDir, workflowId, parentToolUseId, workflowName }) {
    const rt = ensureRunRuntime(run);
    const key = `workflow:${transcriptDir || workflowId || parentToolUseId}`;
    if (rt.watchers.has(key)) return;
    const watcher = {
      key,
      type: 'workflow',
      transcriptDir,
      workflowId: workflowId || '',
      parentToolUseId: parentToolUseId || '',
      workflowName: workflowName || '',
      journalState: { offset: 0 },
      files: new Map(),
      timer: null,
      stopped: false,
      pollCount: 0,
    };
    rt.watchers.set(key, watcher);
    const poll = () => {
      if (watcher.stopped) return;
      watcher.pollCount += 1;
      try {
        pollWorkflowWatcher(run, watcher);
      } catch {
        // never let a watcher crash the run
      }
    };
    poll();
    watcher.timer = setInterval(poll, 700);
    watcher.timer.unref?.();
  }

  // ----- Main-thread tool_use / tool_result side effects -----

  function findMainToolUseEvent(run, toolUseId) {
    if (!toolUseId) return null;
    for (let i = run.events.length - 1; i >= 0; i--) {
      const e = run.events[i];
      if (e.kind === 'tool_use' && e.toolUseId === toolUseId) return e;
    }
    return null;
  }

  function onMainToolUse(run, ev, input) {
    if (!ev) return;
    const name = ev.name;
    const inp = input && typeof input === 'object' ? input : {};
    if (name === 'Agent' || name === 'Task') {
      const title =
        inp.description || inp.title || inp.name || inp.subagent_type || '子线程';
      const sub = ensureSubagent(run, {
        kind: 'agent',
        parentToolUseId: ev.toolUseId || '',
        agentType: inp.subagent_type || inp.agent_type || inp.type || 'agent',
        title: truncateText(String(title), 140),
        liveStatus: '正在启动子线程...',
        status: 'running',
      });
      if (sub && ev.subagentId !== sub.id) {
        ev.subagentId = sub.id;
        bumpRevision(run);
        schedulePersistRun(run);
      }
    } else if (name === 'Workflow') {
      const meta = inp.meta && typeof inp.meta === 'object' ? inp.meta : {};
      const wfName = meta.name || inp.name || inp.workflow || '';
      if (wfName && ev.workflowName !== wfName) {
        ev.workflowName = wfName;
        bumpRevision(run);
        schedulePersistRun(run);
      }
    }
  }

  function maybeHandleTaskNotification(run, text) {
    if (!text || typeof text !== 'string' || !text.includes('<task-notification')) return;
    const pick = (tag) => {
      const re = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'i');
      const m = text.match(re);
      return m ? m[1].trim() : '';
    };
    const taskId = pick('task-id') || pick('task_id') || pick('agent-id') || pick('agentId');
    const toolUseId = pick('tool-use-id') || pick('tool_use_id');
    const statusRaw = pick('status').toLowerCase();
    const summary = pick('summary');
    const result = pick('result') || pick('output');
    const outputFile = pick('output-file') || pick('output_file');
    let sub = null;
    if (taskId) sub = run.subagents.find((s) => s.agentId === taskId) || null;
    if (!sub && toolUseId) sub = run.subagents.find((s) => s.parentToolUseId === toolUseId) || null;
    if (!sub && outputFile) {
      sub = run.subagents.find((s) => s.outputFile && s.outputFile === outputFile) || null;
    }
    if (!sub) return;
    const patch = {};
    if (taskId && !sub.agentId) patch.agentId = taskId;
    if (outputFile && !sub.outputFile) patch.outputFile = outputFile;
    const completed = /complet|success|done|finish/.test(statusRaw);
    const failed = /fail|error|cancel|stop|kill/.test(statusRaw);
    if (completed || failed) {
      patch.status = failed ? 'failed' : 'completed';
      patch.finishedAt = sub.finishedAt || Date.now();
      patch.liveStatus = failed ? summary || '执行失败' : '已完成';
    }
    const rawResult = result || summary;
    if (rawResult) {
      const cleanedResult = rawResult
        .replace(/<tools-used-before-summary>[\s\S]*?<\/tools-used-before-summary>/gi, '')
        .replace(/^[\s\r\n]*\[Subagent hand-back\][^\n]*(?:\r?\n)?/i, '')
        .trim();
      patch.resultText = truncateText(cleanedResult || rawResult, 4000);
    }
    updateSubagent(run, sub, patch);
    if (outputFile && sub.status === 'running') {
      startAgentFileWatcher(run, sub, { outputFile, agentId: sub.agentId || taskId });
    }
  }

  function handleMainToolResult(run, cb, out) {
    ensureRunRuntime(run);
    const toolUseId = cb.tool_use_id || '';
    const ev = findMainToolUseEvent(run, toolUseId);
    const toolName = ev?.name || '';

    if (out && typeof out === 'string' && out.includes('<task-notification')) {
      maybeHandleTaskNotification(run, out);
    }

    const isAgentCall =
      toolName === 'Agent' ||
      toolName === 'Task' ||
      run.subagents.some((s) => s.parentToolUseId === toolUseId && s.kind === 'agent');
    if (isAgentCall) {
      let sub =
        run.subagents.find((s) => s.parentToolUseId === toolUseId && s.kind === 'agent') ||
        run.subagents.find((s) => s.parentToolUseId === toolUseId);
      if (!sub) {
        sub = ensureSubagent(run, {
          kind: 'agent',
          parentToolUseId: toolUseId,
          title: truncateText(
            String(ev?.input?.description || ev?.input?.subagent_type || '子线程'),
            140
          ),
          agentType: ev?.input?.subagent_type || 'agent',
        });
      }
      const agentIdMatch = out.match(/agentId:\s*([A-Za-z0-9._:-]+)/i);
      const outputFileMatch = out.match(/output_file:\s*([^\r\n]+)/i);
      const isAsyncLaunch =
        /Async agent launched successfully/i.test(out) || Boolean(agentIdMatch && outputFileMatch);
      if (isAsyncLaunch) {
        const agentId = agentIdMatch ? agentIdMatch[1].trim() : '';
        const outputFile = outputFileMatch
          ? outputFileMatch[1].trim().replace(/^["']+|["']+$/g, '')
          : '';
        const patch = { status: 'running', liveStatus: '后台子线程运行中...' };
        if (agentId) patch.agentId = agentId;
        if (outputFile) patch.outputFile = outputFile;
        updateSubagent(run, sub, patch);
        startAgentFileWatcher(run, sub, { outputFile, agentId });
      } else {
        updateSubagent(run, sub, {
          status: cb.is_error ? 'failed' : 'completed',
          finishedAt: sub.finishedAt || Date.now(),
          resultText: truncateText(out, 4000),
          liveStatus: cb.is_error ? '执行失败' : '已完成',
        });
      }
      return;
    }

    const isWorkflowCall =
      toolName === 'Workflow' ||
      /Run ID:\s*\S+/i.test(out) ||
      /Transcript dir:\s*/i.test(out);
    if (isWorkflowCall) {
      const runIdMatch = out.match(/Run ID:\s*([A-Za-z0-9._:-]+)/i);
      const dirMatch = out.match(/Transcript dir:\s*([^\r\n]+)/i);
      if (runIdMatch || dirMatch) {
        const workflowId = runIdMatch ? runIdMatch[1].trim() : '';
        const transcriptDir = dirMatch
          ? dirMatch[1].trim().replace(/^["']+|["']+$/g, '')
          : '';
        const meta = ev?.input?.meta && typeof ev.input.meta === 'object' ? ev.input.meta : {};
        const workflowName =
          meta.name || meta.description || ev?.input?.name || workflowId || 'Workflow';
        if (ev) {
          const patch = {};
          if (workflowId) patch.workflowId = workflowId;
          if (workflowName && ev.workflowName !== workflowName) patch.workflowName = workflowName;
          if (transcriptDir) patch.workflowTranscriptDir = transcriptDir;
          if (Object.keys(patch).length) {
            Object.assign(ev, patch);
            bumpRevision(run);
            schedulePersistRun(run);
          }
        }
        if (transcriptDir) {
          startWorkflowWatcher(run, {
            transcriptDir,
            workflowId,
            parentToolUseId: toolUseId,
            workflowName,
          });
        }
      }
    }
  }

  // ----- Interactive control requests -----

  function handleControlRequest(run, obj) {
    ensureRunRuntime(run);
    const req = obj.request && typeof obj.request === 'object' ? obj.request : {};
    if (req.subtype !== 'can_use_tool') return;
    const requestId = String(obj.request_id || req.request_id || `req_${Date.now()}`);
    if (run.pendingInteractions.some((p) => p.requestId === requestId)) return;
    const toolName = String(req.tool_name || req.toolName || '');
    const kind =
      toolName === 'AskUserQuestion'
        ? 'question'
        : toolName === 'ExitPlanMode'
        ? 'plan_exit'
        : 'permission';
    const interaction = {
      requestId,
      kind,
      toolName,
      displayName: req.display_name || req.displayName || toolName,
      toolUseId: req.tool_use_id || req.toolUseId || '',
      parentToolUseId: req.parent_tool_use_id || obj.parent_tool_use_id || '',
      input: req.input && typeof req.input === 'object' ? req.input : {},
      decisionReason: req.decision_reason || req.decisionReason || '',
      blockedPath: req.blocked_path || req.blockedPath || '',
      createdAt: Date.now(),
    };
    run.pendingInteractions.push(interaction);
    if (kind === 'question') {
      run.liveStatus = '等待用户回答问题...';
    } else if (kind === 'plan_exit') {
      run.liveStatus = '等待确认退出计划模式...';
    } else {
      run.liveStatus = `等待权限确认: ${interaction.displayName || toolName || 'Tool'}`;
    }
    bumpRevision(run);
    schedulePersistRun(run);
    notifyWaiters?.(run.id);
  }

  function handleControlCancel(run, obj) {
    ensureRunRuntime(run);
    const requestId = String(obj.request_id || obj.requestId || '');
    if (!requestId) return;
    const idx = run.pendingInteractions.findIndex((p) => p.requestId === requestId);
    if (idx < 0) return;
    run.pendingInteractions.splice(idx, 1);
    if (run.pendingInteractions.length) {
      run.liveStatus = '等待用户交互...';
    } else if (run.status === 'running') {
      run.liveStatus = '交互已取消，继续执行...';
    }
    bumpRevision(run);
    schedulePersistRun(run);
    notifyWaiters?.(run.id);
  }

  function formatStdinMessage(prompt) {
    return (
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: String(prompt ?? '') },
      }) + '\n'
    );
  }

  function buildControlResponse(interaction, decision = {}) {
    const requestId = interaction?.requestId || decision?.requestId || '';
    const action = decision?.action === 'deny' ? 'deny' : 'allow';
    let response;
    if (action === 'deny') {
      response = {
        behavior: 'deny',
        message:
          typeof decision.message === 'string' && decision.message.trim()
            ? decision.message.trim()
            : 'User denied',
      };
    } else {
      const original =
        interaction?.input && typeof interaction.input === 'object' ? interaction.input : {};
      const override =
        decision.updatedInput && typeof decision.updatedInput === 'object'
          ? decision.updatedInput
          : null;
      let updatedInput = override ? { ...original, ...override } : { ...original };
      if (decision.answers && typeof decision.answers === 'object') {
        updatedInput = { ...updatedInput, answers: decision.answers };
      }
      response = { behavior: 'allow', updatedInput };
    }
    return (
      JSON.stringify({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: requestId,
          response,
        },
      }) + '\n'
    );
  }

  function cleanupRunWatchers(run, { flush = false } = {}) {
    if (!run) return;
    const rt = run._subagentRuntime;
    if (rt) {
      for (const watcher of Array.from(rt.watchers.values())) {
        if (flush && !watcher.stopped) {
          try {
            if (watcher.type === 'agent-file') pollAgentFileWatcher(run, watcher);
            else if (watcher.type === 'workflow') pollWorkflowWatcher(run, watcher);
          } catch {
            // ignore flush errors
          }
        }
        watcher.stopped = true;
        if (watcher.timer) {
          clearInterval(watcher.timer);
          clearTimeout(watcher.timer);
          watcher.timer = null;
        }
      }
      rt.watchers.clear();
      rt.streamBlocks.clear();
      rt.seen.clear();
    }
    if (Array.isArray(run.pendingInteractions)) {
      run.pendingInteractions = [];
    }
    if (Array.isArray(run.subagents)) {
      const now = Date.now();
      for (const sub of run.subagents) {
        if (sub.status === 'running') {
          sub.status = run.status === 'completed' ? 'completed' : 'failed';
          sub.finishedAt = sub.finishedAt || now;
          sub.liveStatus = sub.status === 'completed' ? '已完成' : '已结束';
        }
        for (const ev of sub.events || []) {
          if (ev.done === false) ev.done = true;
        }
      }
    }
    bumpRevision(run);
    schedulePersistRun(run);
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

    if (obj.session_id && !run.sessionId) {
      run.sessionId = obj.session_id;
      bumpRevision(run);
    }

    ensureRunRuntime(run);

    // 0. Interactive control protocol (AskUserQuestion / permission / ExitPlanMode)
    if (obj.type === 'control_request') {
      handleControlRequest(run, obj);
      return;
    }
    if (obj.type === 'control_cancel_request') {
      handleControlCancel(run, obj);
      return;
    }

    // 0b. Subagent-forwarded events must never pollute the main timeline/usage.
    if (
      obj.parent_tool_use_id &&
      (obj.type === 'stream_event' || obj.type === 'assistant' || obj.type === 'user')
    ) {
      handleSubagentStreamLine(run, obj);
      return;
    }

    // 1. System events
    if (obj.type === 'system') {
      if (obj.subtype === 'task_started') {
        const agentId = obj.task_id || obj.agent_id || obj.agentId || '';
        const toolUseId = obj.tool_use_id || obj.parent_tool_use_id || '';
        const sub = ensureSubagent(run, {
          kind: 'agent',
          parentToolUseId: toolUseId,
          agentId,
          agentType: obj.task_type || obj.agent_type || 'agent',
          title: truncateText(String(obj.description || obj.title || ''), 140),
          liveStatus: obj.description || '子线程运行中...',
          status: 'running',
          startedAt: parseTimestamp(obj.ts ?? obj.timestamp) || Date.now(),
        });
        if (sub && obj.output_file && !sub.outputFile) {
          updateSubagent(run, sub, { outputFile: obj.output_file });
        }
        return;
      }
      if (obj.subtype === 'task_progress') {
        const agentId = obj.task_id || obj.agent_id || obj.agentId || '';
        const toolUseId = obj.tool_use_id || '';
        const sub =
          (agentId && run.subagents.find((s) => s.agentId === agentId)) ||
          (toolUseId && run.subagents.find((s) => s.parentToolUseId === toolUseId)) ||
          null;
        if (sub) {
          const live =
            obj.description || obj.summary || obj.message || obj.last_tool || obj.liveStatus || '';
          if (live) updateSubagent(run, sub, { liveStatus: truncateText(String(live), 160) });
          if (obj.description && (!sub.title || sub.title === sub.agentId)) {
            updateSubagent(run, sub, { title: truncateText(String(obj.description), 140) });
          }
        }
        return;
      }
      if (obj.subtype === 'task_notification') {
        const agentId = obj.task_id || obj.agent_id || obj.agentId || '';
        const toolUseId = obj.tool_use_id || '';
        const sub =
          (agentId && run.subagents.find((s) => s.agentId === agentId)) ||
          (toolUseId && run.subagents.find((s) => s.parentToolUseId === toolUseId)) ||
          null;
        if (sub) {
          const statusRaw = String(obj.status || '').toLowerCase();
          const completed = /complet|success|done|finish/.test(statusRaw);
          const failed = /fail|error|cancel|stop|kill/.test(statusRaw);
          const patch = {};
          if (agentId && !sub.agentId) patch.agentId = agentId;
          if (completed || failed) {
            patch.status = failed ? 'failed' : 'completed';
            patch.finishedAt = sub.finishedAt || Date.now();
            patch.liveStatus = failed ? obj.summary || '执行失败' : '已完成';
          }
          const resultText = obj.summary || obj.result || obj.output || '';
          if (resultText) patch.resultText = truncateText(String(resultText), 4000);
          if (obj.output_file && !sub.outputFile) patch.outputFile = obj.output_file;
          updateSubagent(run, sub, patch);
          if (obj.output_file && sub.status === 'running') {
            startAgentFileWatcher(run, sub, {
              outputFile: obj.output_file,
              agentId: sub.agentId || agentId,
            });
          }
        }
        return;
      }
      if (obj.subtype === 'init') {
        recordClaudeInit(obj, run.cwd || obj.cwd);
        run.liveStatus = '会话已初始化，等待模型响应...';
        pushEvent(run, {
          kind: 'system',
          text: `已启动会话 (${obj.model || run.model}) · 目录 ${obj.cwd || run.cwd}`,
        });
      } else if (obj.subtype === 'status') {
        if (obj.status === 'requesting') {
          if (!run._usageState) resetUsageState(run);
          run._usageState.pendingRequestStartedAt = Date.now();
          run.liveStatus = '正在请求模型...';
          bumpRevision(run);
        } else if (obj.status) {
          run.liveStatus = `状态: ${obj.status}`;
          bumpRevision(run);
        }
      }
      return;
    }

    // 2. Partial streaming events (real-time thinking/text/tool_use start)
    if (obj.type === 'stream_event' && obj.event) {
      const ev = obj.event;
      const msgId = obj.api_message_id || 'msg';

      if (ev.type === 'message_start') {
        run._streamBlocks = new Map();
        run.numTurns = (run.numTurns || 0) + 1;
        run.liveStatus = `第 ${run.numTurns} 轮推理中...`;
        resetUsageState(run);
        if (ev.message?.usage) {
          const cu = applyClaudeUsage(run, ev.message.usage);
          if (cu) {
            // Keep a CLI-reported contextWindow; otherwise use the per-run metadata.
            const meta = run._contextMeta || {};
            if (!cu.contextWindow) {
              cu.contextWindow =
                toPositiveInt(meta.contextWindow) ||
                inferClaudeContextWindow(cu.model || run.model, null);
            }
            if (!cu.autoCompactWindow) {
              cu.autoCompactWindow = toPositiveInt(meta.autoCompactWindow);
            }
            schedulePersistRun(run);
          }
        }
        bumpRevision(run);
        return;
      }

      if (ev.type === 'content_block_start' && ev.content_block) {
        const idx = ev.index ?? 0;
        const cb = ev.content_block;
        const key = `${msgId}:${idx}`;
        if (cb.type === 'thinking') {
          run.liveStatus = `第 ${run.numTurns} 轮 · 深度思考中...`;
          const item = pushEvent(run, {
            kind: 'thinking',
            blockKey: key,
            text: cb.thinking || '',
            done: false,
          });
          run._streamBlocks.set(key, item);
        } else if (cb.type === 'text') {
          run.liveStatus = `第 ${run.numTurns} 轮 · 输出回复中...`;
          const item = pushEvent(run, {
            kind: 'text',
            blockKey: key,
            text: cb.text || '',
            done: false,
          });
          run._streamBlocks.set(key, item);
        } else if (cb.type === 'tool_use') {
          run.liveStatus = `第 ${run.numTurns} 轮 · 准备调用 ${cb.name}...`;
          const item = pushEvent(run, {
            kind: 'tool_use',
            blockKey: key,
            toolUseId: cb.id || key,
            name: cb.name || 'Tool',
            summary: '正在生成参数...',
            inputJson: '',
            input: null,
            filePath: null,
            done: false,
          });
          run._streamBlocks.set(key, item);
        }
        return;
      }

      if (ev.type === 'content_block_delta' && ev.delta) {
        // Live output-rate estimate: measure strictly tokens arriving AFTER the first
        // pre-buffered chunk over `(now - firstDeltaAt)` with gentle EMA smoothing,
        // avoiding 2-3x burst spikes on 300ms batched thinking chunks.
        const us = run._usageState || resetUsageState(run);
        const deltaText = ev.delta.thinking || ev.delta.text || ev.delta.partial_json || '';
        const now = Date.now();
        if (typeof deltaText === 'string' && deltaText) {
          const est = estimateTokens(deltaText);
          if (!us.firstDeltaAt) {
            us.firstDeltaAt = now;
            us.firstChunkEstTokens = est;
          } else {
            us.postFirstEstTokens += est;
          }
          us.lastDeltaAt = now;
          us.estOutputTokens = us.firstChunkEstTokens + us.postFirstEstTokens;
        }
        const elapsedMs = us.firstDeltaAt ? now - us.firstDeltaAt : 0;
        if (
          us.postFirstEstTokens >= 8 &&
          elapsedMs >= 350 &&
          (!us.lastRateUpdateAt || now - us.lastRateUpdateAt >= 250)
        ) {
          const scale = us.estScale || 1;
          const rawTps = (us.postFirstEstTokens * scale) / (elapsedMs / 1000);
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

        const idx = ev.index ?? 0;
        const key = `${msgId}:${idx}`;
        const item = run._streamBlocks?.get(key);
        if (!item) return;

        if (ev.delta.type === 'thinking_delta' && typeof ev.delta.thinking === 'string') {
          item.text += ev.delta.thinking;
          bumpRevision(run);
          schedulePersistRun(run);
        } else if (ev.delta.type === 'text_delta' && typeof ev.delta.text === 'string') {
          item.text += ev.delta.text;
          bumpRevision(run);
          schedulePersistRun(run);
        } else if (ev.delta.type === 'input_json_delta' && typeof ev.delta.partial_json === 'string') {
          item.inputJson = (item.inputJson || '') + ev.delta.partial_json;
          if (item.inputJson.length < 300) {
            item.summary = truncateText(item.inputJson.replace(/\s+/g, ' '), 120);
          }
          bumpRevision(run);
        }
        return;
      }

      if (ev.type === 'message_delta') {
        const now = Date.now();
        if (ev.usage && typeof ev.usage === 'object') {
          // OpenAI-compatible gateways (e.g. magpie) report per-turn input/cache
          // token counts on `message_delta` rather than `message_start`.
          applyClaudeUsage(run, ev.usage);
          if (typeof ev.usage.output_tokens === 'number') {
            const outputTokens = toTokenCount(ev.usage.output_tokens);
            const cu = finalizeTurnRate(run, outputTokens, now);
            cu.outputTokens = outputTokens;
            if (!cu.model && run.model) cu.model = run.model;
          }
          bumpRevision(run);
          schedulePersistRun(run);
        }
        return;
      }

      if (ev.type === 'content_block_stop') {
        const idx = ev.index ?? 0;
        const key = `${msgId}:${idx}`;
        const item = run._streamBlocks?.get(key);
        if (item) {
          item.done = true;
          if (item.kind === 'tool_use' && item.inputJson) {
            try {
              const parsed = JSON.parse(item.inputJson);
              item.input = parsed;
              const { summary, filePath } = extractToolSummary(item.name, parsed);
              item.summary = summary;
              item.filePath = filePath;
              recordModifiedFile(run, item.name, filePath);
              onMainToolUse(run, item, parsed);
              run.liveStatus = `执行 ${item.name}: ${truncateText(summary, 60)}`;
            } catch {
              // assistant event will reconcile
            }
            delete item.inputJson;
          }
          bumpRevision(run);
          schedulePersistRun(run);
        }
        return;
      }
      return;
    }

    // 3. Complete assistant message (reconciles blocks safely by toolUseId / kind, never overwriting a different block kind)
    if (obj.type === 'assistant' && Array.isArray(obj.message?.content)) {
      const msgId = obj.message.id || 'msg';
      // Reconcile token usage from the completed assistant message. If message_delta
      // did not already finalize this turn, calibrate the rate with the exact count.
      if (obj.message.usage && typeof obj.message.usage === 'object') {
        const cu = applyClaudeUsage(run, obj.message.usage);
        const us = run._usageState;
        const exactOutput = toTokenCount(obj.message.usage.output_tokens);
        if (cu && exactOutput > 0 && !us?.turnFinalized) {
          finalizeTurnRate(run, exactOutput, Date.now());
        }
        bumpRevision(run);
        schedulePersistRun(run);
      }
      const findStreamingByKind = (kind) => {
        if (!run._streamBlocks) return null;
        for (const [, item] of run._streamBlocks) {
          if (item.kind === kind && item.blockKey?.startsWith(`${msgId}:`)) {
            return item;
          }
        }
        return null;
      };
      const findToolById = (toolId) => {
        if (!toolId) return null;
        for (let i = run.events.length - 1; i >= 0; i--) {
          const e = run.events[i];
          if (e.kind === 'tool_use' && e.toolUseId === toolId) return e;
        }
        return null;
      };

      obj.message.content.forEach((cb, idx) => {
        const key = `${msgId}:${idx}`;
        const byKey = run._streamBlocks?.get(key);

        if (cb.type === 'thinking') {
          const existing = byKey?.kind === 'thinking' ? byKey : findStreamingByKind('thinking');
          if (existing) {
            if (cb.thinking && cb.thinking.length >= (existing.text || '').length) {
              existing.text = cb.thinking;
            }
            existing.done = true;
          } else if (cb.thinking) {
            pushEvent(run, { kind: 'thinking', blockKey: key, text: cb.thinking, done: true });
          }
        } else if (cb.type === 'text') {
          const existing = byKey?.kind === 'text' ? byKey : findStreamingByKind('text');
          if (existing) {
            if (cb.text && cb.text.length >= (existing.text || '').length) {
              existing.text = cb.text;
            }
            existing.done = true;
          } else if (cb.text) {
            pushEvent(run, { kind: 'text', blockKey: key, text: cb.text, done: true });
          }
        } else if (cb.type === 'tool_use') {
          const { summary, filePath } = extractToolSummary(cb.name, cb.input);
          recordModifiedFile(run, cb.name, filePath);
          run.liveStatus = `执行 ${cb.name}: ${truncateText(summary, 60)}`;
          const existing = findToolById(cb.id) || (byKey?.kind === 'tool_use' ? byKey : null);
          if (existing) {
            existing.toolUseId = cb.id || existing.toolUseId;
            existing.name = cb.name || existing.name;
            existing.input = cb.input;
            existing.summary = summary;
            existing.filePath = filePath;
            existing.done = true;
            delete existing.inputJson;
            onMainToolUse(run, existing, cb.input);
          } else {
            const created = pushEvent(run, {
              kind: 'tool_use',
              blockKey: key,
              toolUseId: cb.id || key,
              name: cb.name || 'Tool',
              input: cb.input,
              summary,
              filePath,
              done: true,
            });
            onMainToolUse(run, created, cb.input);
          }
        }
      });
      bumpRevision(run);
      schedulePersistRun(run);
      return;
    }

    // 4. User message carrying tool_result blocks
    if (obj.type === 'user' && typeof obj.message?.content === 'string') {
      maybeHandleTaskNotification(run, obj.message.content);
      run.liveStatus = '已获取用户消息，继续推理...';
      bumpRevision(run);
      return;
    }
    if (obj.type === 'user' && Array.isArray(obj.message?.content)) {
      for (const cb of obj.message.content) {
        if (cb.type === 'tool_result') {
          let out = '';
          if (typeof cb.content === 'string') {
            out = cb.content;
          } else if (Array.isArray(cb.content)) {
            out = cb.content.map((p) => (typeof p === 'string' ? p : p.text || JSON.stringify(p))).join('\n');
          } else if (cb.content != null) {
            out = JSON.stringify(cb.content);
          }
          pushEvent(run, {
            kind: 'tool_result',
            toolUseId: cb.tool_use_id || '',
            isError: Boolean(cb.is_error),
            output: truncateText(out, 4000),
          });
          handleMainToolResult(run, cb, out);
        } else if (cb.type === 'text' && typeof cb.text === 'string') {
          maybeHandleTaskNotification(run, cb.text);
        }
      }
      run.liveStatus = '已获取工具结果，继续推理...';
      bumpRevision(run);
      return;
    }

    // 5. Final result object (either type === 'result' or contains result/duration_ms/stop_reason)
    if (obj.type === 'result' || ('duration_api_ms' in obj && 'stop_reason' in obj)) {
      if (typeof obj.num_turns === 'number') run.numTurns = obj.num_turns;
      if (typeof obj.duration_ms === 'number') run.durationMs = obj.duration_ms;
      if (typeof obj.result === 'string' && obj.result.trim()) {
        run.resultText = obj.result;
      }
      if (obj.is_error) {
        run.isError = true;
        run.error = typeof obj.result === 'string' ? obj.result : 'Claude Code reported an error';
      }

      if (obj.usage && typeof obj.usage === 'object') {
        run.usage = obj.usage;
        // `result.usage` is the cumulative sum across ALL turns in the run, not single-turn
        // context occupancy. Only use it as a fallback for single-turn runs that never
        // reported per-turn input tokens via `message_start` / `message_delta` / `assistant`.
        const turnCount = Math.max(
          typeof obj.num_turns === 'number' ? obj.num_turns : 0,
          Number(run.numTurns) || 0
        );
        if (!run.contextUsage?.usedTokens && turnCount <= 1) {
          applyClaudeUsage(run, obj.usage);
        }
      }

      // Claude Code reports the authoritative per-model context window here.
      if (obj.modelUsage && typeof obj.modelUsage === 'object') {
        const preferred = run.model || run.contextUsage?.model || '';
        const baseOf = (id) => String(id || '').replace(/\[[^\]]+\]$/, '');
        const entries = Object.entries(obj.modelUsage).filter(
          ([, value]) => value && typeof value === 'object'
        );
        let entry = preferred && obj.modelUsage[preferred] ? obj.modelUsage[preferred] : null;
        if (!entry && preferred) {
          const base = baseOf(preferred);
          const match = entries.find(([key]) => key === base || baseOf(key) === base);
          if (match) entry = match[1];
        }
        if (!entry) {
          // Aliases (e.g. "sonnet") rarely match full model ids; use the entry that
          // actually consumed the most tokens, which is the run's primary model.
          let bestScore = -1;
          for (const [, value] of entries) {
            const score =
              toTokenCount(value.inputTokens) +
              toTokenCount(value.cacheReadInputTokens) +
              toTokenCount(value.cacheCreationInputTokens) +
              toTokenCount(value.outputTokens);
            if (score > bestScore) {
              bestScore = score;
              entry = value;
            }
          }
        }
        const reportedWindow = toPositiveInt(entry?.contextWindow);
        if (reportedWindow) {
          const cu = ensureContextUsage(run);
          cu.contextWindow = reportedWindow;
          cu.updatedAt = Date.now();
        }
      }

      const cu = run.contextUsage;
      const resultOutput = toTokenCount(obj.usage?.output_tokens);
      if (cu && resultOutput > 0 && (cu.tokensPerSec == null || cu.rateEstimated)) {
        const durationMs =
          Number(obj.duration_api_ms) > 0 ? Number(obj.duration_api_ms) : Number(obj.duration_ms);
        if (Number.isFinite(durationMs) && durationMs > 0) {
          const tps = Math.round((resultOutput / (durationMs / 1000)) * 10) / 10;
          if (Number.isFinite(tps)) {
            cu.tokensPerSec = tps;
            cu.rateEstimated = false;
            cu.updatedAt = Date.now();
          }
        }
      }

      run._resultReceived = true;
      bumpRevision(run);
      schedulePersistRun(run);
      if (!run.pendingInteractions?.length) {
        closeRunStdin?.(run);
      }
    }
  }

  // Returns true when the line was consumed (ignored) and should not be shown as stderr.
  function handleStderrLine(run, line) {
    if (line.includes('[claude-code:unrecognized_model]')) {
      // Custom model routing notice — harmless, skip scary error styling
      return true;
    }
    pushEvent(run, { kind: 'stderr', text: truncateText(line, 1200) });
    return false;
  }

  return {
    id: 'claude',
    label: 'Claude Code',
    usesStreamJsonInput: true,
    findExecutable: findClaudeExecutable,
    readUserSettings: readClaudeUserSettings,
    discoverSkills,
    probeCommands,
    buildArgs,
    formatStdinMessage,
    buildControlResponse,
    cleanupRunWatchers,
    handleStreamLine,
    handleStderrLine,
    defaultEffort: CLAUDE_DEFAULT_EFFORT,
    defaultPermissionMode: CLAUDE_DEFAULT_MODE,
  };
}

// Kept for parity with the original standalone plugin (unused externally but exported for tests).
export { IMAGE_EXTS as CLAUDE_IMAGE_EXTS };
