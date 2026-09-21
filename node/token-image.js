// The coin's own artwork.
//
// Every card on the pad was drawing generated pixel art keyed off the
// asset_id, because nothing ever went and got the picture the launcher
// uploaded. The picture exists: pump.fun writes a metadata URI into the mint's
// own Token-2022 metadata extension, and that JSON carries an image URL.
//
// Fetching it from the page would mean opening up connect-src and img-src to
// every IPFS gateway anyone might use, which is a wide hole for a small gain.
// So the server resolves it once, caches the bytes on the volume, and serves
// them from our own origin. The page's policy stays exactly as tight as it is.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

/** Hosts we will fetch artwork from. Anything else is ignored, not followed. */
const ALLOWED = [
  /^https?:\/\/([a-z0-9-]+\.)*ipfs\.io\//i,
  /^https?:\/\/([a-z0-9-]+\.)*pinata\.cloud\//i,
  /^https?:\/\/([a-z0-9-]+\.)*mypinata\.cloud\//i,
  /^https?:\/\/([a-z0-9-]+\.)*dweb\.link\//i,
  /^https?:\/\/([a-z0-9-]+\.)*filebase\.io\//i,
  /^https?:\/\/([a-z0-9-]+\.)*cf-ipfs\.com\//i,
  /^https?:\/\/([a-z0-9-]+\.)*nftstorage\.link\//i,
  /^https?:\/\/([a-z0-9-]+\.)*arweave\.net\//i,
  /^https?:\/\/([a-z0-9-]+\.)*pump\.fun\//i,
  /^https?:\/\/([a-z0-9-]+\.)*irys\.xyz\//i,
];

/**
 * Gateways to try for a CID, in the order we trust them.
 *
 * pump.fun writes ipfs.io into its metadata, and ipfs.io now answers 429 to
 * most of it, so honouring the URL as written means no coin ever has a
 * picture. The content is addressed by hash, so any gateway serving that CID
 * serves the same bytes; which host the metadata happened to name carries no
 * meaning worth preserving. pump.fun's own pinning service goes first because
 * these are pump.fun coins and it has them.
 */
const GATEWAYS = [
  (cid, path) => `https://pump.mypinata.cloud/ipfs/${cid}${path}`,
  (cid, path) => `https://ipfs.filebase.io/ipfs/${cid}${path}`,
  (cid, path) => `https://gateway.pinata.cloud/ipfs/${cid}${path}`,
  (cid, path) => `https://ipfs.io/ipfs/${cid}${path}`,
  (cid, path) => `https://dweb.link/ipfs/${cid}${path}`,
];

const CID = '[A-Za-z0-9]{46,62}';

/** The content hash inside an IPFS URL, in any of the shapes they come in. */
export function cidOf(url) {
  let m = new RegExp(`^ipfs://(${CID})(/.*)?$`, 'i').exec(url);
  if (m) return { cid: m[1], path: m[2] ?? '' };
  m = new RegExp(`^https?://[^/]+/ipfs/(${CID})(/.*)?$`, 'i').exec(url);
  if (m) return { cid: m[1], path: m[2] ?? '' };
  m = new RegExp(`^https?://(${CID})\\.ipfs\\.[^/]+(/.*)?$`, 'i').exec(url);
  if (m) return { cid: m[1], path: m[2] ?? '' };
  return null;
}

const TYPES = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif',
  'image/webp': 'webp', 'image/avif': 'avif',
};

const MAX_BYTES = 3 * 1024 * 1024;
const FETCH_MS = 8_000;

const allowed = (url) => ALLOWED.some((re) => re.test(url));

/** One fetch, with a ceiling on both time and size. */
async function once(url, accept) {
  const res = await fetch(url, {
    headers: { accept },
    redirect: 'follow',
    signal: AbortSignal.timeout(FETCH_MS),
  });
  if (!res.ok) throw new Error(`${url.split('/')[2]} answered ${res.status}`);

  if (Number(res.headers.get('content-length') ?? 0) > MAX_BYTES) throw new Error('too large');
  const body = Buffer.from(await res.arrayBuffer());
  if (body.length > MAX_BYTES) throw new Error('too large');

  return { body, type: (res.headers.get('content-type') ?? '').split(';')[0].trim() };
}

/**
 * Fetch, trying every gateway that can serve this content before giving up.
 *
 * A single gateway rate-limiting us is the normal case, not the exception.
 */
async function get(url, { accept }) {
  const ipfs = cidOf(url);
  const candidates = ipfs
    ? GATEWAYS.map((g) => g(ipfs.cid, ipfs.path))
    : (allowed(url) ? [url] : []);

  if (!candidates.length) throw new Error('that is not somewhere we fetch artwork from');

  let problem = 'no gateway answered';
  for (const candidate of candidates) {
    try {
      return await once(candidate, accept);
    } catch (e) {
      problem = e.message;
    }
  }
  throw new Error(problem);
}

/**
 * Resolve a Solana mint to its artwork bytes.
 *
 * Two hops, both bounded: the mint's metadata URI, then the image it names.
 * Returns null rather than throwing when the coin simply has no usable
 * picture, because that is an ordinary outcome and the card falls back to its
 * generated mark.
 */
export async function resolveImage(mintB58, { rpcCall }) {
  const info = await rpcCall('getAccountInfo', [mintB58, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
  const extensions = info?.value?.data?.parsed?.info?.extensions ?? [];
  const uri = extensions.find((e) => e?.extension === 'tokenMetadata')?.state?.uri;
  if (!uri) return null;

  const meta = await get(uri, { accept: 'application/json' });
  let image;
  try {
    image = JSON.parse(meta.body.toString('utf8'))?.image;
  } catch {
    return null;
  }
  if (!image || typeof image !== 'string') return null;

  const art = await get(image, { accept: 'image/*' });
  const ext = TYPES[art.type];
  if (!ext) return null;                // not an image type we will serve back
  return { body: art.body, contentType: art.type, ext };
}

/**
 * The artwork for one mint, from the volume if we have already fetched it.
 *
 * Cached by mint rather than by asset_id, because the picture belongs to the
 * Solana coin and two registrations of the same mint share it.
 */
export class ImageCache {
  constructor(dir) {
    this.dir = dir;
    this.misses = new Map();            // mint -> when we last failed
  }

  #path(mint, ext) {
    return join(this.dir, 'images', `${mint}.${ext}`);
  }

  async cached(mint) {
    for (const ext of Object.values(TYPES)) {
      try {
        const body = await readFile(this.#path(mint, ext));
        const type = Object.keys(TYPES).find((k) => TYPES[k] === ext);
        return { body, contentType: type };
      } catch { /* try the next extension */ }
    }
    return null;
  }

  /**
   * Returns {body, contentType} or null.
   *
   * A coin with no picture is remembered as a miss for an hour, so a feed of
   * thirty cards does not turn into thirty upstream fetches on every load.
   */
  async get(mint, { rpcCall }) {
    const hit = await this.cached(mint);
    if (hit) return hit;

    const failedAt = this.misses.get(mint);
    if (failedAt && Date.now() - failedAt < 60 * 60_000) return null;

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
  }
}
