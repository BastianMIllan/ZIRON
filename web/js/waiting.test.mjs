// Waiting is not failing.
//
// The relay says several things that mean "come back in a minute": its funding
// is in the mempool, it is mid-publish for somebody else, the node is rate
// limiting. Painting those the same red as a refused claim tells somebody their
// burn went wrong when nothing has gone wrong.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isWaiting } from './burn.js';

test('the relay\'s own waiting messages are recognised', () => {
  for (const m of [
    'the relay is waiting for its funding to be mined',
    'that funding output is still in the mempool',
    'the relay is publishing something else; try again in a moment',
    'the relay is publishing another claim; try again in a moment',
    'Too many requests.',
    'the Zcash node answered 429',
    'The relay is still publishing this. It is not lost — reload in a minute and it will be here.',
  ]) {
    assert.equal(isWaiting(m), true, `should be a wait: ${m}`);
  }
});

test('real refusals stay refusals', () => {
  for (const m of [
    'that is not a base58 Solana mint address',
    'a ticker is at most 8 characters',
    'that signature hashes to abc, not def',
    'that address exists on Solana but is not a token mint',
    'the relay built a transaction that fails its own signature check',
    'That is not a Zcash t1 address.',
    'You declined it in your wallet. Nothing was burned.',
  ]) {
    assert.equal(isWaiting(m), false, `should be an error: ${m}`);
  }
});

test('nothing at all is not a wait', () => {
  assert.equal(isWaiting(null), false);
  assert.equal(isWaiting(undefined), false);
  assert.equal(isWaiting(''), false);
});
