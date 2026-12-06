import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createRunnerEngine, defaultDataDir } from '../../server/core.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..', '..');
const STARTED_AT = Date.now();

const DATA_DIR = path.resolve(
  process.env.AGY_CLAUDE_CODEX_DATA_DIR || defaultDataDir()
);
const RUNTIME_FILE = path.join(DATA_DIR, 'sidecar-runtime.json');

function installEpipeGuard() {
  const isEpipe = (err) => err?.code === 'EPIPE';
  for (const stream of [process.stdout, process.stderr]) {
    stream?.on?.('error', (err) => {
      if (!isEpipe(err)) throw err;
    });
  }
  const onFatal = (err) => {
    if (isEpipe(err)) return;
    try {
      console.error('[agy-claude-codex] fatal:', err);
    } catch {
      // ignore
    }
    process.exit(1);
  };
  process.on('uncaughtException', onFatal);
  process.on('unhandledRejection', onFatal);
}

function writeRuntimeFile(payload) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${RUNTIME_FILE}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
  fs.renameSync(tmp, RUNTIME_FILE);
  try {
    fs.chmodSync(RUNTIME_FILE, 0o600);
  } catch {
    // Windows ignores POSIX modes
  }
}

let cleanedUp = false;

function cleanupRuntimeFile() {
  if (cleanedUp) return;
  cleanedUp = true;
  try {
    const raw = JSON.parse(fs.readFileSync(RUNTIME_FILE, 'utf8'));
    if (raw && raw.pid === process.pid) {
      fs.unlinkSync(RUNTIME_FILE);
    }
  } catch {
    // missing / not ours / already removed
  }
}

async function startServer() {
  installEpipeGuard();

  const engine = createRunnerEngine({
    pluginRoot: PLUGIN_ROOT,
    dataDir: DATA_DIR,
    legacyDataDir: process.env.PLUGIN_DATA || '',
    watchedFiles: [
      __filename,
      path.join(PLUGIN_ROOT, 'server', 'core.mjs'),
      path.join(PLUGIN_ROOT, 'server', 'updater.mjs'),
      path.join(PLUGIN_ROOT, 'server', 'dist', 'index.mjs'),
      path.join(PLUGIN_ROOT, 'ui', 'dist', 'app.html'),
    ],
  });

  const { SidecarApp } = await import('sidecar_sdk');
  const app = new SidecarApp();

  app.page('/', () => engine.getUiHtml());
  app.page('/index.html', () => engine.getUiHtml());

  app.api(
    '/api/health',
    () => ({ ok: true, pid: process.pid, startedAt: STARTED_AT }),
    'GET'
  );

  app.api(
    '/api/tool',
    async (data = {}) => {
      const name = String(data.name || '');
      const args = data.arguments && typeof data.arguments === 'object' ? data.arguments : {};
      const conversationId = String(
        data.conversationId || app.config?.conversationId || ''
      ).trim();
      const workspaceCwd = String(data.workspaceCwd || '');
      const callOptions = { conversationId, workspaceCwd };

      // Backend refresh: reload models/skills, ask the host to restart the MCP
      // runner, then exit so `restart_policy: "always"` relaunches this sidecar
      // with the new code. The Sidecar process carries the host LS address/CSRF.
      if (
        (name === 'app_refresh_plugin' || name === 'app_reload_plugin') &&
        args.restartServer === true
      ) {
        const result = await engine.handleToolCall(
          'app_refresh_plugin',
          { ...args, restartServer: false },
          callOptions
        );
        const restart = engine.requestHostRefresh(120);
        if (result && typeof result === 'object') {
          result.structuredContent = {
            ...(result.structuredContent || {}),
            restart,
          };
        }
        setTimeout(() => process.exit(0), 350);
        return result;
      }

      if (name === 'app_apply_plugin_update') {
        const result = await engine.handleToolCall(name, args, callOptions);
        if (!result?.isError && result?.structuredContent?.requiresRestart) {
          const restart = engine.requestHostRefresh(120);
          result.structuredContent = {
            ...(result.structuredContent || {}),
            restart,
            restarting: true,
          };
          setTimeout(() => process.exit(0), 350);
        }
        return result;
      }

      return engine.handleToolCall(name, args, callOptions);
    },
    'POST'
  );

  let server = null;
  const shutdown = () => {
    cleanupRuntimeFile();
    try {
      engine.dispose();
    } catch {
      // ignore
    }
    if (server) {
      try {
        server.close(() => process.exit(0));
      } catch {
        // ignore
      }
    }
    setTimeout(() => process.exit(0), 1000).unref?.();
  };

  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.once(sig, shutdown);
  }
  process.on('exit', cleanupRuntimeFile);

  server = await app.run();
  const port = server.address()?.port;

  writeRuntimeFile({
    port,
    token: process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '',
    pid: process.pid,
    startedAt: STARTED_AT,
  });
}

startServer().catch((err) => {
  try {
    console.error('[agy-claude-codex] sidecar fatal:', err?.stack || err);
  } catch {
    // ignore
  }
  process.exit(1);
});
