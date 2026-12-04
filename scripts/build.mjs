import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const distDir = path.join(root, 'dist');

fs.mkdirSync(distDir, { recursive: true });

// 1. Bundle MCP server as single self-contained CJS file
await esbuild.build({
  entryPoints: [path.join(root, 'src', 'server', 'index.ts')],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  outfile: path.join(distDir, 'server.cjs'),
});

// 1b. Bundle lifecycle hook script
await esbuild.build({
  entryPoints: [path.join(root, 'src', 'hook', 'sync.ts')],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  outfile: path.join(distDir, 'hook_sync.cjs'),
});

// 2. Bundle UI script in memory as ESM
const uiResult = await esbuild.build({
  entryPoints: [path.join(root, 'src', 'ui', 'app.ts')],
  bundle: true,
  platform: 'browser',
  target: 'es2022',
  format: 'esm',
  minify: true,
  write: false,
});

const bundledJs = uiResult.outputFiles[0].text;
const petWebpBase64 = fs
  .readFileSync(path.join(root, 'assets', 'pet.webp'))
  .toString('base64');
const petDataUri = `data:image/webp;base64,${petWebpBase64}`;

const template = fs.readFileSync(
  path.join(root, 'src', 'ui', 'template.html'),
  'utf-8',
);

const finalHtml = template
  .replace('__PET_IMAGE_DATA_URI__', petDataUri)
  .replace('__INLINE_APP_JS__', () => bundledJs);

fs.writeFileSync(path.join(distDir, 'app.html'), finalHtml, 'utf-8');

// 3. Copy PySide6 floating pet script into dist/
fs.copyFileSync(
  path.join(root, 'src', 'floating', 'floating_pet.py'),
  path.join(distDir, 'floating_pet.py'),
);

const serverSize = fs.statSync(path.join(distDir, 'server.cjs')).size;
const htmlSize = fs.statSync(path.join(distDir, 'app.html')).size;
console.log(
  `Built dist/server.cjs (${(serverSize / 1024).toFixed(1)} KB), dist/app.html (${(htmlSize / 1024).toFixed(1)} KB), and dist/floating_pet.py`,
);
