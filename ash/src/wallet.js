// ASH — wallet.
//
// Holds keys, finds your carriers, verifies them, and prepares the contents of
// the transactions that move them. It deliberately stops short of building and
// broadcasting: this produces the *contents* — the OP_RETURN bytes, the memo
// bytes, the recipient — and the Ironwood bundle is built and proven by the
// Rust side. That boundary keeps every protocol decision in one place and every
// curve operation in the crate that owns it.
//
// A wallet never needs a spending key to verify anything. Scanning and
// verification run on viewing keys and public data alone; the spending key is
// touched only when signing a transfer.

import { Ironwood } from './ironwood.js';
import { verifyLineage, planHash } from './verify.js';
import { encodeCarrier, padMemo, decodeCarrier, beneficiary, MAX_OUTPUTS } from './memo.js';
import { encode, OP } from './envelope.js';
import { canonicalFor } from './indexer.js';
import { hex, unhex, units } from './util.js';

export class Wallet {
  /**
   * @param seed 32 bytes of hex — the spending key. Kept in memory only.
   */
  static async open({ seed, crypto = null, label = 'wallet' } = {}) {
    const w = new Wallet();
    w.crypto = crypto ?? (await Ironwood.start());
    w.label = label;
    const { fvk, address } = await w.crypto.derive(seed);
    w.seed = seed;
    w.fvk = fvk;
    w.address = address;
    w.bene = hex(await beneficiary(unhex(address)));
    w.carriers = new Map();       // "txid:cmx" -> carrier
    w.spent = new Set();          // cmx of carriers we have moved
    return w;
  }

  /** Your receiving address. Publish it; every carrier sent to it is private. */
  get receiveAddress() { return this.address; }

  /** The viewing key you could hand an auditor. It reveals your holdings and nothing else. */
  get viewingKey() { return this.fvk; }

  // ── scanning ─────────────────────────────────────────────────────

  /**
   * Walk transactions and keep every carrier this key can open.
   * `txs` is any iterable of { txid, actions: [{ nullifier, output }] }.
   */
  async scan(txs) {
    const found = [];
    for (const tx of txs) {
      const note = await this.crypto.detect(this.fvk, tx);
      if (!note) continue;
      const memo = decodeCarrier(note.memo);
      if (!memo.ok) continue;                 // a note of ours, but not an ASH carrier
      const key = `${tx.txid}:${hex(note.cmx)}`;
      if (this.carriers.has(key)) continue;
      const carrier = {
        key, txid: tx.txid, note,
        cmx: hex(note.cmx),
        assetId: hex(memo.assetId),
        amount: memo.amount,
        verified: null,
      };
      this.carriers.set(key, carrier);
      found.push(carrier);
    }
    return found;
  }

  /** Carriers still held, optionally for one asset. */
  live(assetId = null) {
    return [...this.carriers.values()].filter(
      (c) => !this.spent.has(c.cmx) && (!assetId || c.assetId === assetId),
    );
  }

  /**
   * Balance per asset. Only counts carriers whose lineage verified — an
   * unverified carrier is a claim somebody made about you, not money.
   */
  balance(assetId = null, { verifiedOnly = true } = {}) {
    const out = new Map();
    for (const c of this.live(assetId)) {
      if (verifiedOnly && c.verified?.ok !== true) continue;
      out.set(c.assetId, (out.get(c.assetId) ?? 0n) + c.amount);
    }
    return assetId ? (out.get(assetId) ?? 0n) : out;
  }

  // ── verification ─────────────────────────────────────────────────

  /** Walk one carrier's lineage back to the Solana burn that created it. */
  async verify(carrier, deps) {
    const result = await verifyLineage(carrier.note, carrier.txid, { ...deps, crypto: this.crypto });
    carrier.verified = result;
    return result;
  }

  /** Verify everything held. Anything that fails is money you do not have. */
  async verifyAll(deps) {
    const results = [];
    for (const c of this.live()) results.push({ carrier: c, result: await this.verify(c, deps) });
    return results;
  }

  // ── preparing transactions ───────────────────────────────────────

  /**
   * Claim a Solana burn. Returns everything the transaction must contain:
   * the public CLAIM record, and the memo for the carrier it names.
   *
   * The cmx is not known until the bundle is built, so the CLAIM record is
   * finished afterwards — `withCmx` closes it. The memo does not depend on it,
   * because a plan names beneficiaries rather than commitments.
   */
  async claim({ burn, asset }) {
    const entitled = (burn.amount * BigInt(asset.rateNum)) / BigInt(asset.rateDen);
    const memo = padMemo(encodeCarrier({
      assetId: unhex(asset.assetId), amount: entitled, prev: null,
      plan: [{ bene: unhex(this.bene), amount: entitled }],
    }));
    return {
      kind: 'claim',
      asset: asset.assetId,
      amount: entitled,
      recipient: this.address,
      memo,
      burnRef: burn.burnRef,
      // the bundle is built first; its commitment closes the public record
      withCmx: (cmxHex) => encode({
        op: OP.CLAIM,
        assetId: unhex(asset.assetId),
        burnRef: unhex(burn.burnRef),
        cmx: unhex(cmxHex),
      }),
      note: `burn ${burn.amount} of ${asset.symbol ?? asset.assetId} → ${units(entitled, asset.decimals ?? 6)} sealed`,
    };
  }

  /**
   * Send a whole carrier. Publishes nothing: one in, one out, and the amount
   * cannot change, so there is nothing to equivocate about.
   */
  async send({ carrier, toAddress }) {
    const memo = padMemo(encodeCarrier({
      assetId: unhex(carrier.assetId), amount: carrier.amount,
      prev: { txid: unhex(carrier.txid), fvk: unhex(this.fvk) },
      plan: [{ bene: await beneficiary(unhex(toAddress)), amount: carrier.amount }],
    }));
    return {
      kind: 'send',
      spend: carrier,
      outputs: [{ address: toAddress, memo, amount: carrier.amount }],
      opReturn: null,                       // a whole transfer leaves no trace
      note: `${units(carrier.amount, 6)} → ${toAddress.slice(0, 12)}…`,
    };
  }

  /**
   * Divide a carrier among several recipients. This one must publish a
   * commitment: each recipient reads a different encrypted memo, so without one
   * public hash a splitter could show each of them a different division and
   * every one would verify locally.
   *
   * `spentNullifier` is the nullifier of the carrier being spent, which the
   * commitment is bound to so it cannot be replayed against another spend.
   */
  async split({ carrier, parts, spentNullifier }) {
    if (parts.length < 2) throw new Error('a split needs at least two parts — use send()');
    if (parts.length > MAX_OUTPUTS) throw new Error(`a split may have at most ${MAX_OUTPUTS} parts`);
    const total = parts.reduce((a, p) => a + p.amount, 0n);
    if (total !== carrier.amount) {
      throw new Error(`parts sum to ${total}, carrier holds ${carrier.amount}`);
    }

    const plan = [];
    for (const p of parts) plan.push({ bene: await beneficiary(unhex(p.address)), amount: p.amount });

    const outputs = [];
    for (let i = 0; i < parts.length; i++) {
      outputs.push({
        address: parts[i].address,
        amount: parts[i].amount,
        memo: padMemo(encodeCarrier({
          assetId: unhex(carrier.assetId), amount: parts[i].amount,
          prev: { txid: unhex(carrier.txid), fvk: unhex(this.fvk) },
          plan,
        })),
      });
    }

    return {
      kind: 'split',
      spend: carrier,
      outputs,
      opReturn: encode({ op: OP.PASS, planHash: await planHash(unhex(spentNullifier), plan) }),
      note: `${parts.length} ways, ${units(carrier.amount, 6)} total`,
    };
  }

  /** The nullifier of a carrier — needed to bind a split commitment. */
  nullifierOf(carrier) {
    return this.crypto.nullifierHex(this.fvk, carrier.note.note ?? carrier.note);
  }

  /** Register a new asset. Anyone may do this, for any mint. */
  static registerAsset({ mint, symbol = '', decimals = 6, rateNum = 1, rateDen = 1, sealed = false }) {
    return encode({
      op: OP.GENESIS,
      mint: typeof mint === 'string' ? unhex(mint) : mint,
      decimals, rateNum, rateDen,
      flags: sealed ? 0x01 : 0x00,
      symbol,
    });
  }

  /** Which asset a reader should treat as canonical for a mint. */
  static canonicalAsset(ledger, mintHex) { return canonicalFor(ledger, mintHex); }

  close() { this.crypto?.stop?.(); }
}
