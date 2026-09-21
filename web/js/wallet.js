// Solana wallet connect, through the Wallet Standard.
//
// No per-wallet code and no adapter zoo: Phantom, Solflare and Backpack all
// register themselves on the page, and we talk to whichever ones are there.
// Extensions inject their provider over window events rather than by fetching
// a script, so the page's `script-src 'self'` does not stand in the way.
//
// This module holds the connection and nothing else. It never builds a
// transaction and never touches a key — signing is always the wallet's job,
// which is what keeps the page non-custodial.

import { getWallets } from '@wallet-standard/app';

const CONNECT = 'standard:connect';
const DISCONNECT = 'standard:disconnect';
const EVENTS = 'standard:events';
export const SIGN_AND_SEND = 'solana:signAndSendTransaction';
export const SIGN_TX = 'solana:signTransaction';
export const CHAIN = 'solana:mainnet';

// Which wallet the visitor last used, so a return visit can offer it first.
// A preference, never a credential.
const REMEMBERED = 'ziron.wallet';

const remember = (name) => { try { localStorage.setItem(REMEMBERED, name); } catch { /* private mode */ } };
const remembered = () => { try { return localStorage.getItem(REMEMBERED); } catch { return null; } };
const forget = () => { try { localStorage.removeItem(REMEMBERED); } catch { /* nothing to do */ } };

/** Every installed wallet that can sign a Solana mainnet transaction. */
export function solanaWallets() {
  return getWallets().get().filter((w) =>
    w.chains?.includes(CHAIN)
    && w.features?.[CONNECT]
    && (w.features[SIGN_AND_SEND] || w.features[SIGN_TX]));
}

/**
 * Wallets may register after the page has loaded, which is why a picker built
 * once on DOMContentLoaded intermittently shows "no wallets found".
 */
export function onWalletsChanged(cb) {
  return getWallets().on('register', cb);
}

/** The live connection, or null. */
export const state = { wallet: null, account: null };

const listeners = new Set();
export function onChange(cb) { listeners.add(cb); return () => listeners.delete(cb); }
const announce = () => { for (const cb of listeners) { try { cb(state); } catch (e) { console.error(e); } } };

let offAccountChange = null;

/**
 * Connect. `silent` asks the wallet to reconnect only if it already trusts
 * this origin, so a return visit does not throw a popup at someone who has
 * not clicked anything.
 */
export async function connect(wallet, { silent = false } = {}) {
  const { accounts } = await wallet.features[CONNECT].connect(silent ? { silent: true } : undefined);
  const account = accounts.find((a) => a.chains?.includes(CHAIN)) ?? accounts[0];
  if (!account) throw new Error('That wallet returned no Solana mainnet account.');

  state.wallet = wallet;
  state.account = account;
  remember(wallet.name);

  // An account switch inside the wallet must reset the page, or it will keep
  // showing balances for an address the user has walked away from.
  offAccountChange?.();
  offAccountChange = wallet.features[EVENTS]?.on('change', (props) => {
    if (!('accounts' in props)) return;
    const next = props.accounts?.find((a) => a.chains?.includes(CHAIN)) ?? props.accounts?.[0] ?? null;
    state.account = next;
    if (!next) state.wallet = null;
    announce();
  }) ?? null;

  announce();
  return account;
}

export async function disconnect() {
  const w = state.wallet;
  offAccountChange?.();
  offAccountChange = null;
  state.wallet = null;
  state.account = null;
  forget();
  try { await w?.features?.[DISCONNECT]?.disconnect(); } catch { /* already gone */ }
  announce();
}

/**
 * Offer to restore the previous session without prompting. Wallets that do not
 * support a silent connect simply refuse, which is the correct outcome: the
 * visitor stays disconnected until they ask.
 */
export async function restore() {
  const name = remembered();
  if (!name) return null;
  const w = solanaWallets().find((x) => x.name === name);
  if (!w) return null;
  try {
    return await connect(w, { silent: true });
  } catch {
    return null;
  }
}

/** The connected address as base58, or null. The Wallet Standard hands it to us already encoded. */
export const address = () => state.account?.address ?? null;

/**
 * Sign and send, preferring the wallet's own send so it can use its RPC and
 * its own retry policy. Returns a base58 signature.
 *
 * `tx` is a serialised v0 transaction (Uint8Array) from web/js/tx.js.
 */
export async function signAndSend(tx) {
  const { wallet, account } = state;
  if (!wallet || !account) throw new Error('No wallet connected.');

  if (wallet.features[SIGN_AND_SEND]) {
    const [out] = await wallet.features[SIGN_AND_SEND].signAndSendTransaction({
      account, chain: CHAIN, transaction: tx,
    });
    return out.signature;          // bytes; the caller encodes
  }

  // Wallets that only sign hand the bytes back and expect us to broadcast.
  const [out] = await wallet.features[SIGN_TX].signTransaction({
    account, chain: CHAIN, transaction: tx,
  });
  return out.signedTransaction;    // caller sends it
}

/** True when the connected wallet broadcasts for us. */
export const walletSends = () => Boolean(state.wallet?.features?.[SIGN_AND_SEND]);
