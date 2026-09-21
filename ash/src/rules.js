// ASH — the rule table.
//
// Every rejection cites one of these. A protocol whose failure modes are
// unnamed is a protocol whose failure modes are unaudited: when two verifiers
// disagree, the argument has to be about a number.
//
// Nothing here can be bent by holding a key. There is no issuer key in ASH —
// a burner mints their own carrier — so there is no signature these rules could
// defer to even if they wanted to.

export const RULES = {
  R1: {
    code: 'R1', name: 'VERSION', rail: 'both',
    short: 'not an ASH1 v1 record',
    why: 'Four magic bytes and a version, on both rails. A verifier that meets a version it does not know must ignore the record rather than guess; guessing is how two verifiers end up with two ledgers.',
  },
  R2: {
    code: 'R2', name: 'OPCODE', rail: 'both',
    short: 'undefined opcode or memo kind',
    why: 'Four public opcodes and one memo kind exist. There is no reserved extension space, because a new opcode changes what supply means, and that is a fork rather than an upgrade.',
  },
  R3: {
    code: 'R3', name: 'SHAPE', rail: 'both',
    short: 'malformed body, wrong length, or non-zero padding',
    why: 'Exactly one encoding per record. On the public rail the body length is fixed per opcode; in a memo everything after the payload must be zero. Otherwise one note could carry two meanings.',
  },
  R4: {
    code: 'R4', name: 'NO_BURN', rail: 'solana',
    short: 'burn_ref resolves to no finalized burn of the registered mint',
    why: 'The cited Solana transaction must exist, be finalized, succeed, and contain a burn of this asset\'s mint signed by the token owner. This is the rule that makes supply mean something.',
  },
  R5: {
    code: 'R5', name: 'CLAIMED', rail: 'zcash',
    short: 'an earlier CLAIM already cites this burn',
    why: 'One burn, one carrier, forever. Because carriers are shielded, this is the reason the CLAIM marker is public at all: without it a burner could mint two carriers from one burn and sell both, and neither buyer could see the other. Ties are broken by (height, position), which is total and needs no first-seen convention.',
  },
  R6: {
    code: 'R6', name: 'AMOUNT', rail: 'both',
    short: 'carrier amount does not equal burned amount times the genesis rate',
    why: 'Not greater, not lesser, not rounded up. The rate is fixed at genesis and cannot be renegotiated, so issuance is a function of destruction and nothing else.',
  },
  R7: {
    code: 'R7', name: 'NO_CARRIER', rail: 'zcash',
    short: 'the commitment named by the CLAIM is not an output of that transaction',
    why: 'A CLAIM must name a carrier that exists in the same transaction. A marker pointing at a note that was never created is a claim on nothing, and would let a burner reserve a burn without minting.',
  },
  R8: {
    code: 'R8', name: 'ASSET', rail: 'both',
    short: 'unregistered asset, or the burn is of a different mint',
    why: 'Every asset is bound to one Solana mint by a genesis record. Point a claim at another mint and you get another asset, not a bigger one.',
  },
  R9: {
    code: 'R9', name: 'LINEAGE', rail: 'zcash',
    short: 'the predecessor note does not decrypt under the supplied viewing key',
    why: 'The memo hands you the predecessor\'s full viewing key. If that key does not in fact decrypt a carrier in the named transaction, the lineage is fabricated. A forged key cannot decrypt a note it does not own.',
  },
  R10: {
    code: 'R10', name: 'SUCCESSOR', rail: 'zcash',
    short: 'the note is not the same-action successor of the spent carrier',
    why: 'Ironwood sets a created note\'s rho to the nullifier of the note spent in the same action. So "the note that replaced this one" is fixed by the circuit, not chosen by an indexer. A sibling output is valid only when the primary successor\'s plan declares it.',
  },
  R11: {
    code: 'R11', name: 'CONSERVE', rail: 'zcash',
    short: 'the plan does not sum to the predecessor amount',
    why: 'Transfers move value, they do not create it. Supply changes at exactly two doors: a CLAIM against a burn opens one, destroying a carrier closes one.',
  },
  R12: {
    code: 'R12', name: 'PLAN', rail: 'zcash',
    short: 'this note is not in the declared plan, or its amount disagrees',
    why: 'Each carrier must appear in the plan its predecessor declared, at the amount it claims. Otherwise a sender could show each recipient a different division of the same note.',
  },
  R13: {
    code: 'R13', name: 'DEPTH', rail: 'both',
    short: 'not final',
    why: 'Zcash records apply at a confirmation depth; Solana burns must be finalized, not merely confirmed. State that can be reorganised away is state that cannot be checkpointed.',
  },
  R14: {
    code: 'R14', name: 'SEALED', rail: 'zcash',
    short: 'a claim after the asset was sealed',
    why: 'Genesis policy bit 0 closes issuance permanently. After that the only legal supply change is downward.',
  },
  R15: {
    code: 'R15', name: 'PLANHASH', rail: 'zcash',
    short: 'a split without a matching public plan commitment',
    why: 'Recipients of a split each read their own encrypted memo, so without one public commitment a splitter could show each of them a different division of the same carrier and both would verify. The commitment makes the division single-valued. A whole transfer needs none, because a single successor has nothing to equivocate about.',
  },
  R16: {
    code: 'R16', name: 'BINDING', rail: 'both',
    short: 'a claim the burner did not authorise',
    why: 'burn_ref is the hash of a public Solana signature, so anyone watching the chain can cite a burn they did not make. Without a binding the first CLAIM to land wins and R5 makes that permanent, which turns every burn into a race the burner can lose to a bot. The burn memo therefore names what may claim it, and a CLAIM is accepted only when it matches. A transparent claim (v1) names a t-address and must credit exactly that address. A shielded claim (v2) names the nullifier of the note the claim will spend, and the transaction must reveal it. Only the note holder can produce it, and a nullifier can be revealed exactly once. It names a nullifier rather than the new note commitment because a commitment is not knowable in advance: the transaction builder draws the output rseed itself and exposes no way to choose it, so cmx does not exist until the bundle is built. The cost is that the note must be reserved between preparing and burning: spend it elsewhere and its nullifier is used up, so the burn can no longer be claimed by anyone, its owner included.',
  },
};

export const ruleOf = (code) => RULES[code] ?? { code, name: 'UNKNOWN', short: code, why: '' };
export const RULE_LIST = Object.values(RULES);
