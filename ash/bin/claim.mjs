#!/usr/bin/env node
// The claim path, in the only order R16 allows.
//
//   ziron prepare --asset <id> --spending-key <hex> --nullifier <hex> [--value N]
//   ziron finish  --asset <id> --burn-ref <hex>
//
// Why two commands. A CLAIM is accepted only when its note commitment is the
// one the burn memo named (R16), and a commitment is a function of rho, which
// is the nullifier of the note spent alongside it. So the commitment has to
// exist before the burn does, and the note that funds the claim has to be
// decided before the burn does too.
//
//   1. prepare   reserve a funding note, compute its nullifier, and get back
//                the commitment plus the exact Solana memo to attach
//   2. burn      on Solana, with that memo
//   3. finish    emit the 62-byte CLAIM record for the transaction that spends
//                the reserved note and creates the committed output
//
// What this does NOT do is broadcast. No browser-reachable Zcash wallet can
// sign a transaction carrying an OP_RETURN alongside a shielded output, so the
// last step is a node operation. This prints exactly what has to go in it.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Ironwood } from '../src/ironwood.js';
import { encode, OP } from '../src/envelope.js';
import { burnMemo } from '../src/solana.js';
import { encodeCarrier, padMemo, beneficiary } from '../src/memo.js';
import { hex, unhex } from '../src/util.js';

const args = process.argv.slice(2);
const cmd = args[0];
const flag = (name, fallback = null) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};

const C = process.stdout.isTTY !== false;
const gold = (s) => (C ? `\x1b[38;5;214m${s}\x1b[0m` : s);
const dim = (s) => (C ? `\x1b[2m${s}\x1b[0m` : s);
const red = (s) => (C ? `\x1b[31m${s}\x1b[0m` : s);

const STORE = fileURLToPath(new URL('../../.ziron/', import.meta.url));

const need = (v, what) => {
  if (!v) { console.error(red(`\n  missing ${what}\n`)); process.exit(1); }
  return v;
};
const isHex = (v, bytes, what) => {
  if (!new RegExp(`^[0-9a-fA-F]{${bytes * 2}}$`).test(v ?? '')) {
    console.error(red(`\n  ${what} must be ${bytes} bytes of hex\n`));
    process.exit(1);
  }
  return v.toLowerCase();
};

async function prepare() {
  const assetId = isHex(need(flag('--asset'), '--asset <asset_id>'), 8, 'asset_id');
  const spendingKey = isHex(need(flag('--spending-key'), '--spending-key <hex>'), 32, 'spending key');
  // The nullifier of the note this claim will spend. It is what ties the
  // commitment to one specific note, and why that note must be reserved.
  const nullifier = isHex(need(flag('--nullifier'), '--nullifier <hex>'), 32, 'nullifier');
  const value = BigInt(flag('--value', '5460'));
  const amount = BigInt(need(flag('--amount'), '--amount <asset base units>'));

  const iw = await Ironwood.start();
  let fvk, recipient, rho, rseed, cmx;
  try {
    ({ fvk } = await iw.derive(spendingKey));
    recipient = await iw.address(fvk);
    rho = await iw.rho(nullifier);
    rseed = await iw.rseed(rho);
    cmx = await iw.cmx({ recipient, value, rho, rseed });
  } finally {
    // It is a child process. Leave it running and node never exits.
    iw.stop();
  }

  // The carrier memo the claim's output will carry. Built now so that nothing
  // about the note can change between here and the burn.
  const carrier = padMemo(encodeCarrier({
    assetId: unhex(assetId),
    amount,
    prev: null,
    plan: [{ bene: await beneficiary(recipient), amount }],
  }));

  const memo = burnMemo(assetId, cmx);
  const reservation = {
    assetId, recipient, fvk, nullifier, rho, rseed, cmx,
    value: String(value), amount: String(amount),
    carrier: hex(carrier),
    memo,
    preparedAt: new Date().toISOString(),
  };

  await mkdir(STORE, { recursive: true });
  const path = STORE + `claim-${cmx.slice(0, 16)}.json`;
  await writeFile(path, JSON.stringify(reservation, null, 2));

  console.log(gold('\n  $ZIRON — claim prepared\n'));
  console.log(`  asset        ${assetId}`);
  console.log(`  commitment   ${gold(cmx)}`);
  console.log(`  funds from   note with nullifier ${dim(nullifier.slice(0, 24) + '…')}`);
  console.log(`  saved to     ${dim(path)}`);
  console.log(gold('\n  Attach this memo to your Solana burn:\n'));
  console.log(`      ${memo}\n`);
  console.log(dim('  Reserve that funding note until the claim lands. Spending it elsewhere'));
  console.log(dim('  changes the commitment, and the burn can then be claimed by nobody.\n'));
}

async function finish() {
  const cmxPrefix = need(flag('--commitment'), '--commitment <first 16 hex of cmx>').toLowerCase().slice(0, 16);
  const burnRef = isHex(need(flag('--burn-ref'), '--burn-ref <hex>'), 16, 'burn_ref');

  const path = STORE + `claim-${cmxPrefix}.json`;
  let r;
  try {
    r = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    console.error(red(`\n  no prepared claim at ${path}`));
    console.error(dim('  run `prepare` first, and pass the first 16 hex of its commitment\n'));
    process.exit(1);
  }

  const record = encode({
    op: OP.CLAIM,
    assetId: unhex(r.assetId),
    burnRef: unhex(burnRef),
    cmx: unhex(r.cmx),
  });

  console.log(gold('\n  $ZIRON — the CLAIM record\n'));
  console.log(`  ${record.length} bytes, for one OP_RETURN output:\n`);
  console.log(`      ${gold(hex(record))}\n`);
  console.log('  The same transaction must also:');
  console.log(`    - spend the note whose nullifier is ${dim(r.nullifier.slice(0, 24) + '…')}`);
  console.log(`    - create an Ironwood output to ${dim(r.recipient.slice(0, 24) + '…')}`);
  console.log(`      of ${r.value} zatoshi, with rseed ${dim(r.rseed.slice(0, 16) + '…')},`);
  console.log(`      carrying the 512-byte memo saved in ${dim(path)}`);
  console.log(`    - so that its commitment is ${gold(r.cmx.slice(0, 32) + '…')}\n`);
  console.log(dim('  Any other output commitment is refused at R16, because it is not the'));
  console.log(dim('  one the burn named.\n'));
}

const usage = () => {
  console.log(gold('\n  $ZIRON claim\n'));
  console.log('  prepare  --asset <id> --spending-key <hex> --nullifier <hex> --amount <n> [--value 5460]');
  console.log('  finish   --commitment <16 hex> --burn-ref <hex>\n');
  console.log(dim('  prepare before you burn: the burn memo has to name the commitment.\n'));
};

const run = { prepare, finish }[cmd];
if (!run) { usage(); process.exit(cmd ? 1 : 0); }
run().catch((e) => { console.error(red('\n  ' + e.message + '\n')); process.exit(1); });
