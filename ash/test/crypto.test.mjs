// ASH — real Ironwood cryptography.
//
// Everything here goes through the compiled `ash-crypto` sidecar, which calls
// orchard 0.15.5. If these pass, the primitives ASH depends on are the real
// ones and not a stand-in.
//
// The test that matters most is the round trip: encrypt a note to an address,
// decrypt it back with that key, and check every field survives. A nullifier
// that is merely well-formed proves nothing — a wrong pool version would give
// well-formed, wrong answers all day. The round trip is what catches that.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';

import { Ironwood, BINARY } from '../src/ironwood.js';
import { hex, unhex } from '../src/util.js';
import { padMemo, encodeCarrier } from '../src/memo.js';

const available = existsSync(BINARY);
const opts = { skip: available ? false : `build it first: cargo build --release --manifest-path ash/crypto/Cargo.toml` };

let iw;
test('sidecar starts and reports the Ironwood pool', opts, async () => {
  iw = await Ironwood.start();
  const info = await iw.info();
  assert.equal(info.pool, 'ironwood');
  assert.match(info.note_version, /V3/);
  assert.equal(info.fvk_bytes, 96, 'the memo carries a 96-byte viewing key');
  assert.equal(info.address_bytes, 43);
  assert.equal(info.compact_note_size, 52);
  assert.equal(info.enc_ciphertext_size, 580);
});

test('key derivation is deterministic', opts, async () => {
  const seed = '01'.repeat(32);
  const a = await iw.derive(seed);
  const b = await iw.derive(seed);
  assert.equal(a.fvk, b.fvk);
  assert.equal(a.fvk.length, 192, '96 bytes of hex');
  assert.equal(a.address.length, 86, '43 bytes of hex');

  const other = await iw.derive('02'.repeat(32));
  assert.notEqual(a.fvk, other.fvk);
  assert.notEqual(a.address, other.address);
});

test('rho is the nullifier of the note spent in the same action', opts, async () => {
  // This is the property the whole protocol rests on, so it gets its own test.
  const seed = '03'.repeat(32);
  const { fvk, address } = await iw.derive(seed);
  const nf = await makeNullifier(iw, fvk, address);
  const rho = await iw.rho(nf);
  assert.equal(rho, nf, 'rho is the spent nullifier, unchanged');
});

test('encrypt then decrypt returns the same note', opts, async () => {
  const { fvk, address } = await iw.derive('04'.repeat(32));
  const nf = await makeNullifier(iw, fvk, address);
  const rho = await iw.rho(nf);
  const rseed = await iw.rseed(rho);
  const value = 5460n;

  const memo = padMemo(encodeCarrier({
    assetId: unhex('a1b2c3d4e5f60718'), amount: 1_000_000n, prev: null,
    plan: [{ bene: new Uint8Array(32).fill(7), amount: 1_000_000n }],
  }));

  const sealed = await iw.encrypt({ recipient: address, value, rho, rseed, memo: hex(memo) });
  assert.equal(sealed.ciphertext.length, 580 * 2);
  assert.equal(sealed.epk.length, 64);

  const opened = await iw.decrypt({
    fvk, nullifier: nf, cmx: sealed.cmx, epk: sealed.epk, ciphertext: sealed.ciphertext,
  });

  assert.ok(opened, 'the holder must be able to open their own note');
  assert.equal(opened.value, Number(value));
  assert.equal(opened.rho, rho);
  assert.equal(opened.rseed, rseed);
  assert.equal(opened.cmx, sealed.cmx, 'commitment must agree on both sides');
  assert.equal(opened.recipient, address);
  assert.equal(opened.memo, hex(memo), 'the carrier memo must survive the round trip byte for byte');
});

test('a different key cannot open the note', opts, async () => {
  const mine = await iw.derive('05'.repeat(32));
  const theirs = await iw.derive('06'.repeat(32));
  const nf = await makeNullifier(iw, mine.fvk, mine.address);
  const rho = await iw.rho(nf);
  const rseed = await iw.rseed(rho);

  const sealed = await iw.encrypt({
    recipient: mine.address, value: 5460n, rho, rseed, memo: '00'.repeat(512),
  });

  const asMe = await iw.decrypt({ fvk: mine.fvk, nullifier: nf, cmx: sealed.cmx, epk: sealed.epk, ciphertext: sealed.ciphertext });
  assert.ok(asMe, 'sanity: the right key opens it');

  const asThem = await iw.decrypt({ fvk: theirs.fvk, nullifier: nf, cmx: sealed.cmx, epk: sealed.epk, ciphertext: sealed.ciphertext });
  assert.equal(asThem, null, 'a stranger learns nothing — this is the privacy claim, tested');
});

test('nullifiers are deterministic, key-bound and note-bound', opts, async () => {
  const a = await iw.derive('07'.repeat(32));
  const b = await iw.derive('08'.repeat(32));
  const rho = await iw.rho('09'.repeat(32));
  const rseed = await iw.rseed(rho);
  const note = { recipient: a.address, value: 5460n, rho, rseed };

  const n1 = await iw.nullifierHex(a.fvk, note);
  const n2 = await iw.nullifierHex(a.fvk, note);
  assert.equal(n1, n2, 'same note, same key, same nullifier');
  assert.equal(n1.length, 64);

  const withOtherKey = await iw.nullifierHex(b.fvk, note);
  assert.notEqual(n1, withOtherKey, 'the nullifier is bound to the key');

  const otherRho = await iw.rho('0a'.repeat(32));
  const otherNote = { ...note, rho: otherRho, rseed: await iw.rseed(otherRho) };
  assert.notEqual(n1, await iw.nullifierHex(a.fvk, otherNote), 'and to the note');
});

test('commitments are deterministic and bind the amount', opts, async () => {
  const { address } = await iw.derive('0b'.repeat(32));
  const rho = await iw.rho('0c'.repeat(32));
  const rseed = await iw.rseed(rho);

  const one = await iw.cmx({ recipient: address, value: 5460n, rho, rseed });
  assert.equal(one, await iw.cmx({ recipient: address, value: 5460n, rho, rseed }));
  assert.notEqual(one, await iw.cmx({ recipient: address, value: 5461n, rho, rseed }));
});

test('malformed input is refused, not guessed at', opts, async () => {
  await assert.rejects(() => iw.derive('00'), /32 bytes/);
  await assert.rejects(() => iw.nullifierHex('ff'.repeat(96), {
    recipient: '00'.repeat(43), value: 1n, rho: '00'.repeat(32), rseed: '00'.repeat(32),
  }), /fvk|recipient|rho/);
});

test.after(() => iw?.stop());

// A nullifier of a real note, to use as the rho of the next one — which is
// exactly how a lineage is chained.
async function makeNullifier(iw, fvk, address) {
  const rho = await iw.rho('11'.repeat(32));
  const rseed = await iw.rseed(rho);
  return iw.nullifierHex(fvk, { recipient: address, value: 5460n, rho, rseed });
}
