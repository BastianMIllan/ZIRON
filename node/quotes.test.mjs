// Reading the on-chain list of permitted quote assets.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseQuoteControl, fetchQuoteAssets, WSOL, USDC } from './quotes.js';
import { unb58 } from '../ash/src/util.js';
import { SPL_TOKEN, TOKEN_2022 } from '../ash/src/pump.js';

const ZEC = 'A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS';
const XMR = 'WXMRyRZhsa19ety5erZhHg4N3xj3EVN92u94422teJp';
const ADMIN = 'HJD3cco5sWLatZ67RgqUk9r1CXsoNgKxgASr69mTUMLz';

/** A QuoteControl account laid out exactly as the program writes it. */
function account(entries, { admin = ADMIN, len = null } = {}) {
  const raw = new Uint8Array(108 + entries.length * 40);
  const view = new DataView(raw.buffer);
  raw.set(unb58(admin), 8);
  view.setUint32(104, len ?? entries.length, true);
  entries.forEach(([mint, reserves], i) => {
    raw.set(unb58(mint), 108 + i * 40);
    view.setBigUint64(108 + i * 40 + 32, BigInt(reserves), true);
  });
  return raw;
}

test('the whitelist parses into mints and their seed reserves', () => {
  const { admin, mints } = parseQuoteControl(account([[ZEC, 292985279], [XMR, 12345]]));
  assert.equal(admin, ADMIN);
  assert.deepEqual(mints, [
    { mint: ZEC, initialVirtualQuoteReserves: '292985279' },
    { mint: XMR, initialVirtualQuoteReserves: '12345' },
  ]);
});

test('reserves keep full precision as strings', () => {
  const big = '18446744073709551615';            // u64 max
  const { mints } = parseQuoteControl(account([[ZEC, BigInt(big)]]));
  assert.equal(mints[0].initialVirtualQuoteReserves, big);
});

test('an empty list is a valid answer, not an error', () => {
  assert.deepEqual(parseQuoteControl(account([])).mints, []);
});

test('a length that does not fill the account is refused', () => {
  // If the layout ever changes, reading past it would invent quote assets that
  // the program does not accept, and every launch against one would fail after
  // the user had already paid.
  assert.throws(() => parseQuoteControl(account([[ZEC, 1], [XMR, 2]], { len: 5 })), /layout has changed/);
  assert.throws(() => parseQuoteControl(account([[ZEC, 1], [XMR, 2]], { len: 1 })), /layout has changed/);
});

test('a truncated account is refused', () => {
  assert.throws(() => parseQuoteControl(new Uint8Array(40)), /too short/);
});

// ── assembling the served list ──────────────────────────────────────

const mintAccount = (owner, decimals, meta = null) => ({
  owner,
  data: { parsed: { info: { decimals, ...(meta ? { extensions: [{ extension: 'tokenMetadata', state: meta }] } : {}) } } },
});

function fakeChain({ entries, mints }) {
  return async (method, params) => {
    if (method === 'getAccountInfo') {
      return { value: { data: [Buffer.from(account(entries)).toString('base64'), 'base64'] } };
    }
    if (method === 'getMultipleAccounts') {
      return { value: params[0].map((m) => mints[m] ?? null) };
    }
    throw new Error('unexpected ' + method);
  };
}

test('SOL leads the list and is never absent', async () => {
  const rows = await fetchQuoteAssets(fakeChain({ entries: [], mints: {} }));
  assert.equal(rows[0].mint, WSOL);
  assert.equal(rows[0].symbol, 'SOL');
  assert.equal(rows[0].source, 'native');
});

test('each asset carries the token program that owns it', async () => {
  // This is the field that decides which accounts a launch derives. ZEC is a
  // legacy SPL mint; the xStocks are Token-2022. Getting it wrong points the
  // pair at an account that does not exist.
  const rows = await fetchQuoteAssets(fakeChain({
    entries: [[ZEC, 1], [XMR, 2]],
    mints: {
      [ZEC]: mintAccount(SPL_TOKEN, 8, { symbol: 'ZEC', name: 'Zcash' }),
      [XMR]: mintAccount(TOKEN_2022, 12, { symbol: 'XMR', name: 'Monero' }),
      [USDC]: mintAccount(SPL_TOKEN, 6, { symbol: 'USDC', name: 'USD Coin' }),
    },
  }));
  const zec = rows.find((r) => r.mint === ZEC);
  assert.equal(zec.tokenProgram, SPL_TOKEN);
  assert.equal(zec.decimals, 8);
  assert.equal(zec.initialVirtualQuoteReserves, '1');
  assert.equal(rows.find((r) => r.mint === XMR).tokenProgram, TOKEN_2022);
});

test('USDC is included although it is not in the whitelist account', async () => {
  const rows = await fetchQuoteAssets(fakeChain({
    entries: [],
    mints: { [USDC]: mintAccount(SPL_TOKEN, 6, { symbol: 'USDC', name: 'USD Coin' }) },
  }));
  const usdc = rows.find((r) => r.mint === USDC);
  assert.ok(usdc, 'USDC is admitted through the Global account instead');
  assert.equal(usdc.source, 'global');
});

test('assets after SOL are sorted so a long list can be scanned', async () => {
  const rows = await fetchQuoteAssets(fakeChain({
    entries: [[ZEC, 1], [XMR, 2]],
    mints: {
      [ZEC]: mintAccount(SPL_TOKEN, 8, { symbol: 'ZEC', name: 'Zcash' }),
      [XMR]: mintAccount(SPL_TOKEN, 12, { symbol: 'XMR', name: 'Monero' }),
      [USDC]: mintAccount(SPL_TOKEN, 6, { symbol: 'USDC', name: 'USD Coin' }),
    },
  }));
  assert.equal(rows[0].symbol, 'SOL');
  assert.deepEqual(rows.slice(1).map((r) => r.symbol), ['USDC', 'XMR', 'ZEC']);
});

test('a mint the chain will not describe is left out rather than guessed at', async () => {
  const rows = await fetchQuoteAssets(fakeChain({
    entries: [[ZEC, 1], [XMR, 2]],
    mints: { [ZEC]: mintAccount(SPL_TOKEN, 8, { symbol: 'ZEC', name: 'Zcash' }) },
  }));
  assert.ok(rows.some((r) => r.mint === ZEC));
  assert.ok(!rows.some((r) => r.mint === XMR), 'no decimals and no program means we cannot build a launch for it');
});
