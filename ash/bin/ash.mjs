#!/usr/bin/env node
// ASH — reference tool.
//
//   ash launch --mint <M> ...     build the GENESIS record that registers an asset
//   ash assets                    every asset in the registry built from real chains
//   ash assets --simulated        the same view over an invented ledger, labelled
//   ash demo                      run the protocol end to end and show it
//   ash rules                     the rule table, with the reason for each
//   ash bytes                     one of every record, as bytes
//   ash burn <signature>          parse a real Solana burn, print its burn_ref
//   ash scan --mint <M> [-n 100]  index real burns of a mint from mainnet
//
// The demo uses a simulated Ironwood; `burn` and `scan` talk to Solana mainnet.

import { SimChain, SimCrypto } from '../src/sim.js';
import { rebuild, claimRoot, prove, verifyProof, supplyOf, assetList, canonicalFor } from '../src/indexer.js';
import { verifyLineage } from '../src/verify.js';
import { encode, decode, OP, MAX_OP_RETURN_DATA } from '../src/envelope.js';
import { encodeCarrier, padMemo, MEMO_BYTES, MAX_OUTPUTS } from '../src/memo.js';
import { RULE_LIST, ruleOf } from '../src/rules.js';
import { SolanaRpc, createBurnSource, getBurn, burnMemo, MAINNET } from '../src/solana.js';
import { hex, unhex, unb58, b58, units, short, le } from '../src/util.js';
import { H, TAG } from '../src/hash.js';

const C = process.stdout.isTTY !== false;
const gold = (s) => (C ? `\x1b[38;5;214m${s}\x1b[0m` : s);
const dim = (s) => (C ? `\x1b[2m${s}\x1b[0m` : s);
const red = (s) => (C ? `\x1b[31m${s}\x1b[0m` : s);
const green = (s) => (C ? `\x1b[32m${s}\x1b[0m` : s);
const bold = (s) => (C ? `\x1b[1m${s}\x1b[0m` : s);

const args = process.argv.slice(2);
const cmd = args[0] ?? 'demo';
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};

// ─────────────────────────────────────────────────────────── rules

if (cmd === 'rules') {
  console.log(gold('\n  ASH//1 — the rule table\n'));
  for (const r of RULE_LIST) {
    console.log(`  ${gold(r.code.padEnd(4))} ${r.name.padEnd(11)} ${dim(`[${r.rail}]`)}  ${r.short}`);
    console.log(dim(`       ${r.why}\n`));
  }
  process.exit(0);
}

// ─────────────────────────────────────────────────────────── bytes

if (cmd === 'bytes') {
  const samples = [
    ['GENESIS', encode({ op: OP.GENESIS, mint: new Uint8Array(32).fill(0x5a), decimals: 6, rateNum: 1, rateDen: 1, flags: 0, symbol: 'ASH' })],
    ['CLAIM', encode({ op: OP.CLAIM, assetId: new Uint8Array(8).fill(0xa1), burnRef: new Uint8Array(16).fill(0xb2), cmx: new Uint8Array(32).fill(0xc3) })],
    ['PASS', encode({ op: OP.PASS, planHash: new Uint8Array(32).fill(0xd4) })],
    ['CHECKPOINT', encode({ op: OP.CHECKPOINT, height: 3512900, count: 12, root: new Uint8Array(32).fill(0xe5) })],
  ];
  console.log(gold('\n  public rail — one OP_RETURN per transaction, 80-byte data limit\n'));
  for (const [name, b] of samples) {
    console.log(`  ${gold(name.padEnd(11))} ${String(b.length).padStart(3)} B   ${dim(hex(b))}`);
  }
  // A plan entry names a beneficiary, not a commitment: the memo is fixed
  // before the note is built, and cmx is not known until then.
  const planOf = (n) => Array.from({ length: n }, () => ({ bene: new Uint8Array(32), amount: 1n }));
  const rootCarrier = encodeCarrier({ assetId: new Uint8Array(8), amount: 1n, plan: planOf(1) });
  const memo = encodeCarrier({
    assetId: new Uint8Array(8), amount: 1n,
    prev: { txid: new Uint8Array(32), fvk: new Uint8Array(96) },
    plan: planOf(MAX_OUTPUTS),
  });
  console.log(gold('\n  private rail — inside a 512-byte encrypted memo\n'));
  // Measured, not asserted, so these figures cannot drift from the encoder.
  console.log(`  ${gold('CARRIER'.padEnd(11))} ${String(rootCarrier.length).padStart(3)} B   ${dim('freshly minted, one output')}`);
  console.log(`  ${gold(''.padEnd(11))} ${String(memo.length).padStart(3)} B   ${dim(`transferred, ${MAX_OUTPUTS} outputs (the maximum that fits ${MEMO_BYTES} bytes)`)}`);
  console.log();
  process.exit(0);
}

// ─────────────────────────────────────────────────────────── launch

if (cmd === 'launch') {
  const mintArg = flag('--mint');
  if (!mintArg) {
    console.error('usage: ash launch --mint <solana mint> [--symbol TICK] [--decimals 6] [--rate 1:1] [--sealed]');
    process.exit(1);
  }
  let mint;
  try {
    mint = mintArg.length === 64 ? unhex(mintArg) : unb58(mintArg);
  } catch {
    console.error('--mint must be a base58 Solana address or 32 bytes of hex');
    process.exit(1);
  }
  if (mint.length !== 32) { console.error(`--mint decoded to ${mint.length} bytes, expected 32`); process.exit(1); }

  const symbol = flag('--symbol', 'ASH');
  const decimals = Number(flag('--decimals', '6'));
  const [num, den] = String(flag('--rate', '1:1')).split(':').map(Number);
  if (!Number.isInteger(num) || !Number.isInteger(den) || den <= 0 || num <= 0) {
    console.error('--rate must be positive integers, like 1:1 or 1000:1');
    process.exit(1);
  }
  const sealed = args.includes('--sealed');
  const flags = sealed ? 0x01 : 0x00;

  const record = encode({ op: OP.GENESIS, mint, decimals, rateNum: num, rateDen: den, flags, symbol });

  console.log(gold('\n  ASH//1 — asset registration\n'));
  console.log(`  mint        ${b58(mint)}`);
  console.log(`  symbol      ${symbol}  ${dim('(cosmetic; the mint is the identity)')}`);
  console.log(`  decimals    ${decimals}`);
  console.log(`  rate        ${num}:${den}  ${dim(`${num / den} asset units per burned base unit, fixed forever`)}`);
  console.log(`  issuance    ${sealed ? red('SEALED at genesis — no claims will ever be accepted') : green('open')}`);
  console.log(`
  ${bold('GENESIS record')}  ${record.length} bytes, for one OP_RETURN output`);
  console.log(`  ${gold(hex(record))}`);
  console.log(dim(`
  Publish this in a Zcash transaction. Your asset_id is H(ASH1/asset, txid)
  truncated to 8 bytes, so you only learn it once the transaction is mined —
  read it back with \`ash assets\` against your indexer, then publish it.

  Registration is permissionless, which means somebody else can register this
  same mint as a separate asset. The earliest registration is canonical by
  convention, so register before you announce. The asset_id is the real
  identity, the way a contract address is.`));
  console.log();
  process.exit(0);
}

if (cmd === 'assets') {
  const simulated = args.includes('--simulated');

  // By default this reads the registry the indexer built from real chains. A
  // fabricated ledger printed under the heading "registered assets" is exactly
  // the lie this project exists not to tell, so inventing one now takes an
  // explicit flag and prints a banner saying so.
  if (!simulated) {
    const { readFile } = await import('node:fs/promises');
    const path = new URL('../../web/data/registry.json', import.meta.url);
    let reg;
    try {
      reg = JSON.parse(await readFile(path, 'utf8'));
    } catch (e) {
      console.log(red(`
  No registry to read (${e.code ?? e.message}).`));
      console.log(dim('  Build one with `npm run index -- --zcash <rpc url>`,'));
      console.log(dim('  or see the protocol on a simulated ledger with `ash assets --simulated`.\n'));
      process.exit(1);
    }
    const list = reg.assets ?? [];
    const scan = reg.scanned;
    const where = scan ? `blocks ${scan.from?.toLocaleString('en-US')}–${scan.to?.toLocaleString('en-US')}` : 'an unknown range';
    console.log(gold('\n  ASH//1 — registered assets\n'));
    console.log(dim(`  source: ${reg.network ?? 'chain'} · ${where} · indexed ${reg.generatedAt ?? 'unknown'}`));
    if (!list.length) {
      console.log(`
  ${dim('No ASH record was found in the range indexed. Records outside it are not counted.')}`);
      if (reg.reason) console.log(dim('  ' + reg.reason));
      console.log();
      process.exit(0);
    }
    console.log(dim('  asset_id          symbol  rate          claims        total issued  mint'));
    for (const a of list) {
      const mark = a.contested ? (a.canonical ? green('  canonical') : red('  contested')) : '';
      console.log(
        `  ${gold(a.assetId)}  ${String(a.symbol ?? '-').padEnd(6)}  ` +
        `${(a.rateNum + ':' + a.rateDen).padEnd(12)} ${String(a.claims).padStart(6)}  ` +
        `${units(BigInt(a.issued), a.decimals).padStart(18)}  ${dim(short(a.mint, 8, 6))}${mark}`,
      );
    }
    console.log();
    process.exit(0);
  }

  const c = new SimChain();
  const w = c.wallet('holder');

  const ours = await c.genesis({ symbol: 'ASH', rateNum: 1, rateDen: 1 });
  const dog = await c.genesis({ symbol: 'DOG', rateNum: 1000, rateDen: 1 });
  await c.genesis({ symbol: 'ASH', rateNum: 1000000, rateDen: 1, mint: ours.mint });

  for (const [asset, amount] of [[ours, 4200000000000n], [ours, 1337000000000n], [dog, 9000000n]]) {
    const burn = await c.burn(amount, { mint: asset.mint });
    await c.claim(burn, w, { asset });
  }

  const ledger = await rebuild(c.records(), { solana: c.solanaSource() });
  console.log(red(`
  SIMULATED — these assets are invented to show the shape of the output.
  Nothing below is on any chain.`));
  console.log(gold(`
  ASH//1 — simulated ledger
`));
  console.log(dim('  asset_id          symbol  rate          claims        total issued  mint'));
  for (const a of assetList(ledger)) {
    const mark = a.contested ? (a.canonical ? green('  canonical') : red('  contested')) : '';
    console.log(
      `  ${gold(a.assetId)}  ${String(a.symbol ?? '-').padEnd(6)}  ` +
      `${(a.rateNum + ':' + a.rateDen).padEnd(12)} ${String(a.claims).padStart(6)}  ` +
      `${units(a.issued, a.decimals).padStart(18)}  ${dim(short(a.mint, 8, 6))}${mark}`,
    );
  }
  console.log(dim(`
  Registration is permissionless — anyone may register any Solana mint, and two
  people may register the same one. They are different assets with different
  asset_ids and separate supplies; inflating one never touches the other. The
  earliest registration holds the canonical slot by convention, not by rule.
  Register before you announce, and publish your asset_id.`));
  console.log();
  process.exit(0);
}

// ─────────────────────────────────────────────────────────── live solana

if (cmd === 'burn') {
  const sig = args[1];
  if (!sig) { console.error('usage: ash burn <signature>'); process.exit(1); }
  const rpc = new SolanaRpc(flag('--rpc', MAINNET));
  const b = await getBurn(rpc, sig);
  if (!b) { console.log(red('no burn of any mint in that transaction')); process.exit(1); }
  console.log(gold('\n  Solana burn\n'));
  console.log(`  signature   ${b.signature}`);
  console.log(`  slot        ${b.slot.toLocaleString('en-US')}`);
  console.log(`  mint        ${b.mintB58}`);
  console.log(`  amount      ${gold(units(b.amount, b.decimals ?? 0))}  ${dim(`(${b.amount} base units)`)}`);
  console.log(`  finalized   ${b.finalized ? green('yes') : red('no')}   succeeded ${b.ok ? green('yes') : red('no')}`);
  console.log(`  memos       ${b.memos.length ? b.memos.join(' | ') : dim('none')}`);
  console.log(`  ${bold('burn_ref')}    ${gold(b.burnRef)}  ${dim('= H(ASH1/burn, signature)[0..16]')}\n`);
  process.exit(0);
}

if (cmd === 'scan') {
  const mint = flag('--mint');
  if (!mint) { console.error('usage: ash scan --mint <mint address> [-n 200]'); process.exit(1); }
  const limit = Number(flag('-n', '120'));
  const rpc = new SolanaRpc(flag('--rpc', MAINNET));
  const src = createBurnSource(rpc, { mint });
  console.log(gold(`\n  scanning ${mint} for burns\n`));
  const { stats } = await src.scan({
    limit,
    onBurn: (b) => console.log(`  ${gold('BURN')}  ${short(b.signature, 12, 8)}  slot ${b.slot}  ${units(b.amount, b.decimals ?? 0).padStart(18)}  ref ${dim(b.burnRef)}`),
  });
  console.log(`\n  ${stats.burns} burns from ${stats.fetched} transactions`);
  if (stats.warning) console.log(`  ${red(stats.warning)}`);
  for (const e of stats.errors) console.log(dim(`    ! ${e}`));
  console.log();
  process.exit(0);
}

// ─────────────────────────────────────────────────────────── demo

const c = new SimChain();
const alice = c.wallet('alice');
const bob = c.wallet('bob');
const carol = c.wallet('carol');
const eve = c.wallet('eve');

const asset = await c.genesis({ symbol: 'MEME', decimals: 6, rateNum: 1, rateDen: 1 });

console.log(gold('\n  ASH//1 — a burn on Solana becomes a shielded note on Zcash\n'));
console.log(`  asset       ${asset.symbol}  ${dim(asset.assetId)}`);
console.log(`  mint        ${dim(short(asset.mintB58, 12, 10))}`);
console.log(`  rate        ${asset.rateNum}:${asset.rateDen}  ${dim('asset units per burned base unit, fixed at genesis')}`);
console.log(`  genesis     ${dim(short(asset.genesisTxid, 12, 10))}\n`);

// honest activity
const b1 = await c.burn(4_200_000_000000n);
const claim1 = await c.claim(b1, alice);
const b2 = await c.burn(1_337_000_000000n);
const claim2 = await c.claim(b2, bob);

console.log(dim('  ── issuance ──'));
console.log(`  burn ${short(b1.signature, 10, 6)}  ${units(b1.amount, 6).padStart(18)} destroyed → carrier to alice`);
console.log(`  burn ${short(b2.signature, 10, 6)}  ${units(b2.amount, 6).padStart(18)} destroyed → carrier to bob`);

// a whole transfer leaves no public trace
const p1 = await c.pass(hex(claim1.cmx), carol);
console.log(`\n  ${dim('── transfer ──')}`);
console.log(`  alice → carol, whole note        public trace: ${p1.tx.opReturn ? red('yes') : green('none')}`);

// a split must commit publicly
const s1 = await c.split(hex(p1.cmx), [
  { to: bob, amount: 200_000_000000n },
  { to: carol, amount: 4_000_000_000000n },
]);
console.log(`  carol splits 200k to bob         public trace: ${s1.tx.opReturn ? gold(`${s1.tx.opReturn.length}-byte commitment`) : red('none')}`);

// attacks
console.log(`\n  ${dim('── what a hostile burner tries ──')}`);
const attacks = [];
attacks.push(['claim the same burn twice', await c.claim(b1, eve, { label: 'double claim' }), eve]);
const b3 = await c.burn(1_000000n);
attacks.push(['mint 10x the burn', await c.claim(b3, eve, { amountOverride: 10_000000n, label: '10x' }), eve]);
const ghostRef = hex((await H(TAG.BURN, c.bytes(64))).slice(0, 16));
attacks.push(['cite a burn that never happened', await c.claim({ burnRef: ghostRef, amount: 9_000_000000n }, eve, { label: 'ghost' }), eve]);

// ── verify everything ──
const ledger = await rebuild(c.records(), { solana: c.solanaSource() });
const deps = { zcash: c.zcashSource(), solana: c.solanaSource(), crypto: SimCrypto, ledger };

// the equivocating splitter
const b4 = await c.burn(500_000000n);
const claim4 = await c.claim(b4, eve);
const full = (b4.amount * BigInt(asset.rateNum)) / BigInt(asset.rateDen);
const forged = await c.split(hex(claim4.cmx), [
  { to: bob, amount: full },
  { to: carol, amount: full },
], { forgePlanFor: (i, plan) => plan.map((p, k) => ({ bene: p.bene, amount: k === i ? full : 0n })), commitPlanIndex: 0 });

// Two verdicts matter, because two different parties check two different
// things. The public ledger sees the CLAIM; it cannot see a shielded amount.
// The buyer walks the lineage; that is where an inflated carrier dies.
console.log(dim(`  ${''.padEnd(34)} ${'public ledger'.padEnd(22)} buyer who verifies`));
for (const [name, a, owner] of attacks) {
  const entry = ledger.history.find((h) => h.txid === a.tx.txid);
  const pub = entry?.ok === false
    ? `${red(`refused ${entry.rule}`)} ${dim(ruleOf(entry.rule).name)}`
    : `${dim(`counts ${units(entry?.claim?.entitled ?? 0n, 6)} ${asset.symbol}`)}`;
  let buyer = dim('—');
  const n = await SimCrypto.detect(owner.fvk, a.tx);
  if (n) {
    const v = await verifyLineage(n, a.tx.txid, deps);
    buyer = v.ok ? green('verifies') : `${red(`refused ${v.rule}`)} ${dim(ruleOf(v.rule).name)}`;
  }
  console.log(`  ${name.padEnd(34)} ${pub.padEnd(C ? 40 : 22)} ${buyer}`);
}

const bobsNote = await SimCrypto.detect(bob.fvk, forged.tx);
const carolsNote = await SimCrypto.detect(carol.fvk, forged.tx);
const bobs = await verifyLineage(bobsNote, forged.tx.txid, deps);
const carols = await verifyLineage(carolsNote, forged.tx.txid, deps);
console.log(`  ${'promise one note to two buyers'.padEnd(34)} ${(bobs.ok ? dim('counts once') : red('—')).padEnd(C ? 30 : 12)} ${carols.ok ? red('BOTH VERIFY') : `${green('first only')}, ${red(`${carols.rule} `)}${dim('for the second')}`}`);

// ── honest holder verifies ──
console.log(`\n  ${dim('── carol verifies what she holds ──')}`);
const carolsGood = await SimCrypto.detect(carol.fvk, s1.tx);
const r = await verifyLineage(carolsGood, s1.tx.txid, deps);
if (r.ok) {
  console.log(`  ${green('verified')} ${units(r.amount, 6)} ${asset.symbol} over ${r.hops.length} hops, ending at a real burn`);
  for (const h of r.hops) {
    const tag = h.kind === 'claim' ? gold('claim') : dim(h.kind);
    console.log(`    ${String(h.depth).padStart(2)}  ${tag.padEnd(18)} ${dim(short(h.txid, 10, 6))} @ ${h.height}  ${units(h.amount, 6).padStart(18)}`);
  }
  console.log(dim(`    root: solana burn ${short(r.root.burn.signature, 10, 6)}, ${units(r.root.burn.amount, 6)} destroyed`));
} else {
  console.log(`  ${red(`refused ${r.rule}`)} ${r.detail}`);
}

// ── public accounting ──
const supply = supplyOf(ledger, asset.assetId);
const root = await claimRoot(ledger);
console.log(`\n  ${dim('── what anyone can compute, without decrypting anything ──')}`);
console.log(`  burns counted     ${String(supply.claims).padStart(3)}`);
console.log(`  destroyed         ${units(supply.burned, 6).padStart(20)} ${dim(asset.symbol + ' on solana')}`);
console.log(`  issued            ${gold(units(supply.issued, 6).padStart(20))} ${dim('on zcash')}`);
console.log(`  records refused   ${red(String(ledger.rejected).padStart(3))}`);
console.log(`  claim root        ${gold(root.root)}`);

const target = ledger.order[0];
const p = await prove(ledger, target.burnRef);
const leaf = await H(TAG.LEAF, unhex(target.burnRef), unhex(target.cmx), le(target.entitled, 8));
console.log(`  inclusion proof   ${(await verifyProof(leaf, p, root.merkle)) ? green('verified') : red('failed')} ${dim(`${p.path.length} hashes for 1 claim of ${p.of}`)}`);

console.log(`\n  ${dim('what is private: who holds what, and every amount in circulation.')}`);
console.log(`  ${dim('what is public: that these burns happened, and what they entitle.')}\n`);
