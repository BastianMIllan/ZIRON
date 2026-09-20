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
    };
    this.burns.set(burnRef, burn);
    return burn;
  }

  zcash() { return { tx: async (id) => this.txs.find((t) => t.txid === id) ?? null }; }
  solana() { return { burn: async (ref) => this.burns.get(ref) ?? null }; }

  records() {
    return this.txs.filter((t) => t.opReturn).map((t) => ({
      txid: t.txid, height: t.height, index: t.index,
      confirmations: t.confirmations, opReturn: t.opReturn, outputCmx: t.outputCmx,
    }));
  }

  ledger() { return rebuild(this.records(), { solana: this.solana() }); }

  /** deps for verifyLineage and Wallet.verify */
  async deps() {
    return { zcash: this.zcash(), solana: this.solana(), ledger: await this.ledger() };
  }
}
