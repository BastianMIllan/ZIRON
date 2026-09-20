// ASH — the whole thing, once, on real cryptography.
//
// Launch an asset. Burn on Solana. Claim it. Scan for it. Verify it. Send it.
// Split it. Try to cheat, and fail. Then check that the public ledger's
// arithmetic still holds and that nobody could see any of it.
//
// Every note here is a genuinely encrypted Ironwood note and every nullifier is
// computed by orchard 0.15.5. The only thing simulated is the two chains.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { webcrypto } from 'node:crypto';

import { Ironwood, BINARY } from '../src/ironwood.js';
import { Wallet } from '../src/wallet.js';
import { rebuild, assetList, supplyOf, claimRoot } from '../src/indexer.js';
import { encode, decode, OP } from '../src/envelope.js';
import { hex, unhex, units } from '../src/util.js';
import { H, TAG } from '../src/hash.js';

const opts = { skip: existsSync(BINARY) ? false : 'cargo build --release --manifest-path ash/crypto/Cargo.toml' };

const rand = (n) => { const b = new Uint8Array(n); webcrypto.getRandomValues(b); return b; };
const randField = () => { const b = rand(32); b[31] &= 0x3f; return b; };

/** A Zcash chain that carries real encrypted Ironwood notes. */
class Chain {
  constructor(iw) { this.iw = iw; this.txs = []; this.burns = new Map(); this.height = 3_520_000; }

  /**
   * `spends` are nullifiers being consumed. Output i is paired with spend i, so
   * output 0's rho is spend 0's nullifier — the pinned pairing that
   * crypto/tests/pairing.rs shows the real builder can reach by resampling.
   */
  async tx({ opReturn = null, spends = [], outputs = [], confirmations = 24 }) {
    this.height += 1;
    const txid = hex(rand(32));
    const actions = [];
    const n = Math.max(spends.length, outputs.length, 1);
    for (let i = 0; i < n; i++) {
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

  async burn({ mint, amount, decimals = 6 }) {
    const sig = rand(64);
    const burnRef = hex((await H(TAG.BURN, sig)).slice(0, 16));
    const b = {
      burnRef, signature: hex(sig), slot: 449_000_000 + this.burns.size,
      mint, amount, decimals, ok: true, finalized: true,
    };
    this.burns.set(burnRef, b);
    return b;
  }

  zcash() { return { tx: async (id) => this.txs.find((t) => t.txid === id) ?? null }; }
  solana() { return { burn: async (r) => this.burns.get(r) ?? null }; }
  records() {
    return this.txs.filter((t) => t.opReturn).map((t) => ({
      txid: t.txid, height: t.height, index: t.index,
      confirmations: t.confirmations, opReturn: t.opReturn, outputCmx: t.outputCmx,
    }));
  }
  ledger() { return rebuild(this.records(), { solana: this.solana() }); }
}

test('the full lifecycle, on real Ironwood cryptography', opts, async (t) => {
  const iw = await Ironwood.start();
  t.after(() => iw.stop());
  const chain = new Chain(iw);

  const alice = await Wallet.open({ seed: hex(rand(32)), crypto: iw, label: 'alice' });
  const bob = await Wallet.open({ seed: hex(rand(32)), crypto: iw, label: 'bob' });
  const carol = await Wallet.open({ seed: hex(rand(32)), crypto: iw, label: 'carol' });
  const eve = await Wallet.open({ seed: hex(rand(32)), crypto: iw, label: 'eve' });

  // ── 1. anyone launches an asset ──────────────────────────────────
  const mint = rand(32);
  const genesisTx = await chain.tx({
    opReturn: Wallet.registerAsset({ mint, symbol: 'ASH', decimals: 6, rateNum: 1, rateDen: 1 }),
  });
  const assetId = hex((await H(TAG.ASSET, unhex(genesisTx.txid))).slice(0, 8));
  const asset = { assetId, mint: hex(mint), symbol: 'ASH', decimals: 6, rateNum: 1, rateDen: 1 };

  let ledger = await chain.ledger();
  assert.equal(ledger.assets.size, 1);
  assert.equal(ledger.assets.get(assetId).symbol, 'ASH');

  // ── 2. alice burns on Solana and claims it herself ───────────────
  const burn = await chain.burn({ mint: hex(mint), amount: 4_200_000_000000n });
  const claim = await alice.claim({ burn, asset });
  const claimTx = await chain.tx({ outputs: [{ address: claim.recipient, memo: claim.memo }] });
  claimTx.opReturn = claim.withCmx(claimTx.outputCmx[0]);

  ledger = await chain.ledger();
  const deps = { zcash: chain.zcash(), solana: chain.solana(), ledger };
  assert.equal(ledger.rejected, 0, 'genesis and claim both accepted');
  assert.equal(supplyOf(ledger, assetId).issued, 4_200_000_000000n);

  // ── 3. alice's wallet finds and verifies it ──────────────────────
  const found = await alice.scan(chain.txs);
  assert.equal(found.length, 1, 'exactly one carrier is hers');
  const [aliceCarrier] = found;
  assert.equal(aliceCarrier.assetId, assetId);
  assert.equal(aliceCarrier.amount, 4_200_000_000000n);

  assert.equal(alice.balance(assetId), 0n, 'unverified carriers are not balance');
  const v = await alice.verify(aliceCarrier, deps);
  assert.equal(v.ok, true, `${v.rule}: ${v.detail}`);
  assert.equal(alice.balance(assetId), 4_200_000_000000n, 'verified, so now it counts');

  // nobody else sees it
  assert.equal((await bob.scan(chain.txs)).length, 0);
  assert.equal((await eve.scan(chain.txs)).length, 0);

  // ── 4. alice sends the whole thing to bob ────────────────────────
  const aliceNf = await alice.nullifierOf(aliceCarrier);
  const send = await bob.constructor.prototype.send.call(alice, {
    carrier: aliceCarrier, toAddress: bob.receiveAddress,
  });
  assert.equal(send.opReturn, null, 'a whole transfer publishes nothing');
  const sendTx = await chain.tx({
    spends: [aliceNf],
    outputs: send.outputs.map((o) => ({ address: o.address, memo: o.memo })),
  });
  alice.spent.add(aliceCarrier.cmx);

  const bobFound = await bob.scan(chain.txs);
  assert.equal(bobFound.length, 1, 'bob finds what was sent to him');
  const bobCarrier = bobFound[0];
  const bv = await bob.verify(bobCarrier, deps);
  assert.equal(bv.ok, true, `${bv.rule}: ${bv.detail}`);
  assert.equal(bv.hops.length, 2, 'claim then transfer');
  assert.equal(bv.hops.at(-1).kind, 'primary', 'rho matched the spent nullifier');
  assert.equal(bob.balance(assetId), 4_200_000_000000n);
  assert.equal(alice.balance(assetId), 0n, 'alice no longer holds it');

  // ── 5. bob splits: some to carol, the rest back to himself ───────
  const bobNf = await bob.nullifierOf(bobCarrier);
  const toCarol = 200_000_000000n;
  const keep = bobCarrier.amount - toCarol;
  const split = await bob.split({
    carrier: bobCarrier, spentNullifier: bobNf,
    parts: [
      { address: carol.receiveAddress, amount: toCarol },
      { address: bob.receiveAddress, amount: keep },
    ],
  });
  assert.ok(split.opReturn, 'a split must publish a commitment');
  assert.equal(decode(split.opReturn).name, 'PASS');

  const splitTx = await chain.tx({
    spends: [bobNf],
    outputs: split.outputs.map((o) => ({ address: o.address, memo: o.memo })),
    opReturn: split.opReturn,
  });
  bob.spent.add(bobCarrier.cmx);

  ledger = await chain.ledger();
  const deps2 = { zcash: chain.zcash(), solana: chain.solana(), ledger };

  const carolFound = await carol.scan(chain.txs);
  assert.equal(carolFound.length, 1);
  const cv = await carol.verify(carolFound[0], deps2);
  assert.equal(cv.ok, true, `carol: ${cv.rule} ${cv.detail}`);
  assert.equal(carol.balance(assetId), toCarol);

  const bobAgain = await bob.scan(chain.txs);
  const bobsChange = bobAgain.find((c) => c.amount === keep);
  assert.ok(bobsChange, 'bob receives his own change');
  const bcv = await bob.verify(bobsChange, deps2);
  assert.equal(bcv.ok, true, `bob change: ${bcv.rule} ${bcv.detail}`);
  assert.equal(bcv.hops.length, 3, 'claim, transfer, split');

  // value is conserved across the split
  assert.equal(carol.balance(assetId) + bob.balance(assetId), 4_200_000_000000n);

  // ── 6. eve tries to cheat ────────────────────────────────────────
  // (a) claim the same burn again
  const second = await eve.claim({ burn, asset });
  const secondTx = await chain.tx({ outputs: [{ address: second.recipient, memo: second.memo }] });
  secondTx.opReturn = second.withCmx(secondTx.outputCmx[0]);

  // (b) claim a burn that never happened
  const ghost = {
    burnRef: hex((await H(TAG.BURN, rand(64))).slice(0, 16)),
    amount: 9_000_000_000000n,
  };
  const ghostClaim = await eve.claim({ burn: ghost, asset });
  const ghostTx = await chain.tx({ outputs: [{ address: ghostClaim.recipient, memo: ghostClaim.memo }] });
  ghostTx.opReturn = ghostClaim.withCmx(ghostTx.outputCmx[0]);

  ledger = await chain.ledger();
  const refused = ledger.history.filter((h) => !h.ok).map((h) => h.rule);
  assert.deepEqual(refused, ['R5', 'R4'], 'double claim then invented burn');
  assert.equal(supplyOf(ledger, assetId).issued, 4_200_000_000000n, 'supply never moved');

  // and eve cannot verify what she minted
  const eveFound = await eve.scan(chain.txs);
  assert.equal(eveFound.length, 2, 'eve holds two notes she cannot justify');
  const deps3 = { zcash: chain.zcash(), solana: chain.solana(), ledger };
  for (const c of eveFound) {
    const r = await eve.verify(c, deps3);
    assert.equal(r.ok, false, 'a forged carrier must not verify');
    assert.ok(['R4', 'R5'].includes(r.rule), `expected R4 or R5, got ${r.rule}`);
  }
  assert.equal(eve.balance(assetId), 0n, 'nothing she holds counts as balance');

  // ── 7. what the public can and cannot see ────────────────────────
  const publicRecords = chain.records();
  const kinds = publicRecords.map((r) => decode(r.opReturn).name);
  assert.deepEqual(kinds, ['GENESIS', 'CLAIM', 'PASS', 'CLAIM', 'CLAIM']);
  assert.ok(!kinds.includes('SEND'), 'there is no such record: whole transfers are invisible');

  // the transfer tx carries no ASH record at all
  assert.equal(sendTx.opReturn, null);

  // supply is exactly computable from public data
  const supply = supplyOf(ledger, assetId);
  assert.equal(supply.issued, 4_200_000_000000n);
  assert.equal(supply.burned, 4_200_000_000000n);
  assert.equal(supply.claims, 1);

  // but who holds it is not: the public records never name carol or bob
  const publicHex = publicRecords.map((r) => hex(r.opReturn)).join('');
  for (const w of [alice, bob, carol]) {
    assert.ok(!publicHex.includes(w.address), 'no address appears on the public rail');
    assert.ok(!publicHex.includes(w.bene), 'no beneficiary hash appears either');
  }

  const root = await claimRoot(ledger);
  assert.equal(root.leaves, 1);

  const list = assetList(ledger);
  assert.equal(list.length, 1);
  assert.equal(list[0].symbol, 'ASH');
  assert.equal(list[0].canonical, true);

  console.log(`
  lifecycle complete, on real Ironwood cryptography
    asset            ${asset.symbol} ${assetId}
    burned / issued  ${units(supply.burned, 6)} / ${units(supply.issued, 6)}
    alice            ${units(alice.balance(assetId), 6)}
    bob              ${units(bob.balance(assetId), 6)}
    carol            ${units(carol.balance(assetId), 6)}
    eve              ${units(eve.balance(assetId), 6)}  (2 forged carriers, neither verifies)
    public records   ${kinds.join(', ')}
    claim root       ${root.root.slice(0, 32)}…`);
});
