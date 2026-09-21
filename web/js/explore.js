// ASH pad — the explorer.
//
// Every figure here comes from the same indexer the CLI runs. Nothing on this
// page is a mock number: `issued` is the sum of accepted claims times each
// asset's genesis rate, and it is recomputed, not stored.

import { createDemo, assetsOverview, publicSupply, buildGenesis, launchAsset } from './model.js';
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

const state = { model: null, sort: 'issued', query: '' };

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
  if (a.isPrimary) tags.append(node('i', 'tag tag-primary', 'this project'));
  if (a.contested) tags.append(node('i', 'tag ' + (a.canonical ? 'tag-ok' : 'tag-warn'), a.canonical ? 'canonical' : 'contested'));
  if ((a.flags & 1) === 1) tags.append(node('i', 'tag', 'sealed'));
  if (tags.childElementCount) art.append(tags);

  const body = node('div', 'tcard-body');
  body.append(node('h3', 'tcard-name', a.name || a.symbol || 'untitled'));
  body.append(node('span', 'tcard-sym', '$' + (a.symbol || '—')));

  const figs = node('div', 'tcard-figs');
  const fig = (label, value, cls) => {
    const w = node('span', 'tcard-fig' + (cls ? ' ' + cls : ''));
    w.append(node('b', '', value), node('em', '', label));
    figs.append(w);
  };
  fig('issued', compact(a.issued));
  fig('claims', String(a.claims));
  fig('rate', a.rateNum + ':' + a.rateDen);
  body.append(figs);

  body.append(node('code', 'tcard-id', a.assetId));
  link.append(art, body);
  return link;
}

function visible() {
  const q = state.query.trim().toLowerCase();
  let rows = assetsOverview(state.model);
  if (q) {
    rows = rows.filter(a =>
      (a.symbol || '').toLowerCase().includes(q) ||
      (a.name || '').toLowerCase().includes(q) ||
      a.assetId.includes(q) ||
      a.mint.includes(q) ||
      (a.mintB58 || '').toLowerCase().includes(q));
  }
  const by = {
    issued: (x, y) => (y.issued > x.issued ? 1 : y.issued < x.issued ? -1 : 0),
    claims: (x, y) => y.claims - x.claims,
    new: (x, y) => y.height - x.height,
  }[state.sort];
  return rows.sort(by);
}

function render() {
  const rows = visible();
  const grid = $('pad-grid');
  grid.replaceChildren(...rows.map(card));
  $('pad-empty').hidden = rows.length > 0;

  const all = assetsOverview(state.model);
  const totals = all.reduce((acc, a) => {
    const s = publicSupply(state.model, a.assetId);
    acc.claims += s.claims; acc.burned += s.burned; acc.issued += s.issued;
    return acc;
  }, { claims: 0, burned: 0n, issued: 0n });

  $('stat-assets').textContent = all.length;
  $('stat-claims').textContent = totals.claims;
  $('stat-burned').textContent = compact(totals.burned);
  $('stat-issued').textContent = compact(totals.issued);
  $('pad-status').textContent =
    `${rows.length} of ${all.length} assets · seeded simulation, nothing broadcast`;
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

  const read = () => {
    const [num, den] = String($('launch-rate').value || '1:1').split(':').map(x => Number(String(x).trim()));
    return {
      mint: $('launch-mint').value,
      symbol: $('launch-symbol').value,
      decimals: Number($('launch-decimals').value),
      rateNum: num, rateDen: den,
    };
  };

  $('launch-form').addEventListener('submit', e => {
    e.preventDefault();
    const status = $('launch-status');
    try {
      const spec = buildGenesis(read());
      $('launch-record').textContent = [...spec.record]
        .map(b => b.toString(16).padStart(2, '0')).join('');
      status.className = 'launch-status ok';
      status.textContent = `${spec.record.length}-byte GENESIS record for ${spec.symbol || 'an unnamed asset'} at ${spec.rateNum}:${spec.rateDen}. Publish this in one OP_RETURN output.`;
      $('launch-register').disabled = false;
    } catch (err) {
      $('launch-record').textContent = '';
      status.className = 'launch-status err';
      status.textContent = err.message;
      $('launch-register').disabled = true;
    }
  });

  $('launch-register').addEventListener('click', async () => {
    const status = $('launch-status');
    try {
      const { asset } = await launchAsset(state.model, read());
      status.className = 'launch-status ok';
      status.textContent = `Registered as ${asset.assetId}. Opening its page…`;
      render();
      setTimeout(() => { location.href = `token.html?id=${asset.assetId}`; }, 700);
    } catch (err) {
      status.className = 'launch-status err';
      status.textContent = err.message;
    }
  });
}

// ── boot ───────────────────────────────────────────────────────────

try {
  state.model = await createDemo();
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

  const chain = state.model.chain;
  $('stat-zec').textContent = chain.height.toLocaleString('en-US');
  $('stat-sol').textContent = chain.slot.toLocaleString('en-US');
} catch (e) {
  $('pad-status').textContent = 'Unable to load the registry: ' + e.message;
  console.error(e);
}
