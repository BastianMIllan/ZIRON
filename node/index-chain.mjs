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

import { writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { ZcashRpc, scanRange, buildRegistry } from '../ash/src/scan.js';
import { assetList, supplyOf, claimRoot, ZCASH_DEPTH } from '../ash/src/indexer.js';
import { SolanaRpc, createBurnSource, MAINNET as SOLANA_MAINNET } from '../ash/src/solana.js';
import { b58, unhex } from '../ash/src/util.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const OUT = root + 'web/data/registry.json';

const args = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const has = (name) => args.includes(name);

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

  if (has('--empty') || !flag('--zcash')) {
    const reason = has('--empty')
      ? 'Written empty on request.'
      : 'No Zcash node configured. Pass --zcash <rpc url> to index a real chain.';
    const registry = emptyRegistry(reason);
    await writeFile(OUT, JSON.stringify(registry, null, 2));
    console.log(gold('\n  ASH registry — empty\n'));
    console.log('  ' + reason);
    console.log(dim('  Nothing has been registered, so the pad will show an empty state.\n'));
    return;
  }

  const zcashUrl = flag('--zcash');
  const solanaUrl = flag('--solana', SOLANA_MAINNET);
  const pace = Number(flag('--pace', '0'));
  const rpc = new ZcashRpc(zcashUrl, { minIntervalMs: pace });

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
  const from = Number(flag('--from', String(Math.max(0, to - Number(flag('--window', '2000'))))));
  if (from > to) throw new Error(`--from ${from} is above --to ${to}`);
  console.log(`  scanning     ${from.toLocaleString('en-US')} … ${to.toLocaleString('en-US')}  ${dim(`(${to - from + 1} blocks, depth ${ZCASH_DEPTH})`)}`);

  const { records, stats } = await scanRange(rpc, {
    from, to,
    onProgress: ({ height, found }) => {
      if (found) console.log(`  ${gold('record')} at ${height.toLocaleString('en-US')} ×${found}`);
    },
  });
  console.log(`  read         ${stats.blocksRead} blocks, ${stats.recordsFound} candidate records`);
  if (stats.warning) console.log(red('  ' + stats.warning));
  for (const e of stats.errors) console.log(dim('    ! ' + e));

  // Resolve every cited burn on Solana. Only the burns a CLAIM actually names
  // are fetched, so this stays cheap even on a rate-limited endpoint.
  const solana = new SolanaRpc(solanaUrl, { minIntervalMs: 220 });
  const burns = createBurnSource(solana, {});
  const state = await buildRegistry({ records, solana: burns });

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
    ...numbers(supplyOf(state, a.assetId)),
  }));

  const registry = {
    generatedAt: new Date().toISOString(),
    network: info.chain ?? null,
    source: { zcash: zcashUrl, solana: solanaUrl },
    tip,
    scanned: { from, to, ...stats, errors: stats.errors },
    assets,
    claims: state.order.map((c) => ({
      assetId: c.assetId, burnRef: c.burnRef, cmx: c.cmx, txid: c.txid,
      height: c.height, entitled: String(c.entitled), burnAmount: String(c.burnAmount),
      signature: c.signature ?? null, slot: c.slot ?? null,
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

  await writeFile(OUT, JSON.stringify(registry, null, 2));

  console.log(`\n  assets       ${assets.length}`);
  console.log(`  claims       ${state.order.length} accepted, ${state.rejected} refused`);
  console.log(`  issued       ${state.issued}`);
  console.log(`  claim root   ${dim(registry.root)}`);
  console.log(dim(`  written to web/data/registry.json\n`));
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
