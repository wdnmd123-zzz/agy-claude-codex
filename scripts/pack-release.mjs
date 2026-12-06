import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'release-out');
const STAGE_DIR = path.join(OUT_DIR, 'stage');

const EXCLUDED_TOP = new Set([
  '.git',
  '.github',
  'node_modules',
  'release-out',
  '.data',
  '.agy-update-meta.json',
  '.DS_Store',
  'Thumbs.db',
]);

const FINGERPRINT_FILES = [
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

function runGit(args) {
  try {
    return execFileSync('git', ['-C', ROOT, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return '';
  }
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

function normalizedSha256(filePath) {
  const raw = fs.readFileSync(filePath);
  const norm = bufferCrlfToLf(raw);
  return crypto.createHash('sha256').update(norm).digest('hex');
}

function fileSha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function listFiles(dir, relBase = '') {
  const out = [];
  for (const entry of fs.readdirSync(path.join(dir, relBase), { withFileTypes: true })) {
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (!relBase && EXCLUDED_TOP.has(entry.name)) continue;
    if (entry.name === '.DS_Store' || entry.name === 'Thumbs.db' || entry.name.endsWith('.tmp') || entry.name.endsWith('.log')) {
      continue;
    }
    if (entry.isDirectory()) {
      out.push(...listFiles(dir, rel));
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

const pluginJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8'));
const version = String(pluginJson.version || '1.0.0');
const repoUrl =
  typeof pluginJson.repository === 'string' && pluginJson.repository.trim()
    ? pluginJson.repository.trim()
    : 'https://github.com/wdnmd123-zzz/agy-claude-codex.git';
const commitSha = (process.env.GITHUB_SHA || runGit(['rev-parse', 'HEAD']) || '').toLowerCase();
const shortSha = commitSha ? commitSha.slice(0, 7) : 'unknown';
const logRaw = runGit(['log', '-1', '--format=%s%n%cI']);
const [commitMessage = '', commitDate = ''] = logRaw.split(/\r?\n/);
const publishedAt = new Date().toISOString();
const tag = process.env.RELEASE_TAG || `main-${shortSha}`;

// Validate built artifacts exist before packaging
for (const req of FINGERPRINT_FILES) {
  const full = path.join(ROOT, ...req.split('/'));
  if (!fs.existsSync(full)) {
    throw new Error(`Missing required file for release packaging: ${req}`);
  }
}

fs.rmSync(OUT_DIR, { recursive: true, force: true });
fs.mkdirSync(STAGE_DIR, { recursive: true });

const managedFiles = listFiles(ROOT).sort();
for (const rel of managedFiles) {
  const src = path.join(ROOT, ...rel.split('/'));
  const dst = path.join(STAGE_DIR, ...rel.split('/'));
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

const fileHashes = {};
for (const rel of FINGERPRINT_FILES) {
  fileHashes[rel] = normalizedSha256(path.join(STAGE_DIR, ...rel.split('/')));
}

// Embed release metadata inside the archive so manual extraction immediately knows its commit
const embeddedMeta = {
  repoUrl,
  branch: 'main',
  tag,
  releaseChannel: 'release',
  commitSha,
  shortSha,
  commitMessage: commitMessage.trim(),
  commitDate: commitDate.trim(),
  publishedAt,
  version,
  updatedAt: Date.now(),
  managedFiles,
};
fs.writeFileSync(
  path.join(STAGE_DIR, '.agy-update-meta.json'),
  JSON.stringify(embeddedMeta, null, 2) + '\n',
  'utf8'
);

const tarName = 'agy-claude-codex.tar.gz';
const zipName = 'agy-claude-codex.zip';
const tarPath = path.join(OUT_DIR, tarName);
const zipPath = path.join(OUT_DIR, zipName);

execFileSync('tar', ['-czf', tarPath, '-C', STAGE_DIR, '.'], { stdio: 'inherit' });

if (process.platform === 'win32') {
  execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      `Compress-Archive -Path '${STAGE_DIR}\\*' -DestinationPath '${zipPath}' -Force`,
    ],
    { stdio: 'inherit' }
  );
} else {
  execFileSync('zip', ['-qr', zipPath, '.'], { cwd: STAGE_DIR, stdio: 'inherit' });
}

const tarSha256 = fileSha256(tarPath);
const zipSha256 = fileSha256(zipPath);
const tarSize = fs.statSync(tarPath).size;
const zipSize = fs.statSync(zipPath).size;

const manifest = {
  schemaVersion: 1,
  tag,
  branch: 'main',
  version,
  commitSha,
  shortSha,
  commitMessage: commitMessage.trim(),
  commitDate: commitDate.trim(),
  publishedAt,
  assetName: tarName,
  assetSize: tarSize,
  sha256: tarSha256,
  zipAssetName: zipName,
  zipAssetSize: zipSize,
  zipSha256,
  fileHashes,
  managedFiles,
};

fs.writeFileSync(
  path.join(OUT_DIR, 'release-manifest.json'),
  JSON.stringify(manifest, null, 2) + '\n',
  'utf8'
);

const recentCommits = runGit(['log', '-10', '--pretty=format:- `%h` %s (%ad)', '--date=short']);
const notes = [
  `## agy-Claude/Codex v${version} (\`main @ ${shortSha}\`)`,
  '',
  commitMessage ? `**最新提交**：${commitMessage.trim()}` : '',
  `**构建时间**：${publishedAt}`,
  '',
  '### 下载与更新',
  '- 已安装插件的用户可直接在侧边栏 **⚙ 设置 → 检查更新 / 立即更新** 中通过本 Release 一键自动更新。',
  '- 手动安装可下载 `agy-claude-codex.zip` 或 `agy-claude-codex.tar.gz`，解压到 `%USERPROFILE%\\.gemini\\config\\plugins\\agy-claude-codex`（macOS / Linux 为 `~/.gemini/config/plugins/agy-claude-codex`）。',
  '',
  '### 近期变更',
  recentCommits || `- \`${shortSha}\` ${commitMessage.trim()}`,
  '',
  '### 校验和 (SHA-256)',
  '```text',
  `${tarSha256}  ${tarName}`,
  `${zipSha256}  ${zipName}`,
  '```',
  '',
]
  .filter((line) => line !== undefined)
  .join('\n');

fs.writeFileSync(path.join(OUT_DIR, 'RELEASE_NOTES.md'), notes, 'utf8');
console.log(
  `Packed release ${tag} (${shortSha}): ${tarName} (${tarSize}B), ${zipName} (${zipSize}B)`
);
