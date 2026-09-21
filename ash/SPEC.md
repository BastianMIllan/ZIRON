# ASH//1 — burn-anchored shielded assets on Zcash

**Status.** Draft 1, implemented and tested against a simulated Ironwood. No
mainnet deployment. The Solana side talks to mainnet today. Claims about Zcash
are cited; anything unverified is marked **[verify]**.

> Burn your token on Solana. Claim it on Zcash, where it becomes a shielded
> note. Send it by spending it. The fire is public; nobody sees where the ash
> lands.

---

## 0. What this is

Zcash cannot hold assets. ZIP 226 and 227 are drafts. And as of **NU6.3**
(mainnet height **3,428,143**, late July 2026) the Orchard pool is
withdrawal-only — [ZIP 258](https://zips.z.cash/zip-0258): *"the Orchard pool
can only be spent from (not added to)"*, and *"Every Orchard-pool Action MUST be
created with cross-address transfers disabled."* New shielded value now lives in
the **Ironwood** pool, in v6 transactions ([ZIP 229](https://zips.z.cash/zip-0229)).

Ironwood is where ASH lives, and Ironwood gives it one structural gift:

> *"Ironwood Action descriptions use the same `OrchardAction` encoding as Orchard
> Action descriptions."* — ZIP 229

So each action still carries exactly one spend and one output, and a created
note's `rho` is still the nullifier of the note spent in the same action. That
makes "the note that replaced this one" a fact fixed by the circuit, not a
convention chosen by an indexer.

ASH is the smallest protocol that turns that into an asset:

* the **asset is an ordinary Ironwood note** — a carrier
* **sending it is spending it**, and consensus permits that exactly once
* **provenance travels in the 512-byte encrypted memo** as a chain of one-time
  full viewing keys, each dead the moment it is disclosed
* **issuance is anchored in a Solana burn**, so supply is destruction and
  nothing else

There is no issuer, no minter, no relayer and no bridge. A burner claims their
own burn.

## 1. The two rails

| | public rail | private rail |
|---|---|---|
| where | transparent `OP_RETURN` on Zcash | the Ironwood note's encrypted memo |
| who reads it | everyone | the holder only |
| carries | asset registration, claim markers, split commitments | amount, predecessor, predecessor's viewing key, division |
| size | ≤ 80 bytes, one per transaction | ≤ 512 bytes (ZIP 302) |

**Why a public rail exists at all.** A carrier is shielded, so nobody can see
that a burn was already claimed. Without a public marker a burner could mint two
carriers from one burn and sell both, and neither buyer could detect the other.
The CLAIM record is that marker, and it is the only public artefact an asset
produces after issuance.

## 2. Notation

    H(tag, m)   BIP-340 tagged hash: SHA256(SHA256(tag) || SHA256(tag) || m)
    LE(n, w)    unsigned little-endian integer in w bytes
    ||          concatenation

Tags: `ASH1/burn`, `ASH1/asset`, `ASH1/plan`, `ASH1/leaf`, `ASH1/node`, `ASH1/root`.

SHA-256, because the public rail is Bitcoin-derived transparent script and every
verifier already has it. The shielded rail never uses these: commitments,
nullifiers and note encryption are Ironwood's own primitives, computed by the
`orchard` crate and never re-derived.

## 3. The Solana side

A burn is eligible when, in one **finalized**, successful transaction:

1. a Token or Token-2022 `burn` / `burnChecked` destroys the registered mint;
2. the amount is taken from the token program's own accounting, never the raw
   instruction argument;
3. a Memo instruction tags it: `ASH1|<asset_id hex>`.

    burn_ref = H(ASH1/burn, signature)[0..16]

Sixteen bytes instead of sixty-four; 128 bits is past any birthday concern for a
set this size. The memo **does not name a Zcash address** — the burner claims
their own burn, so nothing on Solana has to know anything about Zcash. That is
the reason there is no relayer.

## 4. The public rail: record formats

    offset  size  field
    0       4     magic "ASH1"
    4       1     version 0x01
    5       1     opcode

| opcode | name | body | total |
|---|---|---|---|
| `0x01` | `GENESIS` | `mint[32] ‖ decimals ‖ rate_num[4] ‖ rate_den[4] ‖ flags ‖ sym_len ‖ symbol[0..8]` | **49–57 B** |
| `0x02` | `CLAIM` | `asset_id[8] ‖ burn_ref[16] ‖ cmx[32]` | **62 B** |
| `0x03` | `CHECKPOINT` | `height[4] ‖ count[4] ‖ root[32]` | **46 B** |
| `0x04` | `PASS` | `plan_hash[32]` | **38 B** |

All four are under 80 bytes, the conventional data-carrier limit.

Precisely: consensus places no limit on `OP_RETURN` — this is *relay* policy, and
in Zebra it is **configurable**, via `max_datacarrier_bytes` under `[mempool]`
([Zebra CHANGELOG](https://github.com/ZcashFoundation/zebra/blob/main/CHANGELOG.md),
"standardness checks and configurable OP_RETURN policy"). So 80 bytes is a
design budget chosen to clear the default on any node, not a hard ceiling.
ASH also never needs two data outputs in one transaction: a transaction carries
a `CLAIM` **or** a `PASS`, never both, so a one-per-transaction policy does not
bind it either. **[verify]** the deployed default before mainnet.

`asset_id = H(ASH1/asset, genesis_txid)[0..8]`.

There is no extension opcode. A new opcode changes what supply means, which is a
fork and should look like one.

## 5. The private rail: the carrier memo

    lead = 0xFF                                                        = 1 B
    magic[4] ‖ version ‖ kind ‖ asset_id[8] ‖ amount[8] ‖ has_prev     = 23 B
    if has_prev: prev_txid[32] ‖ fvk_prev[96]                          = 128 B
    plan_n
    plan[i]: beneficiary[32] ‖ amount[8]                               = 40 B each

A freshly minted carrier is 65 bytes; a transferred one is `153 + 40n`. The
512-byte memo therefore allows **n ≤ 8** outputs per transfer, which is the
declared maximum. Everything after the payload must be zero: a memo is a
fixed-size field, so trailing bytes would be a second undeclared meaning for the
same note.

**The lead byte is not decoration.** [ZIP 302](https://zips.z.cash/zip-0302):
*"If the first byte (byte 0) has a value of `0xF4` or smaller, then the reader
MUST … decode it as a UTF-8 string."* A payload beginning with `"ASH1"` (`0x41`)
would therefore be rendered as text by every conforming wallet. `0xFF` is the
value ZIP 302 reserves for arbitrary binary.

**Beneficiaries, not note commitments.** A plan entry names
`H(ASH1/bene, recipient_address)`, not the recipient's `cmx`. It has to: a memo
is fixed when its output is added to the bundle, while `cmx` depends on `rseed`,
which the builder draws inside `build()`. A plan keyed by `cmx` would have to
name a value that does not exist yet.

The public rail does not have this problem — `CLAIM` names a `cmx` quite happily,
because a transparent output is assembled *after* the shielded bundle is built,
by which time the commitment is known. The asymmetry is worth remembering:
**memos are written before build, `OP_RETURN`s after it.**

A verifier therefore checks only its *own* entry against the plan. The other
beneficiaries cannot be checked against the chain, because recipients are not
public — and nothing is lost by it: conservation caps the total, and the public
plan commitment makes the division single-valued. A sender who allots value to an
address nobody holds has destroyed their own.

`fvk_prev` is the trick. Handing over a spent note's full viewing key lets the
next holder decrypt that one note, read its memo, and recompute its nullifier.
The key is dead on disclosure — it was used for exactly one note, which is
already spent — so it reveals that hop and nothing else. **Provenance travels
forward; privacy does not travel backward.**

## 5a. Registration — the launchpad

Anyone may register an asset by publishing a `GENESIS` record naming any Solana
mint. There is no gate, no allowlist and no fee beyond the transaction itself.
A launchpad that needs permission is not a launchpad.

    asset_id = H(ASH1/asset, genesis_txid)[0..8]

The asset_id is a function of the transaction that registered it, so a launcher
learns it only once that transaction is mined. It is the asset's identity, the
way a contract address is, and it is what a project publishes.

The rate is `rate_num / rate_den` asset units per burned base unit, fixed at
genesis and never renegotiable. The symbol is a display ticker, cosmetic, not
unique, and capped at eight bytes.

### Two people registering the same mint

This follows from permissionless registration and has to be stated rather than
wished away. Both registrations are valid. They are **different assets**, with
different asset_ids and entirely separate supplies: inflating one never touches
the other, and a claim is judged against whichever asset it names.

For discovery, the **earliest registration by `(height, position)` is
canonical**. Every indexer computes that identically without coordinating.

This is a convention, not a rule. Nothing in the rule table privileges the
canonical asset, and `assetList()` flags every registration of a contested mint
so a reader is warned rather than quietly misled.

What it means for a launcher, plainly: **register before you announce**, because
the only way to lose the canonical slot is to let somebody take it first. And
publish your asset_id, because that is the identity a careful buyer checks.

One thing a squatter cannot do is steal your burns. A burn can be claimed once
across the whole ledger (R5), and only under an asset bound to that same mint
(R8) — so a squatted asset can inflate itself, and in doing so it consumes the
burn it cites and gets nothing that anybody has to honour.

## 6. Transactions

### Mint (claim a burn)

One Zcash transaction containing:

* an `OP_RETURN` `CLAIM { asset_id, burn_ref, cmx }` — public
* an Ironwood output: the carrier, to a key the burner controls — private

The burner builds this themselves. Nobody else is involved and nobody else can
redirect it, because nobody else is in the path.

### Whole transfer (1 → 1)

Spend the carrier; the successor is the output in the same action. **Publishes
nothing.** Its amount must equal its predecessor's, so there is nothing to
equivocate about, and the transaction is indistinguishable from any other
Ironwood transaction.

### Split (1 → n, n ≤ 8)

Spend the carrier into several outputs, and publish

    plan_hash = H(ASH1/plan, nullifier_spent ‖ n ‖ (beneficiary_i ‖ amount_i) * n)

in a `PASS` record. This is required, and it is the subtlest rule in the
protocol. Each recipient reads a *different* encrypted memo, so a dishonest
splitter could hand each of them a different division that conserves in
isolation — and every one of them would verify locally. One public commitment
per split makes the division single-valued. A splitter can tell many stories but
can only publish one hash.

The cost is honest and bounded: an observer learns that an ASH split happened at
some height, and learns neither the asset, the parties, the amounts, nor which
notes were involved.

### Destroy

Spend a carrier without a protocol memo in the successor. The lineage ends.

## 7. Rules

| | name | rail | refuses |
|---|---|---|---|
| R1 | VERSION | both | not an ASH1 v1 record |
| R2 | OPCODE | both | undefined opcode or memo kind |
| R3 | SHAPE | both | malformed body, wrong length, non-zero padding |
| R4 | NO_BURN | solana | burn_ref resolves to no finalized burn of the mint |
| R5 | CLAIMED | zcash | an earlier CLAIM already cites this burn |
| R6 | AMOUNT | both | carrier amount ≠ burn × genesis rate |
| R7 | NO_CARRIER | zcash | the CLAIM names a commitment not in its transaction |
| R8 | ASSET | both | unregistered asset, or a burn of a different mint |
| R9 | LINEAGE | zcash | the supplied viewing key opens no carrier there |
| R10 | SUCCESSOR | zcash | the predecessor was never spent by this transaction |
| R11 | CONSERVE | zcash | the plan does not sum to the predecessor amount |
| R12 | PLAN | zcash | this note is not in the declared plan |
| R13 | DEPTH | both | not final |
| R14 | SEALED | zcash | a claim after issuance was sealed |
| R15 | PLANHASH | zcash | a split with no matching public commitment |
| R16 | BINDING | both | a claim that does not spend the note the burner named |

### The transparent claim (v1)

`CLAIM_T` (opcode `0x05`, 50 bytes) credits a transparent address instead of
committing to a shielded note:

    asset_id(8) || burn_ref(16) || recipient hash160(20)

It exists because a shielded claim cannot be built in a browser: it needs a
zero-knowledge proof, a note witness and a tree anchor. A transparent Zcash
transaction needs none of those, so v1 can ship while the shielded path is
built. What it gives up is privacy — the record says publicly who was credited.

R16 applies to both rails. A burn memo naming a t-address may only be claimed
by a `CLAIM_T` crediting that exact address; a burn naming a nullifier may only
be claimed by a `CLAIM` spending that note. Neither can be taken by the other,
and a burn naming nothing can be claimed by nobody.

Because the record names the recipient, a relay that publishes it on somebody's
behalf cannot redirect the credit. It can refuse to publish; it cannot steal.

### R16 and the reserved note

`burn_ref` is `H(solana_signature)` and Solana signatures are public, so citing
a burn proves nothing about having made it. The burn memo therefore names the
nullifier of the note the claim will spend:

    ASH1|<asset_id:16 hex>|<nullifier:64 hex>

and a CLAIM is accepted only when its transaction reveals that nullifier. Every
indexer can check it against the block, no signature is needed, and only the
holder of that note can produce it — a nullifier is revealed exactly once, by
whoever can spend the note.

**Why a nullifier and not the new note's commitment.** Committing to `cmx`
would be the obvious design and it does not work: `orchard 0.15.5` draws an
output's `rseed` inside the transaction builder, and neither
`Builder::add_ironwood_output` nor the PCZT Constructor role exposes a way to
choose it. The PCZT carries an `rseed` field, but it is populated *from* the
note the builder already made. So `cmx` does not exist until the bundle is
built, and cannot be named beforehand. A nullifier is a function of a note the
burner already holds, so it can be computed with no transaction at all.

**The cost.** The note must be reserved between preparing and burning. Spend it
anywhere else and its nullifier is used up, so the burn can no longer be
claimed by anyone, its owner included. The ordering is therefore:

1. choose the note the claim will spend and compute its nullifier
2. burn on Solana, naming that nullifier in the memo
3. publish the CLAIM in a transaction that spends exactly that note

Ties in R5 are broken by `(height, position)`, which is a total order and needs
no first-seen convention.

## 8. Who checks what

This is the part that makes ASH work, and it is worth stating separately.

**The public ledger** replays every `OP_RETURN` and the burns they cite. It
computes, exactly, *how much of the asset has been legitimately issued* — because
a CLAIM is public and the burn amount is public on Solana. It cannot see who
holds anything or what any carrier is worth, and it is not supposed to.

**The holder** walks their own lineage. Their verifier is the only thing that can
check R6, R9, R10, R11, R12 and R15, because those need the encrypted memos.

A burner who inflates the amount in their memo therefore gets a CLAIM the public
ledger accepts — and defrauds only someone who never verifies. Public supply
still counts the honest figure, which is the burn times the rate. The demo prints
both verdicts side by side for exactly this reason.

## 9. Verification algorithm

Given a note you decrypted with your own incoming viewing key, in transaction
`T_k`:

1. Decode the memo. *(from the sender, encrypted to you)*
2. Check `H(ASH1/bene, your address)` is in `plan` at the amount claimed → R12.
   *(derived from your own key)*
3. If `has_prev = 0`: this is a root.
   a. `T_k` must carry a `CLAIM` naming your `cmx` → R7. *(chain)*
   b. Resolve `burn_ref` on Solana → R4, R13. *(chain)*
   c. Check `Σ plan = burn.amount × rate` → R6. *(chain + genesis)*
   d. Check no earlier CLAIM cites this burn → R5. *(public ledger)*
   e. Done.
4. Otherwise, fetch `T_{k-1}` *(chain)* and:
   a. Derive `ivk` from `fvk_prev`; it must decrypt a carrier there → R9.
   b. Check `Σ plan = amount_{k-1}` → R11.
   c. Recompute `nf_{k-1}`; it must appear in `T_k`'s nullifiers → R10.
   d. If you are the primary successor, `rho_k = nf_{k-1}`. *(circuit)*
   e. If `n > 1`, the published `plan_hash` must match → R15.
   f. Recurse.

Cost is `O(length of your lineage)`, not `O(chain)`. No third party is consulted
at any step.

## 10. Privacy, stated exactly

**Private.** Who holds which carrier. Every amount in circulation. Every whole
transfer, completely — no public trace of any kind. Diversified addresses mean
there is no address to cluster.

**Public.** That a burn happened on Solana, for how much, and that *someone*
claimed it on Zcash at a given height. The count of splits, and nothing inside
them. Total issued.

**What a holder learns about the past.** The one-time viewing keys of every prior
hop in *their own* lineage. Each such key opened exactly one note, which is
already spent. They learn the amounts along that chain. They learn nothing about
any other lineage, and past holders learn nothing about future ones.

That last point is the honest cost of client-side validation, and it is the same
cost RGB pays. It is worth saying out loud rather than discovering later.

## 11. What is verified, and what is not

**Verified against primary sources:**

* Orchard is withdrawal-only post-NU6.3; Ironwood is the successor pool —
  ZIP 258, mainnet height 3,428,143.
* Ironwood actions reuse the `OrchardAction` encoding — ZIP 229.
* `enableCrossAddress` bit 2: *"1 = cross-address transfers enabled, the normal
  case for Ironwood-pool actions"* — ZIP 229. So ordinary transfers are legal in
  Ironwood and forbidden in Orchard.
* librustzcash ships NU6.3 support: `orchard 0.15.5`, `zcash_primitives 0.30.1`,
  `zcash_protocol 0.10.6`, `zcash_keys 0.16.1`, `zcash_client_backend 0.24.0`.
* The Solana side: burn parsing, `burn_ref`, and mint scanning run against
  mainnet in `src/solana.js` and are exercised by `test/live-solana.mjs`.

**[verify] before mainnet:**

* The deployed default for `max_datacarrier_bytes`. Note ASH's data output is
  always **zero-valued** — the carrier note holds the value, not the marker — so
  the question of whether a *valued* `OP_RETURN` relays never arises.
* ~~**Action pairing control.**~~ **RESOLVED — see §11.1.**
* Ironwood note-plaintext lead byte and `rcm` derivation (ZIP 2005) when binding
  the real crypto. (Distinct from the *memo* lead byte in §5, which is ZIP 302
  and is settled.)
* Whether `MAX_OUTPUTS = 8` is reachable in practice: pairing by rejection
  sampling costs `k` builds for `k` actions, which is cheap for the 1-in/2-out
  case and progressively worse for a wide split. A wide split may want a builder
  patch rather than resampling.
* Whether ZIP 302's 512-byte memo is unchanged for Ironwood.

### 11.1 Action pairing: resolved

This was the largest open risk, and it is closed. Read against
`orchard 0.15.5`, `src/builder.rs`.

**The problem.** ASH's primary successor is the output sharing an action with
the carrier's spend. The builder has two paths:

* **cross-address disabled** (the Orchard freeze path, ZIP 258): pairing is
  intentional and preserved — *"Only complete pairs are shuffled"* (L1403),
  `pairs.shuffle(&mut rng)` (L1449). But a plain output is rejected outright
  (`BuildError::CrossAddressDisabled`), so you cannot pay another party at all.
  Useless for transfers.
* **cross-address enabled** (the normal Ironwood path): spends and outputs are
  shuffled *independently* — `indexed_spends.shuffle(&mut rng);
  indexed_outputs.shuffle(&mut rng);` (L1508-9) — then zipped. So the caller
  cannot choose which output lands in which action.

**The fix, using only the public API.** `BundleMetadata` exposes both
`spend_action_index(n)` and `output_action_index(n)` (L797, L814), reporting
where each requested spend and output landed *after* randomization. And
`Builder::build` returns an **unproven** bundle — proving is a separate step. So:

    loop {
        let (bundle, meta) = builder.clone().build(&mut rng)?;      // cheap
        if meta.spend_action_index(CARRIER)? == meta.output_action_index(SUCCESSOR)? {
            break bundle;                                           // then prove, once
        }
    }

Rejection sampling over the cheap half. With `k` actions the pairing matches
with probability `1/k`, so the expected cost is `k` builds and exactly one
proof. For an ordinary transfer `k` is 2–3.

**Confirmed by experiment**, not by reasoning — `crypto/tests/pairing.rs` builds
real Ironwood bundles with `BundleVersion::ironwood_v3()` and `Flags::ENABLED`
against orchard 0.15.5:

* a 1-in/1-out transfer paired **after 2 attempts**;
* **17 of 40** single attempts paired unaided, close to the 1-in-2 expected for
  a two-action bundle.

The second figure matters as much as the first: it shows the builder genuinely
is shuffling, so the loop is necessary — and that it terminates fast, so the
loop is cheap. A third test asserts Ironwood accepts cross-address transfers at
all, which is the premise everything else rests on.

**Consequence.** Whole transfers keep their best property — no public trace of
any kind — without needing a plan commitment on every transfer. Had this been
impossible, every transfer would have needed the 38-byte `PASS` commitment that
splits already carry, and ASH would leak a public marker per transfer. It does
not.

**Still to confirm:** that Ironwood's builder (the v6 path) shares this
structure and these accessors, rather than only Orchard's.

## 11.2 Cost of a transfer, measured

`crypto/tests/bundle.rs` builds a real Ironwood transfer, proves it against the
NU6.3 circuit, signs it and finalizes it. On an ordinary laptop:

| step | cost |
|---|---|
| `ProvingKey::build(PostNu6_3)` | **1,486 ms**, once — a wallet builds it at startup, not per transfer |
| build with pinned pairing | **23 ms**, 1 attempt |
| `create_proof` | **708 ms** |
| prepare, sign, finalize | **<1 ms** |
| **per transfer** | **≈731 ms** |

The proof verifies against the NU6.3 verifying key, and a bundle whose real
spend is unsigned refuses to finalize — authorisation is the chain's rule, not
one of ours, which is exactly why ASH does not restate it.

### The assembly path, mapped

`zcash_primitives 0.30.1` carries Ironwood through to a complete transaction,
so none of this needs hand-assembly:

* `TxVersion::V6` with `BranchId::Nu6_3`; `has_ironwood()` is true.
* `TransactionData::from_parts_v6` takes a **separate `ironwood_bundle` field**
  from `orchard_bundle`, and the docs warn that supplying one for the other's
  field is invalid — the flags and domains are protocol-specific.
* The high-level `transaction::builder::Builder` has `add_ironwood_spend` and
  `add_ironwood_output`, and orchestrates the sighash, the transparent bundle
  and fees itself.
* `BuildResult::ironwood_meta()` is public, so the pairing check works at this
  level too.

**Two paths, with different retry costs.** Pairing is randomised either way, so
one of them must be resampled:

| | retry costs | per transfer |
|---|---|---|
| orchard `Builder` directly | one build, **23 ms** — proof is separate | **≈731 ms** |
| `zcash_primitives` `Builder` | a full build *including the proof* | ≈1.5–2.1 s expected |

The high-level path is far simpler and ~2 s is perfectly usable, so a first
wallet should take it. The low-level path is the optimisation, available later
without changing anything the protocol sees.

### Assembly, executed

`crypto/tests/transaction.rs` builds the whole thing: an Ironwood bundle holding
the carrier, a transparent `OP_RETURN` holding the 62-byte CLAIM, proven, signed
and serialised.

    v6 transaction    9,239 bytes
    ironwood actions  2
    data outputs      1, carrying 62 bytes, zero-valued
    per transfer      ~2.3 s, usually 1 attempt

**A carrier cannot pay its own fee.** It is dust, so the note holding it also
carries the ZEC for the fee, and the remainder must come back as change. An ASH
transfer is therefore three outputs, not one: the successor carrier, the change,
and the `OP_RETURN`. A wallet needs a small ZEC balance to move carriers, the
same way any chain needs gas — and the builder is asked what change it wants
rather than hardcoding a fee ZIP 317 may revise.

Two further guards found in the crates, both welcome:

* `add_ironwood_spend` rejects any note that is not `NoteVersion::V3`, with a
  dedicated error. The version trap is guarded at this level too.
* `TransactionData::from_parts_v6` keeps `ironwood_bundle` and `orchard_bundle`
  as separate fields and documents that swapping them is invalid.

Remaining before broadcast: a node to send to.

## 12. Threat model

| attack | stopped by |
|---|---|
| claim a burn that never happened | R4 |
| claim the same burn twice | R5, first by (height, position) |
| mint more than the burn entitles | R6, at the buyer |
| claim naming a note that does not exist | R7 |
| burn a different token | R8 |
| fabricate a predecessor's viewing key | R9 — it decrypts nothing |
| claim a predecessor that was never spent | R10 — no nullifier |
| split out more than went in | R11 |
| hand a buyer a note outside the plan | R12 |
| promise one note to two buyers | R15 — one commitment, one story |
| claim a burn you did not make | R16 — the burner named the note it spends |
| spend someone else's carrier | impossible — it cannot sign |
| double-spend a carrier | impossible — the nullifier set |
| censor a mint | pointless — the burner claims their own burn |

There is no admin key, because there is nowhere in this design to put one.

## 13. Implementation

    src/util.js        bytes, hex, base58
    src/hash.js        tagged hashes, burn_ref, asset_id
    src/envelope.js    public-rail codec, 80-byte budget enforced
    src/memo.js        carrier memo codec, 512-byte budget enforced
    src/rules.js       the sixteen rules and why each exists
    src/indexer.js     public claim ledger, supply, Merkle checkpoints
    src/verify.js      client-side lineage verification
    src/solana.js      real mainnet burn reading and mint scanning
    src/sim.js         a simulated Ironwood, faithful in action structure
    bin/ash.mjs        demo · rules · bytes · burn · scan
    test/              26 tests; every rule has one that makes it fire

The crypto is behind one object (`detect`, `nullifier`). Swapping the simulator
for the real `orchard` crate is a change to `src/sim.js` and nothing else — no
file in `verify.js`, `memo.js`, `envelope.js` or `indexer.js` knows which one it
is talking to.

## 14. Milestones

* **M0** — this repository: protocol, rules, verifier, ledger, live Solana reads.
* **M1** — bind real Ironwood crypto via `orchard 0.15.5`; resolve the action-pairing
  question and record the answer here.
* **M2** — testnet: genesis, a real burn, a real claim, a real transfer.
* **M3** — a wallet that scans for carriers and verifies on receipt.
* **M4** — ZSA conversion when ZIP 226/227 land: fix a height, take the claim
  ledger, issue against it.

## 15. Non-goals

Not a bridge; there is no return path. Not a DEX. Not a general VM — four public
opcodes, one memo kind. Not a claim that Zcash has shielded assets today. It does
not. This is what can be built while that is true.
