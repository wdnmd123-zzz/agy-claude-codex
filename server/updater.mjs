import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const UPDATE_BRANCH = 'main';
const DEFAULT_OWNER = 'wdnmd123-zzz';
const DEFAULT_REPO = 'agy-claude-codex';
const DEFAULT_PLUGIN_SUBDIR = 'agy-claude-codex';
const UPDATE_META_FILENAME = '.agy-update-meta.json';
const RELEASE_MANIFEST_ASSET = 'release-manifest.json';
const DEFAULT_RELEASE_ASSET = 'agy-claude-codex.tar.gz';

const REQUIRED_PLUGIN_FILES = [
  'plugin.json',
  'mcp_config.json',
  'server/dist/index.mjs',
  'ui/dist/app.html',
  'sidecars/agy_claude_codex/server.mjs',
  'sidecars/agy_claude_codex/sidecar.json',
];
const PROTECTED_TOP_ENTRIES = new Set(['.git', 'node_modules', UPDATE_META_FILENAME]);

function parseGithubSlug(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  const trimmed = rawUrl.trim();
  const httpsMatch = trimmed.match(
    /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/.*)?$/i
  );
  if (httpsMatch) {
    return { owner: httpsMatch[1], repo: httpsMatch[2] };
  }
  const sshMatch = trimmed.match(
    /^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/i
  );
  if (sshMatch) {
    return { owner: sshMatch[1], repo: sshMatch[2] };
  }
  return null;
}

export function readPluginMeta(pluginRoot) {
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'plugin.json'), 'utf8'));
  } catch {
    raw = {};
  }
  const repoField =
    typeof raw.repository === 'string'
      ? raw.repository
      : typeof raw.repository?.url === 'string'
        ? raw.repository.url
        : '';
  const homepageField = typeof raw.homepage === 'string' ? raw.homepage.trim() : '';
  const slug =
    parseGithubSlug(repoField) ||
    parseGithubSlug(homepageField) || {
      owner: DEFAULT_OWNER,
      repo: DEFAULT_REPO,
    };
  const githubUrl =
    homepageField && /^https:\/\/github\.com\//i.test(homepageField)
      ? homepageField.replace(/\/+$/, '')
      : `https://github.com/${slug.owner}/${slug.repo}`;
  const repoUrl = `https://github.com/${slug.owner}/${slug.repo}.git`;

  return {
    name: typeof raw.name === 'string' ? raw.name : DEFAULT_PLUGIN_SUBDIR,
    displayName: typeof raw.displayName === 'string' ? raw.displayName : 'agy-Claude/Codex',
    version: typeof raw.version === 'string' ? raw.version : '',
    owner: slug.owner,
    repo: slug.repo,
    branch: UPDATE_BRANCH,
    githubUrl,
    repoUrl,
  };
}

export function isAllowedGithubUrl(url, meta) {
  if (typeof url !== 'string' || !url.trim()) return false;
  let parsed;
  try {
    parsed = new URL(url.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.hostname.toLowerCase() !== 'github.com') return false;
  const repoPrefix = `/${meta.owner}/${meta.repo}`.toLowerCase();
  const pathname = parsed.pathname.replace(/\/+$/, '').toLowerCase();
  return pathname === repoPrefix || pathname.startsWith(`${repoPrefix}/`);
}

export function openExternalUrl(url) {
  return new Promise((resolve, reject) => {
    let command;
    let args;
    if (process.platform === 'win32') {
      command = 'rundll32.exe';
      args = ['url.dll,FileProtocolHandler', url];
    } else if (process.platform === 'darwin') {
      command = 'open';
      args = [url];
    } else {
      command = 'xdg-open';
      args = [url];
    }

    let child;
    try {
      child = spawn(command, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch (err) {
      reject(err);
      return;
    }

    let settled = false;
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    child.once('spawn', () => {
      if (settled) return;
      settled = true;
      try {
        child.unref();
      } catch {
        // ignore
      }
      resolve({ ok: true, url });
    });
  });
}

function runCommand(command, args, { cwd, timeoutMs = 30_000, env } = {}) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let child;
    try {
      child = spawn(command, args, {
        cwd: cwd || undefined,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          ...(env || {}),
        },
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
      const err = new Error(`命令执行超时: ${command} ${args[0] || ''}`.trim());
      err.code = 'ETIMEDOUT';
      reject(err);
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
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

function hasEnvProxy() {
  return Boolean(
    process.env.HTTPS_PROXY ||
      process.env.https_proxy ||
      process.env.HTTP_PROXY ||
      process.env.http_proxy ||
      process.env.ALL_PROXY ||
      process.env.all_proxy
  );
}

async function detectGitConfiguredProxy() {
  for (const key of ['https.proxy', 'http.proxy']) {
    try {
      const res = await runCommand('git', ['config', '--get', key], { timeoutMs: 2500 });
      if (res.code === 0 && res.stdout.trim()) {
        return res.stdout.trim();
      }
    } catch {
      // ignore
    }
  }
  return '';
}

async function curlFetchToFile(url, destPath, { timeoutMs = 30_000, headers = {}, proxy = '' } = {}) {
  const curlBin = process.platform === 'win32' ? 'curl.exe' : 'curl';
  const args = [
    '-fsSL',
    '--max-time',
    String(Math.max(5, Math.ceil(timeoutMs / 1000))),
    '-A',
    'agy-claude-codex-plugin',
  ];
  for (const [k, v] of Object.entries(headers || {})) {
    args.push('-H', `${k}: ${v}`);
  }
  if (proxy) {
    args.push('--proxy', proxy);
  }
  args.push('-o', destPath, url);
  const res = await runCommand(curlBin, args, { timeoutMs: timeoutMs + 5000 });
  if (res.code !== 0) {
    const err = new Error((res.stderr || res.stdout || `curl exit ${res.code}`).trim());
    if (/\b404\b/.test(err.message)) err.status = 404;
    throw err;
  }
}

async function httpGetJson(url, { timeoutMs = 12_000, headers = {} } = {}) {
  const tryFetch = async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, 10_000));
    try {
      const res = await fetch(url, {
        method: 'GET',
        redirect: 'follow',
        headers: {
          'User-Agent': 'agy-claude-codex-plugin',
          ...headers,
        },
        signal: controller.signal,
      });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  };

  const tryCurl = async () => {
    const curlBin = process.platform === 'win32' ? 'curl.exe' : 'curl';
    const baseArgs = [
      '-fsSL',
      '--connect-timeout',
      '8',
      '--max-time',
      String(Math.max(5, Math.ceil(timeoutMs / 1000))),
      '-A',
      'agy-claude-codex-plugin',
    ];
    for (const [k, v] of Object.entries(headers || {})) {
      baseArgs.push('-H', `${k}: ${v}`);
    }
    const res = await runCommand(curlBin, [...baseArgs, url], { timeoutMs: timeoutMs + 5000 });
    if (res.code === 0 && res.stdout.trim()) {
      return JSON.parse(res.stdout);
    }
    if (/\b404\b/.test(res.stderr || '')) {
      const e404 = new Error('HTTP 404');
      e404.status = 404;
      throw e404;
    }
    const gitProxy = await detectGitConfiguredProxy();
    if (gitProxy) {
      const pRes = await runCommand(curlBin, [...baseArgs, '--proxy', gitProxy, url], {
        timeoutMs: timeoutMs + 5000,
      });
      if (pRes.code === 0 && pRes.stdout.trim()) {
        return JSON.parse(pRes.stdout);
      }
      if (/\b404\b/.test(pRes.stderr || '')) {
        const e404 = new Error('HTTP 404');
        e404.status = 404;
        throw e404;
      }
    }
    throw new Error((res.stderr || '网络请求失败').trim());
  };

  const first = hasEnvProxy() ? tryCurl : tryFetch;
  const second = hasEnvProxy() ? tryFetch : tryCurl;
  let firstErr = null;
  try {
    return await first();
  } catch (err) {
    if (err?.status === 404) throw err;
    firstErr = err;
  }
  try {
    return await second();
  } catch (err) {
    if (err?.status === 404) throw err;
    throw new Error(err?.message || firstErr?.message || '网络请求失败');
  }
}

async function downloadUrlToFile(url, destPath, { timeoutMs = 90_000 } = {}) {
  const tryFetch = async () => {
    const controller = new AbortController();
    // Fast header timeout (10s) so blackholed direct connections fall back to curl quickly;
    // once headers arrive, extend to full download timeout.
    let timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const res = await fetch(url, {
        method: 'GET',
        redirect: 'follow',
        headers: { 'User-Agent': 'agy-claude-codex-plugin' },
        signal: controller.signal,
      });
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(), timeoutMs);
      if (!res.ok) {
        const err = new Error(`下载 Release 失败 (HTTP ${res.status})`);
        err.status = res.status;
        throw err;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(destPath, buf);
    } finally {
      clearTimeout(timer);
    }
  };

  const tryCurl = async () => {
    try {
      await curlFetchToFile(url, destPath, { timeoutMs });
      return;
    } catch (curlErr) {
      if (curlErr?.status === 404) throw curlErr;
      const gitProxy = await detectGitConfiguredProxy();
      if (gitProxy) {
        await curlFetchToFile(url, destPath, { timeoutMs, proxy: gitProxy });
        return;
      }
      throw curlErr;
    }
  };

  const first = hasEnvProxy() ? tryCurl : tryFetch;
  const second = hasEnvProxy() ? tryFetch : tryCurl;
  let firstErr = null;
  try {
    await first();
    return;
  } catch (err) {
    if (err?.status === 404) throw err;
    firstErr = err;
  }
  try {
    await second();
  } catch (err) {
    if (err?.status === 404) throw err;
    throw new Error(
      `下载 Release 失败: ${err?.message || firstErr?.message || '网络连接失败'}`
    );
  }
}

export function readStoredUpdateMeta(pluginRoot) {
  try {
    const raw = JSON.parse(
      fs.readFileSync(path.join(pluginRoot, UPDATE_META_FILENAME), 'utf8')
    );
    if (!raw || typeof raw !== 'object') return null;
    const commitSha =
      typeof raw.commitSha === 'string' && /^[0-9a-f]{7,40}$/i.test(raw.commitSha.trim())
        ? raw.commitSha.trim().toLowerCase()
        : '';
    return {
      repoUrl: typeof raw.repoUrl === 'string' ? raw.repoUrl : '',
      branch: typeof raw.branch === 'string' && raw.branch ? raw.branch : UPDATE_BRANCH,
      tag: typeof raw.tag === 'string' ? raw.tag : '',
      releaseKey: typeof raw.releaseKey === 'string' ? raw.releaseKey : '',
      commitSha,
      shortSha:
        typeof raw.shortSha === 'string' && raw.shortSha
          ? raw.shortSha.trim().toLowerCase()
          : commitSha
            ? commitSha.slice(0, 7)
            : '',
      commitMessage: typeof raw.commitMessage === 'string' ? raw.commitMessage : '',
      commitDate: typeof raw.commitDate === 'string' ? raw.commitDate : '',
      publishedAt: typeof raw.publishedAt === 'string' ? raw.publishedAt : '',
      version: typeof raw.version === 'string' ? raw.version : '',
      updatedAt: Number(raw.updatedAt) || 0,
      managedFiles: Array.isArray(raw.managedFiles)
        ? raw.managedFiles.filter((f) => typeof f === 'string' && f.trim())
        : [],
    };
  } catch {
    return null;
  }
}

function writeStoredUpdateMeta(pluginRoot, payload) {
  const filePath = path.join(pluginRoot, UPDATE_META_FILENAME);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function samePath(a, b) {
  try {
    const ra = fs.realpathSync(a);
    const rb = fs.realpathSync(b);
    return process.platform === 'win32'
      ? ra.toLowerCase() === rb.toLowerCase()
      : ra === rb;
  } catch {
    const pa = path.resolve(a);
    const pb = path.resolve(b);
    return process.platform === 'win32'
      ? pa.toLowerCase() === pb.toLowerCase()
      : pa === pb;
  }
}

async function detectGitInstall(pluginRoot) {
  try {
    const top = await runCommand('git', ['-C', pluginRoot, 'rev-parse', '--show-toplevel'], {
      timeoutMs: 5000,
    });
    if (top.code !== 0) return null;
    const repoRoot = top.stdout.trim();
    if (!repoRoot) return null;

    const rootPluginJson = path.join(repoRoot, 'plugin.json');
    const subPluginJson = path.join(repoRoot, DEFAULT_PLUGIN_SUBDIR, 'plugin.json');
    const targetPluginJson = path.join(pluginRoot, 'plugin.json');
    const matchesRepo =
      (fs.existsSync(rootPluginJson) && samePath(rootPluginJson, targetPluginJson)) ||
      (fs.existsSync(subPluginJson) && samePath(subPluginJson, targetPluginJson));
    if (!matchesRepo) return null;

    const [headRes, branchRes, statusRes] = await Promise.all([
      runCommand('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], { timeoutMs: 5000 }),
      runCommand('git', ['-C', repoRoot, 'rev-parse', '--abbrev-ref', 'HEAD'], {
        timeoutMs: 5000,
      }),
      runCommand('git', ['-C', repoRoot, 'status', '--porcelain'], { timeoutMs: 5000 }),
    ]);
    const commitSha = headRes.code === 0 ? headRes.stdout.trim().toLowerCase() : '';
    const branch = branchRes.code === 0 ? branchRes.stdout.trim() : '';
    const dirty = statusRes.code === 0 && Boolean(statusRes.stdout.trim());

    return {
      mode: 'git',
      repoRoot,
      branch,
      commitSha,
      shortSha: commitSha ? commitSha.slice(0, 7) : '',
      releaseKey: '',
      dirty,
      updatedAt: 0,
    };
  } catch {
    return null;
  }
}

export async function getLocalUpdateInfo(pluginRoot) {
  const gitInfo = await detectGitInstall(pluginRoot);
  if (gitInfo) return gitInfo;
  const stored = readStoredUpdateMeta(pluginRoot);
  return {
    mode: 'copy',
    repoRoot: null,
    branch: stored?.branch || UPDATE_BRANCH,
    commitSha: stored?.commitSha || '',
    shortSha: stored?.shortSha || '',
    releaseKey: stored?.releaseKey || '',
    dirty: false,
    updatedAt: stored?.updatedAt || 0,
  };
}

function bufferCrlfToLf(buf) {
  const out = Buffer.allocUnsafe(buf.length);
  let j = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0x0d && i + 1 < buf.length && buf[i + 1] === 0x0a) continue;
    out[j++] = buf[i];
  }
  return j === buf.length ? buf : out.subarray(0, j);
}

function normalizedFileSha256(filePath) {
  try {
    const raw = fs.readFileSync(filePath);
    return crypto.createHash('sha256').update(bufferCrlfToLf(raw)).digest('hex');
  } catch {
    return '';
  }
}

function fileSha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function verifyLocalFilesAgainstManifest(pluginRoot, fileHashes) {
  if (!fileHashes || typeof fileHashes !== 'object') {
    return { checked: false, matched: false };
  }
  const entries = Object.entries(fileHashes).filter(
    ([rel, hash]) => typeof rel === 'string' && typeof hash === 'string' && /^[0-9a-f]{64}$/i.test(hash)
  );
  if (entries.length < 3) return { checked: false, matched: false };
  for (const [rel, expectedHash] of entries) {
    const localPath = path.join(pluginRoot, ...rel.split('/'));
    const actual = normalizedFileSha256(localPath);
    if (!actual || actual !== expectedHash.toLowerCase()) {
      return { checked: true, matched: false };
    }
  }
  return { checked: true, matched: true };
}

export async function fetchLatestRelease(meta) {
  const releaseUrl = `${meta.githubUrl}/releases/latest`;
  const manifestUrl = `${meta.githubUrl}/releases/latest/download/${RELEASE_MANIFEST_ASSET}`;
  let manifestErr = null;

  // Primary: direct Release CDN manifest (no 60/hr GitHub REST API rate limit)
  try {
    const data = await httpGetJson(manifestUrl, { timeoutMs: 12_000 });
    const commitSha =
      typeof data?.commitSha === 'string' && /^[0-9a-f]{7,40}$/i.test(data.commitSha.trim())
        ? data.commitSha.trim().toLowerCase()
        : '';
    const assetName =
      typeof data?.assetName === 'string' && data.assetName.trim()
        ? data.assetName.trim()
        : DEFAULT_RELEASE_ASSET;
    const tag = typeof data?.tag === 'string' && data.tag.trim() ? data.tag.trim() : 'latest';
    const publishedAt = typeof data?.publishedAt === 'string' ? data.publishedAt : '';
    const sha256 =
      typeof data?.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(data.sha256.trim())
        ? data.sha256.trim().toLowerCase()
        : '';
    const releaseKey = commitSha || sha256 || `${tag}:${publishedAt}`;
    const downloadUrl =
      tag && tag !== 'latest'
        ? `${meta.githubUrl}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(assetName)}`
        : `${meta.githubUrl}/releases/latest/download/${encodeURIComponent(assetName)}`;
    return {
      source: 'release-manifest',
      tag,
      version: typeof data?.version === 'string' ? data.version : meta.version,
      commitSha,
      shortSha: commitSha ? commitSha.slice(0, 7) : '',
      commitMessage: typeof data?.commitMessage === 'string' ? data.commitMessage : '',
      commitDate: typeof data?.commitDate === 'string' ? data.commitDate : '',
      publishedAt,
      releaseUrl: tag && tag !== 'latest' ? `${meta.githubUrl}/releases/tag/${encodeURIComponent(tag)}` : releaseUrl,
      assetName,
      downloadUrl,
      sha256,
      releaseKey,
      fileHashes: data?.fileHashes && typeof data.fileHashes === 'object' ? data.fileHashes : null,
      managedFiles: Array.isArray(data?.managedFiles)
        ? data.managedFiles.filter((f) => typeof f === 'string' && f.trim())
        : [],
    };
  } catch (err) {
    manifestErr = err;
  }

  // Fallback: GitHub Releases REST API
  const apiUrl = `https://api.github.com/repos/${encodeURIComponent(meta.owner)}/${encodeURIComponent(meta.repo)}/releases/latest`;
  try {
    const data = await httpGetJson(apiUrl, {
      timeoutMs: 12_000,
      headers: { Accept: 'application/vnd.github+json' },
    });
    const assets = Array.isArray(data?.assets) ? data.assets : [];
    const tarAsset =
      assets.find((a) => a?.name === DEFAULT_RELEASE_ASSET && a?.browser_download_url) ||
      assets.find((a) => typeof a?.name === 'string' && a.name.endsWith('.tar.gz') && a?.browser_download_url);
    const downloadUrl = tarAsset?.browser_download_url || data?.tarball_url || '';
    if (!downloadUrl) {
      throw new Error('Release 中未找到可下载的压缩包');
    }
    const tag = typeof data?.tag_name === 'string' && data.tag_name ? data.tag_name : 'latest';
    const publishedAt =
      (typeof tarAsset?.updated_at === 'string' && tarAsset.updated_at) ||
      (typeof data?.published_at === 'string' && data.published_at) ||
      '';
    const releaseKey = `${tag}:${tarAsset?.id || data?.id || ''}:${publishedAt}`;
    return {
      source: 'github-release-api',
      tag,
      version: tag.replace(/^v/i, '') || meta.version,
      commitSha: '',
      shortSha: '',
      commitMessage: typeof data?.name === 'string' ? data.name : '',
      commitDate: publishedAt,
      publishedAt,
      releaseUrl: typeof data?.html_url === 'string' && data.html_url ? data.html_url : releaseUrl,
      assetName: tarAsset?.name || DEFAULT_RELEASE_ASSET,
      downloadUrl,
      sha256: '',
      releaseKey,
      fileHashes: null,
      managedFiles: [],
    };
  } catch (apiErr) {
    if (manifestErr?.status === 404 && apiErr?.status === 404) {
      throw new Error('远程仓库尚未发布可用的 GitHub Release，请稍后重试');
    }
    throw new Error(
      `检查 Release 更新失败: ${apiErr?.message || manifestErr?.message || '网络连接失败'}`
    );
  }
}

export async function checkPluginUpdate(pluginRoot) {
  const meta = readPluginMeta(pluginRoot);
  const [local, remote] = await Promise.all([
    getLocalUpdateInfo(pluginRoot),
    fetchLatestRelease(meta),
  ]);

  let status;
  if (local.commitSha && remote.commitSha) {
    if (local.commitSha === remote.commitSha) {
      status = 'up-to-date';
    } else {
      status = 'update-available';
      if (local.mode === 'git' && local.repoRoot) {
        const anc = await runCommand(
          'git',
          ['-C', local.repoRoot, 'merge-base', '--is-ancestor', remote.commitSha, local.commitSha],
          { timeoutMs: 4000 }
        ).catch(() => null);
        if (anc && anc.code === 0) {
          status = 'ahead';
        }
      }
    }
  } else if (!local.commitSha && local.mode === 'copy' && remote.fileHashes) {
    const verified = verifyLocalFilesAgainstManifest(pluginRoot, remote.fileHashes);
    if (verified.checked && verified.matched) {
      const now = Date.now();
      local.commitSha = remote.commitSha;
      local.shortSha = remote.shortSha;
      local.releaseKey = remote.releaseKey;
      local.updatedAt = now;
      try {
        writeStoredUpdateMeta(pluginRoot, {
          repoUrl: meta.repoUrl,
          branch: meta.branch,
          tag: remote.tag,
          releaseChannel: 'release',
          releaseKey: remote.releaseKey,
          commitSha: remote.commitSha,
          shortSha: remote.shortSha,
          commitMessage: remote.commitMessage,
          commitDate: remote.commitDate,
          publishedAt: remote.publishedAt,
          version: meta.version,
          updatedAt: now,
          managedFiles: remote.managedFiles,
        });
      } catch {
        // ignore if pluginRoot is read-only
      }
      status = 'up-to-date';
    } else {
      status = 'update-available';
    }
  } else if (local.releaseKey && remote.releaseKey && local.releaseKey === remote.releaseKey) {
    status = 'up-to-date';
  } else {
    status = 'update-available';
  }

  return {
    checkedAt: Date.now(),
    channel: 'release',
    tag: remote.tag,
    branch: meta.branch,
    githubUrl: meta.githubUrl,
    releaseUrl: remote.releaseUrl,
    version: meta.version,
    remoteVersion: remote.version,
    mode: local.mode,
    dirty: Boolean(local.dirty),
    localCommit: local.commitSha || null,
    localShortCommit: local.shortSha || null,
    remoteCommit: remote.commitSha || null,
    remoteShortCommit: remote.shortSha || null,
    releaseKey: remote.releaseKey,
    publishedAt: remote.publishedAt || '',
    source: remote.source,
    status,
    hasUpdate: status === 'update-available',
  };
}

function listRelativeFiles(rootDir, relBase = '') {
  const out = [];
  const entries = fs.readdirSync(path.join(rootDir, relBase), { withFileTypes: true });
  for (const entry of entries) {
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (!relBase && PROTECTED_TOP_ENTRIES.has(entry.name)) continue;
    if (entry.isDirectory()) {
      out.push(...listRelativeFiles(rootDir, rel));
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

function locateSourcePluginDir(extractDir, expectedSubdir) {
  if (fs.existsSync(path.join(extractDir, 'plugin.json'))) {
    return extractDir;
  }
  const nested = path.join(extractDir, expectedSubdir || DEFAULT_PLUGIN_SUBDIR);
  if (fs.existsSync(path.join(nested, 'plugin.json'))) {
    return nested;
  }
  const topDirs = fs
    .readdirSync(extractDir, { withFileTypes: true })
    .filter((d) => d.isDirectory());
  if (topDirs.length === 1) {
    const single = path.join(extractDir, topDirs[0].name);
    if (fs.existsSync(path.join(single, 'plugin.json'))) {
      return single;
    }
    const singleNested = path.join(single, expectedSubdir || DEFAULT_PLUGIN_SUBDIR);
    if (fs.existsSync(path.join(singleNested, 'plugin.json'))) {
      return singleNested;
    }
  }
  return null;
}

async function validatePluginDir(srcDir) {
  const missing = REQUIRED_PLUGIN_FILES.filter(
    (rel) => !fs.existsSync(path.join(srcDir, ...rel.split('/')))
  );
  if (missing.length > 0) {
    throw new Error(`Release 包缺少必要文件: ${missing.join(', ')}`);
  }
  try {
    JSON.parse(fs.readFileSync(path.join(srcDir, 'plugin.json'), 'utf8'));
  } catch (err) {
    throw new Error(`Release plugin.json 解析失败: ${err?.message || err}`);
  }
  for (const jsRel of ['server/dist/index.mjs', 'sidecars/agy_claude_codex/server.mjs']) {
    const target = path.join(srcDir, ...jsRel.split('/'));
    const check = await runCommand(process.execPath, ['--check', target], { timeoutMs: 15_000 });
    if (check.code !== 0) {
      throw new Error(
        `Release 脚本语法校验失败 (${jsRel}): ${(check.stderr || check.stdout || '').trim()}`
      );
    }
  }
}

function pruneEmptyParents(filePath, stopDir) {
  let cur = path.dirname(filePath);
  const stopResolved = path.resolve(stopDir);
  while (cur && path.resolve(cur) !== stopResolved && path.resolve(cur).startsWith(stopResolved)) {
    try {
      if (fs.readdirSync(cur).length > 0) break;
      fs.rmdirSync(cur);
      cur = path.dirname(cur);
    } catch {
      break;
    }
  }
}

function syncDirectoryFiles(srcDir, dstDir, previousManagedFiles) {
  const nextFiles = listRelativeFiles(srcDir);
  const nextSet = new Set(nextFiles);

  for (const rel of nextFiles) {
    const srcPath = path.join(srcDir, ...rel.split('/'));
    const dstPath = path.join(dstDir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(dstPath), { recursive: true });
    fs.copyFileSync(srcPath, dstPath);
  }

  for (const oldRel of previousManagedFiles || []) {
    if (nextSet.has(oldRel)) continue;
    const topSeg = oldRel.split('/')[0];
    if (PROTECTED_TOP_ENTRIES.has(topSeg)) continue;
    const oldPath = path.join(dstDir, ...oldRel.split('/'));
    try {
      if (fs.existsSync(oldPath) && fs.statSync(oldPath).isFile()) {
        fs.unlinkSync(oldPath);
        pruneEmptyParents(oldPath, dstDir);
      }
    } catch {
      // ignore EBUSY / EPERM on cleanup
    }
  }

  return nextFiles;
}

let activeUpdatePromise = null;

export function applyPluginUpdate({ pluginRoot, dataDir, force = false }) {
  if (activeUpdatePromise) return activeUpdatePromise;

  const job = (async () => {
    const meta = readPluginMeta(pluginRoot);
    const local = await getLocalUpdateInfo(pluginRoot);
    if (local.mode === 'git' && local.dirty) {
      throw new Error('插件目录位于 Git 仓库且存在未提交改动，已取消更新以避免覆盖本地修改');
    }

    const remote = await fetchLatestRelease(meta);
    const sameCommit =
      !force &&
      ((local.commitSha && remote.commitSha && local.commitSha === remote.commitSha) ||
        (local.releaseKey && remote.releaseKey && local.releaseKey === remote.releaseKey));
    if (sameCommit) {
      return {
        updated: false,
        alreadyUpToDate: true,
        requiresRestart: false,
        channel: 'release',
        tag: remote.tag,
        branch: meta.branch,
        beforeCommit: local.commitSha || null,
        afterCommit: remote.commitSha || null,
        shortCommit: remote.shortSha || '',
        releaseKey: remote.releaseKey,
        publishedAt: remote.publishedAt,
        version: meta.version,
        githubUrl: meta.githubUrl,
        releaseUrl: remote.releaseUrl,
      };
    }

    const stagingRoot = path.join(dataDir, '.update-staging');
    const stagingDir = path.join(
      stagingRoot,
      `release-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
    );
    const tarPath = path.join(stagingDir, remote.assetName || DEFAULT_RELEASE_ASSET);
    const extractDir = path.join(stagingDir, 'extract');
    fs.mkdirSync(extractDir, { recursive: true });

    try {
      await downloadUrlToFile(remote.downloadUrl, tarPath, { timeoutMs: 90_000 });

      if (remote.sha256) {
        const actualSha = fileSha256(tarPath);
        if (actualSha !== remote.sha256) {
          throw new Error('Release 安装包 SHA-256 校验失败，已中止更新');
        }
      }

      const tarRes = await runCommand('tar', ['-xzf', tarPath, '-C', extractDir], {
        timeoutMs: 60_000,
      });
      if (tarRes.code !== 0) {
        throw new Error(`解压 Release 包失败: ${(tarRes.stderr || tarRes.stdout || '').trim()}`);
      }

      const srcPluginDir = locateSourcePluginDir(extractDir, meta.name);
      if (!srcPluginDir) {
        throw new Error('Release 包中未找到插件清单 (plugin.json)');
      }
      await validatePluginDir(srcPluginDir);

      const prevStored = readStoredUpdateMeta(pluginRoot);
      const managedFiles = syncDirectoryFiles(
        srcPluginDir,
        pluginRoot,
        prevStored?.managedFiles || []
      );
      const afterMeta = readPluginMeta(pluginRoot);

      writeStoredUpdateMeta(pluginRoot, {
        repoUrl: meta.repoUrl,
        branch: meta.branch,
        tag: remote.tag,
        releaseChannel: 'release',
        releaseKey: remote.releaseKey,
        commitSha: remote.commitSha,
        shortSha: remote.shortSha,
        commitMessage: remote.commitMessage,
        commitDate: remote.commitDate,
        publishedAt: remote.publishedAt,
        version: afterMeta.version,
        updatedAt: Date.now(),
        managedFiles,
      });

      return {
        updated: true,
        alreadyUpToDate: false,
        requiresRestart: true,
        channel: 'release',
        tag: remote.tag,
        branch: meta.branch,
        beforeCommit: local.commitSha || null,
        afterCommit: remote.commitSha || null,
        shortCommit: remote.shortSha || '',
        releaseKey: remote.releaseKey,
        publishedAt: remote.publishedAt,
        version: afterMeta.version,
        githubUrl: afterMeta.githubUrl,
        releaseUrl: remote.releaseUrl,
      };
    } finally {
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup failure
      }
    }
  })();

  activeUpdatePromise = job.finally(() => {
    activeUpdatePromise = null;
  });
  return activeUpdatePromise;
}
