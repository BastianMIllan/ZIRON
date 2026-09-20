// WAX — renderers.
//
// Everything on screen is derived from one indexer state. There is no display
// copy of the numbers: if a panel disagrees with the ledger, the panel is
// wrong and it is wrong visibly.

import { decode, encode, OP, OP_NAME, FIELD_DOC } from '../core/codec.js';
import { RULES, ruleOf } from '../core/rules.js';
import { applyTx, stateRoot } from '../core/indexer.js';
import { units, short, hex, unhex, b58 } from '../core/util.js';
import { H, TAG } from '../core/hash.js';

const $ = (id) => document.getElementById(id);
const DEC = 6;
const SYM = 'MEME';
const amt = (v) => units(v, DEC);
// feeds are a HUD, not a ledger printout: readable magnitude beats every digit
const compact = (v) => {
  const n = Number(v) / 10 ** DEC;
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return n.toFixed(n < 10 ? 2 : 0);
};
const node = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

const FIELD_COLORS = ['#f4b728', '#9945ff', '#14f195', '#ff4d5e', '#79e2ff', '#ffa62b', '#c792ea', '#8b8579'];

// ══════════════════════════════════════════════════════ burn feed

export function renderBurns(app) {
  const box = $('feed-burns');
  const keep = box.scrollTop;
  const rows = [...app.chain.burns].reverse().slice(0, 40);
  box.replaceChildren(...rows.map((b) => {
    const claimed = app.state.claimed.has(b.burnRef);
    const r = node('div', 'row row-burn');
    r.title = `memo  ${b.memo}\nrecipient  ${b.addr}`;
    r.append(
      node('span', 'dim', String(b.slot)),
      node('span', 'sig', short(b.sig, 9, 7)),
      node('span', 'amt', compact(b.amount)),
      node('span', `pill ${claimed ? 'pill-sealed' : 'pill-pending'}`, claimed ? 'sealed' : 'open'),
    );
    if (b.fresh) { r.classList.add('row-new'); b.fresh = false; }
    return r;
  }));
  box.scrollTop = keep;
  const open = app.chain.burns.filter((b) => !app.state.claimed.has(b.burnRef)).length;
  $('foot-burns').textContent =
    `${app.chain.burns.length} burns · ${open} unclaimed · mint ${short(app.chain.asset.mintB58, 6, 6)}`;
}

// ══════════════════════════════════════════════════════ ledger

const VERDICT = {
  SEAL: ['pill-sealed', 'sealed'],
  PASS: ['pill-moved', 'moved'],
  SNUFF: ['pill-gone', 'destroyed'],
  ROOT: ['pill-info', 'checkpoint'],
  PARAM: ['pill-info', 'registered'],
};

function rowAmount(entry) {
  const e = entry.env;
  if (!e) return '—';
  if (e.op === OP.SEAL) return compact(e.amount);
  if (e.op === OP.PASS) return compact(e.amounts.reduce((a, v) => a + v, 0n));
  if (e.op === OP.SNUFF) return entry.effect?.match(/−(\d+)/) ? compact(entry.effect.match(/−(\d+)/)[1]) : '—';
  return '—';
}

export function renderLedger(app) {
  const box = $('feed-ledger');
  const keep = box.scrollTop;
  const live = [...app.state.history].reverse();
  const held = app.pending.map((tx) => ({ pending: true, tx }));
  const all = [...held, ...live].slice(0, 60);

  box.replaceChildren(...all.map((item) => {
    if (item.pending) {
      const tx = item.tx;
      const env = decode(tx.envelope);
      const r = node('div', 'row row-ledger');
      r.append(
        node('span', 'dim', tx.height.toLocaleString('en-US')),
        node('span', 'dim', env.ok ? env.name.toLowerCase() : '???'),
        node('span', 'amt', env.ok && env.op === OP.SEAL ? compact(env.amount) : '—'),
        node('span', 'sig', short(tx.txid, 6, 4)),
        node('span', 'pill pill-held', `held ${tx.confirmations}/10`),
      );
      return r;
    }
    const e = item;
    const r = node('div', 'row row-ledger');
    r.dataset.at = e.at;
    if (e.label) r.title = e.label;
    if (!e.ok) r.classList.add('row-refused');
    if (app.selected === e.at) r.classList.add('is-selected');
    const [pillCls, pillText] = e.ok ? (VERDICT[e.name] ?? ['pill-info', 'ok']) : ['pill-refused', `refused ${e.rule}`];
    r.append(
      node('span', 'dim', e.height.toLocaleString('en-US')),
      node('span', e.ok ? '' : 'dim', (e.name ?? '???').toLowerCase()),
      node('span', 'amt', rowAmount(e)),
      node('span', 'sig', short(e.txid, 6, 4)),
      node('span', `pill ${pillCls}`, pillText),
    );
    r.addEventListener('click', () => selectRecord(app, e.at));
    if (e.flash) { r.classList.add(e.ok ? 'row-new' : 'row-reject-flash'); e.flash = false; }
    return r;
  }));

  box.scrollTop = keep;
  $('foot-ledger').textContent =
    `${app.state.history.length} records · ${app.state.accepted} accepted · ${app.state.rejected} refused` +
    (app.pending.length ? ` · ${app.pending.length} held` : '');
}

export function selectRecord(app, at) {
  const e = app.state.history[at];
  if (!e) return;
  app.selected = at;
  renderLedger(app);
  const bytes = e.raw;
  showRecord(app, bytes, {
    origin: `record ${short(e.txid, 8, 6)} at height ${e.height.toLocaleString('en-US')}`,
    verdict: e.ok
      ? `accepted · ${e.effect ?? ''}`
      : `refused · ${e.rule} ${ruleOf(e.rule).name} — ${e.detail}`,
    ok: e.ok,
  });
  document.getElementById('anatomy').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// ══════════════════════════════════════════════════════ state panel

export function renderState(app) {
  const s = app.state;
  const unclaimed = s.burned - s.sealed;
  const total = s.burned || 1n;
  const pct = (v) => Number((v * 10000n) / total) / 100;

  $('g-live').style.width = pct(s.supply) + '%';
  $('g-snuff').style.width = pct(s.snuffed) + '%';
  $('g-unclaimed').style.width = pct(unclaimed) + '%';

  $('fig-burned').textContent = amt(s.burned);
  $('fig-sealed').textContent = amt(s.sealed);
  $('fig-supply').textContent = amt(s.supply);
  $('fig-snuffed').textContent = amt(s.snuffed);
  $('fig-unclaimed').textContent = amt(unclaimed);
  $('fig-seals').textContent = s.seals.size;

  const ok = s.sealed - s.snuffed === s.supply && s.sealed + unclaimed === s.burned && s.supply <= s.burned;
  $('invariant').classList.toggle('bad', !ok);
  $('inv-verdict').textContent = ok ? 'HOLDS' : 'BROKEN';

  $('state-root').textContent = app.root?.root ?? '…';
  $('root-height').textContent = `@ ${s.height.toLocaleString('en-US')}`;
  $('root-note').textContent = `merkle over ${app.root?.leaves ?? 0} live seals, sorted by outpoint`;

  const counts = {};
  for (const h of s.history) if (!h.ok) counts[h.rule] = (counts[h.rule] ?? 0) + 1;
  const strip = $('refused-strip');
  strip.replaceChildren(...Object.entries(counts).sort().map(([code, n]) => {
    const c = node('button', 'refused-chip', `${code} ×${n}`);
    c.title = ruleOf(code).short;
    c.addEventListener('click', () => {
      document.getElementById('rules').scrollIntoView({ behavior: 'smooth' });
      const card = document.querySelector(`.rule[data-code="${code}"]`);
      card?.classList.add('open');
      card?.animate([{ outline: '1px solid var(--bad)' }, { outline: '1px solid transparent' }], { duration: 1200 });
    });
    return c;
  }));
}

// ══════════════════════════════════════════════════════ ticker

export function renderTicker(app) {
  const items = [];
  for (const e of [...app.state.history].reverse().slice(0, 14)) {
    const tag = e.ok ? e.name.toLowerCase() : `refused ${e.rule}`;
    items.push(`<b>${tag}</b> ${short(e.txid, 6, 4)} @ ${e.height.toLocaleString('en-US')}`);
  }
  items.push(`<b>supply</b> ${amt(app.state.supply)} ${SYM}`);
  items.push(`<b>root</b> ${short(app.root?.root ?? '', 10, 8)}`);
  const html = items.map((t) => `<span>${t}</span>`).join('');
  $('ticker-track').innerHTML = html + html;
}

// ══════════════════════════════════════════════════════ rules

export function renderRules(app) {
  const grid = $('rulegrid');
  const counts = {};
  for (const h of app.state.history) if (!h.ok) counts[h.rule] = (counts[h.rule] ?? 0) + 1;

  if (grid.children.length) {            // already built — only the tallies move
    for (const card of grid.children) {
      const n = counts[card.dataset.code] ?? 0;
      const hits = card.querySelector('.rule-hits');
      hits.textContent = `${n} refused`;
      hits.dataset.n = n;
    }
    return;
  }

  grid.replaceChildren(...Object.values(RULES).map((r) => {
    const card = node('button', 'rule');
    card.dataset.code = r.code;
    const head = node('div', 'rule-head');
    head.append(node('span', 'rule-code', r.code), node('span', 'rule-name', r.name));
    const hits = node('span', 'rule-hits', `${counts[r.code] ?? 0} refused`);
    hits.dataset.n = counts[r.code] ?? 0;
    head.append(hits);
    card.append(head, node('p', 'rule-short', r.short), node('p', 'rule-why', r.why));
    card.addEventListener('click', () => card.classList.toggle('open'));
    return card;
  }));
}

// ══════════════════════════════════════════════════════ anatomy

let anatomyState = { op: 'SEAL', slider: 62, custom: null };

export function initAnatomy(app) {
  const seg = $('op-select');
  seg.replaceChildren(...['SEAL', 'PASS', 'SNUFF', 'ROOT', 'PARAM'].map((name) => {
    const b = node('button', null, name);
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(name === anatomyState.op));
    b.addEventListener('click', () => {
      anatomyState.op = name; anatomyState.custom = null; app.selected = null;
      [...seg.children].forEach((c) => c.setAttribute('aria-selected', String(c === b)));
      renderAnatomy(app);
      renderLedger(app);
    });
    return b;
  }));

  let lastRow = innerWidth < 760;
  addEventListener('resize', () => {
    if ((innerWidth < 760) !== lastRow) { lastRow = innerWidth < 760; renderAnatomy(app); }
  }, { passive: true });

  const slider = $('amount-slider');
  slider.addEventListener('input', () => {
    anatomyState.slider = Number(slider.value);
    anatomyState.custom = null;
    renderAnatomy(app);
  });
  renderAnatomy(app);
}

const sliderAmount = (v) => BigInt(Math.round(10 ** (3 + (v / 100) * 10.3)));

export function renderAnatomy(app) {
  if (anatomyState.custom) {
    paint(app, anatomyState.custom.bytes, anatomyState.custom.meta);
    return;
  }
  const a = sliderAmount(anatomyState.slider);
  $('amount-out').textContent = `${amt(a)} ${SYM}`;
  const burn = app.chain.burns[app.chain.burns.length - 1];
  let bytes, note;
  switch (anatomyState.op) {
    case 'SEAL':
      bytes = encode({ op: OP.SEAL, burnRef: unhex(burn.burnRef), slot: burn.slot, amount: a });
      note = 'A mint. Cites one burn, names one amount, and lands on the output the burner chose inside the burn itself.';
      break;
    case 'PASS': {
      const cut = a / 4n;
      bytes = encode({ op: OP.PASS, amounts: [cut, a - cut] });
      note = 'A transfer, one input into two outputs: a payment and change. The keys are the outputs, so the envelope only carries the division.';
      break;
    }
    case 'SNUFF':
      bytes = encode({ op: OP.SNUFF });
      note = 'Destruction. Six bytes, because the transaction already names what is being destroyed by spending it.';
      break;
    case 'ROOT':
      bytes = encode({
        op: OP.ROOT, height: app.state.height, count: app.state.seals.size,
        root: unhex(app.root?.root ?? '00'.repeat(32)),
      });
      note = 'A checkpoint. Anyone may publish one; a wrong one is simply not used, because every verifier recomputes it.';
      break;
    default:
      bytes = encode({
        op: OP.PARAM, mint: unhex(app.chain.asset.mint), decimals: DEC,
        symbol: SYM, policy: app.chain.asset.policy,
      });
      note = 'Asset registration. The ledger is parameterised by one Solana mint — point it at another and you get another ledger.';
  }
  paint(app, bytes, { note });
}

export function showRecord(app, bytes, meta) {
  anatomyState.custom = { bytes, meta };
  paint(app, bytes, meta);
}

function paint(app, bytes, meta = {}) {
  const dec = decode(bytes);
  const dump = $('dump');
  const fieldsBox = $('field-rows');
  const doc = $('field-doc');

  // offset -> {name, color}
  const map = new Array(bytes.length).fill(null);
  const entries = [];
  if (dec.ok) {
    Object.entries(dec.span).forEach(([name, [s, e]], i) => {
      const color = FIELD_COLORS[i % FIELD_COLORS.length];
      entries.push({ name, start: s, end: e, color });
      for (let o = s; o < e; o++) map[o] = { name, color };
    });
  }

  const ROW = innerWidth < 760 ? 8 : 16;   // a hex dump should never scroll sideways
  const lines = [];
  for (let off = 0; off < bytes.length; off += ROW) {
    const line = node('div', 'dline');
    line.append(node('span', 'doff', off.toString(16).padStart(4, '0')));
    const cells = node('span', 'dbytes');
    const chars = node('span', 'dascii');
    for (let i = 0; i < ROW; i++) {
      const idx = off + i;
      if (idx >= bytes.length) {
        cells.append(node('span', 'byte byte-pad', ''));
        chars.append(node('span', 'achar', ' '));
        continue;
      }
      const v = bytes[idx];
      const cell = node('div', 'byte', v.toString(16).padStart(2, '0'));
      const ch = node('span', 'achar', v >= 0x20 && v < 0x7f ? String.fromCharCode(v) : '·');
      const f = map[idx];
      if (f) {
        cell.style.color = f.color;
        cell.style.background = f.color + '14';
        cell.style.borderColor = f.color + '40';
        cell.dataset.field = f.name;
        ch.style.color = f.color;
        ch.dataset.field = f.name;
      } else {
        cell.style.color = 'var(--bad)';
        cell.style.borderColor = 'rgba(255,77,94,.4)';
        cell.title = 'covered by no field — this is exactly what R3 refuses';
        ch.style.color = 'var(--bad)';
      }
      cell.style.animationDelay = Math.min(idx * 7, 260) + 'ms';
      cell.addEventListener('mouseenter', () => hot(f?.name, dec, doc));
      cell.addEventListener('mouseleave', () => hot(null, dec, doc));
      cells.append(cell);
      chars.append(ch);
    }
    line.append(cells, chars);
    lines.push(line);
  }
  dump.replaceChildren(...lines);

  fieldsBox.replaceChildren(...entries.map((f) => {
    const r = node('div', 'frow');
    r.dataset.field = f.name;
    const nameCell = node('span', 'fname');
    const sw = node('span', 'swatch');
    sw.style.background = f.color;
    nameCell.append(sw, document.createTextNode(f.name));
    r.append(
      nameCell,
      node('span', 'foff', '0x' + f.start.toString(16).padStart(2, '0')),
      node('span', 'flen', `${f.end - f.start} B`),
      node('span', 'fval', fieldValue(f.name, dec, bytes, f)),
    );
    r.addEventListener('mouseenter', () => hot(f.name, dec, doc));
    r.addEventListener('mouseleave', () => hot(null, dec, doc));
    return r;
  }));

  if (!dec.ok) {
    fieldsBox.replaceChildren(node('p', 'rule-short', `undecodable — ${dec.rule} ${ruleOf(dec.rule).name}: ${dec.detail}`));
  }

  // size comparison
  const baseline = 186; // a BRC-20 style JSON transfer inside an ord envelope
  const waxPct = Math.max(8, (bytes.length / baseline) * 100);
  $('sizebar').innerHTML =
    `<span class="sb-wax" style="width:${waxPct}%">WAX ${bytes.length} B</span>` +
    `<span class="sb-other" style="width:${100 - waxPct}%">json envelope ≈ ${baseline} B</span>`;

  const bits = [];
  if (meta.origin) bits.push(meta.origin);
  if (meta.verdict) bits.push(meta.verdict);
  if (meta.note) bits.push(meta.note);
  $('anatomy-note').textContent = bits.join('  ·  ');
  $('anatomy-note').style.color = meta.ok === false ? 'var(--bad)' : '';
  doc.textContent = meta.note ?? 'Hover a field for what it is and why it is there.';
}

function hot(name, dec, doc) {
  document.querySelectorAll('.hot').forEach((n) => n.classList.remove('hot'));
  if (!name) return;
  document.querySelectorAll(`#dump [data-field="${CSS.escape(name)}"]`).forEach((n) => n.classList.add('hot'));
  document.querySelector(`.frow[data-field="${CSS.escape(name)}"]`)?.classList.add('hot');
  const key = name.replace(/\[\d+\]$/, '');
  doc.textContent = FIELD_DOC[key] ?? FIELD_DOC.amount ?? '';
}

function fieldValue(name, dec, bytes, f) {
  const slice = bytes.subarray(f.start, f.end);
  if (!dec.ok) return hex(slice);
  switch (name) {
    case 'magic': return 'WAX1';
    case 'version': return String(dec.version);
    case 'opcode': return `${dec.name} (0x${dec.op.toString(16).padStart(2, '0')})`;
    case 'burn_ref': return short(hex(slice), 10, 8);
    case 'slot': return dec.slot.toLocaleString('en-US');
    case 'amount': return `${amt(dec.amount)} ${SYM}`;
    case 'n_out': return String(dec.amounts.length);
    case 'height': return dec.height.toLocaleString('en-US');
    case 'live_count': return String(dec.count);
    case 'root': return short(hex(slice), 10, 8);
    case 'mint': return short(b58(slice), 8, 6);
    case 'decimals': return String(dec.decimals);
    case 'sym_len': return String(slice[0]);
    case 'symbol': return dec.symbol;
    case 'policy': return `0b${slice[0].toString(2).padStart(8, '0')}`;
    default:
      if (name.startsWith('amount[')) {
        const i = Number(name.match(/\[(\d+)\]/)[1]);
        return `${amt(dec.amounts[i])} ${SYM}`;
      }
      return hex(slice);
  }
}

// ══════════════════════════════════════════════════════ attacks

export const ATTACKS = [
  {
    id: 'ghost', rule: 'R4', title: 'invent a burn',
    desc: 'seal 10,000,000 MEME citing a signature that does not exist on Solana',
    async build(app) {
      const a = await app.chain.anchor(app.chain.wallets[6]);
      const ref = hex((await H(TAG.BURN, app.chain.bytes(64))).slice(0, 16));
      const env = encode({ op: OP.SEAL, burnRef: unhex(ref), slot: app.chain.slot + 12, amount: 10_000_000_000000n });
      return app.chain.mkTx(env, [{ ...a, vout: 0 }], [], { label: 'live attack: invented burn' });
    },
  },
  {
    id: 'inflate', rule: 'R6', title: 'ten times the amount',
    desc: 'take a real, unclaimed burn and seal it for 10× what was destroyed',
    async build(app) {
      const burn = await app.chain.mkBurn(app.chain.wallets[2], 250_000_000000n);
      app.noteBurn(burn);
      const env = encode({ op: OP.SEAL, burnRef: unhex(burn.burnRef), slot: burn.slot, amount: burn.amount * 10n });
      return app.chain.mkTx(env, [{ vout: 0, keyhash: burn.commitKeyhash, addr: burn.addr, value: 5460n }], [], { label: 'live attack: 10x amount' });
    },
  },
  {
    id: 'redirect', rule: 'R8', title: 'redirect the seal',
    desc: 'real burn, exact amount, delivered to the minter instead of the burner',
    async build(app) {
      const burn = await app.chain.mkBurn(app.chain.wallets[3], 88_000_000000n);
      app.noteBurn(burn);
      const thief = await app.chain.anchor(app.chain.wallets[6]);
      const env = encode({ op: OP.SEAL, burnRef: unhex(burn.burnRef), slot: burn.slot, amount: burn.amount });
      return app.chain.mkTx(env, [{ ...thief, vout: 0 }], [], { label: 'live attack: redirected' });
    },
  },
  {
    id: 'double', rule: 'R5', title: 'claim a burn twice',
    desc: 'seal a burn that already has a seal — the oldest trick there is',
    async build(app) {
      const ref = [...app.state.claimed.keys()][0];
      const burn = app.burnsMap.get(ref);
      const a = await app.chain.anchor(app.chain.wallets[6]);
      const env = encode({ op: OP.SEAL, burnRef: unhex(ref), slot: burn.slot, amount: burn.amount });
      return app.chain.mkTx(env, [{ ...a, vout: 0 }], [], { label: 'live attack: double claim' });
    },
  },
  {
    id: 'conjure', rule: 'R10', title: 'mint value in a transfer',
    desc: 'spend one live seal and pay out three times what it held',
    async build(app) {
      const op = [...app.state.seals.keys()][0];
      const seal = app.state.seals.get(op);
      const [txid, vout] = op.split(':');
      const a = await app.chain.anchor(app.chain.wallets[6]);
      const env = encode({ op: OP.PASS, amounts: [seal.amount * 3n] });
      return app.chain.mkTx(env, [{ ...a, vout: 0 }], [{ txid, vout: Number(vout) }], { label: 'live attack: value from nothing' });
    },
  },
  {
    id: 'pad', rule: 'R3', title: 'pad the envelope',
    desc: 'a perfectly valid seal with one extra byte glued to the end',
    async build(app) {
      const burn = await app.chain.mkBurn(app.chain.wallets[5], 12_000_000000n);
      app.noteBurn(burn);
      const good = encode({ op: OP.SEAL, burnRef: unhex(burn.burnRef), slot: burn.slot, amount: burn.amount });
      const padded = new Uint8Array(good.length + 1);
      padded.set(good);
      return app.chain.mkTx(padded, [{ vout: 0, keyhash: burn.commitKeyhash, addr: burn.addr, value: 5460n }], [], { label: 'live attack: padded envelope' });
    },
  },
];

export function initAttacks(app) {
  const box = $('attack-buttons');
  box.replaceChildren(...ATTACKS.map((a) => {
    const b = node('button', 'atk');
    b.append(node('b', null, a.title), node('span', null, a.desc), node('i', null, a.rule));
    b.addEventListener('click', () => runAttack(app, a, b));
    return b;
  }));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function runAttack(app, attack, button) {
  const log = $('attack-log');
  const buttons = [...document.querySelectorAll('.atk')];
  buttons.forEach((b) => (b.disabled = true));
  app.paused = true;      // so the figures below belong to this attack and nothing else
  log.replaceChildren();

  const line = (html, cls = '') => {
    const p = node('p', `al-line ${cls}`);
    p.innerHTML = html;
    log.appendChild(p);
    log.scrollTop = log.scrollHeight;
  };
  const tag = (t) => `<span class="tag">${t}</span>`;

  const supplyBefore = app.state.supply;
  $('av-consensus').textContent = '—'; $('av-consensus').className = '';
  $('av-wax').textContent = '—'; $('av-wax').className = '';
  $('av-supply').textContent = amt(supplyBefore); $('av-supply').className = '';

  line(`${tag('00')} attack <b>${attack.title}</b> — minter key is funded and hostile`);
  await sleep(320);

  const tx = await attack.build(app);
  line(`${tag('01')} envelope <span class="al-gold">${hex(tx.envelope)}</span>`);
  await sleep(300);
  line(`${tag('02')} transaction ${short(tx.txid, 10, 8)} · ${tx.size} bytes · fee ${Number(tx.fee) / 1e8} ZEC`);
  await sleep(320);
  line(`${tag('03')} broadcast → zcash mempool`);
  await sleep(420);
  line(`${tag('04')} <span class="al-ok">included in block ${tx.height.toLocaleString('en-US')} — consensus has no opinion about WAX</span>`, 'al-ok');
  $('av-consensus').textContent = 'ACCEPTED';
  $('av-consensus').className = 'ok';
  await sleep(460);

  const verdict = await applyTx(app.state, tx, { burns: app.burnsMap, depth: 0 });
  verdict.flash = true;
  app.state.height = Math.max(app.state.height, tx.height);
  await app.recomputeRoot();

  if (verdict.ok) {
    line(`${tag('05')} <span class="al-bad">the indexer accepted it — the rule table has a hole</span>`, 'al-bad');
    $('av-wax').textContent = 'ACCEPTED';
    $('av-wax').className = 'bad';
  } else {
    const r = ruleOf(verdict.rule);
    line(`${tag('05')} <span class="al-bad">refused — ${verdict.rule} ${r.name}</span>`, 'al-bad');
    line(`${tag('  ')} ${verdict.detail}`, 'al-bad');
    await sleep(240);
    line(`${tag('06')} ${r.why}`);
    $('av-wax').textContent = `REFUSED ${verdict.rule}`;
    $('av-wax').className = 'bad';
  }
  await sleep(320);

  const moved = app.state.supply !== supplyBefore;
  line(`${tag('07')} supply ${moved ? 'moved' : 'unchanged'}: ${amt(supplyBefore)} → <b>${amt(app.state.supply)}</b> ${SYM}`, moved ? 'al-bad' : 'al-ok');
  $('av-supply').textContent = amt(app.state.supply);
  $('av-supply').className = moved ? 'bad shake' : 'gold shake';
  button?.classList.add('fired');

  line(`${tag('08')} state root <span class="al-gold">${short(app.root.root, 12, 10)}</span> — recomputed over ${app.root.leaves} live seals`);

  app.refresh();
  app.paused = false;
  buttons.forEach((b) => (b.disabled = false));
  return verdict;
}

// ══════════════════════════════════════════════════════ pipeline lighting

export function initPipeline() {
  const stages = [...document.querySelectorAll('.stage')];
  if (!stages.length) return;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    stages.forEach((s) => s.classList.add('lit'));
    return;
  }
  let i = 0;
  setInterval(() => {
    stages.forEach((s, k) => s.classList.toggle('lit', k === i % stages.length));
    i++;
  }, 1400);
}
