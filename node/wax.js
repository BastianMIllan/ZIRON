#!/usr/bin/env node
// WAX — reference verifier.
//
//   node node/wax.js rebuild     replay both chains from zero, print the root
//   node node/wax.js rules       print the rule table
//   node node/wax.js hexdump     encode one of each opcode and show the bytes
//
// The browser terminal imports the same three modules. If this prints a
// different root than the interface does, one of them is lying and you should
// believe neither.

import { bootstrapChain } from '../web/core/sim.js';
import { rebuild, stateRoot, prove, verifyProof, leafFor } from '../web/core/indexer.js';
import { RULES, ruleOf } from '../web/core/rules.js';
import { encode, decode, OP } from '../web/core/codec.js';
import { hex, unhex, units, short } from '../web/core/util.js';
import { H, TAG } from '../web/core/hash.js';

const cmd = process.argv[2] ?? 'rebuild';
const dim = (s) => `\x1b[2m${s}\x1b[0m`;
const gold = (s) => `\x1b[38;5;214m${s}\x1b[0m`;
const red = (s) => `\x1b[31m${s}\x1b[0m`;
const green = (s) => `\x1b[32m${s}\x1b[0m`;

if (cmd === 'rules') {
  for (const r of Object.values(RULES)) {
    console.log(`${gold(r.code.padEnd(4))} ${r.name.padEnd(9)} ${r.short}`);
    console.log(dim('     ' + r.why) + '\n');
  }
  process.exit(0);
}

if (cmd === 'hexdump') {
  const samples = [
    ['SEAL ', encode({ op: OP.SEAL, burnRef: new Uint8Array(16).fill(0x5a), slot: 441903118, amount: 69_000_000000n })],
    ['PASS ', encode({ op: OP.PASS, amounts: [1_000000n, 68_999_000000n] })],
    ['SNUFF', encode({ op: OP.SNUFF })],
    ['ROOT ', encode({ op: OP.ROOT, height: 3512470, count: 12, root: new Uint8Array(32).fill(0xa7) })],
  ];
  for (const [name, bytes] of samples) {
    console.log(`${gold(name)} ${String(bytes.length).padStart(3)} bytes  ${hex(bytes)}`);
  }
  process.exit(0);
}

const chain = await bootstrapChain();
const state = await rebuild(chain.dataset());
const root = await stateRoot(state);

console.log(gold('\n  WAX1 — rebuilt from public data on both chains\n'));
console.log(`  asset            ${state.asset.symbol}  mint ${short(chain.asset.mintB58, 8, 8)}  ${state.asset.decimals} decimals`);
console.log(`  solana burns     ${units(state.burned, 6).padStart(22)}   ${chain.burns.length} rooted`);
console.log(`  sealed on zcash  ${units(state.sealed, 6).padStart(22)}`);
console.log(`  destroyed        ${units(state.snuffed, 6).padStart(22)}`);
console.log(`  live supply      ${gold(units(state.supply, 6).padStart(22))}   ${state.seals.size} seals`);

const unclaimed = state.burned - state.sealed;
console.log(`  unclaimed burns  ${units(unclaimed, 6).padStart(22)}`);
const invariant = state.sealed - state.snuffed === state.supply && state.sealed + unclaimed === state.burned;
console.log(`\n  ${invariant ? green('INVARIANT HOLDS') : red('INVARIANT BROKEN')}   sealed − snuffed = supply,  sealed + unclaimed = burned`);

console.log(`\n  records offered  ${state.history.length}`);
console.log(`  accepted         ${green(String(state.accepted))}`);
console.log(`  refused          ${red(String(state.rejected))}`);
for (const h of state.history.filter((x) => !x.ok)) {
  const r = ruleOf(h.rule);
  console.log(`    ${red(h.rule.padEnd(4))} ${r.name.padEnd(9)} ${dim(short(h.txid, 10, 6))}  ${h.detail}`);
}

console.log(`\n  state root       ${gold(root.root)}`);
console.log(`  merkle           ${dim(root.merkle)}  over ${root.leaves} leaves`);

// prove one seal against the checkpoint
const first = [...state.seals.keys()].sort()[0];
const p = await prove(state, first);
const s = state.seals.get(first);
const leaf = await leafFor(state, first);
const okProof = await verifyProof(leaf, p, root.merkle);
console.log(`  inclusion proof  ${okProof ? green('verified') : red('failed')}  seal ${s.id}  path ${p.path.length} hashes (log2 of ${p.of})\n`);
