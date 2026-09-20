// WAX — the envelope.
//
// An envelope is a flat binary record carried in one provably-unspendable
// output of an ordinary Zcash transparent transaction. It is not JSON, it is
// not an `ord` commit/reveal pair, and it never carries a key, a signature or
// an owner. Those three live in the transaction itself:
//
//   ownership     -> the scriptPubKey of the anchor output (a one-time key)
//   authorisation -> the scriptSig that spends the previous anchor
//   uniqueness    -> Zcash consensus, which spends each anchor exactly once
//
// So the envelope only has to carry what the chain cannot already prove: which
// burn is being cited, and how the amount divides. A mint is 36 bytes. A
// 1-in/2-out transfer is 13. For comparison a BRC-20 style JSON transfer is
// ~110 bytes of text and still needs an indexer to arbitrate double-spends.

import { cat, ascii, eq, hex, leBytes, leNum, csRead, csWrite } from './util.js';

export const MAGIC = ascii('WAX1');
export const VERSION = 0x01;

export const OP = { SEAL: 0x01, PASS: 0x02, SNUFF: 0x03, ROOT: 0x04, PARAM: 0x05 };
export const OP_NAME = Object.fromEntries(Object.entries(OP).map(([k, v]) => [v, k]));

export const HEADER = 6; // magic(4) || version(1) || opcode(1)

class Cursor {
  constructor(b) { this.b = b; this.o = 0; }
  take(n) {
    if (this.o + n > this.b.length) throw new RangeError('truncated body');
    const s = this.b.subarray(this.o, this.o + n); this.o += n; return s;
  }
  cs() { const { value, size } = csRead(this.b, this.o); this.o += size; return value; }
  get rest() { return this.b.length - this.o; }
}

// ---------------------------------------------------------------- encode

export function encode(rec) {
  const head = cat(MAGIC, new Uint8Array([VERSION, rec.op]));
  switch (rec.op) {
    case OP.SEAL:
      // burn_ref(16) || slot(6) || amount(compactsize)
      return cat(head, rec.burnRef.subarray(0, 16), leBytes(rec.slot, 6), csWrite(rec.amount));
    case OP.PASS: {
      // n_out(1) || amount(compactsize) * n_out   — the outputs themselves are
      // the new owners, so no keys appear here.
      const outs = rec.amounts.map((a) => csWrite(a));
      return cat(head, new Uint8Array([rec.amounts.length]), ...outs);
    }
    case OP.SNUFF:
      // every seal spent by this transaction is destroyed. No body.
      return head;
    case OP.ROOT:
      // height(4) || live_count(compactsize) || root(32)
      return cat(head, leBytes(rec.height, 4), csWrite(rec.count), rec.root.subarray(0, 32));
    case OP.PARAM: {
      // mint(32) || decimals(1) || sym_len(1) || symbol || policy(1)
      const sym = ascii(rec.symbol);
      return cat(head, rec.mint.subarray(0, 32), new Uint8Array([rec.decimals, sym.length]), sym,
        new Uint8Array([rec.policy ?? 0]));
    }
    default:
      throw new Error('cannot encode opcode 0x' + rec.op.toString(16));
  }
}

// ---------------------------------------------------------------- decode
// Returns { ok:true, ...fields, span } or { ok:false, rule, detail }.
// `span` maps every field to its byte range so a reader can be shown exactly
// which bytes it is trusting.

export function decode(bytes) {
  if (bytes.length < HEADER) return bad('R3', 'shorter than a header');
  if (!eq(bytes.subarray(0, 4), MAGIC)) return bad('R1', 'magic ' + hex(bytes.subarray(0, 4)) + ' is not WAX1');
  const version = bytes[4];
  if (version !== VERSION) return bad('R1', 'version ' + version + ' unknown to this indexer');
  const op = bytes[5];
  if (!OP_NAME[op]) return bad('R2', 'opcode 0x' + op.toString(16).padStart(2, '0') + ' undefined');

  const span = { magic: [0, 4], version: [4, 5], opcode: [5, 6] };
  const c = new Cursor(bytes.subarray(HEADER));
  const at = (start) => [HEADER + start, HEADER + c.o];

  try {
    let out;
    if (op === OP.SEAL) {
      let s = c.o; const burnRef = c.take(16).slice(); span.burn_ref = at(s);
      s = c.o; const slot = Number(leNum(c.take(6))); span.slot = at(s);
      s = c.o; const amount = c.cs(); span.amount = at(s);
      out = { op, burnRef, slot, amount };
    } else if (op === OP.PASS) {
      let s = c.o; const n = c.take(1)[0]; span.n_out = at(s);
      if (n === 0) return bad('R3', 'PASS with zero outputs');
      const amounts = [];
      for (let i = 0; i < n; i++) { s = c.o; amounts.push(c.cs()); span['amount[' + i + ']'] = at(s); }
      out = { op, amounts };
    } else if (op === OP.SNUFF) {
      out = { op };
    } else if (op === OP.ROOT) {
      let s = c.o; const height = Number(leNum(c.take(4))); span.height = at(s);
      s = c.o; const count = Number(c.cs()); span.live_count = at(s);
      s = c.o; const root = c.take(32).slice(); span.root = at(s);
      out = { op, height, count, root };
    } else {
      let s = c.o; const mint = c.take(32).slice(); span.mint = at(s);
      s = c.o; const decimals = c.take(1)[0]; span.decimals = at(s);
      s = c.o; const symLen = c.take(1)[0]; span.sym_len = at(s);
      s = c.o; const symbol = new TextDecoder().decode(c.take(symLen)); span.symbol = at(s);
      s = c.o; const policy = c.take(1)[0]; span.policy = at(s);
      out = { op, mint, decimals, symbol, policy };
    }
    if (c.rest !== 0) return bad('R3', c.rest + ' trailing byte(s) after a complete ' + OP_NAME[op]);
    return { ok: true, version, name: OP_NAME[op], span, bytes, ...out };
  } catch (e) {
    return bad('R3', e.message);
  }
}

const bad = (rule, detail) => ({ ok: false, rule, detail });

// Field descriptions, used by the inspector. Kept next to the format on
// purpose: if the layout moves, the prose moves with it.
export const FIELD_DOC = {
  magic: 'Protocol tag. Four bytes so a scanner can reject a foreign output without parsing it.',
  version: 'Rule-set version. An indexer that does not know this version must ignore the record, never guess at it.',
  opcode: 'What this record does. Five exist; there is no extension byte, because an unknown opcode is a fork.',
  burn_ref: 'First 16 bytes of H(WAX1/burn, solana_signature). 128 bits is past any birthday concern and saves 48 bytes against citing the signature.',
  slot: 'Solana slot, uint48. A lookup hint only — the burn_ref is what binds. A wrong slot costs the indexer a scan, it cannot change the answer.',
  amount: 'Base units, CompactSize. For a SEAL this must equal the burn to the last unit.',
  n_out: 'How many anchors this transfer creates. The keys are the outputs themselves.',
  live_count: 'Number of live seals the publisher claims at this height. Wrong count, wrong root, and the checkpoint is simply not used.',
  height: 'Zcash height this checkpoint describes.',
  root: 'State root over every live seal, sorted by outpoint. Recomputable from public data on both chains.',
  mint: 'Solana mint this asset is parameterised by. The protocol is not hardcoded to one coin.',
  decimals: 'Decimals of the Solana mint, copied so a verifier never has to trust a token list.',
  sym_len: 'Symbol length in bytes.',
  symbol: 'Display symbol. Cosmetic. Two assets may share it; the mint is the identity.',
  policy: 'Policy bits. bit0 sealed-supply (no further SEALs after finalise), bit1 memo rail required.',
};
