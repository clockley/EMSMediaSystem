import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
await mkdir(new URL('./dist/', import.meta.url), { recursive: true });
await build({
  absWorkingDir: root,
  entryPoints: ['src/app.mjs'],
  outfile: 'dist/app.js',
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['chrome90', 'safari15'],
  minify: true,
  legalComments: 'eof',
  sourcemap: false,
  logLevel: 'info',
});
await Promise.all([
  copyFile(new URL('./index.html', import.meta.url), new URL('./dist/index.html', import.meta.url)),
  copyFile(new URL('./public/_headers', import.meta.url), new URL('./dist/_headers', import.meta.url)),
]);
