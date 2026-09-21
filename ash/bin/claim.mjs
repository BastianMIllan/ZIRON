#!/usr/bin/env node
// The claim path, in the only order R16 allows.
//
//   prepare  name the note the claim will spend, and get the Solana memo
//   burn     on Solana, with that memo
//   finish   emit the 62-byte CLAIM record for the claiming transaction
//
// Why the note is named in advance. A CLAIM is accepted only when it spends
// the note the burn memo named, so that note has to be chosen before the burn
// is signed.
//
// It names a nullifier rather than the new note's commitment because a
// commitment cannot be known ahead of time: orchard 0.15.5 draws the output's
// rseed inside the transaction builder and offers no way to choose it, so cmx
// does not exist until the bundle is built. A nullifier is a function of a
// note you already hold, so you can compute it now, and it can be revealed
// exactly once — which is what makes it a binding rather than a hint.
//
// What this does not do is broadcast. A claim needs one transaction carrying
// an OP_RETURN alongside a shielded output, and no browser-reachable Zcash
// wallet signs one, so the last step is a node operation. This prints exactly
// what has to go in it.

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
  // The note this claim will spend, for its ZEC. Its nullifier is what the
  // burn memo names, and only its holder can produce one.
  const rho = isHex(need(flag('--note-rho'), '--note-rho <hex>'), 32, 'rho');
  const rseed = isHex(need(flag('--note-rseed'), '--note-rseed <hex>'), 32, 'rseed');
  const noteValue = BigInt(need(flag('--note-value'), '--note-value <zatoshi>'));
  const amount = BigInt(need(flag('--amount'), '--amount <asset base units>'));

  const iw = await Ironwood.start();
  let fvk, recipient, nullifier;
  try {
    ({ fvk } = await iw.derive(spendingKey));
    recipient = await iw.address(fvk);
    nullifier = await iw.nullifierHex(fvk, { recipient, value: noteValue, rho, rseed });
  } finally {
    // It is a child process. Leave it running and node never exits.
    iw.stop();
  }

  // The carrier memo the claim's output will carry, fixed now so nothing about
  // the claim can drift between here and the burn.
  const carrier = padMemo(encodeCarrier({
    assetId: unhex(assetId),
    amount,
    prev: null,
    plan: [{ bene: await beneficiary(recipient), amount }],
  }));

  const memo = burnMemo(assetId, nullifier);
  const reservation = {
    assetId, recipient, fvk, nullifier,
    note: { rho, rseed, value: String(noteValue) },
    amount: String(amount),
    carrier: hex(carrier),
    memo,
    preparedAt: new Date().toISOString(),
  };

  await mkdir(STORE, { recursive: true });
  const path = `${STORE}claim-${nullifier.slice(0, 16)}.json`;
  await writeFile(path, JSON.stringify(reservation, null, 2));

  console.log(gold('\n  $ZIRON — claim prepared\n'));
  console.log(`  asset        ${assetId}`);
  console.log(`  spends note  ${dim(`${noteValue} zatoshi, rho ${rho.slice(0, 16)}…`)}`);
  console.log(`  nullifier    ${gold(nullifier)}`);
  console.log(`  saved to     ${dim(path)}`);
  console.log(gold('\n  Attach this memo to your Solana burn:\n'));
  console.log(`      ${memo}\n`);
  console.log(dim('  Reserve that note until the claim lands. Spend it anywhere else and its'));
  console.log(dim('  nullifier is used up, so the burn can then be claimed by nobody.\n'));
}

async function finish() {
  const key = need(flag('--nullifier'), '--nullifier <first 16 hex>').toLowerCase().slice(0, 16);
  const burnRef = isHex(need(flag('--burn-ref'), '--burn-ref <hex>'), 16, 'burn_ref');

  const path = `${STORE}claim-${key}.json`;
  let r;
  try {
    r = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    console.error(red(`\n  no prepared claim at ${path}`));
    console.error(dim('  run prepare first, and pass the first 16 hex of its nullifier\n'));
    process.exit(1);
  }

  const cmx = flag('--cmx');
  if (!cmx) {
    console.log(gold('\n  $ZIRON — what the claim transaction must do\n'));
    console.log(`  1. spend the note whose nullifier is ${gold(r.nullifier)}`);
    console.log(`  2. create an Ironwood output to ${dim(`${r.recipient.slice(0, 24)}…`)}`);
    console.log(`     carrying the 512-byte memo saved in ${dim(path)}`);
    console.log('  3. carry one OP_RETURN with the CLAIM record\n');
    console.log(dim('  The record needs that output commitment, which only exists once the'));
    console.log(dim('  bundle is built. Pass it back with --cmx <hex> to print the record.\n'));
    return;
  }
  const cmxHex = isHex(cmx, 32, 'cmx');

  const record = encode({
    op: OP.CLAIM,
    assetId: unhex(r.assetId),
    burnRef: unhex(burnRef),
    cmx: unhex(cmxHex),
  });

  console.log(gold('\n  $ZIRON — the CLAIM record\n'));
  console.log(`  ${record.length} bytes, for one OP_RETURN output:\n`);
  console.log(`      ${gold(hex(record))}\n`);
  console.log(`  Valid only in a transaction that spends ${dim(`${r.nullifier.slice(0, 24)}…`)},`);
  console.log(dim('  because that is the note the burn named. Any other spend is refused at R16.\n'));
}

const usage = () => {
  console.log(gold('\n  $ZIRON claim\n'));
  console.log('  prepare  --asset <id> --spending-key <hex> --note-rho <hex> --note-rseed <hex>');
  console.log('           --note-value <zatoshi> --amount <n>');
  console.log('  finish   --nullifier <16 hex> --burn-ref <hex> [--cmx <hex>]\n');
  console.log(dim('  prepare before you burn: the memo has to name the note you will spend.\n'));
};

const run = { prepare, finish }[cmd];
if (!run) { usage(); process.exit(cmd ? 1 : 0); }
run().catch((e) => { console.error(red(`\n  ${e.message}\n`)); process.exit(1); });
