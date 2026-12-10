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

export function createClaudeProvider({ pushEvent, bumpRevision, schedulePersistRun, onRevision }) {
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
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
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
    if (!input || typeof input !== 'object') return { summary: name, filePath: null };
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

    // 1. System events
    if (obj.type === 'system') {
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
          } else {
            pushEvent(run, {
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
        }
      });
      bumpRevision(run);
      schedulePersistRun(run);
      return;
    }

    // 4. User message carrying tool_result blocks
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

      bumpRevision(run);
      schedulePersistRun(run);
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
    findExecutable: findClaudeExecutable,
    readUserSettings: readClaudeUserSettings,
    discoverSkills,
    probeCommands,
    buildArgs,
    handleStreamLine,
    handleStderrLine,
    defaultEffort: CLAUDE_DEFAULT_EFFORT,
    defaultPermissionMode: CLAUDE_DEFAULT_MODE,
  };
}

// Kept for parity with the original standalone plugin (unused externally but exported for tests).
export { IMAGE_EXTS as CLAUDE_IMAGE_EXTS };
