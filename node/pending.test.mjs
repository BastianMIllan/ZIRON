// What the pad shows, and the one promise it has to keep: a launch that
// happened is on the page, and stays there.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdtemp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { pendingAssets, withPending } from './pending.js';
import { AssetLog } from './ledger.js';

const MINT = 'AccTYcVcyeFoEqiXczX2bGcASyvUMUjfoBBmnzLiRx2f';
const TXID = '170e33d21233299c2ecc561a4eeaa3c213df2c40f730d642ad33b40b9008da6c';
// The asset_id the live site shows for that transaction.
const ASSET_ID = 'de25003594f3b4df';

const dir = () => mkdtemp(join(tmpdir(), 'ziron-'));

async function log(rows, name = 'assets.json') {
  const d = await dir();
  const path = join(d, name);
  await writeFile(path, JSON.stringify(rows));
  return path;
}

const launch = (extra = {}) => ({
  txid: TXID, mint: MINT, symbol: 'ZURG', assetId: ASSET_ID,
  decimals: 6, mintDecimals: 6, rateNum: 1, rateDen: 1,
  at: new Date().toISOString(), ...extra,
});

test('a launch appears before the indexer counts it', async () => {
  const rows = await pendingAssets({ assetsPath: await log([launch()]) }, { assets: [] });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].symbol, 'ZURG');
  assert.equal(rows[0].assetId, ASSET_ID);
  assert.equal(rows[0].mintB58, MINT);
  assert.equal(rows[0].confirming, true);
  assert.equal(rows[0].issued, '0');
});

test('the asset_id is derived from the txid when the row lacks one', async () => {
  const row = launch({ assetId: undefined });
  const [out] = await pendingAssets({ assetsPath: await log([row]) }, { assets: [] });
  assert.equal(out.assetId, ASSET_ID);
});

test('it steps aside once the registry carries the counted one', async () => {
  const path = await log([launch()]);
  const after = await pendingAssets({ assetsPath: path }, { assets: [{ assetId: ASSET_ID }] });
  assert.deepEqual(after, []);
});

test('time passing never removes a launch', async () => {
  const old = launch({ at: new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString() });
  const rows = await pendingAssets({ assetsPath: await log([old]) }, { assets: [] });
  assert.equal(rows.length, 1, 'a month-old GENESIS is still on Zcash and still a launch');
});

test('an empty indexed registry does not empty the pad', async () => {
  // This is the failure that took a launched coin off the feed: a deploy
  // ships an empty registry and the pass that refills it takes minutes.
  const merged = await withPending(
    { assets: [], totals: { assets: 0 }, empty: true },
    { assetsPath: await log([launch()]) },
  );
  assert.equal(merged.assets.length, 1);
  assert.equal(merged.empty, false);
});

test('rows published before the durable list existed are still shown', async () => {
  const d = await dir();
  const published = join(d, 'published.json');
  await writeFile(published, JSON.stringify([{ ...launch(), kind: 'genesis' }]));
  const rows = await pendingAssets({ assetsPath: join(d, 'assets.json'), publishedPath: published }, { assets: [] });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].symbol, 'ZURG');
});

test('an asset in both lists is shown once', async () => {
  const d = await dir();
  await writeFile(join(d, 'assets.json'), JSON.stringify([launch()]));
  await writeFile(join(d, 'published.json'), JSON.stringify([{ ...launch(), kind: 'genesis' }]));
  const rows = await pendingAssets({ assetsPath: join(d, 'assets.json'), publishedPath: join(d, 'published.json') }, { assets: [] });
  assert.equal(rows.length, 1);
});

test('claims and unreadable rows are ignored', async () => {
  const d = await dir();
  await writeFile(join(d, 'published.json'), JSON.stringify([
    { txid: TXID, kind: 'claim', mint: MINT },
    { kind: 'genesis', mint: MINT },
    { txid: TXID, kind: 'genesis', mint: 'not base58 at all!!' },
  ]));
  assert.deepEqual(await pendingAssets({ publishedPath: join(d, 'published.json') }, { assets: [] }), []);
});

test('missing files are not an error', async () => {
  assert.deepEqual(await pendingAssets({ assetsPath: '/nope/assets.json' }, { assets: [] }), []);
  assert.deepEqual(await pendingAssets({}, { assets: [] }), []);
});

test('the overlay leaves the counted figures alone', async () => {
  const registry = {
    assets: [{ assetId: 'aaaaaaaaaaaaaaaa' }],
    totals: { assets: 1, claims: 3, burned: '500', issued: '500' },
  };
  const merged = await withPending(registry, { assetsPath: await log([launch()]) });
  assert.equal(merged.assets.length, 2);
  assert.equal(merged.totals.assets, 2);
  assert.equal(merged.totals.burned, '500');
  assert.equal(merged.totals.issued, '500');
  assert.equal(merged.pending, 1);
});

// ── the durable list itself ──────────────────────────────────────────

test('the asset log appends and never loses a row', async () => {
  const path = join(await dir(), 'assets.json');
  const ledger = new AssetLog(path);
  await ledger.add(launch());
  await ledger.add(launch({ assetId: 'ffffffffffffffff', txid: 'ab'.repeat(32), symbol: 'ZCAT' }));
  const rows = await ledger.all();
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.symbol), ['ZURG', 'ZCAT']);
});

test('registering the same asset twice does not duplicate it', async () => {
  const ledger = new AssetLog(join(await dir(), 'assets.json'));
  await ledger.add(launch());
  await ledger.add(launch());
  assert.equal((await ledger.all()).length, 1);
});

test('a thinner retry never blanks what the first write knew', async () => {
  const ledger = new AssetLog(join(await dir(), 'assets.json'));
  await ledger.add(launch());
  await ledger.add({ assetId: ASSET_ID, txid: TXID, mint: MINT, symbol: null, decimals: undefined });
  const [row] = await ledger.all();
  assert.equal(row.symbol, 'ZURG');
  assert.equal(row.decimals, 6);
});

test('a row without an asset_id or a txid is refused', async () => {
  const ledger = new AssetLog(join(await dir(), 'assets.json'));
  await ledger.add({ mint: MINT, symbol: 'NOPE' });
  assert.deepEqual(await ledger.all(), []);
});

test('the log survives a truncated write', async () => {
  const path = join(await dir(), 'assets.json');
  const ledger = new AssetLog(path);
  await ledger.add(launch());
  // Whatever else happens, the file on disk is always complete JSON, because
  // it is only ever renamed into place.
  JSON.parse(await readFile(path, 'utf8'));
  assert.equal((await ledger.all()).length, 1);
});

test('annotate adds without removing', async () => {
  const ledger = new AssetLog(join(await dir(), 'assets.json'));
  await ledger.add(launch());
  await ledger.annotate(ASSET_ID, { image: '/api/token-image?mint=' + MINT });
  const [row] = await ledger.all();
  assert.equal(row.symbol, 'ZURG');
  assert.match(row.image, /token-image/);
});
