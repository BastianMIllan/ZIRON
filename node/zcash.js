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

const RPC_TIMEOUT_MS = 25_000;

export class ZcashRpcError extends Error {
  constructor(message, code = null) {
    super(message);
    this.name = 'ZcashRpcError';
    this.code = code;
  }
}

export class ZcashNode {
  constructor(url, { key = null } = {}) {
    if (!url) throw new Error('ZcashNode needs an RPC url');
    this.url = url;
    this.key = key;
    this.id = 0;
  }

  async call(method, params = []) {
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
      throw new ZcashRpcError(`could not reach the Zcash node: ${e.message}`);
    }
    let body;
    try {
      body = await res.json();
    } catch {
      throw new ZcashRpcError(`the Zcash node answered ${res.status} with no JSON`);
    }
    if (body.error) throw new ZcashRpcError(body.error.message ?? String(body.error), body.error.code);
    return body.result;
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

  /** Broadcast. Already-known is success: someone else may have relayed it. */
  async send(rawHex) {
    try {
      return { txid: await this.call('sendrawtransaction', [rawHex]), already: false };
    } catch (e) {
      if (/already in (block chain|mempool)|duplicate|txn-already/i.test(e.message)) {
        return { txid: null, already: true, detail: e.message };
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
