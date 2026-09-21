// What the pad shows, on top of what the indexer counted.
//
// A GENESIS is on Zcash the moment the relay broadcasts it, and the asset_id
// is the tagged hash of that transaction, so everything about the asset is
// known before the block that carries it exists. The indexer will not count it
// until ten confirmations, which is right: a record that can be reorganised
// away is not a record.
//
// But "not counted yet" was being rendered as "not there", and worse, an asset
// that HAD been counted vanished for as long as an indexing pass took, because
// a deploy ships an empty registry and the pass that refills it can run for
// minutes. From the outside that is a launch disappearing, which is the one
// thing a launchpad may never do.
//
// So the asset list is a union, and presence comes from the durable list the
// relay writes at broadcast time. The indexer supplies figures. It does not
// supply existence.

import { readFile } from 'node:fs/promises';
import { assetId as assetIdOf } from '../ash/src/hash.js';
import { hex, unb58 } from '../ash/src/util.js';

/** Read a JSON array, or nothing. A missing file is not an error. */
async function rows(path) {
  if (!path) return [];
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** A registry-shaped row for an asset the indexer has not counted. */
async function shape(row) {
  let assetId = row.assetId;
  let mintHex;
  try {
    if (!assetId) assetId = hex(await assetIdOf(row.txid));
    mintHex = hex(unb58(String(row.mint)));
  } catch {
    return null;                      // a row we cannot make sense of is not shown
  }

  return {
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
    // Marks it as uncounted, and stops anything downstream mistaking a fresh
    // registration for a settled one.
    confirming: true,
    registeredAt: row.at ?? null,
    image: row.image ?? null,
  };
}

/**
 * Registered-but-uncounted assets, newest first.
 *
 * Reads the durable list the relay writes, and falls back to the relay's
 * published-records log for anything registered before that list existed.
 * Nothing here filters on age: an asset that ages off the pad while its
 * GENESIS sits permanently on Zcash is the exact failure this file prevents.
 */
export async function pendingAssets(paths, registry) {
  const { assetsPath = null, publishedPath = null } =
    typeof paths === 'string' ? { publishedPath: paths } : (paths ?? {});

  const durable = await rows(assetsPath);
  const published = (await rows(publishedPath)).filter((r) => r?.kind === 'genesis');

  const counted = new Set((registry?.assets ?? []).map((a) => a.assetId));
  const seen = new Set();
  const out = [];

  for (const row of [...durable, ...published]) {
    if (!row?.txid || !row?.mint) continue;
    const shaped = await shape(row);
    if (!shaped) continue;
    if (counted.has(shaped.assetId) || seen.has(shaped.assetId)) continue;
    seen.add(shaped.assetId);
    out.push(shaped);
  }

  return out;
}

/**
 * The registry as it should be served: everything the indexer counted, plus
 * every launch it has not caught up with.
 *
 * Totals are left alone. They are sums over counted records, and a confirming
 * asset has nothing to add to them; its issued supply is zero until somebody
 * burns.
 */
export async function withPending(registry, paths) {
  const extra = await pendingAssets(paths, registry);
  if (!extra.length) return registry;

  return {
    ...registry,
    assets: [...(registry.assets ?? []), ...extra],
    totals: { ...(registry.totals ?? {}), assets: (registry.assets?.length ?? 0) + extra.length },
    empty: false,
    pending: extra.length,
  };
}
