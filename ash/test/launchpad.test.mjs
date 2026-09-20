// ASH — the launchpad.
//
// Registration is permissionless: anyone publishes a GENESIS record naming any
// Solana mint, and gets an asset. That is the whole point, and it has one
// consequence that has to be tested rather than hoped about — two people can
// register the same mint. These tests pin down exactly what happens when they
// do, so a launcher knows what they are walking into.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SimChain, SimCrypto } from '../src/sim.js';
import { rebuild, canonicalFor, assetList, supplyOf } from '../src/indexer.js';
import { verifyLineage } from '../src/verify.js';
import { hex } from '../src/util.js';

const deps = (c, ledger) => ({
  zcash: c.zcashSource(), solana: c.solanaSource(), crypto: SimCrypto, ledger,
});
const held = async (c, w, txid) => SimCrypto.detect(w.fvk, await c.zcashSource().tx(txid));

test('many assets share one ledger without touching each other', async () => {
  const c = new SimChain();
  const alice = c.wallet('alice');
  const bob = c.wallet('bob');

  const meme = await c.genesis({ symbol: 'MEME', rateNum: 1, rateDen: 1 });
  const dog = await c.genesis({ symbol: 'DOG', rateNum: 1000, rateDen: 1 });

  const b1 = await c.burn(100_000000n, { mint: meme.mint });
  await c.claim(b1, alice, { asset: meme });
  const b2 = await c.burn(5_000000n, { mint: dog.mint });
  await c.claim(b2, bob, { asset: dog });

  const ledger = await rebuild(c.records(), { solana: c.solanaSource() });
  assert.equal(ledger.rejected, 0);
  assert.equal(ledger.assets.size, 2);

  const memeSupply = supplyOf(ledger, meme.assetId);
  const dogSupply = supplyOf(ledger, dog.assetId);
  assert.equal(memeSupply.issued, 100_000000n, 'MEME issues at its own rate');
  assert.equal(dogSupply.issued, 5_000_000000n, 'DOG issues at its own, 1000x');
  assert.equal(memeSupply.claims, 1);
  assert.equal(dogSupply.claims, 1);
});

test('every asset is discoverable with its own issuance', async () => {
  const c = new SimChain();
  const w = c.wallet('w');
  const a = await c.genesis({ symbol: 'AAA' });
  const b = await c.genesis({ symbol: 'BBB' });
  const burn = await c.burn(7_000000n, { mint: a.mint });
  await c.claim(burn, w, { asset: a });

  const ledger = await rebuild(c.records(), { solana: c.solanaSource() });
  const list = assetList(ledger);
  assert.equal(list.length, 2);

  const first = list.find((x) => x.assetId === a.assetId);
  assert.equal(first.issued, 7_000000n);
  assert.equal(first.claims, 1);
  assert.equal(first.canonical, true, 'sole registration for its mint');
  assert.equal(first.contested, false);
  assert.equal(list.find((x) => x.assetId === b.assetId).issued, 0n);
});

test('a burn of one mint cannot be claimed under another asset', async () => {
  const c = new SimChain();
  const w = c.wallet('w');
  const real = await c.genesis({ symbol: 'REAL' });
  const other = await c.genesis({ symbol: 'OTHER' });

  // burn OTHER's mint, claim it as REAL
  const burn = await c.burn(1_000000n, { mint: other.mint });
  await c.claim(burn, w, { asset: real });

  const ledger = await rebuild(c.records(), { solana: c.solanaSource() });
  assert.equal(ledger.history.at(-1).rule, 'R8');
  assert.equal(supplyOf(ledger, real.assetId).issued, 0n);
});

// ── squatting ──────────────────────────────────────────────────────

test('two registrations of one mint both stand, and the earliest is canonical', async () => {
  const c = new SimChain();
  const w = c.wallet('w');

  const honest = await c.genesis({ symbol: 'OURS', rateNum: 1, rateDen: 1 });
  // a squatter registers the same Solana mint at a wildly different rate
  const squatter = await c.genesis({ symbol: 'OURS', rateNum: 1_000_000, rateDen: 1, mint: honest.mint });

  assert.notEqual(honest.assetId, squatter.assetId, 'same mint, different assets');

  const ledger = await rebuild(c.records(), { solana: c.solanaSource() });
  assert.equal(ledger.rejected, 0, 'both registrations are valid — registration is permissionless');
  assert.equal(ledger.byMint.get(honest.mint).length, 2);

  const canonical = canonicalFor(ledger, honest.mint);
  assert.equal(canonical.assetId, honest.assetId, 'earliest registration wins the canonical slot');

  const list = assetList(ledger);
  assert.equal(list.find((x) => x.assetId === honest.assetId).canonical, true);
  assert.equal(list.find((x) => x.assetId === squatter.assetId).canonical, false);
  assert.ok(list.every((x) => x.contested), 'both are flagged as contested so a reader is warned');
});

test('a squatted asset inflates only itself, never the real one', async () => {
  const c = new SimChain();
  const w = c.wallet('w');
  const honest = await c.genesis({ symbol: 'OURS', rateNum: 1, rateDen: 1 });
  const squatter = await c.genesis({ symbol: 'OURS', rateNum: 1_000_000, rateDen: 1, mint: honest.mint });

  const burn = await c.burn(1_000000n, { mint: honest.mint });
  await c.claim(burn, w, { asset: squatter });

  const ledger = await rebuild(c.records(), { solana: c.solanaSource() });
  assert.equal(supplyOf(ledger, honest.assetId).issued, 0n, 'the real asset is untouched');
  assert.equal(supplyOf(ledger, squatter.assetId).issued, 1_000_000_000000n, 'the squatter inflates their own');

  // and the same burn cannot then be claimed under the real asset: one burn,
  // one claim, across the whole ledger — this is the cost of squatting and it
  // is worth knowing before you launch.
  await c.claim(burn, w, { asset: honest });
  const after = await rebuild(c.records(), { solana: c.solanaSource() });
  assert.equal(after.history.at(-1).rule, 'R5');
});

test('an asset cannot change mid-lineage', async () => {
  const c = new SimChain();
  const alice = c.wallet('alice');
  const bob = c.wallet('bob');
  const a = await c.genesis({ symbol: 'AAA' });
  const burn = await c.burn(10_000000n, { mint: a.mint });
  const { cmx } = await c.claim(burn, alice, { asset: a });
  const { tx } = await c.pass(hex(cmx), bob);

  const ledger = await rebuild(c.records(), { solana: c.solanaSource() });
  const note = await held(c, bob, tx.txid);
  const r = await verifyLineage(note, tx.txid, deps(c, ledger));
  assert.equal(r.ok, true, r.detail);
  assert.equal(r.assetId, a.assetId, 'the asset is fixed by the lineage, not re-declared per hop');
});
