#!/usr/bin/env node
// Publish a transparent claim on Zcash.
//
//   claim-t --asset <id> --burn-ref <hex> --to <t1…> [--utxo <txid:vout>] [--broadcast]
//
// Builds the 50-byte CLAIM_T record, wraps it in a v5 transaction that carries
// one OP_RETURN, signs it, and — only when asked — sends it.
//
// It does NOT broadcast by default. This spends real coins and a claim is a
// public, permanent statement about someone's burn, so sending takes an
// explicit --broadcast and prints the fee first.
//
// The consensus branch id is read from the node on every run. It is baked into
// the v5 header and into the sighash personalization, so a stale one produces
// a transaction every node rejects. Nothing here hardcodes it.

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { encode, OP } from '../src/envelope.js';
import { taddrToHash160 } from '../src/taddr.js';
import { hex, unhex } from '../src/util.js';
import {
  TransparentKey, buildClaimTx, verifyTx, branchIdFromHex, decodeAddress,
} from '../src/zsign.js';
import { ZcashNode } from '../../node/zcash.js';

const args = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const has = (name) => args.includes(name);

const C = process.stdout.isTTY !== false;
const gold = (s) => (C ? `\x1b[38;5;214m${s}\x1b[0m` : s);
const dim = (s) => (C ? `\x1b[2m${s}\x1b[0m` : s);
const red = (s) => (C ? `\x1b[31m${s}\x1b[0m` : s);
const green = (s) => (C ? `\x1b[32m${s}\x1b[0m` : s);

const KEYFILE = fileURLToPath(new URL('../../.ziron/relay-key.json', import.meta.url));

const die = (msg) => { console.error(red(`\n  ${msg}\n`)); process.exit(1); };
const isHex = (v, bytes, what) => {
  if (!new RegExp(`^[0-9a-fA-F]{${bytes * 2}}$`).test(v ?? '')) die(`${what} must be ${bytes} bytes of hex`);
  return v.toLowerCase();
};

/** The relay key, from the environment or the local keyfile. Never from argv. */
async function loadKey() {
  if (process.env.ZCASH_RELAY_WIF) return TransparentKey.fromWIF(process.env.ZCASH_RELAY_WIF);
  try {
    const { wif } = JSON.parse(await readFile(KEYFILE, 'utf8'));
    return TransparentKey.fromWIF(wif);
  } catch {
    die('no relay key. Set ZCASH_RELAY_WIF, or keep .ziron/relay-key.json in place.');
  }
  return null;
}

async function main() {
  const assetId = isHex(flag('--asset') ?? die('--asset <asset_id> is required'), 8, 'asset_id');
  const burnRef = isHex(flag('--burn-ref') ?? die('--burn-ref <hex> is required'), 16, 'burn_ref');
  const to = flag('--to') ?? die('--to <t1 address> is required');

  // Decode before anything else: a claim credits whoever this names, and a
  // malformed address credits nobody, permanently.
  let recipientHash;
  try {
    recipientHash = await taddrToHash160(to);
    decodeAddress(to);
  } catch (e) {
    die(`--to is not usable: ${e.message}`);
  }

  const key = await loadKey();
  const node = new ZcashNode(process.env.ZCASH_RPC ?? 'https://zcash-mainnet.gateway.tatum.io', {
    key: process.env.ZCASH_RPC_KEY ?? null,
  });

  const { tip, chain, branchId } = await node.chain();
  if (chain !== 'main' && key.network === 'main') {
    die(`the key is a mainnet key but the node is on ${chain}`);
  }

  // Which coin to spend. Named explicitly, or read from the keyfile's seed.
  const utxoArg = flag('--utxo');
  let utxo;
  if (utxoArg) {
    const [txid, voutText] = String(utxoArg).split(':');
    const vout = Number(voutText);
    if (!/^[0-9a-f]{64}$/i.test(txid ?? '') || !Number.isInteger(vout)) die('--utxo must be <txid>:<vout>');
    const tx = await node.transaction(txid);
    const out = tx?.vout?.[vout];
    if (!out) die(`${txid}:${vout} is not an output of that transaction`);
    const addrs = out.scriptPubKey?.addresses ?? [];
    if (!addrs.includes(key.address)) die(`${txid}:${vout} pays ${addrs.join(',') || 'nobody we know'}, not ${key.address}`);
    // Zebra omits `confirmations` for a mempool transaction and reports
    // in_active_chain: false. Spending an unmined coin builds a transaction
    // that cannot be mined until its parent is, so refuse on either signal.
    const mined = tx.in_active_chain === true || (tx.confirmations ?? 0) >= 1;
    if (!mined) die('that output is still in the mempool - wait for it to be mined');
    utxo = {
      txid, vout,
      value: BigInt(out.valueZat ?? Math.round(Number(out.value) * 1e8)),
      scriptPubKey: out.scriptPubKey.hex,
    };
  } else {
    die('--utxo <txid>:<vout> is required (hosted nodes do not serve an address index)');
  }

  const record = encode({
    op: OP.CLAIM_T,
    assetId: unhex(assetId),
    burnRef: unhex(burnRef),
    recipient: recipientHash,
  });

  const built = buildClaimTx({
    key,
    utxos: [utxo],
    payload: record,
    branchId: branchIdFromHex(branchId),
    // Short, so a transaction signed under this branch expires rather than
    // straddling a network upgrade.
    expiryHeight: tip + 20,
  });

  // Check our own signatures before handing it to a node. Turns "rejected" into
  // a local failure with a stack trace.
  if (!verifyTx(built.tx, built.scriptSigs, [key.publicKey])) die('the transaction failed its own signature check — refusing to broadcast');

  console.log(gold('\n  $ZIRON — transparent claim\n'));
  console.log(`  asset        ${assetId}`);
  console.log(`  burn         ${burnRef}`);
  console.log(`  credits      ${to}`);
  console.log(`  record       ${dim(hex(record))} ${dim(`(${record.length} B)`)}`);
  console.log();
  console.log(`  chain        ${chain}, tip ${tip.toLocaleString('en-US')}, branch ${branchId}`);
  console.log(`  spends       ${utxo.txid.slice(0, 16)}…:${utxo.vout}  ${utxo.value} zat`);
  console.log(`  fee          ${gold(String(built.fee))} zat`);
  console.log(`  change       ${built.change} zat`);
  console.log(`  size         ${built.hex.length / 2} bytes`);
  console.log(`  txid         ${gold(built.txid)}`);

  if (!has('--broadcast')) {
    console.log(dim('\n  Not sent. Re-run with --broadcast to publish it.\n'));
    console.log(dim('  raw:'));
    console.log(dim('  ' + built.hex + '\n'));
    return;
  }

  console.log(dim('\n  broadcasting…'));
  const res = await node.send(built.hex);
  if (res.already) {
    console.log(green(`  already on the network — ${res.detail}\n`));
  } else {
    console.log(green(`  sent: ${res.txid}\n`));
  }
  if (built.change > 0n) {
    // Outputs are [OP_RETURN, change]: there is no recipient output, because
    // the ledger credits the address named in the record, not one the
    // transaction pays. So the change is always the last output.
    const changeVout = built.tx.outputs.length - 1;
    console.log(dim(`  change: ${built.txid}:${changeVout} holds ${built.change} zat`));
    console.log(dim('  Pass that as --utxo for the next claim, once it confirms.'));
  } else {
    console.log(dim('  No change left - this coin is spent. Refund the relay before the next claim.'));
  }
}

main().catch((e) => die(e.message));
