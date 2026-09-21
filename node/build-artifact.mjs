// Publish variant of the page.
//
// The hosted artifact runtime supplies its own <!doctype>/<html>/<head>/<body>,
// so this strips ours and keeps one source of truth in web/index.html. Nothing
// else changes: same stylesheets, bundled protocol modules and artwork.

import { readFile, writeFile, mkdir, cp } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const src = await readFile(root + 'web/index.html', 'utf8');

const body = src.slice(src.indexOf('<body>') + 6, src.lastIndexOf('</body>')).trim();

const head = [
  src.slice(src.indexOf('<head>') + 6, src.indexOf('</head>')).trim(),
  // the hosted skeleton pads :root for phone safe areas and paints a light
  // ground; this page is deliberately single-theme, so it paints its own.
  '<style>:root{color-scheme:dark;}html,body{background:#06070a;}</style>',
].join('\n');

await mkdir(root + 'dist', { recursive: true });
for (const folder of ['css', 'js', 'assets']) {
  await cp(root + 'web/' + folder, root + 'dist/' + folder, { recursive: true });
}
await writeFile(root + 'dist/index.html', head + '\n\n' + body + '\n', 'utf8');
console.log('dist/index.html', (head + body).length, 'bytes');
