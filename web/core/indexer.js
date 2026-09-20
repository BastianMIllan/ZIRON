// WAX — the indexer.
//
// A pure function from (Solana burns, Zcash transactions) to a set of live
// seals and one 32-byte root. No database, no clock, no key, no opinion. Feed
// it the same two chains twice and it returns the same root twice; feed it
// somebody's forgery and it returns the same root it returned before.
//
// This exact file runs in the browser terminal and under node. "Rebuild it
// yourself" is one import, not an invitation to reimplement a spec.

import { decode, OP } from './codec.js';
import { H, TAG } from './hash.js';
import { cat, hex, leBytes, unhex } from './util.js';

export const DEPTH = 10; // Zcash confirmations before a record is applied

export function createState(asset) {
  return {
    asset,                 // { mint, decimals, symbol, policy, registered }
    seals: new Map(),      // outpoint "txid:vout" -> seal
    claimed: new Map(),    // burn_ref hex -> outpoint that claimed it (permanent)
    history: [],           // every record ever offered, accepted or not
    supply: 0n,            // sum of live seal amounts
    burned: 0n,            // sum of rooted burns seen on Solana
    sealed: 0n,            // sum ever sealed (supply + snuffed)
    snuffed: 0n,
    accepted: 0,
    rejected: 0,
    height: 0,
  };
}

const outpoint = (txid, vout) => `${txid}:${vout}`;

// ---------------------------------------------------------------- apply
//
// tx = {
//   txid, height, confirmations,
//   envelope: Uint8Array | null,     // the data output's payload
//   anchors:  [{ vout, keyhash, addr, value }],   // spendable outputs, in order
//   spends:   [{ txid, vout }],                   // what this tx consumed
// }
// ctx = { burns: Map(burnRefHex -> burn), depth }

export async function applyTx(state, tx, ctx = {}) {
  const depth = ctx.depth ?? DEPTH;
  const burns = ctx.burns ?? new Map();
  const note = (verdict) => {
    const entry = {
      ...verdict, txid: tx.txid, height: tx.height, at: state.history.length,
      raw: tx.envelope, label: tx.label ?? null, ts: tx.ts ?? null,
    };
    state.history.push(entry);
    if (entry.ok) state.accepted++; else state.rejected++;
    return entry;
  };

  if (!tx.envelope) return null;              // not ours; not an error
  const env = decode(tx.envelope);
  if (!env.ok) return note({ ok: false, rule: env.rule, detail: env.detail, name: '???' });
  if ((tx.confirmations ?? depth) < depth) {
    return note({ ok: false, rule: 'R13', detail: `${tx.confirmations} of ${depth} confirmations`, name: env.name, env });
  }

  switch (env.op) {
    case OP.PARAM: {
      state.asset = {
        mint: hex(env.mint), decimals: env.decimals, symbol: env.symbol,
        policy: env.policy, registered: tx.height,
      };
      return note({ ok: true, name: env.name, env, effect: `asset ${env.symbol} registered` });
    }

    case OP.SEAL: {
      if (!state.asset?.registered) return note({ ok: false, rule: 'R12', detail: 'no PARAM record yet', name: env.name, env });
      if (state.asset.policy & 0x01 && state.finalised) {
        return note({ ok: false, rule: 'R14', detail: 'supply finalised', name: env.name, env });
      }
      const ref = hex(env.burnRef);
      const burn = burns.get(ref);
      if (!burn || !burn.rooted) {
        return note({ ok: false, rule: 'R4', detail: `burn_ref ${ref.slice(0, 12)}… cites nothing rooted`, name: env.name, env });
      }
      if (burn.mint !== state.asset.mint) {
        return note({ ok: false, rule: 'R12', detail: 'burn is of a different mint', name: env.name, env });
      }
      if (state.claimed.has(ref)) {
        return note({ ok: false, rule: 'R5', detail: `claimed by ${state.claimed.get(ref).slice(0, 14)}…`, name: env.name, env });
      }
      if (env.amount !== burn.amount) {
        return note({
          ok: false, rule: 'R6', name: env.name, env,
          detail: `envelope says ${env.amount}, chain says ${burn.amount}`,
        });
      }
      const anchor = tx.anchors[0];
      if (!anchor) return note({ ok: false, rule: 'R7', detail: 'no anchor output', name: env.name, env });
      if (anchor.keyhash !== burn.commitKeyhash) {
        return note({
          ok: false, rule: 'R8', name: env.name, env,
          detail: `burner named ${burn.commitKeyhash.slice(0, 12)}…, seal landed on ${anchor.keyhash.slice(0, 12)}…`,
        });
      }
      const op = outpoint(tx.txid, anchor.vout);
      const seal = await mkSeal(op, env.amount, anchor, { burnRef: ref, slot: env.slot, sig: burn.sig, height: tx.height });
      state.seals.set(op, seal);
      state.claimed.set(ref, op);
      state.supply += env.amount;
      state.sealed += env.amount;
      return note({ ok: true, name: env.name, env, seal, effect: `+${env.amount} against burn ${ref.slice(0, 12)}…` });
    }

    case OP.PASS: {
      const inputs = tx.spends.map((s) => state.seals.get(outpoint(s.txid, s.vout))).filter(Boolean);
      if (inputs.length === 0) return note({ ok: false, rule: 'R9', detail: 'spends no live seal', name: env.name, env });
      const anchors = tx.anchors;
      if (anchors.length !== env.amounts.length) {
        return note({
          ok: false, rule: 'R11', name: env.name, env,
          detail: `envelope divides into ${env.amounts.length}, transaction carries ${anchors.length} anchors`,
        });
      }
      const sumIn = inputs.reduce((a, s) => a + s.amount, 0n);
      const sumOut = env.amounts.reduce((a, v) => a + v, 0n);
      if (sumIn !== sumOut) {
        return note({ ok: false, rule: 'R10', name: env.name, env, detail: `in ${sumIn}, out ${sumOut}` });
      }
      for (const s of inputs) state.seals.delete(s.outpoint);
      const made = [];
      for (let i = 0; i < anchors.length; i++) {
        const op = outpoint(tx.txid, anchors[i].vout);
        const seal = await mkSeal(op, env.amounts[i], anchors[i], {
          burnRef: inputs[0].origin.burnRef, slot: inputs[0].origin.slot,
          sig: inputs[0].origin.sig, height: tx.height, parents: inputs.map((s) => s.id),
        });
        state.seals.set(op, seal);
        made.push(seal);
      }
      return note({ ok: true, name: env.name, env, seals: made, effect: `${inputs.length} → ${made.length}` });
    }

    case OP.SNUFF: {
      const inputs = tx.spends.map((s) => state.seals.get(outpoint(s.txid, s.vout))).filter(Boolean);
      if (inputs.length === 0) return note({ ok: false, rule: 'R9', detail: 'spends no live seal', name: env.name, env });
      let gone = 0n;
      for (const s of inputs) { state.seals.delete(s.outpoint); gone += s.amount; }
      state.supply -= gone;
      state.snuffed += gone;
      return note({ ok: true, name: env.name, env, effect: `−${gone} destroyed` });
    }

    case OP.ROOT: {
      const mine = await stateRoot(state);
      const theirs = hex(env.root);
      const agree = mine.root === theirs && env.count === state.seals.size;
      return note({
        ok: true, name: env.name, env, checkpoint: { claimed: theirs, computed: mine.root, agree },
        effect: agree ? `checkpoint agrees at ${env.height}` : 'checkpoint disagrees — ignored',
      });
    }
  }
  return null;
}

async function mkSeal(op, amount, anchor, origin) {
  const [txid, vout] = op.split(':');
  const id = hex((await H(TAG.SEAL, unhex(txid), leBytes(Number(vout), 4))).slice(0, 8));
  return { id, outpoint: op, amount, keyhash: anchor.keyhash, addr: anchor.addr, origin };
}

// ---------------------------------------------------------------- state root
//
// Leaves are the live seals sorted by outpoint, so the root depends on the set
// and not on the order records arrived in. A Merkle tree rather than a running
// hash, because a checkpoint is only useful if it can prove one seal to a
// wallet that never downloaded the rest.

export async function leafFor(state, op) {
  const s = state.seals.get(op);
  if (!s) return null;
  const [txid, vout] = op.split(':');
  return H(TAG.LEAF, unhex(txid), leBytes(Number(vout), 4), leBytes(s.amount, 8), unhex(s.keyhash));
}

export async function stateRoot(state) {
  const ops = [...state.seals.keys()].sort();
  const leaves = [];
  for (const op of ops) leaves.push(await leafFor(state, op));
  const root = await merkle(leaves);
  const tagged = await H(TAG.ROOT, leBytes(leaves.length, 4), root);
  return { root: hex(tagged), leaves: leaves.length, merkle: hex(root), order: ops };
}

async function merkle(leaves) {
  if (leaves.length === 0) return new Uint8Array(32);
  let level = leaves;
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      const l = level[i], r = level[i + 1] ?? level[i];
      next.push(await H(TAG.NODE, l, r));
    }
    level = next;
  }
  return level[0];
}

// Inclusion proof for one seal against the checkpoint root.
export async function prove(state, targetOutpoint) {
  const ops = [...state.seals.keys()].sort();
  const idx = ops.indexOf(targetOutpoint);
  if (idx < 0) return null;
  let level = [];
  for (const op of ops) level.push(await leafFor(state, op));
  const path = [];
  let i = idx;
  while (level.length > 1) {
    const sibling = i ^ 1;
    path.push({ side: i & 1 ? 'L' : 'R', hash: hex(level[sibling] ?? level[i]) });
    const next = [];
    for (let k = 0; k < level.length; k += 2) next.push(await H(TAG.NODE, level[k], level[k + 1] ?? level[k]));
    level = next; i >>= 1;
  }
  return { index: idx, of: ops.length, path };
}

export async function verifyProof(leaf, proof, expectedMerkle) {
  let acc = leaf;
  for (const step of proof.path) {
    const sib = unhex(step.hash);
    acc = step.side === 'L' ? await H(TAG.NODE, sib, acc) : await H(TAG.NODE, acc, sib);
  }
  return hex(acc) === expectedMerkle;
}

// Replay a whole dataset from zero. The only entry point a verifier needs.
export async function rebuild(dataset, opts = {}) {
  const state = createState(null);
  const burns = new Map(dataset.burns.map((b) => [b.burnRef, b]));
  for (const b of dataset.burns) if (b.rooted) state.burned += b.amount;
  for (const tx of dataset.txs) {
    await applyTx(state, tx, { burns, depth: opts.depth ?? DEPTH });
    state.height = Math.max(state.height, tx.height);
  }
  return state;
}
