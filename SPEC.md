# WAX//1 — sealed assets on Zcash

**Status.** Draft 1. No mainnet deployment. The codec, the rule table, the
indexer, the checkpoint tree and the inclusion proofs in this repository are the
implementation; the two chains they run against are generated from a fixed seed.
Anything not yet implemented is marked *unimplemented*.

---

## 0. What this is

Zcash cannot hold assets. ZIP 226 and ZIP 227 are drafts, and the next network
upgrade does not carry the transaction format they need. Zcash *can* carry data
in transparent transactions today, and that is enough to build an asset ledger
with client-side validation — the same structure RGB uses on Bitcoin, which is
the structure Peter Todd described in 2016 as a **single-use seal**.

A single-use seal is an object that can be closed over a message exactly once.
A UTXO is one: consensus permits it to be spent a single time, forever, with no
help from an indexer. WAX makes every unit of supply live at a UTXO. That one
decision removes the fragile part of every inscription-token design — the
first-seen convention an indexer uses to arbitrate double-spends — and replaces
it with something the chain already enforces perfectly.

Supply enters through a Solana burn and leaves through destruction. Nothing is
custodied at any point, because there is nothing to custody: the Solana side is
a destruction, not a deposit.

## 1. Design principles

1. **Never ask an indexer to decide what consensus already decides.** Ordering,
   uniqueness and spend authorisation come from Zcash.
2. **One encoding per record.** Trailing bytes are a rejection, not slack. Two
   byte strings must never describe the same state transition.
3. **Cheap bytes on the cheap chain.** Anything a verifier can read from the
   Solana transaction lives on Solana. Zcash carries only what Zcash must.
4. **Every rejection cites a number.** Fourteen rules, each with a reason.
5. **No privileged key.** The minter signs transactions. It does not sign rules,
   and the rules do not ask who signed.
6. **Say what is public.** v1 hides who, not how much. Section 10.

## 2. Notation

    H(tag, m)     BIP-340 tagged hash:  SHA256( SHA256(tag) || SHA256(tag) || m )
    ||            byte concatenation
    x[a..b]       bytes a inclusive to b exclusive
    CS(n)         Bitcoin CompactSize, 1/3/5/9 bytes
    LE(n, w)      unsigned little-endian integer in w bytes

Tags in use: `WAX1/burn`, `WAX1/seal`, `WAX1/onetime`, `WAX1/leaf`, `WAX1/node`,
`WAX1/root`.

SHA-256 rather than BLAKE2b because the public rail is Zcash *transparent*
script, which is Bitcoin-derived, and because every verifier already has it in
WebCrypto. The shielded rail (Orchard memos) and any future ZIP-227 issuance use
BLAKE2b with their own personalisation strings, as those specifications require.

## 3. The Solana side

A **burn** is a Solana transaction that:

1. contains a `spl_token::BurnChecked` (or `Burn`) instruction on the mint named
   in the ledger's `PARAM` record, signed by the token account owner;
2. contains a Memo Program instruction, in the same transaction, whose UTF-8
   payload is

       WAX1|<scan key, base58>|<ephemeral key, hex>

3. is **rooted**. Not confirmed — rooted.

The memo is the binding. The burner names the recipient *inside the destruction
itself*, before any minter has seen it. That is what makes minting permissionless
without making it dangerous: there is exactly one Zcash key a valid seal may land
on, and the burner chose it.

The burn is referenced as

    burn_ref = H(WAX1/burn, signature)[0..16]

Sixteen bytes. 128 bits is past any birthday concern for a set this size, and it
saves 48 bytes against citing the 64-byte signature. The `slot` field in a `SEAL`
is a lookup hint, not part of the binding, so a wrong slot costs an indexer a
scan and cannot change an outcome.

For Token-2022 mints with transfer fees or hooks, the burned amount is the amount
the token program actually destroyed, read from the transaction's balance deltas,
never the instruction's argument. *(unimplemented: the simulator emits plain SPL
burns.)*

## 4. The Zcash side

### 4.1 Anchors

An **anchor** is an ordinary spendable transparent output holding a one-time key.
It is the seal. A seal's amount is carried in the ledger, not in the output's
value; the output holds dust (546 zatoshi) and exists in order to be spent
exactly once.

Anchors match envelope amounts positionally: anchor *i* is the *i*-th output of
the transaction that is not a data carrier, counting from zero.

### 4.2 The carrier

The envelope lives in one provably unspendable output. Two profiles:

* **Profile A** — `OP_RETURN <push>`. Preferred. Every WAX record fits in 43
  bytes, well inside any node's data-carrier limit.
* **Profile B** — a bare *m*-of-*n* data carrier, for relay paths that will not
  forward Profile A.

The protocol is carrier-agnostic: the envelope is the payload of the first output
whose script matches a recognised carrier. Consensus does not care which you use
and neither do the rules; check your node's relay policy and pick one. If a
transaction carries two recognised carriers the first wins and the second is
ignored — a record must never be ambiguous.

## 5. The envelope

    offset  size  field
    0       4     magic     "WAX1"
    4       1     version   0x01
    5       1     opcode
    6       ..    body

| opcode | name | body | size |
|---|---|---|---|
| `0x01` | `SEAL` | `burn_ref[16] ‖ LE(slot,6) ‖ CS(amount)` | 29–37 B |
| `0x02` | `PASS` | `LE(n_out,1) ‖ CS(amount) × n_out` | 8–25 B |
| `0x03` | `SNUFF` | — | 6 B |
| `0x04` | `ROOT` | `LE(height,4) ‖ CS(count) ‖ root[32]` | 43 B |
| `0x05` | `PARAM` | `mint[32] ‖ LE(decimals,1) ‖ LE(len,1) ‖ symbol ‖ LE(policy,1)` | 41+ B |

There is no extension opcode and no reserved space. A new opcode changes what
supply means, which is a fork, and should look like one.

What is **not** in the envelope, and where it actually lives:

| absent | provided by |
|---|---|
| owner key | the anchor output's `scriptPubKey` |
| signature | the `scriptSig` that spends the previous anchor |
| input list | the transaction's inputs |
| uniqueness | the UTXO set |
| ephemeral key | the Solana memo (mint), or the spending transaction's input keys (transfer) |

A 1-in/2-out transfer is therefore 13 bytes at typical amounts. The same transfer
as BRC-20-style JSON inside an `ord` envelope is roughly 186, and still needs an
indexer to arbitrate double-spends.

## 6. Validation

Records apply in block order, then transaction order within a block. A record
below `DEPTH = 10` confirmations is **held**, not counted (R13).

### `SEAL`

    R12  the ledger has a PARAM record and the cited burn is of that mint
    R14  the supply is not finalised (policy bit 0)
    R4   burn_ref resolves to a rooted burn
    R5   that burn_ref has never been sealed before, in the whole history
    R6   envelope amount == burned amount, exactly
    R7   anchor 0 exists and is spendable
    R8   anchor 0's key hash == the key hash the burner named in the memo

Effects: a seal of that amount is created at the anchor, and `burn_ref` is marked
claimed permanently — including if the seal is later destroyed.

### `PASS`

    R9   the transaction spends at least one live seal
    R11  n_out == the number of anchor outputs present
    R10  Σ outputs == Σ inputs

Effects: every input seal dies; one new seal per anchor, in order.

Authorisation is not a rule. A seal moves only by spending its anchor, and only
its key can do that. If the spender could not sign, there is no transaction.

### `SNUFF`

    R9   the transaction spends at least one live seal

Effects: every input seal dies. Supply falls and does not return. The burns those
seals came from stay claimed (R5) forever.

### `ROOT`

Informational. A verifier recomputes the root and either agrees or ignores the
record. Publishing a wrong checkpoint is not an attack, it is litter.

### `PARAM`

Binds the ledger to one Solana mint with its decimals, symbol and policy bits:
bit 0 seals the supply (no further `SEAL`), bit 1 declares the memo rail
required. A different mint is a different ledger, not a bigger one.

### Rule table

| | name | refuses |
|---|---|---|
| R1 | VERSION | not a WAX1 v1 envelope |
| R2 | OPCODE | undefined opcode |
| R3 | SHAPE | malformed body, or trailing bytes |
| R4 | NO_BURN | burn_ref resolves to no rooted burn |
| R5 | CLAIMED | that burn is already sealed |
| R6 | AMOUNT | sealed amount ≠ burned amount |
| R7 | ANCHOR | anchor missing or unspendable |
| R8 | BINDING | anchor key ≠ the key the burner committed to |
| R9 | NO_INPUT | spends no live seal |
| R10 | CONSERVE | outputs do not sum to inputs |
| R11 | ARITY | n_out disagrees with the anchors present |
| R12 | ASSET | unregistered or mismatched asset |
| R13 | DEPTH | not yet final |
| R14 | SEALED | SEAL after the supply was finalised |

## 7. Invariants

    sealed − destroyed = supply
    sealed + unclaimed = burned
    supply ≤ burned                      at every height
    one burn_ref → at most one seal      for the life of the ledger
    one anchor   → at most one spend     enforced by consensus

The first two are checked continuously by the reference indexer and recomputed
after every record, including refused ones.

## 8. State root and checkpoints

Leaves are the live seals sorted by outpoint, so the root is a function of the
set and not of arrival order:

    leaf_i = H(WAX1/leaf, txid ‖ LE(vout,4) ‖ LE(amount,8) ‖ keyhash)
    node   = H(WAX1/node, left ‖ right)       an odd level duplicates the last
    root   = H(WAX1/root, LE(count,4) ‖ merkle_root)

A Merkle tree rather than a running hash, because a checkpoint is only useful if
it can prove one seal to a wallet that never downloaded the rest. A wallet syncs
from a checkpoint it trusts plus `log₂(n)` hashes per seal it owns — not from
genesis, and not from an API it has to believe.

Anyone may publish a `ROOT`. Nobody has to.

## 9. Keys

Every seal lands on a **one-time key**, in the shape of BIP-352 silent payments:

    P = (v·R + S)·G          keyhash = HASH160(P)

where `S` is the recipient's static scan key, published once as a `wax1…` string,
and `R` is an ephemeral key — carried in the Solana memo for a mint, and taken
from the spending transaction's own input keys for a transfer, which costs zero
additional bytes.

Consequences: no address is ever reused; two seals held by the same person are
not linkable on chain; a wallet finds its own seals by scanning ephemeral keys
against its scan key, and nobody else can.

*(The reference simulator substitutes a keyed hash `H(WAX1/onetime, scan ‖ epk)`
for the ECDH step, so that `scan` in the console performs the real derivation
shape without shipping a secp256k1 implementation. Production requires the actual
curve operation.)*

### The memo rail

The **opening** of a seal — amount, ephemeral key, wallet metadata — travels to
the recipient in a 512-byte encrypted Orchard memo attached to a shielded note
sent alongside the transfer. That channel exists on Zcash mainnet today. It is
the one piece of infrastructure this design space has and nobody else does, and
it means a recipient learns about their seal privately rather than by scraping a
public API. *(unimplemented in this repository.)*

## 10. Privacy, stated exactly

**Private in v1.** Which person holds which seal. Every anchor is a fresh
one-time key, with no address reuse and no cluster to build.

**Public in v1.** Amounts, and the transfer graph. An observer sees value moving
between one-time keys and can follow the shape of it. Claiming otherwise would be
a lie anyone could check in an afternoon.

**v2.** Replace plaintext amounts with Pedersen commitments plus range proofs.
Supply stays auditable — the commitments must sum to the burns they cite — while
individual amounts stop being readable. Graph privacy needs more than that, which
is the honest reason this is versioned rather than announced.

## 11. Reorgs

Records apply at depth 10; below that they are held, and shown as held. A reorg
deeper than 10 blocks invalidates a checkpoint, which is why checkpoints carry
their height and why a verifier recomputes rather than trusts. Solana burns must
be rooted, which is a stronger condition than confirmed and is not subject to the
same question.

## 12. When shielded assets ship

Conversion needs no vote, no snapshot committee and no bridge:

1. Fix a Zcash height *h* in a `PARAM` update, which also sets policy bit 0.
2. Every verifier computes the state root at *h*. They all get the same one.
3. The set of live seals at *h* **is** the issuance table. Its total is exactly
   the burns those seals cite.
4. Issue under ZIP 227 against that table, and finalise.

Until then a seal is a live output on Zcash mainnet, which is a stronger claim
than a ticket for a future airdrop.

## 13. Threat model

The minter key is assumed hostile and funded. It can publish any transaction it
likes and every one of them will confirm, because Zcash consensus has no opinion
about WAX. Each attack below is implemented in the reference simulator, and each
is refused by exactly one rule:

| attack | outcome |
|---|---|
| seal an invented burn | R4 |
| seal a real burn for 10× | R6 |
| seal a real burn to itself | R8 |
| seal a burn that is already sealed | R5 |
| spend one seal, pay out three | R10 |
| pad a valid envelope with a byte | R3 |
| spend someone else's seal | impossible — it cannot sign the anchor |
| double-spend a seal | impossible — consensus refuses the second spend |

What the minter **can** do: refuse to mint. Minting is permissionless, so anyone
else may publish the `SEAL`, and because the burner named the recipient a
competing minter cannot redirect it. Censorship costs the censor a fee and buys
nothing.

What nobody can do: change the rules retroactively. There is no admin key in this
design because there is nowhere to put one.

## 14. Against inscription-as-NFT

| | inscription-as-NFT | WAX |
|---|---|---|
| unit | one indivisible record per burn | a divisible seal |
| double-spend | indexer convention, first seen wins | the UTXO set |
| transfer | undefined | `PASS`, m → n |
| ownership | a reused transparent address | a one-time key per seal |
| delivery | read the chain and hope | encrypted Orchard memo |
| record size | ~200 B of JSON | 37 B to mint, 13 to move |
| sync | rebuild from genesis | checkpoint + `log₂(n)` hashes |
| failure modes | prose | fourteen numbered rules |
| reorgs | ambiguous | held below depth 10 |

The observation that Zcash accepts inscriptions today is prior art, and a good
one. What changes here is what gets inscribed.

## 15. Reference implementation

    web/core/util.js      bytes, CompactSize, base58
    web/core/hash.js      tagged hashes, base58check
    web/core/codec.js     encode / decode, byte spans for the inspector
    web/core/rules.js     the fourteen rules and why each exists
    web/core/indexer.js   the state machine, the Merkle root, inclusion proofs
    web/core/sim.js       two simulated chains from a fixed seed
    node/wax.js           rebuild · rules · hexdump

The browser terminal imports exactly these modules. If the page and
`npm run rebuild` ever print different state roots, one of them is lying.

## 16. Non-goals

Not a bridge — there is no return path and there should not be one. Not a DEX.
Not a general virtual machine: five opcodes, and the fifth is a name tag. Not a
claim that Zcash has shielded assets today. It does not. This is what can be
built while that is true.
