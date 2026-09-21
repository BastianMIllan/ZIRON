// Transparent Zcash addresses.
//
// A t1 address is Base58Check over two version bytes and a 20-byte hash160.
// Zcash uses two-byte prefixes where Bitcoin uses one, which is the only real
// difference: t1 (P2PKH, mainnet) is 0x1C 0xB8, t3 (P2SH, mainnet) is 0x1C
// 0xBD, and testnet uses 0x1D 0x25 / 0x1C 0xBA.
//
// This exists because the transparent claim credits an address rather than a
// shielded note, so the record carries a hash160 and the burn memo carries the
// address a human can read and check.

import { b58, unb58 } from './util.js';

export const PREFIX = {
  main: { p2pkh: [0x1c, 0xb8], p2sh: [0x1c, 0xbd] },
  test: { p2pkh: [0x1d, 0x25], p2sh: [0x1c, 0xba] },
};

/** Double SHA-256, which is what Base58Check checksums with. */
async function sha256d(bytes) {
  const once = await crypto.subtle.digest('SHA-256', bytes);
  const twice = await crypto.subtle.digest('SHA-256', once);
  return new Uint8Array(twice);
}

/** Encode version bytes + payload as Base58Check. */
export async function base58check(version, payload) {
  const body = new Uint8Array(version.length + payload.length);
  body.set(version, 0);
  body.set(payload, version.length);
  const sum = (await sha256d(body)).subarray(0, 4);
  const full = new Uint8Array(body.length + 4);
  full.set(body, 0);
  full.set(sum, body.length);
  return b58(full);
}

/**
 * Decode a Base58Check string, verifying the checksum.
 * Returns { version, payload } or throws — a bad checksum is a typo, and
 * crediting a typo is how somebody loses an asset to an address nobody holds.
 */
export async function unbase58check(text, versionLength = 2) {
  let raw;
  try {
    raw = unb58(String(text).trim());
  } catch {
    throw new Error('That is not a Base58 string.');
  }
  if (raw.length < versionLength + 4 + 1) throw new Error('That address is too short.');

  const body = raw.subarray(0, raw.length - 4);
  const given = raw.subarray(raw.length - 4);
  const want = (await sha256d(body)).subarray(0, 4);
  if (!given.every((b, i) => b === want[i])) throw new Error('That address has a bad checksum — check it for a typo.');

  return { version: body.subarray(0, versionLength), payload: body.subarray(versionLength) };
}

/** A t-address to the 20-byte hash160 a record carries. */
export async function taddrToHash160(address, network = 'main') {
  const { version, payload } = await unbase58check(address, 2);
  const want = PREFIX[network]?.p2pkh;
  if (!want) throw new Error(`Unknown network ${network}.`);
  if (version[0] !== want[0] || version[1] !== want[1]) {
    const isP2sh = PREFIX[network].p2sh[0] === version[0] && PREFIX[network].p2sh[1] === version[1];
    throw new Error(isP2sh
      ? 'That is a t3 (script) address. A claim must be credited to a t1 address you hold the key for.'
      : `That is not a ${network === 'main' ? 'mainnet' : 'testnet'} t1 address.`);
  }
  if (payload.length !== 20) throw new Error('A t-address carries a 20-byte hash.');
  return payload;
}

/** The 20-byte hash160 back to a t-address, for display. */
export const hash160ToTaddr = (hash160, network = 'main') =>
  base58check(PREFIX[network].p2pkh, hash160);

/** The scriptPubKey that pays a hash160: OP_DUP OP_HASH160 <20> OP_EQUALVERIFY OP_CHECKSIG. */
export function p2pkhScript(hash160) {
  const s = new Uint8Array(25);
  s[0] = 0x76; s[1] = 0xa9; s[2] = 0x14;
  s.set(hash160, 3);
  s[23] = 0x88; s[24] = 0xac;
  return s;
}

/** A null-data output's script: OP_RETURN PUSH(len) <data>. */
export function nullDataScript(data) {
  if (data.length > 80) throw new Error(`${data.length} bytes exceeds the 80-byte data-carrier budget`);
  const s = new Uint8Array(2 + data.length);
  s[0] = 0x6a;            // OP_RETURN
  s[1] = data.length;     // direct push, valid for 1..75
  s.set(data, 2);
  return s;
}
