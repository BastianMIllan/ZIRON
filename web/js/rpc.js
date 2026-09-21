// Solana reads and sends, through our own origin.
//
// The page never calls a Solana RPC directly. api.mainnet-beta.solana.com
// answers 403 to any request carrying an Origin header, so a browser cannot
// use it at all, and a paid endpoint's key must not ship in a public bundle.
// node/server.mjs forwards a fixed list of methods and nothing else.
//
// Worth being plain about: this does put our server in the path of what a
// visitor looks up, on a project whose point is privacy. It sees an IP and a
// token account, never a key and never a Zcash note. The page says so.

const ENDPOINT = '/rpc';

export class RpcError extends Error {
  constructor(message, { code = null, method = null } = {}) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    this.method = method;
  }
}

/** One JSON-RPC call. Throws RpcError rather than returning a shape to inspect. */
export async function rpc(method, params = [], { signal } = {}) {
  let res;
  try {
    res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method, params }),
      signal,
    });
  } catch (e) {
    throw new RpcError(`Could not reach the node: ${e.message}`, { method });
  }

  let body;
  try {
    body = await res.json();
  } catch {
    throw new RpcError(`The node returned ${res.status} with no JSON.`, { method });
  }

  if (!res.ok) throw new RpcError(body?.error?.message ?? body?.error ?? `HTTP ${res.status}`, { method });
  if (body.error) throw new RpcError(body.error.message ?? String(body.error), { code: body.error.code, method });
  return body.result;
}

export const SPL_TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

/**
 * Every token account this owner holds for one mint, across both token
 * programs. pump.fun mints are Token-2022, older SPL mints are not, and a
 * wallet may hold either — asking only about the classic program is how a
 * balance goes missing.
 */
export async function tokenAccountsFor(owner, mint) {
  const out = [];
  for (const programId of [SPL_TOKEN, TOKEN_2022]) {
    let res;
    try {
      res = await rpc('getTokenAccountsByOwner', [owner, { mint }, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
    } catch (e) {
      // One program failing is not proof of no balance in the other.
      if (e.code === -32602) continue;
      throw e;
    }
    for (const { pubkey, account } of res?.value ?? []) {
      const info = account?.data?.parsed?.info;
      if (!info) continue;
      // getTokenAccountsByOwner filtered by mint does not filter by program,
      // so check which program actually owns the account we got back.
      out.push({
        pubkey,
        programId: account.owner ?? programId,
        amount: BigInt(info.tokenAmount?.amount ?? '0'),
        decimals: info.tokenAmount?.decimals ?? 0,
      });
    }
    break; // the mint filter already searched both; one pass is enough
  }
  return out.sort((a, b) => (b.amount > a.amount ? 1 : b.amount < a.amount ? -1 : 0));
}

/** The most recent blockhash a transaction can be built against. */
export async function latestBlockhash() {
  const r = await rpc('getLatestBlockhash', [{ commitment: 'finalized' }]);
  return { blockhash: r.value.blockhash, lastValidBlockHeight: r.value.lastValidBlockHeight };
}

/** Ask the cluster what a transaction would do, before asking a human to sign it. */
export async function simulate(base64Tx) {
  const r = await rpc('simulateTransaction', [base64Tx, { encoding: 'base64', commitment: 'confirmed', replaceRecentBlockhash: true }]);
  return r.value;
}

export async function send(base64Tx) {
  return rpc('sendTransaction', [base64Tx, { encoding: 'base64', skipPreflight: false, maxRetries: 3 }]);
}

/**
 * Wait for a signature to reach a commitment. Polls, because the proxy speaks
 * HTTP and a websocket subscription would need another origin.
 */
export async function confirm(signature, { commitment = 'finalized', timeoutMs = 90_000, onTick } = {}) {
  const started = Date.now();
  const wanted = commitment === 'finalized' ? ['finalized'] : ['confirmed', 'finalized'];
  while (Date.now() - started < timeoutMs) {
    const r = await rpc('getSignatureStatuses', [[signature], { searchTransactionHistory: true }]);
    const st = r?.value?.[0];
    if (st?.err) throw new RpcError('The transaction failed on chain: ' + JSON.stringify(st.err), { method: 'confirm' });
    if (st?.confirmationStatus && wanted.includes(st.confirmationStatus)) return st;
    onTick?.(st ?? null, Date.now() - started);
    await new Promise((r2) => setTimeout(r2, 1500));
  }
  throw new RpcError('Timed out waiting for confirmation. The transaction may still land.', { method: 'confirm' });
}
