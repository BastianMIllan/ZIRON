// Launching a token on pump.fun, from this page, with the visitor's wallet.
//
// The shape of it: we generate the mint keypair here, ask PumpPortal to build
// the create transaction, sign the mint's own slot, and hand the whole thing
// to the wallet to sign as fee payer and broadcast. No key of the visitor's
// ever reaches this page, and no key of ours signs anything — PumpPortal's
// other API takes custody of a wallet, and we do not use it.
//
// Generating the mint locally has a second payoff: the mint address is known
// before anything is broadcast, so the same screen can show the $ZIRON GENESIS
// record for a token that does not exist yet.

import { ed25519 } from '@noble/curves/ed25519.js';
import { b58 } from '../../ash/src/util.js';
import { createV2 } from '../../ash/src/pump.js';
import { signAndSend, state } from './wallet.js';
import { WSOL } from './pairs.js';

/** pump.fun mints are six-decimal. Anything else desynchronises the rate. */
export const PUMP_DECIMALS = 6;

/** Read a compact-u16 at `p`. Returns [value, offsetAfter]. */
function readCompactU16(b, p) {
  let v = 0;
  let shift = 0;
  for (;;) {
    const x = b[p++];
    v |= (x & 0x7f) << shift;
    if (!(x & 0x80)) break;
    shift += 7;
  }
  return [v, p];
}

/**
 * Put the mint's signature in the slot that belongs to it.
 *
 * The wire layout is: compact-u16 signature count, that many 64-byte slots,
 * then the message. A signer's slot index is its index in the message's static
 * key list, which is why we can find ours without deserialising the rest.
 */
export function signAsMint(tx, mintAddress, mintSecret) {
  let [count, p] = readCompactU16(tx, 0);
  const sigStart = p;
  const msgStart = p + 64 * count;
  const message = tx.subarray(msgStart);

  // Skip the version byte (v0 sets the high bit) and the 3-byte header.
  let q = msgStart + ((tx[msgStart] & 0x80) ? 1 : 0) + 3;
  let keyCount;
  [keyCount, q] = readCompactU16(tx, q);

  let slot = -1;
  for (let i = 0; i < keyCount; i++, q += 32) {
    if (b58(tx.subarray(q, q + 32)) === mintAddress) { slot = i; break; }
  }
  if (slot < 0) throw new Error('The launch transaction does not mention this mint.');
  if (slot >= count) throw new Error('The launch transaction does not ask the mint to sign.');

  tx.set(ed25519.sign(message, mintSecret), sigStart + slot * 64);
  return tx;
}

/** A fresh mint. The secret never leaves this tab and is discarded after launch. */
export function newMint() {
  const secret = ed25519.utils.randomSecretKey();
  return { secret, address: b58(ed25519.getPublicKey(secret)) };
}

/**
 * Upload name, ticker, image and links. Returns pump.fun's metadata URI.
 * Proxied through our own origin, so the page needs no third-party
 * connect-src entry and a provider key could be added later without touching
 * the client.
 */
export async function uploadMetadata({ file, name, symbol, description = '', twitter = '', telegram = '', website = '' }) {
  // FormData will happily stringify anything, so a wrong argument here becomes
  // a confusing 400 from a third party rather than an error at the call site.
  if (!(file instanceof Blob)) {
    throw new Error('No image file was provided — pass the File, not the input element.');
  }

  // Name the upload from its actual type, not its extension. A JPEG saved as
  // .jfif is still a JPEG, and a host that filters on the extension would
  // refuse a perfectly good image.
  const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
  const ext = EXT[file.type] ?? 'png';
  const base = (file.name || 'image').replace(/\.[^.]+$/, '') || 'image';

  const fd = new FormData();
  fd.append('file', file, `${base}.${ext}`);
  fd.append('name', name);
  fd.append('symbol', symbol);
  fd.append('description', description);
  fd.append('twitter', twitter);
  fd.append('telegram', telegram);
  fd.append('website', website);
  fd.append('showName', 'true');

  const res = await fetch('/api/ipfs', { method: 'POST', body: fd });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `The image could not be uploaded (${res.status}).`);
  if (!body.metadataUri) throw new Error('The metadata host returned no URI.');
  return body.metadataUri;
}

/** Ask for the unsigned create transaction. */
export async function buildCreate({ payer, mintAddress, name, symbol, metadataUri, devBuySol = 0, slippage = 10, priorityFee = 0.0005 }) {
  const res = await fetch('/api/pump/create', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'create',
      publicKey: payer,
      tokenMetadata: { name, symbol, uri: metadataUri },
      mint: mintAddress,
      denominatedInSol: 'true',
      amount: devBuySol,
      slippage,
      priorityFee,
      pool: 'pump',
    }),
  });

  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error ?? `The launch service refused this (${res.status}).`);
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length < 96) throw new Error('The launch service returned something that is not a transaction.');
  return bytes;
}

/**
 * Build a custom-pair create ourselves.
 *
 * PumpPortal cannot do this. Its create action has no way to name a quote
 * asset, and — the part that matters — it does not refuse one: pass it a quote
 * mint and it returns an ordinary SOL transaction. A launchpad that trusted it
 * would show somebody a Bitcoin pair, take their fee and create a SOL coin.
 *
 * So for anything other than SOL the instruction is assembled here, from the
 * account layout in ash/src/pump.js, which is pinned by tests to real mainnet
 * launches.
 */
export async function buildCustomPairCreate({ payer, mintAddress, name, symbol, metadataUri, quote }) {
  const { latestBlockhash } = await import('./rpc.js');
  const { compileV0, computeUnitLimit, computeUnitPrice } = await import('./tx.js');

  if (!quote?.mint || !quote?.tokenProgram) {
    throw new Error('That pair is missing its token program, so the launch cannot be built safely.');
  }

  const { blockhash } = await latestBlockhash();
  const { tx } = compileV0({
    feePayer: payer,
    recentBlockhash: blockhash,
    instructions: [
      // A create runs to roughly a quarter of a million units; the ceiling is
      // not charged for, only the units actually used.
      computeUnitLimit(400_000),
      computeUnitPrice(200_000),
      createV2({
        mint: mintAddress,
        user: payer,
        name,
        symbol,
        uri: metadataUri,
        quoteMint: quote.mint,
        quoteTokenProgram: quote.tokenProgram,
      }),
    ],
  });
  return tx;
}

/**
 * The whole launch, as one call.
 *
 * `onStep` is given a stage name before each network or wallet step, because
 * every one of them can stall and a silent button is how somebody clicks
 * twice and pays twice.
 */
export async function launchToken({ file, name, symbol, description, twitter, telegram, website, devBuySol = 0, quote = null, onStep = () => {} }) {
  if (!state.account) throw new Error('Connect a wallet first.');
  const payer = state.account.address;

  onStep('metadata');
  const metadataUri = await uploadMetadata({ file, name, symbol, description, twitter, telegram, website });

  const mint = newMint();

  const custom = Boolean(quote) && quote.mint !== WSOL;

  onStep('building');
  const unsigned = custom
    ? await buildCustomPairCreate({ payer, mintAddress: mint.address, name, symbol, metadataUri, quote })
    : await buildCreate({ payer, mintAddress: mint.address, name, symbol, metadataUri, devBuySol });

  // Ask the cluster what this does before a human is asked to approve it.
  // On the custom-pair path we assembled the accounts ourselves, and a wrong
  // account list does not fail politely — it creates the wrong market.
  if (custom) {
    onStep('checking');
    const { simulate } = await import('./rpc.js');
    const { toBase64 } = await import('./tx.js');
    const sim = await simulate(toBase64(unsigned));
    if (sim.err && !/Signature/i.test(JSON.stringify(sim.err))) {
      const logs = (sim.logs ?? []).filter((l) => /Error|failed|constraint/i.test(l)).slice(-3);
      throw new Error('The chain rejected this launch before it was signed: '
        + JSON.stringify(sim.err) + (logs.length ? ' — ' + logs.join(' / ') : ''));
    }
  }

  onStep('mint-signature');
  const partly = signAsMint(unsigned, mint.address, mint.secret);

  onStep('wallet');
  const result = await signAndSend(partly);

  // signAndSend gives back signature bytes when the wallet broadcast, or a
  // signed transaction when it only signs. The second case needs our proxy.
  let signature;
  if (result instanceof Uint8Array && result.length === 64) {
    signature = b58(result);
  } else {
    onStep('broadcasting');
    const { send: sendTx } = await import('./rpc.js');
    const { toBase64 } = await import('./tx.js');
    signature = await sendTx(toBase64(result));
  }

  // Wait for the network to actually have it before anyone asks Solana about
  // this mint. Registering is the next step and it fails on a mint that is not
  // visible yet, which is a confusing way to end a launch that worked.
  onStep('confirming');
  try {
    const { confirm } = await import('./rpc.js');
    await confirm(signature, { commitment: 'confirmed', timeoutMs: 60_000 });
  } catch {
    // The launch is broadcast either way; the registration step retries on its
    // own. A confirmation we could not read is not a failed launch.
  }

  return {
    signature, mint: mint.address, metadataUri, decimals: PUMP_DECIMALS,
    quote: custom ? { mint: quote.mint, symbol: quote.symbol } : null,
  };
}
