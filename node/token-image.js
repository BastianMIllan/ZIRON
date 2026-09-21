// Artwork for a token.
//
// Two jobs. A launched coin's own picture, which pump.fun writes into the
// mint's Token-2022 metadata extension, and the logo for each of the 169 quote
// assets a coin can be paired with. The page fetches neither directly: the
// server resolves them, caches the bytes on the volume and serves them from our
// own origin, so the page's connect-src and img-src stay shut.
//
// Where artwork may come from used to be a list of permitted hosts. That was
// right when the only pictures were pump.fun coins on IPFS, and it is the wrong
// tool for the quote assets: their logos sit on arweave, on IPFS, and on
// project domains like wxmr.io, and any list of allowed hosts would be wrong
// within a week of pump.fun adding a pair.
//
// So the rule is about what a URL may REACH rather than who serves it. The real
// risk in a server-side fetcher is being pointed back inside our own network,
// so every destination is resolved and refused if it lands on a private,
// loopback or link-local address. Size, time and content type are still capped,
// and only an image type is ever served back.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

import { findPda } from '../ash/src/pump.js';
import { unb58, ascii } from '../ash/src/util.js';

/**
 * Gateways to try for a CID, in the order we trust them.
 *
 * pump.fun writes ipfs.io into its metadata and ipfs.io now answers 429 to most
 * of it, so honouring the URL as written means no coin ever has a picture. The
 * content is addressed by hash, so any gateway serving that CID serves the same
 * bytes; which host the metadata happened to name carries no meaning worth
 * preserving.
 */
const GATEWAYS = [
  (cid, path) => `https://pump.mypinata.cloud/ipfs/${cid}${path}`,
  (cid, path) => `https://ipfs.filebase.io/ipfs/${cid}${path}`,
  (cid, path) => `https://gateway.pinata.cloud/ipfs/${cid}${path}`,
  (cid, path) => `https://ipfs.io/ipfs/${cid}${path}`,
  (cid, path) => `https://dweb.link/ipfs/${cid}${path}`,
];

const CID_RE = '[A-Za-z0-9]{46,62}';

/** The content hash inside an IPFS URL, in any of the shapes they come in. */
export function cidOf(url) {
  let m = new RegExp(`^ipfs://(${CID_RE})(/.*)?$`, 'i').exec(url);
  if (m) return { cid: m[1], path: m[2] ?? '' };
  m = new RegExp(`^https?://[^/]+/ipfs/(${CID_RE})(/.*)?$`, 'i').exec(url);
  if (m) return { cid: m[1], path: m[2] ?? '' };
  m = new RegExp(`^https?://(${CID_RE})[.]ipfs[.][^/]+(/.*)?$`, 'i').exec(url);
  if (m) return { cid: m[1], path: m[2] ?? '' };
  return null;
}

const TYPES = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif',
  'image/webp': 'webp', 'image/avif': 'avif', 'image/svg+xml': 'svg',
};

const MAX_BYTES = 3 * 1024 * 1024;
const FETCH_MS = 8_000;

/** Addresses no outbound fetch of ours has any business reaching. */
export function isPrivateAddress(ip) {
  if (isIP(ip) === 6) {
    const a = ip.toLowerCase();
    if (a === '::1' || a === '::') return true;
    if (a.startsWith('fe80') || a.startsWith('fc') || a.startsWith('fd')) return true;
    // An IPv4 address mapped into v6 still points wherever the v4 one points.
    const mapped = /^::ffff:(\d+[.]\d+[.]\d+[.]\d+)$/.exec(a);
    return mapped ? isPrivateAddress(mapped[1]) : false;
  }
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || a === 127 || a === 0
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 169 && b === 254)
    || a >= 224;
}

/** Refuse anything that is not plain public http(s). */
export async function reachable(url, resolve = lookup) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;

  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) return !isPrivateAddress(host);
  try {
    const all = await resolve(host, { all: true });
    return all.length > 0 && all.every((a) => !isPrivateAddress(a.address));
  } catch {
    return false;
  }
}

/** One fetch, with a ceiling on time, size and where it may point. */
async function once(url, accept) {
  if (!(await reachable(url))) throw new Error('that address is not one we will fetch');

  const res = await fetch(url, {
    headers: { accept, 'user-agent': 'ziron-pad/1.0' },
    redirect: 'follow',
    signal: AbortSignal.timeout(FETCH_MS),
  });
  if (!res.ok) throw new Error(`${new URL(url).hostname} answered ${res.status}`);

  if (Number(res.headers.get('content-length') ?? 0) > MAX_BYTES) throw new Error('too large');
  const body = Buffer.from(await res.arrayBuffer());
  if (body.length > MAX_BYTES) throw new Error('too large');

  return { body, type: (res.headers.get('content-type') ?? '').split(';')[0].trim() };
}

/** Fetch, trying every gateway that can serve this content before giving up. */
async function get(url, { accept }) {
  const ipfs = cidOf(url);
  const candidates = ipfs ? GATEWAYS.map((g) => g(ipfs.cid, ipfs.path)) : [url];

  let problem = 'nothing answered';
  for (const candidate of candidates) {
    try {
      return await once(candidate, accept);
    } catch (e) {
      problem = e.message;
    }
  }
  throw new Error(problem);
}

const METAPLEX = 'metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s';

/** Metaplex stores name, symbol and uri as length-prefixed, null-padded strings. */
function metaplexUri(raw) {
  try {
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    let p = 1 + 32 + 32;                        // key, update authority, mint
    const read = () => {
      const n = view.getUint32(p, true);
      p += 4;
      const s = new TextDecoder().decode(raw.slice(p, p + n)).replace(/\0+$/, '').trim();
      p += n;
      return s;
    };
    read();                                     // name
    read();                                     // symbol
    return read() || null;                      // uri
  } catch {
    return null;
  }
}

/**
 * Where a mint says its metadata lives.
 *
 * Two places, because Solana has two conventions. A Token-2022 mint can carry
 * it in an extension on the mint itself, which is what pump.fun coins and the
 * xStock equities do. Everything older keeps it in a separate Metaplex account
 * derived from the mint.
 */
async function metadataUri(mintB58, rpcCall) {
  const info = await rpcCall('getAccountInfo', [mintB58, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
  const extensions = info?.value?.data?.parsed?.info?.extensions ?? [];
  const inline = extensions.find((e) => e?.extension === 'tokenMetadata')?.state?.uri;
  if (inline) return inline;

  const pda = findPda([ascii('metadata'), unb58(METAPLEX), unb58(mintB58)], METAPLEX).address;
  const meta = await rpcCall('getAccountInfo', [pda, { encoding: 'base64', commitment: 'confirmed' }]);
  if (!meta?.value?.data?.[0]) return null;
  return metaplexUri(Buffer.from(meta.value.data[0], 'base64'));
}

/**
 * Resolve a Solana mint to its artwork bytes.
 *
 * Returns null rather than throwing when a token simply has no usable picture.
 * That is an ordinary outcome — plenty of mints carry no metadata at all — and
 * the page draws a monogram instead.
 */
export async function resolveImage(mintB58, { rpcCall }) {
  const uri = await metadataUri(mintB58, rpcCall);
  if (!uri) return null;

  // Some tokens point straight at the picture; most point at a JSON document
  // that names it.
  const first = await get(uri, { accept: 'application/json, image/*' });
  let art = TYPES[first.type] ? first : null;

  if (!art) {
    let image;
    try {
      image = JSON.parse(first.body.toString('utf8'))?.image;
    } catch {
      return null;
    }
    if (!image || typeof image !== 'string') return null;
    art = await get(image, { accept: 'image/*' });
  }

  const ext = TYPES[art.type];
  if (!ext) return null;                        // not an image type we will serve back
  return { body: art.body, contentType: art.type, ext };
}

/**
 * The artwork for one mint, from the volume if we have already fetched it.
 *
 * Cached by mint rather than by asset_id, because the picture belongs to the
 * Solana token and two registrations of the same mint share it.
 */
export class ImageCache {
  constructor(dir) {
    this.dir = dir;
    this.misses = new Map();            // mint -> when we last failed
    this.inFlight = new Map();          // mint -> the fetch already running
  }

  #path(mint, ext) {
    return join(this.dir, 'images', `${mint}.${ext}`);
  }

  async cached(mint) {
    for (const [type, ext] of Object.entries(TYPES)) {
      try {
        return { body: await readFile(this.#path(mint, ext)), contentType: type };
      } catch { /* try the next extension */ }
    }
    return null;
  }

  /**
   * Returns {body, contentType} or null.
   *
   * A token with no picture is remembered as a miss for an hour, so a picker of
   * 169 rows does not become 169 upstream fetches on every load. Identical
   * requests already in flight share one fetch, because a grid of logos arrives
   * as a burst of parallel requests for the same few mints.
   */
  async get(mint, { rpcCall }) {
    const hit = await this.cached(mint);
    if (hit) return hit;

    const failedAt = this.misses.get(mint);
    if (failedAt && Date.now() - failedAt < 60 * 60_000) return null;

    if (this.inFlight.has(mint)) return this.inFlight.get(mint);

    const work = (async () => {
      let art;
      try {
        art = await resolveImage(mint, { rpcCall });
      } catch {
        art = null;
      }
      if (!art) {
        this.misses.set(mint, Date.now());
        return null;
      }

      try {
        await mkdir(join(this.dir, 'images'), { recursive: true });
        await writeFile(this.#path(mint, art.ext), art.body);
      } catch { /* serving it uncached is still serving it */ }

      return { body: art.body, contentType: art.contentType };
    })().finally(() => this.inFlight.delete(mint));

    this.inFlight.set(mint, work);
    return work;
  }
}
