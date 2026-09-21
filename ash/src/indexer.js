// ASH — the public claim ledger.
//
// A pure function from (Zcash OP_RETURN records, Solana burns) to the set of
// valid claims and one 32-byte root. No database, no clock, no key, no opinion.
//
// What this computes: exactly how much of an asset has been legitimately
// issued, and against which burns. It can do that without decrypting anything,
// because a CLAIM is public and the burn it cites is public. What it cannot
// compute — deliberately — is who holds any of it, or what any carrier is
// worth. Those live in encrypted memos and are the holder's business.
//
// So: supply is public and exact. Ownership is private. That split is the
// whole design, and it is why the CLAIM marker is the only public artefact
// after issuance.

import { decode, OP } from './envelope.js';
import { H, TAG } from './hash.js';
import { hex, le, unhex } from './util.js';
import { taddrToHash160 } from './taddr.js';

export const ZCASH_DEPTH = 10;      // confirmations before a record is applied

export function createState() {
  return {
    assets: new Map(),     // asset_id hex -> { mint, decimals, rateNum, rateDen, flags, genesisTxid, height }
    byMint: new Map(),     // mint hex -> [asset_id, ...] in registration order
    claims: new Map(),     // burn_ref hex -> accepted claim
    order: [],             // accepted claims in (height, index) order
    history: [],           // every record offered, accepted or not
    issued: 0n,            // total asset base units issued across accepted claims
    burned: 0n,            // total mint base units destroyed across accepted claims
    accepted: 0,
    rejected: 0,
    height: 0,
  };
}

/**
 * rec = { txid, height, index, confirmations, opReturn: Uint8Array, outputCmx: string[] }
 *   outputCmx  the note commitments of the Ironwood outputs of this transaction,
 *              as lowercase hex. Public data: cmx is in the block.
 * ctx = { solana: { burn(burnRefHex) -> burn|null }, depth }
 */
export async function applyRecord(state, rec, ctx = {}) {
  const depth = ctx.depth ?? ZCASH_DEPTH;
  const note = (v) => {
    const entry = { ...v, txid: rec.txid, height: rec.height, index: rec.index ?? 0, at: state.history.length };
    state.history.push(entry);
    if (entry.ok) state.accepted++; else state.rejected++;
    return entry;
  };

  if (!rec.opReturn) return null;                       // not ours
  const env = decode(rec.opReturn);
  if (!env.ok) return note({ ok: false, rule: env.rule, detail: env.detail, name: '???' });

  if ((rec.confirmations ?? depth) < depth) {
    return note({ ok: false, rule: 'R13', name: env.name, env, detail: `${rec.confirmations} of ${depth} confirmations` });
  }

  if (env.op === OP.GENESIS) {
    // Registration is permissionless, and deliberately so — a launchpad that
    // needs permission is not a launchpad. The consequence is that two people
    // may register the same Solana mint. Both are valid: they are different
    // assets, with different asset_ids, and a claim is judged against whichever
    // asset it names. See canonicalFor() for how a reader picks between them.
    const id = hex((await H(TAG.ASSET, unhex(rec.txid))).slice(0, 8));
    const mint = hex(env.mint);
    const asset = {
      assetId: id, mint, decimals: env.decimals, symbol: env.symbol || null,
      rateNum: env.rateNum, rateDen: env.rateDen, flags: env.flags,
      genesisTxid: rec.txid, height: rec.height, index: rec.index ?? 0,
      registrationOrder: state.assets.size,
    };
    state.assets.set(id, asset);
    const siblings = state.byMint.get(mint) ?? [];
    siblings.push(id);
    state.byMint.set(mint, siblings);
    return note({
      ok: true, name: env.name, env, assetId: id,
      effect: `asset ${id} bound to mint ${mint.slice(0, 12)}…` +
        (siblings.length > 1 ? ` (${siblings.length} registrations for this mint)` : ''),
    });
  }

  if (env.op === OP.CHECKPOINT) {
    const mine = await claimRoot(state);
    const theirs = hex(env.root);
    const agree = mine.root === theirs && env.count === state.order.length;
    return note({
      ok: true, name: env.name, env,
      checkpoint: { claimed: theirs, computed: mine.root, agree },
      effect: agree ? `checkpoint agrees at ${env.height}` : 'checkpoint disagrees — ignored',
    });
  }

  if (env.op === OP.PASS) {
    // A split commitment. The claim ledger does not interpret it — it exists
    // for the recipients of that split, who check it during verification. It is
    // recorded so that an observer can count splits, and for nothing else.
    return note({ ok: true, name: env.name, env, effect: 'split commitment' });
  }

  // ---- CLAIM ------------------------------------------------------
  const assetKey = hex(env.assetId);
  const asset = state.assets.get(assetKey);
  if (!asset) return note({ ok: false, rule: 'R8', name: env.name, env, detail: `asset ${assetKey} was never registered` });
  if (asset.flags & 0x01) return note({ ok: false, rule: 'R14', name: env.name, env, detail: 'issuance is sealed' });

  const ref = hex(env.burnRef);
  const prior = state.claims.get(ref);
  if (prior) {
    return note({
      ok: false, rule: 'R5', name: env.name, env,
      detail: `burn ${ref.slice(0, 12)}… was claimed at height ${prior.height} by ${prior.txid.slice(0, 12)}…`,
    });
  }

  const burn = await ctx.solana?.burn(ref);
  if (!burn) return note({ ok: false, rule: 'R4', name: env.name, env, detail: `burn_ref ${ref.slice(0, 12)}… resolves to nothing` });
  if (!burn.finalized) return note({ ok: false, rule: 'R13', name: env.name, env, detail: 'burn is not finalized' });
  if (!burn.ok) return note({ ok: false, rule: 'R4', name: env.name, env, detail: 'the cited Solana transaction failed' });
  if (burn.mint !== asset.mint) {
    return note({ ok: false, rule: 'R8', name: env.name, env, detail: `burn is of mint ${burn.mint.slice(0, 12)}…, asset expects ${asset.mint.slice(0, 12)}…` });
  }

  const transparent = env.op === OP.CLAIM_T;
  const cmx = transparent ? null : hex(env.cmx);

  if (!transparent && !(rec.outputCmx ?? []).includes(cmx)) {
    return note({ ok: false, rule: 'R7', name: env.name, env, detail: `commitment ${cmx.slice(0, 12)}… is not an output of this transaction` });
  }

  // R16. burn_ref is the hash of a public signature, so citing a burn proves
  // nothing about who made it. The burner names what may claim it, and this is
  // where that is enforced.
  const intent = burn.intent ?? null;
  if (!intent || (!intent.nullifier && !intent.address)) {
    return note({
      ok: false, rule: 'R16', name: env.name, env,
      detail: 'the burn names nothing that may claim it, so any claim on it would be unauthenticated',
    });
  }
  if (intent.assetId && intent.assetId !== assetKey) {
    return note({
      ok: false, rule: 'R16', name: env.name, env,
      detail: `the burn was made for asset ${intent.assetId.slice(0, 8)}…, not ${assetKey.slice(0, 8)}…`,
    });
  }

  if (transparent) {
    // A transparent claim credits an address. The burner named it before
    // burning, so a claim crediting anyone else is somebody else's.
    if (!intent.address) {
      return note({ ok: false, rule: 'R16', name: env.name, env, detail: 'this burn was made for a shielded claim, not a transparent one' });
    }
    let want;
    try {
      want = hex(await taddrToHash160(intent.address));
    } catch (e) {
      return note({ ok: false, rule: 'R16', name: env.name, env, detail: `the burn names an address this ledger cannot read: ${e.message}` });
    }
    const got = hex(env.recipient);
    if (want !== got) {
      return note({
        ok: false, rule: 'R16', name: env.name, env,
        detail: `the burner named ${intent.address}, this claim credits ${got.slice(0, 12)}…`,
      });
    }
  } else {
    // A shielded claim must spend the note the burner named. Only its holder
    // can reveal that nullifier, and only once.
    if (!intent.nullifier) {
      return note({ ok: false, rule: 'R16', name: env.name, env, detail: 'this burn was made for a transparent claim, not a shielded one' });
    }
    if (!(rec.nullifiers ?? []).includes(intent.nullifier)) {
      return note({
        ok: false, rule: 'R16', name: env.name, env,
        detail: `the burner named nullifier ${intent.nullifier.slice(0, 12)}…, which this transaction does not spend`,
      });
    }
  }

  // The amount the carrier is *entitled* to. The carrier's actual amount lives
  // in an encrypted memo, so this ledger cannot check it — the holder does, at
  // R6, when they walk their lineage to this claim. A burner who inflates the
  // memo defrauds only someone who never verifies; public supply still counts
  // the honest figure, which is this one.
  const entitled = (burn.amount * BigInt(asset.rateNum)) / BigInt(asset.rateDen);

  const claim = {
    burnRef: ref, assetId: assetKey, cmx, txid: rec.txid, height: rec.height,
    // v1 claims credit a transparent address; v2 claims commit to a shielded
    // note. The ledger counts both the same way.
    transparent,
    recipient: transparent ? hex(env.recipient) : null,
    index: rec.index ?? 0, burnAmount: burn.amount, entitled, signature: burn.signature, slot: burn.slot,
    // burnAmount is in the Solana mint's base units, which are not the asset's.
    // Carry the mint's own decimals or nobody downstream can render it.
    mintDecimals: burn.decimals ?? null,
  };
  state.claims.set(ref, claim);
  state.order.push(claim);
  state.issued += entitled;
  state.burned += burn.amount;
  return note({ ok: true, name: env.name, env, claim, effect: `+${entitled} against burn ${ref.slice(0, 12)}…` });
}

/**
 * Replay everything. Records must arrive in (height, index) order — that
 * ordering is what makes R5 deterministic without a first-seen convention.
 */
export async function rebuild(records, ctx = {}) {
  const state = createState();
  const sorted = [...records].sort((a, b) => (a.height - b.height) || ((a.index ?? 0) - (b.index ?? 0)));
  for (const rec of sorted) {
    await applyRecord(state, rec, ctx);
    state.height = Math.max(state.height, rec.height);
  }
  return state;
}

// ---------------------------------------------------------------- root

export async function claimRoot(state) {
  const leaves = [];
  for (const c of state.order) {
    leaves.push(await H(TAG.LEAF, unhex(c.burnRef), unhex(c.cmx), le(c.entitled, 8)));
  }
  const m = await merkle(leaves);
  const root = await H(TAG.ROOT, le(leaves.length, 4), m);
  return { root: hex(root), merkle: hex(m), leaves: leaves.length };
}

async function merkle(leaves) {
  if (leaves.length === 0) return new Uint8Array(32);
  let level = leaves;
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) next.push(await H(TAG.NODE, level[i], level[i + 1] ?? level[i]));
    level = next;
  }
  return level[0];
}

export async function prove(state, burnRefHex) {
  const idx = state.order.findIndex((c) => c.burnRef === burnRefHex);
  if (idx < 0) return null;
  let level = [];
  for (const c of state.order) level.push(await H(TAG.LEAF, unhex(c.burnRef), unhex(c.cmx), le(c.entitled, 8)));
  const path = [];
  let i = idx;
  while (level.length > 1) {
    const sib = i ^ 1;
    path.push({ side: i & 1 ? 'L' : 'R', hash: hex(level[sib] ?? level[i]) });
    const next = [];
    for (let k = 0; k < level.length; k += 2) next.push(await H(TAG.NODE, level[k], level[k + 1] ?? level[k]));
    level = next; i >>= 1;
  }
  return { index: idx, of: state.order.length, path };
}

export async function verifyProof(leaf, proof, expectedMerkle) {
  let acc = leaf;
  for (const step of proof.path) {
    const sib = unhex(step.hash);
    acc = step.side === 'L' ? await H(TAG.NODE, sib, acc) : await H(TAG.NODE, acc, sib);
  }
  return hex(acc) === expectedMerkle;
}

/**
 * The asset a reader should treat as canonical for a Solana mint: the earliest
 * registration, by (height, position). Deterministic, so every indexer picks
 * the same one without coordinating.
 *
 * This is a DISCOVERY convention, not a validity rule. Nothing in the rule
 * table privileges it, and a claim against a later registration is perfectly
 * valid — it is simply a claim against a different asset. The practical
 * consequence for a launcher: register before you announce, because the only
 * way to lose this slot is to let someone register your mint first. The
 * asset_id is the real identity, the way a contract address is; publish it.
 */
export function canonicalFor(state, mintHex) {
  const ids = state.byMint.get(mintHex);
  if (!ids?.length) return null;
  return ids
    .map((id) => state.assets.get(id))
    .sort((a, b) => (a.height - b.height) || (a.index - b.index) || (a.registrationOrder - b.registrationOrder))[0];
}

/** every registered asset, with its issuance, newest registration last */
export function assetList(state) {
  return [...state.assets.values()]
    .sort((a, b) => (a.height - b.height) || (a.index - b.index))
    .map((a) => {
      const canonical = canonicalFor(state, a.mint);
      return {
        ...a,
        ...supplyOf(state, a.assetId),
        canonical: canonical?.assetId === a.assetId,
        contested: (state.byMint.get(a.mint)?.length ?? 1) > 1,
      };
    });
}

/** supply of one asset, computed from public data on both chains */
export function supplyOf(state, assetId) {
  let issued = 0n, burned = 0n, claims = 0;
  for (const c of state.order) {
    if (c.assetId !== assetId) continue;
    issued += c.entitled; burned += c.burnAmount; claims++;
  }
  return { assetId, issued, burned, claims };
}
