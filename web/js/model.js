// Browser/CLI demo adapter. All protocol decisions stay in ash/src.
import { SimChain, SimCrypto } from '../../ash/src/sim.js';
import { rebuild, claimRoot, prove, verifyProof, supplyOf } from '../../ash/src/indexer.js';
import { verifyLineage } from '../../ash/src/verify.js';
import { encode, OP } from '../../ash/src/envelope.js';
import { decodeCarrier } from '../../ash/src/memo.js';
import { H, TAG } from '../../ash/src/hash.js';
import { hex, unhex, unb58, b58, le, cat } from '../../ash/src/util.js';
import { assetList, canonicalFor } from '../../ash/src/indexer.js';

export async function refreshModel(model) {
  model.state = await rebuild(model.chain.records(), { solana: model.chain.solanaSource() });
  model.root = await claimRoot(model.state);
  return model;
}

/** Seed inventory for the explorer. Names are fictional. */
const CATALOGUE = [
  { symbol: 'EMBER', name: 'Ember', rateNum: 1, rateDen: 1, burns: [820000, 412000, 96000], open: [40000] },
  { symbol: 'NOX', name: 'Nox', rateNum: 10, rateDen: 1, burns: [51000, 12500], open: [8000, 1200] },
  { symbol: 'VEIL', name: 'Veil Cash', rateNum: 1, rateDen: 1, burns: [2400000, 780000, 310000, 55000] },
  { symbol: 'QUIET', name: 'Quiet Coin', rateNum: 100, rateDen: 1, burns: [9400, 3100] },
  { symbol: 'SMOKE', name: 'Smoke', rateNum: 1, rateDen: 1, burns: [145000], open: [62000, 9000] },
  { symbol: 'CINDER', name: 'Cinder', rateNum: 1000, rateDen: 1, burns: [640, 220, 88] },
  { symbol: 'HUSH', name: 'Hush Money', rateNum: 1, rateDen: 2, burns: [3100000, 920000] },
  { symbol: 'PYRE', name: 'Pyre', rateNum: 1, rateDen: 1, burns: [76000, 41000, 18000, 7500], open: [3000] },
  { symbol: 'SOOT', name: 'Soot', rateNum: 5, rateDen: 1, burns: [28000], open: [14000] },
  { symbol: 'LANTERN', name: 'Lantern', rateNum: 1, rateDen: 1, burns: [510000, 205000], sealed: true },
  { symbol: 'TALLOW', name: 'Tallow', rateNum: 1, rateDen: 1, burns: [66000, 22000] },
  { symbol: 'KILN', name: 'Kiln', rateNum: 20, rateDen: 1, burns: [4300, 1900, 700], open: [500] },
];

export async function createDemo() {
  const chain = new SimChain();
  const primary = await chain.genesis({ symbol: 'MEME', decimals: 6, rateNum: 1, rateDen: 1 });
  const holders = [];
  for (const amount of [4200, 1337, 800, 2500, 640, 1200]) {
    const owner = chain.wallet(`claim-${amount}`);
    const burn = await chain.burn(BigInt(amount) * 1000000n);
    const claim = await chain.claim(burn, owner);
    if (amount === 4200) {
      const next = chain.wallet('transfer');
      const pass = await chain.pass(hex(claim.cmx), next);
      const left = chain.wallet('recipient-a');
      const right = chain.wallet('recipient-b');
      const split = await chain.split(hex(pass.cmx), [
        { to: left, amount: 200000000n }, { to: right, amount: 4000000000n },
      ]);
      holders.push({ label: 'Recipient A', owner: left, tx: split.tx, cmx: hex(split.cmxs[0]) });
      holders.push({ label: 'Recipient B', owner: right, tx: split.tx, cmx: hex(split.cmxs[1]) });
    }
  }
  await chain.burn(320000000n);
  await chain.burn(750000000n);

  // A launchpad has more than one asset on it. A second token at a different
  // rate, and a squatter on the first one's mint, so the interface has to show
  // what it actually does about that rather than pretending it cannot happen.
  const second = await chain.genesis({ symbol: 'DOGE', decimals: 6, rateNum: 1000, rateDen: 1 });
  second.name = 'Doge Shielded';
  for (const amount of [9, 42]) {
    const owner = chain.wallet('doge-' + amount);
    const burn = await chain.burn(BigInt(amount) * 1000000n, { mint: second.mint });
    await chain.claim(burn, owner, { asset: second });
  }
  await chain.genesis({ symbol: 'MEME', decimals: 6, rateNum: 1000000, rateDen: 1, mint: primary.mint });

  // A launchpad is judged on its inventory. Seed enough assets, with varied
  // rates and activity, that the explorer shows what it would really look like.
  for (const t of CATALOGUE) {
    const asset = await chain.genesis({
      symbol: t.symbol, decimals: 6, rateNum: t.rateNum, rateDen: t.rateDen,
      flags: t.sealed ? 1 : 0,
    });
    asset.name = t.name;
    for (const amount of t.burns) {
      const owner = chain.wallet(t.symbol + '-' + amount);
      const burn = await chain.burn(BigInt(Math.round(amount * 1e6)), { mint: asset.mint });
      await chain.claim(burn, owner, { asset });
    }
    // some burns sit unclaimed, as they do in practice
    for (const amount of t.open ?? []) {
      await chain.burn(BigInt(Math.round(amount * 1e6)), { mint: asset.mint });
    }
  }

  chain.asset = primary;
  primary.name = 'Ash Protocol';
  second.name = 'Doge Shielded';
  const model = { chain, holders, selected: null, primary, selectedAsset: primary.assetId };
  await refreshModel(model);
  await chain.tx({ opReturn: encode({ op: OP.CHECKPOINT, height: model.state.height,
    count: model.state.order.length, root: unhex(model.root.root) }) });
  return refreshModel(model);
}

export function publicSupply(model, assetId = null) {
  const { chain, state } = model;
  const asset = assetId ? (state.assets.get(assetId) ?? chain.asset) : chain.asset;
  const burns = [...chain.burns.values()].filter(b => b.ok && b.finalized && b.mint === asset.mint);
  const totalBurned = burns.reduce((sum, b) => sum + b.amount, 0n);
  const eligible = burns.reduce((sum, b) => sum + b.amount * BigInt(asset.rateNum) / BigInt(asset.rateDen), 0n);
  const supply = supplyOf(state, asset.assetId);
  const expected = state.order.filter(c => c.assetId === asset.assetId)
    .reduce((sum, c) => sum + c.burnAmount * BigInt(asset.rateNum) / BigInt(asset.rateDen), 0n);
  return { ...supply, totalBurned, eligible, unclaimed: totalBurned - supply.burned,
    holds: expected === supply.issued && supply.issued <= eligible };
}

export async function verifyHolder(model, index = 0) {
  const holder = model.holders[index];
  if (!holder) throw new Error('Unknown demo holder');
  const note = await SimCrypto.detect(holder.owner.fvk, holder.tx);
  if (!note || hex(note.cmx) !== holder.cmx) throw new Error('Carrier did not decrypt');
  const memo = decodeCarrier(note.memo);
  const result = await verifyLineage(note, holder.tx.txid, {
    zcash: model.chain.zcashSource(), solana: model.chain.solanaSource(),
    crypto: SimCrypto, ledger: model.state,
  });
  // verifyLineage.amount currently describes the root. Display the selected
  // carrier's decoded amount, not the ancestral amount before a split.
  return { ...result, heldAmount: memo.amount, memoBytes: memo.consumed, holder };
}

export async function claimProof(model, prefix = '') {
  const claim = model.state.order.find(c => c.burnRef.startsWith(prefix));
  if (!claim) throw new Error('No matching claim');
  const proof = await prove(model.state, claim.burnRef);
  const leaf = await H(TAG.LEAF, unhex(claim.burnRef), unhex(claim.cmx), le(claim.entitled, 8));
  return { claim, proof, ok: await verifyProof(leaf, proof, model.root.merkle) };
}

export async function simulateBurn(model) {
  const amount = BigInt(model.chain.between(10, 1500)) * 1000000n;
  await model.chain.burn(amount);
  return refreshModel(model);
}

export async function claimNext(model) {
  const burn = [...model.chain.burns.values()].find(b => b.ok && b.finalized &&
    b.mint === model.chain.asset.mint && !model.state.claims.has(b.burnRef));
  if (!burn) throw new Error('No unclaimed burn. Simulate a burn first.');
  await model.chain.claim(burn, model.chain.wallet(`claim-${model.chain.txs.length}`));
  return refreshModel(model);
}

export const ATTACKS = [
  { id: 'ghost', rule: 'R4', title: 'Invent a burn', desc: 'Claim a signature that never existed.' },
  { id: 'double', rule: 'R5', title: 'Claim twice', desc: 'Create a second carrier from the same burn.' },
  { id: 'inflate', rule: 'R6', title: 'Inflate the memo', desc: 'Burn 10; tell the buyer the carrier holds 100.' },
  { id: 'carrier', rule: 'R7', title: 'Name a missing note', desc: 'Point the CLAIM at an absent commitment.' },
  { id: 'split', rule: 'R15', title: 'Hide the split', desc: 'Divide a note without a public commitment.' },
  { id: 'equivocate', rule: 'R15', title: 'Tell two stories', desc: 'Show each buyer a different division.' },
  { id: 'pad', rule: 'R3', title: 'Pad the record', desc: 'Append an undeclared byte to a CLAIM.' },
];

// Each adversarial run has its own seeded chains. No demo action is broadcast.
export async function runScenario(id) {
  if (!ATTACKS.some(a => a.id === id)) throw new Error('Unknown attack');
  const chain = new SimChain();
  await chain.genesis();
  const owner = chain.wallet('sender');
  const buyer = chain.wallet('buyer');
  const second = chain.wallet('second-buyer');
  const burn = await chain.burn(1000000000n);
  const root = await chain.claim(burn, owner);
  const before = await rebuild(chain.records(), { solana: chain.solanaSource() });
  let target, recipient = buyer, firstRecipient = null;
  if (id === 'ghost') {
    target = await chain.claim({ burnRef: hex(chain.bytes(16)), amount: 10000000n }, buyer);
  } else if (id === 'double') {
    target = await chain.claim(burn, buyer);
  } else if (id === 'inflate') {
    target = await chain.claim(await chain.burn(10000000n), buyer, { amountOverride: 100000000n });
  } else if (id === 'carrier') {
    target = await chain.claim(await chain.burn(10000000n), buyer, { cmxOverride: chain.bytes(32) });
  } else if (id === 'pad') {
    target = await chain.claim(await chain.burn(10000000n), buyer);
    target.tx.opReturn = cat(target.tx.opReturn, new Uint8Array([1]));
  } else if (id === 'split') {
    target = await chain.split(hex(root.cmx), [
      { to: buyer, amount: 400000000n }, { to: second, amount: 600000000n },
    ], { omitCommitment: true });
  } else {
    target = await chain.split(hex(root.cmx), [
      { to: buyer, amount: burn.amount }, { to: second, amount: burn.amount },
    ], { forgePlanFor: (i, plan) => plan.map((p, k) => ({ cmx: p.cmx, amount: k === i ? burn.amount : 0n })) });
    recipient = second;
    firstRecipient = buyer;
  }
  const state = await rebuild(chain.records(), { solana: chain.solanaSource() });
  const deps = { zcash: chain.zcashSource(), solana: chain.solanaSource(), crypto: SimCrypto, ledger: state };
  const note = await SimCrypto.detect(recipient.fvk, target.tx);
  const privateVerdict = await verifyLineage(note, target.tx.txid, deps);
  const firstVerdict = firstRecipient ? await verifyLineage(await SimCrypto.detect(firstRecipient.fvk, target.tx), target.tx.txid, deps) : null;
  return { tx: target.tx, publicVerdict: state.history.find(e => e.txid === target.tx.txid) ?? null,
    privateVerdict, firstVerdict, issuedBefore: before.issued, issuedAfter: state.issued };
}

export function sampleRecord(model, name) {
  const asset = model.chain.asset;
  const claim = model.state.order[0];
  if (name === 'GENESIS') return encode({ op: OP.GENESIS, mint: unhex(asset.mint),
    decimals: asset.decimals, rateNum: asset.rateNum, rateDen: asset.rateDen, flags: asset.flags });
  if (name === 'CLAIM') return encode({ op: OP.CLAIM, assetId: unhex(claim.assetId), burnRef: unhex(claim.burnRef), cmx: unhex(claim.cmx) });
  if (name === 'CHECKPOINT') return encode({ op: OP.CHECKPOINT, height: model.state.height,
    count: model.state.order.length, root: unhex(model.root.root) });
  if (name === 'PASS') return model.chain.records().find(r => r.opReturn[5] === OP.PASS).opReturn;
  throw new Error('Expected GENESIS, CLAIM, PASS, or CHECKPOINT');
}


// ── launchpad ──────────────────────────────────────────────────────

/** Decode a Solana mint written as base58 or as 32 bytes of hex. */
export function parseMint(input) {
  const text = String(input ?? '').trim();
  if (!text) throw new Error('Enter a Solana mint address');
  let bytes;
  try {
    bytes = /^[0-9a-fA-F]{64}$/.test(text) ? unhex(text) : unb58(text);
  } catch {
    throw new Error('Not a base58 address or 32 bytes of hex');
  }
  if (bytes.length !== 32) throw new Error(`That decodes to ${bytes.length} bytes; a mint is 32`);
  return bytes;
}

/**
 * Build the GENESIS record that registers an asset. Returns the bytes a
 * transaction would carry. The asset_id is H(ASH1/asset, genesis_txid), so it
 * is not knowable until that transaction is mined — which is worth showing
 * rather than faking.
 */
export function buildGenesis({ mint, symbol = '', decimals = 6, rateNum = 1, rateDen = 1, sealed = false }) {
  const bytes = parseMint(mint);
  const sym = String(symbol ?? '').trim().toUpperCase();
  if (sym.length > 8) throw new Error('A ticker is at most 8 characters');
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) throw new Error('Decimals must be 0 to 18');
  if (!Number.isInteger(rateNum) || !Number.isInteger(rateDen) || rateNum <= 0 || rateDen <= 0) {
    throw new Error('The rate must be two positive whole numbers');
  }
  return {
    record: encode({ op: OP.GENESIS, mint: bytes, decimals, rateNum, rateDen, flags: sealed ? 1 : 0, symbol: sym }),
    mint: hex(bytes), mintB58: b58(bytes), symbol: sym, decimals, rateNum, rateDen, sealed,
  };
}

/** Register an asset on the demo chain, as a real launch would. */
export async function launchAsset(model, opts) {
  const spec = buildGenesis(opts);
  const asset = await model.chain.genesis({
    symbol: spec.symbol, decimals: spec.decimals,
    rateNum: spec.rateNum, rateDen: spec.rateDen,
    flags: spec.sealed ? 1 : 0, mint: spec.mint,
  });
  await refreshModel(model);
  return { asset, spec };
}

/** Every registered asset, with issuance and its canonical / contested status. */
const nameFor = (model, assetId) =>
  model.chain.assets?.find(a => a.assetId === assetId)?.name ?? null;

export function assetsOverview(model) {
  return assetList(model.state).map(a => ({
    ...a,
    name: nameFor(model, a.assetId),
    mintB58: b58(unhex(a.mint)),
    isPrimary: a.assetId === model.primary?.assetId,
  }));
}

/** Everything about one asset, for its own page. */
export function assetDetail(model, assetId) {
  const asset = model.state.assets.get(assetId);
  if (!asset) return null;
  const supply = publicSupply(model, assetId);
  const claims = model.state.order.filter(c => c.assetId === assetId);
  const canonical = canonicalFor(model.state, asset.mint);
  const siblings = (model.state.byMint.get(asset.mint) ?? []).filter(id => id !== assetId);
  const burns = [...model.chain.burns.values()].filter(b => b.mint === asset.mint && b.ok && b.finalized);
  return {
    ...asset,
    name: nameFor(model, assetId),
    mintB58: b58(unhex(asset.mint)),
    supply,
    claims: claims.toReversed(),
    burnCount: burns.length,
    unclaimedBurns: burns.filter(b => !model.state.claims.has(b.burnRef)).length,
    canonical: canonical?.assetId === assetId,
    contested: siblings.length > 0,
    siblings,
    sealed: (asset.flags & 1) === 1,
    isPrimary: assetId === model.primary?.assetId,
  };
}
