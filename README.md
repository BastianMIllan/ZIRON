<p align="center">
  <img src=".github/assets/hero.svg" width="100%" alt="ZIRON ($ZIRON) on Solana: all-time-high market cap $700K">
</p>

<p align="center">
  <a href="https://gmgn.ai/sol/token/B8WvjPmz1wJ9xPRKEkyWHFzPZoaqkKWCytgtFjhTpump"><img src=".github/assets/btn-chart.svg" height="34" alt="ZIRON chart on GMGN"></a>&nbsp;
  <a href="https://x.com/ziron_cash"><img src=".github/assets/btn-x.svg" height="34" alt="ZIRON on X"></a>
</p>

**ZIRON** is a launchpad that takes Solana tokens private. You launch a coin on pump.fun, register it on Zcash, then burn it on Solana and claim its Zcash form. The burn is public, so anyone can add up what was destroyed. The goal is that where the value lands is not. $ZIRON launched on pump.fun and peaked at a **$700K** market cap.

This repository holds all of it:

- **ASH**, the protocol: its spec, a reference implementation, a CLI and the Rust cryptography
- the server: the relay that publishes records to Zcash, and the chain indexer
- the launchpad web app

> [!NOTE]
> The hosted pad is offline. Everything here runs locally with `npm install` and no keys. See [Run locally](#run-locally).

## How it works

<img src=".github/assets/how.svg" width="100%" alt="How ZIRON works: launch on pump.fun, register on Zcash, burn on Solana, claim on Zcash">

```text
burn on solana  ──►  claim on zcash  ──►  the asset, on zcash
    public               public               private (v2)
```

- **Launch:** the pad creates the coin on pump.fun through PumpPortal, paired with SOL or ZEC. Your wallet signs and pays; the pad never holds a key.
- **Register:** a `GENESIS` record, written to Zcash as an `OP_RETURN`, fixes the asset for good: its Solana mint and its issuance rate.
- **Burn:** the burn carries an `ASH1|asset_id|zcash-address` memo. The credit can only go to the address the burner named, so whoever publishes the claim cannot redirect it.
- **Claim:** the relay publishes the `CLAIM` record, and the indexer totals issuance from public data on both chains.
- **Shielded notes:** v1 credits a transparent Zcash address. v2 moves the asset into the shielded **Ironwood** pool (NU6.3). There the circuit, not an indexer, decides which note replaced which. The design and its open risks are in [`ash/SPEC.md`](ash/SPEC.md).

## Screens

<img src=".github/assets/screens.svg" width="100%" alt="ZIRON screens: protocol page, token launch, token page and claim">

## Repository layout

```text
ash/            the ASH protocol
  SPEC.md       record formats, rules R1–R15, threat model, open questions
  src/          reference implementation: records, indexer, memo, Solana and Zcash readers
  bin/          CLI: inspect burns, scan a mint, claim
  crypto/       Rust sidecar for the Ironwood / Orchard primitives
  test/         protocol, lifecycle, launchpad and pump.fun tests
node/           server: static pad, claim relay, chain indexer
web/            the launchpad: explore, launch, token page, protocol and attack lab
branding/       logo and social kit
video/          the demo film
```

## Stack

**Protocol:** JavaScript (ESM) · Rust (orchard 0.15) · Zcash transparent and Ironwood · Solana SPL with Memo

**App:** Node 20 HTTP server · esbuild · vanilla JS · three.js pixel world · PumpPortal

## Run locally

Requires Node 20 or later.

```bash
npm install
npm run dev        # builds the bundles, watches, serves http://localhost:4173
npm test           # protocol, server and frontend tests
```

| Command | What it does |
| :-- | :-- |
| `npm run demo` | The end-to-end lifecycle in the ASH reference CLI |
| `npm run rules` | Prints the protocol rules, R1–R15 |
| `npm run hexdump` | Shows the byte layout of every public record |
| `npm run index` | Rebuilds the asset registry from chain data |
| `node ash/bin/ash.mjs burn <signature>` | Reads a live Solana burn |
| `cd ash/crypto && cargo test` | Tests the Rust primitives |

The server works without configuration. To index and relay against live chains, set `SOLANA_RPC`, `ZCASH_RPC` and `ZCASH_RELAY_UTXO` in the environment.

## License

MIT. See [LICENSE](LICENSE).

---

<sub>Built by <a href="https://github.com/BastianMIllan">Bastian Milan</a> · <a href="https://x.com/Kvothe_Web3">@Kvothe_Web3</a></sub>
