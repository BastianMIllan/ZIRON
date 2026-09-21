// Demo mode: the real pad, driven by a script instead of by two chains.
//
// This exists to be filmed. A launch on mainnet costs SOL and creates a coin
// that will outlive the video; a burn destroys tokens irreversibly, on camera,
// with no undo; and a registration waits ten Zcash blocks, which is fifteen
// minutes that cannot appear in a ninety second cut. None of that can be
// rehearsed, and a demo that cannot be rehearsed cannot be filmed.
//
// So the pixels stay real and the chains do not. Every stylesheet, every
// component and every state transition below is the production app. What is
// replaced is the boundary: a wallet that approves on cue, and a fetch that
// answers our own endpoints from a script with timings chosen for a camera.
//
// Nothing here loads unless it is switched on, and it will not switch on away
// from a local machine. See `enabled()`.

import { getWallets } from '@wallet-standard/app';

// ── the switch ──────────────────────────────────────────────────────

const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/;

/**
 * Demo mode runs only on a local machine, and only when asked for.
 *
 * Two conditions rather than one, because a fake wallet that could be turned
 * on by a query string on the live site would be a way to show a visitor a
 * launch that never happened.
 */
export function enabled() {
  try {
    if (!LOCAL.test(location.hostname)) return false;
    return new URLSearchParams(location.search).has('demo');
  } catch {
    return false;
  }
}

// ── the script ──────────────────────────────────────────────────────
//
// Timings are chosen to be filmable: long enough to read, short enough to cut.
// They are the one thing here that is not trying to be realistic.

const BEAT = {
  walletApprove: 900,        // the pause where a real popup would be
  broadcast: 700,
  confirm: 1400,
  register: 2600,            // a real GENESIS takes far longer
  claim: 2200,
};

const WALLET = '7Xk2mPqVn4RtYbG9sLdA3cWuZfHjE6NvQ8TgKmBxRp1D';

/** A launch the video will perform. Fixed, so every take is identical. */
export const SCRIPT = {
  wallet: WALLET,
  mint: 'DEMoZ1Rn4kPqW8vT2xLcYbA6sHgJ5eNuF3mKdRtVpQ9w',
  launchSig: '5tQmXbV9rPkL2wYcH8dNfA4uZjE6sRvT3nGxKpBmW7hJqDyCzUaS1eoFgMi',
  genesisTxid: '9c41e7b0a5d28f36142bce09d7a83f5e6210bd4c8e73a9f051286bd3e4c7a09f',
  // No asset_id here on purpose: it is derived from the txid above, the way
  // the protocol derives it, rather than invented alongside it.
  symbol: 'IRON',
  name: 'Ironwood',
  decimals: 6,
  burnSig: '3hKpR7vY2nWqL9cXmB4dT6sAfE8uZjG5rNtV1xQwPkDyCbUa2eoFgMiHzS4',
  burnAmount: '250000000000',
  claimTxid: 'e7208c4f9b1d63a5027ef8c41ba95d3607f2e8b4c9a105df63820ae4c17b9d5a',
  zaddr: 't1P2GcxGhzeM5tPk3r3JsGh1tEVArD4C2fB',
};

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// ── the wallet ──────────────────────────────────────────────────────

const encoder = new TextEncoder();

/** Base58, for turning our fixed signature strings back into bytes. */
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function unb58(s) {
  let n = 0n;
  for (const c of s) n = n * 58n + BigInt(B58.indexOf(c));
  let hex = n.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  const body = hex === '0' ? [] : hex.match(/../g).map((h) => parseInt(h, 16));
  let zeros = 0;
  while (s[zeros] === '1') zeros++;
  return Uint8Array.from([...new Uint8Array(zeros), ...body]);
}

const sigBytes = (s) => {
  const b = unb58(s);
  const out = new Uint8Array(64);
  out.set(b.slice(0, 64));
  return out;
};

/**
 * A Wallet Standard wallet that approves on cue.
 *
 * It registers itself the way an extension does, so the pad discovers it
 * through the same code path as Phantom and needs no demo-specific branch.
 * It holds no key and signs nothing: signAndSendTransaction returns a
 * signature from the script and the transaction is discarded.
 */
function registerDemoWallet() {
  const account = {
    address: WALLET,
    publicKey: unb58(WALLET),
    chains: ['solana:mainnet'],
    features: ['solana:signAndSendTransaction'],
    label: 'Demo',
    icon: undefined,
  };

  let connected = [];
  const listeners = new Set();

  getWallets().register({
    version: '1.0.0',
    name: 'Demo Wallet',
    // A neutral mark, so the capture shows a wallet without showing a brand
    // we have no business putting in our own promotional video.
    icon: 'data:image/svg+xml;base64,' + btoa(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">'
      + '<rect width="32" height="32" rx="8" fill="#17171d"/>'
      + '<rect x="7" y="10" width="18" height="13" rx="3" fill="none" stroke="#ff742b" stroke-width="2"/>'
      + '<circle cx="21" cy="16.5" r="1.8" fill="#ff742b"/></svg>'),
    chains: ['solana:mainnet'],
    get accounts() { return connected; },
    features: {
      'standard:connect': {
        version: '1.0.0',
        connect: async () => {
          await wait(400);
          connected = [account];
          for (const cb of listeners) cb({ accounts: connected });
          return { accounts: connected };
        },
      },
      'standard:disconnect': {
        version: '1.0.0',
        disconnect: async () => {
          connected = [];
          for (const cb of listeners) cb({ accounts: connected });
        },
      },
      'standard:events': {
        version: '1.0.0',
        on: (event, cb) => {
          if (event !== 'change') return () => {};
          listeners.add(cb);
          return () => listeners.delete(cb);
        },
      },
      'solana:signAndSendTransaction': {
        version: '1.0.0',
        supportedTransactionVersions: ['legacy', 0],
        signAndSendTransaction: async (...inputs) => {
          // The pause a real popup would occupy. The camera needs it and so
          // does anyone watching, who should see that a human approved this.
          await wait(BEAT.walletApprove);
          const first = state.signed++ === 0;
          // The launch is signed once and the burn once. The second approval
          // is therefore the burn, which is when the wallet's balance of the
          // coin should stop existing.
          if (!first) { state.burned = true; keep(); }
          return inputs.map(() => ({ signature: first ? sigBytes(SCRIPT.launchSig) : sigBytes(SCRIPT.burnSig) }));
        },
      },
    },
  });
}

// ── the chains ──────────────────────────────────────────────────────

// The take's state, carried across pages.
//
// A launch happens on the explorer and the burn happens on the coin's own
// page, so the script has to survive a navigation or the coin does not exist
// when we arrive to burn it. sessionStorage is the right scope: it follows the
// tab, and a new tab is a new take.
const TAKE = 'ziron.demo-take';

const blank = () => ({
  signed: 0, registered: false, burned: false, claimed: false,
  // The mint is generated in the tab, so the script cannot know it in advance.
  // Whatever the pad actually created is what every later screen must show.
  mint: null, symbol: SCRIPT.symbol, assetId: null,
});

function load() {
  try {
    const kept = JSON.parse(sessionStorage.getItem(TAKE) ?? 'null');
    return kept ? { ...blank(), ...kept } : null;
  } catch {
    return null;
  }
}

const state = load() ?? blank();

/** Called after anything the next page needs to know about. */
function keep() {
  try { sessionStorage.setItem(TAKE, JSON.stringify(state)); } catch { /* private mode */ }
}

/**
 * The asset_id, derived the way the protocol derives it.
 *
 * Nothing forces a demo to compute this honestly, but a video that shows an
 * asset_id which is not the tagged hash of the transaction beside it is a
 * video that contradicts the thing it is explaining.
 */
async function assetId() {
  if (state.assetId) return state.assetId;
  const { assetId: tagged } = await import('../../ash/src/hash.js');
  const { hex } = await import('../../ash/src/util.js');
  state.assetId = hex(await tagged(SCRIPT.genesisTxid));
  keep();
  return state.assetId;
}

/** The registry as the video needs it, before and after the launch lands. */
async function registry() {
  const assets = [];
  if (state.registered && state.assetId && state.mint) {
    assets.push({
      assetId: state.assetId,
      symbol: state.symbol,
      mint: '00'.repeat(32),
      mintB58: state.mint,
      decimals: SCRIPT.decimals,
      mintDecimals: SCRIPT.decimals,
      rateNum: 1,
      rateDen: 1,
      flags: 0,
      sealed: false,
      genesisTxid: SCRIPT.genesisTxid,
      height: null,
      canonical: true,
      contested: false,
      burnsIndexed: null,
      claims: state.claimed ? 1 : 0,
      burned: state.claimed ? SCRIPT.burnAmount : '0',
      issued: state.claimed ? SCRIPT.burnAmount : '0',
      confirming: true,
    });
  }
  return {
    generatedAt: new Date().toISOString(),
    network: 'main',
    tip: 3490812,
    assets,
    claims: [],
    refused: [],
    totals: {
      assets: assets.length,
      claims: state.claimed ? 1 : 0,
      burned: state.claimed ? SCRIPT.burnAmount : '0',
      issued: state.claimed ? SCRIPT.burnAmount : '0',
    },
    empty: assets.length === 0,
  };
}

/** Solana JSON-RPC, only the handful of methods the pad actually calls. */
async function solana(body) {
  const { method } = body;

  if (method === 'getLatestBlockhash') {
    return json({ result: { context: { slot: 448_951_002 }, value: { blockhash: 'HxK2mQ9vRtLpYbN4cWdA7sZfEjG6uTnV3xBmKpQwRyCz', lastValidBlockHeight: 427_001_118 } } });
  }
  if (method === 'simulateTransaction') {
    return json({ result: { value: { err: null, logs: [], unitsConsumed: 138_940 } } });
  }
  if (method === 'sendTransaction') {
    await wait(BEAT.broadcast);
    return json({ result: state.burned ? SCRIPT.burnSig : SCRIPT.launchSig });
  }
  if (method === 'getSignatureStatuses') {
    await wait(BEAT.confirm);
    return json({ result: { value: [{ slot: 448_951_040, confirmations: null, err: null, confirmationStatus: 'finalized' }] } });
  }
  if (method === 'getAccountInfo') {
    return json({ result: { context: { slot: 448_951_002 }, value: {
      owner: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
      data: { parsed: { type: 'mint', info: { decimals: SCRIPT.decimals, supply: '1000000000000000', mintAuthority: null } } },
    } } });
  }
  if (method === 'getTokenAccountsByOwner') {
    // Before the burn the wallet holds a balance; afterwards it does not.
    const amount = state.burned ? '0' : '1000000000000000';
    return json({ result: { context: { slot: 448_951_002 }, value: [{
      pubkey: 'FqR7vY2nWqL9cXmB4dT6sAfE8uZjG5rNtV1xQwPkDyCb',
      account: {
        owner: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
        data: { parsed: { info: { tokenAmount: { amount, decimals: SCRIPT.decimals } } } },
      },
    }] } });
  }
  return json({ result: null });
}

/** Our own endpoints, answered from the script. */
async function api(url, init) {
  const path = url.pathname;

  if (path === '/api/ipfs') {
    await wait(700);
    return json({ metadataUri: 'https://ipfs.io/ipfs/bafkreidemoironwoodmetadatauriplaceholder00000000000' });
  }

  if (path === '/api/pump/create') {
    await wait(600);

    // A real transaction, not a stand-in. The pad signs this as the new mint
    // by finding the mint's own slot in the message, so a blob of zeroes fails
    // exactly where it should. Building it properly keeps the signing step in
    // the video genuine: that ed25519 signature is really computed, over these
    // bytes, by a key generated in the tab a moment earlier.
    let body = {};
    try { body = JSON.parse(init?.body ?? '{}'); } catch { /* leave it empty */ }

    const { compileV0, computeUnitLimit, computeUnitPrice } = await import('./tx.js');
    const { createV2 } = await import('../../ash/src/pump.js');
    const { b58 } = await import('../../ash/src/util.js');

    const { tx } = compileV0({
      feePayer: body.publicKey,
      recentBlockhash: b58(Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + 11) & 0xff)),
      instructions: [
        computeUnitLimit(350_000),
        computeUnitPrice(200_000),
        createV2({
          mint: body.mint,
          user: body.publicKey,
          name: body.tokenMetadata?.name ?? SCRIPT.name,
          symbol: body.tokenMetadata?.symbol ?? SCRIPT.symbol,
          uri: body.tokenMetadata?.uri ?? '',
        }),
      ],
    });
    return new Response(tx, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
  }

  if (path === '/api/register') {
    let body = {};
    try { body = JSON.parse(init?.body ?? '{}'); } catch { /* leave it empty */ }
    if (body.mint) state.mint = body.mint;
    if (body.symbol) state.symbol = body.symbol;

    if (!state.registered) {
      await wait(BEAT.register);
      state.registered = true;
    }
    keep();
    const id = await assetId();
    return json({
      ok: true, already: false, txid: SCRIPT.genesisTxid, assetId: id,
      mint: state.mint, symbol: state.symbol, decimals: SCRIPT.decimals,
      mintDecimals: SCRIPT.decimals, rateNum: 1, rateDen: 1,
      fee: '15000', remaining: '2102800',
      explorer: `https://blockchair.com/zcash/transaction/${SCRIPT.genesisTxid}`,
    });
  }

  if (path === '/api/claim') {
    await wait(BEAT.claim);
    state.claimed = true;
    keep();
    return json({
      ok: true, already: false, txid: SCRIPT.claimTxid,
      fee: '15000', remaining: '2087800',
      explorer: `https://blockchair.com/zcash/transaction/${SCRIPT.claimTxid}`,
    });
  }

  if (path === '/api/zcash/tx') {
    return json({ txid: url.searchParams.get('txid'), found: true, mined: true, confirmations: 3, required: 10 });
  }

  if (path === "/data/registry.json") return json(await registry());

  return null;                      // not ours: let it through
}

// ── installation ────────────────────────────────────────────────────

/**
 * Put the script in front of the network.
 *
 * `fetch` is wrapped rather than the modules being edited, so not one line of
 * the production launch, burn or claim path differs between what is filmed and
 * what ships. Anything we do not recognise is passed straight through.
 */
export function install() {
  if (!enabled()) return false;

  // A new take starts from nothing.
  //
  // The pad deliberately remembers things across reloads: assets it registered
  // and has not seen counted, burns it made and has not seen claimed. That is
  // correct behaviour, and it makes filming impossible, because take two opens
  // with take one's coin already on the page. So the first page of a take
  // clears it, and later pages in the same take do not.
  const fresh = !load() || new URLSearchParams(location.search).get('demo') === 'reset';
  if (fresh) {
    for (const key of ['ziron.pending-assets', 'ziron.pending', 'ziron.wallet']) {
      try { localStorage.removeItem(key); } catch { /* private mode */ }
    }
    Object.assign(state, blank());
    keep();
  }

  registerDemoWallet();

  const real = globalThis.fetch.bind(globalThis);
  globalThis.fetch = async (input, init) => {
    const href = typeof input === 'string' ? input : (input?.url ?? String(input));
    let url;
    try {
      url = new URL(href, location.origin);
    } catch {
      return real(input, init);
    }
    if (url.origin !== location.origin) return real(input, init);

    if (url.pathname === '/rpc') {
      let body = {};
      try { body = JSON.parse(init?.body ?? '{}'); } catch { /* leave it empty */ }
      return solana(body);
    }

    const scripted = await api(url, init);
    return scripted ?? real(input, init);
  };

  document.documentElement.dataset.demo = 'on';
  console.log('[demo] the pad is running on a script; no chain is being touched');
  return true;
}

// Installed on import rather than by a caller, so that wrapping fetch happens
// before any module that uses it has had a chance to run. Off a local machine,
// or without the flag, this does nothing at all.
install();

export const script = SCRIPT;
