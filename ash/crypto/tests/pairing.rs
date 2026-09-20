//! Does ASH's canonical-successor rule survive the stock orchard builder?
//!
//! ASH needs the carrier's spend and its successor's output to land in the SAME
//! Ironwood action, because the circuit sets a created note's rho to the
//! nullifier of the note spent alongside it. That is what makes "the note that
//! replaced this note" a fact rather than a convention.
//!
//! The builder deliberately works against us. With cross-address transfers
//! enabled — the only mode that can pay another party — it shuffles spends and
//! outputs independently and then zips them, precisely so that action position
//! reveals nothing:
//!
//!     indexed_spends.shuffle(&mut rng);
//!     indexed_outputs.shuffle(&mut rng);
//!
//! SPEC.md §11.1 claims this is survivable without forking the crate, by
//! rejection sampling: `BundleMetadata` reports where each requested spend and
//! output actually landed, and `build()` returns an UNPROVEN bundle, so the
//! retry loop runs over the cheap half and the expensive proof is computed once
//! at the end.
//!
//! This test is that claim, executed.

use orchard::{
    builder::{Builder, BundleType},
    bundle::{BundleVersion, Flags},
    keys::{FullViewingKey, Scope, SpendingKey},
    note::{ExtractedNoteCommitment, Note, NoteVersion, RandomSeed, Rho},
    tree::{MerkleHashOrchard, MerklePath},
    value::NoteValue,
};
use rand::rngs::OsRng;

const VALUE: u64 = 5460;

/// A note plus a merkle path whose root we can use as the bundle anchor.
fn spendable(fvk: &FullViewingKey) -> (Note, MerklePath) {
    let recipient = fvk.address_at(0u32, Scope::External);

    // Any canonical field element works as the rho of the note we are about to
    // spend; on chain it would be the nullifier of its own predecessor.
    let mut seed = [7u8; 32];
    seed[31] &= 0x3f;
    let rho = Rho::from_bytes(&seed).unwrap();
    let rseed = loop {
        let mut candidate = [0u8; 32];
        getrandom::getrandom(&mut candidate).unwrap();
        if let Some(r) = Option::<RandomSeed>::from(RandomSeed::from_bytes(candidate, &rho)) {
            break r;
        }
    };
    let note = Note::from_parts(recipient, NoteValue::from_raw(VALUE), rho, rseed, NoteVersion::V3)
        .unwrap();

    let auth_path = [MerkleHashOrchard::from_cmx(&ExtractedNoteCommitment::from(
        note.commitment(),
    )); 32];
    let path = MerklePath::from_parts(0, auth_path);
    (note, path)
}

/// One attempt: build a 1-in/1-out Ironwood bundle and report whether the
/// spend and the output landed in the same action.
fn attempt(fvk: &FullViewingKey, note: Note, path: MerklePath, to: &FullViewingKey) -> Option<bool> {
    let anchor = path.root(ExtractedNoteCommitment::from(note.commitment()));

    let mut builder = Builder::new(
        BundleType::Transactional { bundle_required: false, pad_to_minimum: None },
        BundleVersion::ironwood_v3(),
        Flags::ENABLED, // cross-address enabled: the mode a real transfer uses
        anchor,
    )
    .expect("ironwood v3 with cross-address transfers must be representable");

    builder.add_spend(fvk.clone(), note, path).expect("spend");
    builder
        .add_output(None, to.address_at(0u32, Scope::External), NoteValue::from_raw(VALUE), [0u8; 512])
        .expect("output");

    // build() is the cheap half — it produces an UNPROVEN bundle. The proof is
    // a separate, expensive step, which is why retrying here costs so little.
    let (_bundle, meta) = builder.build::<i64>(OsRng).expect("build").expect("non-empty");
    Some(meta.spend_action_index(0)? == meta.output_action_index(0)?)
}

#[test]
fn ironwood_allows_cross_address_transfers() {
    // The premise. If this fails, ASH cannot transfer at all in this pool.
    let anchor = orchard::Anchor::empty_tree();
    assert!(
        Builder::new(
            BundleType::Transactional { bundle_required: false, pad_to_minimum: None },
            BundleVersion::ironwood_v3(),
            Flags::ENABLED,
            anchor,
        )
        .is_ok(),
        "Ironwood must accept cross-address transfers, per ZIP 229 flags bit 2"
    );
}

#[test]
fn pairing_can_be_pinned_by_rejection_sampling() {
    let alice = FullViewingKey::from(&SpendingKey::from_bytes([1u8; 32]).unwrap());
    let bob = FullViewingKey::from(&SpendingKey::from_bytes([2u8; 32]).unwrap());

    // The builder randomises pairing, so a single attempt is a coin flip over
    // the number of actions. Retry until the carrier's spend and its
    // successor's output share an action.
    const LIMIT: usize = 64;
    let mut attempts = 0usize;
    let mut paired = false;
    for _ in 0..LIMIT {
        attempts += 1;
        let (note, path) = spendable(&alice);
        if attempt(&alice, note, path, &bob).expect("metadata for a requested spend and output") {
            paired = true;
            break;
        }
    }

    assert!(
        paired,
        "no same-action pairing in {LIMIT} attempts — SPEC.md §11.1 would need revising"
    );
    assert!(
        attempts <= LIMIT,
        "pairing took {attempts} attempts; the spec claims a handful for a 2-action bundle"
    );
    eprintln!("paired after {attempts} attempt(s)");
}

#[test]
fn pairing_is_actually_random_without_the_loop() {
    // Guard against a false positive above: if the builder happened to be
    // deterministic, the retry loop would be pointless and the spec's reasoning
    // wrong. Over many single attempts we expect both outcomes to occur.
    let alice = FullViewingKey::from(&SpendingKey::from_bytes([3u8; 32]).unwrap());
    let bob = FullViewingKey::from(&SpendingKey::from_bytes([4u8; 32]).unwrap());

    let mut matched = 0;
    let trials = 40;
    for _ in 0..trials {
        let (note, path) = spendable(&alice);
        if attempt(&alice, note, path, &bob).unwrap() {
            matched += 1;
        }
    }
    eprintln!("{matched}/{trials} single attempts paired");
    assert!(matched > 0, "pairing never occurs — the retry loop cannot terminate");
    assert!(
        matched < trials,
        "pairing always occurs — the builder is not shuffling, and the spec's caution is misplaced"
    );
}
