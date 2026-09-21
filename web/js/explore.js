// ASH pad — the explorer.
//
// Reads one file: the registry built by `node node/index-chain.mjs` from real
// chains. There is no fallback and no seeded inventory. Before anything is
// registered this page is empty, and says so.

import { loadRegistry, provenance } from './registry.js';
import { tokenArt, tokenAccent } from './art.js';
import { buildGenesis } from './model-lite.js';
import { units } from '../../ash/src/util.js';
import { paintIcons } from './icons.js';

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

const state = { registry: null, sort: 'issued', query: '' };

// ── cards ──────────────────────────────────────────────────────────

function card(a) {
  const link = node('a', 'tcard');
  link.href = `token.html?id=${a.assetId}`;
  link.style.setProperty('--tone', tokenAccent(a.assetId));

  const art = node('div', 'tcard-art');
  const img = node('img');
  img.src = tokenArt(a.assetId, 240);
  img.alt = '';
  img.loading = 'lazy';
  img.width = 240; img.height = 240;
  art.append(img);

  const tags = node('div', 'tcard-tags');
  if (a.contested) tags.append(node('i', 'tag ' + (a.canonical ? 'tag-ok' : 'tag-warn'), a.canonical ? 'canonical' : 'contested'));
  if (a.sealed) tags.append(node('i', 'tag', 'sealed'));
  if (tags.childElementCount) art.append(tags);

  const body = node('div', 'tcard-body');
  body.append(node('h3', 'tcard-name', a.symbol || 'untitled'));
  body.append(node('span', 'tcard-sym', a.mintB58 ? a.mintB58.slice(0, 10) + '…' : ''));

  const figs = node('div', 'tcard-figs');
  const fig = (label, value) => {
    const w = node('span', 'tcard-fig');
    w.append(node('b', '', value), node('em', '', label));
    figs.append(w);
  };
  fig('issued', compact(a.issued, a.decimals));
  fig('claims', String(a.claims));
  fig('rate', a.rateNum + ':' + a.rateDen);
  body.append(figs);

  body.append(node('code', 'tcard-id', a.assetId));
  link.append(art, body);
  return link;
}

function visible() {
  const q = state.query.trim().toLowerCase();
  let rows = [...state.registry.assets];
  if (q) {
    rows = rows.filter(a =>
      (a.symbol || '').toLowerCase().includes(q) ||
      a.assetId.includes(q) ||
      (a.mint || '').includes(q) ||
      (a.mintB58 || '').toLowerCase().includes(q));
  }
  const by = {
    issued: (x, y) => (y.issued > x.issued ? 1 : y.issued < x.issued ? -1 : 0),
    claims: (x, y) => y.claims - x.claims,
    new: (x, y) => y.height - x.height,
  }[state.sort];
  return rows.sort(by);
}

/** What the page shows before anyone has launched anything. */
function emptyState() {
  const box = node('div', 'pad-none');
  box.append(node('h2', '', 'Nothing has launched yet.'));
  box.append(node('p', '',
    'This registry is built from real transactions on Zcash and real burns on Solana. '
    + 'No asset has been registered, so there is nothing to list. When the first GENESIS '
    + 'record is mined it will appear here, and not before.'));

  const why = node('p', 'privacy-note', state.registry.ok
    ? (state.registry.reason || 'The indexer found no ASH records in the range it scanned.')
    : state.registry.reason);
  box.append(why);

  const cta = node('div', 'pad-hero-cta');
  const btn = node('button', 'btn btn-primary');
  btn.append(node('i', '', ''), document.createTextNode('Be the first to launch'));
  btn.firstChild.dataset.icon = 'plus';
  btn.addEventListener('click', () => openCreate(true));
  const link = node('a', 'btn btn-ghost', 'How it works');
  link.href = 'protocol.html';
  cta.append(btn, link);
  box.append(cta);
  return box;
}

function render() {
  const reg = state.registry;
  const grid = $('pad-grid');

  if (reg.empty) {
    grid.replaceChildren(emptyState());
    $('pad-empty').hidden = true;
  } else {
    const rows = visible();
    grid.replaceChildren(...rows.map(card));
    $('pad-empty').hidden = rows.length > 0;
  }

  $('stat-assets').textContent = reg.totals.assets;
  $('stat-claims').textContent = reg.totals.claims;
  $('stat-burned').textContent = compact(reg.totals.burned);
  $('stat-issued').textContent = compact(reg.totals.issued);
  $('pad-status').textContent = provenance(reg);
  $('pad-toolbar').hidden = reg.empty;
  paintIcons();
}

// ── create ─────────────────────────────────────────────────────────

function openCreate(open) {
  $('create-modal').hidden = !open;
  if (open) $('launch-mint').focus();
}

function wireCreate() {
  $('open-create').addEventListener('click', () => openCreate(true));
  $('open-create-2').addEventListener('click', () => openCreate(true));
  $('close-create').addEventListener('click', () => openCreate(false));
  $('create-modal').addEventListener('click', e => { if (e.target.id === 'create-modal') openCreate(false); });
  addEventListener('keydown', e => { if (e.key === 'Escape') openCreate(false); });

  $('launch-form').addEventListener('submit', e => {
    e.preventDefault();
    const status = $('launch-status');
    try {
      const [num, den] = String($('launch-rate').value || '1:1').split(':').map(x => Number(String(x).trim()));
      const spec = buildGenesis({
        mint: $('launch-mint').value,
        symbol: $('launch-symbol').value,
        decimals: Number($('launch-decimals').value),
        rateNum: num, rateDen: den,
      });
      $('launch-record').textContent = [...spec.record].map(b => b.toString(16).padStart(2, '0')).join('');
      status.className = 'launch-status ok';
      status.textContent =
        `${spec.record.length}-byte GENESIS record for ${spec.symbol || 'an unnamed asset'} at ${spec.rateNum}:${spec.rateDen}.`;
    } catch (err) {
      $('launch-record').textContent = '';
      status.className = 'launch-status err';
      status.textContent = err.message;
    }
  });
}

// ── boot ───────────────────────────────────────────────────────────

try {
  state.registry = await loadRegistry();
  render();
  wireCreate();

  $('pad-search').addEventListener('input', e => { state.query = e.target.value; render(); });
  $('pad-sort').addEventListener('click', e => {
    const btn = e.target.closest('[data-sort]');
    if (!btn) return;
    state.sort = btn.dataset.sort;
    [...$('pad-sort').children].forEach(b => b.setAttribute('aria-selected', String(b === btn)));
    render();
  });

  $('stat-zec').textContent = state.registry.tip
    ? state.registry.tip.toLocaleString('en-US')
    : 'not indexed';
} catch (e) {
  $('pad-status').textContent = 'Unable to load the registry: ' + e.message;
  console.error(e);
}
