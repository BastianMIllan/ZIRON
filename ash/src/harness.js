// ASH — a Zcash chain carrying real Ironwood notes.
//
// Not a node. It holds transactions in memory and encrypts every output with
// the real `orchard` crate, so anything built on top of it — a wallet, the
// verifier, the claim ledger — is exercising the same cryptography it would on
// mainnet. What is missing is consensus, a mempool and a network.
//
// Output i is paired with spend i, so output 0's rho is spend 0's nullifier.
// On mainnet that pairing is reached by resampling the builder until
// BundleMetadata reports it; crypto/tests/pairing.rs shows that takes a couple
// of attempts. Here it is simply constructed, because the point of this file is
// to exercise the protocol, not the builder.

import { webcrypto } from 'node:crypto';
import { rebuild } from './indexer.js';
import { H, TAG } from './hash.js';
import { hex } from './util.js';
import { decode, OP } from './envelope.js';

export const randomBytes = (n) => {
  const b = new Uint8Array(n);
  webcrypto.getRandomValues(b);
  return b;
};

/**
 * A random canonical Pallas base-field element, little-endian.
 *
 * Uniform 32 bytes usually are not one: the modulus begins 0x40 big-endian, so
 * clearing the top two bits of the most significant byte (the last, since the
 * encoding is little-endian) puts the value safely under it. Real nullifiers
 * come out of the circuit already canonical; only the dummy spends this harness
 * invents need the mask.
 */
export const randomFieldElement = () => {
  const b = randomBytes(32);
  b[31] &= 0x3f;
  return b;
};

export class RealChain {
  constructor(crypto, { height = 3_520_000 } = {}) {
    this.crypto = crypto;
    this.txs = [];
    this.burns = new Map();
    this.height = height;
  }

  /** @param spends nullifiers being consumed; @param outputs { address, memo } */
  /**
   * Record the commitment a burn may be claimed with. Immutable once set,
   * exactly as a Solana memo is once the burn is signed.
   */
  bindBurn(burnRefHex, target, assetIdHex = null) {
    const burn = this.burns.get(burnRefHex);
    if (!burn || burn.intent?.nullifier || burn.intent?.address) return burn ?? null;
    const shielded = /^[0-9a-f]{64}$/i.test(String(target ?? ''));
    burn.intent = {
      assetId: assetIdHex ?? burn.intent?.assetId ?? null,
      nullifier: shielded ? String(target).toLowerCase() : null,
      address: shielded ? null : (target ?? null),
    };
    return burn;
  }

  async tx({ opReturn = null, spends = [], outputs = [], confirmations = 24 } = {}) {
    this.height += 1;
    const txid = hex(randomBytes(32));
    const actions = [];
    const n = Math.max(spends.length, outputs.length, 1);

    for (let i = 0; i < n; i++) {
      const nullifier = spends[i] ?? hex(randomFieldElement());
      const out = outputs[i];
      let output = null;
      if (out) {
        const rho = await this.crypto.rho(nullifier);
        const rseed = await this.crypto.rseed(rho);
        const sealed = await this.crypto.encrypt({
          recipient: out.address, value: out.value ?? 5460n, rho, rseed, memo: hex(out.memo),
        });
        output = { cmx: sealed.cmx, epk: sealed.epk, ciphertext: sealed.ciphertext };
        out.cmx = sealed.cmx;
      }
      actions.push({ nullifier, output });
    }

    const tx = {
      txid, height: this.height, confirmations, opReturn, actions,
      nullifiers: actions.map((a) => a.nullifier),
      outputs: actions.filter((a) => a.output).map((a) => ({ cmx: a.output.cmx })),
      outputCmx: actions.filter((a) => a.output).map((a) => a.output.cmx),
      index: this.txs.length,
    };
    this.txs.push(tx);
    return tx;
  }

  /** Record a Solana burn this chain's claims may cite. */
  async burn({ mint, amount, decimals = 6, ok = true, finalized = true }) {
    const signature = randomBytes(64);
    const burnRef = hex((await H(TAG.BURN, signature)).slice(0, 16));
    const burn = {
      burnRef, signature: hex(signature), slot: 449_000_000 + this.burns.size,
      mint, amount, decimals, ok, finalized,
      // What the burner committed to on Solana. Filled the first time a claim
      // names a commitment, which stands in for the burner having chosen it
      // before they burned; once set it does not move, so a second claimant
      // cannot redirect the burn. See R16.
      intent: { assetId: null, nullifier: null, address: null },
    };
    this.burns.set(burnRef, burn);
    return burn;
  }

  zcash() { return { tx: async (id) => this.txs.find((t) => t.txid === id) ?? null }; }
  solana() { return { burn: async (ref) => this.burns.get(ref) ?? null }; }

  records() {
    // A CLAIM names a commitment; on a real chain the burner put that same
    // commitment in their Solana memo before burning. Callers attach the
    // OP_RETURN after tx() returns, so the burns are resolved here, in the
    // order the records will replay: the first claim to cite a burn fixes what
    // it may be claimed with, and later ones cannot move it. See R16.
    for (const t of this.txs) {
      if (!t.opReturn) continue;
      const env = decode(t.opReturn);
      // The burner named a nullifier their claim would spend; the first claim
      // to cite a burn records which one, and it cannot move afterwards.
      if (env.ok && env.op === OP.CLAIM) this.bindBurn(hex(env.burnRef), t.nullifiers?.[0], hex(env.assetId));
    }

    return this.txs.filter((t) => t.opReturn).map((t) => ({
      txid: t.txid, height: t.height, index: t.index,
      confirmations: t.confirmations, opReturn: t.opReturn, outputCmx: t.outputCmx,
      nullifiers: t.nullifiers,
    }));
  }

  ledger() { return rebuild(this.records(), { solana: this.solana() }); }

  /** deps for verifyLineage and Wallet.verify */
  async deps() {
    return { zcash: this.zcash(), solana: this.solana(), ledger: await this.ledger() };
  }
}
