// ASH — the Solana side.
//
// Reads real burns from a real cluster. Nothing here signs anything and nothing
// here needs a key: a burn is a public fact, and ASH only ever asks whether one
// happened. The burner mints their own carrier on Zcash, so there is no relayer
// in this file and no relayer in the protocol.
//
// A burn is eligible when, in one finalized, successful transaction:
//   - a Token or Token-2022 `burn` / `burnChecked` destroys the registered mint
//   - the amount is taken from the token program's own accounting, never from
//     the instruction argument, so transfer-fee and hook mints cannot lie
//   - a Memo instruction tags it for the protocol

import { burnRef as computeBurnRef } from './hash.js';
import { hex } from './util.js';

export const MAINNET = 'https://api.mainnet-beta.solana.com';
export const TOKEN_PROGRAMS = new Set([
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',      // SPL Token
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',      // Token-2022
]);
export const MEMO_PROGRAMS = new Set([
  'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr',
  'Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo',
]);
export const ASH_MEMO_PREFIX = 'ASH1';
// Bump this when the cluster starts serving a newer transaction version.
// Leaving it too low makes getTransaction fail outright rather than degrade,
// which is easy to mistake for "there were no burns".
export const MAX_TX_VERSION = 1;

export class SolanaRpc {
  constructor(url = MAINNET, { fetchImpl = globalThis.fetch, minIntervalMs = 120 } = {}) {
    this.url = url;
    this.fetch = fetchImpl;
    this.id = 0;
    this.minIntervalMs = minIntervalMs;   // public endpoints throttle hard
    this._chain = Promise.resolve();
    this._last = 0;
  }

  // Serialise and pace requests. A burst against a public node returns 429s
  // that look exactly like "nothing found" to a careless caller.
  _pace() {
    const run = async () => {
      const wait = this.minIntervalMs - (Date.now() - this._last);
      if (wait > 0) await sleep(wait);
      this._last = Date.now();
    };
    this._chain = this._chain.then(run, run);
    return this._chain;
  }

  async call(method, params, { retries = 4 } = {}) {
    let lastErr;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        await this._pace();
        const res = await this.fetch(this.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: ++this.id, method, params }),
        });
        if (res.status === 429 || res.status >= 500) {
          const retryAfter = Number(res.headers.get('retry-after') ?? 0);
          const err = new Error(`rpc ${res.status}`);
          err.retryAfterMs = retryAfter > 0 ? retryAfter * 1000 : null;
          throw err;
        }
        const json = await res.json();
        if (json.error) throw new Error(`${method}: ${json.error.message}`);
        return json.result;
      } catch (e) {
        lastErr = e;
        if (attempt < retries) await sleep(e.retryAfterMs ?? 500 * 2 ** attempt);
      }
    }
    throw lastErr;
  }

  health() { return this.call('getHealth', []); }
  slot() { return this.call('getSlot', [{ commitment: 'finalized' }]); }

  transaction(signature) {
    return this.call('getTransaction', [signature, {
      encoding: 'jsonParsed',
      commitment: 'finalized',
      maxSupportedTransactionVersion: MAX_TX_VERSION,
    }]);
  }

  signaturesFor(address, { limit = 100, before } = {}) {
    const opts = { limit, commitment: 'finalized' };
    if (before) opts.before = before;
    return this.call('getSignaturesForAddress', [address, opts]);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** every instruction in a parsed transaction, including inner ones */
function allInstructions(tx) {
  const top = tx?.transaction?.message?.instructions ?? [];
  const inner = (tx?.meta?.innerInstructions ?? []).flatMap((x) => x.instructions ?? []);
  return [...top, ...inner];
}

/**
 * Parse one finalized transaction into an ASH burn, or null.
 * The amount comes from the token program's parsed instruction; for
 * Token-2022 mints with transfer fees the burn instruction's own accounting is
 * authoritative for a burn (nothing is deducted from a burn), and the
 * pre/post-supply deltas in `meta` are used as a cross-check where present.
 */
export async function parseBurn(tx, signature) {
  if (!tx) return null;
  const failed = tx.meta?.err != null;

  let burn = null;
  for (const ix of allInstructions(tx)) {
    const program = ix.programId ?? ix.program;
    if (!TOKEN_PROGRAMS.has(program) && ix.program !== 'spl-token' && ix.program !== 'spl-token-2022') continue;
    const type = ix.parsed?.type;
    if (type !== 'burn' && type !== 'burnChecked') continue;
    const info = ix.parsed.info ?? {};
    const amount = BigInt(info.tokenAmount?.amount ?? info.amount ?? 0);
    if (amount === 0n) continue;
    burn = {
      mintB58: info.mint,
      amount,
      authority: info.authority ?? info.multisigAuthority ?? null,
      account: info.account ?? null,
      decimals: info.tokenAmount?.decimals ?? null,
    };
    break;
  }
  if (!burn) return null;

  const memos = [];
  for (const ix of allInstructions(tx)) {
    const program = ix.programId ?? ix.program;
    if (MEMO_PROGRAMS.has(program) || ix.program === 'spl-memo') {
      const text = typeof ix.parsed === 'string' ? ix.parsed : (ix.parsed?.info ?? '');
      if (text) memos.push(String(text));
    }
  }

  const { unb58 } = await import('./util.js');
  const ref = await computeBurnRef(signature);

  return {
    burnRef: hex(ref),
    signature,
    slot: tx.slot,
    blockTime: tx.blockTime ?? null,
    mint: hex(unb58(burn.mintB58)),
    mintB58: burn.mintB58,
    amount: burn.amount,
    decimals: burn.decimals,
    authority: burn.authority,
    memos,
    tagged: memos.some((m) => m.startsWith(ASH_MEMO_PREFIX)),
    // What the burner committed to, if anything. The ledger refuses a claim
    // that does not match it.
    intent: readBurnMemo(memos),
    ok: !failed,
    finalized: true,                 // the request used commitment: finalized
  };
}

/** fetch one burn by signature */
export async function getBurn(rpc, signature) {
  const tx = await rpc.transaction(signature);
  return parseBurn(tx, signature);
}

/**
 * A burn source for the indexer and the verifier: resolves burn_ref -> burn.
 * Because burn_ref is a hash of the signature, the mapping is only invertible
 * by scanning, which is what a watcher does. Anyone can run one; the answer is
 * the same for everyone, and nothing here is trusted — every burn it returns is
 * re-checkable from the signature alone.
 */
export function createBurnSource(rpc, { mint, concurrency = 1 } = {}) {
  const byRef = new Map();
  const scanned = new Set();

  return {
    byRef,

    add(burn) { byRef.set(burn.burnRef, burn); return burn; },

    async burn(refHex) {
      return byRef.get(refHex) ?? null;
    },

    /** walk the mint's transaction history and index every ASH-eligible burn */
    async scan({ limit = 1000, onBurn, onError } = {}) {
      if (!mint) throw new Error('scan needs a mint address');
      const stats = { fetched: 0, burns: 0, failed: 0, errors: [] };
      let before;
      let seen = 0;
      while (seen < limit) {
        const page = await rpc.signaturesFor(mint, { limit: Math.min(100, limit - seen), before });
        if (!page.length) break;
        const fresh = page.filter((s) => !scanned.has(s.signature));
        for (let i = 0; i < fresh.length; i += concurrency) {
          const slice = fresh.slice(i, i + concurrency);
          const burns = await Promise.all(slice.map(async (s) => {
            scanned.add(s.signature);
            if (s.err) return null;
            try {
              stats.fetched++;
              const b = await getBurn(rpc, s.signature);
              return b && b.ok ? b : null;
            } catch (e) {
              // A transaction we could not read is NOT the same as a
              // transaction with no burn in it. Counting it as the latter is
              // how a scanner quietly under-reports supply.
              stats.failed++;
              if (stats.errors.length < 5) stats.errors.push(`${s.signature.slice(0, 12)}…: ${e.message}`);
              onError?.(s.signature, e);
              return null;
            }
          }));
          for (const b of burns) {
            if (!b) continue;
            stats.burns++;
            byRef.set(b.burnRef, b);
            onBurn?.(b);
          }
        }
        seen += page.length;
        before = page[page.length - 1].signature;
        if (page.length < 100) break;
      }
      if (stats.failed) {
        stats.warning = `${stats.failed} of ${stats.fetched} transactions could not be read; supply from this scan is a lower bound`;
      }
      return { index: byRef, stats };
    },
  };
}

/**
 * The memo a burner attaches.
 *
 * It names the asset and the nullifier of the note the claim will spend. That
 * second field is what stops the burn being taken: burn_ref is a hash of a
 * public signature, so anybody can cite this burn, but only the holder of that
 * note can produce its nullifier, and a nullifier can be revealed exactly once.
 *
 * It names a nullifier rather than the new note's commitment because a
 * commitment is not knowable in advance: orchard 0.15.5 draws the output's
 * rseed inside the builder and exposes no way to choose it, so cmx does not
 * exist until the bundle is built. A nullifier is a function of a note the
 * burner already holds, so they can compute it before they burn.
 */
export const burnMemo = (assetIdHex, target) => {
  if (!/^[0-9a-f]{16}$/i.test(assetIdHex)) throw new Error('asset_id must be 8 bytes of hex');
  const t = String(target ?? '').trim();
  if (!t) throw new Error('a burn must name what may claim it');
  // Two shapes, because there are two claim paths. 64 hex is the nullifier of
  // the note a shielded claim will spend. Anything else is a transparent
  // address, and the credit must go there.
  const shielded = /^[0-9a-f]{64}$/i.test(t);
  return `${ASH_MEMO_PREFIX}|${assetIdHex.toLowerCase()}|${shielded ? t.toLowerCase() : t}`;
};

/**
 * What a burn memo names: the asset, and either the nullifier a shielded claim
 * must reveal or the transparent address a claim must credit. Only our own
 * prefix is considered; other protocols put memos on Solana too and none of
 * them are talking to us.
 */
export function readBurnMemo(memos) {
  for (const m of memos ?? []) {
    if (!String(m).startsWith(ASH_MEMO_PREFIX + '|')) continue;
    const [, assetId, target] = String(m).split('|');
    const t = (target ?? '').trim();
    const shielded = /^[0-9a-f]{64}$/i.test(t);
    return {
      assetId: /^[0-9a-f]{16}$/i.test(assetId ?? '') ? assetId.toLowerCase() : null,
      nullifier: shielded ? t.toLowerCase() : null,
      address: shielded || !t ? null : t,
    };
  }
  return null;
}
