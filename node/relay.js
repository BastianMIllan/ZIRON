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
import { assetId as assetIdOf } from '../ash/src/hash.js';
import { taddrToHash160 } from '../ash/src/taddr.js';
import { hex, unhex, unb58 } from '../ash/src/util.js';
import { SolanaRpc, getBurn, readBurnMemo } from '../ash/src/solana.js';
import { TransparentKey, buildClaimTx, verifyTx, branchIdFromHex } from '../ash/src/zsign.js';
import { ZcashNode } from './zcash.js';
import { AssetLog } from './ledger.js';
import { holdRelayLock } from './data.js';

/**
 * Records this relay has published.
 *
 * The indexer would otherwise have to find them by walking blocks, which on a
 * rate-limited node costs a call per block and takes minutes. We know exactly
 * where we put them, so we write it down and the indexer fetches them
 * directly. It still reads the transaction back off the chain and parses the
 * record out of it — this is a shortcut to the right block, not a substitute
 * for verifying what is in it.
 */
export class PublishedLog {
  constructor(path) {
    this.path = path;
  }

  async all() {
    try {
      return JSON.parse(await readFile(this.path, 'utf8'));
    } catch {
      return [];
    }
  }

  /** Has a GENESIS already been published for this mint? */
  async genesisFor(mint) {
    return (await this.all()).find((r) => r.kind === 'genesis' && r.mint === mint) ?? null;
  }

  /** Drop a record whose transaction never made it onto the chain. */
  async forget(txid) {
    const rows = (await this.all()).filter((r) => r.txid !== txid);
    await mkdir(dirname(this.path), { recursive: true }).catch(() => {});
    await writeFile(this.path, JSON.stringify(rows, null, 2)).catch(() => {});
    return rows;
  }

  async add(txid, kind, extra = {}) {
    const rows = await this.all();
    if (rows.some((r) => r.txid === txid)) return rows;
    rows.push({ txid, kind, ...extra, at: new Date().toISOString() });
    await mkdir(dirname(this.path), { recursive: true }).catch(() => {});
    await writeFile(this.path, JSON.stringify(rows, null, 2)).catch(() => {});
    return rows;
  }
}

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
  constructor({ key, zcash, solana, store, published = null, assets = null }) {
    this.key = key;
    this.zcash = zcash;
    this.solana = solana;
    this.store = store;
    this.published = published;
    // The durable list of launches. Separate from `published` on purpose:
    // that one is the indexer's shortcut and may be pruned or rebuilt, this
    // one is what guarantees a coin stays on the page.
    this.assets = assets;
    this.busy = false;
  }

  static fromEnv(env = process.env, { storePath, publishedPath, assetsPath }) {
    if (!env.ZCASH_RELAY_WIF) return null;
    return new ClaimRelay({
      key: TransparentKey.fromWIF(env.ZCASH_RELAY_WIF),
      zcash: new ZcashNode(env.ZCASH_RPC ?? 'https://zcash-mainnet.gateway.tatum.io', { key: env.ZCASH_RPC_KEY ?? null }),
      solana: new SolanaRpc(env.SOLANA_RPC ?? 'https://solana-rpc.publicnode.com', { minIntervalMs: 250 }),
      store: new UtxoStore(storePath),
      published: new PublishedLog(publishedPath),
      assets: assetsPath ? new AssetLog(assetsPath) : null,
    });
  }

  get address() { return this.key.address; }

  /** Re-read the coin from the chain, so value and script come from consensus. */
  async coin(seed) {
    let held = this.store.utxo ?? await this.store.load(seed);
    if (!held) throw new RelayError('the relay has no funding output configured', 503);

    let tx = await this.zcash.transaction(held.txid).catch(() => null);

    // The stored coin can point at a transaction that never landed: a node that
    // reports keeping a submission it dropped leaves the pointer one spend
    // ahead of reality. Fall back to the configured seed rather than refusing
    // to work until somebody notices.
    if (!tx && seed) {
      const [seedTxid, seedVout] = String(seed).split(':');
      if (seedTxid && seedTxid !== held.txid) {
        console.log(`[relay] stored coin ${held.txid.slice(0, 12)}… is not on chain; falling back to the seed`);
        held = { txid: seedTxid.toLowerCase(), vout: Number(seedVout) };
        tx = await this.zcash.transaction(held.txid).catch(() => null);
        if (tx) await this.store.save({ ...held, value: null, scriptPubKey: null });
      }
    }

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
   * Publish a GENESIS, registering a Solana mint as an asset.
   *
   * The mint must exist on Solana and be a real token mint — that is the only
   * gate, and it is there so the relay's coin cannot be drained by publishing
   * records for mints nobody made. The asset_id is the tagged hash of the
   * transaction this produces, so it is not knowable until it is mined.
   */
  async register({ mint, symbol = '', decimals = 6, rateNum = 1, rateDen = 1, sealed = false, seed }) {
    if (this.busy) throw new RelayError('the relay is publishing something else; try again in a moment', 429);
    this.busy = true;
    try {
      let mintBytes;
      try {
        mintBytes = unb58(String(mint).trim());
      } catch {
        throw new RelayError('that is not a base58 Solana mint address');
      }
      if (mintBytes.length !== 32) throw new RelayError('a Solana mint is 32 bytes');

      // Confirm it is a real mint before spending a fee on it.
      //
      // A mint launched seconds ago is not finalized yet, and the default
      // commitment would report it missing. Ask at 'confirmed' and retry a few
      // times, because "I cannot see it yet" and "this is not a mint" are
      // different answers and only one of them is the caller's fault.
      let parsed = null;
      let seen = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        const info = await this.solana.call('getAccountInfo', [
          String(mint).trim(), { encoding: 'jsonParsed', commitment: 'confirmed' },
        ]);
        const value = info?.value;
        if (value) {
          seen = true;
          parsed = value.data?.parsed ?? null;
          if (parsed?.type === 'mint') break;
          // It exists but is not a mint. Retrying will not change that.
          throw new RelayError('that address exists on Solana but is not a token mint');
        }
        if (attempt < 2) await new Promise((r) => setTimeout(r, 2000));
      }
      if (!parsed || parsed.type !== 'mint') {
        throw new RelayError(seen
          ? 'that address is not a token mint on Solana'
          : 'that mint is not visible on Solana yet — it was probably created moments ago. Wait about fifteen seconds and try again.');
      }
      const onChainDecimals = parsed.info?.decimals;

      // Publishing a second GENESIS for the same mint would create a second
      // asset with its own supply, which is exactly the contested-registration
      // case the protocol allows but nobody asking to register once wants. A
      // client retrying after a timeout must get the first one back.
      let already = await this.published?.genesisFor(String(mint).trim());

      // A recorded registration whose transaction is not on the chain is not a
      // registration. That can happen when a node reports having a submission
      // it actually dropped, and it must not lock the mint out of ever being
      // registered. Verify before honouring it, and republish if it is gone.
      if (already && !(await this.zcash.has(already.txid))) {
        console.log(`[relay] recorded genesis ${already.txid.slice(0, 12)}… is not on chain; republishing`);
        await this.published?.forget(already.txid);
        already = null;
      }

      if (already) {
        const knownId = already.assetId ?? hex(await assetIdOf(already.txid));
        // Backfill: assets registered before the durable list existed are
        // still launches, and a second request is the chance to record one.
        try {
          await this.assets?.add({
            assetId: knownId, txid: already.txid, mint: String(mint).trim(),
            symbol: already.symbol ?? null, decimals: already.decimals ?? null,
            mintDecimals: already.mintDecimals ?? null,
            rateNum: already.rateNum ?? 1, rateDen: already.rateDen ?? 1,
          });
        } catch { /* the registration still stands */ }

        return {
          ok: true, already: true, txid: already.txid,
          assetId: knownId,
          mint: String(mint).trim(), symbol: already.symbol ?? null,
          decimals: already.decimals ?? null, mintDecimals: already.mintDecimals ?? null,
          rateNum: already.rateNum ?? 1, rateDen: already.rateDen ?? 1,
          fee: '0', remaining: null,
          explorer: `https://blockchair.com/zcash/transaction/${already.txid}`,
        };
      }

      const sym = String(symbol ?? '').trim().toUpperCase();
      if (sym.length > 8) throw new RelayError('a ticker is at most 8 characters');
      const dec = Number.isInteger(decimals) ? decimals : onChainDecimals ?? 6;
      if (dec < 0 || dec > 18) throw new RelayError('decimals must be 0 to 18');
      if (!Number.isInteger(rateNum) || !Number.isInteger(rateDen) || rateNum <= 0 || rateDen <= 0) {
        throw new RelayError('the rate must be two positive whole numbers');
      }

      const record = encode({
        op: OP.GENESIS,
        mint: mintBytes,
        decimals: dec,
        rateNum,
        rateDen,
        flags: sealed ? 1 : 0,
        symbol: sym,
      });

      const out = await this.#send(record, seed, {
        kind: 'genesis', mint: String(mint).trim(), symbol: sym,
        decimals: dec, mintDecimals: onChainDecimals ?? null, rateNum, rateDen,
      });
      // The asset_id is the tagged hash of the transaction that carries the
      // GENESIS, so it is knowable the moment we have a txid — before the
      // block that confirms it. The pad shows the asset immediately on the
      // strength of that, clearly marked as unconfirmed.
      const id = hex(await assetIdOf(out.txid));

      // Write it into the durable list before returning. From here on the coin
      // is on the pad whatever happens to the indexer, the node or the next
      // deploy, because nothing removes a row from that file.
      try {
        await this.assets?.add({
          assetId: id, txid: out.txid, mint: String(mint).trim(), symbol: sym,
          decimals: dec, mintDecimals: onChainDecimals ?? null, rateNum, rateDen,
          sealed: Boolean(sealed),
        });
      } catch (e) {
        console.error('[relay] could not record the launch: ' + (e && e.message));
      }

      return {
        ...out,
        assetId: id,
        mint: String(mint).trim(),
        symbol: sym,
        decimals: dec,
        mintDecimals: onChainDecimals ?? null,
        rateNum, rateDen,
      };
    } finally {
      this.busy = false;
    }
  }

  /** Wrap a record in a transaction, sign it, broadcast it, advance our coin. */
  async #send(record, seed, meta = {}) {
    // Hold the lock for the whole publish, so a background scan does not spend
    // the node's budget in the middle of somebody's registration.
    const release = await holdRelayLock();
    try {
      return await this.#sendLocked(record, seed, meta);
    } finally {
      await release();
    }
  }

  async #sendLocked(record, seed, meta = {}) {
    const utxo = await this.coin(seed);
    const { tip, chain, branchId } = await this.zcash.chain();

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

    const res = await this.zcash.send(built.hex, built.txid);

    // Write down where we put it, so the indexer does not have to hunt, and so
    // a repeated request returns this one instead of publishing another.
    try {
      await this.published?.add(res.txid ?? built.txid, meta.kind ?? null, meta);
    } catch { /* the transaction is out; losing the note is recoverable */ }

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

      const record = encode({
        op: OP.CLAIM_T,
        assetId: unhex(want.assetId),
        burnRef: unhex(want.burnRef),
        recipient: want.recipient,
      });

      return await this.#send(record, seed, { kind: 'claim', burnRef: want.burnRef, address });
    } finally {
      this.busy = false;
    }
  }
}
