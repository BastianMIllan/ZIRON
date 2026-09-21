// ASH — the production server.
//
// Serves web/ and keeps web/data/registry.json fresh. Nothing else. The pad is
// a static site over one JSON file, and the JSON file is rebuilt from public
// chain data by node/index-chain.mjs on an interval.
//
// The registry shipped in the repository is a snapshot from whoever last ran
// the indexer. It is not this deployment's truth, so we rebuild at boot before
// serving: with no node configured that writes an empty registry, which is the
// honest answer when nothing has launched.

import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { gzipSync } from 'node:zlib';

const ROOT = fileURLToPath(new URL('../web/', import.meta.url));
const INDEXER = fileURLToPath(new URL('./index-chain.mjs', import.meta.url));
const PORT = Number(process.env.PORT ?? 4173);
const HOST = process.env.HOST ?? '0.0.0.0';

// Minutes between rebuilds. 0 disables the loop and serves whatever is on disk.
const INTERVAL_MIN = Number(process.env.INDEX_INTERVAL_MIN ?? 15);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
};

const COMPRESSIBLE = /^(text\/|application\/json|image\/svg)/;

// No inline scripts anywhere in web/, so script-src can stay strict. The inline
// style attributes in protocol.html are why style-src needs 'unsafe-inline';
// token art is a canvas data: URI, which is why img-src allows data:.
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
].join('; ');

const SECURITY = {
  'content-security-policy': CSP,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'x-frame-options': 'DENY',
  'permissions-policy': 'geolocation=(), microphone=(), camera=()',
};

/** How long a client may reuse a file without asking. */
function cacheFor(file) {
  if (file.endsWith('registry.json')) return 'no-store';
  const ext = extname(file);
  if (ext === '.html') return 'no-cache';
  // Artwork and fonts are content-stable; bundles change on deploy, and an
  // ETag revalidation is cheap enough to keep them honest.
  if (ext === '.png' || ext === '.jpg' || ext === '.webp' || ext === '.woff2') return 'public, max-age=86400';
  return 'public, max-age=60';
}

/** Resolve a request path to a file inside web/, or null. */
async function resolve(pathname) {
  let rel = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, '');
  if (rel === '' || rel.endsWith('/') || rel.endsWith('\\')) rel += 'index.html';

  const candidates = [rel];
  // Clean URLs: /protocol serves protocol.html.
  if (!extname(rel)) candidates.push(rel + '.html', join(rel, 'index.html'));

  for (const c of candidates) {
    const file = join(ROOT, c);
    // Containment check after normalisation — the guard against ../ traversal.
    if (file !== ROOT.slice(0, -1) && !file.startsWith(ROOT)) continue;
    try {
      const info = await stat(file);
      if (info.isFile()) return { file, info };
    } catch { /* try the next candidate */ }
  }
  return null;
}

let lastIndex = { at: null, ok: null, reason: 'not run yet' };
let indexing = false;

/**
 * Rebuild the registry. Runs as a child process so a failure in indexing —
 * an unreachable node, a rate limit — cannot take the web server down with it.
 */
function reindex() {
  if (indexing) {
    console.log('[index] previous run still going; skipping this tick');
    return Promise.resolve();
  }
  indexing = true;
  const started = Date.now();
  return new Promise((done) => {
    const child = spawn(process.execPath, [INDEXER], {
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const say = (buf) => String(buf).split('\n').filter(Boolean).forEach((l) => console.log('[index] ' + l));
    child.stdout.on('data', say);
    child.stderr.on('data', say);
    child.on('close', (code) => {
      indexing = false;
      const secs = ((Date.now() - started) / 1000).toFixed(1);
      lastIndex = {
        at: new Date().toISOString(),
        ok: code === 0,
        reason: code === 0 ? `completed in ${secs}s` : `indexer exited ${code}`,
      };
      console.log(`[index] ${lastIndex.reason}`);
      done();
    });
    child.on('error', (e) => {
      indexing = false;
      lastIndex = { at: new Date().toISOString(), ok: false, reason: e.message };
      console.log('[index] could not start: ' + e.message);
      done();
    });
  });
}

const server = createServer(async (req, res) => {
  const send = (code, headers, body) => {
    res.writeHead(code, { ...SECURITY, ...headers });
    res.end(req.method === 'HEAD' ? undefined : body);
  };

  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return send(405, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET, HEAD' }, 'method not allowed');
    }

    const url = new URL(req.url, 'http://localhost');

    if (url.pathname === '/healthz') {
      const body = JSON.stringify({
        ok: true,
        uptimeSeconds: Math.round(process.uptime()),
        indexer: { ...lastIndex, running: indexing, intervalMinutes: INTERVAL_MIN },
        zcashConfigured: Boolean(process.env.ZCASH_RPC),
      });
      return send(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, body);
    }

    const found = await resolve(url.pathname);
    if (!found) {
      const body = await readFile(join(ROOT, '404.html')).catch(() => 'Not found');
      return send(404, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }, body);
    }

    const { file, info } = found;
    const etag = `W/"${info.size.toString(16)}-${info.mtimeMs.toString(16)}"`;
    const type = TYPES[extname(file)] ?? 'application/octet-stream';
    const headers = { 'content-type': type, 'cache-control': cacheFor(file), etag };

    if (req.headers['if-none-match'] === etag) return send(304, headers);

    let body = await readFile(file);
    const accepts = String(req.headers['accept-encoding'] ?? '').includes('gzip');
    if (accepts && COMPRESSIBLE.test(type) && body.length > 1024) {
      body = gzipSync(body);
      headers['content-encoding'] = 'gzip';
      headers.vary = 'accept-encoding';
    }
    headers['content-length'] = String(body.length);
    return send(200, headers, body);
  } catch (e) {
    console.error('[http] ' + (e && e.message));
    return send(500, { 'content-type': 'text/plain; charset=utf-8' }, 'internal error');
  }
});

// Rebuild before the first request so we never serve a registry built on
// somebody else's machine as if it were this deployment's view of the chain.
await reindex();

server.listen(PORT, HOST, () => {
  console.log(`ASH pad listening on ${HOST}:${PORT}`);
  console.log(`  zcash rpc    ${process.env.ZCASH_RPC ? 'configured' : 'not configured — registry will be empty'}`);
  console.log(`  reindex      ${INTERVAL_MIN > 0 ? `every ${INTERVAL_MIN} min` : 'disabled'}`);
});

if (INTERVAL_MIN > 0) {
  setInterval(() => { reindex(); }, INTERVAL_MIN * 60_000).unref();
}

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    console.log(`\n${sig} — closing`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
