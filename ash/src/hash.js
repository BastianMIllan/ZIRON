// ASH — hashing.
//
// Public-rail hashes are BIP-340 tagged hashes over SHA-256:
//
//     H(tag, m) = SHA256( SHA256(tag) || SHA256(tag) || m )
//
// SHA-256 because the public rail is a Zcash *transparent* OP_RETURN, which is
// Bitcoin-derived script, and because every verifier already has it in
// WebCrypto with no dependency. The shielded rail does not use these: note
// commitments, nullifiers and note encryption are Ironwood's own primitives
// (Sinsemilla / Poseidon / BLAKE2b per the Zcash protocol spec), computed by
// the orchard crate, never re-derived here.

import { cat, ascii, hex } from './util.js';

const subtle = globalThis.crypto.subtle;
const sha256 = async (b) => new Uint8Array(await subtle.digest('SHA-256', b));

const tagCache = new Map();
async function prefix(tag) {
  if (!tagCache.has(tag)) {
    const t = await sha256(ascii(tag));
    tagCache.set(tag, cat(t, t));
  }
  return tagCache.get(tag);
}

export async function H(tag, ...parts) {
  return sha256(cat(await prefix(tag), ...parts));
}
export async function Hhex(tag, ...parts) {
  return hex(await H(tag, ...parts));
}

export const TAG = {
  BURN: 'ASH1/burn',     // burn_ref  = H(BURN, solana_signature)[0..16]
  ASSET: 'ASH1/asset',   // asset_id  = H(ASSET, genesis_txid)[0..8]
  PLAN: 'ASH1/plan',     // split commitment published on the public rail
  LEAF: 'ASH1/leaf',     // checkpoint leaf
  NODE: 'ASH1/node',     // checkpoint node
  ROOT: 'ASH1/root',     // checkpoint root
};

/** burn_ref for a Solana transaction signature (base58 string or raw 64 bytes) */
export async function burnRef(signature) {
  const { unb58 } = await import('./util.js');
  const raw = typeof signature === 'string' ? unb58(signature) : signature;
  return (await H(TAG.BURN, raw)).slice(0, 16);
}

/** asset_id for a Zcash genesis txid (hex string or raw 32 bytes) */
export async function assetId(txid) {
  const { unhex } = await import('./util.js');
  const raw = typeof txid === 'string' ? unhex(txid) : txid;
  return (await H(TAG.ASSET, raw)).slice(0, 8);
}
