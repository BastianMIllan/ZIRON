// ASH — the private rail.
//
// A carrier is an ordinary Ironwood note. What makes it an ASH asset is the
// 512-byte encrypted memo it carries (ZIP 302), readable only with the holder's
// incoming viewing key. The memo carries provenance: the amount, the
// predecessor transaction, and the predecessor's full viewing key.
//
// That last field is the trick. Handing over a spent note's FVK lets the next
// holder decrypt that note, read its memo, and recompute its nullifier —
// proving the note they hold really is its successor. The key is dead the
// moment it is disclosed: it opened exactly one note, which is already spent.
// Provenance travels forward; privacy does not travel backward.
//
// Layout (little-endian):
//
//   lead(1) = 0xFF                                               ZIP 302
//   magic(4)="ASH1" version(1) kind(1)
//   asset_id(8) amount(8) has_prev(1)                            = 24 total
//   if has_prev: prev_txid(32) || fvk_prev(96)                   = 128
//   plan_n(1)
//   plan[i]: beneficiary(32) || amount(8)                        = 40 each
//
// A root carrier is 65 bytes; a transferred one is 153 + 40n. The 512-byte
// field therefore allows n <= 8 outputs per transfer.
//
// WHY BENEFICIARIES ARE NOT NOTE COMMITMENTS. The obvious encoding for a plan
// entry is the recipient's note commitment. It cannot be: a memo is fixed when
// the output is added to the bundle, while cmx depends on rseed, which the
// builder draws inside build(). The memo would have to name a value that does
// not exist yet. So a plan names beneficiaries by
// H(ASH1/bene, recipient_address), which both sender and recipient can compute
// before anything is built.
//
// (The CLAIM record on the public rail does name a cmx, and that is fine: a
// transparent output is assembled after the shielded bundle is built, so the
// commitment is already known by then. The asymmetry is real and worth
// remembering — memos come before build, OP_RETURNs come after.)

import { cat, ascii, eq, hex, le, unle } from './util.js';
import { H } from './hash.js';

export const LEAD = 0xff;            // ZIP 302: arbitrary binary payload
export const MAGIC = ascii('ASH1');
export const VERSION = 0x01;
export const KIND = { CARRIER: 0x01 };
export const MEMO_BYTES = 512;
export const MAX_OUTPUTS = 8;

const HEAD = 24;
const PREV = 128;
const PLAN_ENTRY = 40;

/** a plan entry names a recipient, not a note: H(ASH1/bene, address) */
export async function beneficiary(address) {
  return (await H('ASH1/bene', address)).slice(0, 32);
}

export function encodeCarrier(rec) {
  const hasPrev = rec.prev ? 1 : 0;
  if (!Array.isArray(rec.plan) || rec.plan.length === 0) throw new Error('plan must have at least one entry');
  if (rec.plan.length > MAX_OUTPUTS) throw new Error(`plan has ${rec.plan.length} outputs, max ${MAX_OUTPUTS}`);

  const parts = [
    new Uint8Array([LEAD]),
    MAGIC,
    new Uint8Array([VERSION, KIND.CARRIER]),
    must(rec.assetId, 8, 'assetId'),
    le(rec.amount, 8),
    new Uint8Array([hasPrev]),
  ];
  if (hasPrev) parts.push(must(rec.prev.txid, 32, 'prev.txid'), must(rec.prev.fvk, 96, 'prev.fvk'));
  parts.push(new Uint8Array([rec.plan.length]));
  for (const p of rec.plan) parts.push(must(p.bene, 32, 'plan.bene'), le(p.amount, 8));

  const body = cat(...parts);
  if (body.length > MEMO_BYTES) throw new Error(`carrier memo is ${body.length} bytes, over ${MEMO_BYTES}`);
  return body;
}

export const padMemo = (body) => {
  if (body.length > MEMO_BYTES) throw new Error('payload exceeds the memo field');
  const m = new Uint8Array(MEMO_BYTES);
  m.set(body);
  return m;
};

export function decodeCarrier(memo) {
  if (!(memo instanceof Uint8Array)) return bad('R3', 'not bytes');
  if (memo.length < HEAD) return bad('R3', 'shorter than a carrier header');
  if (memo[0] !== LEAD) {
    return bad('R1', `memo lead byte 0x${memo[0].toString(16).padStart(2, '0')} is not 0xff — ZIP 302 would read this as text`);
  }
  if (!eq(memo.subarray(1, 5), MAGIC)) return bad('R1', `memo magic ${hex(memo.subarray(1, 5))} is not ASH1`);
  const version = memo[5];
  if (version !== VERSION) return bad('R1', `memo version ${version} unknown`);
  const kind = memo[6];
  if (kind !== KIND.CARRIER) return bad('R2', `memo kind 0x${kind.toString(16)} undefined`);

  try {
    let o = 7;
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
      plan.push({ bene: memo.slice(o, o + 32), amount: unle(memo, o + 32, 8) });
      o += PLAN_ENTRY;
    }

    // A memo is a fixed 512-byte field, so anything after the payload must be
    // zero. Trailing bytes would be a second undeclared meaning for one note.
    for (let i = o; i < memo.length; i++) {
      if (memo[i] !== 0) return bad('R3', `non-zero padding at byte ${i}`);
    }

    return {
      ok: true, version, kind, assetId, amount, prev, plan,
      planTotal: plan.reduce((a, p) => a + p.amount, 0n), consumed: o,
    };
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
  lead: 'ZIP 302 lead byte. 0xFF marks the memo as arbitrary binary; anything 0xF4 or below would be decoded as UTF-8 text by every wallet.',
  magic: 'Marks this note as an ASH carrier. A note without it is just ZEC.',
  version: 'Rule-set version for the private rail.',
  kind: 'Payload type. One exists: a carrier.',
  asset_id: 'Which asset this carrier holds, bound to a genesis record on the public rail.',
  amount: 'This carrier\'s amount, in asset base units.',
  has_prev: '0 for a freshly minted carrier (its predecessor is a Solana burn), 1 for a transferred one.',
  prev_txid: 'The Zcash transaction that held the predecessor. Public data; fetching it reveals nothing about you.',
  fvk_prev: 'The predecessor\'s full viewing key, 96 bytes. Opens exactly one note, which is already spent.',
  plan_n: 'How many beneficiaries the predecessor was divided among.',
  plan: 'Every beneficiary of that division, as (H(address), amount). Conservation is checked against this, so a sender cannot quietly mint.',
};
