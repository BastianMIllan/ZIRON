// WAX — console commands.
//
// Each one reads the live indexer state. `rebuild` is the important one: it
// throws the state away and replays both chains from zero, then compares.

import { decode, encode, OP, OP_NAME } from '../core/codec.js';
import { RULES, ruleOf } from '../core/rules.js';
import { rebuild, stateRoot, prove, verifyProof, leafFor } from '../core/indexer.js';
import { units, short, hex, unhex } from '../core/util.js';
import { H, TAG } from '../core/hash.js';
import { ATTACKS, runAttack, selectRecord, showRecord } from './ui.js';

const DEC = 6, SYM = 'MEME';
const amt = (v) => units(v, DEC);
const pad = (s, n) => String(s).padEnd(n, ' ');
const rpad = (s, n) => String(s).padStart(n, ' ');
const g = (s) => `<span class="t-gold">${s}</span>`;
const d = (s) => `<span class="t-dim">${s}</span>`;

export function registerCommands(term, app) {
  const reg = (name, desc, usage, run) => term.register(name, { desc, usage, run });

  // ───────────────────────────────────────────────── help / man

  reg('help', 'this list', 'help', () => {
    term.head('commands');
    for (const [name, spec] of term.list()) {
      term.html(`  ${g(pad(name, 10))} ${d(spec.desc)}`);
    }
    term.html(d('\n  tab completes · ↑ recalls · ctrl-l clears · ` toggles this console'));
  });

  reg('man', 'explain a rule or an opcode', 'man R6 | man seal | man privacy', (args) => {
    const key = (args[0] ?? '').toUpperCase();
    if (RULES[key]) {
      const r = RULES[key];
      term.head(`${r.code} ${r.name}`);
      term.print(`  ${r.short}`);
      term.html(`  ${d(r.why)}`);
      const hits = app.state.history.filter((h) => h.rule === key);
      term.html(d(`  fired ${hits.length} time(s) in this ledger`));
      for (const h of hits.slice(-3)) term.html(d(`    ${short(h.txid, 10, 6)} @ ${h.height} — ${h.detail}`));
      return;
    }
    const topic = (args[0] ?? '').toLowerCase();
    const TOPICS = {
      seal: 'SEAL (0x01) mints against a rooted Solana burn. burn_ref(16) slot(6) amount(compactsize). The anchor is output 0 and must pay the key the burner named inside the burn transaction.',
      pass: 'PASS (0x02) moves value. n_out(1) then one CompactSize amount per output. Inputs are whatever live seals the transaction spends, so they cost zero envelope bytes. Sum of outputs must equal sum of inputs.',
      snuff: 'SNUFF (0x03) destroys every seal the transaction spends. Six bytes, no body. Supply goes down and never comes back.',
      root: 'ROOT (0x04) publishes a checkpoint: height, live count, and a Merkle root over the live seals sorted by outpoint. Anyone can publish one; wrong ones are ignored, not fought over.',
      param: 'PARAM (0x05) binds the ledger to one Solana mint, with decimals, symbol and policy bits. Another mint is another ledger.',
      anchor: 'The anchor is an ordinary transparent output holding a one-time key. It is the seal in the single-use-seal sense: consensus lets it be spent exactly once, so double-spending is not something an indexer has to arbitrate.',
      privacy: 'Private in v1: which person holds which seal. Every anchor is a fresh one-time key, so there is no address to cluster. Public in v1: amounts and the transfer graph. v2 replaces plaintext amounts with Pedersen commitments and range proofs.',
      memo: 'The opening — amount, blinding, next key — travels to the recipient in a 512-byte encrypted Orchard memo. That rail exists on Zcash mainnet today; it is the one piece of infrastructure nobody else in this design space has.',
      burn: 'A burn is a burnChecked instruction on the registered mint, in a transaction that also carries a memo naming the recipient key. Rooted, then referenced by H(WAX1/burn, signature)[0..16].',
    };
    if (TOPICS[topic]) { term.head(topic); term.print('  ' + TOPICS[topic]); return; }
    term.html(`${d('topics:')} ${Object.keys(TOPICS).join(' ')} ${d('· rules:')} R1…R14`);
  });

  // ───────────────────────────────────────────────── state

  reg('supply', 'the arithmetic, in full', 'supply', () => {
    const s = app.state;
    const unclaimed = s.burned - s.sealed;
    term.head('supply');
    term.html(`  burned on solana   ${g(rpad(amt(s.burned), 20))} ${d(SYM)}`);
    term.html(`  sealed on zcash    ${rpad(amt(s.sealed), 20)} ${d(SYM)}`);
    term.html(`  destroyed          ${rpad(amt(s.snuffed), 20)} ${d(SYM)}`);
    term.html(`  unclaimed          ${rpad(amt(unclaimed), 20)} ${d(SYM)}`);
    term.html(`  live supply        ${g(rpad(amt(s.supply), 20))} ${d(SYM)}  across ${s.seals.size} seals`);
    const ok = s.sealed - s.snuffed === s.supply && s.sealed + unclaimed === s.burned;
    term.html(ok
      ? `  <span class="t-ok">invariant holds</span>  ${d('sealed − destroyed = supply,  sealed + unclaimed = burned')}`
      : `  <span class="t-err">invariant broken</span>`);
  });

  reg('root', 'the state root and what it covers', 'root', async () => {
    const r = await stateRoot(app.state);
    term.head('state root');
    term.html(`  ${g(r.root)}`);
    term.html(`  ${d('merkle')} ${r.merkle}`);
    term.html(`  ${d(`over ${r.leaves} live seals at height ${app.state.height.toLocaleString('en-US')}`)}`);
  });

  reg('rebuild', 'throw the state away and replay both chains', 'rebuild', async () => {
    term.print('replaying from zero…');
    const before = await stateRoot(app.state);
    const t0 = performance.now();
    const fresh = await rebuild(app.chain.dataset());
    const after = await stateRoot(fresh);
    const ms = (performance.now() - t0).toFixed(1);
    term.html(`  ${d('records')}  ${fresh.history.length} offered · ${fresh.accepted} accepted · ${fresh.rejected} refused`);
    term.html(`  ${d('supply ')}  ${amt(fresh.supply)} ${SYM} across ${fresh.seals.size} seals`);
    term.html(`  ${d('root   ')}  ${after.root}`);
    term.html(`  ${d('live   ')}  ${before.root}`);
    if (after.root === before.root && fresh.supply === app.state.supply) {
      term.html(`  <span class="t-ok">match</span> ${d(`— independent replay agrees, ${ms} ms`)}`);
    } else {
      term.html(`  <span class="t-err">mismatch</span> ${d('— records held below depth are not counted yet; run again after they mature')}`);
    }
  });

  // ───────────────────────────────────────────────── listings

  reg('burns', 'recent solana burns', 'burns [n]', (a) => {
    const n = Number(a[0] ?? 12);
    term.head(`burns · ${app.chain.burns.length} total`);
    for (const b of [...app.chain.burns].reverse().slice(0, n)) {
      const claimed = app.state.claimed.has(b.burnRef);
      term.html(`  ${d(rpad(b.slot.toLocaleString('en-US'), 13))}  ${g(rpad(amt(b.amount), 16))}  ${d(short(b.sig, 8, 6))}  ${claimed ? d('sealed') : '<span class="t-ok">open</span>'}`);
    }
  });

  reg('seals', 'live seals, largest first', 'seals [n]', (a) => {
    const n = Number(a[0] ?? 12);
    const list = [...app.state.seals.values()].sort((x, y) => (y.amount > x.amount ? 1 : -1));
    term.head(`live seals · ${list.length}`);
    for (const s of list.slice(0, n)) {
      term.html(`  ${g(s.id)}  ${rpad(amt(s.amount), 16)}  ${d(s.addr)}`);
    }
  });

  reg('ledger', 'recent records', 'ledger [n]', (a) => {
    const n = Number(a[0] ?? 14);
    term.head('ledger');
    for (const e of [...app.state.history].reverse().slice(0, n)) {
      const verdict = e.ok ? '<span class="t-ok">ok      </span>' : `<span class="t-err">${pad(e.rule, 8)}</span>`;
      term.html(`  ${d(rpad(e.height.toLocaleString('en-US'), 10))}  ${pad((e.name ?? '???').toLowerCase(), 6)} ${verdict} ${d(short(e.txid, 8, 6))}  ${d(e.effect ?? e.detail ?? '')}`);
    }
  });

  reg('rules', 'the whole rule table', 'rules', () => {
    term.head('rules');
    for (const r of Object.values(RULES)) {
      const hits = app.state.history.filter((h) => h.rule === r.code).length;
      term.html(`  ${g(pad(r.code, 5))} ${pad(r.name, 10)} ${d(r.short)} ${hits ? `<span class="t-err">×${hits}</span>` : ''}`);
    }
  });

  // ───────────────────────────────────────────────── inspection

  reg('inspect', 'open a record in the anatomy panel', 'inspect <txid prefix>', (a) => {
    const q = (a[0] ?? '').toLowerCase();
    if (!q) return term.print('inspect <txid prefix>', 't-err');
    const idx = app.state.history.findIndex((e) => e.txid.startsWith(q));
    if (idx < 0) return term.print('no record with that prefix', 't-err');
    selectRecord(app, idx);
    const e = app.state.history[idx];
    term.html(`  ${g(short(e.txid, 10, 8))}  ${e.name} @ ${e.height}  ${e.ok ? '<span class="t-ok">accepted</span>' : `<span class="t-err">refused ${e.rule}</span>`}`);
    term.html(`  ${d(hex(e.raw ?? new Uint8Array()))}`);
  });

  reg('decode', 'decode envelope hex', 'decode 574158310101…', (a) => {
    const raw = (a.join('') || '').trim();
    if (!raw) return term.print('decode <hex>', 't-err');
    let bytes;
    try { bytes = unhex(raw); } catch { return term.print('not hex', 't-err'); }
    const dec = decode(bytes);
    if (!dec.ok) {
      const r = ruleOf(dec.rule);
      term.html(`  <span class="t-err">refused ${dec.rule} ${r.name}</span> ${d(dec.detail)}`);
      return;
    }
    term.head(`${dec.name} · ${bytes.length} bytes`);
    for (const [name, [s, e]] of Object.entries(dec.span)) {
      term.html(`  ${d('0x' + s.toString(16).padStart(2, '0'))} ${pad(name, 12)} ${g(hex(bytes.subarray(s, e)))}`);
    }
    showRecord(app, bytes, { note: 'decoded from console input' });
  });

  reg('encode', 'build an envelope', 'encode seal 1000 | encode pass 250 750', (a) => {
    const op = (a[0] ?? 'seal').toLowerCase();
    const nums = a.slice(1).map((x) => BigInt(Math.round(Number(x) * 10 ** DEC)));
    let bytes;
    if (op === 'seal') {
      const burn = app.chain.burns[app.chain.burns.length - 1];
      bytes = encode({ op: OP.SEAL, burnRef: unhex(burn.burnRef), slot: burn.slot, amount: nums[0] ?? 1000000n });
    } else if (op === 'pass') {
      bytes = encode({ op: OP.PASS, amounts: nums.length ? nums : [1000000n, 2000000n] });
    } else if (op === 'snuff') {
      bytes = encode({ op: OP.SNUFF });
    } else return term.print('encode seal|pass|snuff …', 't-err');
    term.html(`  ${g(hex(bytes))}  ${d(bytes.length + ' bytes')}`);
    showRecord(app, bytes, { note: 'built from console input' });
  });

  reg('prove', 'prove a seal against the checkpoint', 'prove [seal id]', async (a) => {
    const list = [...app.state.seals.entries()];
    const found = a[0]
      ? list.find(([, s]) => s.id.startsWith(a[0].toLowerCase()))
      : list.sort((x, y) => (y[1].amount > x[1].amount ? 1 : -1))[0];
    if (!found) return term.print('no such seal', 't-err');
    const [op, seal] = found;
    const r = await stateRoot(app.state);
    const p = await prove(app.state, op);
    const leaf = await leafFor(app.state, op);
    const ok = await verifyProof(leaf, p, r.merkle);
    term.head(`inclusion proof · seal ${seal.id}`);
    term.html(`  ${d('amount ')} ${amt(seal.amount)} ${SYM}`);
    term.html(`  ${d('leaf   ')} ${hex(leaf)}`);
    for (const step of p.path) term.html(`  ${d('  ' + step.side + '    ')} ${d(step.hash)}`);
    term.html(`  ${d('merkle ')} ${r.merkle}`);
    term.html(ok
      ? `  <span class="t-ok">verified</span> ${d(`— ${p.path.length} hashes for one seal out of ${p.of}. A wallet syncs from a checkpoint, not from genesis.`)}`
      : `  <span class="t-err">failed</span>`);
  });

  reg('scan', 'find seals belonging to a scan key', 'scan [wallet]', async (a) => {
    const label = (a[0] ?? 'you').toLowerCase();
    const w = app.chain.wallets.find((x) => x.label === label);
    if (!w) return term.html(`${d('wallets:')} ${app.chain.wallets.map((x) => x.label).join(' ')}`);
    term.print(`scanning ${app.chain.epks.length} ephemeral keys against ${label}…`);
    const mine = new Set();
    for (const epk of app.chain.epks) {
      const k = await H(TAG.ONETIME, unhex(w.scan), unhex(epk));
      mine.add(hex(k.slice(0, 20)));
    }
    const hits = [...app.state.seals.values()].filter((s) => mine.has(s.keyhash));
    const total = hits.reduce((x, s) => x + s.amount, 0n);
    term.head(`${label} · ${hits.length} seals`);
    for (const s of hits) term.html(`  ${g(s.id)}  ${rpad(amt(s.amount), 16)}  ${d(s.addr)}`);
    term.html(`  ${d('total')} ${g(amt(total))} ${d(SYM)}`);
    term.html(d('  every anchor is a fresh one-time key. Nobody without this scan key can tell these outputs apart from noise.'));
  });

  // ───────────────────────────────────────────────── attacks

  reg('forge', 'publish a forged record', 'forge <name> | forge list', async (a) => {
    const id = (a[0] ?? '').toLowerCase();
    if (!id || id === 'list') {
      term.head('attacks');
      for (const atk of ATTACKS) term.html(`  ${g(pad(atk.id, 10))} ${pad(atk.rule, 4)} ${d(atk.desc)}`);
      return;
    }
    const atk = ATTACKS.find((x) => x.id === id);
    if (!atk) return term.print('no such attack — try `forge list`', 't-err');
    document.getElementById('forgery').scrollIntoView({ behavior: 'smooth' });
    const v = await runAttack(app, atk, document.querySelectorAll('.atk')[ATTACKS.indexOf(atk)]);
    term.html(v.ok
      ? `  <span class="t-err">accepted — the rule table has a hole</span>`
      : `  <span class="t-ok">refused ${v.rule}</span> ${d(v.detail)}`);
  });

  // ───────────────────────────────────────────────── misc

  reg('spec', 'the short specification', 'spec', () => {
    term.head('opcodes');
    term.html(`  ${g('0x01')} SEAL   ${d('mint against a rooted solana burn')}`);
    term.html(`  ${g('0x02')} PASS   ${d('move value, m → n')}`);
    term.html(`  ${g('0x03')} SNUFF  ${d('destroy every seal this transaction spends')}`);
    term.html(`  ${g('0x04')} ROOT   ${d('publish a checkpoint')}`);
    term.html(`  ${g('0x05')} PARAM  ${d('bind the ledger to one solana mint')}`);
    term.head('invariants');
    term.html(`  ${g('sealed − destroyed = supply')}`);
    term.html(`  ${g('sealed + unclaimed = burned')}`);
    term.html(`  ${g('supply ≤ burned')} ${d('at every height')}`);
    term.html(d('  full text in SPEC.md · `man privacy` for what v1 does and does not hide'));
  });

  reg('status', 'what is real here', 'status', () => {
    term.head('status');
    term.print('  no mainnet deployment. the chains on this page are generated from a fixed');
    term.print('  seed in core/sim.js. the codec, the fourteen rules, the indexer, the merkle');
    term.print('  checkpoint and the inclusion proofs are the real implementation — the same');
    term.print('  modules node/wax.js imports.');
    term.html(d('  run `npm run rebuild` and compare its state root with `root` here.'));
  });

  reg('whoami', 'the wallet this page holds', 'whoami', async () => {
    const w = app.chain.wallets[0];
    term.head('you');
    term.html(`  ${d('scan key  ')} ${g(short(w.scan, 12, 10))}`);
    term.html(`  ${d('address   ')} ${w.spk}`);
    term.html(d('  a single static string you can publish. Every seal sent to it lands on a'));
    term.html(d('  different one-time key, and only this scan key can find them. `scan you`'));
  });

  reg('theme', 'gold | phosphor | ice | amber', 'theme phosphor', (a) => {
    const t = (a[0] ?? '').toLowerCase();
    const all = ['gold', 'phosphor', 'ice', 'amber'];
    if (!all.includes(t)) return term.html(`${d('themes:')} ${all.join(' ')}`);
    document.documentElement.dataset.theme = t;
    try { localStorage.setItem('wax.theme', t); } catch {}
    term.print(`phosphor set to ${t}`, 't-ok');
  });

  reg('open', 'jump to a section', 'open rules', (a) => {
    const id = (a[0] ?? 'top').toLowerCase();
    const el = document.getElementById(id);
    if (!el) return term.html(`${d('sections:')} top mechanism anatomy rules forgery diff spec`);
    el.scrollIntoView({ behavior: 'smooth' });
  });

  reg('clear', 'clear the console', 'clear', () => term.clear());

  reg('about', 'what this is', 'about', () => {
    term.head('wax//1');
    term.print('  sealed assets on zcash. a burn on solana becomes a live transparent output');
    term.print('  on zcash held by a one-time key, carrying a 37-byte record that cites the');
    term.print('  destruction it came from. transfers spend that output, so uniqueness is');
    term.print('  consensus rather than convention.');
    term.html(d('  `spec` · `status` · `man privacy` · `forge list`'));
  });
}
