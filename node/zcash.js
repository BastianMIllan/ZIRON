// Talking to a Zcash node, and keeping track of our own coins.
//
// Two jobs. Read the chain — the tip, the consensus branch id, a transaction —
// and broadcast a signed one. Both are plain JSON-RPC, which is why this needs
// no gRPC client and no new dependency.
//
// The third job is subtler: we need a UTXO to spend, and a public node will
// not tell us which ones an address holds (getaddressutxos needs an address
// index that hosted endpoints do not run). We do not need it to. The relay
// spends from its own address, so it knows its own coins: the change output of
// each claim becomes the input of the next. Seed it once with a funding
// txid:vout and it walks itself forward from there.

// Bounded so a whole relay operation fits inside a proxy timeout: three
// RPC calls, each at most two retries, is about forty seconds of worst case.
const RPC_TIMEOUT_MS = 20_000;
const RPC_RETRIES = 2;

/**
 * The node we can afford answers roughly one call every five seconds, and the
 * indexer competes for the same budget. A user-facing call that loses that race
 * must wait and try again, not fail: from the outside a rate limit and a broken
 * relay look identical, and only one of them is worth telling somebody about.
 */
const retryable = (e) => /timeout|aborted|429|rate|ETIMEDOUT|ECONNRESET|fetch failed|socket/i.test(e?.message ?? '');

/**
 * Minimum gap between calls to the node.
 *
 * Measured, not guessed: three calls twelve seconds apart all succeed, three
 * calls back to back give one success and two 429s. Retrying a burst does not
 * help, because the burst is the problem. So calls queue and are spaced.
 */
const MIN_INTERVAL_MS = Number(process.env.ZCASH_PACE ?? 9000);

export class ZcashRpcError extends Error {
  constructor(message, code = null) {
    super(message);
    this.name = 'ZcashRpcError';
    this.code = code;
  }
}

export class ZcashNode {
  constructor(url, { key = null, minIntervalMs = MIN_INTERVAL_MS } = {}) {
    if (!url) throw new Error('ZcashNode needs an RPC url');
    this.url = url;
    this.key = key;
    this.id = 0;
    this.minIntervalMs = minIntervalMs;
    this._chain = Promise.resolve();
    this._last = 0;
  }

  /** Serialise and space requests, so a burst never becomes a 429. */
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

  async call(method, params = [], { retries = RPC_RETRIES } = {}) {
    let last;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt) {
        // Back off, with a floor above the node's own rate window so a retry
        // is not spent losing the same race again.
        await new Promise((r) => setTimeout(r, Math.min(6_000, 2_500 * attempt)));
      }
      await this._pace();
      let res;
      try {
        res = await fetch(this.url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(this.key ? { 'x-api-key': this.key } : {}),
          },
          body: JSON.stringify({ jsonrpc: '1.0', id: ++this.id, method, params }),
          signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
        });
      } catch (e) {
        last = new ZcashRpcError(`could not reach the Zcash node: ${e.message}`);
        if (retryable(e)) continue;
        throw last;
      }

      if (res.status === 429 || res.status >= 500) {
        last = new ZcashRpcError(`the Zcash node answered ${res.status}`);
        continue;
      }

      let body;
      try {
        body = await res.json();
      } catch {
        last = new ZcashRpcError(`the Zcash node answered ${res.status} with no JSON`);
        continue;
      }
      if (body.error) throw new ZcashRpcError(body.error.message ?? String(body.error), body.error.code);
      return body.result;
    }
    throw last ?? new ZcashRpcError('the Zcash node did not answer');
  }

  /**
   * The tip and the consensus branch id to sign under.
   *
   * The branch id is read every time and never cached across an upgrade: it is
   * baked into the v5 header and into the sighash personalization, so a stale
   * one produces a transaction every node rejects. NU7 changes it.
   */
  async chain() {
    const info = await this.call('getblockchaininfo');
    const branch = info?.consensus?.nextblock;
    if (!branch) throw new ZcashRpcError('this node does not report a consensus branch id');
    return { tip: info.blocks, chain: info.chain, branchId: branch };
  }

  /** One transaction, verbose, so we can read its outputs. */
  transaction(txid) {
    return this.call('getrawtransaction', [txid, 1]);
  }

  /** Is this transaction in the mempool or a block? */
  async has(txid) {
    if (!txid) return false;
    try {
      return Boolean(await this.call('getrawtransaction', [txid, 1], { retries: 1 }));
    } catch {
      return false;
    }
  }

  /**
   * Broadcast. A node that says it already has the transaction is believed
   * only after the chain agrees.
   */
  async send(rawHex, txid = null) {
    try {
      return { txid: await this.call('sendrawtransaction', [rawHex]), already: false };
    } catch (e) {
      // A node has several ways of saying "I already have this", and a retry
      // after a timeout will always hit one of them: our signatures are
      // deterministic, so rebuilding produces the identical transaction and
      // the identical txid. Treating that as failure reports a successful
      // broadcast as a broken relay. But "dropped because it is already queued
      // for download" is the node saying it threw the submission away, not
      // that it kept it, so the claim is checked against the chain first.
      if (/already in (block chain|mempool)|already queued|already known|duplicate|txn-already|-27/i.test(e.message)) {
        if (await this.has(txid)) return { txid, already: true, detail: e.message };
        throw new ZcashRpcError(`the node did not keep this transaction: ${e.message}`);
      }
      throw e;
    }
  }
}

/**
 * The relay's own coins.
 *
 * Deliberately small and boring: one unspent output at a time, advanced by the
 * change of each claim. A relay that loses track of its change simply stops
 * relaying, which is the failure we want — never a double-spend.
 */
export class Wallet {
  constructor(node, { address }) {
    this.node = node;
    this.address = address;
    this.utxo = null;
  }

  /** Point the wallet at a funding output. Verified against the chain. */
  async seed(txid, vout) {
    const tx = await this.node.transaction(txid);
    const out = tx?.vout?.[vout];
    if (!out) throw new Error(`${txid}:${vout} is not an output of that transaction`);

    const addrs = out.scriptPubKey?.addresses ?? [];
    if (this.address && !addrs.includes(this.address)) {
      throw new Error(`${txid}:${vout} pays ${addrs.join(',') || 'nobody we know'}, not ${this.address}`);
    }
    // Zebra omits `confirmations` for a mempool transaction and reports
    // in_active_chain: false.
    const mined = tx.in_active_chain === true || (tx.confirmations ?? 0) >= 1;
    if (!mined) throw new Error('that funding output is still in the mempool');

    this.utxo = {
      txid,
      vout,
      value: BigInt(out.valueZat ?? Math.round(Number(out.value) * 1e8)),
      script: out.scriptPubKey.hex,
    };
    return this.utxo;
  }

  /** What we can spend right now, or null. */
  available() {
    return this.utxo;
  }

  /**
   * Record that a claim spent our coin and made new change. Called only after
   * a successful broadcast — losing the chain here means a stuck relay, which
   * is recoverable, where guessing means a double-spend, which is not.
   */
  advance(txid, changeVout, changeValue, script) {
    this.utxo = changeValue > 0n
      ? { txid, vout: changeVout, value: changeValue, script }
      : null;
    return this.utxo;
  }
}
