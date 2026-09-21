// ASH — protocol conformance.
//
// Every rule in the table gets a test that makes it fire, and the happy path
// gets one that makes none of them fire. A rule nobody has seen reject anything
// is a rule nobody has tested.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SimChain, SimCrypto } from '../src/sim.js';
import { rebuild, claimRoot, prove, verifyProof, supplyOf } from '../src/indexer.js';
import { taddrToHash160 } from '../src/taddr.js';
import { verifyLineage, planHash } from '../src/verify.js';
import { encode, decode, OP, MAX_OP_RETURN_DATA } from '../src/envelope.js';
import { encodeCarrier, decodeCarrier, padMemo, beneficiary, MEMO_BYTES, MAX_OUTPUTS, LEAD } from '../src/memo.js';
import { RULE_LIST } from '../src/rules.js';
import { hex, unhex, le } from '../src/util.js';
import { H, TAG } from '../src/hash.js';

// ── a standard world: asset, two burns, two carriers ───────────────
async function world() {
  const c = new SimChain();
  const alice = c.wallet('alice');
  const bob = c.wallet('bob');
  const eve = c.wallet('eve');
  await c.genesis({ symbol: 'MEME', decimals: 6, rateNum: 1, rateDen: 1 });

  const burn = await c.burn(1_000_000_000000n);
  const { cmx, amount } = await c.claim(burn, alice);

  return { c, alice, bob, eve, burn, cmx, amount };
}

const deps = (c, ledger) => ({
  zcash: c.zcashSource(), solana: c.solanaSource(), crypto: SimCrypto, ledger,
});

async function held(c, wallet, txid) {
  const tx = await c.zcashSource().tx(txid);
  const n = await SimCrypto.detect(wallet.fvk, tx);
  assert.ok(n, 'wallet should be able to detect its own carrier');
  return n;
}

// ── encodings ──────────────────────────────────────────────────────

test('every public record fits the OP_RETURN data limit', () => {
  const sizes = {
    GENESIS: encode({ op: OP.GENESIS, mint: new Uint8Array(32), decimals: 6, rateNum: 1, rateDen: 1, flags: 0, symbol: 'ASH' }).length,
    CLAIM: encode({ op: OP.CLAIM, assetId: new Uint8Array(8), burnRef: new Uint8Array(16), cmx: new Uint8Array(32) }).length,
    CHECKPOINT: encode({ op: OP.CHECKPOINT, height: 1, count: 1, root: new Uint8Array(32) }).length,
    PASS: encode({ op: OP.PASS, planHash: new Uint8Array(32) }).length,
  };
  for (const [name, n] of Object.entries(sizes)) {
    assert.ok(n <= MAX_OP_RETURN_DATA, `${name} is ${n} bytes, over the ${MAX_OP_RETURN_DATA}-byte limit`);
  }
  assert.deepEqual(sizes, { GENESIS: 52, CLAIM: 62, CHECKPOINT: 46, PASS: 38 });
});

test('public records round-trip and reject trailing bytes', () => {
  const b = encode({ op: OP.CLAIM, assetId: new Uint8Array(8).fill(1), burnRef: new Uint8Array(16).fill(2), cmx: new Uint8Array(32).fill(3) });
  const d = decode(b);
  assert.equal(d.ok, true);
  assert.equal(d.name, 'CLAIM');
  assert.equal(hex(d.cmx), '03'.repeat(32));

  const padded = new Uint8Array(b.length + 1); padded.set(b);
  assert.equal(decode(padded).rule, 'R3');
  assert.equal(decode(unhex('6f726401020304')).rule, 'R1');            // wrong magic
  assert.equal(decode(unhex('4153483101ff')).rule, 'R2');              // unknown opcode
});

test('a carrier memo fits 512 bytes at the maximum split width', () => {
  const plan = Array.from({ length: MAX_OUTPUTS }, () => ({ bene: new Uint8Array(32), amount: 1n }));
  const body = encodeCarrier({
    assetId: new Uint8Array(8), amount: 1n,
    prev: { txid: new Uint8Array(32), fvk: new Uint8Array(96) }, plan,
  });
  assert.ok(body.length <= MEMO_BYTES, `${body.length} bytes`);
  assert.equal(body.length, 153 + 40 * MAX_OUTPUTS);
  const d = decodeCarrier(padMemo(body));
  assert.equal(d.ok, true);
  assert.equal(d.plan.length, MAX_OUTPUTS);
});

test('a carrier memo is ZIP 302 binary, not text', () => {
  const body = encodeCarrier({ assetId: new Uint8Array(8), amount: 1n, prev: null, plan: [{ bene: new Uint8Array(32), amount: 1n }] });
  assert.equal(body[0], LEAD);
  assert.equal(LEAD, 0xff, 'anything 0xF4 or below is decoded as UTF-8 by every wallet');
  const text = padMemo(body);
  text[0] = 0x41;                                   // as if it began with "ASH1"
  assert.equal(decodeCarrier(text).rule, 'R1');
});

test('a memo with non-zero padding is refused', () => {
  const body = encodeCarrier({ assetId: new Uint8Array(8), amount: 5n, prev: null, plan: [{ bene: new Uint8Array(32), amount: 5n }] });
  const memo = padMemo(body);
  memo[memo.length - 1] = 0x01;
  assert.equal(decodeCarrier(memo).rule, 'R3');
});

// ── the happy path ─────────────────────────────────────────────────

test('claim, then verify the lineage back to the burn', async () => {
  const { c, alice, burn, cmx, amount } = await world();
  const ledger = await rebuild(c.records(), { solana: c.solanaSource() });
  assert.equal(ledger.rejected, 0);

  const tx = c.txs.at(-1);
  const note = await held(c, alice, tx.txid);
  const r = await verifyLineage(note, tx.txid, deps(c, ledger));

  assert.equal(r.ok, true, r.detail);
  assert.equal(r.amount, amount);
  assert.equal(r.hops.length, 1);
  assert.equal(r.hops[0].kind, 'claim');
  assert.equal(r.root.burnRef, burn.burnRef);
  assert.equal(r.root.burn.amount, 1_000_000_000000n);
});

test('a whole transfer publishes nothing and still verifies', async () => {
  const { c, alice, bob, cmx } = await world();
  const { tx, cmx: cmx2 } = await c.pass(hex(cmx), bob);
  assert.equal(tx.opReturn, null, 'a whole transfer must leave no public trace');

  const ledger = await rebuild(c.records(), { solana: c.solanaSource() });
  const note = await held(c, bob, tx.txid);
  const r = await verifyLineage(note, tx.txid, deps(c, ledger));

  assert.equal(r.ok, true, r.detail);
  assert.equal(r.hops.length, 2);
  assert.equal(r.hops.at(-1).kind, 'primary');
});

test('a split verifies for every recipient', async () => {
  const { c, alice, bob, eve, cmx, amount } = await world();
  const { tx, cmxs } = await c.split(hex(cmx), [
    { to: bob, amount: amount / 4n },
    { to: eve, amount: amount - amount / 4n },
  ]);
  assert.ok(tx.opReturn, 'a split must publish a plan commitment');

  const ledger = await rebuild(c.records(), { solana: c.solanaSource() });
  for (const w of [bob, eve]) {
    const note = await held(c, w, tx.txid);
    const r = await verifyLineage(note, tx.txid, deps(c, ledger));
    assert.equal(r.ok, true, `${w.label}: ${r.rule} ${r.detail}`);
  }
});

test('a long lineage verifies and costs one hop per transfer', async () => {
  const { c, alice, bob, cmx } = await world();
  let current = hex(cmx), owner = alice, txid = c.txs.at(-1).txid;
  for (let i = 0; i < 12; i++) {
    const next = i % 2 === 0 ? bob : alice;
    const r = await c.pass(current, next);
    current = hex(r.cmx); owner = next; txid = r.tx.txid;
  }
  const ledger = await rebuild(c.records(), { solana: c.solanaSource() });
  const note = await held(c, owner, txid);
  const r = await verifyLineage(note, txid, deps(c, ledger));
  assert.equal(r.ok, true, r.detail);
  assert.equal(r.hops.length, 13);
});

// ── supply accounting ──────────────────────────────────────────────

test('supply is publicly computable without decrypting anything', async () => {
  const c = new SimChain();
  const a = c.wallet('a'), b = c.wallet('b');
  await c.genesis({ rateNum: 2, rateDen: 1 });          // 2 asset units per burned unit
  const b1 = await c.burn(100_000000n);
  const b2 = await c.burn(50_000000n);
  await c.claim(b1, a);
  await c.claim(b2, b);

  const ledger = await rebuild(c.records(), { solana: c.solanaSource() });
  const s = supplyOf(ledger, c.asset.assetId);
  assert.equal(s.claims, 2);
  assert.equal(s.burned, 150_000000n);
  assert.equal(s.issued, 300_000000n, 'issuance is burn times the genesis rate');
  assert.equal(ledger.issued, 300_000000n);
});

test('the claim ledger is deterministic and checkpoint proofs verify', async () => {
  const { c } = await world();
  for (let i = 0; i < 5; i++) {
    const burn = await c.burn(BigInt(i + 1) * 1_000000n);
    await c.claim(burn, c.wallets[i % c.wallets.length]);
  }
  const l1 = await rebuild(c.records(), { solana: c.solanaSource() });
  const l2 = await rebuild([...c.records()].reverse(), { solana: c.solanaSource() });
  const r1 = await claimRoot(l1), r2 = await claimRoot(l2);
  assert.equal(r1.root, r2.root, 'arrival order must not change the root');

  const target = l1.order[2];
  const p = await prove(l1, target.burnRef);
  const leaf = await H(TAG.LEAF, unhex(target.burnRef), unhex(target.cmx), le(target.entitled, 8));
  assert.equal(await verifyProof(leaf, p, r1.merkle), true);
});

// ── attacks, one per rule ──────────────────────────────────────────

test('R4 — a claim citing a burn that never happened', async () => {
  const { c, alice } = await world();
  const ghost = { burnRef: hex((await H(TAG.BURN, c.bytes(64))).slice(0, 16)), amount: 10_000_000000n };
  await c.claim(ghost, alice, { label: 'forged: invented burn' });
  const ledger = await rebuild(c.records(), { solana: c.solanaSource() });
  assert.equal(ledger.history.at(-1).rule, 'R4');
});

test('R5 — the same burn claimed twice', async () => {
  const { c, alice, eve, burn } = await world();
  await c.claim(burn, eve, { label: 'forged: double claim' });
  const ledger = await rebuild(c.records(), { solana: c.solanaSource() });
  const rejected = ledger.history.filter((h) => !h.ok);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].rule, 'R5');
  assert.equal(ledger.order.length, 1, 'only the first claim counts');
});

test('R5 — the second claimant cannot verify, and it is the earlier one that wins', async () => {
  const { c, alice, eve, burn } = await world();
  const { tx } = await c.claim(burn, eve, { label: 'forged: double claim' });
  const ledger = await rebuild(c.records(), { solana: c.solanaSource() });
  const note = await held(c, eve, tx.txid);
  const r = await verifyLineage(note, tx.txid, deps(c, ledger));
  assert.equal(r.ok, false);
  assert.equal(r.rule, 'R5');
});

test('R16 — a burn bound to one nullifier cannot be claimed by spending another', async () => {
  const { c, alice, eve } = await world();
  const burn = await c.burn(1_000000n);

  // Alice decides, before burning, which note her claim will spend. On Solana
  // that choice goes in the memo and cannot be edited afterwards.
  c.bindBurn(burn, 'ab'.repeat(32), c.asset.assetId);

  // Eve watches the chain, sees the burn, and claims it with her own note.
  await c.claim(burn, eve, { label: 'forged: stolen burn' });
  const ledger = await rebuild(c.records(), { solana: c.solanaSource() });

  const rejected = ledger.history.filter((h) => !h.ok);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].rule, 'R16', 'a claim spending a different note is refused');
  // world() lands one honest claim; the thief adds nothing to it.
  assert.equal(ledger.order.length, 1, 'the thief issues nothing');
  assert.equal(ledger.order[0].burnRef !== burn.burnRef, true, 'and not against this burn');
});

test('R16 — a burn naming nothing is claimable by nobody', async () => {
  const { c, alice } = await world();
  const burn = await c.burn(1_000000n);

  // Claim it, then strip the binding: this is what a burn made before the rule
  // existed looks like, and it must not be claimable rather than claimable by
  // whoever gets there first.
  const { tx } = await c.claim(burn, alice, { label: 'unbound' });
  burn.intent = { assetId: c.asset.assetId, nullifier: null, address: null };

  const ledger = await rebuild(c.records(), { solana: c.solanaSource() });
  const rejected = ledger.history.filter((h) => !h.ok);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].rule, 'R16');
  assert.match(rejected[0].detail, /names nothing that may claim it/);
  assert.equal(tx.opReturn.length, 62);
});

test('R16 — the burner who named the nullifier is the one who gets it', async () => {
  const { c, alice } = await world();
  const burn = await c.burn(1_000000n);
  await c.claim(burn, alice, { label: 'claim' });          // binds as it claims
  const ledger = await rebuild(c.records(), { solana: c.solanaSource() });
  assert.equal(ledger.history.filter((h) => !h.ok).length, 0, 'the honest path is unaffected');
  // world()'s claim plus this one.
  assert.equal(ledger.order.length, 2);
  assert.equal(ledger.order.some((cl) => cl.burnRef === burn.burnRef), true);
});

// ── the transparent claim (v1) ─────────────────────────────────────
//
// A claim that credits a t-address instead of committing to a shielded note.
// It gives up privacy and gains the ability to exist: a transparent Zcash
// transaction needs no proof, no note witness and no tree anchor.

const ALICE_T = 't1P2GcxGhzeM5tPk3r3JsGh1tEVArD4C2fB';
const EVE_T = 't1fey4NRomVZ1pyeWZZ4HevtayTqEF4MhuK';   // a real, checksum-valid t1

test('a transparent claim credits the address the burn named', async () => {
  const { c } = await world();
  const burn = await c.burn(1_000000n);
  c.bindBurn(burn, ALICE_T, c.asset.assetId);

  const record = encode({
    op: OP.CLAIM_T,
    assetId: unhex(c.asset.assetId),
    burnRef: unhex(burn.burnRef),
    recipient: await taddrToHash160(ALICE_T),
  });
  assert.equal(record.length, 50, 'a transparent claim is 50 bytes');
  await c.tx({ opReturn: record, label: 'transparent claim' });

  const ledger = await rebuild(c.records(), { solana: c.solanaSource() });
  assert.equal(ledger.history.filter((h) => !h.ok).length, 0, 'the honest path is accepted');
  const mine = ledger.order.find((cl) => cl.burnRef === burn.burnRef);
  assert.ok(mine, 'the claim is in the ledger');
  assert.equal(mine.transparent, true);
  assert.equal(mine.recipient, hex(await taddrToHash160(ALICE_T)));
  assert.equal(mine.entitled, 1_000000n);
});

test('a transparent claim crediting anyone else is refused', async () => {
  const { c } = await world();
  const burn = await c.burn(1_000000n);
  c.bindBurn(burn, ALICE_T, c.asset.assetId);

  // Eve sees the burn on Solana and claims it to her own address.
  const record = encode({
    op: OP.CLAIM_T,
    assetId: unhex(c.asset.assetId),
    burnRef: unhex(burn.burnRef),
    recipient: await taddrToHash160(EVE_T),
  });
  await c.tx({ opReturn: record, label: 'forged: stolen to Eve' });

  const ledger = await rebuild(c.records(), { solana: c.solanaSource() });
  const rejected = ledger.history.filter((h) => !h.ok);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].rule, 'R16');
  assert.match(rejected[0].detail, /this claim credits/);
  assert.equal(ledger.order.some((cl) => cl.burnRef === burn.burnRef), false, 'Eve gets nothing');
});

test('a burn made for a shielded claim cannot be taken transparently', async () => {
  const { c } = await world();
  const burn = await c.burn(1_000000n);
  c.bindBurn(burn, 'fd'.repeat(32), c.asset.assetId);   // a nullifier, not an address

  const record = encode({
    op: OP.CLAIM_T,
    assetId: unhex(c.asset.assetId),
    burnRef: unhex(burn.burnRef),
    recipient: await taddrToHash160(EVE_T),
  });
  await c.tx({ opReturn: record, label: 'forged: wrong rail' });

  const ledger = await rebuild(c.records(), { solana: c.solanaSource() });
  const rejected = ledger.history.filter((h) => !h.ok);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].rule, 'R16');
  assert.match(rejected[0].detail, /made for a shielded claim/);
});

test('R6 — a carrier minted for more than the burn entitles', async () => {
  const { c, alice } = await world();
  const burn = await c.burn(1_000000n);
  const { tx } = await c.claim(burn, alice, { amountOverride: 10_000000n, label: 'forged: 10x' });
  const ledger = await rebuild(c.records(), { solana: c.solanaSource() });
  const note = await held(c, alice, tx.txid);
  const r = await verifyLineage(note, tx.txid, deps(c, ledger));
  assert.equal(r.ok, false);
  assert.equal(r.rule, 'R6');
});

test('R7 — a claim naming a commitment that is not in its transaction', async () => {
  const { c, alice } = await world();
  const burn = await c.burn(7_000000n);
  await c.claim(burn, alice, { cmxOverride: new Uint8Array(32).fill(9), label: 'forged: phantom carrier' });
  const ledger = await rebuild(c.records(), { solana: c.solanaSource() });
  assert.equal(ledger.history.at(-1).rule, 'R7');
});

test('R8 — a burn of a different mint', async () => {
  const { c, alice } = await world();
  const burn = await c.burn(5_000000n, { mint: hex(new Uint8Array(32).fill(0xaa)) });
  await c.claim(burn, alice, { label: 'forged: wrong mint' });
  const ledger = await rebuild(c.records(), { solana: c.solanaSource() });
  assert.equal(ledger.history.at(-1).rule, 'R8');
});

test('R9 — a fabricated viewing key opens nothing', async () => {
  const { c, alice, bob, cmx } = await world();
  const { tx } = await c.pass(hex(cmx), bob);
  const note = await held(c, bob, tx.txid);

  const m = decodeCarrier(note.memo);
  const forged = encodeCarrier({
    assetId: m.assetId, amount: m.amount,
    prev: { txid: m.prev.txid, fvk: new Uint8Array(96).fill(7) },   // not a real key
    plan: m.plan,
  });
  const ledger = await rebuild(c.records(), { solana: c.solanaSource() });
  const r = await verifyLineage({ ...note, memo: padMemo(forged) }, tx.txid, deps(c, ledger));
  assert.equal(r.ok, false);
  assert.equal(r.rule, 'R9');
});

test('R10 — a predecessor that was never actually spent', async () => {
  const { c, alice, eve, cmx, amount } = await world();

  // Eve mints a carrier of her own for exactly the amount alice holds, then
  // rewrites its memo to claim alice's note as its predecessor. The viewing key
  // is real and the arithmetic conserves, so R9 and R11 both pass. The only
  // thing wrong is that alice's note was never spent here — and the nullifier
  // says so.
  const evesBurn = await c.burn(amount);
  const { tx: evesTx, cmx: evesCmx } = await c.claim(evesBurn, eve);

  const alicesNote = c.notes.get(hex(cmx));
  evesTx.actions[0].output.memo = padMemo(encodeCarrier({
    assetId: unhex(c.asset.assetId), amount,
    prev: { txid: unhex(alicesNote.txid), fvk: alicesNote.fvk },
    plan: [{ bene: await c.beneOf(eve), amount }],
  }));

  const ledger = await rebuild(c.records(), { solana: c.solanaSource() });
  const note = await held(c, eve, evesTx.txid);
  const r = await verifyLineage(note, evesTx.txid, deps(c, ledger));
  assert.equal(r.ok, false);
  assert.equal(r.rule, 'R10', `expected R10, got ${r.rule}: ${r.detail}`);
});

test('R11 — a split that pays out more than it consumed', async () => {
  const { c, alice, bob, eve, cmx, amount } = await world();
  const { tx } = await c.split(hex(cmx), [
    { to: bob, amount },
    { to: eve, amount },
  ], { forgePlanFor: (i, plan) => plan });      // plan sums to 2x the input
  const ledger = await rebuild(c.records(), { solana: c.solanaSource() });
  const note = await held(c, bob, tx.txid);
  const r = await verifyLineage(note, tx.txid, deps(c, ledger));
  assert.equal(r.ok, false);
  assert.equal(r.rule, 'R11');
});

test('R12 — a carrier that is not in the plan its predecessor declared', async () => {
  const { c, alice, bob, eve, cmx, amount } = await world();
  const { tx } = await c.pass(hex(cmx), bob);
  const note = await held(c, bob, tx.txid);
  const m = decodeCarrier(note.memo);
  const forged = encodeCarrier({
    assetId: m.assetId, amount: m.amount, prev: m.prev,
    plan: [{ bene: await c.beneOf(eve), amount: m.amount }],   // allotted to someone else
  });
  const ledger = await rebuild(c.records(), { solana: c.solanaSource() });
  const r = await verifyLineage({ ...note, memo: padMemo(forged) }, tx.txid, deps(c, ledger));
  assert.equal(r.ok, false);
  assert.equal(r.rule, 'R12');
});

test('R13 — a record below the confirmation depth is held, not counted', async () => {
  const { c, alice } = await world();
  const burn = await c.burn(3_000000n);
  await c.claim(burn, alice, { confirmations: 2 });
  const ledger = await rebuild(c.records(), { solana: c.solanaSource() });
  assert.equal(ledger.history.at(-1).rule, 'R13');
  assert.equal(ledger.order.length, 1, 'the held claim is not in supply');
});

test('R14 — no claims after issuance is sealed', async () => {
  const c = new SimChain();
  const a = c.wallet('a');
  await c.genesis({ flags: 0x01 });                    // sealed at genesis
  const burn = await c.burn(9_000000n);
  await c.claim(burn, a);
  const ledger = await rebuild(c.records(), { solana: c.solanaSource() });
  assert.equal(ledger.history.at(-1).rule, 'R14');
  assert.equal(ledger.issued, 0n);
});

test('R15 — a split with no public commitment is refused', async () => {
  const { c, bob, eve, cmx, amount } = await world();
  const { tx } = await c.split(hex(cmx), [
    { to: bob, amount: amount / 2n },
    { to: eve, amount: amount - amount / 2n },
  ], { omitCommitment: true });
  assert.equal(tx.opReturn, null);
  const ledger = await rebuild(c.records(), { solana: c.solanaSource() });
  const note = await held(c, bob, tx.txid);
  const r = await verifyLineage(note, tx.txid, deps(c, ledger));
  assert.equal(r.ok, false);
  assert.equal(r.rule, 'R15');
});

test('R15 — an equivocating splitter can only satisfy one recipient', async () => {
  // Eve spends one carrier and tells bob he got all of it, while telling
  // dave the same thing. Each memo is internally consistent and conserves.
  // Only the single public commitment can match one of the two stories.
  const { c, bob, eve, cmx, amount } = await world();
  const dave = c.wallet('dave');

  const forge = (i, plan) => plan.map((p, k) => ({ bene: p.bene, amount: k === i ? amount : 0n }));
  const { tx } = await c.split(hex(cmx), [
    { to: bob, amount },
    { to: dave, amount },
  ], { forgePlanFor: forge, commitPlanIndex: 0 });     // the commitment matches bob's story

  const ledger = await rebuild(c.records(), { solana: c.solanaSource() });

  const bobsNote = await held(c, bob, tx.txid);
  const bobs = await verifyLineage(bobsNote, tx.txid, deps(c, ledger));
  assert.equal(bobs.ok, true, `bob should verify: ${bobs.rule} ${bobs.detail}`);

  const davesNote = await held(c, dave, tx.txid);
  const daves = await verifyLineage(davesNote, tx.txid, deps(c, ledger));
  assert.equal(daves.ok, false, 'dave must not verify — the note was already promised to bob');
  assert.equal(daves.rule, 'R15');
});

test('the plan commitment is a function of the spend, so it cannot be replayed', async () => {
  const plan = [{ bene: new Uint8Array(32).fill(1), amount: 5n }];
  const a = await planHash(new Uint8Array(32).fill(0xaa), plan);
  const b = await planHash(new Uint8Array(32).fill(0xbb), plan);
  assert.notEqual(hex(a), hex(b));
});

// ── coverage ───────────────────────────────────────────────────────

test('every rule in the table is exercised somewhere in this file', async () => {
  const src = await (await import('node:fs/promises')).readFile(new URL(import.meta.url), 'utf8');
  const missing = RULE_LIST.map((r) => r.code).filter((code) => !new RegExp(`'${code}'`).test(src));
  assert.deepEqual(missing, [], `rules with no test: ${missing.join(', ')}`);
});
