import { decode, FIELD_DOC, MAX_OP_RETURN_DATA } from '../../ash/src/envelope.js';
import { RULE_LIST } from '../../ash/src/rules.js';
import { units, short, hex } from '../../ash/src/util.js';
import { publicSupply, verifyHolder, sampleRecord, ATTACKS, runScenario,
         assetsOverview, assetDetail, buildGenesis, launchAsset } from './model.js';

const $ = id => document.getElementById(id);
const node = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};
const amt = v => units(v, 6);
const compact = v => {
  const n = Number(v) / 1e6;
  return n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n);
};
const COLORS = ['#ffc75f', '#b8a3dc', '#b4ddba', '#ed8784', '#79e2ff', '#ff742b', '#c792ea', '#b2b6ad'];
let selectedOp = 'CLAIM';
let inspected = null;

export function render(app) {
  const burns = [...app.chain.burns.values()];
  $('feed-burns').replaceChildren(...burns.toReversed().slice(0, 40).map(b => {
    const claimed = app.state.claims.has(b.burnRef);
    const row = node('div', 'row row-burn');
    row.title = b.signature + ' / ' + amt(b.amount) + ' MEME';
    row.append(node('span', 'dim', b.slot), node('span', 'sig', short(b.signature, 8, 5)),
      node('span', 'amt', compact(b.amount)), node('span', 'pill ' + (claimed ? 'pill-sealed' : 'pill-pending'), claimed ? 'claimed' : 'open'));
    return row;
  }));
  $('foot-burns').textContent = burns.length + ' finalized burns / ' + burns.filter(b => !app.state.claims.has(b.burnRef)).length + ' unclaimed';
  $('feed-ledger').replaceChildren(...app.state.history.toReversed().slice(0, 60).map(e => {
    const row = node('button', 'row row-ledger' + (e.ok ? '' : ' row-refused') + (e.at === app.selected ? ' is-selected' : ''));
    row.type = 'button';
    row.title = e.txid + ' / ' + (e.effect ?? e.detail);
    row.setAttribute('aria-label', 'Inspect ' + e.name + ' at height ' + e.height);
    row.append(node('span', 'dim', e.height.toLocaleString('en-US')),
      node('span', '', e.name === 'CHECKPOINT' ? 'CHECKPT' : e.name),
      node('span', 'amt', e.claim ? compact(e.claim.entitled) : '--'),
      node('span', 'sig', short(e.txid, 6, 4)),
      node('span', 'pill ' + (e.ok ? 'pill-info' : 'pill-refused'), e.ok ? 'valid' : e.rule));
    row.addEventListener('click', () => selectRecord(app, e.at));
    return row;
  }));
  $('foot-ledger').textContent = app.state.history.length + ' public records / ' + app.state.accepted + ' accepted / ' + app.state.rejected + ' refused';

  const s = publicSupply(app);
  const pct = s.totalBurned ? Number(s.burned * 10000n / s.totalBurned) / 100 : 0;
  $('g-live').style.width = pct + '%';
  $('g-unclaimed').style.width = (100 - pct) + '%';
  $('fig-burned').textContent = amt(s.totalBurned);
  $('fig-matched').textContent = amt(s.burned);
  $('fig-supply').textContent = amt(s.issued);
  $('fig-unclaimed').textContent = amt(s.unclaimed);
  $('fig-claims').textContent = s.claims;
  $('fig-rate').textContent = app.chain.asset.rateNum + ':' + app.chain.asset.rateDen;
  $('invariant').classList.toggle('bad', !s.holds);
  $('inv-verdict').textContent = s.holds ? 'HOLDS' : 'BROKEN';
  $('state-root').textContent = app.root.root;
  $('root-height').textContent = '@ ' + app.state.height.toLocaleString('en-US');
  $('root-note').textContent = app.root.leaves + ' claims / ordered by height and position';
  $('stat-zec').textContent = app.chain.height.toLocaleString('en-US');
  $('stat-sol').textContent = app.chain.slot.toLocaleString('en-US');
  $('asset-id').textContent = app.chain.asset.assetId;
  $('claim-next').disabled = app.busy || s.unclaimed === 0n;
  renderRules(app);
  const items = app.state.history.toReversed().slice(0, 12).map(e => e.name + ' / ' + short(e.txid, 8, 5) + ' / ' + (e.ok ? 'valid' : e.rule));
  items.push('ISSUED / ' + amt(s.issued) + ' MEME', 'HOLDER BALANCES / PRIVATE');
  $('ticker-track').replaceChildren(...[...items, ...items].map(t => node('span', '', t)));
  document.dispatchEvent(new CustomEvent('ash:activity', {
    detail: { burns: burns.length, accepted: app.state.accepted, rejected: app.state.rejected },
  }));
}

export function renderRules(app) {
  const counts = {};
  for (const h of [...app.state.history, ...app.attackHistory]) if (!h.ok) counts[h.rule] = (counts[h.rule] ?? 0) + 1;
  const grid = $('rulegrid');
  if (!grid.children.length) {
    grid.replaceChildren(...RULE_LIST.map(r => {
      const card = node('button', 'rule');
      card.dataset.code = r.code;
      card.setAttribute('aria-expanded', 'false');
      const head = node('div', 'rule-head');
      head.append(node('span', 'rule-code', r.code), node('span', 'rule-name', r.name), node('span', 'rule-hits'));
      card.append(head, node('p', 'rule-short', r.short), node('p', 'rule-why', r.why));
      card.addEventListener('click', () => {
        card.classList.toggle('open');
        card.setAttribute('aria-expanded', String(card.classList.contains('open')));
      });
      return card;
    }));
  }
  for (const card of grid.children) {
    const n = counts[card.dataset.code] ?? 0;
    card.querySelector('.rule-hits').textContent = n + ' refused';
    card.querySelector('.rule-hits').dataset.n = n;
  }
}

const RECORD_NOTES = {
  GENESIS: '48 bytes. One Solana mint, an immutable issuance rate, and the genesis policy.',
  CLAIM: '62 bytes. The asset ID, burn reference, and carrier commitment. No holder or amount is published in this record.',
  PASS: '38 bytes. A split-plan commitment only. Whole transfers publish no ASH record.',
  CHECKPOINT: '46 bytes. A claim count and root. The indexer recomputes both before trusting this checkpoint.',
};

export function initAnatomy(app) {
  $('op-select').replaceChildren(...['GENESIS', 'CLAIM', 'PASS', 'CHECKPOINT'].map(name => {
    const b = node('button', '', name);
    b.setAttribute('role', 'tab');
    b.addEventListener('click', () => {
      selectedOp = name; inspected = null; app.selected = null;
      renderAnatomy(app); render(app);
    });
    return b;
  }));
  renderAnatomy(app);
  let narrow = innerWidth < 760;
  addEventListener('resize', () => {
    if (narrow !== (innerWidth < 760)) { narrow = !narrow; renderAnatomy(app); }
  });
}

export function renderAnatomy(app) {
  showRecord(app, inspected?.bytes ?? sampleRecord(app, selectedOp), inspected?.note ?? RECORD_NOTES[selectedOp], false);
}

export function selectRecord(app, at) {
  const e = app.state.history[at];
  if (!e) return;
  app.selected = at;
  const bytes = app.chain.txs.find(t => t.txid === e.txid).opReturn;
  showRecord(app, bytes, e.name + ' / ' + e.txid + ' / ' + (e.ok ? e.effect : e.rule + ': ' + e.detail));
  render(app);
  $('anatomy').scrollIntoView({ behavior: 'smooth' });
}

export function showRecord(app, bytes, note, remember = true) {
  if (remember) inspected = { bytes, note };
  const dec = decode(bytes);
  for (const b of $('op-select').children) b.setAttribute('aria-selected', String(dec.ok && b.textContent === dec.name));
  const fields = dec.ok ? Object.entries(dec.span).map(([name, [start, end]], i) => ({ name, start, end, color: COLORS[i % COLORS.length] })) : [];
  const rowSize = innerWidth < 760 ? 8 : 16;
  const lines = [];
  const explain = f => { $('field-doc').textContent = FIELD_DOC[f?.name] ?? note; };
  for (let off = 0; off < bytes.length; off += rowSize) {
    const row = node('div', 'dline');
    const cells = node('span', 'dbytes');
    const chars = node('span', 'dascii');
    row.append(node('span', 'doff', off.toString(16).padStart(4, '0')));
    for (let i = off; i < Math.min(off + rowSize, bytes.length); i++) {
      const f = fields.find(f => i >= f.start && i < f.end);
      const cell = node('span', 'byte', bytes[i].toString(16).padStart(2, '0'));
      cell.style.color = f?.color ?? 'var(--bad)';
      cell.title = (f?.name ?? 'invalid') + ' / byte ' + i;
      cell.addEventListener('mouseenter', () => explain(f));
      cells.append(cell);
      chars.append(node('span', 'achar', bytes[i] >= 32 && bytes[i] < 127 ? String.fromCharCode(bytes[i]) : '.'));
    }
    row.append(cells, chars); lines.push(row);
  }
  $('dump').replaceChildren(...lines);
  $('field-rows').replaceChildren(...fields.map(f => {
    const row = node('button', 'frow');
    const name = node('span', 'fname');
    const sw = node('span', 'swatch'); sw.style.background = f.color;
    name.append(sw, document.createTextNode(f.name));
    const value = f.name === 'magic' ? 'ASH1' : f.name === 'opcode' ? dec.name : short(hex(bytes.subarray(f.start, f.end)), 10, 6);
    row.append(name, node('span', 'foff', '0x' + f.start.toString(16).padStart(2, '0')),
      node('span', 'flen', (f.end - f.start) + ' B'), node('span', 'fval', value));
    row.addEventListener('mouseenter', () => explain(f));
    row.addEventListener('focus', () => explain(f));
    row.addEventListener('click', () => explain(f));
    return row;
  }));
  if (!dec.ok) $('field-rows').append(node('p', 'rule-short', dec.rule + ': ' + dec.detail));
  const used = node('span', 'sb-wax', 'ASH ' + bytes.length + ' B');
  used.style.width = Math.min(100, bytes.length / MAX_OP_RETURN_DATA * 100) + '%';
  const free = node('span', 'sb-other', Math.max(0, MAX_OP_RETURN_DATA - bytes.length) + ' B free');
  free.style.flex = '1';
  $('sizebar').replaceChildren(used, free);
  $('field-doc').textContent = note;
  $('anatomy-note').textContent = 'Public rail: 80-byte pushed-data limit / 83-byte script limit / one OP_RETURN output per transaction.';
}

export async function renderHolder(app) {
  const select = $('holder-select');
  const button = $('verify-holder');
  button.disabled = true; select.disabled = true;
  $('lineage-verdict').textContent = 'VERIFYING';
  try {
    const r = await verifyHolder(app, Number(select.value));
    $('holder-amount').textContent = amt(r.heldAmount) + ' MEME';
    $('holder-cmx').textContent = r.holder.cmx;
    $('lineage-verdict').textContent = r.ok ? 'VERIFIED / ' + r.hops.length + ' HOPS' : 'REFUSED ' + r.rule;
    $('lineage-verdict').className = r.ok ? 'ok' : 'bad';
    $('lineage-hops').replaceChildren(...r.hops.map((h, i) => {
      const row = node('li', 'lineage-hop');
      row.append(node('span', 'stage-num', String(i + 1).padStart(2, '0')),
        node('b', '', h.kind === 'claim' ? 'CLAIM' : h.outputs > 1 ? 'SPLIT' : 'WHOLE TRANSFER'),
        node('code', '', short(h.txid, 8, 6)), node('span', 'amt', amt(h.amount) + ' MEME'));
      return row;
    }));
    $('lineage-note').textContent = r.ok
      ? 'Origin: ' + amt(r.root.burn.amount) + ' MEME destroyed on Solana. Selected memo: ' + r.memoBytes + ' / 512 bytes.'
      : r.detail;
    return r;
  } finally { button.disabled = false; select.disabled = false; }
}

export function initHolder(app) {
  $('holder-select').replaceChildren(...app.holders.map((h, i) => {
    const option = node('option', '', h.label); option.value = i; return option;
  }));
  const verify = () => renderHolder(app).catch(e => { $('lineage-verdict').textContent = e.message; });
  $('holder-select').addEventListener('change', verify);
  $('verify-holder').addEventListener('click', verify);
  return verify();
}

export function initAttacks(app) {
  $('attack-buttons').replaceChildren(...ATTACKS.map(attack => {
    const button = node('button', 'atk'); button.dataset.attack = attack.id;
    button.append(node('b', '', attack.title), node('span', '', attack.desc), node('i', '', attack.rule));
    button.addEventListener('click', () => runAttack(app, attack.id).catch(() => {}));
    return button;
  }));
}

export async function runAttack(app, id) {
  if (app.attacking) throw new Error('An attack is already running');
  app.attacking = true;
  const buttons = [...document.querySelectorAll('.atk')];
  buttons.forEach(b => { b.disabled = true; });
  const log = $('attack-log'); log.replaceChildren(node('p', 'al-line', 'Running isolated ASH simulation...'));
  for (const name of ['av-public', 'av-private', 'av-supply']) { $(name).textContent = '--'; $(name).className = ''; }
  try {
    const r = await runScenario(id);
    const pub = r.publicVerdict;
    $('av-public').textContent = pub ? pub.ok ? pub.claim ? 'COUNTS ' + amt(pub.claim.entitled) : 'COMMITMENT ONLY' : 'REFUSED ' + pub.rule : 'NO ASH RECORD';
    $('av-private').textContent = r.privateVerdict.ok ? 'VERIFIED' : 'REFUSED ' + r.privateVerdict.rule;
    $('av-private').className = r.privateVerdict.ok ? 'ok' : 'bad';
    $('av-supply').textContent = amt(r.issuedBefore) + ' to ' + amt(r.issuedAfter);
    const lines = [
      'Simulated transaction: ' + r.tx.txid,
      pub ? 'Public ledger: ' + (pub.effect ?? pub.rule + ': ' + pub.detail) : 'No public ASH marker; the holder must verify the private memo.',
      'Holder verifier: ' + (r.privateVerdict.ok ? 'valid lineage' : r.privateVerdict.rule + ': ' + r.privateVerdict.detail),
      r.firstVerdict ? 'First recipient: ' + (r.firstVerdict.ok ? 'verified against the published plan' : r.firstVerdict.rule) + '. Second recipient: refused.' : '',
      'Public issuance: ' + amt(r.issuedBefore) + ' -> ' + amt(r.issuedAfter) + ' MEME.',
      id === 'inflate' ? 'The ledger counts only the honest 10-token burn. It cannot read the inflated memo; the buyer rejects it at R6.' : 'The public explorer is unchanged. This attack uses separate seeded chains.',
    ].filter(Boolean);
    log.replaceChildren(...lines.map(t => node('p', 'al-line', t)));
    if (!r.privateVerdict.ok) app.attackHistory.push(r.privateVerdict);
    renderRules(app);
    buttons.find(b => b.dataset.attack === id)?.classList.add('fired');
    return r;
  } catch (e) {
    log.append(node('p', 'al-bad', 'Simulation failed: ' + e.message));
    throw e;
  } finally {
    app.attacking = false;
    buttons.forEach(b => { b.disabled = false; });
  }
}

export function initPipeline() {
  const stages = [...document.querySelectorAll('.stage')];
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) { stages.forEach(s => s.classList.add('lit')); return; }
  let i = 0;
  setInterval(() => {
    if (document.documentElement.dataset.motion === 'paused' || document.hidden) return;
    stages.forEach((s, k) => s.classList.toggle('lit', k === i % stages.length)); i++;
  }, 1400);
}


// ── launchpad ──────────────────────────────────────────────────────

const rateText = a => a.rateNum + ':' + a.rateDen;

export function renderLaunchpad(app) {
  const rows = assetsOverview(app);
  const body = $('asset-rows');
  if (!body) return;

  body.replaceChildren(...rows.map(a => {
    const row = node('button', 'asset-row' + (a.assetId === app.selectedAsset ? ' is-selected' : ''));
    row.type = 'button';
    row.setAttribute('aria-label', 'Open ' + (a.symbol || a.assetId));
    const tags = node('span', 'asset-tags');
    if (a.isPrimary) tags.append(node('i', 'tag tag-primary', 'this project'));
    if (a.contested) tags.append(node('i', 'tag ' + (a.canonical ? 'tag-ok' : 'tag-warn'), a.canonical ? 'canonical' : 'contested'));
    if ((a.flags & 1) === 1) tags.append(node('i', 'tag', 'sealed'));
    row.append(
      node('span', 'asset-sym', a.symbol || '—'),
      node('span', 'asset-id', a.assetId),
      node('span', 'asset-rate', rateText(a)),
      node('span', 'asset-num', String(a.claims)),
      node('span', 'asset-num amt', compact(a.issued)),
      tags,
    );
    row.addEventListener('click', () => selectAsset(app, a.assetId));
    return row;
  }));
  $('asset-count').textContent = rows.length + ' registered';
  renderAssetDetail(app);
}

export function selectAsset(app, assetId) {
  app.selectedAsset = assetId;
  renderLaunchpad(app);
  $('asset-detail')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

export function renderAssetDetail(app) {
  const box = $('asset-detail');
  if (!box) return;
  const d = assetDetail(app, app.selectedAsset);
  if (!d) { box.replaceChildren(node('p', 'privacy-note', 'Select an asset above.')); return; }

  const head = node('div', 'detail-head');
  head.append(node('h3', '', d.symbol || 'untitled'), node('code', 'detail-id', d.assetId));
  if (d.isPrimary) head.append(node('i', 'tag tag-primary', 'this project'));

  const facts = node('dl', 'figures');
  const fact = (k, v, cls) => {
    const w = node('div'); w.append(node('dt', '', k), node('dd', cls, v)); facts.append(w);
  };
  fact('Solana mint', short(d.mintB58, 10, 8));
  fact('issuance rate', rateText(d) + '  per burned unit');
  fact('decimals', String(d.decimals));
  fact('registered at height', d.height.toLocaleString('en-US'));
  fact('accepted claims', String(d.supply.claims));
  fact('burned on Solana', amt(d.supply.burned));
  fact('total ever issued', amt(d.supply.issued));
  fact('burns not yet claimed', String(d.unclaimedBurns));
  fact('issuance', d.sealed ? 'sealed — no further claims' : 'open');

  box.replaceChildren(head, facts);

  if (d.contested) {
    const warn = node('div', 'detail-warn');
    warn.append(node('b', '', d.canonical
      ? 'Another registration exists for this mint.'
      : 'This is not the canonical registration for its mint.'));
    warn.append(node('p', '', d.canonical
      ? 'This one was registered first, so it holds the canonical slot. The other is a separate asset with its own supply; inflating it cannot touch this one, and a burn can only be claimed once across the whole ledger.'
      : 'An earlier registration for this mint holds the canonical slot. This is still a valid asset with its own supply — but check the asset_id you were given before accepting anything issued under it.'));
    box.append(warn);
  }

  const recent = node('div', 'detail-claims');
  recent.append(node('span', 'section-kicker', 'RECENT CLAIMS'));
  if (!d.claims.length) recent.append(node('p', 'privacy-note', 'No burns claimed under this asset yet.'));
  for (const c of d.claims.slice(0, 6)) {
    const r = node('div', 'detail-claim');
    r.append(node('span', 'dim', String(c.height)), node('span', 'sig', short(c.burnRef, 10, 6)),
      node('span', 'amt', compact(c.entitled)));
    recent.append(r);
  }
  box.append(recent);
  box.append(node('p', 'privacy-note',
    'Holder balances are not shown because they are not observable. This page reports issuance only.'));
}

export function initLaunchpad(app) {
  const form = $('launch-form');
  if (!form) return;
  const status = $('launch-status');
  const out = $('launch-record');

  const read = () => {
    const [num, den] = String($('launch-rate').value || '1:1').split(':').map(x => Number(x.trim()));
    return {
      mint: $('launch-mint').value,
      symbol: $('launch-symbol').value,
      decimals: Number($('launch-decimals').value),
      rateNum: num, rateDen: den,
    };
  };

  form.addEventListener('submit', async e => {
    e.preventDefault();
    try {
      const spec = buildGenesis(read());
      out.textContent = hex(spec.record);
      status.className = 'launch-status ok';
      status.textContent = `${spec.record.length}-byte GENESIS record for ${spec.symbol || 'an unnamed asset'} at ${spec.rateNum}:${spec.rateDen}. Publish this in one OP_RETURN output.`;
      $('launch-register').disabled = false;
    } catch (err) {
      out.textContent = '';
      status.className = 'launch-status err';
      status.textContent = err.message;
      $('launch-register').disabled = true;
    }
  });

  $('launch-register').addEventListener('click', async () => {
    try {
      const { asset } = await launchAsset(app, read());
      status.className = 'launch-status ok';
      status.textContent = `Registered in the simulation as ${asset.assetId}. On a real chain the asset_id is only known once the transaction is mined.`;
      render(app);
      selectAsset(app, asset.assetId);
    } catch (err) {
      status.className = 'launch-status err';
      status.textContent = err.message;
    }
  });

  renderLaunchpad(app);
}
