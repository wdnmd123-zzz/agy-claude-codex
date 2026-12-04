import esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const root = path.resolve(__dirname, '..');

const result = await esbuild.build({
  entryPoints: [path.join(root, 'ui', 'src', 'app.js')],
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['es2020'],
  write: false,
});

const jsBundle = result.outputFiles[0].text;
// Validate syntax before embedding
new Function(jsBundle);
const template = fs.readFileSync(path.join(root, 'ui', 'template.html'), 'utf8');
// Escape </script> inside bundle defensively and use function replacer so $& / $' aren't expanded
const safeJs = jsBundle.replace(/<\/script>/gi, '<\\/script>');
const finalHtml = template.replace('<!--__APP_BUNDLE__-->', () => `<script>${safeJs}</script>`);

const outPath = path.join(root, 'ui', 'dist', 'app.html');
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, finalHtml, 'utf8');
console.log(`Built ${outPath} (${finalHtml.length} bytes)`);
