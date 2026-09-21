// Building a pump.fun launch ourselves.
//
// We have always handed this job to PumpPortal: post the metadata, get back an
// unsigned transaction, let the wallet sign it. That works, and it still does
// for an ordinary SOL launch.
//
// It cannot do a custom pair. pump.fun lets a coin be quoted in something other
// than SOL — Bitcoin, Zcash, an xStock equity — and PumpPortal's create action
// has no way to say so. Worse, it does not refuse: pass it a quote mint and it
// returns a byte-identical SOL transaction. A launchpad built on that would
// show somebody a Bitcoin pair, take their fee, and create a SOL coin.
//
// So the custom-pair path is built here instead, from what the chain actually
// does rather than from anyone's documentation (the public docs are stale on
// this exact point: they describe three optional accounts where the program
// wants four). Every address below was derived and then checked against real
// mainnet launches; see pump.test.mjs, which pins the layout to transactions
// anyone can look up.

import { sha256 } from '@noble/hashes/sha2.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { b58, unb58, cat, ascii, le } from './util.js';

// ── programs ────────────────────────────────────────────────────────

export const PUMP = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
export const SYSTEM = '11111111111111111111111111111111';
export const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
export const SPL_TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const ASSOCIATED_TOKEN = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';

// pump.fun's "mayhem" side-game program. A launch names its accounts whether or
// not the mode is on, and two of them are per-mint addresses that do not exist
// yet. They still have to be at the right addresses.
export const MAYHEM = 'MAyhSmzXzV1pTf7LsNkrNwkWKTo4ougAJ1PPg47MD4e';
export const MAYHEM_CONFIG = '13ec7XdrjF3h3YcqBTFDSReRcUFwbCnJaAQspM4j6DDJ';

const PDA_MARKER = ascii('ProgramDerivedAddress');

/** Is this 32-byte value a point on ed25519 — that is, could it have a key? */
function onCurve(bytes) {
  try {
    ed25519.Point.fromBytes(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * Solana's find_program_address.
 *
 * Counts down from bump 255 for the first hash that is NOT a valid ed25519
 * point, which is precisely what makes it an address nobody holds a key for.
 */
export function findPda(seeds, programId) {
  const program = unb58(programId);
  for (let bump = 255; bump >= 0; bump--) {
    const h = sha256(cat(...seeds, Uint8Array.of(bump), program, PDA_MARKER));
    if (!onCurve(h)) return { address: b58(h), bump };
  }
  throw new Error('no bump produced an off-curve address');
}

/** The associated token account for an owner and a mint, under a token program. */
export const associatedTokenAccount = (owner, mint, tokenProgram) =>
  findPda([unb58(owner), unb58(tokenProgram), unb58(mint)], ASSOCIATED_TOKEN).address;

// ── the fixed addresses ─────────────────────────────────────────────
//
// Derived once here rather than pasted, so that a wrong constant is impossible
// rather than merely unlikely. The tests assert each against its known value.

export const MINT_AUTHORITY = findPda([ascii('mint-authority')], PUMP).address;
export const GLOBAL = findPda([ascii('global')], PUMP).address;
export const EVENT_AUTHORITY = findPda([ascii('__event_authority')], PUMP).address;
export const QUOTE_CONTROL = findPda([ascii('quote-control')], PUMP).address;
export const MAYHEM_SOL_VAULT = findPda([ascii('sol-vault')], MAYHEM).address;

/** The bonding curve for a mint. */
export const bondingCurve = (mint) => findPda([ascii('bonding-curve'), unb58(mint)], PUMP).address;

// ── the instruction ─────────────────────────────────────────────────

/** Anchor discriminator for create_v2: sha256("global:create_v2")[0..8]. */
export const CREATE_V2 = sha256(ascii('global:create_v2')).slice(0, 8);

/** A borsh string: u32 length, then the bytes. */
const str = (s) => {
  const bytes = ascii(String(s));
  return cat(le(bytes.length, 4), bytes);
};

/**
 * The instruction data.
 *
 * Note what is NOT in here: the quote mint. A custom pair and a SOL launch
 * carry byte-identical argument shapes, and the quote is chosen entirely by
 * which accounts are passed. That is the single most surprising fact about
 * this instruction and the reason a builder can get it silently wrong.
 *
 * The eleven trailing bytes are three optional settings — cashback, a
 * configurable creator fee, holder rewards. All zero means "the defaults",
 * which is what an ordinary launch sends.
 */
export function createV2Data({ name, symbol, uri, creator }) {
  return cat(CREATE_V2, str(name), str(symbol), str(uri), unb58(creator), new Uint8Array(11));
}

const key = (pubkey, isSigner, isWritable) => ({ pubkey, isSigner, isWritable });

/**
 * The accounts for create_v2, in order.
 *
 * Sixteen for a SOL launch. For a custom pair, four more are appended, and
 * their presence is the whole mechanism: the program reads the quote asset off
 * the end of the account list. Passing none means SOL.
 *
 * `quoteTokenProgram` is not a constant — it is whichever token program owns
 * the quote mint. Zcash's wrapped ZEC is a legacy SPL token; the xStock
 * equities are Token-2022. Getting it wrong derives the wrong token account.
 */
export function createV2Accounts({ mint, user, quoteMint = null, quoteTokenProgram = null }) {
  const curve = bondingCurve(mint);

  const accounts = [
    key(mint, true, true),
    key(MINT_AUTHORITY, false, false),
    key(curve, false, true),
    key(associatedTokenAccount(curve, mint, TOKEN_2022), false, true),
    key(GLOBAL, false, false),
    key(user, true, true),
    key(SYSTEM, false, false),
    key(TOKEN_2022, false, false),
    key(ASSOCIATED_TOKEN, false, false),
    key(MAYHEM, false, true),
    key(MAYHEM_CONFIG, false, false),
    key(MAYHEM_SOL_VAULT, false, true),
    key(findPda([ascii('mayhem-state'), unb58(mint)], MAYHEM).address, false, true),
    key(associatedTokenAccount(MAYHEM_SOL_VAULT, mint, TOKEN_2022), false, true),
    key(EVENT_AUTHORITY, false, false),
    key(PUMP, false, false),
  ];

  if (!quoteMint) return accounts;

  if (!quoteTokenProgram) throw new Error('a custom pair needs the quote mint\'s token program');
  return [
    ...accounts,
    key(quoteMint, false, false),
    key(associatedTokenAccount(curve, quoteMint, quoteTokenProgram), false, true),
    key(quoteTokenProgram, false, false),
    key(QUOTE_CONTROL, false, false),
  ];
}

/** The whole instruction, ready for compileV0. */
export function createV2({ mint, user, name, symbol, uri, creator = null, quoteMint = null, quoteTokenProgram = null }) {
  return {
    programId: PUMP,
    keys: createV2Accounts({ mint, user, quoteMint, quoteTokenProgram }),
    data: createV2Data({ name, symbol, uri, creator: creator ?? user }),
  };
}
