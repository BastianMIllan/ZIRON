// WAX — hashing.
//
// Every hash in the public rail is a BIP-340 tagged hash over SHA-256:
//
//     H_tag(m) = SHA256( SHA256(tag) || SHA256(tag) || m )
//
// Why SHA-256 and not BLAKE2b: the public rail lives in Zcash *transparent*
// script, which is Bitcoin-derived, so tagged SHA-256 is the native idiom and
// costs a verifier nothing but WebCrypto. The shielded rail (Orchard memos) and
// the eventual ZIP-227 issuance path use BLAKE2b with their own personalisation
// strings, as those specs require. Domain separation is never optional here:
// two different structures must never hash the same bytes.

import { cat, ascii, hex } from './util.js';

const subtle = globalThis.crypto.subtle;
const sha256 = async (b) => new Uint8Array(await subtle.digest('SHA-256', b));

const tagCache = new Map();
async function tagPrefix(tag) {
  if (!tagCache.has(tag)) {
    const t = await sha256(ascii(tag));
    tagCache.set(tag, cat(t, t));
  }
  return tagCache.get(tag);
}

export async function H(tag, ...parts) {
  return sha256(cat(await tagPrefix(tag), ...parts));
}
export async function Hhex(tag, ...parts) {
  return hex(await H(tag, ...parts));
}

export const TAG = {
  BURN: 'WAX1/burn',        // burn_ref = H(BURN, solana_signature)[0..16]
  SEAL: 'WAX1/seal',        // seal id  = H(SEAL, txid || vout)
  ONETIME: 'WAX1/onetime',  // one-time output key material
  LEAF: 'WAX1/leaf',        // state leaf
  NODE: 'WAX1/node',        // state tree node
  ROOT: 'WAX1/root',        // state root
};

// base58check, so the addresses this thing prints are real t-addresses and not
// decoration: version 0x1CB8 is Zcash mainnet P2PKH ("t1...").
export async function base58check(versionBytes, payload) {
  const { b58 } = await import('./util.js');
  const body = cat(versionBytes, payload);
  const sum = await sha256(await sha256(body));
  return b58(cat(body, sum.slice(0, 4)));
}
export const T_ADDR_P2PKH = new Uint8Array([0x1c, 0xb8]);
