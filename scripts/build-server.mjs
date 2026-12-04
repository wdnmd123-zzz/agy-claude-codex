import esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const root = path.resolve(__dirname, '..');
const outPath = path.join(root, 'server', 'dist', 'index.mjs');

fs.mkdirSync(path.dirname(outPath), { recursive: true });

await esbuild.build({
  entryPoints: [path.join(root, 'server', 'index.mjs')],
  outfile: outPath,
  bundle: true,
  minify: true,
  platform: 'node',
  format: 'esm',
  target: ['node20'],
  banner: {
    js: "import { createRequire as __agyCreateRequire } from 'node:module'; const require = __agyCreateRequire(import.meta.url);",
  },
});

const size = fs.statSync(outPath).size;
console.log(`Built ${outPath} (${size} bytes)`);
