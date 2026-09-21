// ASH — transparent Zcash signing, checked against the network.
//
// The test that matters is the last one in the ZIP 244 block: it takes a
// transaction already mined on Zcash mainnet, recomputes its txid and its
// signature hash with our code, and verifies the signature that is actually in
// its scriptSig against our digest. A sighash implementation that is merely
// self-consistent proves nothing — it would sign wrong digests all day and
// every transaction would be rejected. Agreeing with a transaction consensus
// already accepted is what catches that.
//
// Fixture: mainnet tx fbbea305cc67a8a172304741e22fb923cbd275178775dd94c5449353e5e0f0bc
// in block 3,490,609 (NU6.3 / Ironwood, branch id 0x37A5165B). Raw bytes and
// the spent output's value and script are from a block explorer; nothing here
// touches the network.

import test from 'node:test';
import assert from 'node:assert/strict';

import { hex, unhex } from '../src/util.js';
import {
  BRANCH_ID, V5_HEADER, VERSION_GROUP_ID_V5, TransparentKey,
  encodeAddress, decodeAddress, addressToScriptPubKey, scriptPubKeyToAddress,
  hash160, signatureHash, txidOf, serializeV5, buildClaimTx, verifyTx,
  zip317Fee, outputSize, P2PKH_INPUT_SIZE, opReturnScript, personal, branchIdFromHex,
} from '../src/zsign.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { blake2b } from '@noble/hashes/blake2.js';
import { sha256 } from '@noble/hashes/sha2.js';

// ---------------------------------------------------------------- primitives

test('blake2b matches the RFC 7693 vector', () => {
  assert.equal(hex(blake2b(new TextEncoder().encode('abc'), { dkLen: 64 })),
    'ba80a53f981c4d0d6a2797b69f12f6e94c212f14685ac4b74b12bb6fdbffa2d1'
    + '7d87c5392aab792dc252d5de4533cc9518d38aa8dbf1925ab92386edd4009923');
});

test('personalization is not a key and is not optional padding', () => {
  const m = new TextEncoder().encode('abc');
  const p = personal('ZTxIdHeadersHash');
  assert.equal(p.length, 16);
  assert.notEqual(hex(blake2b(m, { dkLen: 32, personalization: p })), hex(blake2b(m, { dkLen: 32 })));
  assert.notEqual(hex(blake2b(m, { dkLen: 32, personalization: p })), hex(blake2b(m, { dkLen: 32, key: p })));
  // noble insists on exactly 16 bytes, so a short tag must be padded by us
  assert.throws(() => blake2b(m, { dkLen: 32, personalization: new TextEncoder().encode('ZcashTxHash_') }));
});

// ---------------------------------------------------------------- addresses

test('t-addresses round trip against live mainnet addresses', () => {
  const cases = [
    ['3db650f6138f5365e9077ad2b16a86a08c6bfc0b', 'p2pkh', 't1PVudbL5pX8TwCWeCGXrgbyNEmyaz1qf1t'],
    ['e22dfc6532623ec45b4707767a3c21b2dcb62226', 'p2pkh', 't1eVXor5KorhYo2FY8EzsWaCS61qsU3Au1x'],
    ['7800c538fd81482e7d28c79f5c72d58b2a87bbeb', 'p2pkh', 't1Up81tCk9eZHwjF17VfNRjxEB4ZQcorEe9'],
    ['5ef6dfda6cdb6ed32cf41bf396fa414d00da955d', 'p2sh', 't3TDkC3eXFgRA7UQeEcG8ToBYhxUKsuXsd1'],
  ];
  for (const [h160, kind, addr] of cases) {
    assert.equal(encodeAddress(unhex(h160), { kind, network: 'main' }), addr);
    const d = decodeAddress(addr);
    assert.equal(hex(d.hash160), h160);
    assert.equal(d.kind, kind);
    assert.equal(d.network, 'main');
    assert.equal(scriptPubKeyToAddress(addressToScriptPubKey(addr)), addr);
  }
  assert.equal(hex(addressToScriptPubKey('t1PVudbL5pX8TwCWeCGXrgbyNEmyaz1qf1t')),
    '76a9143db650f6138f5365e9077ad2b16a86a08c6bfc0b88ac');
});

test('a corrupted address is rejected, not silently decoded', () => {
  assert.throws(() => decodeAddress('t1PVudbL5pX8TwCWeCGXrgbyNEmyaz1qf1u'), /checksum/);
});

test('WIF round trips and carries the compressed flag', () => {
  const key = TransparentKey.fromHex('c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00');
  const wif = key.toWIF();
  assert.match(wif, /^[KL]/);   // mainnet compressed WIFs start K or L
  const back = TransparentKey.fromWIF(wif);
  assert.equal(hex(back.privateKey), hex(key.privateKey));
  assert.equal(back.address, key.address);
  assert.match(key.address, /^t1/);
  assert.equal(key.publicKey.length, 33);
  assert.equal(hex(key.hash160), hex(hash160(key.publicKey)));
});

// ---------------------------------------------------------------- ZIP 244, against mainnet

const MAINNET = {
  txid: 'fbbea305cc67a8a172304741e22fb923cbd275178775dd94c5449353e5e0f0bc',
  raw: '050000800a27a7265b16a537000000005843350001147220b907cd0aa6df7061559b365567b1c9a533'
     + 'f3d981d2182e1d1621a4cac5000000006b483045022100ef8103a29cb8e3e0ed4508cd4449f318b039'
     + '547de9bcea9936bd8e1fb86eee4b022029f85f476093aae3153417d2c8915934b6db725836962c641b'
     + 'babc11566a05830121034229f39982949bf09a504a84e743e82c94c0c6cc120ce6d9ce4fc821d0895c'
     + '8fffffffff02b03600000000000017a9145ef6dfda6cdb6ed32cf41bf396fa414d00da955d87201372'
     + '00000000001976a9143db650f6138f5365e9077ad2b16a86a08c6bfc0b88ac000000',
  scriptSig: '483045022100ef8103a29cb8e3e0ed4508cd4449f318b039547de9bcea9936bd8e1fb86eee4b'
     + '022029f85f476093aae3153417d2c8915934b6db725836962c641bbabc11566a0583'
     + '0121034229f39982949bf09a504a84e743e82c94c0c6cc120ce6d9ce4fc821d0895c8f',
  tx: {
    branchId: BRANCH_ID.nu6_3, lockTime: 0, expiryHeight: 3490648,
    inputs: [{
      txid: 'c5caa421161d2e18d281d9f333a5c9b16755369b556170dfa60acd07b9207214',
      vout: 0, value: 7500000n,
      scriptPubKey: unhex('76a9143db650f6138f5365e9077ad2b16a86a08c6bfc0b88ac'),
      sequence: 0xffffffff,
    }],
    outputs: [
      { value: 14000n, scriptPubKey: unhex('a9145ef6dfda6cdb6ed32cf41bf396fa414d00da955d87') },
      { value: 7476000n, scriptPubKey: unhex('76a9143db650f6138f5365e9077ad2b16a86a08c6bfc0b88ac') },
    ],
  },
};

test('a branch id from the node parses the way the fixture is signed', () => {
  // getblockchaininfo -> consensus.nextblock, big-endian hex
  assert.equal(branchIdFromHex('37a5165b'), BRANCH_ID.nu6_3);
  assert.equal(branchIdFromHex('c8e71055'), BRANCH_ID.nu6);
  assert.throws(() => branchIdFromHex('00000000'), /bad branch id/);
});

test('the fixture really is a v5 transaction on the current branch', () => {
  const raw = unhex(MAINNET.raw);
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  assert.equal(dv.getUint32(0, true), V5_HEADER);
  assert.equal(dv.getUint32(4, true), VERSION_GROUP_ID_V5);
  assert.equal(dv.getUint32(8, true), BRANCH_ID.nu6_3);
  assert.equal(dv.getUint32(16, true), 3490648);
});

test('we reserialise the mainnet transaction byte for byte', () => {
  assert.equal(hex(serializeV5(MAINNET.tx, [unhex(MAINNET.scriptSig)])), MAINNET.raw);
});

test('we recompute the mainnet txid', () => {
  assert.equal(txidOf(MAINNET.tx), MAINNET.txid);
});

test('the on-chain signature verifies against our sighash', () => {
  const scriptSig = unhex(MAINNET.scriptSig);
  const sigLen = scriptSig[0];
  const sigWithType = scriptSig.subarray(1, 1 + sigLen);
  const der = sigWithType.subarray(0, sigWithType.length - 1);
  const hashType = sigWithType[sigWithType.length - 1];
  const pubkey = scriptSig.subarray(1 + sigLen + 1);

  assert.equal(hashType, 0x01);
  assert.equal(hex(hash160(pubkey)), '3db650f6138f5365e9077ad2b16a86a08c6bfc0b');

  const digest = signatureHash(MAINNET.tx, 0, hashType);
  assert.equal(secp256k1.verify(der, digest, pubkey, { prehash: false, format: 'der', lowS: false }), true);
});

test('the digest is signed directly — no second SHA-256', () => {
  // The Bitcoin habit is to double-SHA256 the preimage and sign that. Doing it
  // here produces a signature the network rejects, so prove the mainnet
  // signature does NOT verify that way.
  const scriptSig = unhex(MAINNET.scriptSig);
  const sigLen = scriptSig[0];
  const der = scriptSig.subarray(1, 1 + sigLen - 1);
  const pubkey = scriptSig.subarray(1 + sigLen + 1);
  const digest = signatureHash(MAINNET.tx, 0);
  assert.equal(secp256k1.verify(der, sha256(sha256(digest)), pubkey, { prehash: false, format: 'der', lowS: false }), false);
});

// ---------------------------------------------------------------- signing

test('our signatures are deterministic and low-S', () => {
  const key = TransparentKey.fromHex('c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00');
  const digest = signatureHash(MAINNET.tx, 0);
  const a = key.signDigest(digest);
  const b = key.signDigest(digest);
  assert.equal(hex(a), hex(b));                       // RFC 6979
  assert.equal(a[a.length - 1], 0x01);                // sighash type byte
  assert.equal(a[0], 0x30);                           // DER SEQUENCE
  assert.equal(a[1], a.length - 3);                   // DER length excludes the type byte
  const sig = secp256k1.Signature.fromBytes(a.subarray(0, a.length - 1), 'der');
  assert.equal(sig.hasHighS(), false);
  assert.equal(secp256k1.verify(a.subarray(0, a.length - 1), digest, key.publicKey, { prehash: false, format: 'der' }), true);
});

// ---------------------------------------------------------------- fees

test('ZIP 317 reproduces the fee the mainnet transaction actually paid', () => {
  const fee = zip317Fee({
    inputSizes: [P2PKH_INPUT_SIZE],
    outputSizes: MAINNET.tx.outputs.map((o) => outputSize(o.scriptPubKey)),
  });
  const paid = MAINNET.tx.inputs[0].value - MAINNET.tx.outputs.reduce((a, o) => a + o.value, 0n);
  assert.equal(fee, paid);
  assert.equal(fee, 10000n);
});

// ---------------------------------------------------------------- the claim

test('a claim builds, signs and verifies end to end', () => {
  const key = TransparentKey.fromHex('11'.repeat(32));
  const payload = unhex('41534831' + '0102' + '00'.repeat(56));   // ASH1 || v1 || CLAIM || 56B body = 62B
  assert.equal(payload.length, 62);

  const built = buildClaimTx({
    key,
    utxos: [{ txid: 'c5caa421161d2e18d281d9f333a5c9b16755369b556170dfa60acd07b9207214', vout: 0, value: 7500000n }],
    payload,
    recipient: 't1PVudbL5pX8TwCWeCGXrgbyNEmyaz1qf1t',
    recipientValue: 100000n,
    branchId: BRANCH_ID.nu6_3,
    expiryHeight: 3490648,
  });

  assert.equal(built.fee, 25000n);                   // OP_RETURN pushes it over the grace
  assert.equal(built.change, 7500000n - 100000n - 25000n);
  assert.equal(built.tx.outputs.length, 3);
  assert.equal(built.tx.outputs[0].value, 0n);
  assert.equal(hex(built.tx.outputs[0].scriptPubKey), '6a3e' + hex(payload));
  assert.equal(built.tx.outputs[0].scriptPubKey.length, 64);   // well under Zebra's 83-byte script limit
  assert.equal(verifyTx(built.tx, built.scriptSigs, [key.publicKey]), true);
  assert.match(built.txid, /^[0-9a-f]{64}$/);

  // the serialised transaction must parse back to the same header and end with
  // the three zero bytes that say "no Sapling, no Orchard"
  const raw = unhex(built.hex);
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  assert.equal(dv.getUint32(0, true), V5_HEADER);
  assert.equal(dv.getUint32(8, true), BRANCH_ID.nu6_3);
  assert.equal(hex(raw.subarray(raw.length - 3)), '000000');
});

test('the builder refuses a transaction it cannot fund or date', () => {
  const key = TransparentKey.fromHex('11'.repeat(32));
  const utxos = [{ txid: '00'.repeat(32), vout: 0, value: 1000n }];
  const payload = unhex('00'.repeat(62));
  assert.throws(() => buildClaimTx({ key, utxos, payload, branchId: BRANCH_ID.nu6_3, expiryHeight: 100 }), /cannot cover/);
  assert.throws(() => buildClaimTx({ key, utxos, payload, branchId: 0, expiryHeight: 100 }), /branchId/);
  assert.throws(() => buildClaimTx({ key, utxos, payload, branchId: BRANCH_ID.nu6_3, expiryHeight: 5e8 }), /expiryHeight/);
  assert.throws(() => opReturnScript(new Uint8Array(81)), /80-byte/);
});
