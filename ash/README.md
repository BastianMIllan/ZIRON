# ASH

**A launchpad for private assets. Burn on Solana, hold on Zcash, where nobody can see it.**

Anyone can launch. Point ASH at any Solana mint, fix an issuance rate, and that
token gets a private form on Zcash that its holders can hold and send without
being watched.

Your token dies on Solana and comes back as a shielded note on Zcash. Sending it
is spending it, which Zcash already lets you do exactly once. The fire is
public — anyone can add up what was destroyed. Where the ash lands is not.

```
burn on solana  ──►  claim on zcash  ──►  a shielded note that is the token
   public                public                      private
```

---

## why this is not another inscription

Everything in this space so far writes the asset onto Zcash's **transparent**
chain as an inscription, and then has an indexer decide, by convention, which of
two conflicting records counts. That is a database pretending to be a chain, on
the one chain in existence whose entire purpose is that nobody can read it.

ASH puts the asset **inside the shielded pool**.

Since **NU6.3** (mainnet height 3,428,143, July 2026) new shielded value lives in
the **Ironwood** pool. Ironwood reuses Orchard's action encoding, and that gives
one structural property:

> each action carries exactly one spend and one output, and a created note's
> `rho` is the nullifier of the note spent in the same action

So *the note that replaced this note* is fixed by the circuit. Not by an
indexer, not by first-seen, not by anyone's convention. Combine that with the
512-byte encrypted memo and you can carry an asset's whole provenance inside the
note itself, as a chain of one-time viewing keys that are dead the moment they
are handed over.

| | inscription-as-NFT | ASH |
|---|---|---|
| where the asset lives | a transparent inscription | a shielded Ironwood note |
| double-spend | indexer convention | the nullifier set |
| transfers | undefined | spend the note; 1→1 leaves **no public trace** |
| ownership | a reused transparent address, in public | a shielded note nobody can see |
| amounts | public | private |
| supply | trust the indexer | computable exactly, by anyone, from two public chains |
| who verifies | a server | you, over your own lineage, `O(your hops)` |

## how it works

**Genesis.** One 49-byte record (up to 57 with a ticker) binds the asset to your Solana mint and fixes the
issuance rate forever.

**Mint.** Burn your token on Solana. Then publish one Zcash transaction carrying
a public 62-byte `CLAIM { asset_id, burn_ref, cmx }` and the shielded carrier
note it names. You do this yourself. There is no minter, no relayer, no bridge,
and nothing on Solana ever needs to know a Zcash address.

The CLAIM is public for exactly one reason: a carrier is shielded, so without a
public marker a burner could mint two carriers from one burn and sell both, and
neither buyer could detect the other.

**Send.** Spend the carrier. The successor is the output in the same action. A
whole transfer publishes **nothing at all** — it is an ordinary Ironwood
transaction, indistinguishable from any other.

**Split.** One carrier into up to eight, and here a 38-byte public commitment is
required. Each recipient reads a different encrypted memo, so a dishonest
splitter could otherwise show each of them a different division that conserves in
isolation — and every one would verify. One commitment per split makes the
division single-valued: you can tell many stories, you can only publish one hash.

**Verify.** Your memo hands you the previous note's viewing key. Decrypt that one
note, recompute its nullifier, find it on chain — that proves your note really
replaced it. Walk back to the burn. No server, no API, no trust.

## what is public and what is not

**Public:** that a burn happened and for how much, that someone claimed it, and
the total ever issued. Split counts, with nothing inside them.

**Private:** who holds what, every amount in circulation, and every whole
transfer, completely.

**The honest cost:** a holder learns the one-time viewing keys of the earlier
hops in *their own* lineage — each already spent, each revealing that hop and
nothing else. Other lineages stay invisible, and past holders learn nothing about
future ones. This is the same price RGB pays for client-side validation, and it
is better said out loud than discovered later.

## what works today

| | |
|---|---|
| protocol | rules, codec, claim ledger, Merkle checkpoints, client-side verifier |
| launchpad | permissionless registration for any Solana mint, discovery, squatting settled |
| Ironwood crypto | **real** — `orchard 0.15.5`, not a stand-in |
| transfers | built, proven, signed and verified against the NU6.3 circuit in **~731 ms** |
| wallet | keys, scanning, verification, balances, and the contents of claims, sends and splits |
| Solana | reads live mainnet burns |
| **not yet** | v6 transaction assembly and broadcast — needs a node |

```bash
npm run build:crypto   # once — builds the Ironwood sidecar
npm run lifecycle      # the whole product, narrated, on real cryptography
```

Launch an asset, burn, claim, scan, verify, send (no public trace), split (one
38-byte commitment), and two attacks refused — then the public accounting, which
shows issuance exactly and holders not at all.

## run it

```bash
node bin/ash.mjs launch --mint <your mint> --symbol TICK --rate 1:1
node bin/ash.mjs assets                 # every registered asset and its issuance

npm run demo     # the whole protocol end to end, including the attacks
npm run rules    # sixteen rules, and the reason each one exists
npm run bytes    # every record type, as bytes
npm test         # 45 tests across protocol, crypto, launchpad and lifecycle
```

Against real Solana mainnet:

```bash
node bin/ash.mjs burn <signature>           # parse a burn, print its burn_ref
node bin/ash.mjs scan --mint <mint> -n 200  # index a mint's burns
```

No dependencies. No build step.

## status, plainly

There is no mainnet deployment.

**Real:** the record formats, the sixteen rules, the claim ledger, the Merkle
checkpoints, the client-side verifier, and the Solana side — which reads live
mainnet burns today.

**Real:** Ironwood cryptography. `ash/crypto` is a Rust sidecar on
`orchard 0.15.5` doing nine primitives and nothing else. `src/sim.js` is still
there for the simulated suite, behind the same interface — the protocol modules
never learn which one they are talking to.

**Simulated:** the two chains. There is no node here.

**The version trap, and the guard.** Ironwood notes are `NoteVersion::V3`;
Orchard's are `V2`. The same inputs under the wrong version give entirely
different commitments and nullifiers, and neither operation validates anything —
it fails silently. Flipping the constant was tested: the golden-vector test and
the encrypt/decrypt round trip both break, while "nullifiers are deterministic
and key-bound" and "commitments bind the amount" keep passing, because wrong
values are still deterministic. That is the whole reason those vectors are
pinned.

**The largest open risk is now closed** ([SPEC.md](SPEC.md) §11.1). The stock
`orchard` builder shuffles spends and outputs independently, by design, so the
caller cannot choose which output shares an action with which spend — which is
exactly what ASH needs. But `BundleMetadata` reports where each one landed, and
`build()` returns an *unproven* bundle, so you can retry the cheap half until
the pairing is right and prove only once. Expected cost: two or three builds and
one proof. Whole transfers keep their zero public trace.

## layout

```
SPEC.md            the protocol, with citations and open questions
src/envelope.js    public rail: GENESIS, CLAIM, PASS, CHECKPOINT
src/memo.js        private rail: the carrier memo
src/rules.js       R1–R16
src/indexer.js     the public claim ledger and supply
src/verify.js      client-side lineage verification
src/solana.js      live mainnet burn reading
src/sim.js         a simulated Ironwood
bin/ash.mjs        the tool
```

---

*supply is destruction. everything after it is yours.*
