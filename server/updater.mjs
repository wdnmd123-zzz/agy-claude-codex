import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const UPDATE_BRANCH = 'main';
const DEFAULT_OWNER = 'wdnmd123-zzz';
const DEFAULT_REPO = 'agy-claude-codex';
const DEFAULT_PLUGIN_SUBDIR = 'agy-claude-codex';
const UPDATE_META_FILENAME = '.agy-update-meta.json';
const REQUIRED_PLUGIN_FILES = [
  'plugin.json',
  'mcp_config.json',
  'server/dist/index.mjs',
  'ui/dist/app.html',
  'sidecars/agy_claude_codex/server.mjs',
  'sidecars/agy_claude_codex/sidecar.json',
];
const FINGERPRINT_PLUGIN_FILES = [
  'plugin.json',
  'mcp_config.json',
  'hooks.json',
  'server/core.mjs',
  'server/updater.mjs',
  'server/dist/index.mjs',
  'sidecars/agy_claude_codex/server.mjs',
  'sidecars/agy_claude_codex/sidecar.json',
  'ui/dist/app.html',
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
      commitSha,
      shortSha:
        typeof raw.shortSha === 'string' && raw.shortSha
          ? raw.shortSha.trim().toLowerCase()
          : commitSha
            ? commitSha.slice(0, 7)
            : '',
      commitMessage: typeof raw.commitMessage === 'string' ? raw.commitMessage : '',
      commitDate: typeof raw.commitDate === 'string' ? raw.commitDate : '',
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

    // Guard against unrelated parent git repos (e.g., an accidental ~/.git):
    // pluginRoot must be either repoRoot itself or repoRoot/agy-claude-codex.
    const rootPluginJson = path.join(repoRoot, 'plugin.json');
    const subPluginJson = path.join(repoRoot, DEFAULT_PLUGIN_SUBDIR, 'plugin.json');
    const targetPluginJson = path.join(pluginRoot, 'plugin.json');
    const matchesRepo =
      (fs.existsSync(rootPluginJson) && samePath(rootPluginJson, targetPluginJson)) ||
      (fs.existsSync(subPluginJson) && samePath(subPluginJson, targetPluginJson));
    if (!matchesRepo) return null;

    const [headRes, branchRes, logRes, statusRes] = await Promise.all([
      runCommand('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], { timeoutMs: 5000 }),
      runCommand('git', ['-C', repoRoot, 'rev-parse', '--abbrev-ref', 'HEAD'], {
        timeoutMs: 5000,
      }),
      runCommand('git', ['-C', repoRoot, 'log', '-1', '--format=%s%n%cI'], {
        timeoutMs: 5000,
      }),
      runCommand('git', ['-C', repoRoot, 'status', '--porcelain'], { timeoutMs: 5000 }),
    ]);
    const commitSha = headRes.code === 0 ? headRes.stdout.trim().toLowerCase() : '';
    const branch = branchRes.code === 0 ? branchRes.stdout.trim() : '';
    const logLines = logRes.code === 0 ? logRes.stdout.split(/\r?\n/) : [];
    const commitMessage = (logLines[0] || '').trim();
    const commitDate = (logLines[1] || '').trim();
    const dirty = statusRes.code === 0 && Boolean(statusRes.stdout.trim());

    return {
      mode: 'git',
      repoRoot,
      branch,
      commitSha,
      shortSha: commitSha ? commitSha.slice(0, 7) : '',
      commitMessage,
      commitDate,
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
    commitMessage: stored?.commitMessage || '',
    commitDate: stored?.commitDate || '',
    dirty: false,
    updatedAt: stored?.updatedAt || 0,
  };
}

async function fetchRemoteViaGithubApi(meta) {
  const apiUrl = `https://api.github.com/repos/${encodeURIComponent(meta.owner)}/${encodeURIComponent(meta.repo)}/commits/${encodeURIComponent(meta.branch)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(apiUrl, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'agy-claude-codex-plugin',
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`GitHub API HTTP ${res.status}`);
    }
    const data = await res.json();
    const sha = typeof data?.sha === 'string' ? data.sha.trim().toLowerCase() : '';
    if (!/^[0-9a-f]{40}$/.test(sha)) {
      throw new Error('GitHub API 返回了无效的提交哈希');
    }
    const rawMsg = typeof data?.commit?.message === 'string' ? data.commit.message : '';
    const commitMessage = rawMsg.split(/\r?\n/)[0].trim();
    const commitDate =
      typeof data?.commit?.committer?.date === 'string'
        ? data.commit.committer.date
        : typeof data?.commit?.author?.date === 'string'
          ? data.commit.author.date
          : '';
    const commitUrl =
      typeof data?.html_url === 'string' && data.html_url
        ? data.html_url
        : `${meta.githubUrl}/commit/${sha}`;
    const treeSha =
      typeof data?.commit?.tree?.sha === 'string' && /^[0-9a-f]{40}$/i.test(data.commit.tree.sha)
        ? data.commit.tree.sha.trim().toLowerCase()
        : '';
    return {
      commitSha: sha,
      shortSha: sha.slice(0, 7),
      commitMessage,
      commitDate,
      commitUrl,
      treeSha,
      source: 'github-api',
    };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchRemoteViaGitLsRemote(meta) {
  const res = await runCommand(
    'git',
    ['ls-remote', '--heads', meta.repoUrl, meta.branch],
    { timeoutMs: 15_000 }
  );
  if (res.code !== 0) {
    throw new Error((res.stderr || res.stdout || `git ls-remote exit ${res.code}`).trim());
  }
  const line = res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.endsWith(`refs/heads/${meta.branch}`));
  const sha = line ? line.split(/\s+/)[0].toLowerCase() : '';
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error(`未在远程找到 ${meta.branch} 分支`);
  }
  return {
    commitSha: sha,
    shortSha: sha.slice(0, 7),
    commitMessage: '',
    commitDate: '',
    commitUrl: `${meta.githubUrl}/commit/${sha}`,
    treeSha: '',
    source: 'git-ls-remote',
  };
}

function gitBlobSha(buf) {
  const header = Buffer.from(`blob ${buf.length}\0`, 'utf8');
  return crypto.createHash('sha1').update(header).update(buf).digest('hex');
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

function bufferLfToCrlf(buf) {
  let extra = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0x0a && (i === 0 || buf[i - 1] !== 0x0d)) extra += 1;
  }
  if (extra === 0) return buf;
  const out = Buffer.allocUnsafe(buf.length + extra);
  let j = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0x0a && (i === 0 || buf[i - 1] !== 0x0d)) {
      out[j++] = 0x0d;
    }
    out[j++] = buf[i];
  }
  return out;
}

function localFileMatchesGitBlob(filePath, expectedSha) {
  let buf;
  try {
    buf = fs.readFileSync(filePath);
  } catch {
    return false;
  }
  if (gitBlobSha(buf) === expectedSha) return true;
  const lfBuf = bufferCrlfToLf(buf);
  if (lfBuf !== buf && gitBlobSha(lfBuf) === expectedSha) return true;
  const crlfBuf = bufferLfToCrlf(lfBuf);
  if (crlfBuf !== buf && crlfBuf !== lfBuf && gitBlobSha(crlfBuf) === expectedSha) return true;
  return false;
}

async function fetchRemoteTreeBlobs(meta, treeSha) {
  if (!treeSha) return null;
  const apiUrl = `https://api.github.com/repos/${encodeURIComponent(meta.owner)}/${encodeURIComponent(meta.repo)}/git/trees/${encodeURIComponent(treeSha)}?recursive=1`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(apiUrl, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'agy-claude-codex-plugin',
      },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!Array.isArray(data?.tree)) return null;
    const blobs = new Map();
    for (const item of data.tree) {
      if (item?.type === 'blob' && typeof item.path === 'string' && typeof item.sha === 'string') {
        blobs.set(item.path, item.sha.toLowerCase());
      }
    }
    return blobs;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function verifyCopyMatchesRemoteTree(pluginRoot, meta, remote) {
  const blobs = await fetchRemoteTreeBlobs(meta, remote.treeSha);
  if (!blobs || blobs.size === 0) return { checked: false, matched: false, managedFiles: [] };

  let prefix = '';
  if (!blobs.has('plugin.json') && blobs.has(`${meta.name}/plugin.json`)) {
    prefix = `${meta.name}/`;
  } else if (!blobs.has('plugin.json') && blobs.has(`${DEFAULT_PLUGIN_SUBDIR}/plugin.json`)) {
    prefix = `${DEFAULT_PLUGIN_SUBDIR}/`;
  }

  const targets = FINGERPRINT_PLUGIN_FILES.filter((rel) => blobs.has(`${prefix}${rel}`));
  if (targets.length < 3) return { checked: false, matched: false, managedFiles: [] };

  for (const rel of targets) {
    const remoteSha = blobs.get(`${prefix}${rel}`);
    const localPath = path.join(pluginRoot, ...rel.split('/'));
    if (!localFileMatchesGitBlob(localPath, remoteSha)) {
      return { checked: true, matched: false, managedFiles: [] };
    }
  }

  const managedFiles = [];
  for (const fullPath of blobs.keys()) {
    if (prefix && !fullPath.startsWith(prefix)) continue;
    const rel = prefix ? fullPath.slice(prefix.length) : fullPath;
    if (!rel) continue;
    const topSeg = rel.split('/')[0];
    if (PROTECTED_TOP_ENTRIES.has(topSeg)) continue;
    managedFiles.push(rel);
  }
  return { checked: true, matched: true, managedFiles };
}

export async function fetchRemoteMainInfo(meta) {
  let apiErr = null;
  try {
    return await fetchRemoteViaGithubApi(meta);
  } catch (err) {
    apiErr = err;
  }
  try {
    return await fetchRemoteViaGitLsRemote(meta);
  } catch (gitErr) {
    const apiMsg = apiErr?.message || String(apiErr || '');
    const gitMsg = gitErr?.message || String(gitErr || '');
    throw new Error(`无法连接远程仓库（${apiMsg}；git 回退失败: ${gitMsg}）`);
  }
}

export async function checkPluginUpdate(pluginRoot) {
  const meta = readPluginMeta(pluginRoot);
  const [local, remote] = await Promise.all([
    getLocalUpdateInfo(pluginRoot),
    fetchRemoteMainInfo(meta),
  ]);

  let status;
  if (!local.commitSha) {
    if (local.mode === 'copy' && remote.treeSha) {
      const verified = await verifyCopyMatchesRemoteTree(pluginRoot, meta, remote);
      if (verified.checked && verified.matched) {
        const now = Date.now();
        local.commitSha = remote.commitSha;
        local.shortSha = remote.shortSha;
        local.updatedAt = now;
        try {
          writeStoredUpdateMeta(pluginRoot, {
            repoUrl: meta.repoUrl,
            branch: meta.branch,
            commitSha: remote.commitSha,
            shortSha: remote.shortSha,
            commitMessage: remote.commitMessage || '',
            commitDate: remote.commitDate || '',
            version: meta.version,
            updatedAt: now,
            managedFiles: verified.managedFiles,
          });
        } catch {
          // ignore if pluginRoot is read-only
        }
        status = 'up-to-date';
      } else if (verified.checked && !verified.matched) {
        status = 'update-available';
      } else {
        status = 'unknown-local';
      }
    } else {
      status = 'unknown-local';
    }
  } else if (local.commitSha === remote.commitSha) {
    status = 'up-to-date';
  } else {
    status = 'update-available';
    if (local.mode === 'git' && local.repoRoot) {
      // If remote commit is already an ancestor of local HEAD, local has unpushed commits.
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

  return {
    checkedAt: Date.now(),
    branch: meta.branch,
    githubUrl: meta.githubUrl,
    repoUrl: meta.repoUrl,
    version: meta.version,
    mode: local.mode,
    localBranch: local.branch,
    dirty: Boolean(local.dirty),
    localCommit: local.commitSha || null,
    localShortCommit: local.shortSha || null,
    localUpdatedAt: local.updatedAt || null,
    remoteCommit: remote.commitSha,
    remoteShortCommit: remote.shortSha,
    remoteMessage: remote.commitMessage || '',
    remoteDate: remote.commitDate || '',
    remoteCommitUrl: remote.commitUrl || meta.githubUrl,
    source: remote.source,
    status,
    hasUpdate: status === 'update-available' || status === 'unknown-local',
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

function locateSourcePluginDir(treeDir, expectedSubdir) {
  if (fs.existsSync(path.join(treeDir, 'plugin.json'))) {
    return treeDir;
  }
  const nested = path.join(treeDir, expectedSubdir || DEFAULT_PLUGIN_SUBDIR);
  if (fs.existsSync(path.join(nested, 'plugin.json'))) {
    return nested;
  }
  return null;
}

async function validatePluginDir(srcDir) {
  const missing = REQUIRED_PLUGIN_FILES.filter(
    (rel) => !fs.existsSync(path.join(srcDir, ...rel.split('/')))
  );
  if (missing.length > 0) {
    throw new Error(`远程包缺少必要文件: ${missing.join(', ')}`);
  }
  try {
    JSON.parse(fs.readFileSync(path.join(srcDir, 'plugin.json'), 'utf8'));
  } catch (err) {
    throw new Error(`远程 plugin.json 解析失败: ${err?.message || err}`);
  }
  for (const jsRel of ['server/dist/index.mjs', 'sidecars/agy_claude_codex/server.mjs']) {
    const target = path.join(srcDir, ...jsRel.split('/'));
    const check = await runCommand(process.execPath, ['--check', target], { timeoutMs: 15_000 });
    if (check.code !== 0) {
      throw new Error(
        `远程脚本语法校验失败 (${jsRel}): ${(check.stderr || check.stdout || '').trim()}`
      );
    }
  }
}

async function downloadMainToStaging(meta, stagingDir) {
  const cloneDir = path.join(stagingDir, 'repo');
  let gitMissing = false;
  try {
    const cloneRes = await runCommand(
      'git',
      [
        'clone',
        '--depth',
        '1',
        '--branch',
        meta.branch,
        '--single-branch',
        meta.repoUrl,
        cloneDir,
      ],
      { timeoutMs: 90_000 }
    );
    if (cloneRes.code !== 0) {
      throw new Error(
        (cloneRes.stderr || cloneRes.stdout || `git clone exit ${cloneRes.code}`).trim()
      );
    }
    const [headRes, logRes] = await Promise.all([
      runCommand('git', ['-C', cloneDir, 'rev-parse', 'HEAD'], { timeoutMs: 5000 }),
      runCommand('git', ['-C', cloneDir, 'log', '-1', '--format=%s%n%cI'], {
        timeoutMs: 5000,
      }),
    ]);
    const commitSha = headRes.code === 0 ? headRes.stdout.trim().toLowerCase() : '';
    const logLines = logRes.code === 0 ? logRes.stdout.split(/\r?\n/) : [];
    return {
      treeDir: cloneDir,
      commitSha,
      shortSha: commitSha ? commitSha.slice(0, 7) : '',
      commitMessage: (logLines[0] || '').trim(),
      commitDate: (logLines[1] || '').trim(),
    };
  } catch (err) {
    if (err?.code === 'ENOENT') {
      gitMissing = true;
    } else {
      throw err;
    }
  }

  // Fallback when git is not installed: fetch GitHub main tarball and unpack with system tar.
  if (!gitMissing) {
    throw new Error('下载远程 main 分支失败');
  }
  const tarballUrl = `https://codeload.github.com/${encodeURIComponent(meta.owner)}/${encodeURIComponent(meta.repo)}/tar.gz/refs/heads/${encodeURIComponent(meta.branch)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90_000);
  const tgzPath = path.join(stagingDir, 'main.tar.gz');
  const extractDir = path.join(stagingDir, 'extract');
  fs.mkdirSync(extractDir, { recursive: true });
  try {
    const res = await fetch(tarballUrl, {
      method: 'GET',
      headers: { 'User-Agent': 'agy-claude-codex-plugin' },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`下载源码包失败 (HTTP ${res.status})`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(tgzPath, buf);
  } finally {
    clearTimeout(timer);
  }

  const tarRes = await runCommand('tar', ['-xzf', tgzPath, '-C', extractDir], {
    timeoutMs: 60_000,
  });
  if (tarRes.code !== 0) {
    throw new Error(`解压更新包失败: ${(tarRes.stderr || tarRes.stdout || '').trim()}`);
  }
  const topEntries = fs
    .readdirSync(extractDir, { withFileTypes: true })
    .filter((d) => d.isDirectory());
  const treeDir =
    topEntries.length === 1 ? path.join(extractDir, topEntries[0].name) : extractDir;
  const remoteInfo = await fetchRemoteViaGithubApi(meta).catch(() => ({
    commitSha: '',
    shortSha: '',
    commitMessage: '',
    commitDate: '',
  }));
  return {
    treeDir,
    commitSha: remoteInfo.commitSha,
    shortSha: remoteInfo.shortSha,
    commitMessage: remoteInfo.commitMessage,
    commitDate: remoteInfo.commitDate,
  };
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

  // Clean up files removed in the newer release (only from our previous managed manifest).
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

    if (local.mode === 'git' && local.repoRoot) {
      if (local.dirty) {
        throw new Error('插件目录位于 Git 仓库且存在未提交改动，已取消更新以避免覆盖本地修改');
      }
      if (local.branch !== meta.branch) {
        throw new Error(`当前 Git 分支为 ${local.branch || 'detached'}（非 ${meta.branch}），请先切换到 ${meta.branch} 分支后再更新`);
      }

      const fetchRes = await runCommand(
        'git',
        ['-C', local.repoRoot, 'fetch', 'origin', meta.branch],
        { timeoutMs: 60_000 }
      );
      if (fetchRes.code !== 0) {
        throw new Error(`拉取远程 ${meta.branch} 失败: ${(fetchRes.stderr || fetchRes.stdout || '').trim()}`);
      }

      const pullRes = await runCommand(
        'git',
        ['-C', local.repoRoot, 'pull', '--ff-only', 'origin', meta.branch],
        { timeoutMs: 60_000 }
      );
      if (pullRes.code !== 0) {
        throw new Error(
          `快进合并远程 ${meta.branch} 失败（本地分支可能已分叉）: ${(pullRes.stderr || pullRes.stdout || '').trim()}`
        );
      }

      await validatePluginDir(pluginRoot);
      const afterLocal = await getLocalUpdateInfo(pluginRoot);
      const afterMeta = readPluginMeta(pluginRoot);
      const changed = Boolean(afterLocal.commitSha && afterLocal.commitSha !== local.commitSha);
      return {
        updated: changed,
        alreadyUpToDate: !changed,
        requiresRestart: changed || Boolean(force),
        mode: 'git',
        branch: meta.branch,
        beforeCommit: local.commitSha || null,
        afterCommit: afterLocal.commitSha || null,
        shortCommit: afterLocal.shortSha || '',
        commitMessage: afterLocal.commitMessage || '',
        commitDate: afterLocal.commitDate || '',
        version: afterMeta.version,
        githubUrl: afterMeta.githubUrl,
      };
    }

    // Standard copied plugin installation: clone/fetch remote main to staging, validate, sync.
    const stagingRoot = path.join(dataDir, '.update-staging');
    const stagingDir = path.join(
      stagingRoot,
      `run-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
    );
    fs.mkdirSync(stagingDir, { recursive: true });

    try {
      const downloaded = await downloadMainToStaging(meta, stagingDir);
      const srcPluginDir = locateSourcePluginDir(downloaded.treeDir, meta.name);
      if (!srcPluginDir) {
        throw new Error(`远程 ${meta.branch} 分支中未找到插件清单 (plugin.json)`);
      }
      await validatePluginDir(srcPluginDir);

      const alreadySame =
        !force &&
        Boolean(local.commitSha && downloaded.commitSha && local.commitSha === downloaded.commitSha);
      if (alreadySame) {
        return {
          updated: false,
          alreadyUpToDate: true,
          requiresRestart: false,
          mode: 'copy',
          branch: meta.branch,
          beforeCommit: local.commitSha,
          afterCommit: downloaded.commitSha,
          shortCommit: downloaded.shortSha,
          commitMessage: downloaded.commitMessage,
          commitDate: downloaded.commitDate,
          version: meta.version,
          githubUrl: meta.githubUrl,
        };
      }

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
        commitSha: downloaded.commitSha,
        shortSha: downloaded.shortSha,
        commitMessage: downloaded.commitMessage,
        commitDate: downloaded.commitDate,
        version: afterMeta.version,
        updatedAt: Date.now(),
        managedFiles,
      });

      return {
        updated: true,
        alreadyUpToDate: false,
        requiresRestart: true,
        mode: 'copy',
        branch: meta.branch,
        beforeCommit: local.commitSha || null,
        afterCommit: downloaded.commitSha || null,
        shortCommit: downloaded.shortSha,
        commitMessage: downloaded.commitMessage,
        commitDate: downloaded.commitDate,
        version: afterMeta.version,
        githubUrl: afterMeta.githubUrl,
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
