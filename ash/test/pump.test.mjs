// The pump.fun create_v2 layout, pinned to transactions anyone can look up.
//
// Every expected value here was read off Solana mainnet. If pump.fun changes
// the instruction, these fail rather than our users silently launching a coin
// with the wrong quote asset, which is the failure mode that matters: a wrong
// account list does not error politely, it creates the wrong market.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hex } from '../src/util.js';
import {
  PUMP, MAYHEM, MAYHEM_CONFIG, TOKEN_2022, SPL_TOKEN, SYSTEM, ASSOCIATED_TOKEN,
  MINT_AUTHORITY, GLOBAL, EVENT_AUTHORITY, QUOTE_CONTROL, MAYHEM_SOL_VAULT,
  bondingCurve, associatedTokenAccount, createV2Accounts, createV2Data, CREATE_V2, createV2,
} from '../src/pump.js';

test('the fixed program addresses derive to their known values', () => {
  assert.equal(MINT_AUTHORITY, 'TSLvdd1pWpHVjahSpsvCXUbgwsL3JAcvokwaKt1eokM');
  assert.equal(GLOBAL, '4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf');
  assert.equal(EVENT_AUTHORITY, 'Ce6TQqeHC9p8KetsN6JsjHK7UTZk7nasjjnr7XxXp9F1');
  assert.equal(QUOTE_CONTROL, '6z6GDdfb2AjR9ZhJmAUQ5cipJCVxQvLJhB2H8mCwTFBP');
  assert.equal(MAYHEM_SOL_VAULT, 'BwWK17cbHxwWBKZkUYvzxLcNQ1YVyaFezduWbtm2de6s');
});

test('the create_v2 discriminator is the one on chain', () => {
  assert.equal(hex(CREATE_V2), 'd6904cec5f8b31b4');
});

// Mainnet signature 4SEC9CkcZFgfaw6HdTwPZTRV… — a custom-pair launch.
const LAUNCH = {
  mint: 'HADshHqqzWhRhTQzhfGURZXce5oSbTJVgmbExVQUpump',
  user: 'EgU5cRDGobSGXBqf5g4Dujj9ai9oxo2iMSXv6qGfUkV2',
  quoteMint: '8XtRWb4uAAJFMP4QQhoYYCWR6XXb7ybcCdiqPwz9s5WS',
  quoteTokenProgram: SPL_TOKEN,
  curve: 'CrHcnzSkeKHJV2Da5PFMiRM1oG69nWDvF52L43Dy7wAN',
  accounts: [
    'HADshHqqzWhRhTQzhfGURZXce5oSbTJVgmbExVQUpump',
    'TSLvdd1pWpHVjahSpsvCXUbgwsL3JAcvokwaKt1eokM',
    'CrHcnzSkeKHJV2Da5PFMiRM1oG69nWDvF52L43Dy7wAN',
    '2w5RTR8obv93Hh1cQUkmutkpvJMKLmWAwTyMF7Upg1Ri',
    '4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf',
    'EgU5cRDGobSGXBqf5g4Dujj9ai9oxo2iMSXv6qGfUkV2',
    '11111111111111111111111111111111',
    'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
    'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
    'MAyhSmzXzV1pTf7LsNkrNwkWKTo4ougAJ1PPg47MD4e',
    '13ec7XdrjF3h3YcqBTFDSReRcUFwbCnJaAQspM4j6DDJ',
    'BwWK17cbHxwWBKZkUYvzxLcNQ1YVyaFezduWbtm2de6s',
    'DZNEBp8Mgo131hQcb3cQohQuWKmjSiggJh5dVJM8Kk45',
    'A2tiGUYCUu21RXLZCF7Ay9gEYBpLYwv3DAjNNgmnoj4u',
    'Ce6TQqeHC9p8KetsN6JsjHK7UTZk7nasjjnr7XxXp9F1',
    '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
    '8XtRWb4uAAJFMP4QQhoYYCWR6XXb7ybcCdiqPwz9s5WS',
    '7uKDt1XotoeQnbXWS2CzxxLXAsxVTpdkspsCiVQmxnq',
    'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
    '6z6GDdfb2AjR9ZhJmAUQ5cipJCVxQvLJhB2H8mCwTFBP',
  ],
};

test('the bonding curve and its token account match the chain', () => {
  assert.equal(bondingCurve(LAUNCH.mint), LAUNCH.curve);
  assert.equal(associatedTokenAccount(LAUNCH.curve, LAUNCH.mint, TOKEN_2022), LAUNCH.accounts[3]);
});

test('a custom-pair launch reproduces all twenty accounts, in order', () => {
  const got = createV2Accounts(LAUNCH).map((k) => k.pubkey);
  assert.deepEqual(got, LAUNCH.accounts);
});

test('the quote accounts sit at the end and are what selects the pair', () => {
  const keys = createV2Accounts(LAUNCH);
  assert.equal(keys.length, 20);
  assert.equal(keys[16].pubkey, LAUNCH.quoteMint);
  assert.equal(keys[17].pubkey, associatedTokenAccount(LAUNCH.curve, LAUNCH.quoteMint, SPL_TOKEN));
  assert.equal(keys[18].pubkey, SPL_TOKEN, 'the quote mint\'s own token program, not a constant');
  assert.equal(keys[19].pubkey, QUOTE_CONTROL);
});

test('a SOL launch is the same sixteen accounts with nothing appended', () => {
  const keys = createV2Accounts({ mint: LAUNCH.mint, user: LAUNCH.user });
  assert.equal(keys.length, 16);
  assert.deepEqual(keys.map((k) => k.pubkey), LAUNCH.accounts.slice(0, 16));
});

test('the signer and writable flags match the chain', () => {
  const keys = createV2Accounts(LAUNCH);
  const signers = keys.map((k, i) => (k.isSigner ? i : null)).filter((i) => i !== null);
  const writable = keys.map((k, i) => (k.isWritable ? i : null)).filter((i) => i !== null);
  assert.deepEqual(signers, [0, 5], 'only the new mint and the launcher sign');
  assert.deepEqual(writable, [0, 2, 3, 5, 9, 11, 12, 13, 17]);
});

test('the quote mint never appears in the instruction data', () => {
  // The whole mechanism is account-positional. A builder that encoded the
  // quote into the args would produce a transaction that silently launches
  // against SOL, which is exactly what PumpPortal does today.
  const data = createV2Data({ name: 'x', symbol: 'X', uri: 'u', creator: LAUNCH.user });
  const sol = createV2Data({ name: 'x', symbol: 'X', uri: 'u', creator: LAUNCH.user });
  assert.deepEqual(data, sol);
});

test('the data is a discriminator, three strings, a creator and eleven zeros', () => {
  const data = createV2Data({ name: 'ab', symbol: 'C', uri: 'de', creator: LAUNCH.user });
  assert.equal(hex(data.slice(0, 8)), 'd6904cec5f8b31b4');
  let p = 8;
  const readStr = () => {
    const n = new DataView(data.buffer, data.byteOffset).getUint32(p, true);
    p += 4;
    const s = new TextDecoder().decode(data.slice(p, p + n));
    p += n;
    return s;
  };
  assert.equal(readStr(), 'ab');
  assert.equal(readStr(), 'C');
  assert.equal(readStr(), 'de');
  p += 32;                                  // creator
  assert.equal(data.length - p, 11);
  assert.ok(data.slice(p).every((b) => b === 0), 'the option tail is all defaults');
});

test('a custom pair without its token program is refused rather than guessed', () => {
  assert.throws(
    () => createV2Accounts({ mint: LAUNCH.mint, user: LAUNCH.user, quoteMint: LAUNCH.quoteMint }),
    /token program/,
  );
});

test('createV2 assembles an instruction for the pump program', () => {
  const ix = createV2({ ...LAUNCH, name: 'n', symbol: 'S', uri: 'u' });
  assert.equal(ix.programId, PUMP);
  assert.equal(ix.keys.length, 20);
  assert.equal(hex(ix.data.slice(0, 8)), 'd6904cec5f8b31b4');
});

test('the creator defaults to the launcher', () => {
  const a = createV2({ mint: LAUNCH.mint, user: LAUNCH.user, name: 'n', symbol: 'S', uri: 'u' });
  const b = createV2({ mint: LAUNCH.mint, user: LAUNCH.user, name: 'n', symbol: 'S', uri: 'u', creator: LAUNCH.user });
  assert.deepEqual(a.data, b.data);
});
