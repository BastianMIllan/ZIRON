import { SolanaRpc } from '../src/solana.js';
const rpc = new SolanaRpc();
const MINT = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const sigs = await rpc.signaturesFor(MINT, { limit: 12 });
console.log('signatures:', sigs.length);
const types = new Map();
for (const s of sigs.slice(0, 6)) {
  if (s.err) { console.log('  (failed tx skipped)'); continue; }
  const tx = await rpc.transaction(s.signature);
  const top = tx?.transaction?.message?.instructions ?? [];
  const inner = (tx?.meta?.innerInstructions ?? []).flatMap(x => x.instructions ?? []);
  for (const ix of [...top, ...inner]) {
    const key = `${ix.program ?? '?'} / ${ix.programId ?? '?'} / ${ix.parsed?.type ?? (ix.parsed ? 'raw-parsed' : 'unparsed')}`;
    types.set(key, (types.get(key) ?? 0) + 1);
  }
}
for (const [k, n] of [...types.entries()].sort((a,b)=>b[1]-a[1])) console.log(`  ${n}x  ${k}`);
