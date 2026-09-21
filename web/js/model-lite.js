// Record building for the pad, without the simulator.
//
// The pad never constructs a chain — it reads the registry and, when someone
// wants to launch, encodes the one record they must publish. Pulling in the
// simulator here would ship a fixture generator to a page whose whole point is
// that it shows real data.

import { encode, OP } from '../../ash/src/envelope.js';
import { unhex, unb58, b58 } from '../../ash/src/util.js';

/** Decode a Solana mint written as base58 or as 32 bytes of hex. */
export function parseMint(input) {
  const text = String(input ?? '').trim();
  if (!text) throw new Error('Enter a Solana mint address');
  let bytes;
  try {
    bytes = /^[0-9a-fA-F]{64}$/.test(text) ? unhex(text) : unb58(text);
  } catch {
    throw new Error('Not a base58 address or 32 bytes of hex');
  }
  if (bytes.length !== 32) throw new Error(`That decodes to ${bytes.length} bytes; a mint is 32`);
  return bytes;
}

/**
 * The GENESIS record that registers an asset — the exact bytes to publish in
 * one OP_RETURN output. The asset_id is H(ASH1/asset, genesis_txid), so it is
 * not knowable until that transaction is mined.
 */
export function buildGenesis({ mint, symbol = '', decimals = 6, rateNum = 1, rateDen = 1, sealed = false }) {
  const bytes = parseMint(mint);
  const sym = String(symbol ?? '').trim().toUpperCase();
  if (sym.length > 8) throw new Error('A ticker is at most 8 characters');
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) throw new Error('Decimals must be 0 to 18');
  if (!Number.isInteger(rateNum) || !Number.isInteger(rateDen) || rateNum <= 0 || rateDen <= 0) {
    throw new Error('The rate must be two positive whole numbers');
  }
  return {
    record: encode({ op: OP.GENESIS, mint: bytes, decimals, rateNum, rateDen, flags: sealed ? 1 : 0, symbol: sym }),
    mint: [...bytes].map(b => b.toString(16).padStart(2, '0')).join(''),
    mintB58: b58(bytes),
    symbol: sym, decimals, rateNum, rateDen, sealed,
  };
}
