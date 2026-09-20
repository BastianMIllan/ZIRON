// ASH — the private rail.
//
// A carrier note is an ordinary Ironwood note. What makes it an ASH asset is
// the 512-byte encrypted memo it carries (ZIP 302), readable only by the
// holder's incoming viewing key. The memo carries the asset's provenance: the
// amount, the predecessor transaction, and the predecessor's full viewing key.
//
// That last field is the whole trick. Handing over a spent note's FVK lets the
// next holder decrypt that note, read its memo, and recompute its nullifier —
// proving the note they hold really is its successor. The key is dead the
// moment it is disclosed: it was used for exactly one note, which is already
// spent, so disclosing it reveals that hop and nothing else. Provenance travels
// forward; privacy does not travel backward.
//
// Layout (all little-endian):
//
//   magic(4)="ASH1" version(1) kind(1) asset_id(8) amount(8) has_prev(1)   = 23
//   if has_prev: prev_txid(32) || fvk_prev(96)                             = 128
//   plan_n(1)
//   plan[i]: cmx(32) || amount(8)                                          = 40 each
//
// A root carrier (minted by a CLAIM) is 24 + 40n bytes. A transferred carrier
// is 152 + 40n. With the 512-byte memo that allows n <= 8 outputs per transfer,
// which is the declared maximum.

import { cat, ascii, eq, hex, le, unle } from './util.js';

export const MAGIC = ascii('ASH1');
export const VERSION = 0x01;
export const KIND = { CARRIER: 0x01 };
export const MEMO_BYTES = 512;
export const MAX_OUTPUTS = 8;

const HEAD = 23;
const PREV = 128;
const PLAN_ENTRY = 40;

export function encodeCarrier(rec) {
  const hasPrev = rec.prev ? 1 : 0;
  if (!Array.isArray(rec.plan) || rec.plan.length === 0) throw new Error('plan must have at least one entry');
  if (rec.plan.length > MAX_OUTPUTS) throw new Error(`plan has ${rec.plan.length} outputs, max ${MAX_OUTPUTS}`);

  const parts = [
    MAGIC,
    new Uint8Array([VERSION, KIND.CARRIER]),
    must(rec.assetId, 8, 'assetId'),
    le(rec.amount, 8),
    new Uint8Array([hasPrev]),
  ];
  if (hasPrev) {
    parts.push(must(rec.prev.txid, 32, 'prev.txid'), must(rec.prev.fvk, 96, 'prev.fvk'));
  }
  parts.push(new Uint8Array([rec.plan.length]));
  for (const p of rec.plan) parts.push(must(p.cmx, 32, 'plan.cmx'), le(p.amount, 8));

  const body = cat(...parts);
  if (body.length > MEMO_BYTES) throw new Error(`carrier memo is ${body.length} bytes, over ${MEMO_BYTES}`);
  return body;
}

/** pad a payload out to a full 512-byte memo field */
export const padMemo = (body) => {
  if (body.length > MEMO_BYTES) throw new Error('payload exceeds the memo field');
  const m = new Uint8Array(MEMO_BYTES);
  m.set(body);
  return m;
};

export function decodeCarrier(memo) {
  if (!(memo instanceof Uint8Array)) return bad('R3', 'not bytes');
  if (memo.length < HEAD) return bad('R3', 'shorter than a carrier header');
  if (!eq(memo.subarray(0, 4), MAGIC)) return bad('R1', `memo magic ${hex(memo.subarray(0, 4))} is not ASH1`);
  const version = memo[4];
  if (version !== VERSION) return bad('R1', `memo version ${version} unknown`);
  const kind = memo[5];
  if (kind !== KIND.CARRIER) return bad('R2', `memo kind 0x${kind.toString(16)} undefined`);

  try {
    let o = 6;
    const assetId = memo.slice(o, o + 8); o += 8;
    const amount = unle(memo, o, 8); o += 8;
    const hasPrev = memo[o]; o += 1;
    if (hasPrev !== 0 && hasPrev !== 1) return bad('R3', 'has_prev is not 0 or 1');

    let prev = null;
    if (hasPrev) {
      if (o + PREV > memo.length) return bad('R3', 'truncated predecessor');
      prev = { txid: memo.slice(o, o + 32), fvk: memo.slice(o + 32, o + 128) };
      o += PREV;
    }
    if (o >= memo.length) return bad('R3', 'missing plan');
    const n = memo[o]; o += 1;
    if (n === 0) return bad('R3', 'plan with zero outputs');
    if (n > MAX_OUTPUTS) return bad('R3', `plan declares ${n} outputs, max ${MAX_OUTPUTS}`);
    if (o + n * PLAN_ENTRY > memo.length) return bad('R3', 'truncated plan');

    const plan = [];
    for (let i = 0; i < n; i++) {
      plan.push({ cmx: memo.slice(o, o + 32), amount: unle(memo, o + 32, 8) });
      o += PLAN_ENTRY;
    }

    // Everything after the payload must be zero padding. A memo is a fixed
    // 512-byte field, so trailing bytes are not "extra data" — they are a
    // second, undeclared meaning for the same note, and are refused.
    for (let i = o; i < memo.length; i++) {
      if (memo[i] !== 0) return bad('R3', `non-zero padding at byte ${i}`);
    }

    const total = plan.reduce((a, p) => a + p.amount, 0n);
    return { ok: true, version, kind, assetId, amount, prev, plan, planTotal: total, consumed: o };
  } catch (e) {
    return bad('R3', e.message);
  }
}

const must = (b, n, name) => {
  if (!(b instanceof Uint8Array) || b.length !== n) throw new Error(`${name} must be ${n} bytes`);
  return b;
};
const bad = (rule, detail) => ({ ok: false, rule, detail });

export const MEMO_FIELD_DOC = {
  magic: 'Marks this note as an ASH carrier. A note without it is just ZEC.',
  version: 'Rule-set version for the private rail.',
  kind: 'Payload type. One exists: a carrier.',
  asset_id: 'Which asset this carrier holds. Bound to a genesis record on the public rail.',
  amount: 'This carrier\'s amount, in asset base units.',
  has_prev: '0 for a freshly minted carrier (its predecessor is a Solana burn), 1 for a transferred one.',
  prev_txid: 'The Zcash transaction that held the predecessor carrier. Public data; fetching it reveals nothing about you.',
  fvk_prev: 'The predecessor note\'s full viewing key, 96 bytes. Lets you decrypt that one note and recompute its nullifier. It is already spent, so the key is dead.',
  plan_n: 'How many carriers the predecessor was divided into.',
  plan: 'Every carrier created in that transaction, as (commitment, amount). Conservation is checked against this, so a sender cannot quietly mint.',
};
