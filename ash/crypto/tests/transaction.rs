//! A complete Zcash v6 transaction carrying an ASH record.
//!
//! This is the last piece before broadcast. It assembles the two rails into one
//! transaction: the shielded Ironwood bundle that holds the carrier, and the
//! transparent `OP_RETURN` that holds the public record. It proves, signs and
//! serialises, and the resulting bytes are what a node would be handed.
//!
//! Nothing here is broadcast. The point is that the bytes exist and are
//! well-formed, so that pointing this at a node is a configuration change.

use std::time::Instant;

use orchard::{
    keys::{FullViewingKey, Scope, SpendAuthorizingKey, SpendingKey},
    note::{ExtractedNoteCommitment, Note, NoteVersion, RandomSeed, Rho},
    tree::{MerkleHashOrchard, MerklePath},
    value::NoteValue,
};
use rand::rngs::OsRng;
use sapling_crypto::prover::mock::{MockOutputProver, MockSpendProver};
use zcash_primitives::transaction::{
    builder::{BuildConfig, Builder, BundlePadding},
    fees::zip317,
    TxVersion,
};
use zcash_protocol::{
    consensus::{BlockHeight, BranchId, MainNetwork},
    memo::MemoBytes,
    value::Zatoshis,
};

/// Dust, the value an anchor note carries. The asset amount lives in the memo.
const DUST: u64 = 5460;
/// Enough ZEC alongside the carrier to cover the fee. A wallet needs a little
/// ZEC to move a carrier, the same way any chain needs gas.
const FUNDING: u64 = 200_000;

/// A 62-byte ASH CLAIM record, exactly as `ash/src/envelope.js` encodes one.
fn ash_claim_record() -> Vec<u8> {
    let mut v = Vec::with_capacity(62);
    v.extend_from_slice(b"ASH1"); // magic
    v.push(0x01); // version
    v.push(0x02); // opcode: CLAIM
    v.extend_from_slice(&[0xa1; 8]); // asset_id
    v.extend_from_slice(&[0xb2; 16]); // burn_ref
    v.extend_from_slice(&[0xc3; 32]); // cmx of the carrier in this transaction
    v
}

fn note_for(fvk: &FullViewingKey, value: u64, tag: u8) -> (Note, MerklePath) {
    let recipient = fvk.address_at(0u32, Scope::External);
    let mut seed = [tag; 32];
    seed[31] &= 0x3f; // keep it inside the Pallas base field
    let rho = Rho::from_bytes(&seed).unwrap();
    let rseed = loop {
        let mut c = [0u8; 32];
        getrandom::getrandom(&mut c).unwrap();
        if let Some(r) = Option::<RandomSeed>::from(RandomSeed::from_bytes(c, &rho)) {
            break r;
        }
    };
    let note =
        Note::from_parts(recipient, NoteValue::from_raw(value), rho, rseed, NoteVersion::V3).unwrap();
    let cmx = ExtractedNoteCommitment::from(note.commitment());
    (note, MerklePath::from_parts(0, [MerkleHashOrchard::from_cmx(&cmx); 32]))
}

#[test]
fn a_v6_transaction_carries_both_rails() {
    let alice_sk = SpendingKey::from_bytes([21u8; 32]).unwrap();
    let alice = FullViewingKey::from(&alice_sk);
    let ask = SpendAuthorizingKey::from(&alice_sk);
    let bob = FullViewingKey::from(&SpendingKey::from_bytes([22u8; 32]).unwrap());

    let record = ash_claim_record();
    assert_eq!(record.len(), 62, "a CLAIM record is 62 bytes");

    let (note, path) = note_for(&alice, DUST + FUNDING, 21);
    let anchor = path.root(ExtractedNoteCommitment::from(note.commitment()));

    let mut memo = [0u8; 512];
    memo[0] = 0xff; // ZIP 302: arbitrary binary, not text
    memo[1..5].copy_from_slice(b"ASH1");

    let height = BlockHeight::from_u32(3_520_000);
    let fee_rule = zip317::FeeRule::standard();

    // A carrier is dust, so the note that holds it also carries the ZEC that
    // pays the fee, and the remainder has to come back as change. That means an
    // ASH transfer is three outputs, not one: the successor carrier, the
    // change, and the OP_RETURN. Ask the builder what change it wants rather
    // than hardcoding a fee that ZIP 317 may revise.
    let change = {
        let mut probe = Builder::new(
            MainNetwork,
            height,
            BuildConfig::Standard {
                sapling_anchor: None,
                orchard_anchor: None,
                ironwood_anchor: Some(anchor),
                orchard_padding: BundlePadding::DEFAULT,
                ironwood_padding: BundlePadding::DEFAULT,
            },
        );
        probe.add_ironwood_spend::<zip317::FeeError>(alice.clone(), note, path.clone()).unwrap();
        probe
            .add_ironwood_output::<zip317::FeeError>(
                None,
                bob.address_at(0u32, Scope::External),
                Zatoshis::const_from_u64(DUST),
                MemoBytes::from_bytes(&memo).unwrap(),
            )
            .unwrap();
        probe.add_transparent_null_data_output::<zip317::FeeError>(&record).unwrap();
        match probe.build(
            &Default::default(), &[], &[ask.clone()], OsRng,
            &MockSpendProver, &MockOutputProver, &fee_rule,
        ) {
            Err(zcash_primitives::transaction::builder::Error::ChangeRequired(v)) => {
                u64::try_from(i64::from(v)).expect("change is never negative")
            }
            Err(e) => panic!("unexpected build error: {e:?}"),
            Ok(_) => 0,
        }
    };
    assert!(change > 0, "a funded carrier leaves change");

    let t = Instant::now();
    let mut attempts = 0usize;
    let built = loop {
        attempts += 1;
        assert!(attempts < 32, "pairing never converged");

        let mut builder = Builder::new(
            MainNetwork,
            height,
            BuildConfig::Standard {
                sapling_anchor: None,
                orchard_anchor: None,
                ironwood_anchor: Some(anchor),
                orchard_padding: BundlePadding::DEFAULT,
                ironwood_padding: BundlePadding::DEFAULT,
            },
        );

        // the shielded rail: spend the carrier, create its successor
        builder.add_ironwood_spend::<zip317::FeeError>(alice.clone(), note, path.clone()).unwrap();
        builder
            .add_ironwood_output::<zip317::FeeError>(
                None,
                bob.address_at(0u32, Scope::External),
                Zatoshis::const_from_u64(DUST),
                MemoBytes::from_bytes(&memo).unwrap(),
            )
            .unwrap();

        // the ZEC left over after the fee returns to the sender
        builder
            .add_ironwood_output::<zip317::FeeError>(
                None,
                alice.address_at(0u32, Scope::External),
                Zatoshis::from_u64(change).unwrap(),
                MemoBytes::empty(),
            )
            .unwrap();

        // the public rail: one OP_RETURN carrying the ASH record
        builder.add_transparent_null_data_output::<zip317::FeeError>(&record).unwrap();

        let result = builder
            .build(
                &Default::default(),
                &[],
                &[ask.clone()],
                OsRng,
                // There is no Sapling bundle here, so these are never called.
                // Mocks keep the test from needing the Sapling parameter files.
                &MockSpendProver,
                &MockOutputProver,
                &fee_rule,
            )
            .expect("the transaction must build");

        // ASH's rule: the successor must share an action with the carrier's
        // spend, so that its rho is that spend's nullifier.
        let meta = result.ironwood_meta();
        if meta.spend_action_index(0) == meta.output_action_index(0) {
            break result;
        }
    };
    let ms = t.elapsed().as_millis();

    let tx = built.transaction();
    assert_eq!(tx.version(), TxVersion::V6, "Ironwood requires a v6 transaction");
    assert_eq!(tx.consensus_branch_id(), BranchId::Nu6_3);

    let ironwood = tx.ironwood_bundle().expect("the carrier lives in the Ironwood bundle");
    assert!(ironwood.actions().len() >= 2);

    let transparent = tx.transparent_bundle().expect("the ASH record needs a transparent output");
    let data_outputs: Vec<_> = transparent
        .vout
        .iter()
        .filter(|o| o.script_pubkey().0.0.first() == Some(&0x6a)) // OP_RETURN
        .collect();
    assert_eq!(data_outputs.len(), 1, "exactly one data output per ASH transaction");
    assert!(
        data_outputs[0].script_pubkey().0.0.windows(4).any(|w| w == b"ASH1"),
        "the ASH record must actually be in the script"
    );
    assert_eq!(
        data_outputs[0].value(),
        Zatoshis::ZERO,
        "the record output carries no value; the carrier note does"
    );

    // Serialise: these are the bytes a node would be handed.
    let mut raw = Vec::new();
    tx.write(&mut raw).expect("a built transaction must serialise");
    assert!(raw.len() > 1000, "a proven Ironwood transaction is not small");

    eprintln!(
        "v6 transaction: {} bytes, {} ironwood actions, 1 OP_RETURN of {} bytes, \
         built+proven in {} ms over {} attempt(s)",
        raw.len(),
        ironwood.actions().len(),
        record.len(),
        ms,
        attempts
    );
}

#[test]
fn an_ash_record_will_not_fit_twice() {
    // ASH never needs two data outputs — a transaction carries a CLAIM or a
    // PASS, never both — so a relay policy of one OP_RETURN per transaction
    // never binds it. This records the assumption as a test rather than prose.
    let record = ash_claim_record();
    assert!(record.len() <= 80, "one OP_RETURN's data budget");
    assert_eq!(&record[..4], b"ASH1");
    assert_eq!(record[5], 0x02, "CLAIM");
}
