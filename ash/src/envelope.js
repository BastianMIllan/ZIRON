// ASH — the public rail.
//
// One transparent OP_RETURN output per ASH transaction on Zcash. Zebra's relay
// policy allows a script of at most 83 bytes (80 bytes of pushed data) and at
// most ONE OP_RETURN output per transaction, so every record here is designed
// to fit in 80 bytes and a transaction never carries two.
//
// The public rail exists for exactly one reason: a carrier note is shielded,
// so nobody can see that a burn was already claimed. Without a public marker a
// burner could mint two carriers from one burn and sell both, and neither buyer
// could detect the other. The CLAIM record is that marker. It is the only thing
// about an ASH asset that is public after issuance.

import { cat, ascii, eq, hex, le, unle } from './util.js';

export const MAGIC = ascii('ASH1');
export const VERSION = 0x01;
export const MAX_OP_RETURN_DATA = 80;   // Zebra: script <= 83 bytes, one per tx

export const OP = { GENESIS: 0x01, CLAIM: 0x02, CHECKPOINT: 0x03, PASS: 0x04, CLAIM_T: 0x05 };
export const OP_NAME = Object.fromEntries(Object.entries(OP).map(([k, v]) => [v, k]));

export const HEADER = 6;   // magic(4) || version(1) || opcode(1)
/** A ticker is a convenience, not an identity — the mint is the identity, and
 *  two assets may carry the same symbol. Eight bytes is enough for a ticker and
 *  keeps GENESIS comfortably inside the data-carrier budget. */
export const MAX_SYMBOL = 8;

// ---------------------------------------------------------------- encode

export function encode(rec) {
  const head = cat(MAGIC, new Uint8Array([VERSION, rec.op]));
  let out;
  switch (rec.op) {
    case OP.GENESIS: {
      // mint(32) || decimals(1) || rate_num(4) || rate_den(4) || flags(1)
      //   || sym_len(1) || symbol(0..8)                      = 49..57 B
      const sym = ascii(rec.symbol ?? '');
      if (sym.length > MAX_SYMBOL) throw new Error(`symbol is ${sym.length} bytes, max ${MAX_SYMBOL}`);
      out = cat(head,
        must(rec.mint, 32, 'mint'),
        new Uint8Array([rec.decimals]),
        le(rec.rateNum, 4), le(rec.rateDen, 4),
        new Uint8Array([rec.flags ?? 0, sym.length]), sym);
      break;
    }
    case OP.CLAIM_T:
      // asset_id(8) || burn_ref(16) || recipient hash160(20) = 50 B
      //
      // The transparent claim. It credits a t-address instead of committing to
      // a shielded note, which is the whole difference between v1 and v2: a
      // transparent transaction needs no proof, no note witness and no tree
      // anchor, so it can be built and signed today. What it gives up is
      // privacy — this record says publicly who was credited.
      out = cat(head,
        must(rec.assetId, 8, 'asset_id'),
        must(rec.burnRef, 16, 'burn_ref'),
        must(rec.recipient, 20, 'recipient'));
      break;
    case OP.CLAIM:
      // asset_id(8) || burn_ref(16) || cmx(32) = 62 B
      out = cat(head,
        must(rec.assetId, 8, 'assetId'),
        must(rec.burnRef, 16, 'burnRef'),
        must(rec.cmx, 32, 'cmx'));
      break;
    case OP.CHECKPOINT:
      // height(4) || count(4) || root(32) = 46 B
      out = cat(head, le(rec.height, 4), le(rec.count, 4), must(rec.root, 32, 'root'));
      break;
    case OP.PASS:
      // plan_hash(32) = 38 B. Only a SPLIT needs this; see the note below.
      out = cat(head, must(rec.planHash, 32, 'planHash'));
      break;
    default:
      throw new Error(`cannot encode opcode 0x${Number(rec.op).toString(16)}`);
  }
  if (out.length > MAX_OP_RETURN_DATA) {
    throw new Error(`${OP_NAME[rec.op]} is ${out.length} bytes, over the ${MAX_OP_RETURN_DATA}-byte data limit`);
  }
  return out;
}

const must = (b, n, name) => {
  if (!(b instanceof Uint8Array) || b.length !== n) throw new Error(`${name} must be ${n} bytes`);
  return b;
};

/**
 * Does this payload even claim to be ASH? Other protocols put data in
 * OP_RETURN too, and one of theirs is not a malformed record of ours — it is
 * none of our business. decode() checks the length before the magic, so it
 * answers R3 for a short foreign payload; anything deciding whether a payload
 * is ours must ask this instead.
 */
export const isAsh = (bytes) =>
  bytes instanceof Uint8Array && bytes.length >= HEADER && eq(bytes.subarray(0, 4), MAGIC);

// ---------------------------------------------------------------- decode
// { ok:true, ...fields, span } or { ok:false, rule, detail }

export function decode(bytes) {
  if (!(bytes instanceof Uint8Array)) return bad('R3', 'not bytes');
  if (bytes.length > MAX_OP_RETURN_DATA) return bad('R3', `${bytes.length} bytes exceeds the data-carrier limit`);
  if (bytes.length < HEADER) return bad('R3', 'shorter than a header');
  if (!eq(bytes.subarray(0, 4), MAGIC)) return bad('R1', `magic ${hex(bytes.subarray(0, 4))} is not ASH1`);
  const version = bytes[4];
  if (version !== VERSION) return bad('R1', `version ${version} unknown to this indexer`);
  const op = bytes[5];
  if (!OP_NAME[op]) return bad('R2', `opcode 0x${op.toString(16).padStart(2, '0')} undefined`);

  const span = { magic: [0, 4], version: [4, 5], opcode: [5, 6] };
  const body = bytes.subarray(HEADER);
  const field = (name, off, len) => { span[name] = [HEADER + off, HEADER + off + len]; return body.subarray(off, off + len); };
  const need = (n) => { if (body.length !== n) throw new RangeError(`${OP_NAME[op]} body must be ${n} bytes, got ${body.length}`); };

  try {
    let out;
    if (op === OP.GENESIS) {
      if (body.length < 43) return bad('R3', `GENESIS body is ${body.length} bytes, minimum 43`);
      const symLen = body[42];
      if (symLen > MAX_SYMBOL) return bad('R3', `symbol declares ${symLen} bytes, max ${MAX_SYMBOL}`);
      need(43 + symLen);
      out = {
        op,
        mint: field('mint', 0, 32).slice(),
        decimals: field('decimals', 32, 1)[0],
        rateNum: Number(unle(field('rate_num', 33, 4))),
        rateDen: Number(unle(field('rate_den', 37, 4))),
        flags: field('flags', 41, 1)[0],
        symLen: field('sym_len', 42, 1)[0],
        symbol: new TextDecoder().decode(field('symbol', 43, symLen)),
      };
      if (out.rateDen === 0) return bad('R3', 'rate denominator is zero');
      if (!/^[ -~]*$/.test(out.symbol)) return bad('R3', 'symbol must be printable ASCII');
    } else if (op === OP.CLAIM) {
      need(56);
      out = {
        op,
        assetId: field('asset_id', 0, 8).slice(),
        burnRef: field('burn_ref', 8, 16).slice(),
        cmx: field('cmx', 24, 32).slice(),
      };
    } else if (op === OP.CLAIM_T) {
      need(44);
      out = {
        op,
        assetId: field('asset_id', 0, 8).slice(),
        burnRef: field('burn_ref', 8, 16).slice(),
        recipient: field('recipient', 24, 20).slice(),
      };
    } else if (op === OP.CHECKPOINT) {
      need(40);
      out = {
        op,
        height: Number(unle(field('height', 0, 4))),
        count: Number(unle(field('count', 4, 4))),
        root: field('root', 8, 32).slice(),
      };
    } else {
      need(32);
      out = { op, planHash: field('plan_hash', 0, 32).slice() };
    }
    return { ok: true, version, name: OP_NAME[op], span, bytes, ...out };
  } catch (e) {
    return bad('R3', e.message);
  }
}

const bad = (rule, detail) => ({ ok: false, rule, detail });

export const FIELD_DOC = {
  magic: 'Protocol tag. Four bytes, so a scanner can reject a foreign OP_RETURN without parsing it.',
  version: 'Rule-set version. An indexer that meets a version it does not know must ignore the record, never guess.',
  opcode: 'Which record this is. Four exist. There is no extension opcode, because a new one changes what supply means.',
  mint: 'The Solana mint this asset is bound to. Another mint is another asset, not a bigger one.',
  decimals: 'Decimals of the Solana mint, copied so a verifier never has to trust a token list.',
  rate_num: 'Issuance rate numerator: asset units minted per burned base unit.',
  rate_den: 'Issuance rate denominator. Fixed at genesis, so issuance cannot be renegotiated later.',
  flags: 'Policy bits. bit0 sealed (no further claims), bit1 memo rail required.',
  sym_len: 'Length of the ticker, 0 to 8 bytes.',
  symbol: 'A display ticker. Cosmetic and not unique — two assets may share one. The mint is the identity and the asset_id is the handle.',
  asset_id: 'First 8 bytes of H(ASH1/asset, genesis_txid). Identifies the asset without repeating 32 bytes of mint.',
  burn_ref: 'First 16 bytes of H(ASH1/burn, solana_signature). 128 bits is past any birthday concern and saves 48 bytes against citing the signature.',
  cmx: 'The note commitment of the carrier created in this same transaction. This is what makes a double claim visible: the marker names one specific note, publicly.',
  height: 'Zcash height this checkpoint describes.',
  count: 'Number of claims the publisher counted at that height.',
  root: 'Merkle root over the claim ledger. Anyone may publish one; a wrong one is ignored, not fought over.',
  plan_hash: 'Commits to how a carrier was divided: H(ASH1/plan, nullifier || n || (cmx, amount)*n). Present only on a SPLIT. It is what stops a splitter showing two recipients two different divisions of the same note — both would verify locally otherwise, and the note would pay out twice.',
};

// A whole transfer (one carrier in, one carrier out) publishes NOTHING on the
// public rail: the successor is fixed by the circuit and its amount must equal
// its predecessor's, so there is nothing to equivocate about. Such a transfer
// is an ordinary Ironwood transaction and is indistinguishable from any other.
//
// A SPLIT is different. Its recipients each read their own encrypted memo, so a
// dishonest splitter could hand each of them a different division that sums
// correctly in isolation. One 38-byte public commitment per split removes that,
// at the cost of making splits publicly countable: an observer learns that an
// ASH split happened at some height, and learns neither the asset, the parties,
// the amounts, nor which notes were involved.
