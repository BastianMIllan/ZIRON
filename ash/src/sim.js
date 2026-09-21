// ASH — a simulated Ironwood, for running the protocol end to end.
//
// WHAT IS REAL IN THIS FILE: the action structure. Each action carries exactly
// one spend and one output, and a created note's rho is set to the nullifier of
// the note spent in the same action. That is the property ASH stands on, and it
// is modelled here exactly as ZIP 229 describes it, because if it is modelled
// loosely the verifier gets tested against a fiction.
//
// WHAT IS A STAND-IN: the primitives. Real Ironwood commitments are Sinsemilla,
// real nullifiers are Poseidon over Pallas, real note encryption is
// ChaCha20Poly1305 over an ECDH secret. Here each is a tagged SHA-256 with the
// same inputs and the same interface. Every stand-in is behind the `crypto`
// object the verifier already takes, so swapping in the orchard crate is a
// change to this file and nothing else. Nothing in src/verify.js, src/memo.js,
// src/envelope.js or src/indexer.js knows which one it is talking to.

import { H, TAG, burnRef as computeBurnRef, assetId as computeAssetId } from './hash.js';
import { encode, OP } from './envelope.js';
import { encodeCarrier, padMemo, decodeCarrier, beneficiary } from './memo.js';
import { planHash } from './verify.js';
import { cat, hex, unhex, le, b58, ascii } from './util.js';

const STAND_IN = {
  ADDR: 'ASH1/sim/addr',
  IVK: 'ASH1/sim/ivk',
  NK: 'ASH1/sim/nk',
  CMX: 'ASH1/sim/cmx',
  NF: 'ASH1/sim/nf',
};

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ── the stand-in crypto ────────────────────────────────────────────

export const SimCrypto = {
  async ivk(fvk) { return (await H(STAND_IN.IVK, fvk)).slice(0, 32); },
  /** the recipient's diversified address. Real: d || pk_d, 43 bytes. */
  async address(fvk) { return (await H(STAND_IN.ADDR, fvk)).slice(0, 32); },
  async nk(fvk) { return (await H(STAND_IN.NK, fvk)).slice(0, 32); },

  /** note commitment. Binds recipient, value and rho — never the memo, which
   *  travels in the ciphertext, exactly as in Orchard/Ironwood. */
  async cmx(note) {
    return H(STAND_IN.CMX, note.ivk, le(note.value, 8), note.rho, note.rseed);
  },

  /** nf = F(nk, rho, psi, cm). psi is derived from rseed, as in ZIP 212/2005. */
  async nullifier(fvk, note) {
    const nk = await this.nk(fvk);
    const psi = (await H('ASH1/sim/psi', note.rseed)).slice(0, 32);
    const cm = await this.cmx(note);
    return H(STAND_IN.NF, nk, note.rho, psi, cm);
  },

  /** find the carrier in `tx` that this viewing key can open */
  async detect(fvk, tx) {
    const ivk = await this.ivk(fvk);
    const want = hex(ivk);
    for (const action of tx.actions ?? []) {
      const o = action.output;
      if (!o || o.toIvk !== want) continue;
      const note = { ivk, value: o.value, rho: o.rho, rseed: o.rseed };
      // The returned object must itself be a valid note: the verifier hands it
      // straight back to nullifier(), and a missing field there would hash to
      // garbage rather than fail loudly.
      return { ...note, cmx: await this.cmx(note), memo: o.memo, address: await this.address(fvk), note };
    }
    return null;
  },
};

// ── the simulated chains ───────────────────────────────────────────

export class SimChain {
  constructor(seed = 0x41534831) {          // 'ASH1'
    this.rng = mulberry32(seed);
    this.height = 3_512_900;                // Zcash, post-NU6.3
    this.slot = 448_839_000;                // Solana
    this.txs = [];
    this.burns = new Map();                 // burn_ref hex -> burn
    this.wallets = [];
    this.asset = null;          // the most recently registered asset
    this.assets = [];           // every asset registered on this chain
    this.notes = new Map();                 // cmx hex -> { fvk, value, amount, txid }
  }

  bytes(n) {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = Math.floor(this.rng() * 256);
    return out;
  }
  pick(a) { return a[Math.floor(this.rng() * a.length)]; }
  between(lo, hi) { return lo + Math.floor(this.rng() * (hi - lo)); }

  wallet(label) {
    const w = { label, fvk: this.bytes(96) };
    this.wallets.push(w);
    return w;
  }

  /** a wallet's receiving address, and the plan key derived from it */
  async addressOf(w) { return SimCrypto.address(w.fvk); }
  async beneOf(w) { return beneficiary(await SimCrypto.address(w.fvk)); }

  /** a Solana burn of the registered mint */
  async burn(amount, { ok = true, finalized = true, mint } = {}) {
    const sigBytes = this.bytes(64);
    const signature = b58(sigBytes);
    this.slot += this.between(20, 600);
    const burn = {
      burnRef: hex((await computeBurnRef(sigBytes))),
      signature, slot: this.slot, amount,
      mint: mint ?? this.asset.mint,
      mintB58: b58(unhex(mint ?? this.asset.mint)),
      decimals: 6, ok, finalized, memos: [`ASH1|${this.asset?.assetId ?? ''}`], tagged: true,
      // What the burner committed to. Fixed on Solana at burn time and not
      // changeable afterwards, which is the whole point of R16. bindBurn()
      // stands in for the burner having chosen it before they burned.
      intent: { assetId: this.asset?.assetId ?? null, nullifier: null, address: null },
    };
    this.burns.set(burn.burnRef, burn);
    return burn;
  }

  /**
   * Name the commitment this burn may be claimed with.
   *
   * On a real chain this is inside the Solana memo, decided before the burn is
   * signed and immutable after. The simulator lets a claim fill it in the
   * first time only, because that models a burner who knew their own note --
   * and leaves a burn already bound to someone else unclaimable by anybody
   * else, which is what R16 has to guarantee.
   */
  bindBurn(burn, target, assetId = null) {
    if (burn.intent?.nullifier || burn.intent?.address) return burn;
    const id = assetId ?? burn.intent?.assetId ?? null;
    // Same two shapes the memo carries: 64 hex is a nullifier a shielded claim
    // must reveal, anything else is a transparent address to credit.
    const shielded = /^[0-9a-f]{64}$/i.test(String(target ?? ''));
    burn.intent = {
      assetId: id,
      nullifier: shielded ? String(target).toLowerCase() : null,
      address: shielded ? null : (target ?? null),
    };
    burn.memos = [`ASH1|${id ?? ''}|${target}`];
    return burn;
  }

  /** build a Zcash transaction. `spends` are cmx-hexes of notes being consumed. */
  async tx({ opReturn = null, spends = [], outputs = [], label = null, confirmations = 24, gap = null }) {
    this.height += gap ?? this.between(1, 3);
    const txid = hex(this.bytes(32));
    const actions = [];
    const nullifiers = [];

    // One action per spend. An output with no real spend still needs an action,
    // so it is paired with a dummy spend whose nullifier is random — exactly
    // what a wallet does when it has more outputs than inputs.
    const n = Math.max(spends.length, outputs.length);
    for (let i = 0; i < n; i++) {
      const spentCmx = spends[i] ?? null;
      let nf;
      if (spentCmx) {
        const held = this.notes.get(spentCmx);
        if (!held) throw new Error(`sim: spending an unknown note ${spentCmx.slice(0, 12)}`);
        nf = await SimCrypto.nullifier(held.fvk, held.note);
      } else {
        nf = this.bytes(32);                       // dummy spend
      }
      nullifiers.push(hex(nf));

      const out = outputs[i];
      let outRec = null;
      if (out) {
        // THE property: rho of the created note is the nullifier of the note
        // spent in this same action.
        const rho = nf;
        const rseed = this.bytes(32);
        const ivk = await SimCrypto.ivk(out.fvk);
        const note = { ivk, value: out.value ?? 5460n, rho, rseed };
        const cmx = await SimCrypto.cmx(note);
        outRec = {
          toIvk: hex(ivk), value: note.value, rho, rseed,
          memo: out.memo ?? new Uint8Array(512), cmx,
        };
        this.notes.set(hex(cmx), { fvk: out.fvk, note, amount: out.amount ?? 0n, txid });
        out.cmx = cmx;
      }
      actions.push({ index: i, nullifier: nf, output: outRec });
    }

    const tx = {
      txid, height: this.height, confirmations, label,
      opReturn, actions, nullifiers,
      outputs: actions.filter((a) => a.output).map((a) => ({ cmx: hex(a.output.cmx) })),
      outputCmx: actions.filter((a) => a.output).map((a) => hex(a.output.cmx)),
      index: this.txs.length,
    };
    this.txs.push(tx);
    return tx;
  }

  // ---------------------------------------------------------------- flows

  /** register the asset: one GENESIS record on the public rail */
  async genesis({ symbol = 'MEME', decimals = 6, rateNum = 1, rateDen = 1, flags = 0, mint } = {}) {
    // Anyone may register any mint. Passing an existing `mint` is how the tests
    // model a squatter registering somebody else's token.
    const mintBytes = mint ? unhex(mint) : this.bytes(32);
    const tx = await this.tx({
      opReturn: encode({ op: OP.GENESIS, mint: mintBytes, decimals, rateNum, rateDen, flags, symbol }),
      label: 'genesis', gap: 0,
    });
    const asset = {
      assetId: hex((await computeAssetId(unhex(tx.txid)))),
      mint: hex(mintBytes), mintB58: b58(mintBytes), symbol, decimals, rateNum, rateDen, flags,
      genesisTxid: tx.txid,
    };
    this.assets.push(asset);
    this.asset = asset;
    return asset;
  }

  /**
   * Claim a burn: one transaction carrying the public CLAIM marker and the
   * shielded carrier it names. The burner does this themselves — there is no
   * minter in the protocol and none in this function.
   */
  async claim(burn, owner, { amountOverride = null, cmxOverride = null, label = 'claim', confirmations = 24, asset = null } = {}) {
    const a = asset ?? this.asset;
    const amount = amountOverride ?? (burn.amount * BigInt(a.rateNum)) / BigInt(a.rateDen);

    // The memo has to name the carrier's own commitment, but the commitment
    // depends on the memo only through the ciphertext, not the note — so build
    // the note first, then attach the memo. This mirrors how a real wallet
    // orders it: commit to the note, encrypt the memo to the recipient.
    const probe = { fvk: owner.fvk, value: 5460n, amount };
    const tx = await this.tx({ spends: [], outputs: [probe], label, confirmations });
    const cmx = probe.cmx;

    const memo = padMemo(encodeCarrier({
      assetId: unhex(a.assetId), amount, prev: null,
      plan: [{ bene: await this.beneOf(owner), amount }],
    }));
    tx.actions[0].output.memo = memo;

    // The burner names, on Solana before burning, the nullifier their claim
    // will spend. Bind it here if nobody has, which is the honest case; a burn
    // already bound stays bound.
    this.bindBurn(burn, tx.nullifiers?.[0], a.assetId);

    tx.opReturn = encode({
      op: OP.CLAIM,
      assetId: unhex(a.assetId),
      burnRef: unhex(burn.burnRef),
      cmx: cmxOverride ?? cmx,
    });
    this.notes.get(hex(cmx)).amount = amount;
    return { tx, cmx, amount };
  }

  /** whole transfer: one carrier in, one out. Publishes nothing. */
  async pass(fromCmxHex, to, { label = 'pass' } = {}) {
    const held = this.notes.get(fromCmxHex);
    if (!held) throw new Error('sim: unknown carrier');
    const prevMemo = this.memoOf(fromCmxHex);
    const amount = held.amount;

    const out = { fvk: to.fvk, value: 5460n, amount };
    const tx = await this.tx({ spends: [fromCmxHex], outputs: [out], label });

    const memo = padMemo(encodeCarrier({
      assetId: unhex(this.asset.assetId), amount,
      prev: { txid: unhex(held.txid), fvk: held.fvk },
      plan: [{ bene: await this.beneOf(to), amount }],
    }));
    tx.actions[0].output.memo = memo;
    this.notes.get(hex(out.cmx)).amount = amount;
    return { tx, cmx: out.cmx, amount };
  }

  /**
   * Split: one carrier into several. This is the case that needs a public
   * commitment, because each recipient reads a different encrypted memo.
   */
  async split(fromCmxHex, parts, { label = 'split', omitCommitment = false, forgePlanFor = null, commitPlanIndex = 0 } = {}) {
    const held = this.notes.get(fromCmxHex);
    if (!held) throw new Error('sim: unknown carrier');
    const total = parts.reduce((a, p) => a + p.amount, 0n);
    if (total !== held.amount && !forgePlanFor) {
      throw new Error(`sim: split does not conserve (${total} vs ${held.amount})`);
    }

    const outs = parts.map((p) => ({ fvk: p.to.fvk, value: 5460n, amount: p.amount }));
    const tx = await this.tx({ spends: [fromCmxHex], outputs: outs, label });
    const nf = tx.actions[0].nullifier;

    const plan = [];
    for (let i = 0; i < parts.length; i++) {
      plan.push({ bene: await this.beneOf(parts[i].to), amount: parts[i].amount });
    }
    for (let i = 0; i < outs.length; i++) {
      const shown = forgePlanFor?.(i, plan) ?? plan;
      tx.actions[i].output.memo = padMemo(encodeCarrier({
        assetId: unhex(this.asset.assetId), amount: parts[i].amount,
        prev: { txid: unhex(held.txid), fvk: held.fvk },
        plan: shown,
      }));
      this.notes.get(hex(outs[i].cmx)).amount = parts[i].amount;
    }
    if (!omitCommitment) {
      // An equivocating splitter can only publish ONE commitment, however many
      // different stories it tells in the memos. That is the point of R15.
      const committed = forgePlanFor ? forgePlanFor(commitPlanIndex, plan) : plan;
      tx.opReturn = encode({ op: OP.PASS, planHash: await planHash(nf, committed) });
    }
    return { tx, cmxs: outs.map((o) => o.cmx), nf };
  }

  memoOf(cmxHex) {
    for (const tx of this.txs) {
      for (const a of tx.actions) {
        if (a.output && hex(a.output.cmx) === cmxHex) return a.output.memo;
      }
    }
    return null;
  }

  // ---------------------------------------------------------------- sources

  zcashSource() {
    // A live view, not a snapshot: transactions created after this call must
    // still be visible, or a verifier gets R9 for a predecessor that exists.
    return { tx: async (txid) => this.txs.find((t) => t.txid === txid) ?? null };
  }
  solanaSource() {
    return { burn: async (ref) => this.burns.get(ref) ?? null };
  }
  records() {
    return this.txs.filter((t) => t.opReturn).map((t) => ({
      txid: t.txid, height: t.height, index: t.index,
      confirmations: t.confirmations, opReturn: t.opReturn, outputCmx: t.outputCmx,
      nullifiers: t.nullifiers,
    }));
  }
}
