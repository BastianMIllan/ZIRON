#!/usr/bin/env node
// Build the ASH registry from real chains.
//
//   node node/index-chain.mjs --zcash <rpc> [--solana <rpc>] [--from H] [--to H]
//   node node/index-chain.mjs --empty            write an empty registry
//
// Writes web/data/registry.json, which is the only thing the pad reads. With no
// node configured it writes an empty registry rather than inventing one: before
// anything is launched there is nothing to show, and showing something anyway
// is how a launchpad starts lying.

import { writeFile, mkdir, readFile } from 'node:fs/promises';
import { readJson, writeJson, dataDir, dataPath, relayBusy } from './data.js';
import { AssetLog } from './ledger.js';
import { fileURLToPath } from 'node:url';

import { ZcashRpc, scanRange, buildRegistry, recordsInBlock } from '../ash/src/scan.js';
import { assetList, supplyOf, claimRoot, ZCASH_DEPTH } from '../ash/src/indexer.js';
import { SolanaRpc, createBurnSource, MAINNET as SOLANA_MAINNET } from '../ash/src/solana.js';
import { decode, OP } from '../ash/src/envelope.js';
import { b58, unhex, hex } from '../ash/src/util.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const OUT = root + 'web/data/registry.json';

const args = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const has = (name) => args.includes(name);

// Flags win; environment is the fallback. Render passes configuration as
// environment variables, and a deploy should need no argv editing.
const conf = (name, env, fallback = null) => flag(name, process.env[env] ?? fallback);

/**
 * The RPC URL as it is safe to publish. registry.json is served to the world,
 * so a URL carrying credentials — userinfo, or a gateway's ?apikey= — must not
 * be written into it verbatim.
 */
const redact = (url) => {
  try {
    const u = new URL(url);
    if (u.username || u.password) { u.username = ''; u.password = ''; }
    for (const k of [...u.searchParams.keys()]) u.searchParams.set(k, 'REDACTED');
    return u.toString();
  } catch {
    return null;
  }
};

const gold = (s) => `\x1b[38;5;214m${s}\x1b[0m`;
const dim = (s) => `\x1b[2m${s}\x1b[0m`;
const red = (s) => `\x1b[31m${s}\x1b[0m`;

/** Nothing has launched. This is the truthful state, not a placeholder. */
function emptyRegistry(reason) {
  return {
    generatedAt: new Date().toISOString(),
    network: null,
    source: null,
    tip: null,
    scanned: null,
    assets: [],
    claims: [],
    refused: [],
    totals: { assets: 0, claims: 0, burned: '0', issued: '0' },
    empty: true,
    reason,
  };
}

async function main() {
  await mkdir(root + 'web/data', { recursive: true });

  if (has('--empty') || !conf('--zcash', 'ZCASH_RPC')) {
    const reason = has('--empty')
      ? 'Written empty on request.'
      : 'No Zcash node configured. Set ZCASH_RPC, or pass --zcash <rpc url>, to index a real chain.';
    const registry = emptyRegistry(reason);
    await writeFile(OUT, JSON.stringify(registry, null, 2));
    console.log(gold('\n  ASH registry — empty\n'));
    console.log('  ' + reason);
    console.log(dim('  Nothing has been registered, so the pad will show an empty state.\n'));
    return;
  }

  // Yield to anything a user is waiting on. A scan can happen in a minute; a
  // registration cannot.
  if (await relayBusy()) {
    console.log(gold('\nASH registry — skipped\n'));
    console.log('  The relay is publishing something. Indexing would spend the');
    console.log('  node budget it needs, so this pass is skipped.\n');
    return;
  }

  const zcashUrl = conf('--zcash', 'ZCASH_RPC');
  const solanaUrl = conf('--solana', 'SOLANA_RPC', SOLANA_MAINNET);
  const pace = Number(conf('--pace', 'INDEX_PACE', '0'));
  // Gateways such as Tatum authenticate with a header rather than Basic auth.
  const key = process.env.ZCASH_RPC_KEY || null;
  const rpc = new ZcashRpc(zcashUrl, {
    minIntervalMs: pace,
    headers: key ? { 'x-api-key': key } : null,
  });

  console.log(gold('\n  ASH registry — indexing\n'));
  const info = await rpc.blockchainInfo();
  const tip = info.blocks;
  const nu63 = info.upgrades && Object.values(info.upgrades).find((u) => u.name === 'NU6.3');
  console.log(`  chain        ${info.chain}  tip ${tip.toLocaleString('en-US')}`);
  if (nu63) {
    console.log(`  NU6.3        ${nu63.status} at ${Number(nu63.activationheight).toLocaleString('en-US')}`);
    if (nu63.status !== 'active') {
      console.log(red('  Ironwood is not active on this chain; ASH cannot operate here.'));
    }
  } else {
    console.log(red('  This node does not report NU6.3. It is probably too old for Ironwood.'));
  }

  // Never index the unconfirmed tip: records below the confirmation depth are
  // held, not counted, and a registry that included them could be reorganised.
  const to = Number(flag('--to', String(Math.max(0, tip - ZCASH_DEPTH))));
  const from = Number(flag('--from', String(Math.max(0, to - Number(conf('--window', 'INDEX_WINDOW', '2000'))))));
  if (from > to) throw new Error(`--from ${from} is above --to ${to}`);
  console.log(`  scanning     ${from.toLocaleString('en-US')} … ${to.toLocaleString('en-US')}  ${dim(`(${to - from + 1} blocks, depth ${ZCASH_DEPTH})`)}`);

  // Records this deployment published. Fetching them costs one call each, and
  // a rate-limited node makes a blind block scan cost one call per block --
  // twelve minutes to find something whose exact location we wrote down. They
  // are still read back off the chain and parsed like any other record; this
  // only saves the search.
  const known = [];
  try {
    // Records this deployment published, kept on the mounted volume so that a
    // redeploy does not lose track of every asset ever launched. ZIRON_PUBLISHED
    // seeds anything published before the volume existed.
    let rows = (await readJson('published.json', [])) ?? [];
    for (const t of String(process.env.ZIRON_PUBLISHED ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
      if (/^[0-9a-f]{64}$/i.test(t) && !rows.some((r) => r.txid === t)) rows.push({ txid: t.toLowerCase(), kind: null });
    }
    if (rows.length) console.log(`  published    ${rows.length} record${rows.length === 1 ? '' : 's'} from this deployment`);

    for (const row of rows) {
      try {
        const tx = await rpc.call('getrawtransaction', [row.txid, 1]);
        const mined = tx?.in_active_chain === true || (tx?.confirmations ?? 0) >= 1;
        if (!mined) { console.log(dim(`    ${row.txid.slice(0, 12)}… not mined yet`)); continue; }
        const height = tip - (tx.confirmations ?? 1) + 1;
        const found = recordsInBlock({ height, confirmations: tx.confirmations ?? 1, tx: [tx] });
        for (const r of found) { r.txid = row.txid; known.push(r); }
        console.log(`  ${gold('record')} ${row.txid.slice(0, 12)}… at ${height.toLocaleString('en-US')} (${tx.confirmations} conf)`);
      } catch (e) {
        // Say so and move on. This file is never edited here: a record we
        // cannot read is a node we cannot reach far more often than it is a
        // transaction that is not there, and from this side the two are
        // indistinguishable. Deleting on a guess is how a launch disappears.
        console.log(red(`    ${row.txid.slice(0, 12)}…: ${e.message}`));
      }
    }
  } catch { /* nothing published from here */ }

  const { records, stats } = await scanRange(rpc, {
    from, to,
    onProgress: ({ height, found }) => {
      if (found) console.log(`  ${gold('record')} at ${height.toLocaleString('en-US')} ×${found}`);
    },
  });
  // Every record this deployment has ever seen, not just the ones in this
  // window. A scan covers a fixed range near the tip; without remembering, an
  // asset registered an hour ago falls out of view and the pad forgets a launch
  // that is permanently on chain. The ledger is still a pure function of these
  // records — we are keeping the inputs, not the conclusions.
  const remembered = (await readJson('records.json', [])) ?? [];
  const byTxid = new Map(remembered.map((r) => [r.txid, r]));
  for (const r of [...known, ...records]) byTxid.set(r.txid, r);

  const all = [...byTxid.values()]
    .filter((r) => r && r.txid && r.opReturn)
    .map((r) => ({ ...r, opReturn: r.opReturn instanceof Uint8Array ? r.opReturn : Uint8Array.from(Object.values(r.opReturn)) }))
    .sort((a, b) => (a.height - b.height) || ((a.index ?? 0) - (b.index ?? 0)));

  if (all.length !== remembered.length) {
    await writeJson('records.json', all.map((r) => ({ ...r, opReturn: Array.from(r.opReturn) })));
    console.log(`  remembered   ${all.length} record${all.length === 1 ? '' : 's'} total (${all.length - remembered.length} new)`);
  }

  console.log(`  read         ${stats.blocksRead} blocks, ${stats.recordsFound + known.length} candidate records`);
  if (stats.warning) console.log(red('  ' + stats.warning));
  for (const e of stats.errors) console.log(dim('    ! ' + e));

  // A CLAIM cites burn_ref = H(signature), and a hash does not run backwards:
  // the only way to resolve one is to index a mint's burns and look the ref up.
  // So we learn the mints from the GENESIS records just read, index each mint's
  // burn history on Solana, and hand the merged index to the ledger. Skipping
  // this step does not produce a smaller registry — it produces one where every
  // CLAIM is refused at R4 and issued supply is permanently zero.
  const solana = new SolanaRpc(solanaUrl, { minIntervalMs: Number(conf('--solana-pace', 'SOLANA_PACE', '220')) });
  const burnLimit = Number(conf('--burn-limit', 'BURN_LIMIT', '1000'));
  const mints = genesisMints(all);
  const index = new Map();
  const burnStats = { mints: mints.size, fetched: 0, burns: 0, failed: 0, errors: [], byMint: {} };

  if (mints.size) console.log(`
  solana       indexing burns for ${mints.size} mint${mints.size === 1 ? '' : 's'}`);
  for (const mintHex of mints) {
    const mintB58 = b58(unhex(mintHex));
    const source = createBurnSource(solana, { mint: mintB58 });
    try {
      const { stats: s } = await source.scan({ limit: burnLimit });
      for (const [ref, b] of source.byRef) index.set(ref, b);
      burnStats.byMint[mintHex] = { burns: s.burns, failed: s.failed };
      burnStats.fetched += s.fetched;
      burnStats.burns += s.burns;
      burnStats.failed += s.failed;
      for (const e of s.errors) if (burnStats.errors.length < 10) burnStats.errors.push(e);
      console.log(`  ${dim(mintB58.slice(0, 12) + '…')}  ${s.burns} burns from ${s.fetched} transactions${s.failed ? red(`, ${s.failed} unreadable`) : ''}`);
    } catch (e) {
      // A mint we could not index is not a mint with no burns. Say so, and mark
      // the registry as a lower bound rather than publishing a confident zero.
      burnStats.failed++;
      burnStats.errors.push(`${mintB58.slice(0, 12)}…: ${e.message}`);
      console.log(red(`  ${mintB58.slice(0, 12)}… could not be indexed: ${e.message}`));
    }
  }
  if (burnStats.failed) {
    burnStats.warning =
      `${burnStats.failed} Solana lookups failed; claims citing those burns are refused here and issued supply is a lower bound`;
    console.log(red('  ' + burnStats.warning));
  }

  const burns = { burn: async (ref) => index.get(ref) ?? null };
  const state = await buildRegistry({ records: all, solana: burns });

  const assets = assetList(state).map((a) => ({
    assetId: a.assetId,
    symbol: a.symbol || null,
    mint: a.mint,
    mintB58: b58(unhex(a.mint)),
    decimals: a.decimals,
    rateNum: a.rateNum,
    rateDen: a.rateDen,
    flags: a.flags,
    sealed: (a.flags & 1) === 1,
    genesisTxid: a.genesisTxid,
    height: a.height,
    canonical: a.canonical,
    contested: a.contested,
    // The Solana mint's decimals, which are what `burned` is denominated in.
    // Null when no claim under this asset resolved, and then the figure is not
    // rendered at all rather than rendered in the wrong unit.
    mintDecimals: state.order.find((c) => c.assetId === a.assetId)?.mintDecimals ?? null,
    // How many burns of this mint the indexer saw, so "not yet claimed" is a
    // subtraction rather than a guess. Null when the mint could not be indexed.
    burnsIndexed: burnStats.byMint[a.mint]?.burns ?? null,
    ...numbers(supplyOf(state, a.assetId)),
  }));

  const registry = {
    generatedAt: new Date().toISOString(),
    network: info.chain ?? null,
    source: { zcash: redact(zcashUrl), solana: redact(solanaUrl) },
    tip,
    scanned: { from, to, ...stats, errors: stats.errors },
    solanaScan: burnStats,
    assets,
    claims: state.order.map((c) => ({
      assetId: c.assetId, burnRef: c.burnRef, cmx: c.cmx, txid: c.txid,
      height: c.height, entitled: String(c.entitled), burnAmount: String(c.burnAmount),
      signature: c.signature ?? null, slot: c.slot ?? null,
      mintDecimals: c.mintDecimals ?? null,
    })),
    refused: state.history.filter((h) => !h.ok).map((h) => ({
      rule: h.rule, detail: h.detail, txid: h.txid, height: h.height, name: h.name ?? null,
    })),
    totals: {
      assets: assets.length,
      claims: state.order.length,
      burned: String(state.burned),
      issued: String(state.issued),
    },
    root: (await claimRoot(state)).root,
    empty: assets.length === 0,
  };

  // An empty result never overwrites a full one. A pass that found nothing
  // because the node was unreachable looks exactly like a chain with nothing
  // on it, and publishing that as the truth empties the pad.
  if (!assets.length) {
    const kept = (await readJson('registry.json', null))
      ?? await readFile(OUT, 'utf8').then(JSON.parse).catch(() => null);
    if (kept?.assets?.length) {
      console.log(red(`\n  Found no assets, but the last pass found ${kept.assets.length}.`));
      console.log(red('  Keeping that registry rather than publishing an empty one.' + '\n'));
      return;
    }
  }

  // Every counted asset goes into the durable list as well.
  //
  // The relay writes the ones it registers, but that only covers launches that
  // went through this deployment, and it only covers them if that file has
  // never been disturbed. This is the other end of the same guarantee: an
  // asset the pad has ever counted is an asset the pad will always show, and
  // it picks up registrations made by anyone, which is the point of a
  // permissionless registry.
  try {
    const durable = new AssetLog(dataPath('assets.json'));
    const have = new Set((await durable.all()).map((a) => a.assetId));
    let added = 0;
    for (const a of assets) {
      if (have.has(a.assetId)) continue;
      await durable.add({
        assetId: a.assetId, txid: a.genesisTxid, mint: a.mintB58, symbol: a.symbol,
        decimals: a.decimals, mintDecimals: a.mintDecimals,
        rateNum: a.rateNum, rateDen: a.rateDen, sealed: a.sealed,
      });
      added++;
    }
    if (added) console.log(`  durable      ${added} asset${added === 1 ? '' : 's'} added to the permanent list`);
  } catch (e) {
    console.log(red('  could not update the durable asset list: ' + e.message));
  }

  // Written twice: where the site serves it from, and on the mounted volume,
  // which is the only copy that survives a deploy.
  await writeFile(OUT, JSON.stringify(registry, null, 2));
  await writeJson('registry.json', registry);

  console.log(`\n  assets       ${assets.length}`);
  console.log(`  claims       ${state.order.length} accepted, ${state.rejected} refused`);
  console.log(`  issued       ${state.issued}`);
  console.log(`  claim root   ${dim(registry.root)}`);
  console.log(dim(`  written to web/data/registry.json\n`));
}

/** Every Solana mint named by a GENESIS record in this scan. */
function genesisMints(records) {
  const mints = new Set();
  for (const r of records) {
    const env = decode(r.opReturn);
    if (env.ok && env.op === OP.GENESIS) mints.add(hex(env.mint));
  }
  return mints;
}

const numbers = (s) => ({
  claims: s.claims,
  burned: String(s.burned),
  issued: String(s.issued),
});

main().catch(async (e) => {
  console.error(red('\n  indexing failed: ' + e.message));
  console.error(dim('  The registry was left untouched.\n'));
  process.exit(1);
});
