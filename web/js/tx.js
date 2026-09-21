// Solana transaction bytes, by hand.
//
// We need exactly four things — a v0 message, burnChecked, a memo, and a
// compute-budget hint. @solana/web3.js is 280-350 KB to provide them, against
// an explore bundle currently measured in tens of kilobytes. So we encode them
// here, and test the bytes against known vectors rather than trusting that
// this file is right.
//
// Nothing in this module signs. It produces an unsigned transaction with
// zero-filled signature slots; the wallet fills them in.

import { unb58, b58 } from '../../ash/src/util.js';

export const SPL_TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
export const MEMO = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
export const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111';

/** Solana's compact-u16: 7 bits per byte, high bit continues. */
export function compactU16(n) {
  const out = [];
  for (;;) {
    const b = n & 0x7f;
    n >>= 7;
    if (!n) { out.push(b); break; }
    out.push(b | 0x80);
  }
  return out;
}

/**
 * burnChecked, not burn.
 *
 * Discriminator 15 rather than 8. It costs one extra byte for the decimals and
 * buys two things: the program rejects a decimals mismatch, so a wrong-scale
 * amount fails on chain instead of destroying a thousand times too much, and
 * the wallet's signing UI can show the human what they are burning.
 */
export function burnCheckedData(amount, decimals) {
  const d = new Uint8Array(10);
  d[0] = 15;
  new DataView(d.buffer).setBigUint64(1, BigInt(amount), true);
  d[9] = decimals;
  return d;
}

/** Burn from one token account. Accounts: source (w), mint (w), owner (signer). */
export function burnChecked({ tokenAccount, mint, owner, amount, decimals, programId = SPL_TOKEN }) {
  return {
    programId,
    keys: [
      { pubkey: tokenAccount, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: true, isWritable: false },
    ],
    data: burnCheckedData(amount, decimals),
  };
}

/** An SPL memo, signed by the owner so a watcher can attribute it. */
export function memo(text, signer) {
  return {
    programId: MEMO,
    keys: signer ? [{ pubkey: signer, isSigner: true, isWritable: false }] : [],
    data: new TextEncoder().encode(text),
  };
}

export function computeUnitLimit(units) {
  const d = new Uint8Array(5);
  d[0] = 2;
  new DataView(d.buffer).setUint32(1, units, true);
  return { programId: COMPUTE_BUDGET, keys: [], data: d };
}

export function computeUnitPrice(microLamports) {
  const d = new Uint8Array(9);
  d[0] = 3;
  new DataView(d.buffer).setBigUint64(1, BigInt(microLamports), true);
  return { programId: COMPUTE_BUDGET, keys: [], data: d };
}

/**
 * Compile a v0 message and wrap it in a transaction with empty signatures.
 *
 * Account ordering is the part that must not be improvised. Keys are collected
 * in FIRST-APPEARANCE order — fee payer, then for each instruction its program
 * id and then its account metas — and are then grouped by rank with that order
 * preserved inside each group. Sorting them, even lexicographically because it
 * looks tidier, yields a transaction of exactly the right length that
 * authorises the wrong accounts. This mirrors web3.js CompiledKeys.
 */
export function compileV0({ feePayer, instructions, recentBlockhash }) {
  const meta = new Map();
  const touch = (k, signer, writable) => {
    const e = meta.get(k) ?? { signer: false, writable: false };
    e.signer = e.signer || signer;
    e.writable = e.writable || writable;
    meta.set(k, e);
  };

  touch(feePayer, true, true);
  for (const ix of instructions) {
    touch(ix.programId, false, false);      // program id before its own keys
    for (const a of ix.keys) touch(a.pubkey, a.isSigner, a.isWritable);
  }

  const entries = [...meta.entries()];
  const pick = (f) => entries.filter(([, m]) => f(m)).map(([k]) => k);
  const writableSigners = pick((m) => m.signer && m.writable);
  const readonlySigners = pick((m) => m.signer && !m.writable);
  const writableOthers = pick((m) => !m.signer && m.writable);
  const readonlyOthers = pick((m) => !m.signer && !m.writable);

  const keys = [...writableSigners, ...readonlySigners, ...writableOthers, ...readonlyOthers];
  if (keys[0] !== feePayer) throw new Error('The fee payer must be the first writable signer.');

  const index = new Map(keys.map((k, i) => [k, i]));
  const numSigners = writableSigners.length + readonlySigners.length;

  const out = [];
  out.push(0x80);                            // v0
  out.push(numSigners, readonlySigners.length, readonlyOthers.length);
  out.push(...compactU16(keys.length));
  for (const k of keys) out.push(...unb58(k));
  out.push(...unb58(recentBlockhash));

  out.push(...compactU16(instructions.length));
  for (const ix of instructions) {
    out.push(index.get(ix.programId));
    out.push(...compactU16(ix.keys.length));
    for (const a of ix.keys) out.push(index.get(a.pubkey));
    out.push(...compactU16(ix.data.length));
    out.push(...ix.data);
  }

  // Address table lookups. We use none, but a v0 message without this count is
  // malformed and the node rejects it.
  out.push(...compactU16(0));

  const message = new Uint8Array(out);

  // The wire transaction: a compact-u16 count of signatures, that many 64-byte
  // slots left as zeroes for the wallet, then the message.
  const header = compactU16(numSigners);
  const tx = new Uint8Array(header.length + numSigners * 64 + message.length);
  tx.set(header, 0);
  tx.set(message, header.length + numSigners * 64);

  return { message, tx, keys, numSigners };
}

/** Base64, for the JSON-RPC encodings that want it. */
export function toBase64(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

/** A signature as the chain and explorers write it. */
export const signatureToBase58 = (bytes) => b58(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
