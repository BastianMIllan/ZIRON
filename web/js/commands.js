import { decode, OP } from '../../ash/src/envelope.js';
import { RULE_LIST, ruleOf } from '../../ash/src/rules.js';
import { hex, unhex, units, short } from '../../ash/src/util.js';
import { publicSupply, verifyHolder, claimProof, sampleRecord, ATTACKS } from './model.js';
import { showRecord, selectRecord, runAttack } from './ui.js';
import { protocolText } from './brand.js';

export function registerCommands(term, app) {
  const reg = (name, desc, usage, run) => term.register(name, { desc, usage, run });
  reg('help', 'List commands', 'help', () => {
    term.head('$ZIRON//1');
    for (const [name, s] of term.list()) term.print(name.padEnd(12) + s.desc);
  });
  reg('supply', 'Public issuance accounting', 'supply', () => {
    const s = publicSupply(app);
    term.head('Public issuance / ' + app.chain.asset.symbol);
    term.print('Burned on Solana: ' + units(s.totalBurned));
    term.print('Matched burns:    ' + units(s.burned));
    term.print('Issued on Zcash:  ' + units(s.issued));
    term.print('Unclaimed burns:  ' + units(s.unclaimed));
    term.print('Accepted claims:  ' + s.claims);
    term.print('Genesis rate:     ' + app.chain.asset.rateNum + ':' + app.chain.asset.rateDen);
    term.print('Issuance invariant: ' + (s.holds ? 'HOLDS' : 'BROKEN'), s.holds ? 't-ok' : 't-err');
    term.print('Holder balances, current circulating supply and destroyed carriers are not observable in the public ledger.', 't-dim');
  });
  reg('root', 'Claim-ledger checkpoint', 'root', () => {
    term.print(app.root.root, 't-gold');
    term.print(app.root.leaves + ' claims in chain order; not a root over live notes.');
  });
  reg('rebuild', 'Replay public records through $ZIRON', 'rebuild', async () => {
    const before = app.root.root;
    await app.action('rebuild');
    term.print(app.root.root);
    term.print(before === app.root.root ? 'Deterministic replay: root agrees.' : 'Root changed.', before === app.root.root ? 't-ok' : 't-err');
  });
  reg('burn', 'Simulate a Solana burn', 'burn', async () => { await app.action('burn'); term.print('Simulated burn added. Nothing broadcast.', 't-ok'); });
  reg('claim', 'Claim the next demo burn', 'claim', async () => { await app.action('claim'); term.print('Simulated CLAIM indexed at confirmation depth 24.', 't-ok'); });
  reg('burns', 'List public Solana burns', 'burns', () => {
    for (const b of app.chain.burns.values()) term.print(short(b.burnRef) + ' / ' + units(b.amount) + ' / ' + (app.state.claims.has(b.burnRef) ? 'claimed' : 'open'));
  });
  reg('claims', 'List accepted public claims', 'claims', () => {
    for (const c of app.state.order) term.print(c.burnRef + ' / ' + units(c.entitled) + ' / ' + short(c.cmx));
  });
  reg('ledger', 'List public records only', 'ledger', () => {
    for (const e of app.state.history) term.print(e.height + ' / ' + e.name + ' / ' + short(e.txid) + ' / ' + (e.ok ? e.effect : e.rule));
  });
  reg('verify', 'Verify a demo holder lineage', 'verify [a|b]', async (args) => {
    if (args[0] && !['a', 'b'].includes(args[0].toLowerCase())) throw new Error('Use verify a or verify b');
    const r = await verifyHolder(app, args[0]?.toLowerCase() === 'b' ? 1 : 0);
    term.head(r.holder.label + ' / private demo view');
    term.print((r.ok ? 'VERIFIED' : 'REFUSED ' + r.rule) + ' / ' + units(r.heldAmount) + ' ZIRON / ' + r.hops.length + ' hops', r.ok ? 't-ok' : 't-err');
    for (const h of r.hops) term.print(h.kind + ' / ' + short(h.txid) + ' / ' + units(h.amount));
    term.print('Simulated Ironwood primitives. These are fixture notes, not a connected wallet.', 't-dim');
  });
  reg('prove', 'Verify inclusion of a public claim', 'prove [burn_ref prefix]', async args => {
    const r = await claimProof(app, args[0] ?? '');
    term.print(r.claim.burnRef);
    for (const step of r.proof.path) term.print(step.side + ' ' + step.hash);
    term.print((r.ok ? 'VERIFIED' : 'FAILED') + ' / ' + r.proof.path.length + ' hashes / ' + r.proof.of + ' claims', r.ok ? 't-ok' : 't-err');
  });
  reg('inspect', 'Inspect public record bytes', 'inspect <txid prefix>', args => {
    if (!args[0]) throw new Error('inspect <txid prefix>');
    const i = app.state.history.findIndex(e => e.txid.startsWith(args[0].toLowerCase()));
    if (i < 0) throw new Error('No matching public record');
    selectRecord(app, i);
    term.print(app.state.history[i].txid);
  });
  reg('decode', 'Decode a $ZIRON public record', 'decode <hex>', args => {
    const input = args.join('');
    if (!/^(?:[a-f0-9]{2})+$/i.test(input)) throw new Error('Expected complete hexadecimal bytes');
    const bytes = unhex(input);
    const result = decode(bytes);
    term.print(result.ok ? result.name + ' / ' + bytes.length + ' bytes' : result.rule + ': ' + protocolText(result.detail), result.ok ? 't-ok' : 't-err');
    showRecord(app, bytes, 'Decoded from terminal input.');
  });
  reg('encode', 'Encode a $ZIRON sample record', 'encode genesis|claim|pass|checkpoint', args => {
    const bytes = sampleRecord(app, (args[0] ?? 'claim').toUpperCase());
    term.print(hex(bytes), 't-gold');
    term.print(bytes.length + ' bytes / sample only, not broadcast');
    showRecord(app, bytes, 'Encoded using the shared protocol codec.');
  });
  reg('rules', 'The fifteen $ZIRON rules', 'rules', () => {
    for (const r of RULE_LIST) term.print(r.code.padEnd(4) + r.name.padEnd(12) + protocolText(r.short));
  });
  reg('man', 'Explain a rule or privacy boundary', 'man R6|privacy', args => {
    if (args[0]?.toLowerCase() === 'privacy') {
      term.print('Public: burns, claims, total issuance and split commitments.');
      term.print('Private: holders, circulating note amounts and whole transfers.');
      term.print('Recipients learn spent viewing keys along their own lineage. Simulated encryption here; no mainnet deployment.');
      return;
    }
    const rule = ruleOf((args[0] ?? 'R1').toUpperCase());
    term.head(rule.code + ' / ' + rule.name);
    term.print(rule.why || 'Unknown rule.');
  });
  reg('forge', 'Run an isolated attack scenario', 'forge list|<attack>', async args => {
    if (!args[0] || args[0] === 'list') {
      for (const a of ATTACKS) term.print(a.id.padEnd(12) + a.rule + ' / ' + a.desc);
      return;
    }
    const r = await runAttack(app, args[0].toLowerCase());
    term.print('Public: ' + (r.publicVerdict ? r.publicVerdict.ok ? r.publicVerdict.effect : 'REFUSED ' + r.publicVerdict.rule : 'no record'));
    term.print('Holder: ' + (r.privateVerdict.ok ? 'VERIFIED' : 'REFUSED ' + r.privateVerdict.rule));
    term.print('Issued: ' + units(r.issuedBefore) + ' -> ' + units(r.issuedAfter));
  });
  reg('spec', 'Public record types', 'spec', () => {
    for (const [name, op] of Object.entries(OP)) term.print('0x' + op.toString(16).padStart(2, '0') + ' / ' + name + ' / ' + sampleRecord(app, name).length + ' B');
    term.print('Whole transfer: no public record. Split: PASS commitment. Private carrier: 512-byte memo, up to 8 outputs.');
  });
  reg('status', 'Implementation status', 'status', () => {
    term.print('$ZIRON//1 / no mainnet deployment');
    term.print('Shared codec, indexer, verifier, memo format and rule table.');
    term.print('Ironwood cryptography and both chains on this page are simulated.');
    term.print('Live Solana reading exists in the CLI only; the page never connects to a wallet or broadcasts.');
  });
  reg('theme', 'Set gold, phosphor, ice or amber', 'theme <name>', args => {
    if (!['gold', 'phosphor', 'ice', 'amber'].includes(args[0])) throw new Error('theme gold|phosphor|ice|amber');
    document.documentElement.dataset.theme = args[0];
    try { localStorage.setItem('ziron.theme', args[0]); } catch {}
    term.print('Theme: ' + args[0]);
  });
  reg('open', 'Jump to a section', 'open ledger|holder|mechanism|anatomy|rules|forgery|spec', args => {
    const allowed = ['top', 'ledger', 'holder', 'mechanism', 'anatomy', 'rules', 'forgery', 'spec'];
    if (!allowed.includes(args[0])) throw new Error(allowed.join(' / '));
    document.getElementById(args[0]).scrollIntoView({ behavior: 'smooth' });
  });
  reg('clear', 'Clear console output', 'clear', () => term.clear());
  reg('about', 'About $ZIRON', 'about', () => {
    term.print('Burn on Solana. Hold a shielded note on Zcash. Public issuance, client-side lineage verification.');
  });
}
