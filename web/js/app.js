// WAX — wiring.
//
// Boot both chains, replay them through the indexer, then keep the panels
// pointed at that one state object. Nothing here computes a number twice.

import { bootstrapChain } from '../core/sim.js';
import { rebuild, applyTx, stateRoot, DEPTH } from '../core/indexer.js';
import { encode, OP } from '../core/codec.js';
import { units, short, hex } from '../core/util.js';
import { lattice, boot } from './fx.js';
import { createTerm } from './term.js';
import { registerCommands } from './commands.js';
import {
  renderBurns, renderLedger, renderState, renderTicker, renderRules,
  initAnatomy, initAttacks, initPipeline,
} from './ui.js';

const $ = (id) => document.getElementById(id);
const DEC = 6;

// ─────────────────────────────────────────────── background + theme

// a reload should land on the deck, not wherever the reader happened to be
if ('scrollRestoration' in history) history.scrollRestoration = 'manual';

try {
  const saved = localStorage.getItem('wax.theme');
  if (saved) document.documentElement.dataset.theme = saved;
} catch {}
lattice($('lattice'));

// ─────────────────────────────────────────────── cold start

const b = boot($('boot'), $('bootlog'));
$('bootlog').innerHTML =
  '<b class="bootart">' +
  '  ██     ██  █████  ██   ██\n' +
  '  ██     ██ ██   ██  ██ ██ \n' +
  '  ██  █  ██ ███████   ███  \n' +
  '  ██ ███ ██ ██   ██  ██ ██ \n' +
  '   ███ ███  ██   ██ ██   ██\n' +
  '</b>\n<u>  sealed assets on zcash · wax//1</u>\n\n';

await b.line('runtime', { result: navigator.hardwareConcurrency ? 'webcrypto + bigint ok' : 'ok' });
await b.line('core/codec.js', { result: '5 opcodes' });
await b.line('core/rules.js', { result: '14 rules' });
await b.line('core/indexer.js', { result: `depth ${DEPTH}` });

const chain = await bootstrapChain();
await b.line('solana chain', { result: `slot ${chain.slot.toLocaleString('en-US')} · ${chain.burns.length} burns` });
await b.line('zcash chain', { result: `height ${chain.height.toLocaleString('en-US')} · ${chain.txs.length} records` });

const state = await rebuild(chain.dataset());
state.height = chain.height;
await b.line('replaying both chains', { result: `${state.accepted} accepted · ${state.rejected} refused` });

const unclaimed0 = state.burned - state.sealed;
const holds = state.sealed - state.snuffed === state.supply && state.sealed + unclaimed0 === state.burned;
await b.line('invariant', { result: holds ? 'holds' : 'BROKEN', cls: holds ? 'i' : 'b' });

const root0 = await stateRoot(state);
await b.line('state root', { result: short(root0.root, 16, 12) });
await b.gap(180);
await b.line('ready', { result: '' });
await b.gap(420);
b.finish();

// ─────────────────────────────────────────────── app state

const app = {
  chain,
  state,
  root: root0,
  burnsMap: new Map(chain.burns.map((x) => [x.burnRef, x])),
  pending: [],
  reserved: new Set(),
  selected: null,
  paused: false,          // the live chains hold still while an attack plays out

  async recomputeRoot() {
    app.root = await stateRoot(app.state);
    return app.root;
  },

  noteBurn(burn) {
    app.burnsMap.set(burn.burnRef, burn);
    if (burn.rooted) app.state.burned += burn.amount;
    burn.fresh = true;
  },

  refresh() {
    app.state.height = Math.max(app.state.height, chain.height);
    renderBurns(app);
    renderLedger(app);
    renderState(app);
    renderRules(app);
  },
};

// ─────────────────────────────────────────────── console

const term = createTerm({
  out: $('term-out'), input: $('term-input'), form: $('term-form'),
  ghost: $('term-ghost'), drawer: $('drawer'), tab: $('drawer-tab'),
});
registerCommands(term, app);

term.html('<span class="t-gold">wax//1</span> <span class="t-dim">console. both chains replayed, ' +
  state.history.length + ' records offered, ' + state.rejected + ' refused.</span>');
term.html('<span class="t-dim">type <b>help</b>, or <b>forge list</b> to attack the minter key.</span>');

// ─────────────────────────────────────────────── first paint

app.refresh();
renderTicker(app);
initAnatomy(app);
initAttacks(app);
initPipeline();

// ─────────────────────────────────────────────── live chains

const rnd = () => chain.rng();

function reserve(op) { app.reserved.add(op); }
function freeOutpoints() {
  return [...app.state.seals.keys()].filter((op) => !app.reserved.has(op));
}

async function liveSeal() {
  const open = chain.burns.filter((x) => !app.state.claimed.has(x.burnRef) && !app.reserved.has('burn:' + x.burnRef));
  if (!open.length) return null;
  const burn = open[0];
  reserve('burn:' + burn.burnRef);
  return chain.sealFor(burn, { txOpts: { gap: 0, confirmations: 1, label: 'seal' } });
}

async function livePass() {
  const ops = freeOutpoints();
  if (!ops.length) return null;
  const op = ops[Math.floor(rnd() * ops.length)];
  const seal = app.state.seals.get(op);
  if (!seal || seal.amount < 1000n) return null;
  reserve(op);
  const [txid, vout] = op.split(':');
  const cut = seal.amount / BigInt(2 + Math.floor(rnd() * 4));
  const a = await chain.anchor(chain.pick(chain.wallets));
  const c = await chain.anchor(chain.pick(chain.wallets));
  return chain.mkTx(
    encode({ op: OP.PASS, amounts: [cut, seal.amount - cut] }),
    [{ ...a, vout: 0 }, { ...c, vout: 1 }],
    [{ txid, vout: Number(vout) }],
    { gap: 0, confirmations: 1, label: 'transfer' },
  );
}

async function liveSnuff() {
  const ops = freeOutpoints();
  const small = ops.filter((op) => app.state.seals.get(op).amount < 50_000_000000n);
  if (!small.length) return null;
  const op = small[Math.floor(rnd() * small.length)];
  reserve(op);
  const [txid, vout] = op.split(':');
  return chain.mkTx(encode({ op: OP.SNUFF }), [], [{ txid, vout: Number(vout) }],
    { gap: 0, confirmations: 1, label: 'destroyed' });
}

// solana moves fast
setInterval(() => {
  chain.slot += 1 + Math.floor(rnd() * 3);
  $('stat-sol').textContent = chain.slot.toLocaleString('en-US');
}, 480);

// zcash moves slowly, and records mature before they are counted
setInterval(async () => {
  if (app.paused) return;
  chain.height += 1;
  $('stat-zec').textContent = chain.height.toLocaleString('en-US');

  let changed = false;
  for (const tx of app.pending) tx.confirmations++;
  const matured = app.pending.filter((t) => t.confirmations >= DEPTH);
  if (matured.length) {
    app.pending = app.pending.filter((t) => t.confirmations < DEPTH);
    for (const tx of matured) {
      const v = await applyTx(app.state, tx, { burns: app.burnsMap, depth: DEPTH });
      if (v) v.flash = true;
      for (const s of tx.spends ?? []) app.reserved.delete(`${s.txid}:${s.vout}`);
    }
    await app.recomputeRoot();
    changed = true;
  }

  const open = chain.burns.filter((x) => !app.state.claimed.has(x.burnRef)).length;
  const roll = open > 5 ? 0.5 : rnd();
  if (roll < 0.18) {
    const burn = await chain.liveBurn();
    app.noteBurn(burn);
    changed = true;
  } else if (roll < 0.56) {
    const tx = await liveSeal();
    if (tx) { app.pending.push(tx); changed = true; }
  } else if (roll < 0.74) {
    const tx = await livePass();
    if (tx) { app.pending.push(tx); changed = true; }
  } else if (roll < 0.79) {
    const tx = await liveSnuff();
    if (tx) { app.pending.push(tx); changed = true; }
  }

  if (changed) app.refresh();
}, 2800);

setInterval(() => renderTicker(app), 30000);

setInterval(() => {
  $('stat-clock').textContent = new Date().toISOString().slice(11, 19);
}, 1000);
$('stat-zec').textContent = chain.height.toLocaleString('en-US');
$('stat-sol').textContent = chain.slot.toLocaleString('en-US');
$('stat-clock').textContent = new Date().toISOString().slice(11, 19);

// ─────────────────────────────────────────────── page controls

document.querySelectorAll('[data-scroll]').forEach((el) => {
  el.addEventListener('click', () => document.querySelector(el.dataset.scroll)?.scrollIntoView({ behavior: 'smooth' }));
});
document.querySelectorAll('[data-cmd]').forEach((el) => {
  el.addEventListener('click', async () => { term.open(); await term.run(el.dataset.cmd); });
});

$('state-root').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(app.root.root);
    $('state-root').classList.add('copied');
    setTimeout(() => $('state-root').classList.remove('copied'), 900);
  } catch {}
});

// expose for the curious — the same objects the page runs on
globalThis.wax = { app, chain, state: app.state, stateRoot, rebuild, encode, OP, hex, units };
