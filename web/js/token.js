// $ZIRON pad — one asset.
//
// Reads the registry built from real chains. Issuance is the sum of accepted
// claims times the genesis rate. Holder balances are absent because they are
// not observable — nobody, including this page, can compute them.

// Demo mode first, before anything reaches the network. Inert unless asked for.
import './demo.js';

import { loadRegistry, assetFrom, provenance } from './registry.js';
import { tokenArt, tokenAccent, paintTokenArt } from './art.js';
import { units, short } from '../../ash/src/util.js';
import { paintIcons } from './icons.js';
import { mountConnect } from './connect-ui.js';
import { mountBurn } from './burn.js';
import { mountPending } from './pending.js';
import { pendingAsset, watchConfirmations } from './pending-assets.js';
import { onChange as onWalletChange } from './wallet.js';

const $ = id => document.getElementById(id);
const node = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};
const compact = (v, decimals = 6) => {
  const n = Number(v) / 10 ** decimals;
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return n.toFixed(n < 10 && n > 0 ? 2 : 0);
};

try {
  mountConnect('hud-wallet');
  const registry = await loadRegistry();
  mountPending(registry);
  const wanted = new URLSearchParams(location.search).get('id');
  let d = wanted ? assetFrom(registry, wanted) : null;

  // The registry only counts records with ten confirmations. An asset
  // registered a minute ago is real and knowable but not yet counted, so show
  // what we published rather than an empty page, clearly marked.
  let provisional = null;
  if (!d && wanted) {
    provisional = pendingAsset(wanted, registry);
    if (provisional) {
      d = {
        assetId: provisional.assetId,
        symbol: provisional.symbol || null,
        mint: provisional.mint,
        mintB58: provisional.mint,
        decimals: provisional.decimals ?? 6,
        mintDecimals: provisional.mintDecimals ?? null,
        rateNum: provisional.rateNum ?? 1,
        rateDen: provisional.rateDen ?? 1,
        flags: 0,
        sealed: false,
        genesisTxid: provisional.txid,
        height: null,
        canonical: true,
        contested: false,
        burnsIndexed: null,
        claims: 0,
        burned: 0n,
        issued: 0n,
        claimList: [],
      };
    }
  }

  if (!d) {
    // An empty registry means this indexer found nothing in the range it read.
    // It is not evidence that the asset does not exist somewhere on the chain,
    // and saying otherwise would be the same overclaim the explorer avoids.
    const scan = registry.scanned;
    const range = scan && Number.isFinite(scan.from) && Number.isFinite(scan.to)
      ? ` (blocks ${scan.from.toLocaleString('en-US')}–${scan.to.toLocaleString('en-US')})`
      : '';
    $('token-status').textContent = !wanted
      ? 'No asset requested.'
      : registry.empty
        ? `No asset is known under that identifier: this registry is empty${range || ', because no chain has been indexed yet'}.`
        : `No asset registered under ${wanted} in the range indexed${range}.`;
  } else {
    show(registry, d);
  }

  function show(registry, d) {
    const sym = d.symbol || '—';
    document.title = `${sym} — $ZIRON`;
    $('token-status').hidden = true;
    $('token-view').hidden = false;

    // A provisional asset gets a live strip saying how far along it is, so
    // nobody is left guessing whether it worked.
    if (provisional?.txid) {
      const strip = document.createElement('div');
      strip.id = 'confirming-strip';
      $('token-view').prepend(strip);
      watchConfirmations(strip, provisional.txid);
    }
    document.documentElement.style.setProperty('--tone', tokenAccent(d.assetId));

    paintTokenArt($('tk-art'), d, 320);
    $('tk-name').textContent = sym;
    $('tk-sym').textContent = d.mintB58 ? short(d.mintB58, 8, 6) : '';
    $('tk-id').textContent = d.assetId;
    $('tk-mint').textContent = d.mintB58;
    $('tk-genesis').textContent = short(d.genesisTxid, 16, 12);

    const tags = $('tk-tags');
    if (d.contested) tags.append(node('i', 'tag ' + (d.canonical ? 'tag-ok' : 'tag-warn'), d.canonical ? 'canonical' : 'contested'));
    if (d.sealed) tags.append(node('i', 'tag', 'sealed'));

    $('tk-issued').textContent = units(d.issued, d.decimals);
    $('tk-issued-sym').textContent = sym;

    // `burned` counts the Solana mint's base units, which are not this asset's.
    // The mint's own decimals come from the burn transactions; without them the
    // figure has no scale, and a number in the wrong scale is worse than none.
    if (d.mintDecimals === null || d.mintDecimals === undefined) {
      $('tk-burned').textContent = '—';
      $('tk-burned').title = 'No burn under this asset has been resolved on Solana, so the mint’s decimals are unknown and the amount cannot be scaled.';
    } else {
      $('tk-burned').textContent = units(d.burned, d.mintDecimals);
      $('tk-burned').title = '';
    }

    $('tk-claims').textContent = String(d.claims);

    // Burns the indexer saw for this mint, minus the ones a CLAIM has taken.
    // Null when the mint could not be indexed — then we do not guess.
    if (typeof d.burnsIndexed === 'number') {
      const open = Math.max(0, d.burnsIndexed - d.claims);
      $('tk-open').textContent = String(open);
      $('tk-open').title = `${d.burnsIndexed} burns of this mint were indexed; ${d.claims} have been claimed.`;
    } else {
      $('tk-open').textContent = '—';
      $('tk-open').title = 'This mint’s burn history could not be indexed, so unclaimed burns are unknown.';
    }
    $('tk-rate').textContent = d.rateNum + ':' + d.rateDen;
    $('tk-sealed').textContent = d.sealed ? 'sealed' : 'open';
    $('tk-rate-inline').textContent = d.rateNum === d.rateDen ? 'the same amount' : `${d.rateNum}:${d.rateDen}`;

    if (d.contested) {
      const w = $('tk-warn');
      w.hidden = false;
      w.append(node('b', '', d.canonical
        ? 'Another registration exists for this Solana mint.'
        : 'This is not the canonical registration for its mint.'));
      w.append(node('p', '', d.canonical
        ? 'This one was registered first, so it holds the canonical slot. The other is a separate asset with its own supply — inflating it cannot touch this one, and a burn can only be claimed once across the whole ledger.'
        : 'An earlier registration for this mint holds the canonical slot. This is still a valid asset with its own supply, but check the asset_id you were given against the one the project published before accepting anything issued under it.'));
    }

    const rows = $('tk-claim-rows');
    $('tk-claim-count').textContent = d.claimList.length + ' accepted';
    if (!d.claimList.length) {
      rows.append(node('p', 'privacy-note', 'No burns have been claimed under this asset yet.'));
    }
    for (const c of d.claimList.slice(0, 24)) {
      const r = node('div', 'tk-row');
      r.append(
        node('span', 'dim', c.height.toLocaleString('en-US')),
        node('code', 'sig', short(c.burnRef, 12, 8)),
        node('span', 'amt', compact(c.entitled, d.decimals)),
      );
      rows.append(r);
    }

    // Burns are listed from the claims that cite them. An indexer that has not
    // scanned Solana for this mint cannot list burns nobody has claimed, and
    // saying so is better than showing a list that looks complete.
    const bRows = $('tk-burn-rows');
    const cited = d.claimList.filter(c => c.signature);
    $('tk-burn-count').textContent = `${cited.length} cited by claims`;
    if (!cited.length) {
      bRows.append(node('p', 'privacy-note',
        'No claimed burns yet. Burns that nobody has claimed are not listed here — the registry only records the ones a CLAIM cites.'));
    }
    for (const c of cited.slice(0, 24)) {
      const r = node('div', 'tk-row');
      r.append(
        node('span', 'dim', String(c.slot ?? '—')),
        node('code', 'sig', short(c.signature, 12, 8)),
        node('span', 'pill pill-sealed', 'claimed'),
      );
      bRows.append(r);
    }

    for (const btn of document.querySelectorAll('.copy')) {
      btn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText($(btn.dataset.copy).textContent);
          const was = btn.textContent;
          btn.textContent = 'copied';
          setTimeout(() => { btn.textContent = was; }, 900);
        } catch { /* clipboard blocked; the text is selectable anyway */ }
      });
    }

    // Show the height or show nothing; a dash in a header reads as broken.
    const zec = $('stat-zec');
    const zecStat = zec?.closest('.stat') ?? zec;
    if (registry.tip) { zec.textContent = registry.tip.toLocaleString('en-US'); if (zecStat) zecStat.hidden = false; }
    else if (zecStat) zecStat.hidden = true;

    const prov = node('p', 'privacy-note tk-note', provenance(registry));
    $('token-view').append(prov);
    // The burn panel re-reads the wallet's balance whenever the connection
    // changes, so connecting after landing here does not need a reload.
    const burn = mountBurn(document.getElementById('burn-mount'), d);
    onWalletChange(() => burn?.refresh());

    paintIcons();
  }
} catch (e) {
  $('token-status').textContent = 'Unable to load this asset: ' + e.message;
  console.error(e);
}
