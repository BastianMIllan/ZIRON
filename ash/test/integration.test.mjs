// ASH — the protocol, over real Ironwood cryptography.
//
// The other two suites test the rules against a simulator, and the primitives
// on their own. This one is the milestone: an actual lineage, built from real
// encrypted Ironwood notes with real commitments and real nullifiers, walked by
// the same `verifyLineage` that runs in the explorer.
//
// Nothing in src/verify.js, src/memo.js, src/envelope.js or src/indexer.js is
// changed or mocked here. The only difference from protocol.test.mjs is which
// object is passed as `crypto`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { webcrypto } from 'node:crypto';

import { Ironwood, BINARY } from '../src/ironwood.js';
import { verifyLineage } from '../src/verify.js';
import { rebuild } from '../src/indexer.js';
import { encode, decode, OP } from '../src/envelope.js';
import { encodeCarrier, padMemo, beneficiary } from '../src/memo.js';
import { hex, unhex } from '../src/util.js';
import { H, TAG } from '../src/hash.js';

const opts = { skip: existsSync(BINARY) ? false : 'cargo build --release --manifest-path ash/crypto/Cargo.toml' };

const rand = (n) => {
  const b = new Uint8Array(n);
  webcrypto.getRandomValues(b);
  return b;
};

/**
 * A random *canonical* Pallas base-field element, little-endian.
 *
 * Uniform 32 bytes are usually not a valid field element — the modulus starts
 * with 0x40 in big-endian, so clearing the top two bits of the most significant
 * byte (the last one, since the encoding is little-endian) puts the value
 * safely below it. Real nullifiers come out of the circuit and are canonical by
 * construction; only this fixture has to invent them, for the dummy spends that
 * pair with an output when a transaction has more outputs than inputs.
 */
const randField = () => {
  const b = rand(32);
  b[31] &= 0x3f;
  return b;
};

/** A minimal Zcash chain whose notes are genuinely encrypted Ironwood notes. */
class RealChain {
  constructor(iw) { this.iw = iw; this.txs = []; this.burns = new Map(); this.height = 3_512_900; }

  async tx({ opReturn = null, spends = [], outputs = [], confirmations = 24 }) {
    this.height += 1;
    const txid = hex(rand(32));
    const actions = [];
    const n = Math.max(spends.length, outputs.length, 1);
    for (let i = 0; i < n; i++) {
      // Each action pairs one spend with one output. A note created here takes
      // its rho from the nullifier spent alongside it — the property ASH rests
      // on, here enforced by construction exactly as the circuit enforces it.
      const nf = spends[i] ?? hex(randField());
      const out = outputs[i];
      let output = null;
      if (out) {
        const rho = await this.iw.rho(nf);
        const rseed = await this.iw.rseed(rho);
        const sealed = await this.iw.encrypt({
          recipient: out.address, value: 5460n, rho, rseed, memo: hex(out.memo),
        });
        output = { cmx: sealed.cmx, epk: sealed.epk, ciphertext: sealed.ciphertext };
        out.cmx = sealed.cmx;
        out.rho = rho;
        out.rseed = rseed;
      }
      actions.push({ nullifier: nf, output });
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

  zcash() { return { tx: async (id) => this.txs.find((t) => t.txid === id) ?? null }; }
  solana() { return { burn: async (r) => this.burns.get(r) ?? null }; }
  records() {
    // R16: the burner names, on Solana, the nullifier their claim will spend.
    // The first claim to cite a burn fixes it here and later ones cannot move
    // it, which is what makes a burn unstealable.
    for (const t of this.txs) {
      if (!t.opReturn) continue;
      const env = decode(t.opReturn);
      if (!env.ok || env.op !== OP.CLAIM) continue;
      const burn = this.burns.get(hex(env.burnRef));
      if (burn && !burn.intent?.nullifier) burn.intent = { assetId: hex(env.assetId), nullifier: t.nullifiers?.[0] };
    }
    return this.txs.filter((t) => t.opReturn).map((t) => ({
      txid: t.txid, height: t.height, index: t.index,
      confirmations: t.confirmations, opReturn: t.opReturn, outputCmx: t.outputCmx,
      nullifiers: t.nullifiers,
    }));
  }
}

test('a real Ironwood lineage verifies end to end', opts, async (t) => {
  const iw = await Ironwood.start();
  t.after(() => iw.stop());

  const chain = new RealChain(iw);
  const alice = await iw.derive(hex(rand(32)));
  const bob = await iw.derive(hex(rand(32)));

  // ── genesis ──────────────────────────────────────────────────────
  const mint = rand(32);
  const genesis = await chain.tx({
    opReturn: encode({ op: OP.GENESIS, mint, decimals: 6, rateNum: 1, rateDen: 1, flags: 0, symbol: 'TEST' }),
  });
  const assetId = (await H(TAG.ASSET, unhex(genesis.txid))).slice(0, 8);

  // ── a Solana burn ────────────────────────────────────────────────
  const sig = rand(64);
  const burnRef = (await H(TAG.BURN, sig)).slice(0, 16);
  const amount = 4_200_000_000000n;
  chain.burns.set(hex(burnRef), {
    burnRef: hex(burnRef), signature: hex(sig), slot: 448_900_000,
    mint: hex(mint), amount, decimals: 6, ok: true, finalized: true,
  });

  // ── claim: a real encrypted carrier, named by a public CLAIM ─────
  const aliceOut = {
    address: alice.address,
    memo: padMemo(encodeCarrier({
      assetId, amount, prev: null,
      plan: [{ bene: await beneficiary(unhex(alice.address)), amount }],
    })),
  };
  const claimTx = await chain.tx({ outputs: [aliceOut] });
  claimTx.opReturn = encode({ op: OP.CLAIM, assetId, burnRef, cmx: unhex(aliceOut.cmx) });
  claimTx.outputCmx = [aliceOut.cmx];

  const ledger = await rebuild(chain.records(), { solana: chain.solana() });
  assert.equal(ledger.rejected, 0, 'the public ledger accepts genesis and claim');
  assert.equal(ledger.issued, amount);

  const deps = { zcash: chain.zcash(), solana: chain.solana(), crypto: iw, ledger };

  // Alice finds her own note by scanning, exactly as a wallet would.
  const alicesNote = await iw.detect(alice.fvk, claimTx);
  assert.ok(alicesNote, 'alice can detect her carrier');

  const first = await verifyLineage(alicesNote, claimTx.txid, deps);
  assert.equal(first.ok, true, `${first.rule}: ${first.detail}`);
  assert.equal(first.amount, amount);
  assert.equal(first.hops.length, 1);
  assert.equal(first.hops[0].kind, 'claim');
  assert.equal(first.root.burn.signature, hex(sig));

  // ── transfer: alice spends her carrier to bob ────────────────────
  const alicesNf = await iw.nullifierHex(alice.fvk, alicesNote.note);
  const bobOut = {
    address: bob.address,
    memo: padMemo(encodeCarrier({
      assetId, amount,
      prev: { txid: unhex(claimTx.txid), fvk: unhex(alice.fvk) },
      plan: [{ bene: await beneficiary(unhex(bob.address)), amount }],
    })),
  };
  const passTx = await chain.tx({ spends: [alicesNf], outputs: [bobOut] });
  assert.equal(passTx.opReturn, null, 'a whole transfer publishes nothing');

  const bobsNote = await iw.detect(bob.fvk, passTx);
  assert.ok(bobsNote, 'bob can detect the carrier sent to him');
  assert.equal(await iw.detect(alice.fvk, passTx), null, 'alice cannot read what she sent');

  const second = await verifyLineage(bobsNote, passTx.txid, deps);
  assert.equal(second.ok, true, `${second.rule}: ${second.detail}`);
  assert.equal(second.amount, amount);
  assert.equal(second.hops.length, 2, 'claim, then transfer');
  assert.equal(second.hops.at(-1).kind, 'primary', 'rho matched the spent nullifier');
  assert.equal(second.root.burnRef, hex(burnRef));
});

test('a forged predecessor is refused over real crypto too', opts, async (t) => {
  const iw = await Ironwood.start();
  t.after(() => iw.stop());

  const chain = new RealChain(iw);
  const alice = await iw.derive(hex(rand(32)));
  const eve = await iw.derive(hex(rand(32)));

  const mint = rand(32);
  const genesis = await chain.tx({
    opReturn: encode({ op: OP.GENESIS, mint, decimals: 6, rateNum: 1, rateDen: 1, flags: 0, symbol: 'TEST' }),
  });
  const assetId = (await H(TAG.ASSET, unhex(genesis.txid))).slice(0, 8);

  const sig = rand(64);
  const burnRef = (await H(TAG.BURN, sig)).slice(0, 16);
  const amount = 1_000_000n;
  chain.burns.set(hex(burnRef), {
    burnRef: hex(burnRef), signature: hex(sig), slot: 1, mint: hex(mint),
    amount, decimals: 6, ok: true, finalized: true,
  });

  const aliceOut = {
    address: alice.address,
    memo: padMemo(encodeCarrier({
      assetId, amount, prev: null,
      plan: [{ bene: await beneficiary(unhex(alice.address)), amount }],
    })),
  };
  const claimTx = await chain.tx({ outputs: [aliceOut] });
  claimTx.opReturn = encode({ op: OP.CLAIM, assetId, burnRef, cmx: unhex(aliceOut.cmx) });
  claimTx.outputCmx = [aliceOut.cmx];

  // Eve mints a carrier of her own and rewrites its memo to claim alice's note
  // as the predecessor. The viewing key is real and the amounts conserve; the
  // only thing wrong is that alice's note was never spent here.
  const eveOut = {
    address: eve.address,
    memo: padMemo(encodeCarrier({
      assetId, amount,
      prev: { txid: unhex(claimTx.txid), fvk: unhex(alice.fvk) },
      plan: [{ bene: await beneficiary(unhex(eve.address)), amount }],
    })),
  };
  const forged = await chain.tx({ outputs: [eveOut] });

  const ledger = await rebuild(chain.records(), { solana: chain.solana() });
  const deps = { zcash: chain.zcash(), solana: chain.solana(), crypto: iw, ledger };

  const evesNote = await iw.detect(eve.fvk, forged);
  const verdict = await verifyLineage(evesNote, forged.txid, deps);
  assert.equal(verdict.ok, false);
  assert.equal(verdict.rule, 'R10', `expected R10, got ${verdict.rule}: ${verdict.detail}`);
});
