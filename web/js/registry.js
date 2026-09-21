// The registry the pad reads.
//
// One file, produced by `node node/index-chain.mjs` from real chains. The pad
// has no other data source and no fallback: if nothing has been registered, it
// shows nothing. A launchpad that invents inventory is lying about the only
// thing it exists to report.
//
// Amounts arrive as decimal strings because JSON has no integers wide enough,
// and are restored to BigInt here so nothing downstream does arithmetic on a
// float.

const PATH = 'data/registry.json';

const big = (v) => (typeof v === 'bigint' ? v : BigInt(v ?? 0));

export async function loadRegistry({ path = PATH, fetchImpl = globalThis.fetch } = {}) {
  let raw;
  try {
    const res = await fetchImpl(path, { cache: 'no-store' });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    raw = await res.json();
  } catch (e) {
    // A missing or unreadable registry is not an empty one. Say which.
    return {
      ok: false,
      empty: true,
      reason: `The registry could not be read (${e.message}). Run \`npm run index\` to build one.`,
      assets: [], claims: [], refused: [],
      totals: { assets: 0, claims: 0, burned: 0n, issued: 0n },
    };
  }

  const assets = (raw.assets ?? []).map((a) => ({
    ...a,
    burned: big(a.burned),
    issued: big(a.issued),
  }));

  return {
    ok: true,
    empty: assets.length === 0,
    reason: raw.reason ?? null,
    generatedAt: raw.generatedAt ?? null,
    network: raw.network ?? null,
    source: raw.source ?? null,
    tip: raw.tip ?? null,
    scanned: raw.scanned ?? null,
    solanaScan: raw.solanaScan ?? null,
    root: raw.root ?? null,
    assets,
    claims: (raw.claims ?? []).map((c) => ({
      ...c,
      entitled: big(c.entitled),
      burnAmount: big(c.burnAmount),
    })),
    refused: raw.refused ?? [],
    totals: {
      assets: assets.length,
      claims: raw.totals?.claims ?? 0,
      burned: big(raw.totals?.burned),
      issued: big(raw.totals?.issued),
    },
  };
}

/** One asset and everything the registry knows about it. */
export function assetFrom(registry, assetId) {
  const asset = registry.assets.find((a) => a.assetId === assetId);
  if (!asset) return null;
  const claims = registry.claims.filter((c) => c.assetId === assetId);
  return { ...asset, claimList: claims.slice().reverse() };
}

/** A short, honest description of where these figures came from. */
export function provenance(registry) {
  if (!registry.ok) return registry.reason;
  if (!registry.source) {
    // registry.reason names an environment variable, which is the right thing
    // to tell whoever runs the indexer and the wrong thing to tell a visitor.
    // With nothing indexed there is no provenance to state, and an empty
    // string hides the line rather than filling it with an apology.
    return '';
  }
  const s = registry.scanned;
  const when = registry.generatedAt ? new Date(registry.generatedAt).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : 'unknown time';
  const range = s ? `blocks ${s.from.toLocaleString('en-US')}–${s.to.toLocaleString('en-US')}` : 'an unknown range';
  const missed = s?.blocksFailed ? `, ${s.blocksFailed} unreadable` : '';
  const line = `${registry.network ?? 'chain'} · ${range}${missed} · indexed ${when}`;

  // The indexer knows when its own answer is incomplete. Keeping that to
  // itself would make a partial scan look like a complete one.
  const caveats = [s?.warning, registry.solanaScan?.warning].filter(Boolean);
  return caveats.length ? `${line} — ${caveats.join('; ')}` : line;
}
