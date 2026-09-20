import { SolanaRpc, createBurnSource, getBurn, burnMemo } from '../src/solana.js';
import { burnRef } from '../src/hash.js';
import { hex, units, short } from '../src/util.js';

const rpc = new SolanaRpc();
console.log('health   ', await rpc.health());
const slot = await rpc.slot();
console.log('slot     ', slot.toLocaleString('en-US'));

// BONK — a mint with real burn traffic
const MINT = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const src = createBurnSource(rpc, { mint: MINT, concurrency: 3 });
console.log('scanning', MINT.slice(0, 12) + '…');
const t0 = Date.now();
const { stats } = await src.scan({ limit: 40, onBurn: (b) => {
  console.log(`  BURN ${short(b.signature, 10, 6)}  slot ${b.slot}  ${units(b.amount, b.decimals ?? 5)}  ref ${b.burnRef.slice(0, 16)}…`);
}});
console.log(`indexed ${src.byRef.size} burns from ${stats.fetched} txs in ${Date.now()-t0}ms` + (stats.warning ? ` — ${stats.warning}` : ''));
if (stats.errors.length) stats.errors.forEach(e=>console.log('  ! '+e));

// burn_ref must be a pure function of the signature
const [first] = [...src.byRef.values()];
if (first) {
  const again = hex((await burnRef(first.signature)).slice(0, 16));
  console.log('burn_ref deterministic:', again === first.burnRef);
  const lookup = await src.burn(first.burnRef);
  console.log('lookup by ref:', lookup?.signature === first.signature);
}
console.log('memo format:', burnMemo('a1b2c3d4e5f60718'));
