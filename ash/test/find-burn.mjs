import { SolanaRpc, parseBurn } from '../src/solana.js';
import { units, short } from '../src/util.js';

const ENDPOINTS = ['https://solana-rpc.publicnode.com', 'https://api.mainnet-beta.solana.com'];
const MINT = process.argv[2] ?? 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';

for (const url of ENDPOINTS) {
  try {
    const rpc = new SolanaRpc(url, { minIntervalMs: 90 });
    await rpc.health();
    const sigs = await rpc.signaturesFor(MINT, { limit: 60 });
    console.log(`${url} -> ${sigs.length} signatures`);
    let found = 0, read = 0;
    for (const s of sigs) {
      if (s.err) continue;
      let tx;
      try { tx = await rpc.transaction(s.signature); read++; } catch (e) { continue; }
      const burn = await parseBurn(tx, s.signature);
      if (burn) {
        found++;
        console.log(`  BURN  ${short(burn.signature,10,6)}  slot ${burn.slot}  ${units(burn.amount, burn.decimals ?? 5)} tokens`);
        console.log(`        mint ${short(burn.mintB58,10,6)}  burn_ref ${burn.burnRef}`);
        console.log(`        finalized=${burn.finalized} ok=${burn.ok} memos=${burn.memos.length}`);
        if (found >= 3) break;
      }
    }
    console.log(`read ${read} transactions, found ${found} burns`);
    if (found) process.exit(0);
  } catch (e) { console.log(`${url} -> ${e.message}`); }
}
