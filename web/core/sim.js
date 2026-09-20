// WAX — simulated chains.
//
// There is no mainnet deployment. Rather than print invented transaction ids
// and hope nobody checks them, this module generates a two-chain dataset from a
// fixed seed and runs it through the real codec and the real indexer. Every
// hex dump in the interface is a genuine encode() output; every rejection is a
// genuine rule firing. What is fake is the chains, and only the chains.
//
// Swap `burns` for a Solana RPC and `txs` for a Zcash node and nothing else in
// this repository changes.

import { H, TAG, base58check, T_ADDR_P2PKH } from './hash.js';
import { b58, cat, hex, leBytes, ascii, unhex } from './util.js';
import { encode, OP } from './codec.js';

const SEED = 0x57415831; // 'WAX1'

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NAMES = [
  'obsidian', 'halcyon', 'nocturne', 'vellum', 'cinder', 'orrery', 'gossamer',
  'basilisk', 'meridian', 'tallow', 'quarry', 'lantern', 'palisade', 'ember',
];

export class Chain {
  constructor(seed = SEED) {
    this.rng = mulberry32(seed);
    this.slot = 441_903_118;        // Solana
    this.height = 3_512_470;        // Zcash
    this.wallets = [];
    this.burns = [];
    this.txs = [];
    this.unspent = [];              // outpoints holding live seals, for the sim's own transfers
    this.epks = [];                 // every ephemeral key published, i.e. what a wallet scans
    this.asset = null;
  }

  bytes(n) {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = Math.floor(this.rng() * 256);
    return out;
  }
  pick(arr) { return arr[Math.floor(this.rng() * arr.length)]; }
  between(lo, hi) { return lo + Math.floor(this.rng() * (hi - lo)); }

  async wallet(label) {
    const scan = this.bytes(32);
    const pub = await H('WAX1/scanpub', scan);       // stand-in for V = v·G
    const w = { label, scan: hex(scan), scanPub: hex(pub), spk: 'wax1' + b58(pub).slice(0, 38).toLowerCase() };
    this.wallets.push(w);
    return w;
  }

  // One-time output key. Real derivation is ECDH against the scan key, in the
  // shape of BIP-352 silent payments: keyhash = HASH160( (v·R + S)·G ). Here it
  // is a keyed hash with the same interface — the receiver can recompute it
  // from (scan secret, epk) and nobody else can link it to the receiver.
  async oneTime(wallet, epk) {
    this.epks.push(hex(epk));
    const k = await H(TAG.ONETIME, unhex(wallet.scan), epk);
    const keyhash = k.slice(0, 20);
    return { keyhash: hex(keyhash), addr: await base58check(T_ADDR_P2PKH, keyhash) };
  }

  async mkBurn(wallet, amount, { rooted = true } = {}) {
    const sigBytes = this.bytes(64);
    const epk = this.bytes(32);
    const dest = await this.oneTime(wallet, epk);
    const ref = await H(TAG.BURN, sigBytes);
    this.slot += this.between(180, 4200);
    const burn = {
      sig: b58(sigBytes),
      slot: this.slot,
      amount,
      mint: this.asset.mint,
      rooted,
      epk: hex(epk),
      memo: 'WAX1|' + b58(unhex(wallet.scanPub)).slice(0, 44) + '|' + hex(epk).slice(0, 16),
      commitKeyhash: dest.keyhash,
      addr: dest.addr,
      burnRef: hex(ref.slice(0, 16)),
      owner: wallet.label,
      ts: Date.now(),
    };
    this.burns.push(burn);
    return burn;
  }

  async mkTx(envelope, anchors, spends = [], opts = {}) {
    this.height += opts.gap ?? this.between(1, 4);
    const txid = hex(this.bytes(32));
    const tx = {
      txid, height: this.height, confirmations: opts.confirmations ?? 24,
      envelope, anchors, spends,
      size: 220 + envelope.length + anchors.length * 34,
      fee: 1000n * BigInt(this.between(1, 3)),
      ts: Date.now(),
      label: opts.label ?? null,
    };
    this.txs.push(tx);
    return tx;
  }

  async anchor(wallet) {
    const epk = this.bytes(32);
    const d = await this.oneTime(wallet, epk);
    return { keyhash: d.keyhash, addr: d.addr, value: 5460n, epk: hex(epk), owner: wallet.label };
  }

  // -------------------------------------------------------------- scripted

  async bootstrap() {
    const mint = this.bytes(32);
    this.asset = {
      mint: hex(mint), mintB58: b58(mint), decimals: 6, symbol: 'MEME', policy: 0x02,
    };
    await this.mkTx(encode({ op: OP.PARAM, mint, decimals: 6, symbol: 'MEME', policy: 0x02 }), [], [], { label: 'asset registration', gap: 0 });

    const you = await this.wallet('you');
    for (const n of NAMES.slice(0, 9)) await this.wallet(n);

    // a spread of ordinary mints
    const plan = [
      [you, 4_200_000_000000n],
      [this.wallets[1], 69_000_000000n],
      [this.wallets[2], 1_337_000_000000n],
      [this.wallets[3], 250_000_000000n],
      [this.wallets[4], 8_888_888_000000n],
      [this.wallets[5], 12_500_000000n],
      [this.wallets[6], 777_000_000000n],
      [this.wallets[2], 45_000_000000n],
      [this.wallets[7], 3_100_000_000000n],
      [you, 150_000_000000n],
      [this.wallets[8], 21_000_000_000000n],
      [this.wallets[9], 666_000_000000n],
    ];
    for (const [w, amt] of plan) {
      const burn = await this.mkBurn(w, amt);
      await this.sealFor(burn);
    }

    // two burns that nobody has claimed yet — supply is below burns, and the
    // interface says so rather than rounding it away
    await this.mkBurn(this.wallets[3], 90_000_000000n);
    await this.mkBurn(this.wallets[5], 5_000_000000n);

    // ordinary movement: a split, a consolidation, a destruction
    await this.splitSome();
    await this.splitSome();
    await this.snuffSome();

    // and the interesting part
    await this.forgeries();
    return this;
  }

  async sealFor(burn, override = {}) {
    const anchor = {
      vout: 0, keyhash: override.keyhash ?? burn.commitKeyhash,
      addr: override.addr ?? burn.addr, value: 5460n, owner: burn.owner,
    };
    const env = encode({
      op: OP.SEAL,
      burnRef: unhex(override.burnRef ?? burn.burnRef),
      slot: override.slot ?? burn.slot,
      amount: override.amount ?? burn.amount,
    });
    const tx = await this.mkTx(env, [anchor], [], override.txOpts ?? {});
    if (override.track !== false) this.unspent.push({ txid: tx.txid, vout: 0, amount: burn.amount, owner: burn.owner });
    return tx;
  }

  async splitSome() {
    const live = this.unspent.filter((u) => u.amount > 2_000_000n);
    if (!live.length) return;
    const src = this.pick(live);
    this.unspent = this.unspent.filter((u) => u !== src);
    const to = this.pick(this.wallets);
    const cut = src.amount / BigInt(this.between(2, 6));
    const keep = src.amount - cut;
    const a = await this.anchor(to), b = await this.anchor(this.wallets.find((w) => w.label === src.owner) ?? to);
    const env = encode({ op: OP.PASS, amounts: [cut, keep] });
    const tx = await this.mkTx(env, [{ ...a, vout: 0 }, { ...b, vout: 1 }], [{ txid: src.txid, vout: src.vout }], { label: 'split' });
    this.unspent.push({ txid: tx.txid, vout: 0, amount: cut, owner: to.label });
    this.unspent.push({ txid: tx.txid, vout: 1, amount: keep, owner: src.owner });
    return tx;
  }

  async snuffSome() {
    const live = this.unspent.filter((u) => u.amount < 100_000_000000n);
    if (!live.length) return;
    const src = this.pick(live);
    this.unspent = this.unspent.filter((u) => u !== src);
    return this.mkTx(encode({ op: OP.SNUFF }), [], [{ txid: src.txid, vout: src.vout }], { label: 'destroyed' });
  }

  // Four records that a hostile minter can publish and Zcash will happily
  // confirm. Each one is a real encode() of a real opcode in a real
  // transaction. Each one is refused by a numbered rule, and the supply does
  // not move. This is the whole argument for client-side validation, so it
  // ships in the fixture instead of in a paragraph.
  async forgeries() {
    const attacker = this.wallets[6];

    // R4 — a seal citing a burn that never happened
    const ghost = await this.anchor(attacker);
    await this.sealFor(
      { burnRef: hex((await H(TAG.BURN, this.bytes(64))).slice(0, 16)), slot: this.slot + 40, amount: 10_000_000_000000n, commitKeyhash: ghost.keyhash, addr: ghost.addr, owner: 'attacker' },
      { track: false, txOpts: { label: 'forged: invented burn' } },
    );

    // R6 — a real, unclaimed burn, sealed at ten times the amount. Then the
    // honest seal for the same burn, so the ledger shows both outcomes.
    const b1 = await this.mkBurn(this.wallets[1], 500_000_000000n);
    await this.sealFor(b1, { amount: b1.amount * 10n, track: false, txOpts: { label: 'forged: 10x the burn' } });
    await this.sealFor(b1, { txOpts: { label: 'honest seal, same burn' } });

    // R8 — a real, unclaimed burn, correct amount, delivered to the minter
    const b2 = await this.mkBurn(this.wallets[4], 64_000_000000n);
    const thief = await this.anchor(attacker);
    await this.sealFor(b2, { keyhash: thief.keyhash, addr: thief.addr, track: false, txOpts: { label: 'forged: redirected' } });
    await this.sealFor(b2, { txOpts: { label: 'honest seal, same burn' } });

    // R5 — a second seal against a burn that is already claimed
    const claimed = this.burns[3];
    const grab = await this.anchor(attacker);
    await this.sealFor(claimed, { keyhash: grab.keyhash, addr: grab.addr, track: false, txOpts: { label: 'forged: double claim' } });

    // R10 — a transfer that pays out more than it consumed
    const src = this.pick(this.unspent.filter((u) => u.amount > 1_000_000n));
    if (src) {
      const a = await this.anchor(attacker);
      const env = encode({ op: OP.PASS, amounts: [src.amount * 3n] });
      await this.mkTx(env, [{ ...a, vout: 0 }], [{ txid: src.txid, vout: src.vout }], { label: 'forged: value from nothing' });
    }

    // R3 — a well-formed envelope with one byte glued to the end
    const b3 = await this.mkBurn(this.wallets[8], 33_000_000000n);
    const good = encode({ op: OP.SEAL, burnRef: unhex(b3.burnRef), slot: b3.slot, amount: b3.amount });
    await this.mkTx(cat(good, new Uint8Array([0x00])), [{ vout: 0, keyhash: b3.commitKeyhash, addr: b3.addr, value: 5460n }], [], { label: 'forged: padded envelope' });
    await this.sealFor(b3, { txOpts: { label: 'honest seal, same burn' } });
  }

  // -------------------------------------------------------------- live feed

  async liveBurn() {
    const w = this.pick(this.wallets);
    const whole = BigInt(this.between(1, 400)) * this.pick([250n, 1000n, 5000n]);
    return this.mkBurn(w, whole * 1_000000n);
  }

  dataset() {
    return { asset: this.asset, burns: this.burns, txs: this.txs, wallets: this.wallets };
  }
}

export async function bootstrapChain(seed) {
  const c = new Chain(seed);
  await c.bootstrap();
  return c;
}
