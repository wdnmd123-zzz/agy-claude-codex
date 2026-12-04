#!/usr/bin/env node
/**
 * Antigravity SessionStart & PreInvocation hook for agy-claude-codex:
 * Records the active Antigravity conversation's working directory into PLUGIN_DATA
 * so the agy-claude-codex MCP server can follow each conversation's workspace automatically.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const DATA_DIR = process.env.PLUGIN_DATA || path.join(PLUGIN_ROOT, '.data');
const STORE_FILE = path.join(DATA_DIR, 'conversation-cwds.json');
const MAX_ENTRIES = 100;

function isPluginInternalDir(p) {
  if (!p) return true;
  const norm = path.resolve(p).toLowerCase();
  return norm.includes(path.join('.gemini', 'config', 'plugins').toLowerCase());
}

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function pickValidCwd(payload) {
  const candidates = [];
  if (typeof payload?.cwd === 'string' && payload.cwd.trim()) {
    candidates.push(payload.cwd.trim());
  }
  if (Array.isArray(payload?.workspacePaths)) {
    for (const wp of payload.workspacePaths) {
      if (typeof wp === 'string' && wp.trim()) candidates.push(wp.trim());
    }
  }
  for (const c of candidates) {
    try {
      const resolved = path.resolve(c);
      if (!isPluginInternalDir(resolved) && fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
        return resolved;
      }
    } catch {
      // try next
    }
  }
  return '';
}

function main() {
  const raw = readStdin().trim();
  if (!raw) return;

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return;
  }

  const conversationId = typeof payload?.conversationId === 'string' ? payload.conversationId.trim() : '';
  const cwd = pickValidCwd(payload);
  if (!cwd) return;

  let store = { latest: null, byConversation: {} };
  try {
    if (fs.existsSync(STORE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        store = {
          latest: parsed.latest || null,
          byConversation: parsed.byConversation && typeof parsed.byConversation === 'object' ? parsed.byConversation : {},
        };
      }
    }
  } catch {
    store = { latest: null, byConversation: {} };
  }

  const now = Date.now();
  const prev = conversationId ? store.byConversation[conversationId] : null;
  if (
    prev &&
    prev.cwd === cwd &&
    store.latest?.conversationId === conversationId &&
    store.latest?.cwd === cwd &&
    now - (prev.updatedAt || 0) < 10_000
  ) {
    return;
  }

  const workspacePaths = Array.isArray(payload?.workspacePaths)
    ? payload.workspacePaths.filter((x) => typeof x === 'string' && x.trim()).map((x) => path.resolve(x.trim()))
    : [cwd];

  if (conversationId) {
    store.byConversation[conversationId] = {
      cwd,
      workspacePaths,
      updatedAt: now,
    };
  }
  store.latest = {
    conversationId: conversationId || store.latest?.conversationId || '',
    cwd,
    updatedAt: now,
  };

  // Prune oldest entries to keep the file compact
  const entries = Object.entries(store.byConversation);
  if (entries.length > MAX_ENTRIES) {
    entries.sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
    store.byConversation = Object.fromEntries(entries.slice(0, MAX_ENTRIES));
  }

  fs.mkdirSync(DATA_DIR, { recursive: true });
  const serialized = JSON.stringify(store, null, 2);
  const tmpFile = `${STORE_FILE}.tmp.${process.pid}`;
  try {
    fs.writeFileSync(tmpFile, serialized, 'utf8');
    fs.renameSync(tmpFile, STORE_FILE);
  } catch {
    try {
      fs.writeFileSync(STORE_FILE, serialized, 'utf8');
    } catch {
      // never fail hook
    }
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch {
      // ignore
    }
  }
}

try {
  main();
} catch {
  // Never block Antigravity conversation lifecycle
}
process.stdout.write('{}\n');
