// ASH — client-side validation.
//
// You verify your own history and nobody else's. Starting from the note you
// hold, walk backwards hop by hop to the Solana burn that created it. Each hop
// hands you the previous note's full viewing key, which lets you decrypt that
// one note and recompute its nullifier; finding that nullifier on chain proves
// the note was genuinely consumed by the transaction that produced yours.
//
// Cost is linear in the length of YOUR lineage, not in the size of the chain,
// and no third party is consulted at any point. Everything below is either
// public chain data or something the sender handed you inside an encrypted
// memo. There is no server in this file.

import { decodeCarrier, beneficiary } from './memo.js';
import { decode as decodeEnvelope, OP } from './envelope.js';
import { H, TAG } from './hash.js';
import { cat, hex, le, unhex } from './util.js';

export const MAX_HOPS = 4096;

/**
 * Commitment a splitter must publish so that one carrier cannot be divided two
 * different ways for two different recipients.
 *   H(ASH1/plan, nullifier_spent || n || (bene_i || amount_i) * n)
 */
export async function planHash(spentNullifier, plan) {
  const parts = [spentNullifier, new Uint8Array([plan.length])];
  for (const p of plan) parts.push(p.bene, le(p.amount, 8));
  return H(TAG.PLAN, cat(...parts));
}

const fail = (rule, detail, hops) => ({ ok: false, rule, detail, hops });

/**
 * @param note   { cmx, memo, rho, address }  your note, already decrypted
 * @param txid   the Zcash transaction that created it
 * @param deps   { zcash, solana, crypto, ledger? }
 *
 *   zcash.tx(txid)            -> { txid, height, confirmations, opReturn, nullifiers[hex], outputs[{cmx hex}] }
 *   solana.burn(burnRefHex)   -> { signature, slot, mint, amount, finalized, ok } | null
 *   crypto.detect(fvk, tx)    -> { cmx, memo, rho } | null     the carrier this FVK can read
 *   crypto.nullifier(fvk, n)  -> Uint8Array(32)
 *   ledger                    -> optional claim-ledger state, for the R5 check
 */
export async function verifyLineage(note, txid, deps) {
  const { zcash, solana, crypto } = deps;
  const hops = [];

  let current = { cmx: note.cmx, memo: note.memo, rho: note.rho, address: note.address };
  let currentTxid = txid;
  let assetId = null;

  for (let depth = 0; depth < MAX_HOPS; depth++) {
    const m = decodeCarrier(current.memo);
    if (!m.ok) return fail(m.rule, `hop ${depth}: ${m.detail}`, hops);

    if (assetId === null) assetId = hex(m.assetId);
    else if (hex(m.assetId) !== assetId) {
      return fail('R8', `hop ${depth}: asset changes mid-lineage`, hops);
    }

    const tx = await zcash.tx(currentTxid);
    if (!tx) return fail('R9', `hop ${depth}: transaction ${currentTxid.slice(0, 12)}… not found`, hops);

    // R12 — this note's beneficiary must appear in the plan its predecessor
    // declared, at the amount it claims to be worth. `bene` rather than `cmx`
    // because a memo is fixed before the bundle is built (see memo.js).
    const myBene = hex(await beneficiary(current.address));
    const mine = m.plan.find((p) => hex(p.bene) === myBene);
    if (!mine) return fail('R12', `hop ${depth}: this recipient is not in the declared plan`, hops);
    if (mine.amount !== m.amount) {
      return fail('R12', `hop ${depth}: plan allots ${mine.amount}, memo claims ${m.amount}`, hops);
    }

    // The other beneficiaries are deliberately NOT checked against the chain.
    // They cannot be: a plan names recipients, and recipients are not public.
    // Nothing is lost — conservation below caps the total, and the public plan
    // commitment makes the division single-valued. A sender who allots value to
    // an address nobody holds has only destroyed their own.

    const hop = {
      depth, txid: currentTxid, height: tx.height,
      cmx: hex(current.cmx), amount: m.amount, assetId, outputs: m.plan.length,
    };

    // ---------------- root: the lineage ends at a Solana burn ----------------
    if (!m.prev) {
      if (!tx.opReturn) return fail('R7', `hop ${depth}: a root carrier whose transaction has no CLAIM`, hops);
      const env = decodeEnvelope(tx.opReturn);
      if (!env.ok) return fail(env.rule, `hop ${depth}: ${env.detail}`, hops);
      if (env.op !== OP.CLAIM) return fail('R7', `hop ${depth}: root transaction carries ${env.name}, not CLAIM`, hops);
      if (hex(env.cmx) !== hex(current.cmx)) {
        return fail('R7', `hop ${depth}: the CLAIM names ${hex(env.cmx).slice(0, 12)}…, not this note`, hops);
      }
      if (hex(env.assetId) !== assetId) {
        return fail('R8', `hop ${depth}: CLAIM asset ${hex(env.assetId)} does not match the memo`, hops);
      }

      const refHex = hex(env.burnRef);
      const burn = await solana.burn(refHex);
      if (!burn) return fail('R4', `hop ${depth}: burn ${refHex.slice(0, 12)}… resolves to nothing`, hops);
      if (!burn.ok) return fail('R4', `hop ${depth}: the cited Solana transaction failed`, hops);
      if (!burn.finalized) return fail('R13', `hop ${depth}: burn is not finalized`, hops);

      const asset = deps.ledger?.assets?.get(assetId);
      if (asset) {
        if (burn.mint !== asset.mint) {
          return fail('R8', `hop ${depth}: burn is of a different mint`, hops);
        }
        // R6 — the carrier may be worth exactly the burn times the genesis rate.
        const entitled = (burn.amount * BigInt(asset.rateNum)) / BigInt(asset.rateDen);
        const total = m.plan.reduce((a, p) => a + p.amount, 0n);
        if (total !== entitled) {
          return fail('R6', `hop ${depth}: burned ${burn.amount} entitles ${entitled}, carrier claims ${total}`, hops);
        }
      }

      // R5 — somebody else may have claimed this burn first.
      const winner = deps.ledger?.claims?.get(refHex);
      if (winner && winner.txid !== currentTxid) {
        return fail('R5', `hop ${depth}: burn was claimed first at height ${winner.height} by ${winner.txid.slice(0, 12)}…`, hops);
      }

      hops.push({ ...hop, kind: 'claim', burnRef: refHex, burn });
      return { ok: true, assetId, amount: m.amount, hops: hops.reverse(), root: { burnRef: refHex, burn } };
    }

    // ---------------- ordinary hop: verify the predecessor ----------------
    const prevTx = await zcash.tx(hex(m.prev.txid));
    if (!prevTx) return fail('R9', `hop ${depth}: predecessor ${hex(m.prev.txid).slice(0, 12)}… not found`, hops);

    // R9 — the supplied viewing key must actually open a carrier in that
    // transaction. A fabricated key cannot decrypt a note it does not own.
    const prevNote = await crypto.detect(m.prev.fvk, prevTx);
    if (!prevNote) {
      return fail('R9', `hop ${depth}: the supplied viewing key opens no carrier in ${hex(m.prev.txid).slice(0, 12)}…`, hops);
    }
    const pm = decodeCarrier(prevNote.memo);
    if (!pm.ok) return fail(pm.rule, `hop ${depth}: predecessor memo: ${pm.detail}`, hops);

    // R11 — the division must conserve value.
    const total = m.plan.reduce((a, p) => a + p.amount, 0n);
    if (total !== pm.amount) {
      return fail('R11', `hop ${depth}: predecessor held ${pm.amount}, plan pays out ${total}`, hops);
    }

    // R10 — the predecessor must actually have been spent by this transaction.
    const nf = await crypto.nullifier(m.prev.fvk, prevNote);
    const nfHex = hex(nf);
    if (!(tx.nullifiers ?? []).includes(nfHex)) {
      return fail('R10', `hop ${depth}: predecessor's nullifier does not appear in this transaction — it was never spent here`, hops);
    }

    // R10 (primary) — Ironwood sets a created note's rho to the nullifier of
    // the note spent in the same action, so the primary successor is fixed by
    // the circuit. Siblings ride on the plan instead.
    const isPrimary = hex(current.rho ?? new Uint8Array(32)) === nfHex;
    if (!isPrimary && m.plan.length === 1) {
      return fail('R10', `hop ${depth}: sole successor is not the same-action successor`, hops);
    }

    // R15 — a split must be publicly committed, or the splitter could have
    // shown a different division to a different recipient.
    if (m.plan.length > 1) {
      const want = await planHash(nf, m.plan);
      if (!tx.opReturn) return fail('R15', `hop ${depth}: a split with no public plan commitment`, hops);
      const env = decodeEnvelope(tx.opReturn);
      if (!env.ok || env.op !== OP.PASS) {
        return fail('R15', `hop ${depth}: a split whose transaction carries no PASS commitment`, hops);
      }
      if (hex(env.planHash) !== hex(want)) {
        return fail('R15', `hop ${depth}: the published plan commitment does not match this division`, hops);
      }
    }

    hops.push({ ...hop, kind: isPrimary ? 'primary' : 'sibling', nullifier: nfHex, prevTxid: hex(m.prev.txid) });

    current = { cmx: prevNote.cmx, memo: prevNote.memo, rho: prevNote.rho, address: prevNote.address };
    currentTxid = hex(m.prev.txid);
  }

  return fail('R3', `lineage exceeds ${MAX_HOPS} hops`, hops);
}
