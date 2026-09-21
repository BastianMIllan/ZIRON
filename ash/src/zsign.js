// ASH — transparent Zcash signing, in plain JS.
//
// This is the v1 claim path: one transparent v5 transaction carrying one
// OP_RETURN. No proof, no note witness, no tree anchor, so it runs in a
// browser. The v2 shielded Ironwood path replaces the OP_RETURN with a note
// commitment and needs the Rust side; nothing here is thrown away when it
// lands, because the transaction plumbing is the same.
//
// Dependencies: @noble/curves and @noble/hashes. That is the whole list, and
// the second comes with the first.
//
// Everything here was checked against a real mainnet transaction — see
// ash/test/zsign.test.mjs, which recomputes the txid and the sighash of a
// transaction already accepted by consensus and verifies its on-chain
// signature against our digest. If those tests pass, this file agrees with
// the network, not merely with the ZIPs as we read them.
//
// ZIP 225 (v5 format): https://zips.z.cash/zip-0225
// ZIP 244 (txid/sighash): https://zips.z.cash/zip-0244
// ZIP 317 (fees): https://zips.z.cash/zip-0317

import { secp256k1 } from '@noble/curves/secp256k1.js';
import { blake2b } from '@noble/hashes/blake2.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { ripemd160 } from '@noble/hashes/legacy.js';
import { cat, hex, unhex, ascii, b58, unb58, eq } from './util.js';

// ---------------------------------------------------------------- constants

export const V5_HEADER = 0x80000005;          // fOverwintered | version 5
export const VERSION_GROUP_ID_V5 = 0x26a7270a;
export const SIGHASH_ALL = 0x01;

/** Consensus branch ids. NEVER hardcode one into a transaction you are about
 *  to broadcast: a branch id names a network upgrade, and signing under the
 *  wrong one produces a transaction the network rejects. Read it from the node
 *  (getblockchaininfo -> consensus.nextblock) and use these only to recognise
 *  what you were told. Verified: ZIP 253 / 255 / 257 / 258 and, for NU6.3, the
 *  branch id in live mainnet v5 transactions. */
export const BRANCH_ID = {
  nu6:   0xc8e71055,   // ZIP 253, mainnet 2726400
  nu6_1: 0x4dec4df0,   // ZIP 255, mainnet 3146400
  nu6_2: 0x5437f330,   // ZIP 257, mainnet 3364600
  nu6_3: 0x37a5165b,   // ZIP 258, mainnet 3428143 — Ironwood; current as of writing
  nu7:   0x77190ad8,   // draft-arya-deploy-nu7 — activation height still TBD
};

/**
 * Zebra reports branch ids as big-endian hex strings:
 *   getblockchaininfo -> { consensus: { chaintip, nextblock } }
 * Use `nextblock`, not `chaintip` — Zebra's own comment is that the two differ
 * when the next block is a network-upgrade activation block, and a transaction
 * signed under the old branch id is invalid on the far side of that boundary.
 */
export const branchIdFromHex = (s) => {
  const n = Number.parseInt(String(s).replace(/^0x/, ''), 16);
  if (!Number.isInteger(n) || n <= 0 || n > 0xffffffff) throw new Error(`bad branch id ${s}`);
  return n;
};

/** Base58 version bytes, from zcash/src/chainparams.cpp. */
export const NETWORK = {
  main: { p2pkh: [0x1c, 0xb8], p2sh: [0x1c, 0xbd], wif: 0x80 },   // t1… / t3…
  test: { p2pkh: [0x1d, 0x25], p2sh: [0x1c, 0xba], wif: 0xef },   // tm… / t2…
};

export const MARGINAL_FEE = 5000n;    // ZIP 317
export const GRACE_ACTIONS = 2;
/** Conservative: change smaller than this is given to the miner rather than
 *  risking a non-standard output. The exact relay dust threshold is a policy
 *  value, not consensus — treat this as a knob, not a fact. */
export const DUST_ZAT = 1000n;

// ---------------------------------------------------------------- bytes

const u32 = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n >>> 0, true); return b; };
const u64 = (n) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n), true); return b; };
const rev = (b) => Uint8Array.from(b).reverse();

/** Bitcoin-style CompactSize. Scripts and vectors are all far under 0xffff
 *  here, but the wide cases are cheap to get right. */
export function varint(n) {
  if (n < 0xfd) return Uint8Array.from([n]);
  if (n <= 0xffff) return Uint8Array.from([0xfd, n & 0xff, (n >> 8) & 0xff]);
  if (n <= 0xffffffff) return cat(Uint8Array.from([0xfe]), u32(n));
  return cat(Uint8Array.from([0xff]), u64(BigInt(n)));
}
const withLen = (b) => cat(varint(b.length), b);

/** Explorers and RPC show txids big-endian; the wire format is little-endian. */
export const txidToWire = (txid) => rev(unhex(txid));

// ---------------------------------------------------------------- hashes

/** BLAKE2b personalization is a 16-byte field in the parameter block, and it
 *  is NOT a key: a key is absorbed as a first message block, personalization
 *  changes the initial state. @noble/hashes takes it as `personalization`, and
 *  insists on exactly 16 bytes — so short Zcash tags must be zero-padded and
 *  "ZcashTxHash_" is 12 bytes of tag plus the 4-byte branch id. */
export function personal(tag) {
  const p = new Uint8Array(16);
  const t = typeof tag === 'string' ? ascii(tag) : tag;
  if (t.length > 16) throw new Error(`personalization ${t.length} bytes, max 16`);
  p.set(t);
  return p;
}
const H = (tag, data) => blake2b(data, { dkLen: 32, personalization: typeof tag === 'string' ? personal(tag) : tag });
const txPersonal = (branchId) => { const p = personal('ZcashTxHash_'); p.set(u32(branchId), 12); return p; };

export const hash160 = (b) => ripemd160(sha256(b));
export const dsha256 = (b) => sha256(sha256(b));

// ---------------------------------------------------------------- addresses

const b58check = (payload) => b58(cat(payload, dsha256(payload).subarray(0, 4)));

export function b58checkDecode(str) {
  const raw = unb58(str);
  if (raw.length < 5) throw new Error('too short for base58check');
  const body = raw.subarray(0, raw.length - 4);
  if (!eq(raw.subarray(raw.length - 4), dsha256(body).subarray(0, 4))) throw new Error('bad base58check checksum');
  return body;
}

/** hash160 -> t-address. */
export function encodeAddress(h160, { kind = 'p2pkh', network = 'main' } = {}) {
  if (h160.length !== 20) throw new Error('hash160 must be 20 bytes');
  const prefix = NETWORK[network]?.[kind];
  if (!prefix) throw new Error(`no ${kind} prefix for network ${network}`);
  return b58check(cat(Uint8Array.from(prefix), h160));
}

/** t-address -> { network, kind, hash160 }. Throws on a bad checksum, which is
 *  the point: a typo in a claim recipient is otherwise unrecoverable. */
export function decodeAddress(addr) {
  const body = b58checkDecode(String(addr).trim());
  if (body.length !== 22) throw new Error(`transparent address payload is ${body.length} bytes, expected 22`);
  for (const [network, prefixes] of Object.entries(NETWORK)) {
    for (const kind of ['p2pkh', 'p2sh']) {
      const [a, b] = prefixes[kind];
      if (body[0] === a && body[1] === b) return { network, kind, hash160: body.subarray(2) };
    }
  }
  throw new Error(`unknown address version bytes ${hex(body.subarray(0, 2))}`);
}

export const p2pkhScript = (h160) => cat(Uint8Array.from([0x76, 0xa9, 0x14]), h160, Uint8Array.from([0x88, 0xac]));
export const p2shScript = (h160) => cat(Uint8Array.from([0xa9, 0x14]), h160, Uint8Array.from([0x87]));

/** The one OP_RETURN the claim carries. `data` is the ASH record. */
export function opReturnScript(data) {
  if (data.length > 80) throw new Error(`OP_RETURN data is ${data.length} bytes, over the 80-byte carrier budget`);
  if (data.length >= 0x4c) throw new Error('data needs OP_PUSHDATA1; keep records under 76 bytes');
  return cat(Uint8Array.from([0x6a, data.length]), data);
}

export function addressToScriptPubKey(addr) {
  const { kind, hash160: h } = decodeAddress(addr);
  return kind === 'p2pkh' ? p2pkhScript(h) : p2shScript(h);
}

/** scriptPubKey -> address, or null when the script is not one we pay to. */
export function scriptPubKeyToAddress(script, network = 'main') {
  if (script.length === 25 && script[0] === 0x76 && script[1] === 0xa9 && script[2] === 0x14 && script[23] === 0x88 && script[24] === 0xac)
    return encodeAddress(script.subarray(3, 23), { kind: 'p2pkh', network });
  if (script.length === 23 && script[0] === 0xa9 && script[1] === 0x14 && script[22] === 0x87)
    return encodeAddress(script.subarray(2, 22), { kind: 'p2sh', network });
  return null;
}

// ---------------------------------------------------------------- keys

/** A spending key and everything derived from it. The private key stays in
 *  this object and is never serialised by anything here. */
export class TransparentKey {
  constructor(privateKey, { compressed = true, network = 'main' } = {}) {
    if (!(privateKey instanceof Uint8Array) || privateKey.length !== 32) throw new Error('private key must be 32 bytes');
    if (!compressed) throw new Error('uncompressed keys are not supported; re-import as compressed');
    this.privateKey = privateKey;
    this.network = network;
    this.publicKey = secp256k1.getPublicKey(privateKey, true);   // 33-byte compressed
  }

  /** WIF: base58check( version || key || 0x01 ). The trailing 0x01 says the
   *  public key is the compressed one, which changes the address — importing a
   *  WIF and ignoring that byte silently derives the wrong t-address. */
  static fromWIF(wif) {
    const body = b58checkDecode(String(wif).trim());
    const network = Object.keys(NETWORK).find((n) => NETWORK[n].wif === body[0]);
    if (!network) throw new Error(`unknown WIF version byte 0x${body[0].toString(16)}`);
    if (body.length === 34 && body[33] === 0x01) return new TransparentKey(body.subarray(1, 33), { network });
    if (body.length === 33) throw new Error('uncompressed WIF; ASH only issues compressed keys');
    throw new Error(`WIF payload is ${body.length} bytes, expected 34`);
  }

  static fromHex(h, opts) { return new TransparentKey(unhex(h), opts); }

  static generate(network = 'main') {
    return new TransparentKey(secp256k1.utils.randomSecretKey(), { network });
  }

  toWIF() { return b58check(cat(Uint8Array.from([NETWORK[this.network].wif]), this.privateKey, Uint8Array.from([0x01]))); }

  get hash160() { return hash160(this.publicKey); }
  get address() { return encodeAddress(this.hash160, { kind: 'p2pkh', network: this.network }); }
  get scriptPubKey() { return p2pkhScript(this.hash160); }

  /**
   * DER signature with the sighash-type byte appended, as a scriptSig carries it.
   *
   * Three things matter and all three are defaults we are relying on, so they
   * are spelled out: `prehash: false` because the ZIP 244 digest IS the
   * message — hashing it again with SHA-256 is the Bitcoin habit and produces
   * a signature the network rejects; `lowS: true` because high-S signatures
   * are malleable and non-standard; and noble's RFC 6979 nonce, which makes
   * this deterministic and removes the "reused k leaks the key" failure mode.
   */
  signDigest(digest, hashType = SIGHASH_ALL) {
    if (digest.length !== 32) throw new Error('digest must be 32 bytes');
    const der = secp256k1.sign(digest, this.privateKey, { prehash: false, lowS: true, format: 'der' });
    return cat(der, Uint8Array.from([hashType]));
  }
}

/** scriptSig for P2PKH: <sig+hashtype> <pubkey>. */
export const p2pkhScriptSig = (sig, pubkey) =>
  cat(varint(sig.length), sig, varint(pubkey.length), pubkey);

// ---------------------------------------------------------------- ZIP 244

const seqOf = (i) => i.sequence ?? 0xffffffff;
const headerDigest = (tx) => H('ZTxIdHeadersHash', cat(
  u32(V5_HEADER), u32(tx.versionGroupId ?? VERSION_GROUP_ID_V5),
  u32(tx.branchId), u32(tx.lockTime ?? 0), u32(tx.expiryHeight)));
const prevoutsDigest = (tx) => H('ZTxIdPrevoutHash', cat(...tx.inputs.map((i) => cat(txidToWire(i.txid), u32(i.vout)))));
const sequenceDigest = (tx) => H('ZTxIdSequencHash', cat(...tx.inputs.map((i) => u32(seqOf(i)))));
const outputsDigest = (tx) => H('ZTxIdOutputsHash', cat(...tx.outputs.map((o) => cat(u64(o.value), withLen(o.scriptPubKey)))));
const amountsDigest = (tx) => H('ZTxTrAmountsHash', cat(...tx.inputs.map((i) => u64(i.value))));
const scriptsDigest = (tx) => H('ZTxTrScriptsHash', cat(...tx.inputs.map((i) => withLen(i.scriptPubKey))));
const emptySapling = () => H('ZTxIdSaplingHash', new Uint8Array(0));
const emptyOrchard = () => H('ZTxIdOrchardHash', new Uint8Array(0));

/** The 32-byte message one transparent input's signature commits to. */
export function signatureHash(tx, index, hashType = SIGHASH_ALL) {
  if (hashType !== SIGHASH_ALL) throw new Error('only SIGHASH_ALL is implemented');
  const i = tx.inputs[index];
  if (!i) throw new Error(`no input ${index}`);
  // ZIP 244 S.2g: the script code is the scriptPubKey of the output being
  // spent — for P2SH that is the P2SH script, NOT the redeem script.
  const txin = H('Zcash___TxInHash', cat(
    txidToWire(i.txid), u32(i.vout), u64(i.value), withLen(i.scriptPubKey), u32(seqOf(i))));
  const transparent = H('ZTxIdTranspaHash', cat(
    Uint8Array.from([hashType]),
    prevoutsDigest(tx), amountsDigest(tx), scriptsDigest(tx), sequenceDigest(tx), outputsDigest(tx), txin));
  return H(txPersonal(tx.branchId), cat(headerDigest(tx), transparent, emptySapling(), emptyOrchard()));
}

/** txid of a transparent-only v5 transaction, big-endian as explorers show it.
 *  Note it does not commit to scriptSigs, so it is stable before signing. */
export function txidOf(tx) {
  const transparent = H('ZTxIdTranspaHash', cat(prevoutsDigest(tx), sequenceDigest(tx), outputsDigest(tx)));
  return hex(rev(H(txPersonal(tx.branchId), cat(headerDigest(tx), transparent, emptySapling(), emptyOrchard()))));
}

/** ZIP 225 serialisation of a transparent-only v5 transaction. */
export function serializeV5(tx, scriptSigs) {
  return cat(
    u32(V5_HEADER), u32(tx.versionGroupId ?? VERSION_GROUP_ID_V5), u32(tx.branchId),
    u32(tx.lockTime ?? 0), u32(tx.expiryHeight),
    varint(tx.inputs.length),
    ...tx.inputs.map((i, n) => cat(txidToWire(i.txid), u32(i.vout), withLen(scriptSigs[n]), u32(seqOf(i)))),
    varint(tx.outputs.length),
    ...tx.outputs.map((o) => cat(u64(o.value), withLen(o.scriptPubKey))),
    // no Sapling spends, no Sapling outputs, no Orchard actions. With both
    // Sapling counts zero, valueBalanceSapling and the anchor are omitted.
    Uint8Array.from([0, 0, 0]),
  );
}

// ---------------------------------------------------------------- fees

/** ZIP 317 conventional fee. A P2PKH input serialises to 148 bytes and a
 *  P2PKH output to 34; an OP_RETURN output is bigger, which is why a claim
 *  costs more than a bare send. */
export function zip317Fee({ inputSizes, outputSizes }) {
  const inTotal = inputSizes.reduce((a, b) => a + b, 0);
  const outTotal = outputSizes.reduce((a, b) => a + b, 0);
  const logical = Math.max(Math.ceil(inTotal / 150), Math.ceil(outTotal / 34));
  return MARGINAL_FEE * BigInt(Math.max(GRACE_ACTIONS, logical));
}

export const P2PKH_INPUT_SIZE = 148;                        // 32+4+1+107+4
export const outputSize = (script) => 8 + varint(script.length).length + script.length;

// ---------------------------------------------------------------- build

/**
 * Build and sign the v1 claim: one OP_RETURN carrying the ASH record, one
 * P2PKH output crediting the claimer, and change back to the spender.
 *
 * `utxos` are { txid, vout, value } on the key's own address. `branchId` and
 * `expiryHeight` come from the node, not from this file — see BRANCH_ID.
 *
 * @returns { hex, txid, fee, change, tx, scriptSigs }
 */
export function buildClaimTx({
  key, utxos, payload, recipient, recipientValue = 0n,
  branchId, expiryHeight, lockTime = 0, changeTo = null, network = key?.network ?? 'main',
}) {
  if (!(key instanceof TransparentKey)) throw new Error('key must be a TransparentKey');
  if (!Number.isInteger(branchId) || branchId === 0) throw new Error('branchId must come from the node (getblockchaininfo)');
  if (!Number.isInteger(expiryHeight) || expiryHeight < 0 || expiryHeight > 499999999) throw new Error('expiryHeight out of range');
  if (!utxos?.length) throw new Error('no utxos');

  const changeScript = addressToScriptPubKey(changeTo ?? key.address);
  const outputs = [{ value: 0n, scriptPubKey: opReturnScript(payload) }];
  if (recipient) outputs.push({ value: BigInt(recipientValue), scriptPubKey: addressToScriptPubKey(recipient) });

  const inputs = utxos.map((u) => ({
    txid: u.txid, vout: u.vout, value: BigInt(u.value),
    scriptPubKey: u.scriptPubKey ? (typeof u.scriptPubKey === 'string' ? unhex(u.scriptPubKey) : u.scriptPubKey) : key.scriptPubKey,
    sequence: 0xffffffff,
  }));

  // The fee depends on the outputs, and whether there is a change output
  // depends on the fee. Price it with change, then drop dust change and
  // re-price without it.
  const inSizes = inputs.map(() => P2PKH_INPUT_SIZE);
  const outSizes = outputs.map((o) => outputSize(o.scriptPubKey));
  const inTotal = inputs.reduce((a, i) => a + i.value, 0n);
  const spent = outputs.reduce((a, o) => a + o.value, 0n);

  let fee = zip317Fee({ inputSizes: inSizes, outputSizes: [...outSizes, outputSize(changeScript)] });
  let change = inTotal - spent - fee;
  if (change < 0n) throw new Error(`inputs ${inTotal} cannot cover ${spent} plus a fee of ${fee}`);
  if (change >= DUST_ZAT) {
    outputs.push({ value: change, scriptPubKey: changeScript });
  } else {
    fee = zip317Fee({ inputSizes: inSizes, outputSizes: outSizes });
    change = inTotal - spent - fee;
    if (change < 0n) throw new Error(`inputs ${inTotal} cannot cover ${spent} plus a fee of ${fee}`);
    fee += change;          // dust change goes to the miner
    change = 0n;
  }

  const tx = { branchId, lockTime, expiryHeight, inputs, outputs };
  const scriptSigs = inputs.map((_, n) => p2pkhScriptSig(key.signDigest(signatureHash(tx, n)), key.publicKey));

  return { hex: hex(serializeV5(tx, scriptSigs)), txid: txidOf(tx), fee, change, tx, scriptSigs };
}

/** Check a built transaction against its own signatures before broadcasting.
 *  Cheap, and it turns "the node rejected it" into a local failure. */
export function verifyTx(tx, scriptSigs, pubkeys) {
  return tx.inputs.every((_, n) => {
    const sig = scriptSigs[n];
    const len = sig[0];
    const der = sig.subarray(1, 1 + len - 1);
    const digest = signatureHash(tx, n);
    return secp256k1.verify(der, digest, pubkeys[n], { prehash: false, format: 'der' });
  });
}
