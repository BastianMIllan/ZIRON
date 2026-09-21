// Publishing a claim on somebody's behalf.
//
// The relay holds ZEC and pays the fee so a visitor never needs any. What it
// cannot do is take anything: the record names the recipient, so R16 refuses a
// claim crediting anyone else, and the relay has no way to write a different
// address into a burn that was signed on Solana before it ever reached us.
//
// So the trust here is narrow and worth stating plainly: we can refuse to
// publish, or go down. We cannot redirect a credit. The page shows the exact
// record bytes for anyone who would rather publish it themselves.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

import { encode, OP } from '../ash/src/envelope.js';
import { taddrToHash160 } from '../ash/src/taddr.js';
import { hex, unhex } from '../ash/src/util.js';
import { SolanaRpc, getBurn, readBurnMemo } from '../ash/src/solana.js';
import { TransparentKey, buildClaimTx, verifyTx, branchIdFromHex } from '../ash/src/zsign.js';
import { ZcashNode } from './zcash.js';

const ASSET_RE = /^[0-9a-f]{16}$/i;
const REF_RE = /^[0-9a-f]{32}$/i;
const SIG_RE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;

export class RelayError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

/**
 * The relay's coin, across restarts.
 *
 * One unspent output at a time. It is written to disk after every broadcast,
 * because losing track of the change means a stuck relay — recoverable — while
 * guessing at it means a double-spend, which is not.
 */
export class UtxoStore {
  constructor(path) {
    this.path = path;
    this.utxo = null;
  }

  async load(fallbackTxidVout = null) {
    try {
      this.utxo = JSON.parse(await readFile(this.path, 'utf8'));
      return this.utxo;
    } catch { /* nothing stored yet */ }
    if (fallbackTxidVout) {
      const [txid, vout] = String(fallbackTxidVout).split(':');
      if (/^[0-9a-f]{64}$/i.test(txid ?? '') && Number.isInteger(Number(vout))) {
        this.utxo = { txid: txid.toLowerCase(), vout: Number(vout), value: null, scriptPubKey: null };
      }
    }
    return this.utxo;
  }

  async save(utxo) {
    this.utxo = utxo;
    await mkdir(dirname(this.path), { recursive: true }).catch(() => {});
    await writeFile(this.path, JSON.stringify(utxo, null, 2)).catch(() => {});
    return utxo;
  }
}

export class ClaimRelay {
  constructor({ key, zcash, solana, store }) {
    this.key = key;
    this.zcash = zcash;
    this.solana = solana;
    this.store = store;
    this.busy = false;
  }

  static fromEnv(env = process.env, { storePath }) {
    if (!env.ZCASH_RELAY_WIF) return null;
    return new ClaimRelay({
      key: TransparentKey.fromWIF(env.ZCASH_RELAY_WIF),
      zcash: new ZcashNode(env.ZCASH_RPC ?? 'https://zcash-mainnet.gateway.tatum.io', { key: env.ZCASH_RPC_KEY ?? null }),
      solana: new SolanaRpc(env.SOLANA_RPC ?? 'https://solana-rpc.publicnode.com', { minIntervalMs: 250 }),
      store: new UtxoStore(storePath),
    });
  }

  get address() { return this.key.address; }

  /** Re-read the coin from the chain, so value and script come from consensus. */
  async coin(seed) {
    const held = this.store.utxo ?? await this.store.load(seed);
    if (!held) throw new RelayError('the relay has no funding output configured', 503);

    const tx = await this.zcash.transaction(held.txid);
    const out = tx?.vout?.[held.vout];
    if (!out) throw new RelayError(`the relay's funding output ${held.txid}:${held.vout} is gone`, 503);

    const addrs = out.scriptPubKey?.addresses ?? [];
    if (!addrs.includes(this.key.address)) throw new RelayError('the relay is pointed at a coin it does not own', 503);

    const mined = tx.in_active_chain === true || (tx.confirmations ?? 0) >= 1;
    if (!mined) throw new RelayError('the relay is waiting for its funding to be mined', 503);

    return {
      txid: held.txid,
      vout: held.vout,
      value: BigInt(out.valueZat ?? Math.round(Number(out.value) * 1e8)),
      scriptPubKey: out.scriptPubKey.hex,
    };
  }

  /**
   * Check the burn on Solana and return what it authorises.
   *
   * Everything the relay asserts about a claim comes from here, from the chain,
   * never from the caller. A request naming an address the burn did not name is
   * refused before a fee is spent, not after.
   */
  async authorise({ assetId, burnRef, address }) {
    if (!ASSET_RE.test(assetId)) throw new RelayError('asset_id must be 8 bytes of hex');
    if (!REF_RE.test(burnRef)) throw new RelayError('burn_ref must be 16 bytes of hex');

    let recipient;
    try {
      recipient = await taddrToHash160(address);
    } catch (e) {
      throw new RelayError(`that address is not usable: ${e.message}`);
    }
    return { assetId: assetId.toLowerCase(), burnRef: burnRef.toLowerCase(), address, recipient };
  }

  /** Confirm the Solana burn actually names this address and this asset. */
  async checkBurn({ signature, assetId, address }) {
    if (!SIG_RE.test(signature ?? '')) throw new RelayError('a Solana signature is required to check the burn');

    const burn = await getBurn(this.solana, signature);
    if (!burn) throw new RelayError('that Solana transaction contains no burn');
    if (!burn.ok) throw new RelayError('that Solana burn transaction failed');
    if (!burn.finalized) throw new RelayError('that burn is not finalized yet');

    const intent = readBurnMemo(burn.memos);
    if (!intent) throw new RelayError('that burn carries no ZIRON memo, so nothing authorises a claim on it');
    if (intent.assetId && intent.assetId !== assetId) {
      throw new RelayError(`that burn was made for asset ${intent.assetId}, not ${assetId}`);
    }
    if (!intent.address) throw new RelayError('that burn was made for a shielded claim, not a transparent one');
    if (intent.address !== address) {
      throw new RelayError(`that burn names ${intent.address}; the relay will not credit anyone else`);
    }
    return burn;
  }

  /**
   * Build, sign and broadcast the claim. One at a time: two claims racing for
   * the same coin produce a double-spend, and the second is simply rejected.
   */
  async publish({ assetId, burnRef, address, signature, seed }) {
    if (this.busy) throw new RelayError('the relay is publishing another claim; try again in a moment', 429);
    this.busy = true;
    try {
      const want = await this.authorise({ assetId, burnRef, address });
      const burn = await this.checkBurn({ signature, assetId: want.assetId, address });

      // The burn_ref the caller sent must be the one this signature produces.
      if (burn.burnRef !== want.burnRef) {
        throw new RelayError(`that signature hashes to ${burn.burnRef}, not ${want.burnRef}`);
      }

      const utxo = await this.coin(seed);
      const { tip, chain, branchId } = await this.zcash.chain();

      const record = encode({
        op: OP.CLAIM_T,
        assetId: unhex(want.assetId),
        burnRef: unhex(want.burnRef),
        recipient: want.recipient,
      });

      const built = buildClaimTx({
        key: this.key,
        utxos: [utxo],
        payload: record,
        branchId: branchIdFromHex(branchId),
        expiryHeight: tip + 20,
      });

      if (!verifyTx(built.tx, built.scriptSigs, [this.key.publicKey])) {
        throw new RelayError('the relay built a transaction that fails its own signature check', 500);
      }

      const res = await this.zcash.send(built.hex);

      // Advance our coin only after the network has it.
      if (built.change > 0n) {
        await this.store.save({
          txid: built.txid,
          vout: built.tx.outputs.length - 1,
          value: String(built.change),
          scriptPubKey: hex(this.key.scriptPubKey),
        });
      } else {
        await this.store.save(null);
      }

      return {
        ok: true,
        txid: res.txid ?? built.txid,
        already: Boolean(res.already),
        record: hex(record),
        fee: String(built.fee),
        remaining: String(built.change),
        chain,
        explorer: `https://blockchair.com/zcash/transaction/${res.txid ?? built.txid}`,
      };
    } finally {
      this.busy = false;
    }
  }
}
