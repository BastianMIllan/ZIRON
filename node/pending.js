// Assets that are registered but not yet counted.
//
// A GENESIS is on Zcash the moment the relay broadcasts it, and the asset_id
// is the tagged hash of that transaction, so everything about the asset is
// known before the block that carries it exists. The indexer still refuses to
// count it until ten confirmations, because a record that can be reorganised
// away is not a record.
//
// That is about twelve minutes in which a launch that really happened is
// nowhere on the pad. The browser that did the launching papered over it with
// localStorage, which meant the launcher saw their token and nobody else did —
// so from every other visitor's side, tokens simply never appeared.
//
// The relay wrote down what it published. That log is the same information,
// held somewhere the whole site can read, so the gap closes for everyone.

import { readFile } from 'node:fs/promises';
import { assetId as assetIdOf } from '../ash/src/hash.js';
import { hex, unb58 } from '../ash/src/util.js';

// No age cutoff here on purpose. An asset that ages out of this list vanishes
// from the pad while its GENESIS sits permanently on Zcash, which is the exact
// failure this file exists to prevent. Rows are removed when the indexer counts
// them, or when the indexer establishes the transaction is not on the chain at
// all — never because time passed.

/**
 * Registered-but-uncounted assets, shaped exactly like registry entries.
 *
 * Deliberately derived, never authoritative: every field here is either the
 * txid the relay broadcast or something the relay was told at registration
 * time, and all of it is replaced by the indexed record the moment one exists.
 */
export async function pendingAssets(publishedPath, registry) {
  let rows;
  try {
    rows = JSON.parse(await readFile(publishedPath, 'utf8'));
  } catch {
    return [];                      // nothing published from this deployment
  }
  if (!Array.isArray(rows)) return [];

  const counted = new Set((registry?.assets ?? []).map((a) => a.assetId));
  const seen = new Set();
  const out = [];

  for (const row of rows) {
    if (row?.kind !== 'genesis' || !row.txid || !row.mint) continue;

    let assetId = row.assetId;
    let mintHex;
    try {
      if (!assetId) assetId = hex(await assetIdOf(row.txid));
      mintHex = hex(unb58(String(row.mint)));
    } catch {
      continue;                     // a row we cannot make sense of is not shown
    }
    if (counted.has(assetId) || seen.has(assetId)) continue;
    seen.add(assetId);

    out.push({
      assetId,
      symbol: row.symbol || null,
      mint: mintHex,
      mintB58: String(row.mint),
      decimals: row.decimals ?? 6,
      rateNum: row.rateNum ?? 1,
      rateDen: row.rateDen ?? 1,
      flags: row.sealed ? 1 : 0,
      sealed: Boolean(row.sealed),
      genesisTxid: row.txid,
      height: null,
      canonical: true,
      contested: false,
      mintDecimals: row.mintDecimals ?? null,
      burnsIndexed: null,
      claims: 0,
      burned: '0',
      issued: '0',
      // What the pad renders as a badge, and what stops anything downstream
      // from mistaking an uncounted asset for a settled one.
      confirming: true,
      registeredAt: row.at ?? null,
    });
  }

  return out;
}

/**
 * The registry as it should be served: indexed assets first, then the ones
 * this deployment has registered since the last pass.
 *
 * The totals are left alone. They are sums over counted records, and a
 * confirming asset has nothing to add to them — its issued supply is zero
 * until somebody burns.
 */
export async function withPending(registry, publishedPath) {
  const extra = await pendingAssets(publishedPath, registry);
  if (!extra.length) return registry;

  return {
    ...registry,
    assets: [...(registry.assets ?? []), ...extra],
    totals: { ...(registry.totals ?? {}), assets: (registry.assets?.length ?? 0) + extra.length },
    empty: false,
    pending: extra.length,
  };
}
