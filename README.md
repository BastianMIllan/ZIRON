# ASH Explorer

Burn on Solana. Hold a shielded note on Zcash.

The current frontend uses the ASH implementation in [ash/](ash/README.md).
It retains the animated pixel landscape and interactive 3D artwork, with an
ASH public claim explorer, a private demo-holder lineage view, and an attack lab.

## Run

Node.js 20 or newer is recommended.

```sh
npm install
npm run dev       # builds, watches source changes, serves localhost:4173
npm test          # ASH protocol tests plus frontend integration tests
npm run rebuild   # exact seeded fixture and claim root used by the browser
npm run demo      # ASH reference CLI's separate end-to-end demonstration
npm run rules     # R1-R15
npm run hexdump   # four ASH public record formats
npm run build     # standalone browser bundles
```

Set PORT to use another port. Refresh the browser after source changes.
The dev watcher includes changes to ash/src; the browser does not maintain a
second copy of the protocol.

## What Is Connected

- Public records: GENESIS (49-57 B), CLAIM (62 B), CHECKPOINT (46 B), PASS (38 B).
- Shared claim indexer, issuance arithmetic, Merkle root and inclusion proofs.
- Shared client-side lineage verification and carrier-memo decoding.
- Separate public-ledger and holder-verifier attack results.
- Manual simulated burns and claims; reload restores the original fixture.

The public explorer reports **total ever issued**, not live circulating supply.
Whole transfers have no public ASH record. PASS reveals a split commitment,
not the asset, recipients or transferred amounts. The holder section explicitly
uses fixture viewing keys and never represents a connected wallet.

## Status

No mainnet deployment. Both chains in the page and the Ironwood cryptographic
primitives are simulated by ash/src/sim.js. The protocol implementation is
shared directly with the CLI through the browser build. There are no wallet
connections, RPC credentials or broadcasts in the frontend.

Live Solana burn reading is available separately:

```sh
node ash/bin/ash.mjs burn <signature>
node ash/bin/ash.mjs scan --mint <mint> -n 200
```

See [ash/SPEC.md](ash/SPEC.md) for the current protocol and implementation limits.

## Layout

- ash/src/: current ASH protocol implementation.
- web/js/model.js: deterministic frontend fixture, actions and isolated attacks.
- web/js/app.js, ui.js, commands.js: page wiring, renderers and terminal.
- web/js/visuals.js, pixel-world.js: 3D artwork and pixel animation.
- web/js/*.bundle.js: generated browser bundles, rebuilt with npm run build.
- test/frontend.test.mjs: frontend-to-protocol integration coverage.
- node/ash-rebuild.mjs: replay the exact browser fixture from the CLI.
- node/build-artifact.mjs: alternate hosted-fragment packaging.

The earlier WAX implementation remains in web/core/, node/wax.js and the
root SPEC.md for reference. It is not imported by the active frontend.
Use npm run legacy:rebuild to run that earlier implementation.
