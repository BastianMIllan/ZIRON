// WAX — the rule table.
//
// Every rejection cites one of these codes. A protocol whose failure modes are
// unnamed is a protocol whose failure modes are unaudited: if two indexers ever
// disagree, the argument has to be about a numbered rule, not about vibes.
//
// Nothing here can be bent by whoever holds a key. The minter key signs
// transactions; it does not sign the rules.

export const RULES = {
  R1: {
    code: 'R1', name: 'VERSION',
    short: 'not a WAX1 v1 envelope',
    why: 'Four magic bytes and a version. An indexer that meets a version it does not know must ignore the record rather than guess: guessing is how two indexers end up with two ledgers.',
  },
  R2: {
    code: 'R2', name: 'OPCODE',
    short: 'undefined opcode',
    why: 'Five opcodes exist. There is no reserved extension space, because a new opcode changes what the supply means and that is a fork, not an upgrade.',
  },
  R3: {
    code: 'R3', name: 'SHAPE',
    short: 'malformed body, or trailing bytes',
    why: 'Exactly one encoding per record. Trailing bytes are rejected so that two different byte strings can never describe the same state transition.',
  },
  R4: {
    code: 'R4', name: 'NO_BURN',
    short: 'burn_ref resolves to no rooted Solana burn',
    why: 'The cited burn must exist, be rooted, burn the registered mint, and be signed by the token owner. This is the rule that makes supply mean something.',
  },
  R5: {
    code: 'R5', name: 'CLAIMED',
    short: 'that burn is already sealed',
    why: 'One burn, one seal, forever — including burns whose seal was later destroyed. Without this the same destruction could be sold twice.',
  },
  R6: {
    code: 'R6', name: 'AMOUNT',
    short: 'sealed amount does not equal burned amount',
    why: 'Not greater, not lesser, not rounded. The 10x forgery dies here.',
  },
  R7: {
    code: 'R7', name: 'ANCHOR',
    short: 'anchor output missing or not spendable',
    why: 'A seal lives on a real, spendable transparent output. If there is nothing to spend, there is nothing to own, and uniqueness would have to be adjudicated by an indexer instead of by consensus.',
  },
  R8: {
    code: 'R8', name: 'BINDING',
    short: 'anchor key is not the key the burner committed to',
    why: 'The burner names the recipient inside the burn transaction itself. So the minter cannot redirect a seal, and a racing minter cannot steal one: there is exactly one address a valid seal may land on.',
  },
  R9: {
    code: 'R9', name: 'NO_INPUT',
    short: 'transfer spends no live seal',
    why: 'A PASS is only meaningful over seals. Spending unrelated coins with a WAX envelope attached is noise, and noise is discarded rather than interpreted.',
  },
  R10: {
    code: 'R10', name: 'CONSERVE',
    short: 'outputs do not sum to inputs',
    why: 'Transfers move value, they do not create it. Supply changes at exactly two doors: SEAL opens one against a burn, SNUFF closes one.',
  },
  R11: {
    code: 'R11', name: 'ARITY',
    short: 'n_out disagrees with the anchors present',
    why: 'The envelope says how the amount divides; the transaction says who gets each part. If those two disagree the record is ambiguous, and ambiguity is rejected rather than resolved.',
  },
  R12: {
    code: 'R12', name: 'ASSET',
    short: 'unregistered or mismatched asset',
    why: 'Every ledger is parameterised by one Solana mint, declared in a PARAM record. Point it at another mint and you get another ledger, not a bigger one.',
  },
  R13: {
    code: 'R13', name: 'DEPTH',
    short: 'not yet final',
    why: 'Records below the confirmation depth are held, not applied. State that can be reorganised away is state that cannot be checkpointed.',
  },
  R14: {
    code: 'R14', name: 'SEALED',
    short: 'SEAL after the supply was finalised',
    why: 'Policy bit 0 closes the mint permanently. After that the only legal supply change is downward.',
  },
};

export const ruleOf = (code) => RULES[code] ?? { code, name: 'UNKNOWN', short: code, why: '' };
