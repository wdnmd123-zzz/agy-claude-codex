import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CLAUDE_VALID_EFFORTS,
  CLAUDE_VALID_MODES,
} from './providers/claude.mjs';
import { CODEX_VALID_EFFORTS, CODEX_VALID_MODES } from './providers/codex.mjs';
import { createRunnerEngine, MAX_WAIT_TIMEOUT_SEC } from './core.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = fs.existsSync(path.join(__dirname, '..', 'plugin.json'))
  ? path.resolve(__dirname, '..')
  : path.resolve(__dirname, '..', '..');

function parseArg(prefix, fallback) {
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

const DEFAULT_DATA_DIR = path.join(os.homedir(), '.gemini', 'config', 'agy-claude-codex');
const DATA_DIR = parseArg(
  '--data-dir=',
  process.env.AGY_CLAUDE_CODEX_DATA_DIR || DEFAULT_DATA_DIR
);
const LEGACY_DATA_DIR = parseArg('--legacy-data-dir=', process.env.PLUGIN_DATA || '');
const SIDECAR_RUNTIME_FILE = path.join(DATA_DIR, 'sidecar-runtime.json');

// Release the Windows directory handle on PLUGIN_ROOT (which Antigravity sets as the MCP
// server's initial cwd) so uninstalling or upgrading the plugin never fails with EBUSY.
try {
  const curCwd = path.resolve(process.cwd()).toLowerCase();
  const rootAbs = path.resolve(PLUGIN_ROOT).toLowerCase();
  if (curCwd === rootAbs || curCwd.startsWith(rootAbs + path.sep)) {
    process.chdir(os.homedir());
  }
} catch {
  // ignore
}

// ---------------------------------------------------------------------------
// Lazy in-process engine (only created when the local Sidecar is unavailable)
// ---------------------------------------------------------------------------

let engine = null;

function getEngine() {
  if (!engine) {
    engine = createRunnerEngine({
      pluginRoot: PLUGIN_ROOT,
      dataDir: DATA_DIR,
      legacyDataDir: LEGACY_DATA_DIR,
      watchedFiles: [
        __filename,
        path.join(PLUGIN_ROOT, 'server', 'core.mjs'),
        path.join(PLUGIN_ROOT, 'ui', 'dist', 'app.html'),
      ],
    });
  }
  return engine;
}

// ---------------------------------------------------------------------------
// Sidecar bridge: route tool calls to the local 127.0.0.1 sidecar process.
// Falls back to the in-process engine when the sidecar is not running (e.g.
// Antigravity CLI or standalone smoke tests).
// ---------------------------------------------------------------------------

function readSidecarRuntime() {
  try {
    const raw = JSON.parse(fs.readFileSync(SIDECAR_RUNTIME_FILE, 'utf8'));
    const port = Number(raw?.port);
    if (Number.isInteger(port) && port > 0 && port < 65536) {
      return { port, token: typeof raw.token === 'string' ? raw.token : '' };
    }
  } catch {
    // missing / stale / corrupted runtime file
  }
  return null;
}

function postToSidecar({ port, token }, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
    };
    if (token) headers['X-Sidecar-Token'] = token;

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method: 'POST',
        path: '/api/tool',
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          text += chunk;
        });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            reject(new Error(`Sidecar HTTP ${res.statusCode}`));
            return;
          }
          try {
            resolve(JSON.parse(text));
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('Sidecar request timed out'));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function trySidecar(name, args, conversationId) {
  const runtime = readSidecarRuntime();
  if (!runtime) return null;

  const isWait = name === 'claude_wait_task' || name === 'codex_wait_task';
  // The sidecar enforces the panel's waitTimeoutSec (max 120s) internally and ignores
  // args.timeoutSec, so give the HTTP call a fixed safety margin: 120s + 20s = 140000ms.
  // Reading args.timeoutSec here would let a small caller value abort the request early.
  const timeoutMs = isWait ? MAX_WAIT_TIMEOUT_SEC * 1000 + 20000 : 60000;

  try {
    const result = await postToSidecar(
      runtime,
      { name, arguments: args, conversationId },
      timeoutMs
    );
    if (!result || typeof result !== 'object') return null;
    return {
      content: Array.isArray(result.content)
        ? result.content
        : [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result) }],
      ...(result.structuredContent !== undefined
        ? { structuredContent: result.structuredContent }
        : {}),
      ...(result.isError ? { isError: true } : {}),
    };
  } catch {
    // Sidecar not running / starting / crashed: fall through to the local engine.
    return null;
  }
}

async function dispatchTool(name, args, conversationId) {
  const proxied = await trySidecar(name, args, conversationId);
  if (proxied) return proxied;
  return getEngine().handleToolCall(name, args, { conversationId });
}

// ---------------------------------------------------------------------------
// MCP server: exactly the 9 model-facing tools. Panel-only app_* tools are
// served by the local Sidecar UI over /api/tool and are intentionally NOT
// advertised here (no ui:// resources, no remote shim.html entrypoints).
// ---------------------------------------------------------------------------

function readPluginVersion() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf8'));
    return typeof raw.version === 'string' && raw.version.trim() ? raw.version.trim() : '1.0.0';
  } catch {
    return '1.0.0';
  }
}

const server = new Server(
  {
    name: 'agy-claude-codex-runner',
    version: readPluginVersion(),
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

const CLAUDE_EFFORT_ENUM = Array.from(CLAUDE_VALID_EFFORTS);
const CLAUDE_MODE_ENUM = Array.from(CLAUDE_VALID_MODES);
const CODEX_EFFORT_ENUM = Array.from(CODEX_VALID_EFFORTS);
const CODEX_MODE_ENUM = Array.from(CODEX_VALID_MODES);

const TOOLS = [
  {
    name: 'open_panel',
    title: 'agy-Claude/Codex',
    description:
      'Open or focus the local agy-Claude/Codex sidebar panel. When the panel is already open it switches to the requested engine and focuses the given run on the next poll. All parameters are optional.',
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
  },
  {
    name: 'claude_start_task',
    title: 'Start Claude Code Task',
    description:
      'Start a Claude Code execution task asynchronously using the model, effort, and permission mode selected in the Claude Code UI (unless explicitly overridden). Returns immediately with runId and switches/focuses the panel to the Claude engine so the user can watch in real time. Follow up with claude_wait_task.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description:
            'Clear, structured task instructions, constraints, and acceptance criteria for Claude Code.',
        },
        title: {
          type: 'string',
          description: 'Short human-readable task title shown in the panel.',
        },
        cwd: {
          type: 'string',
          description:
            'Working directory absolute path for Claude Code. Defaults to panel setting or current workspace.',
        },
        resumeSessionId: {
          type: 'string',
          description:
            'Optional Claude Code sessionId to resume (--resume) in the same conversation context.',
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
          description:
            'Optional Ultracode mode override. Omit to respect the user toggle in the UI.',
        },
        permissionMode: {
          type: 'string',
          enum: CLAUDE_MODE_ENUM,
          description:
            'Optional permission mode override. Omit to respect the user selection in the UI.',
        },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'claude_wait_task',
    title: 'Wait for Claude Code Task',
    description:
      'Wait for a running Claude Code task to complete, returning its latest status, sessionId, modifiedFiles, recent steps, and final result. The wait interval is controlled by the panel setting "Antigravity 读取间隔" (5-120 seconds, default 45); the task returns immediately if it finishes early. If status is still "running", call this tool again.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'The runId returned by claude_start_task.' },
        timeoutSec: {
          type: 'number',
          description:
            'Deprecated optional max seconds to wait. Omit it — the server always uses the panel waitTimeoutSec setting and ignores this value.',
        },
      },
      required: ['runId'],
    },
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
  },
  {
    name: 'claude_get_config',
    title: 'Get Claude Code Panel Config',
    description:
      'Get the active Claude Code model, effort level, permission mode, defaultCwd, waitTimeoutSec (task wait interval, 5-120s), and available models currently configured in the panel.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'codex_start_task',
    title: 'Start Codex Task',
    description:
      'Start a Codex execution task asynchronously using the model, reasoning effort, and sandbox permission mode selected in the Codex UI (unless explicitly overridden). Returns immediately with runId and switches/focuses the panel to the Codex engine so the user can watch in real time. Follow up with codex_wait_task.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description:
            'Clear, structured task instructions, constraints, and acceptance criteria for Codex.',
        },
        title: {
          type: 'string',
          description: 'Short human-readable task title shown in the panel.',
        },
        cwd: {
          type: 'string',
          description:
            'Working directory absolute path for Codex. Defaults to panel setting or current workspace.',
        },
        resumeSessionId: {
          type: 'string',
          description:
            'Optional Codex thread/session id to resume (codex exec resume) in the same conversation context.',
        },
        model: {
          type: 'string',
          description: 'Optional model override. Omit to respect the user selection in the UI.',
        },
        effort: {
          type: 'string',
          enum: CODEX_EFFORT_ENUM,
          description:
            'Optional reasoning effort override. Omit to respect the user selection in the UI.',
        },
        fastMode: {
          type: 'boolean',
          description:
            'Optional Codex Fast mode (1.5x speed, service_tier="fast") override. Omit to respect the user toggle in the UI.',
        },
        permissionMode: {
          type: 'string',
          enum: CODEX_MODE_ENUM,
          description:
            'Optional sandbox permission mode override. Omit to respect the user selection in the UI.',
        },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'codex_wait_task',
    title: 'Wait for Codex Task',
    description:
      'Wait for a running Codex task to complete, returning its latest status, sessionId, modifiedFiles, recent steps, and final result. The wait interval is controlled by the panel setting "Antigravity 读取间隔" (5-120 seconds, default 45); the task returns immediately if it finishes early. If status is still "running", call this tool again.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'The runId returned by codex_start_task.' },
        timeoutSec: {
          type: 'number',
          description:
            'Deprecated optional max seconds to wait. Omit it — the server always uses the panel waitTimeoutSec setting and ignores this value.',
        },
      },
      required: ['runId'],
    },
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
  },
  {
    name: 'codex_get_config',
    title: 'Get Codex Panel Config',
    description:
      'Get the active Codex model, reasoning effort, fastMode (1.5x speed), sandbox permission mode, defaultCwd, waitTimeoutSec (task wait interval, 5-120s), and available models currently configured in the panel.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
];

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

function getRequestConversationId(req, extra) {
  const meta = req?.params?._meta || extra?._meta || {};
  const id = meta['antigravity.google/conversation_id'];
  return typeof id === 'string' ? id.trim() : '';
}

server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
  const name = req.params.name;
  const args = req.params.arguments || {};
  const conversationId = getRequestConversationId(req, extra);
  return dispatchTool(name, args, conversationId);
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`agy-claude-codex-runner fatal: ${err?.stack || err}\n`);
  process.exit(1);
});
