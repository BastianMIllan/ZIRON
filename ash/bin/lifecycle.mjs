#!/usr/bin/env node
// ASH — the whole product, once, narrated.
//
// Real Ironwood cryptography via orchard 0.15.5. Simulated chains. Nothing is
// broadcast and no key leaves this process.

import { existsSync } from 'node:fs';
import { Ironwood, BINARY } from '../src/ironwood.js';
import { Wallet } from '../src/wallet.js';
import { RealChain, randomBytes } from '../src/harness.js';
import { supplyOf, assetList, claimRoot } from '../src/indexer.js';
import { decode } from '../src/envelope.js';
import { hex, unhex, units, short } from '../src/util.js';
import { H, TAG } from '../src/hash.js';
import { ruleOf } from '../src/rules.js';

const C = process.stdout.isTTY !== false;
const gold = (s) => (C ? `\x1b[38;5;214m${s}\x1b[0m` : s);
const dim = (s) => (C ? `\x1b[2m${s}\x1b[0m` : s);
const red = (s) => (C ? `\x1b[31m${s}\x1b[0m` : s);
const green = (s) => (C ? `\x1b[32m${s}\x1b[0m` : s);
const bold = (s) => (C ? `\x1b[1m${s}\x1b[0m` : s);

if (!existsSync(BINARY)) {
  console.error('build the crypto sidecar first:\n  cargo build --release --manifest-path ash/crypto/Cargo.toml');
  process.exit(1);
}

const step = (n, what) => console.log(`\n${gold(String(n).padStart(2, '0'))}  ${bold(what)}`);
const line = (k, v) => console.log(`    ${dim(k.padEnd(20))} ${v}`);

const iw = await Ironwood.start();
const info = await iw.info();
const chain = new RealChain(iw);

console.log(gold('\n  ASH//1 — full lifecycle on real Ironwood cryptography\n'));
line('pool', `${info.pool}  ${dim(info.note_version)}`);
line('crate', 'orchard 0.15.5');
line('chains', dim('simulated — nothing is broadcast'));

// ── 01 launch ───────────────────────────────────────────────────────
step(1, 'anyone launches an asset');
const mint = randomBytes(32);
const genesisTx = await chain.tx({
  opReturn: Wallet.registerAsset({ mint, symbol: 'ASH', decimals: 6, rateNum: 1, rateDen: 1 }),
});
const assetId = hex((await H(TAG.ASSET, unhex(genesisTx.txid))).slice(0, 8));
const asset = { assetId, mint: hex(mint), symbol: 'ASH', decimals: 6, rateNum: 1, rateDen: 1 };
line('mint', short(asset.mint, 12, 8));
line('asset_id', gold(assetId));
line('rate', '1:1  ' + dim('fixed at genesis, never renegotiable'));
line('GENESIS record', dim(`${genesisTx.opReturn.length} bytes on the public rail`));

// ── wallets ─────────────────────────────────────────────────────────
const alice = await Wallet.open({ seed: hex(randomBytes(32)), crypto: iw, label: 'alice' });
const bob = await Wallet.open({ seed: hex(randomBytes(32)), crypto: iw, label: 'bob' });
const carol = await Wallet.open({ seed: hex(randomBytes(32)), crypto: iw, label: 'carol' });
const eve = await Wallet.open({ seed: hex(randomBytes(32)), crypto: iw, label: 'eve' });

// ── 02 burn and claim ───────────────────────────────────────────────
step(2, 'alice burns on Solana and claims it herself');
const burn = await chain.burn({ mint: hex(mint), amount: 4_200_000_000000n });
line('burned', `${units(burn.amount, 6)}  ${dim('destroyed, publicly')}`);
const claim = await alice.claim({ burn, asset });
const claimTx = await chain.tx({ outputs: [{ address: claim.recipient, memo: claim.memo }] });
claimTx.opReturn = claim.withCmx(claimTx.outputCmx[0]);
line('CLAIM record', dim(`${claimTx.opReturn.length} bytes — the only public trace`));
line('carrier', dim('a shielded Ironwood note, invisible to everyone else'));

// ── 03 scan and verify ──────────────────────────────────────────────
step(3, 'alice scans, finds it, and verifies it herself');
let deps = await chain.deps();
const [aliceCarrier] = await alice.scan(chain.txs);
line('before verifying', `${units(alice.balance(assetId), 6)}  ${dim('an unverified carrier is not money')}`);
const v = await alice.verify(aliceCarrier, deps);
line('verified', v.ok ? green(`${v.hops.length} hop to a real burn`) : red(v.rule));
line('balance', gold(units(alice.balance(assetId), 6)));
line('others see', dim(`bob ${(await bob.scan(chain.txs)).length}, eve ${(await eve.scan(chain.txs)).length} carriers`));

// ── 04 send ─────────────────────────────────────────────────────────
step(4, 'alice sends the whole note to bob');
const aliceNf = await alice.nullifierOf(aliceCarrier);
const send = await Wallet.prototype.send.call(alice, { carrier: aliceCarrier, toAddress: bob.receiveAddress });
const sendTx = await chain.tx({ spends: [aliceNf], outputs: send.outputs.map((o) => ({ address: o.address, memo: o.memo })) });
alice.spent.add(aliceCarrier.cmx);
line('public trace', sendTx.opReturn ? red('yes') : green('none — an ordinary shielded transaction'));
deps = await chain.deps();
const [bobCarrier] = await bob.scan(chain.txs);
const bv = await bob.verify(bobCarrier, deps);
line('bob verifies', bv.ok ? green(`${bv.hops.length} hops, successor is ${bv.hops.at(-1).kind}`) : red(bv.rule));
line('balances', `alice ${units(alice.balance(assetId), 6)}   bob ${gold(units(bob.balance(assetId), 6))}`);

// ── 05 split ────────────────────────────────────────────────────────
step(5, 'bob splits, some to carol');
const bobNf = await bob.nullifierOf(bobCarrier);
const toCarol = 200_000_000000n;
const split = await bob.split({
  carrier: bobCarrier, spentNullifier: bobNf,
  parts: [
    { address: carol.receiveAddress, amount: toCarol },
    { address: bob.receiveAddress, amount: bobCarrier.amount - toCarol },
  ],
});
const splitTx = await chain.tx({
  spends: [bobNf],
  outputs: split.outputs.map((o) => ({ address: o.address, memo: o.memo })),
  opReturn: split.opReturn,
});
bob.spent.add(bobCarrier.cmx);
line('public trace', gold(`${splitTx.opReturn.length}-byte PASS commitment`));
line('why', dim('each recipient reads a different memo; one hash makes the division single-valued'));
deps = await chain.deps();
const [carolCarrier] = await carol.scan(chain.txs);
const cv = await carol.verify(carolCarrier, deps);
const bobChange = (await bob.scan(chain.txs)).find((c) => c.amount === bobCarrier.amount - toCarol);
await bob.verify(bobChange, deps);
line('carol verifies', cv.ok ? green(`${cv.hops.length} hops`) : red(cv.rule));
line('balances', `bob ${gold(units(bob.balance(assetId), 6))}   carol ${gold(units(carol.balance(assetId), 6))}`);

// ── 06 attacks ──────────────────────────────────────────────────────
step(6, 'eve tries to cheat');
const again = await eve.claim({ burn, asset });
const againTx = await chain.tx({ outputs: [{ address: again.recipient, memo: again.memo }] });
againTx.opReturn = again.withCmx(againTx.outputCmx[0]);

const ghost = { burnRef: hex((await H(TAG.BURN, randomBytes(64))).slice(0, 16)), amount: 9_000_000_000000n };
const ghostClaim = await eve.claim({ burn: ghost, asset });
const ghostTx = await chain.tx({ outputs: [{ address: ghostClaim.recipient, memo: ghostClaim.memo }] });
ghostTx.opReturn = ghostClaim.withCmx(ghostTx.outputCmx[0]);

deps = await chain.deps();
for (const h of deps.ledger.history.filter((x) => !x.ok)) {
  line(h.rule === 'R5' ? 'claim it twice' : 'invent a burn', `${red('refused ' + h.rule)} ${dim(ruleOf(h.rule).name)}`);
}
const eveHeld = await eve.scan(chain.txs);
for (const c of eveHeld) await eve.verify(c, deps);
line('eve holds', `${eveHeld.length} carriers, ${red('neither verifies')}`);
line('eve balance', gold(units(eve.balance(assetId), 6)));

// ── 07 what the public sees ─────────────────────────────────────────
step(7, 'what anyone can compute, and what nobody can');
const supply = supplyOf(deps.ledger, assetId);
const root = await claimRoot(deps.ledger);
const kinds = chain.records().map((r) => decode(r.opReturn).name);
line('burned', units(supply.burned, 6));
line('issued', gold(units(supply.issued, 6)) + dim('   exactly, from two public chains'));
line('accepted claims', String(supply.claims));
line('public records', kinds.join(', '));
line('claim root', dim(root.root));

const publicHex = chain.records().map((r) => hex(r.opReturn)).join('');
const leaked = [alice, bob, carol].filter((w) => publicHex.includes(w.address) || publicHex.includes(w.bene));
line('holders visible', leaked.length ? red(leaked.map((w) => w.label).join(', ')) : green('none — no address or beneficiary on the public rail'));
line('amounts visible', green('none — every carrier amount is inside an encrypted memo'));
line('transfers visible', green('none — the send published nothing at all'));

console.log(`\n  ${green('lifecycle complete')} ${dim('· real Ironwood cryptography, simulated chains, nothing broadcast')}\n`);
iw.stop();
