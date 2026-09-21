import { context } from 'esbuild';

const entries = [
  ['web/js/app.js', 'web/js/app.bundle.js'],
  ['web/js/visuals.js', 'web/js/visuals.bundle.js'],
  ['web/js/explore.js', 'web/js/explore.bundle.js'],
  ['web/js/token.js', 'web/js/token.bundle.js'],
  ['web/js/mobile-nav.js', 'web/js/mobile.bundle.js'],
];
const contexts = [];
for (const [entry, outfile] of entries) {
  const build = await context({ entryPoints: [entry], outfile, bundle: true, minify: true, format: 'esm', logLevel: 'info' });
  await build.rebuild();
  await build.watch();
  contexts.push(build);
}
await import('./serve.mjs');
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => {
  for (const build of contexts) await build.dispose();
  process.exit(0);
});
