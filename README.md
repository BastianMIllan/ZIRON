# WAX

**sealed assets on zcash**

A burn on Solana becomes a seal on Zcash: a live transparent output held by a
one-time key, carrying a 37-byte record that cites the destruction it came from.

No bridge. No escrow. No multisig. No key that can move your balance, including
ours.

---

## the opening

Zcash can't hold assets. ZIP 226 and 227 are drafts and the next upgrade doesn't
carry the transaction format they need. But Zcash has always accepted data in
transparent transactions, and that is enough — not for a picture of a token, but
for an actual ledger with client-side validation.

The prior art here got the first half right: a Solana burn needs no custodian, so
the record can simply be inscribed. It stopped at the record. One inscription per
burn, indivisible, sitting at whatever address it landed on, with no way to send
it and an indexer deciding by convention which of two conflicting claims counts.

That last part is where these designs break. An indexer arbitrating a
double-spend is a database pretending to be a chain.

## the change

Put the supply on UTXOs.

A **seal** is an ordinary spendable transparent output holding a one-time key.
Spend it and the seal moves. Zcash consensus permits that exactly once, forever,
with no help from anybody — which is precisely a **single-use seal** in the 2016
sense, the primitive RGB is built on, ported to a chain that has been quietly
accepting inscriptions the whole time.

Everything follows from that:

| | |
|---|---|
| **double-spends** | consensus refuses them; no first-seen convention exists to game |
| **transfers** | spend the anchor, create new ones — `PASS`, m inputs to n outputs |
| **ownership** | a fresh one-time key per seal, so no address is ever reused |
| **record size** | 37 bytes to mint, 13 to move, because the transaction already proves the rest |
| **sync** | a checkpoint root plus `log₂(n)` hashes per seal, not a replay from genesis |
| **rejections** | fourteen numbered rules, cited by code, every time |

The envelope carries no key, no signature and no input list, because the
scriptPubKey, the scriptSig and the transaction's inputs already carry all three.
It carries what the chain cannot: which burn is cited, and how the amount
divides.

## how a mint works

1. **Burn.** `burnChecked` on Solana destroys the tokens. A memo in the *same
   transaction* names the recipient — a one-time key derived against your scan
   key. The burner chooses the destination, inside the burn, before any minter
   has seen it.
2. **Reference.** `burn_ref = H(WAX1/burn, signature)[0..16]`. Sixteen bytes
   instead of sixty-four.
3. **Anchor.** A transparent output on Zcash pays that one-time key. That output
   is the seal.
4. **Seal.** An unspendable output in the same transaction carries the envelope:
   magic, version, opcode, burn_ref, slot, amount.

Minting is permissionless and the minter key is not trusted. It cannot redirect a
seal, because the burner already named the only address a valid seal may land on.
It cannot inflate one, because the amount must equal the burn to the last unit.
It cannot claim a burn twice. All of it is checked, by anyone, from public data on
two chains.

## the attack surface, run rather than described

Assume the minter is hostile and funded. Every transaction it publishes is a
valid Zcash transaction and every one of them confirms — consensus has no opinion
about WAX. The interface has a button for each attack:

| attack | outcome |
|---|---|
| seal a burn that never happened | refused R4 |
| seal a real burn for 10× the amount | refused R6 |
| seal a real burn to the minter's own key | refused R8 |
| seal a burn that already has a seal | refused R5 |
| spend one seal and pay out three | refused R10 |
| pad a valid envelope with one byte | refused R3 |
| spend a seal it doesn't hold | impossible — it cannot sign the anchor |
| double-spend a seal | impossible — consensus refuses the second spend |

The supply figure is recomputed from scratch after each one. It does not move,
because the record that would have moved it was never counted.

## privacy, stated exactly

**Private in v1:** which person holds which seal. Every anchor is a fresh
one-time key in the shape of BIP-352 silent payments, so there is no address to
cluster and nothing to reuse. Your wallet finds its own seals by scanning; nobody
else can. The opening travels to the recipient in a 512-byte encrypted Orchard
memo — a shielded channel that exists on Zcash mainnet today, and the one thing
this design space has that nothing else does.

**Public in v1:** amounts and the transfer graph. Saying otherwise would be a lie
you could check in an afternoon.

**v2:** Pedersen commitments and range proofs make amounts confidential while
keeping supply auditable, because the commitments still have to sum to the burns.

## when shielded assets ship

No vote, no snapshot committee, no bridge. Fix a height, take the state root
every verifier already computes, and issue against it under ZIP 227. The set of
live seals at that height *is* the issuance table, and its total is exactly the
burns it cites.

Until then a seal is a live output on Zcash mainnet, which is a stronger claim
than a ticket.

## status

There is no mainnet deployment and the interface does not pretend there is. The
two chains are generated from a fixed seed in `web/core/sim.js`. What is real is
everything the protocol consists of: the encoder, the decoder, the fourteen
rules, the indexer, the Merkle checkpoint and the inclusion proofs — the same
modules the page and the CLI both import. The page says `SIM` in the corner for
exactly this reason.

## run it

```bash
npm run dev       # the terminal, on http://localhost:4173
npm run rebuild   # replay both chains, print the state root
npm run rules     # the rule table with the reasoning
npm run hexdump   # one of each opcode, as bytes
```

No dependencies, no build step, no install. `npm run rebuild` and the `root`
command in the page print the same 32 bytes, because they run the same file.

## the console

Press <kbd>`</kbd> anywhere on the page.

```
help              every command
supply            the arithmetic, in full
rebuild           throw the state away and replay both chains
root              the state root and what it covers
prove             prove one seal against the checkpoint
scan you          find seals by recomputing one-time keys
forge list        the attacks, then `forge inflate`
decode <hex>      decode any envelope
encode seal 1000  build one
man R8            what a rule is for, and when it last fired
man privacy       what v1 hides and what it does not
theme phosphor    gold · phosphor · ice · amber
```

## layout

```
web/core/      the protocol: util, hash, codec, rules, indexer, sim
web/js/        the terminal: app, ui, commands, term, fx
web/css/       one stylesheet
node/wax.js    the reference verifier
node/serve.mjs a static server, zero dependencies
SPEC.md        the specification
```

## credit

The observation that Zcash accepts inscriptions today — and that a Solana burn
needs no bridge to be recorded on another chain — is prior art, and a good one.
WAX changes what gets inscribed.

---

*supply is arithmetic, not a promise.*
