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
import { ClaimRelay, RelayError } from './relay.js';
import { withPending } from './pending.js';
import { ImageCache } from './token-image.js';
import { QuoteAssets } from './quotes.js';
import { assetId as assetIdOf } from '../ash/src/hash.js';
import { decode, OP } from '../ash/src/envelope.js';
import { hex, b58 } from '../ash/src/util.js';
import { dataPath, dataDir, readJson } from './data.js';

const ROOT = fileURLToPath(new URL('../web/', import.meta.url));
const INDEXER = fileURLToPath(new URL('./index-chain.mjs', import.meta.url));
const PORT = Number(process.env.PORT ?? 4173);
const HOST = process.env.HOST ?? '0.0.0.0';

// Minutes between rebuilds. 0 disables the loop and serves whatever is on disk.
const INTERVAL_MIN = Number(process.env.INDEX_INTERVAL_MIN ?? 15);

// The browser cannot talk to a Solana RPC directly: api.mainnet-beta.solana.com
// answers 403 to any request carrying an Origin header, and a paid endpoint's
// key has no business in a public bundle. So the page calls us, and we call it.
// Exactly these methods, and nothing else — an open JSON-RPC proxy is somebody
// else's free endpoint, billed to us.
const RPC_ALLOWED = new Set([
  'getTokenAccountsByOwner',
  'getAccountInfo',
  'getLatestBlockhash',
  'getSignatureStatuses',
  'getSignaturesForAddress',
  'getTransaction',
  'sendTransaction',
  'simulateTransaction',
  'getMinimumBalanceForRentExemption',
]);
const RPC_MAX_BODY = 16 * 1024;

// pump.fun launch. Both hops are proxied so the page never needs a
// connect-src entry, and so a metadata provider's key (if we ever move off
// pump.fun's own IPFS route) stays server-side.
// The claim relay. Null when no key is configured, and the route then says so
// rather than pretending to publish.
const RELAY = (() => {
  try {
    return ClaimRelay.fromEnv(process.env, {
      storePath: dataPath('relay-utxo.json'),
      publishedPath: dataPath('published.json'),
      assetsPath: dataPath('assets.json'),
    });
  } catch (e) {
    console.log('[relay] disabled: ' + e.message);
    return null;
  }
})();

const PUMP_IPFS = process.env.PUMP_IPFS_URL ?? 'https://pump.fun/api/ipfs';
const PUMP_TRADE = process.env.PUMP_TRADE_URL ?? 'https://pumpportal.fun/api/trade-local';
const IMAGE_MAX_BODY = 6 * 1024 * 1024;
const RPC_WINDOW_MS = 60_000;
const RPC_PER_WINDOW = Number(process.env.RPC_PER_MINUTE ?? 120);
const rpcHits = new Map();

/** Crude per-IP throttle, enough to stop one page hammering a paid endpoint. */
function rpcAllowed(ip) {
  const now = Date.now();
  const seen = rpcHits.get(ip);
  if (!seen || now > seen.resetAt) {
    rpcHits.set(ip, { n: 1, resetAt: now + RPC_WINDOW_MS });
    if (rpcHits.size > 5000) for (const [k, v] of rpcHits) if (now > v.resetAt) rpcHits.delete(k);
    return true;
  }
  seen.n += 1;
  return seen.n <= RPC_PER_WINDOW;
}

/** Read a capped request body, refusing rather than buffering something huge. */
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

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
  // blob: is for the launch form's image preview. A blob URL can only be
  // minted by this page from a file the visitor chose, so it opens no path to
  // anything external — but without it the preview is a broken-image icon.
  "img-src 'self' data: blob:",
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
  // Serving a stale bundle while iterating is a special kind of waste: the
  // change is on disk, the page disagrees, and the time goes on diagnosing a
  // cache rather than the code. ZIRON_DEV=1 turns that off entirely.
  if (process.env.ZIRON_DEV === '1') return 'no-store';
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
      // A pass that returned immediately did not index anything: it stood
      // aside because the relay was publishing. Waiting a full interval after
      // that leaves the pad on stale figures for no reason, so try again
      // shortly instead.
      const yielded = code === 0 && Date.now() - started < 5_000;
      lastIndex = {
        at: new Date().toISOString(),
        ok: code === 0,
        reason: yielded ? 'stood aside for the relay' : (code === 0 ? `completed in ${secs}s` : `indexer exited ${code}`),
      };
      console.log(`[index] ${lastIndex.reason}`);
      if (yielded && INTERVAL_MIN > 0) setTimeout(() => { reindex(); }, 90_000).unref();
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

/**
 * The registry, plus whatever this deployment has registered since the last
 * indexing pass.
 *
 * Served rather than read off disk, because the file on disk is ten
 * confirmations behind by design and a launch that happened four minutes ago
 * belongs on the page now. The overlay is marked confirming and disappears of
 * its own accord once the indexed record replaces it.
 */
async function registryRoute(req, send) {
  const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };

  // The volume's copy first. The one in web/data ships with the deploy, so
  // after every update it is the empty file from the repository until an
  // indexing pass finishes, and that pass can take minutes. Serving it in the
  // meantime is what made a launched coin disappear.
  const read = async (path) => {
    try {
      const parsed = JSON.parse(await readFile(path, 'utf8'));
      return parsed?.assets ? parsed : null;
    } catch {
      return null;
    }
  };

  const kept = await read(dataPath('registry.json'));
  const shipped = await read(join(ROOT, 'data', 'registry.json'));

  // Whichever actually has assets wins; between two that do, the newer one.
  let registry = [kept, shipped].filter(Boolean).sort((a, b) => {
    if (Boolean(a.assets.length) !== Boolean(b.assets.length)) return a.assets.length ? -1 : 1;
    return String(b.generatedAt ?? '').localeCompare(String(a.generatedAt ?? ''));
  })[0];

  if (!registry) registry = { assets: [], claims: [], refused: [], totals: { assets: 0, claims: 0, burned: '0', issued: '0' }, empty: true };

  try {
    registry = await withPending(registry, {
      assetsPath: dataPath('assets.json'),
      publishedPath: dataPath('published.json'),
    });
  } catch (e) {
    // A broken overlay must not take the registry down with it: the indexed
    // assets are still true, and serving them late is better than not at all.
    console.error('[registry] ' + (e && e.message));
  }

  // This route bypasses the static handler, so it does its own compressing.
  // The registry is the largest thing the pad fetches and it is fetched on
  // every page.
  let body = Buffer.from(JSON.stringify(registry));
  if (String(req.headers['accept-encoding'] ?? '').includes('gzip') && body.length > 1024) {
    body = gzipSync(body);
    headers['content-encoding'] = 'gzip';
    headers.vary = 'accept-encoding';
  }
  headers['content-length'] = String(body.length);
  return send(200, headers, body);
}

/**
 * Forward one whitelisted JSON-RPC call upstream. Single requests only: a
 * batch is a way to smuggle a disallowed method past a per-request check.
 */
/**
 * The quote assets a coin may be paired with, read off the pump.fun program.
 *
 * Served from here rather than from the page, because the page would otherwise
 * need a Solana RPC of its own and the list takes three rounds of calls to
 * assemble. Cached, so a busy minute is not 169 lookups per visitor.
 */
const QUOTES = new QuoteAssets((method, params) => solanaCall(method, params));

async function quotesRoute(send) {
  const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=300' };
  try {
    const assets = await QUOTES.all();
    return send(200, headers, JSON.stringify({ assets }));
  } catch (e) {
    console.error('[quotes] ' + (e && e.message));
    // No list means no custom pairs offered. The SOL launch still works, and
    // a picker with nothing in it is better than a picker full of guesses.
    return send(503, { ...headers, 'cache-control': 'no-store' },
      JSON.stringify({ error: 'the pair list could not be read just now', assets: [] }));
  }
}

/** Artwork the pad has already fetched, kept on the volume across deploys. */
const IMAGES = new ImageCache(dataDir());

/** One Solana JSON-RPC call from the server itself, primary then fallbacks. */
async function solanaCall(method, params) {
  const upstreams = [process.env.SOLANA_RPC, ...(process.env.SOLANA_RPC_FALLBACK ?? '').split(','), 'https://api.mainnet-beta.solana.com']
    .map((u) => (u ?? '').trim())
    .filter(Boolean);

  let problem = 'no upstream was reachable';
  for (const upstream of upstreams) {
    try {
      const res = await fetch(upstream, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(process.env.SOLANA_RPC_KEY ? { 'x-api-key': process.env.SOLANA_RPC_KEY } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(10_000),
      });
      const body = await res.json();
      if (body.error) { problem = body.error.message ?? 'rpc error'; continue; }
      return body.result;
    } catch (e) {
      problem = e.message;
    }
  }
  throw new Error(problem);
}

/**
 * The coin's own artwork, by Solana mint.
 *
 * Served from our origin so the page's connect-src and img-src stay closed.
 * A coin with no usable picture gets a 404 and the card draws its generated
 * art instead, which is a fallback rather than a failure.
 */
async function tokenImageRoute(url, send) {
  const mint = String(url.searchParams.get('mint') ?? '').trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) {
    return send(400, { 'content-type': 'application/json', 'cache-control': 'no-store' }, '{"error":"not a Solana mint"}');
  }

  let art = null;
  try {
    art = await IMAGES.get(mint, { rpcCall: solanaCall });
  } catch (e) {
    console.error('[image] ' + (e && e.message));
  }
  if (!art) {
    return send(404, { 'content-type': 'application/json', 'cache-control': 'public, max-age=300' }, '{"error":"no artwork"}');
  }

  return send(200, {
    'content-type': art.contentType,
    // The picture for a mint does not change, so let browsers keep it.
    'cache-control': 'public, max-age=604800, immutable',
    'content-length': String(art.body.length),
  }, art.body);
}

async function rpcProxy(req, send) {
  const json = (code, body) => send(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, JSON.stringify(body));

  // Primary first, then any fallbacks. A paid endpoint that has run out of
  // credits answers 429 with a JSON-RPC error rather than an HTTP error, so a
  // status check alone would call that a success and serve it to the page.
  const upstreams = [process.env.SOLANA_RPC, ...(process.env.SOLANA_RPC_FALLBACK ?? '').split(',')]
    .map((u) => (u ?? '').trim())
    .filter(Boolean);
  if (!upstreams.length) return json(503, { error: 'No Solana RPC is configured on this deployment.' });

  if (!rpcAllowed(clientIp(req))) return json(429, { error: 'Too many requests.' });

  let body;
  try {
    body = JSON.parse(await readBody(req, RPC_MAX_BODY));
  } catch (e) {
    return json(400, { error: 'Bad request: ' + e.message });
  }
  if (Array.isArray(body)) return json(400, { error: 'Batched calls are not proxied.' });
  if (!body || typeof body.method !== 'string') return json(400, { error: 'Missing method.' });
  if (!RPC_ALLOWED.has(body.method)) return json(403, { error: `Method ${body.method} is not proxied.` });

  const payload = JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, method: body.method, params: body.params ?? [] });
  let lastProblem = 'no upstream was reachable';

  for (let i = 0; i < upstreams.length; i++) {
    const upstream = upstreams[i];
    const last = i === upstreams.length - 1;
    try {
      const res = await fetch(upstream, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(process.env.SOLANA_RPC_KEY ? { 'x-api-key': process.env.SOLANA_RPC_KEY } : {}),
        },
        body: payload,
        signal: AbortSignal.timeout(20_000),
      });
      const text = await res.text();

      // Exhausted credits and rate limits arrive both ways: as an HTTP status,
      // and as a 200 carrying a JSON-RPC error. Treat both as "try the next
      // one" rather than handing the page a result it cannot use.
      let exhausted = res.status === 429 || res.status >= 500;
      if (!exhausted && text.includes('"error"')) {
        try {
          const code = JSON.parse(text)?.error?.code;
          if (code === 429 || code === -32005) exhausted = true;
        } catch { /* not JSON we can read; pass it through */ }
      }

      if (exhausted && !last) {
        lastProblem = `${hostOf(upstream)} answered ${res.status}`;
        console.log(`[rpc] ${lastProblem}; falling back`);
        continue;
      }
      return send(res.status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, text);
    } catch (e) {
      lastProblem = `${hostOf(upstream)}: ${e.message}`;
      if (last) return json(502, { error: 'Upstream RPC failed: ' + lastProblem });
      console.log(`[rpc] ${lastProblem}; falling back`);
    }
  }
  return json(502, { error: 'Upstream RPC failed: ' + lastProblem });
}

/** Behind Render's proxy the socket address is the proxy, not the visitor. */
const clientIp = (req) =>
  (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown';

/** A host name for a log line, so a key in the path is never written down. */
const hostOf = (u) => { try { return new URL(u).host; } catch { return 'rpc'; } };

/**
 * Forward the launch metadata, image and all, to pump.fun's IPFS route and
 * hand back the metadataUri. The multipart body is passed through untouched
 * so its boundary survives; re-encoding it here would only be a chance to
 * corrupt someone's image.
 */
async function ipfsProxy(req, send) {
  const json = (code, body) => send(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, JSON.stringify(body));

  const ip = clientIp(req);
  if (!rpcAllowed(ip)) return json(429, { error: 'Too many requests.' });

  const type = req.headers['content-type'] ?? '';
  if (!type.startsWith('multipart/form-data')) return json(400, { error: 'Expected multipart/form-data.' });

  let body;
  try {
    body = await readBody(req, IMAGE_MAX_BODY);
  } catch {
    return json(413, { error: 'That image is too large. Keep it under 6 MB.' });
  }

  try {
    const res = await fetch(PUMP_IPFS, {
      method: 'POST',
      headers: { 'content-type': type },
      body,
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    return send(res.status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, text);
  } catch (e) {
    return json(502, { error: 'The metadata host did not respond: ' + e.message });
  }
}

/**
 * Ask PumpPortal to build the create transaction. It comes back as raw
 * transaction bytes, unsigned — nobody here holds a key, and the visitor's
 * wallet is what finally signs and broadcasts it.
 */
async function pumpCreateProxy(req, send) {
  const json = (code, body) => send(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, JSON.stringify(body));

  const ip = clientIp(req);
  if (!rpcAllowed(ip)) return json(429, { error: 'Too many requests.' });

  let body;
  try {
    body = JSON.parse(await readBody(req, RPC_MAX_BODY));
  } catch (e) {
    return json(400, { error: 'Bad request: ' + e.message });
  }
  if (body.action !== 'create') return json(400, { error: 'This route only builds create transactions.' });
  if (typeof body.publicKey !== 'string') return json(400, { error: 'Missing publicKey.' });

  try {
    const res = await fetch(PUMP_TRADE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(45_000),
    });
    if (!res.ok) {
      const detail = await res.text();
      return json(res.status, { error: `The launch service refused this: ${detail.slice(0, 400)}` });
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    return send(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store', 'content-length': String(bytes.length) }, bytes);
  } catch (e) {
    return json(502, { error: 'The launch service did not respond: ' + e.message });
  }
}

/**
 * How many confirmations a Zcash transaction has.
 *
 * The pad shows a freshly registered asset before the indexer will count it,
 * so it needs a way to say how far along the confirmation is rather than
 * leaving somebody watching an empty page for twelve minutes.
 */
async function zcashTxRoute(url, send) {
  const json = (code, body) => send(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, JSON.stringify(body));
  const txid = String(url.searchParams.get('txid') ?? '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(txid)) return json(400, { error: 'txid must be 32 bytes of hex' });
  if (!RELAY) return json(503, { error: 'no Zcash node configured' });

  try {
    const tx = await RELAY.zcash.transaction(txid);
    const mined = tx?.in_active_chain === true || (tx?.confirmations ?? 0) >= 1;
    return json(200, {
      txid,
      found: Boolean(tx),
      mined,
      confirmations: tx?.confirmations ?? (mined ? 1 : 0),
      // What the indexer waits for before counting a record.
      required: 10,
    });
  } catch (e) {
    return json(502, { error: 'could not read that transaction: ' + (e?.message ?? 'unknown') });
  }
}

/**
 * Registrations in flight, keyed by mint.
 *
 * Publishing needs three calls to a node that allows about three per window,
 * so the work can outlast any proxy's patience. The request therefore starts
 * the job and returns immediately; the client asks again until it is done.
 * Registration is idempotent per mint, so asking twice never publishes twice.
 */
const REGISTERING = new Map();

/** Register a Solana mint as an asset by publishing a GENESIS on Zcash. */
async function registerRoute(req, send) {
  const json = (code, body) => send(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, JSON.stringify(body));

  if (!RELAY) return json(503, { error: 'This deployment has no relay configured.' });
  if (!rpcAllowed(clientIp(req))) return json(429, { error: 'Too many requests.' });

  let body;
  try {
    body = JSON.parse(await readBody(req, RPC_MAX_BODY));
  } catch (e) {
    return json(400, { error: 'Bad request: ' + e.message });
  }

  const mint = String(body.mint ?? '').trim();
  if (!mint) return json(400, { error: 'a mint is required' });

  const existing = REGISTERING.get(mint);
  if (existing) {
    if (existing.state === 'working') return json(202, { state: 'working', mint });
    REGISTERING.delete(mint);
    if (existing.state === 'done') return json(200, existing.result);
    return json(existing.status ?? 500, { error: existing.error });
  }

  const job = { state: 'working' };
  REGISTERING.set(mint, job);

  RELAY.register({
    mint,
    symbol: body.symbol,
    decimals: Number.isInteger(body.decimals) ? body.decimals : undefined,
    rateNum: Number.isInteger(body.rateNum) ? body.rateNum : 1,
    rateDen: Number.isInteger(body.rateDen) ? body.rateDen : 1,
    sealed: Boolean(body.sealed),
    seed: process.env.ZCASH_RELAY_UTXO ?? null,
  }).then((out) => {
    console.log(`[relay] registered ${out.mint} as ${out.symbol || '(no ticker)'} in ${out.txid}`);
    Object.assign(job, { state: 'done', result: out });
  }).catch((e) => {
    const isRelay = e instanceof RelayError;
    if (!isRelay) console.error('[relay] ' + (e && e.message));
    Object.assign(job, {
      state: 'failed',
      status: isRelay ? (e.status ?? 400) : 500,
      error: isRelay ? e.message : 'The relay could not register that: ' + (e?.message ?? 'unknown error'),
    });
  });

  return json(202, { state: 'working', mint });
}

/**
 * Publish a claim for somebody. Everything this asserts is re-read from the
 * chains — the caller's word is taken for nothing that matters.
 */
async function claimRoute(req, send) {
  const json = (code, body) => send(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, JSON.stringify(body));

  if (!RELAY) return json(503, { error: 'This deployment has no claim relay configured.' });
  if (!rpcAllowed(clientIp(req))) return json(429, { error: 'Too many requests.' });

  let body;
  try {
    body = JSON.parse(await readBody(req, RPC_MAX_BODY));
  } catch (e) {
    return json(400, { error: 'Bad request: ' + e.message });
  }

  try {
    const out = await RELAY.publish({
      assetId: body.assetId,
      burnRef: body.burnRef,
      address: body.address,
      signature: body.signature,
      seed: process.env.ZCASH_RELAY_UTXO ?? null,
    });
    console.log(`[relay] published ${out.txid} for ${String(body.address).slice(0, 12)}… fee ${out.fee}, ${out.remaining} left`);
    return json(200, out);
  } catch (e) {
    if (e instanceof RelayError) return json(e.status ?? 400, { error: e.message });
    console.error('[relay] ' + (e && e.message));
    return json(500, { error: 'The relay could not publish that: ' + (e?.message ?? 'unknown error') });
  }
}

const server = createServer(async (req, res) => {
  const send = (code, headers, body) => {
    res.writeHead(code, { ...SECURITY, ...headers });
    res.end(req.method === 'HEAD' ? undefined : body);
  };

  try {
    const url = new URL(req.url, 'http://localhost');

    if (url.pathname === '/api/ipfs') {
      if (req.method !== 'POST') return send(405, { 'content-type': 'application/json', allow: 'POST' }, '{"error":"POST only"}');
      return ipfsProxy(req, send);
    }

    if (url.pathname === '/api/pump/create') {
      if (req.method !== 'POST') return send(405, { 'content-type': 'application/json', allow: 'POST' }, '{"error":"POST only"}');
      return pumpCreateProxy(req, send);
    }

    if (url.pathname === '/api/pump/quotes') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return send(405, { 'content-type': 'application/json', allow: 'GET' }, '{"error":"GET only"}');
      }
      return quotesRoute(send);
    }

    if (url.pathname === '/api/token-image') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return send(405, { 'content-type': 'application/json', allow: 'GET' }, '{"error":"GET only"}');
      }
      return tokenImageRoute(url, send);
    }

    if (url.pathname === '/api/zcash/tx') {
      if (req.method !== 'GET') return send(405, { 'content-type': 'application/json', allow: 'GET' }, '{"error":"GET only"}');
      return zcashTxRoute(url, send);
    }

    if (url.pathname === '/api/register') {
      if (req.method !== 'POST') return send(405, { 'content-type': 'application/json', allow: 'POST' }, '{"error":"POST only"}');
      return registerRoute(req, send);
    }

    if (url.pathname === '/api/claim') {
      if (req.method !== 'POST') return send(405, { 'content-type': 'application/json', allow: 'POST' }, '{"error":"POST only"}');
      return claimRoute(req, send);
    }

    if (url.pathname === '/rpc') {
      if (req.method !== 'POST') {
        return send(405, { 'content-type': 'application/json', allow: 'POST' }, '{"error":"POST only"}');
      }
      return rpcProxy(req, send);
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return send(405, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET, HEAD' }, 'method not allowed');
    }

    if (url.pathname === '/healthz') {
      const body = JSON.stringify({
        ok: true,
        uptimeSeconds: Math.round(process.uptime()),
        indexer: { ...lastIndex, running: indexing, intervalMinutes: INTERVAL_MIN },
        zcashConfigured: Boolean(process.env.ZCASH_RPC),
        relay: RELAY ? { address: RELAY.address, ready: true } : { ready: false },
      });
      return send(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, body);
    }

    // The one file the pad reads. Handled here rather than as a static file so
    // the confirming overlay reaches every page at once.
    if (url.pathname === '/data/registry.json') return registryRoute(req, send);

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

/**
 * Bring forward anything registered before the durable list existed.
 *
 * The relay's published-records log already names every GENESIS this
 * deployment broadcast. Copying those into the durable list once, at boot,
 * means the coins launched yesterday get the same guarantee as the ones
 * launched from now on.
 */
async function seedAssetLog() {
  if (!RELAY?.assets) return;
  try {
    const rows = await RELAY.published?.all() ?? [];
    const genesis = rows.filter((r) => r?.kind === 'genesis' && r.txid && r.mint);

    // And every asset the last indexing pass counted. That is the wider net:
    // the relay's notes only cover launches this deployment made, and only if
    // that file has never been disturbed, whereas anything the pad has ever
    // shown is in a registry somewhere.
    const counted = [];
    for (const path of [dataPath('registry.json'), join(ROOT, 'data', 'registry.json')]) {
      try {
        const registry = JSON.parse(await readFile(path, 'utf8'));
        for (const a of registry?.assets ?? []) {
          if (!a?.assetId || !a?.genesisTxid || !a?.mintB58) continue;
          counted.push({
            assetId: a.assetId, txid: a.genesisTxid, mint: a.mintB58, symbol: a.symbol,
            decimals: a.decimals, mintDecimals: a.mintDecimals,
            rateNum: a.rateNum, rateDen: a.rateDen, sealed: a.sealed,
          });
        }
      } catch { /* no registry there */ }
    }

    // And every GENESIS the indexer has ever parsed off the chain. This is the
    // widest source of all and the one that needs no successful pass today:
    // records.json is cumulative, so a coin indexed once is in it forever, and
    // the record itself carries the ticker, the mint and the rate.
    const parsed = [];
    try {
      for (const r of (await readJson('records.json', [])) ?? []) {
        if (!r?.txid || !r?.opReturn) continue;
        const bytes = Uint8Array.from(Array.isArray(r.opReturn) ? r.opReturn : Object.values(r.opReturn));
        const env = decode(bytes);
        if (!env.ok || env.op !== OP.GENESIS) continue;
        parsed.push({
          assetId: hex(await assetIdOf(r.txid)),
          txid: r.txid,
          mint: b58(env.mint),
          symbol: env.symbol || null,
          decimals: env.decimals,
          rateNum: env.rateNum,
          rateDen: env.rateDen,
          sealed: (env.flags & 1) === 1,
        });
      }
    } catch (e) {
      console.error('[assets] records: ' + (e && e.message));
    }

    if (!genesis.length && !counted.length && !parsed.length) return;

    const have = new Set((await RELAY.assets.all()).map((a) => a.assetId));
    let added = 0;
    for (const row of [...parsed, ...counted, ...genesis]) {
      const id = row.assetId ?? hex(await assetIdOf(row.txid));
      if (have.has(id)) continue;
      have.add(id);
      await RELAY.assets.add({ ...row, assetId: id });
      added++;
    }
    if (added) console.log(`[assets] carried ${added} earlier launch${added === 1 ? '' : 'es'} into the durable list`);
  } catch (e) {
    console.error('[assets] ' + (e && e.message));
  }
}

server.listen(PORT, HOST, () => {
  console.log(`ASH pad listening on ${HOST}:${PORT}`);
  console.log(`  zcash rpc    ${process.env.ZCASH_RPC ? 'configured' : 'not configured — registry will be empty'}`);
  console.log(`  reindex      ${INTERVAL_MIN > 0 ? `every ${INTERVAL_MIN} min` : 'disabled'}`);
  console.log(`  relay        ${RELAY ? RELAY.address : 'not configured'}`);

  // Index AFTER the port is open, never before. A paced scan of a real chain
  // takes minutes — at 12s per block it is longer than any platform's health
  // check will wait — and a server that will not answer is worse than one
  // serving a registry that is a few minutes behind.
  seedAssetLog();
  reindex().catch((e) => console.log('[index] first run failed: ' + e.message));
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
