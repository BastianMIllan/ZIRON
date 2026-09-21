// ASH pad — one asset.
//
// Everything shown is derived from the shared indexer: issuance is the sum of
// accepted claims times the genesis rate, and the burn list comes from the
// Solana side. Holder balances are absent by construction, not by omission.

import { createDemo, assetDetail } from './model.js';
import { tokenArt, tokenAccent } from './art.js';
import { units, short } from '../../ash/src/util.js';
import { paintIcons } from './icons.js';

const $ = id => document.getElementById(id);
const node = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};
const compact = v => {
  const n = Number(v) / 1e6;
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return n.toFixed(n < 10 && n > 0 ? 2 : 0);
};

try {
  const model = await createDemo();
  const wanted = new URLSearchParams(location.search).get('id');
  const detail = wanted ? assetDetail(model, wanted) : null;

  if (!detail) {
    $('token-status').textContent = wanted
      ? `No asset registered under ${wanted}.`
      : 'No asset requested.';
  } else {
    show(model, detail);
  }

  function show(model, d) {
    const sym = d.symbol || '—';
    document.title = `${sym} — ASH`;
    $('token-status').hidden = true;
    $('token-view').hidden = false;
    document.documentElement.style.setProperty('--tone', tokenAccent(d.assetId));

    $('tk-art').src = tokenArt(d.assetId, 320);
    $('tk-name').textContent = d.name || sym;
    $('tk-sym').textContent = '$' + sym;
    $('tk-id').textContent = d.assetId;
    $('tk-mint').textContent = d.mintB58;
    $('tk-genesis').textContent = short(d.genesisTxid, 16, 12);

    const tags = $('tk-tags');
    if (d.isPrimary) tags.append(node('i', 'tag tag-primary', 'this project'));
    if (d.contested) tags.append(node('i', 'tag ' + (d.canonical ? 'tag-ok' : 'tag-warn'), d.canonical ? 'canonical' : 'contested'));
    if (d.sealed) tags.append(node('i', 'tag', 'sealed'));

    $('tk-issued').textContent = units(d.supply.issued, d.decimals);
    $('tk-issued-sym').textContent = sym;
    $('tk-burned').textContent = units(d.supply.burned, d.decimals);
    $('tk-claims').textContent = String(d.supply.claims);
    $('tk-open').textContent = String(d.unclaimedBurns);
    $('tk-rate').textContent = d.rateNum + ':' + d.rateDen;
    $('tk-sealed').textContent = d.sealed ? 'sealed' : 'open';
    $('tk-rate-inline').textContent = d.rateNum === d.rateDen
      ? 'the same amount'
      : `${d.rateNum}:${d.rateDen}`;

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

    // claims
    const rows = $('tk-claim-rows');
    $('tk-claim-count').textContent = d.claims.length + ' accepted';
    if (!d.claims.length) {
      rows.append(node('p', 'privacy-note', 'No burns have been claimed under this asset yet.'));
    }
    for (const c of d.claims.slice(0, 24)) {
      const r = node('div', 'tk-row');
      r.append(
        node('span', 'dim', c.height.toLocaleString('en-US')),
        node('code', 'sig', short(c.burnRef, 12, 8)),
        node('span', 'amt', compact(c.entitled)),
      );
      rows.append(r);
    }

    // burns of this mint
    const burns = [...model.chain.burns.values()]
      .filter(b => b.mint === d.mint && b.ok && b.finalized)
      .reverse();
    const bRows = $('tk-burn-rows');
    $('tk-burn-count').textContent = `${burns.length} finalized · ${d.unclaimedBurns} unclaimed`;
    if (!burns.length) bRows.append(node('p', 'privacy-note', 'No burns of this mint yet.'));
    for (const b of burns.slice(0, 24)) {
      const claimed = model.state.claims.has(b.burnRef);
      const r = node('div', 'tk-row');
      r.append(
        node('span', 'dim', String(b.slot)),
        node('code', 'sig', short(b.signature, 12, 8)),
        node('span', 'pill ' + (claimed ? 'pill-sealed' : 'pill-pending'), claimed ? 'claimed' : 'open'),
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

    $('stat-zec').textContent = model.chain.height.toLocaleString('en-US');
  }
} catch (e) {
  $('token-status').textContent = 'Unable to load this asset: ' + e.message;
  console.error(e);
}
