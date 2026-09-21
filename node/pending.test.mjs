// The confirming overlay: what the pad shows between a broadcast and an index.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { pendingAssets, withPending } from './pending.js';

const MINT = 'AccTYcVcyeFoEqiXczX2bGcASyvUMUjfoBBmnzLiRx2f';
const TXID = '170e33d21233299c2ecc561a4eeaa3c213df2c40f730d642ad33b40b9008da6c';

async function log(rows) {
  const dir = await mkdtemp(join(tmpdir(), 'ziron-pending-'));
  const path = join(dir, 'published.json');
  await writeFile(path, JSON.stringify(rows));
  return path;
}

const genesis = (extra = {}) => ({
  txid: TXID, kind: 'genesis', mint: MINT, symbol: 'ZURG',
  decimals: 6, mintDecimals: 6, rateNum: 1, rateDen: 1,
  at: new Date().toISOString(), ...extra,
});

test('a published GENESIS appears before the indexer counts it', async () => {
  const rows = await pendingAssets(await log([genesis()]), { assets: [] });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].symbol, 'ZURG');
  assert.equal(rows[0].mintB58, MINT);
  assert.equal(rows[0].genesisTxid, TXID);
  assert.equal(rows[0].confirming, true);
  assert.match(rows[0].assetId, /^[0-9a-f]{16}$/);
  // Nothing can have been claimed against a record this new.
  assert.equal(rows[0].issued, '0');
  assert.equal(rows[0].claims, 0);
});

test('it disappears once the registry carries the real one', async () => {
  const path = await log([genesis()]);
  const [row] = await pendingAssets(path, { assets: [] });
  const after = await pendingAssets(path, { assets: [{ assetId: row.assetId }] });
  assert.deepEqual(after, []);
});

test('an old record still on chain keeps its place on the pad', async () => {
  // Time passing is not evidence of anything. The GENESIS is on Zcash forever;
  // only the indexer counting it, or proving it is not there, removes it here.
  const old = genesis({ at: new Date(Date.now() - 6 * 60 * 60_000).toISOString() });
  const rows = await pendingAssets(await log([old]), { assets: [] });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].symbol, 'ZURG');
});

test('claims and malformed rows are ignored', async () => {
  const path = await log([
    { txid: TXID, kind: 'claim', mint: MINT },
    { kind: 'genesis', mint: MINT },                 // no txid
    { txid: TXID, kind: 'genesis', mint: 'not base58 at all!!' },
  ]);
  assert.deepEqual(await pendingAssets(path, { assets: [] }), []);
});

test('a missing log is not an error', async () => {
  assert.deepEqual(await pendingAssets('/nope/published.json', { assets: [] }), []);
});

test('the overlay leaves the indexed figures alone', async () => {
  const registry = {
    assets: [{ assetId: 'aaaaaaaaaaaaaaaa' }],
    totals: { assets: 1, claims: 3, burned: '500', issued: '500' },
    empty: false,
  };
  const merged = await withPending(registry, await log([genesis()]));
  assert.equal(merged.assets.length, 2);
  assert.equal(merged.totals.assets, 2);
  // Sums over counted records: a confirming asset has nothing to add.
  assert.equal(merged.totals.burned, '500');
  assert.equal(merged.totals.issued, '500');
  assert.equal(merged.totals.claims, 3);
  assert.equal(merged.pending, 1);
});

test('with nothing pending the registry is passed through untouched', async () => {
  const registry = { assets: [], totals: { assets: 0 }, empty: true };
  assert.equal(await withPending(registry, await log([])), registry);
});
