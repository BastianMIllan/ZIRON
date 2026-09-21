// Demo mode, first, so that it is in place before anything reaches the
// network. It is inert unless explicitly switched on from a local machine.
import './demo.js';

// $ZIRON pad — the explorer.
//
// Reads one file: the registry built by `node node/index-chain.mjs` from real
// chains. There is no fallback and no seeded inventory. Before anything is
// registered this page is empty, and says so.

import { loadRegistry, provenance } from './registry.js';
import { tokenArt, tokenAccent, paintTokenArt } from './art.js';
import { buildGenesis } from './model-lite.js';
import { units } from '../../ash/src/util.js';
import { paintIcons } from './icons.js';
import { mountConnect } from './connect-ui.js';
import { mountPending } from './pending.js';
import { rememberAsset, pendingAssets } from './pending-assets.js';
import { launchToken, PUMP_DECIMALS } from './launch.js';
import { state as walletState } from './wallet.js';
import { mountLaunchWorld } from './launch-world.js';
import { mountPairPicker } from './pairs.js';
import { isWaiting } from './burn.js';

const $ = id => document.getElementById(id);
const node = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

const compact = (v, decimals) => {
  const n = Number(v) / 10 ** decimals;
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return n.toFixed(n < 10 && n > 0 ? 2 : 0);
};

/**
 * The one scale every asset in the registry agrees on, or null.
 *
 * registry.totals.burned and .issued are sums of base units taken across every
 * asset. Base units of different assets are different quantities, so the sum
 * only means something when they all share a scale. When they do not, there is
 * no number to print here and we print none — a headline figure off by a
 * factor of ten thousand is worse than a dash.
 */
function commonScale(assets, field) {
  const scales = new Set(assets.map((a) => a[field]).filter((d) => d !== null && d !== undefined));
  return scales.size === 1 ? [...scales][0] : null;
}

/** Render a cross-asset total, or a dash that explains itself. */
function setTotal(id, total, scale, what) {
  const el = $(id);
  // Nothing is nothing in any scale, so a zero total needs no agreed decimals.
  if (!total) {
    el.textContent = '0';
    el.title = '';
    return;
  }
  if (scale === null) {
    el.textContent = '—';
    el.title = `These assets do not share a ${what} scale, so their base units do not add up to a single figure. Open an asset to see its own total.`;
  } else {
    el.textContent = compact(total, scale);
    el.title = '';
  }
}

const state = { registry: null, sort: 'issued', query: '' };

/** Show the chain height, or hide the readout entirely. Never apologise in a header. */
function showTip(tip) {
  const el = document.getElementById('stat-zec');
  if (!el) return;
  const stat = el.closest('.stat') ?? el;
  if (tip) {
    el.textContent = Number(tip).toLocaleString('en-US');
    stat.hidden = false;
  } else {
    stat.hidden = true;
  }
}


// ── cards ──────────────────────────────────────────────────────────

function card(a) {
  const link = node('a', 'tcard');
  link.href = `token.html?id=${a.assetId}`;
  link.style.setProperty('--tone', tokenAccent(a.assetId));

  const art = node('div', 'tcard-art');
  const img = node('img');
  paintTokenArt(img, a, 240);
  img.alt = '';
  img.loading = 'lazy';
  img.width = 240; img.height = 240;
  art.append(img);

  const tags = node('div', 'tcard-tags');
  // Registered on Zcash, not yet ten blocks deep. Real, but not yet counted.
  if (a.confirming) tags.append(node('i', 'tag tag-confirming', 'confirming'));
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
  const copy = node('div', 'empty-copy');
  const scan = state.registry.scanned;
  const range = scan && Number.isFinite(scan.from) && Number.isFinite(scan.to)
    ? `${scan.from.toLocaleString('en-US')}–${scan.to.toLocaleString('en-US')}`
    : null;

  copy.append(node('h2', '', state.registry.ok ? 'The frontier is open.' : 'Registry unavailable.'));
  // What the scan proves is that this range holds no $ZIRON record. It does not
  // prove nothing has ever launched, and the headline must not say it does.
  copy.append(node('p', '', range
    ? 'Every asset here is read from real transactions on Zcash and real burns on Solana. '
      + `Nothing is registered in blocks ${range} yet — the first one to land shows up here.`
    : 'Every asset here is read from real transactions on Zcash and real burns on Solana. '
      + 'The first one to land shows up here.'));

  // The registry's `reason` is operator text ("set ZCASH_RPC ..."). It already
  // appears in the status line above the grid; repeating it here, to a
  // visitor, explains nothing twice.
  if (!state.registry.ok) copy.append(node('p', 'privacy-note', state.registry.reason));

  const cta = node('div', 'pad-hero-cta');
  const btn = node('button', 'btn btn-primary');
  btn.append(node('i', '', ''), document.createTextNode('Be the first to launch'));
  btn.firstChild.dataset.icon = 'plus';
  btn.addEventListener('click', () => openCreate(true));
  const link = node('a', 'btn btn-ghost', 'How it works');
  link.href = 'protocol.html';
  cta.append(btn, link);
  copy.append(cta);
  const art = node('img', 'empty-art');
  art.src = 'assets/ziron-note.png';
  art.alt = '$ZIRON shielded-note artwork';
  art.width = 210; art.height = 210; art.loading = 'lazy';
  box.append(copy, art);
  return box;
}

function render() {
  const reg = state.registry;
  const grid = $('pad-grid');

  // Assets registered from this browser that the ledger has not counted yet.
  // They are real and on Zcash; they simply lack ten confirmations.
  const waiting = pendingAssets(reg).map((a) => ({
    assetId: a.assetId, symbol: a.symbol || null,
    mint: a.mint, mintB58: a.mint,
    decimals: a.decimals ?? 6, mintDecimals: a.mintDecimals ?? null,
    rateNum: a.rateNum ?? 1, rateDen: a.rateDen ?? 1,
    sealed: false, canonical: true, contested: false,
    height: Number.MAX_SAFE_INTEGER,        // newest, so it sorts to the front
    claims: 0, burned: 0n, issued: 0n,
    confirming: true,
  }));

  if (reg.empty && !waiting.length) {
    grid.replaceChildren(emptyState());
    $('pad-empty').hidden = true;
  } else if (reg.empty) {
    grid.replaceChildren(...waiting.map(card));
    $('pad-empty').hidden = true;
  } else {
    const rows = [...waiting, ...visible().filter((a) => !waiting.some((w) => w.assetId === a.assetId))];
    grid.replaceChildren(...rows.map(card));
    $('pad-empty').hidden = rows.length > 0;
  }

  $('stat-assets').textContent = reg.totals.assets + waiting.length;
  $('stat-assets').title = waiting.length
    ? `${reg.totals.assets} counted by the ledger, ${waiting.length} still confirming`
    : '';
  $('stat-claims').textContent = reg.totals.claims;
  setTotal('stat-burned', reg.totals.burned, commonScale(reg.assets, 'mintDecimals'), 'Solana mint');
  setTotal('stat-issued', reg.totals.issued, commonScale(reg.assets, 'decimals'), 'asset');

  if (!reg.ok) for (const id of ['stat-assets', 'stat-claims', 'stat-burned', 'stat-issued']) $(id).textContent = '--';
  const status = $('pad-status');
  const line = provenance(reg);
  status.textContent = line;
  status.hidden = !line;
  $('pad-toolbar').hidden = reg.empty;
  paintIcons();
}

// ── create ─────────────────────────────────────────────────────────

let returnFocus = null;
let launchedHere = false;
function openCreate(open) {
  if (open && location.hash !== '#launch') {
    launchedHere = true;
    location.hash = 'launch';
  } else if (!open && location.hash === '#launch') {
    if (launchedHere) history.back();
    else history.replaceState(history.state, '', location.pathname + location.search);
    launchedHere = false;
  }
  showCreate(open);
  document.dispatchEvent(new Event('ziron:navigation'));
}

function showCreate(open) {
  if ($('create-modal').hidden === !open) return;
  if (open) returnFocus = document.activeElement;
  $('create-modal').hidden = !open;
  document.body.classList.toggle('modal-open', open);
  document.querySelector('main').inert = open;
  document.querySelector('.hud').inert = open;
  document.querySelector('.pad-footer').inert = open;
  const nav = document.getElementById('mobile-nav');
  if (nav) nav.inert = open;
  if (open) $('close-create').focus({ preventScroll: true });
  else if (returnFocus?.isConnected && returnFocus !== document.body) returnFocus.focus({ preventScroll: true });
  else $('open-create').focus({ preventScroll: true });
}

/** The two ways in: create a coin, or register one that already exists. */
function wireTabs() {
  const tabs = $('launch-tabs');
  if (!tabs) return;
  tabs.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-mode]');
    if (!btn) return;
    const mode = btn.dataset.mode;
    [...tabs.children].forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
    $('pump-form').hidden = mode !== 'new';
    $('launch-form').hidden = mode !== 'own';
  });
}

/**
 * Ask the relay to register, then keep asking until it is finished.
 *
 * Publishing needs several calls to a node that answers about three per
 * window, so it can take longer than any single request should wait. The
 * relay starts the work and reports 202 until it has an answer; registration
 * is idempotent per mint, so asking repeatedly never publishes twice.
 */
async function registerAndWait(body, onWait, { timeoutMs = 180_000 } = {}) {
  const started = Date.now();
  for (;;) {
    const r = await fetch('/api/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const out = await r.json().catch(() => ({}));

    if (r.status === 202) {
      const waited = Math.round((Date.now() - started) / 1000);
      if (Date.now() - started > timeoutMs) {
        throw new Error('The relay is still publishing this. It is not lost — reload in a minute and it will be here.');
      }
      onWait?.(waited);
      await new Promise((r2) => setTimeout(r2, 4000));
      continue;
    }
    if (!r.ok) throw new Error(out.error ?? `the relay answered ${r.status}`);
    return out;
  }
}

const STEP_COPY = {
  metadata: 'Uploading the image and metadata…',
  confirming: 'Waiting for Solana to confirm the launch…',
  checking: 'Checking the launch against the chain…',
  registering: 'Registering it on Zcash…',
  building: 'Asking pump.fun to build the transaction…',
  'mint-signature': 'Signing as the new mint…',
  wallet: 'Approve it in your wallet.',
  broadcasting: 'Broadcasting…',
};

function wirePump() {
  const form = $('pump-form');
  if (!form) return;

  const file = $('pump-image');
  const preview = $('pump-preview');
  const dropText = $('pump-drop-text');
  const dropZone = $('pump-drop');
  const filename = $('pump-filename');

  const MAX_IMAGE = 5 * 1024 * 1024;
  const OK_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
  let previewUrl = null;

  // What the coin is quoted in. SOL unless somebody picks otherwise.
  //
  // A first buy on a custom pair is denominated in the quote token, not SOL,
  // and would need the launcher to already hold it. Rather than collect an
  // amount we cannot spend, the field steps aside and says why.
  const pairNote = $('pump-pair-note');
  const buyLabel = $('pump-buy-label');
  const picker = mountPairPicker($('pump-pair-host'), {
    onChange: (asset) => {
      const custom = asset.mint !== 'So11111111111111111111111111111111111111112';
      if (buyLabel) buyLabel.hidden = custom;
      if (custom) $('pump-buy').value = '0';
      if (pairNote) {
        pairNote.hidden = !custom;
        pairNote.textContent = custom
          ? `This coin will be priced in ${asset.symbol}. Buyers trade it on pump.fun as usual. `
            + `A first buy is not available on a custom pair yet, because it has to be paid in ${asset.symbol} rather than SOL.`
          : '';
      }
    },
  });

  /** Show the chosen image, or say why it was refused. */
  function showFile(f) {
    const status = $('pump-status');
    if (!f) return false;
    if (!OK_TYPES.includes(f.type)) {
      status.className = 'launch-status err';
      status.textContent = `${f.type || 'That file'} is not an image pump.fun accepts. Use PNG, JPG, GIF or WEBP.`;
      return false;
    }
    if (f.size > MAX_IMAGE) {
      status.className = 'launch-status err';
      status.textContent = `That image is ${(f.size / 1048576).toFixed(1)} MB. Keep it under 5 MB.`;
      return false;
    }

    // Revoke the previous one; object URLs are held until the page goes away.
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = URL.createObjectURL(f);
    preview.src = previewUrl;
    preview.hidden = false;
    dropText.hidden = true;
    filename.hidden = false;
    filename.textContent = `${f.name} · ${(f.size / 1024).toFixed(0)} KB`;
    status.className = 'launch-status';
    status.textContent = 'Your wallet signs this and pays the rent, about 0.0055 SOL. Nothing here holds a key.';
    return true;
  }

  file.addEventListener('change', () => showFile(file.files?.[0]));

  // Dropping a file is what people try first.
  for (const ev of ['dragenter', 'dragover']) {
    dropZone.addEventListener(ev, (e) => { e.preventDefault(); dropZone.classList.add('is-over'); });
  }
  for (const ev of ['dragleave', 'drop']) {
    dropZone.addEventListener(ev, () => dropZone.classList.remove('is-over'));
  }
  dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    const f = e.dataTransfer?.files?.[0];
    if (f && showFile(f)) {
      // Put it in the input too, so submit reads one source of truth.
      const dt = new DataTransfer();
      dt.items.add(f);
      file.files = dt.files;
    }
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const status = $('pump-status');
    const out = $('pump-result');
    const submit = $('pump-submit');
    // A relay that is busy, or funding that is not yet mined, is a wait rather
    // than a failure; red there tells somebody their launch broke when it did not.
    const say = (cls, text) => {
      const kind = cls === 'err' && isWaiting(text) ? 'wait' : cls;
      status.className = 'launch-status ' + kind;
      status.textContent = text;
    };

    if (!walletState.account) { say('err', 'Connect a wallet first — the button is in the header.'); return; }
    const image = file.files?.[0];
    if (!image) { say('err', 'Choose an image for the coin.'); return; }

    const name = $('pump-name').value.trim();
    const symbol = $('pump-symbol').value.trim().toUpperCase();
    if (!name || !symbol) { say('err', 'A name and a ticker are both required.'); return; }
    // Our GENESIS record caps the symbol at 8 bytes, so refuse here rather
    // than let someone launch a coin whose ticker cannot be registered.
    if (symbol.length > 8) { say('err', 'A ticker is at most 8 characters, because that is what a GENESIS record carries.'); return; }

    const devBuySol = Number($('pump-buy').value || 0);
    if (!Number.isFinite(devBuySol) || devBuySol < 0) { say('err', 'That first-buy amount is not a number.'); return; }

    submit.disabled = true;
    out.hidden = true;
    out.replaceChildren();

    try {
      const res = await launchToken({
        // `image` is the File; `file` is the <input> that holds it. Passing the
        // input sent FormData the string "[object HTMLInputElement]" and
        // pump.fun answered "Missing file".
        file: image, name, symbol,
        description: $('pump-description').value.trim(),
        twitter: $('pump-twitter').value.trim(),
        telegram: $('pump-telegram').value.trim(),
        website: $('pump-website').value.trim(),
        devBuySol,
        quote: picker?.value() ?? null,
        onStep: (step) => say('', STEP_COPY[step] ?? step),
      });

      say('ok', res.quote
        ? `${symbol} is live on Solana, paired with ${res.quote.symbol}.`
        : `${symbol} is live on Solana.`);

      // The mint exists now, so the GENESIS record it needs is computable.
      const spec = buildGenesis({ mint: res.mint, symbol, decimals: PUMP_DECIMALS, rateNum: 1, rateDen: 1 });
      const hex = [...spec.record].map((b) => b.toString(16).padStart(2, '0')).join('');

      out.hidden = false;
      out.append(node('h3', '', 'Launched.'));

      const rows = node('dl', 'launch-out');
      const row = (k, v, href) => {
        rows.append(node('dt', '', k));
        const dd = node('dd');
        if (href) {
          const a = node('a', '', v);
          a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer';
          dd.append(a);
        } else dd.append(node('code', '', v));
        rows.append(dd);
      };
      row('mint', res.mint);
      row('launch transaction', res.signature.slice(0, 20) + '…', 'https://solscan.io/tx/' + res.signature);
      row('on pump.fun', 'open the coin', 'https://pump.fun/coin/' + res.mint);
      if (res.quote) row('paired with', res.quote.symbol);
      out.append(rows);

      const reg = node('div', 'burn-actions');
      const regStatus = node('p', 'launch-status');
      out.append(reg, regStatus);

      // Registering happens by itself. Nobody should have to press a second
      // button to finish the thing they just paid for; the button only comes
      // back if this fails, so a failure is still recoverable.
      const doRegister = async () => {
        regStatus.className = 'launch-status';
        regStatus.textContent = 'Registering it on Zcash…';
        try {
          const done = await registerAndWait(
            { mint: res.mint, symbol, decimals: PUMP_DECIMALS, rateNum: 1, rateDen: 1 },
            (n) => { regStatus.textContent = `Publishing the GENESIS record on Zcash… (${n}s)`; },
          );

          // Keep what we just published, so the asset's page works now rather
          // than in twelve minutes when the indexer catches up.
          rememberAsset({
            assetId: done.assetId, txid: done.txid, mint: done.mint, symbol: done.symbol,
            decimals: done.decimals, mintDecimals: done.mintDecimals,
            rateNum: done.rateNum ?? 1, rateDen: done.rateDen ?? 1,
          });

          regStatus.className = 'launch-status ok';
          regStatus.textContent = done.already
            ? 'Already registered on Zcash.'
            : 'Registered on Zcash. Your coin has a page now; it says how many confirmations it has while the ledger catches up.';

          const open = node('a', 'btn btn-primary', 'Open your coin');
          open.href = `token.html?id=${encodeURIComponent(done.assetId)}`;
          const a = node('a', 'btn btn-ghost', 'View on Zcash');
          a.href = done.explorer;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          reg.replaceChildren(open, a);
        } catch (e) {
          const waiting = isWaiting(e.message);
          regStatus.className = 'launch-status ' + (waiting ? 'wait' : 'err');
          regStatus.textContent = waiting
            ? e.message + '. Nothing is lost — press it again in a minute.'
            : e.message;
          const retry = node('button', 'btn btn-primary', 'Register on Zcash');
          retry.type = 'button';
          retry.addEventListener('click', () => { retry.disabled = true; doRegister(); });
          reg.replaceChildren(retry);
        }
      };

      doRegister();

      out.append(node('p', 'privacy-note',
        `The ${spec.record.length}-byte record, if you would rather publish it yourself: ${hex}`));
    } catch (err) {
      say('err', /reject|denied|cancel/i.test(err.message) ? 'You declined the transaction in your wallet.' : err.message);
    } finally {
      submit.disabled = false;
    }
  });
}

function wireCreate() {
  addEventListener('hashchange', () => {
    if (location.hash === '#launch') launchedHere = true;
    showCreate(location.hash === '#launch');
  });
  showCreate(location.hash === '#launch');
  $('open-create').addEventListener('click', () => openCreate(true));
  $('open-create-2').addEventListener('click', () => openCreate(true));
  $('close-create').addEventListener('click', () => openCreate(false));
  $('create-modal').addEventListener('click', e => { if (e.target.id === 'create-modal') openCreate(false); });
  addEventListener('keydown', e => {
    if ($('create-modal').hidden) return;
    if (e.key === 'Escape') openCreate(false);
    if (e.key === 'Tab') {
      const controls = [...$('create-modal').querySelectorAll('button, input, textarea, select, a[href]')]
        .filter(el => !el.disabled && el.getClientRects().length > 0);
      const first = controls[0], last = controls.at(-1);
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  });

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

      // Registering has to be reachable from here too. Someone who launched
      // and then navigated away — or who launched on pump.fun directly — would
      // otherwise have a record and nowhere to put it.
      let actions = document.getElementById('own-register-actions');
      if (!actions) {
        actions = node('div', 'burn-actions');
        actions.id = 'own-register-actions';
        $('launch-record').after(actions);
      }
      const regStatus = node('p', 'launch-status');
      const regBtn = node('button', 'btn btn-primary', 'Register on Zcash');
      regBtn.type = 'button';
      actions.replaceChildren(regBtn, regStatus);

      regBtn.addEventListener('click', async () => {
        regBtn.disabled = true;
        regStatus.className = 'launch-status';
        regStatus.textContent = 'Publishing the GENESIS record on Zcash…';
        try {
          const done = await registerAndWait(
            {
              mint: spec.mintB58, symbol: spec.symbol, decimals: spec.decimals,
              rateNum: spec.rateNum, rateDen: spec.rateDen,
            },
            (n) => { regStatus.textContent = `Publishing the GENESIS record on Zcash… (${n}s)`; },
          );
          regStatus.className = 'launch-status ok';
          regStatus.textContent = done.already ? 'Already registered.' : 'Registered on Zcash.';
          const a = node('a', 'btn btn-primary', 'View the registration on Zcash');
          a.href = done.explorer;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          actions.replaceChildren(a, regStatus);
        } catch (err2) {
          regBtn.disabled = false;
          const waiting = isWaiting(err2.message);
          regStatus.className = 'launch-status ' + (waiting ? 'wait' : 'err');
          regStatus.textContent = waiting
            ? err2.message + '. Nothing is lost — press it again in a minute.'
            : err2.message;
        }
      });
    } catch (err) {
      $('launch-record').textContent = '';
      status.className = 'launch-status ' + (isWaiting(err.message) ? 'wait' : 'err');
      status.textContent = err.message;
    }
  });
}

// ── boot ───────────────────────────────────────────────────────────

try {
  paintIcons();
  // Mounted before the registry loads: the control must exist even if the
  // registry is slow or unreachable.
  mountConnect('hud-wallet');
  mountLaunchWorld();
  wireCreate();
  wireTabs();
  wirePump();
  state.registry = await loadRegistry();
  render();
  mountPending(state.registry);

  $('pad-search').addEventListener('input', e => { state.query = e.target.value; render(); });
  $('pad-sort').addEventListener('click', e => {
    const btn = e.target.closest('[data-sort]');
    if (!btn) return;
    state.sort = btn.dataset.sort;
    [...$('pad-sort').children].forEach(b => b.setAttribute('aria-pressed', String(b === btn)));
    render();
  });

  showTip(state.registry.tip);
} catch (e) {
  $('pad-status').textContent = 'Unable to load the registry: ' + e.message;
  console.error(e);
}
