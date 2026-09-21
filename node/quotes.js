// The quote assets a coin can be paired with.
//
// pump.fun keeps this list on chain, in one account: a `QuoteControl` PDA
// holding a vector of (mint, initial_virtual_quote_reserves). There is no
// public HTTP endpoint for it — we looked — so reading the account is the only
// honest way to know what is currently allowed.
//
// It has to be read live rather than baked in. The list went from 93 entries
// at launch to 167 twelve days later, an admin rewrites it every couple of
// hours to re-tune the reserves as prices move, and repricing removes and
// re-appends an entry, so positions are not stable either. A hardcoded copy
// would be wrong within days and would offer people pairs that no longer
// exist.
//
// What this module does not do is decide anything. It reports what the program
// will accept, and the launch form offers exactly that.

import { readJson, writeJson } from './data.js';
import { findPda, QUOTE_CONTROL, SPL_TOKEN, TOKEN_2022 } from '../ash/src/pump.js';
import { b58, unb58, ascii } from '../ash/src/util.js';

/** Wrapped SOL, the default quote. Not in QuoteControl; it is the no-op case. */
export const WSOL = 'So11111111111111111111111111111111111111112';

/** USDC is admitted through an older field on the Global account, not QuoteControl. */
export const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

const METAPLEX = 'metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s';

/** How long a cached list is served before we ask the chain again. */
const FRESH_MS = 10 * 60_000;

const CACHE_FILE = 'quote-mints.json';

/** Parse the QuoteControl account: disc(8) admin(32) reserved(64) len(u32) then 40-byte entries. */
export function parseQuoteControl(raw) {
  if (raw.length < 108) throw new Error('the quote-control account is too short to parse');
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const count = view.getUint32(104, true);

  // The account is sized to fit exactly. If it is not, we are reading a layout
  // that has changed, and guessing past that point would invent quote assets.
  if (104 + 4 + count * 40 !== raw.length) {
    throw new Error(`the quote-control layout has changed: ${count} entries do not fill ${raw.length} bytes`);
  }

  const out = [];
  for (let i = 0; i < count; i++) {
    const at = 108 + i * 40;
    out.push({
      mint: b58(raw.slice(at, at + 32)),
      initialVirtualQuoteReserves: String(view.getBigUint64(at + 32, true)),
    });
  }
  return { admin: b58(raw.slice(8, 40)), mints: out };
}

/** Metaplex stores name and symbol as length-prefixed, null-padded strings. */
function parseMetaplex(raw) {
  try {
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    let p = 1 + 32 + 32;                       // key, update authority, mint
    const read = () => {
      const n = view.getUint32(p, true);
      p += 4;
      const s = new TextDecoder().decode(raw.slice(p, p + n)).replace(/\0+$/, '').trim();
      p += n;
      return s;
    };
    const name = read();
    const symbol = read();
    return { name, symbol };
  } catch {
    return null;
  }
}

const chunk = (xs, n) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

/**
 * Read the whole list from the chain and put names to it.
 *
 * `call` is a Solana JSON-RPC caller. Everything here is read: no key, no
 * signature, nothing that could spend anything.
 */
export async function fetchQuoteAssets(call) {
  const account = await call('getAccountInfo', [QUOTE_CONTROL, { encoding: 'base64', commitment: 'confirmed' }]);
  if (!account?.value?.data?.[0]) throw new Error('the quote-control account could not be read');
  const { mints } = parseQuoteControl(Buffer.from(account.value.data[0], 'base64'));

  const reserves = new Map(mints.map((m) => [m.mint, m.initialVirtualQuoteReserves]));
  const addresses = [USDC, ...mints.map((m) => m.mint)];

  // Decimals and the owning token program come from the mint itself. Both
  // matter: the token program decides which account addresses we derive, and
  // getting it wrong points the pair at an account that does not exist.
  const rows = new Map();
  for (const batch of chunk(addresses, 100)) {
    const res = await call('getMultipleAccounts', [batch, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
    (res?.value ?? []).forEach((v, i) => {
      const mint = batch[i];
      if (!v) return;
      const info = v.data?.parsed?.info;
      if (!info) return;
      const meta = (info.extensions ?? []).find((e) => e?.extension === 'tokenMetadata')?.state;
      rows.set(mint, {
        mint,
        symbol: meta?.symbol?.trim() || null,
        name: meta?.name?.trim() || null,
        decimals: info.decimals ?? 0,
        tokenProgram: v.owner,
        initialVirtualQuoteReserves: reserves.get(mint) ?? null,
        source: mint === USDC ? 'global' : 'quoteControl',
      });
    });
  }

  // Legacy SPL mints carry no on-chain name, so their metadata lives in a
  // Metaplex account keyed by the mint. Roughly half the list needs this.
  const unnamed = [...rows.values()].filter((r) => !r.symbol);
  if (unnamed.length) {
    const pdas = unnamed.map((r) => ({
      mint: r.mint,
      pda: findPda([ascii('metadata'), unb58(METAPLEX), unb58(r.mint)], METAPLEX).address,
    }));
    for (const batch of chunk(pdas, 100)) {
      const res = await call('getMultipleAccounts', [batch.map((p) => p.pda), { encoding: 'base64', commitment: 'confirmed' }]);
      (res?.value ?? []).forEach((v, i) => {
        if (!v?.data?.[0]) return;
        const parsed = parseMetaplex(Buffer.from(v.data[0], 'base64'));
        if (!parsed?.symbol) return;
        const row = rows.get(batch[i].mint);
        if (row) { row.symbol = parsed.symbol; row.name = parsed.name || row.name; }
      });
    }
  }

  // SOL first, because it is the default and the one most people want, then
  // everything else alphabetically so a long list can be scanned.
  const rest = [...rows.values()].sort((a, b) =>
    (a.symbol ?? a.mint).localeCompare(b.symbol ?? b.mint, 'en', { sensitivity: 'base' }));

  return [
    { mint: WSOL, symbol: 'SOL', name: 'Solana', decimals: 9, tokenProgram: SPL_TOKEN, initialVirtualQuoteReserves: null, source: 'native' },
    ...rest,
  ];
}

/**
 * The list, cached.
 *
 * Kept in memory for ten minutes and mirrored onto the volume, so a deploy
 * serves a good list immediately rather than making the first visitor wait on
 * three rounds of RPC. A stale list is served rather than an error if the
 * chain cannot be reached: the pairs in it were real minutes ago, and an empty
 * picker is worse than a slightly old one.
 */
export class QuoteAssets {
  constructor(call) {
    this.call = call;
    this.rows = null;
    this.at = 0;
    this.inFlight = null;
  }

  async #refresh() {
    const rows = await fetchQuoteAssets(this.call);
    this.rows = rows;
    this.at = Date.now();
    await writeJson(CACHE_FILE, { at: new Date().toISOString(), rows }).catch(() => {});
    return rows;
  }

  async all() {
    if (this.rows && Date.now() - this.at < FRESH_MS) return this.rows;

    if (!this.rows) {
      const kept = await readJson(CACHE_FILE, null);
      if (kept?.rows?.length) {
        this.rows = kept.rows;
        this.at = Date.parse(kept.at ?? '') || 0;
        if (Date.now() - this.at < FRESH_MS) return this.rows;
      }
    }

    // One refresh at a time. A cold start with thirty visitors must not become
    // thirty identical passes over a rate-limited endpoint.
    this.inFlight ??= this.#refresh().finally(() => { this.inFlight = null; });

    try {
      return await this.inFlight;
    } catch (e) {
      if (this.rows) return this.rows;        // stale beats nothing
      throw e;
    }
  }

  /** One asset by mint, or null. What the launch path checks before building. */
  async find(mint) {
    return (await this.all()).find((r) => r.mint === mint) ?? null;
  }
}
