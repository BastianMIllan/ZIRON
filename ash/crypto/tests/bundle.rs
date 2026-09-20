//! A complete Ironwood transfer bundle: built with pinned action pairing,
//! proven, signed and finalized.
//!
//! This is the step that turns ASH from a specification into something that can
//! be put on a chain. It does not broadcast — assembling the v6 transaction and
//! sending it needs a node — but everything up to a finalized, authorized
//! bundle happens here, against orchard 0.15.5, with the real circuit.
//!
//! Proving is the expensive part and is deliberately measured: a protocol whose
//! transfers take a minute each is a different product from one whose transfers
//! take a second, and the number belongs in the spec rather than in folklore.

use std::time::Instant;

use orchard::{
    builder::{Builder, BundleType},
    bundle::{BundleVersion, Flags},
    circuit::{OrchardCircuitVersion, ProvingKey, VerifyingKey},
    keys::{FullViewingKey, Scope, SpendAuthorizingKey, SpendingKey},
    note::{ExtractedNoteCommitment, Note, NoteVersion, RandomSeed, Rho},
    tree::{MerkleHashOrchard, MerklePath},
    value::NoteValue,
};
use rand::rngs::OsRng;

const VALUE: u64 = 5460;
/// NU6.3 and later. The circuit that carries the cross-address constraint.
const CIRCUIT: OrchardCircuitVersion = OrchardCircuitVersion::PostNu6_3;

fn spendable(fvk: &FullViewingKey, tag: u8) -> (Note, MerklePath) {
    let recipient = fvk.address_at(0u32, Scope::External);
    let mut seed = [tag; 32];
    seed[31] &= 0x3f;
    let rho = Rho::from_bytes(&seed).unwrap();
    let rseed = loop {
        let mut c = [0u8; 32];
        getrandom::getrandom(&mut c).unwrap();
        if let Some(r) = Option::<RandomSeed>::from(RandomSeed::from_bytes(c, &rho)) {
            break r;
        }
    };
    let note =
        Note::from_parts(recipient, NoteValue::from_raw(VALUE), rho, rseed, NoteVersion::V3).unwrap();
    let cmx = ExtractedNoteCommitment::from(note.commitment());
    let path = MerklePath::from_parts(0, [MerkleHashOrchard::from_cmx(&cmx); 32]);
    (note, path)
}

#[test]
fn a_transfer_bundle_proves_signs_and_verifies() {
    let alice_sk = SpendingKey::from_bytes([11u8; 32]).unwrap();
    let alice = FullViewingKey::from(&alice_sk);
    let ask = SpendAuthorizingKey::from(&alice_sk);
    let bob = FullViewingKey::from(&SpendingKey::from_bytes([12u8; 32]).unwrap());

    // ── proving key ──────────────────────────────────────────────────
    // Built once and reusable for every transfer thereafter. A wallet builds
    // it at startup or ships it; it is not a per-transaction cost.
    let t = Instant::now();
    let pk = ProvingKey::build(CIRCUIT);
    let pk_ms = t.elapsed().as_millis();
    eprintln!("proving key built in {pk_ms} ms");

    // ── build, with the carrier's spend pinned to its successor's output ──
    let t = Instant::now();
    let mut attempts = 0usize;
    let (bundle, _meta) = loop {
        attempts += 1;
        assert!(attempts < 64, "pairing never converged");
        let (note, path) = spendable(&alice, 11);
        let anchor = path.root(ExtractedNoteCommitment::from(note.commitment()));
        let mut b = Builder::new(
            BundleType::Transactional { bundle_required: false, pad_to_minimum: None },
            BundleVersion::ironwood_v3(),
            Flags::ENABLED,
            anchor,
        )
        .unwrap();
        b.add_spend(alice.clone(), note, path).unwrap();
        b.add_output(
            None,
            bob.address_at(0u32, Scope::External),
            NoteValue::from_raw(VALUE),
            [0u8; 512],
        )
        .unwrap();
        let (bundle, meta) = b.build::<i64>(OsRng).unwrap().unwrap();
        // The ASH rule: the successor must be the output sharing an action with
        // the carrier's spend, so that its rho is that spend's nullifier.
        if meta.spend_action_index(0) == meta.output_action_index(0) {
            break (bundle, meta);
        }
    };
    let build_ms = t.elapsed().as_millis();
    eprintln!("bundle built in {build_ms} ms over {attempts} attempt(s)");

    // ── prove ────────────────────────────────────────────────────────
    let t = Instant::now();
    let proven = bundle.create_proof(&pk, OsRng).expect("proof");
    let prove_ms = t.elapsed().as_millis();
    eprintln!("proof created in {prove_ms} ms");

    // ── sign and finalize ────────────────────────────────────────────
    let sighash = [0u8; 32]; // in a real transaction, the v6 sighash
    let t = Instant::now();
    let authorized = proven
        .prepare(OsRng, sighash)
        .sign(OsRng, &ask)
        .finalize()
        .expect("every spend must be signed");
    let sign_ms = t.elapsed().as_millis();
    eprintln!("signed and finalized in {sign_ms} ms");

    // ── what a verifier would do ─────────────────────────────────────
    let vk = VerifyingKey::build(CIRCUIT);
    authorized
        .verify_proof(&vk)
        .expect("the proof must verify against the NU6.3 verifying key");

    let actions = authorized.actions().len();
    assert!(actions >= 2, "a transactional bundle pads to at least two actions");
    eprintln!(
        "AUTHORIZED: {actions} actions, proof verifies. \
         one-off key {pk_ms} ms; per transfer {} ms",
        build_ms + prove_ms + sign_ms
    );

    // Every action carries a nullifier and a commitment, which is exactly what
    // an ASH indexer and an ASH verifier read off the chain.
    for action in authorized.actions() {
        assert_eq!(action.nullifier().to_bytes().len(), 32);
        assert_eq!(action.cmx().to_bytes().len(), 32);
    }
}

#[test]
fn an_unsigned_bundle_cannot_be_finalized() {
    // Authorisation is not an ASH rule — it is the chain's. A carrier moves only
    // by spending its anchor note, and that requires the spend authorizing key.
    // This asserts the crate enforces it, which is what ASH leans on.
    let alice_sk = SpendingKey::from_bytes([13u8; 32]).unwrap();
    let alice = FullViewingKey::from(&alice_sk);
    let bob = FullViewingKey::from(&SpendingKey::from_bytes([14u8; 32]).unwrap());
    let pk = ProvingKey::build(CIRCUIT);

    let (note, path) = spendable(&alice, 13);
    let anchor = path.root(ExtractedNoteCommitment::from(note.commitment()));
    let mut b = Builder::new(
        BundleType::Transactional { bundle_required: false, pad_to_minimum: None },
        BundleVersion::ironwood_v3(),
        Flags::ENABLED,
        anchor,
    )
    .unwrap();
    b.add_spend(alice.clone(), note, path).unwrap();
    b.add_output(None, bob.address_at(0u32, Scope::External), NoteValue::from_raw(VALUE), [0u8; 512])
        .unwrap();
    let (bundle, _) = b.build::<i64>(OsRng).unwrap().unwrap();

    let unsigned = bundle
        .create_proof(&pk, OsRng)
        .unwrap()
        .prepare(OsRng, [0u8; 32]);
    assert!(
        unsigned.finalize().is_err(),
        "a bundle with an unsigned real spend must not finalize"
    );
}
