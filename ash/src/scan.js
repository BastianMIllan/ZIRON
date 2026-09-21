// ASH — reading the real chain.
//
// Walks Zcash blocks, pulls every transparent data output, and hands the ones
// that parse as ASH records to the indexer. Pair it with a Solana burn source
// and the result is the registry: every asset ever registered and every claim
// ever accepted, computed from public data on two chains and nothing else.
//
// This does not decrypt anything and cannot. Carrier amounts and holders live
// in encrypted memos; an indexer is not supposed to see them, and this one has
// no key with which to try.

import { decode, isAsh, OP, MAX_OP_RETURN_DATA } from './envelope.js';
import { rebuild } from './indexer.js';
import { unhex, hex } from './util.js';

/** Minimal JSON-RPC client for a Zcash node (zcashd or Zebra). */
export class ZcashRpc {
  constructor(url, { fetchImpl = globalThis.fetch, auth = null, headers = null, minIntervalMs = 0 } = {}) {
    this.url = url;
    this.fetch = fetchImpl;
    this.auth = auth;
    // Extra headers, for gateways that authenticate with one (Tatum wants an
    // x-api-key). Basic auth is what a self-hosted zcashd or Zebra expects.
    this.headers = headers;
    this.minIntervalMs = minIntervalMs;
    this.id = 0;
    this._chain = Promise.resolve();
    this._last = 0;
    this.calls = 0;
  }

  _pace() {
    if (!this.minIntervalMs) return Promise.resolve();
    const run = async () => {
      const wait = this.minIntervalMs - (Date.now() - this._last);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      this._last = Date.now();
    };
    this._chain = this._chain.then(run, run);
    return this._chain;
  }

  async call(method, params = [], { retries = 3 } = {}) {
    let last;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        await this._pace();
        this.calls++;
        const headers = { 'content-type': 'application/json' };
        if (this.auth) headers.authorization = 'Basic ' + btoa(this.auth);
        if (this.headers) Object.assign(headers, this.headers);
        const res = await this.fetch(this.url, {
          method: 'POST', headers,
          body: JSON.stringify({ jsonrpc: '1.0', id: ++this.id, method, params }),
        });
        if (res.status === 429 || res.status >= 500) {
          const after = Number(res.headers.get('retry-after') ?? 0);
          const e = new Error(`rpc ${res.status}`);
          e.retryAfterMs = after > 0 ? after * 1000 : null;
          e.rateLimited = res.status === 429;
          throw e;
        }
        const json = await res.json();
        if (json.error) throw new Error(`${method}: ${json.error.message ?? JSON.stringify(json.error)}`);
        return json.result;
      } catch (e) {
        last = e;
        if (attempt < retries) await new Promise((r) => setTimeout(r, e.retryAfterMs ?? 600 * 2 ** attempt));
      }
    }
    throw last;
  }

  blockCount() { return this.call('getblockcount'); }
  blockchainInfo() { return this.call('getblockchaininfo'); }
  /** verbosity 2 returns the block with full transaction objects */
  block(height, verbosity = 2) { return this.call('getblock', [String(height), verbosity]); }
}

/** Pull the data payload out of an OP_RETURN scriptPubKey hex, or null. */
export function dataPayload(scriptHex) {
  if (typeof scriptHex !== 'string' || scriptHex.length < 4) return null;
  let bytes;
  try { bytes = unhex(scriptHex); } catch { return null; }
  if (bytes[0] !== 0x6a) return null;          // OP_RETURN
  let i = 1;
  const op = bytes[i++];
  let len;
  if (op <= 0x4b) len = op;                     // direct push
  else if (op === 0x4c) len = bytes[i++];       // OP_PUSHDATA1
  else if (op === 0x4d) { len = bytes[i] | (bytes[i + 1] << 8); i += 2; }
  else return null;                             // anything larger is not ours
  if (len > MAX_OP_RETURN_DATA) return null;
  const payload = bytes.subarray(i, i + len);
  return payload.length === len ? payload : null;
}

/** Every ASH record in one block, in transaction order. */
export function recordsInBlock(block) {
  const out = [];
  const txs = block?.tx ?? [];
  for (let index = 0; index < txs.length; index++) {
    const tx = txs[index];
    if (typeof tx === 'string') continue;       // verbosity too low to be useful
    const vout = tx.vout ?? [];
    // Consider every data output, but only the ones carrying our magic. A
    // transaction may legitimately hold another protocol's OP_RETURN before
    // ours; taking the first data output regardless would drop a real record
    // and file a stranger's data as an ASH rule violation.
    const ours = [];
    for (const o of vout) {
      const data = dataPayload(o?.scriptPubKey?.hex);
      if (data && isAsh(data)) ours.push(data);
    }
    if (!ours.length) continue;
    // One record per transaction. If a transaction carries two, the first wins
    // and the rest are ignored — a record must never be ambiguous.
    const payload = ours[0];
    const env = decode(payload);
    out.push({
      txid: tx.txid,
      height: block.height,
      index,
      confirmations: block.confirmations ?? 0,
      opReturn: payload,
      // >1 means the transaction carried more than one ASH record; only the
      // first is in force.
      ashOutputs: ours.length,
      // commitments of this transaction's shielded outputs, for R7
      outputCmx: shieldedCommitments(tx),
      // the nullifiers it reveals, for R16: a claim must spend the note the
      // burner named
      nullifiers: shieldedNullifiers(tx),
    });
  }
  return out;
}

/** The Ironwood (and Orchard) nullifiers a transaction reveals. */
function shieldedNullifiers(tx) {
  const out = [];
  for (const key of ['ironwood', 'orchard']) {
    for (const a of tx?.[key]?.actions ?? []) {
      const nf = a.nullifier ?? a.nf;
      if (nf) out.push(String(nf).toLowerCase());
    }
  }
  return out;
}

/** The Ironwood (and Orchard) note commitments a transaction creates. */
function shieldedCommitments(tx) {
  const out = [];
  for (const key of ['ironwood', 'orchard']) {
    for (const a of tx?.[key]?.actions ?? []) {
      if (a.cmx) out.push(String(a.cmx).toLowerCase());
    }
  }
  return out;
}

/**
 * Scan a height range for ASH records.
 *
 * `onProgress` is called per block so a caller can show something; `signal`
 * aborts. Returns the records and a plain account of what was read, because a
 * scan that quietly skipped blocks would under-report supply and look identical
 * to one that found nothing.
 */
export async function scanRange(rpc, { from, to, onProgress = null, signal = null } = {}) {
  const records = [];
  const stats = { blocksRead: 0, blocksFailed: 0, recordsFound: 0, from, to, errors: [] };

  for (let h = from; h <= to; h++) {
    if (signal?.aborted) { stats.aborted = true; break; }
    try {
      const block = await rpc.block(h, 2);
      stats.blocksRead++;
      const found = recordsInBlock(block);
      stats.recordsFound += found.length;
      records.push(...found);
      onProgress?.({ height: h, found: found.length, stats });
    } catch (e) {
      stats.blocksFailed++;
      if (stats.errors.length < 5) stats.errors.push(`${h}: ${e.message}`);
    }
  }

  if (stats.blocksFailed) {
    stats.warning =
      `${stats.blocksFailed} of ${to - from + 1} blocks could not be read; this registry is a lower bound`;
  }
  return { records, stats };
}

/**
 * Build the registry from a scan. `solana` resolves burn_ref -> burn; without
 * it every CLAIM is refused at R4, which is correct rather than convenient.
 */
export async function buildRegistry({ records, solana, depth }) {
  const state = await rebuild(records, { solana, depth });
  return state;
}
