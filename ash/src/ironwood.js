// ASH — real Ironwood primitives.
//
// The same interface `SimCrypto` implements, backed by orchard 0.15.5 through
// the `ash-crypto` sidecar. Nothing in verify.js, memo.js, envelope.js or
// indexer.js changes when you swap one for the other: the protocol rules live
// in JavaScript and never learn which set of primitives is underneath.
//
//   import { Ironwood } from './ironwood.js';
//   const crypto = await Ironwood.start();
//   await verifyLineage(note, txid, { zcash, solana, crypto, ledger });

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { hex } from './util.js';

export const BINARY = fileURLToPath(
  new URL(`../crypto/target/release/ash-crypto${process.platform === 'win32' ? '.exe' : ''}`, import.meta.url),
);

export class Ironwood {
  #proc; #rl; #queue = []; #closed = false; #stderr = () => '';

  static async start({ binary = BINARY } = {}) {
    const iw = new Ironwood();
    iw.#spawn(binary);
    const info = await iw.info();
    // Refuse to run against the wrong pool rather than produce well-formed,
    // wrong answers. An Orchard-version sidecar would be silently useless.
    if (info.pool !== 'ironwood') throw new Error(`sidecar reports pool "${info.pool}", expected ironwood`);
    iw.pool = info;
    return iw;
  }

  #spawn(binary) {
    this.#proc = spawn(binary, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.#proc.on('error', (e) => this.#failAll(new Error(`ash-crypto: ${e.message}`)));
    this.#proc.on('exit', (code) => {
      this.#closed = true;
      this.#failAll(new Error(`ash-crypto exited with code ${code}`));
    });
    let stderr = '';
    this.#proc.stderr.on('data', (d) => { stderr += d; });
    this.#stderr = () => stderr;

    this.#rl = createInterface({ input: this.#proc.stdout });
    this.#rl.on('line', (line) => {
      const pending = this.#queue.shift();
      if (!pending) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return pending.reject(new Error(`ash-crypto: unparseable reply: ${line.slice(0, 120)}`)); }
      if (msg.ok === false) return pending.reject(new Error(msg.error ?? 'ash-crypto: unknown error'));
      pending.resolve(msg);
    });
  }

  #failAll(err) {
    while (this.#queue.length) this.#queue.shift().reject(err);
  }

  #call(req) {
    if (this.#closed) return Promise.reject(new Error('ash-crypto is not running'));
    return new Promise((resolve, reject) => {
      this.#queue.push({ resolve, reject });
      this.#proc.stdin.write(JSON.stringify(req) + '\n');
    });
  }

  stop() {
    this.#closed = true;
    this.#rl?.close();
    this.#proc?.stdin.end();
    this.#proc?.kill();
  }

  // ── primitives ───────────────────────────────────────────────────

  info() { return this.#call({ op: 'info' }); }

  async derive(spendingKeyHex) {
    const r = await this.#call({ op: 'derive', spending_key: asHex(spendingKeyHex) });
    return { fvk: r.fvk, address: r.address };
  }

  async address(fvkHex, diversifierIndex = 0) {
    const r = await this.#call({ op: 'address', fvk: asHex(fvkHex), diversifier_index: diversifierIndex });
    return r.address;
  }

  async ivk(fvkHex) {
    return (await this.#call({ op: 'ivk', fvk: asHex(fvkHex) })).ivk;
  }

  /** rho (hex) of a note created in the same action that spends this nullifier */
  async rho(nullifier) {
    return (await this.#call({ op: 'rho', nullifier: asHex(nullifier) })).nullifier;
  }

  /** a uniformly random rseed valid for this rho */
  async rseed(rhoHex) {
    return (await this.#call({ op: 'rseed', rho: asHex(rhoHex) })).nullifier;
  }

  async cmx(note) {
    return (await this.#call({ op: 'cmx', ...noteWire(note) })).cmx;
  }

  /** hex. The byte-returning `nullifier()` below is the verifier interface. */
  async nullifierHex(fvkHex, note) {
    return (await this.#call({ op: 'nullifier', fvk: asHex(fvkHex), ...noteWire(note) })).nullifier;
  }

  async encrypt({ recipient, value, rho, rseed, memo, ovk = null }) {
    const r = await this.#call({
      op: 'encrypt', recipient: asHex(recipient), value: Number(value),
      rho: asHex(rho), rseed: asHex(rseed), memo: asHex(memo), ovk: ovk ? asHex(ovk) : null,
    });
    return { epk: r.epk, ciphertext: r.ciphertext, cmx: r.cmx };
  }

  async decrypt({ fvk, nullifier, cmx, epk, ciphertext }) {
    const r = await this.#call({
      op: 'decrypt', fvk: asHex(fvk), nullifier: asHex(nullifier),
      cmx: asHex(cmx), epk: asHex(epk), ciphertext: asHex(ciphertext),
    });
    return r.note ?? null;
  }

  // ── the interface verify.js consumes ─────────────────────────────
  //
  // Identical in shape to SimCrypto, so the verifier is unchanged.

  /**
   * Find the carrier in `tx` that this viewing key can open.
   * `tx.actions` each need { nullifier, output: { cmx, epk, ciphertext } }.
   */
  async detect(fvk, tx) {
    const key = asHex(fvk);
    for (const action of tx.actions ?? []) {
      const o = action.output;
      if (!o) continue;
      const note = await this.decrypt({
        fvk: key, nullifier: asHex(action.nullifier),
        cmx: asHex(o.cmx), epk: asHex(o.epk), ciphertext: asHex(o.ciphertext),
      });
      if (!note) continue;
      return {
        cmx: fromHex(note.cmx),
        memo: fromHex(note.memo),
        rho: fromHex(note.rho),
        address: fromHex(note.address),
        value: BigInt(note.value),
        rseed: note.rseed,
        note,
      };
    }
    return null;
  }

  /** Recompute the nullifier of a note this key owns. Returns BYTES, to match
   *  SimCrypto — use nullifierHex() when you want a string. */
  async nullifier(fvk, note) {
    const n = note.note ?? note;
    return fromHex(await this.nullifierHex(asHex(fvk), {
      recipient: n.recipient ?? n.address,
      value: n.value,
      rho: n.rho,
      rseed: n.rseed,
    }));
  }
}

const asHex = (v) => (v instanceof Uint8Array ? hex(v) : String(v));
const fromHex = (s) => {
  const out = new Uint8Array(s.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.substr(i * 2, 2), 16);
  return out;
};
const noteWire = (n) => ({
  recipient: asHex(n.recipient ?? n.address),
  value: Number(n.value),
  rho: asHex(n.rho),
  rseed: asHex(n.rseed),
});
