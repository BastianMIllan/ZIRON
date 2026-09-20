//! ASH — Ironwood note primitives.
//!
//! This binary does five things and nothing else: derive an address, derive an
//! incoming viewing key, compute a note commitment, compute a nullifier, and
//! trial-decrypt one action's output. No proving, no bundle building, no
//! transaction construction, no network, no keys on disk.
//!
//! It speaks newline-delimited JSON on stdin/stdout so that the protocol rules
//! stay in one place — the JavaScript implementation — and this process is only
//! ever asked for primitives. That keeps a single source of truth for what ASH
//! *means*, and confines what Zcash *computes* to the crate that owns it.
//!
//! THE ONE THING TO GET RIGHT: every note here is `NoteVersion::V3`, the
//! Ironwood plaintext version from ZIP 2005 (lead byte 0x03). `V2` is Orchard
//! (ZIP 212, lead byte 0x02). Passing V2 would produce commitments and
//! nullifiers that are perfectly well-formed and completely wrong — the failure
//! would be silent, and it would not surface until a verifier somewhere could
//! not match a nullifier it should have matched. `POOL_VERSION` is the only
//! place the version is chosen, and `IronwoodDomain` is the only domain used.

use orchard::{
    keys::{FullViewingKey, IncomingViewingKey, OutgoingViewingKey, PreparedIncomingViewingKey,
           Scope, SpendingKey},
    note::{ExtractedNoteCommitment, Note, NoteVersion, Nullifier, RandomSeed, Rho},
    note_encryption::{CompactAction, IronwoodDomain},
    value::NoteValue,
    Address,
};
use serde::{Deserialize, Serialize};
use std::io::{self, BufRead, Write};
use zcash_note_encryption::{
    try_note_decryption, Domain, EphemeralKeyBytes, NoteEncryption, ShieldedOutput,
    COMPACT_NOTE_SIZE, ENC_CIPHERTEXT_SIZE,
};

/// Ironwood. See the module note: this is the only place the version is chosen.
const POOL_VERSION: NoteVersion = NoteVersion::V3;

// ─────────────────────────────────────────────────────────── wire types

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
enum Request {
    Info,
    Address {
        fvk: String,
        #[serde(default)]
        diversifier_index: u64,
    },
    Ivk {
        fvk: String,
    },
    Cmx {
        recipient: String,
        value: u64,
        rho: String,
        rseed: String,
    },
    Nullifier {
        fvk: String,
        recipient: String,
        value: u64,
        rho: String,
        rseed: String,
    },
    /// Derive a full viewing key from a 32-byte spending key.
    ///
    /// A verifier never needs this — it works from viewing keys and public data
    /// alone. A wallet does, and so do the conformance tests, which is the only
    /// reason it is here. Nothing is written to disk and no key is retained.
    Derive {
        spending_key: String,
    },
    /// Encrypt a note to its recipient, producing the ephemeral key and
    /// ciphertext a transaction would carry.
    Encrypt {
        recipient: String,
        value: u64,
        rho: String,
        rseed: String,
        memo: String,
        #[serde(default)]
        ovk: Option<String>,
    },
    /// rho of a note created in the same action that spends `nullifier`.
    ///
    /// The crate's own `Rho::from_nf_old` is `pub(crate)`, but it is exactly
    /// `Rho(nf.inner())` — the nullifier's field element, unchanged — so
    /// `Rho::from_bytes(nullifier.to_bytes())` is the identical value through
    /// the public API.
    Rho {
        nullifier: String,
    },
    /// A uniformly random rseed that is valid for this rho.
    ///
    /// Validity depends on rho (the derived esk must be canonical), so this
    /// rejection-samples rather than returning raw randomness.
    Rseed {
        rho: String,
    },
    Decrypt {
        fvk: String,
        /// the nullifier of the note spent in the SAME action — this is what
        /// fixes rho, and therefore what makes the successor canonical
        nullifier: String,
        cmx: String,
        epk: String,
        ciphertext: String,
    },
}

#[derive(Serialize)]
#[serde(untagged)]
enum Response {
    Info {
        ok: bool,
        pool: &'static str,
        note_version: &'static str,
        enc_ciphertext_size: usize,
        compact_note_size: usize,
        fvk_bytes: usize,
        address_bytes: usize,
    },
    Value {
        ok: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        address: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        ivk: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        cmx: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        nullifier: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        fvk: Option<String>,
    },
    Encrypted {
        ok: bool,
        epk: String,
        ciphertext: String,
        cmx: String,
    },
    Decrypted {
        ok: bool,
        /// null when this viewing key cannot open this output — the ordinary,
        /// expected result for every note that is not yours
        note: Option<DecryptedNote>,
    },
    Error {
        ok: bool,
        error: String,
    },
}

#[derive(Serialize)]
struct DecryptedNote {
    recipient: String,
    address: String,
    value: u64,
    rho: String,
    rseed: String,
    cmx: String,
    memo: String,
}

// ─────────────────────────────────────────────────────────── helpers

fn bytes<const N: usize>(s: &str, what: &str) -> Result<[u8; N], String> {
    let raw = hex::decode(s).map_err(|e| format!("{what}: not hex: {e}"))?;
    raw.as_slice()
        .try_into()
        .map_err(|_| format!("{what}: expected {N} bytes, got {}", raw.len()))
}

fn ct<T>(v: subtle::CtOption<T>, what: &str) -> Result<T, String> {
    Option::from(v).ok_or_else(|| format!("{what}: not a canonical value"))
}

fn parse_fvk(s: &str) -> Result<FullViewingKey, String> {
    let b: [u8; 96] = bytes(s, "fvk")?;
    FullViewingKey::from_bytes(&b).ok_or_else(|| "fvk: not a valid full viewing key".into())
}

fn parse_note(recipient: &str, value: u64, rho: &str, rseed: &str) -> Result<Note, String> {
    let recipient = ct(
        Address::from_raw_address_bytes(&bytes(recipient, "recipient")?),
        "recipient",
    )?;
    let rho = ct(Rho::from_bytes(&bytes(rho, "rho")?), "rho")?;
    // rseed validity is a function of rho, so this must come after it
    let rseed = ct(
        RandomSeed::from_bytes(bytes(rseed, "rseed")?, &rho),
        "rseed",
    )?;
    ct(
        Note::from_parts(recipient, NoteValue::from_raw(value), rho, rseed, POOL_VERSION),
        "note",
    )
}

fn cmx_of(note: &Note) -> String {
    hex::encode(ExtractedNoteCommitment::from(note.commitment()).to_bytes())
}

/// A raw Ironwood output, so we can trial-decrypt straight from block data
/// without reconstructing a whole `Action`.
struct RawOutput {
    epk: EphemeralKeyBytes,
    cmx: [u8; 32],
    enc: [u8; ENC_CIPHERTEXT_SIZE],
}

impl ShieldedOutput<IronwoodDomain, ENC_CIPHERTEXT_SIZE> for RawOutput {
    fn ephemeral_key(&self) -> EphemeralKeyBytes {
        self.epk.clone()
    }
    fn cmstar_bytes(&self) -> [u8; 32] {
        self.cmx
    }
    fn enc_ciphertext(&self) -> &[u8; ENC_CIPHERTEXT_SIZE] {
        &self.enc
    }
}

// ─────────────────────────────────────────────────────────── handlers

fn handle(req: Request) -> Response {
    match run(req) {
        Ok(r) => r,
        Err(error) => Response::Error { ok: false, error },
    }
}

fn run(req: Request) -> Result<Response, String> {
    let value = |f: fn(&mut Response)| f;
    let _ = value;
    match req {
        Request::Info => Ok(Response::Info {
            ok: true,
            // Derived from POOL_VERSION, never a literal: a hardcoded string
            // would let a wrongly-built sidecar announce the right pool, and
            // the adapter's guard would pass while every commitment and
            // nullifier it produced was wrong.
            pool: match POOL_VERSION {
                NoteVersion::V3 => "ironwood",
                NoteVersion::V2 => "orchard",
            },
            note_version: match POOL_VERSION {
                NoteVersion::V3 => "V3 (ZIP 2005, lead byte 0x03)",
                NoteVersion::V2 => "V2 (ZIP 212, lead byte 0x02)",
            },
            enc_ciphertext_size: ENC_CIPHERTEXT_SIZE,
            compact_note_size: COMPACT_NOTE_SIZE,
            fvk_bytes: 96,
            address_bytes: 43,
        }),

        Request::Address {
            fvk,
            diversifier_index,
        } => {
            let fvk = parse_fvk(&fvk)?;
            let addr = fvk.address_at(diversifier_index, Scope::External);
            Ok(Response::Value {
                ok: true,
                address: Some(hex::encode(addr.to_raw_address_bytes())),
                ivk: None,
                cmx: None,
                nullifier: None,
                fvk: None,
            })
        }

        Request::Ivk { fvk } => {
            let fvk = parse_fvk(&fvk)?;
            let ivk: IncomingViewingKey = fvk.to_ivk(Scope::External);
            Ok(Response::Value {
                ok: true,
                address: None,
                ivk: Some(hex::encode(ivk.to_bytes())),
                cmx: None,
                nullifier: None,
                fvk: None,
            })
        }

        Request::Cmx {
            recipient,
            value,
            rho,
            rseed,
        } => {
            let note = parse_note(&recipient, value, &rho, &rseed)?;
            Ok(Response::Value {
                ok: true,
                address: None,
                ivk: None,
                cmx: Some(cmx_of(&note)),
                nullifier: None,
                fvk: None,
            })
        }

        Request::Nullifier {
            fvk,
            recipient,
            value,
            rho,
            rseed,
        } => {
            let fvk = parse_fvk(&fvk)?;
            let note = parse_note(&recipient, value, &rho, &rseed)?;
            Ok(Response::Value {
                ok: true,
                address: None,
                ivk: None,
                cmx: None,
                nullifier: Some(hex::encode(note.nullifier(&fvk).to_bytes())),
                fvk: None,
            })
        }

        Request::Rho { nullifier } => {
            let nf = ct(
                Nullifier::from_bytes(&bytes(&nullifier, "nullifier")?),
                "nullifier",
            )?;
            let rho = ct(Rho::from_bytes(&nf.to_bytes()), "rho")?;
            Ok(Response::Value {
                ok: true,
                address: None,
                ivk: None,
                cmx: None,
                nullifier: Some(hex::encode(rho.to_bytes())),
                fvk: None,
            })
        }

        Request::Rseed { rho } => {
            let rho = ct(Rho::from_bytes(&bytes(&rho, "rho")?), "rho")?;
            for _ in 0..256 {
                let mut candidate = [0u8; 32];
                getrandom::getrandom(&mut candidate)
                    .map_err(|e| format!("rseed: no system randomness: {e}"))?;
                if Option::<RandomSeed>::from(RandomSeed::from_bytes(candidate, &rho)).is_some() {
                    return Ok(Response::Value {
                        ok: true,
                        address: None,
                        ivk: None,
                        cmx: None,
                        nullifier: Some(hex::encode(candidate)),
                        fvk: None,
                    });
                }
            }
            Err("rseed: no valid seed found in 256 attempts".into())
        }

        Request::Derive { spending_key } => {
            let sk = ct(
                SpendingKey::from_bytes(bytes(&spending_key, "spending_key")?),
                "spending_key",
            )?;
            let fvk = FullViewingKey::from(&sk);
            Ok(Response::Value {
                ok: true,
                address: Some(hex::encode(
                    fvk.address_at(0u32, Scope::External).to_raw_address_bytes(),
                )),
                ivk: None,
                cmx: None,
                nullifier: None,
                fvk: Some(hex::encode(fvk.to_bytes())),
            })
        }

        Request::Encrypt {
            recipient,
            value,
            rho,
            rseed,
            memo,
            ovk,
        } => {
            let note = parse_note(&recipient, value, &rho, &rseed)?;
            let memo_raw = hex::decode(&memo).map_err(|e| format!("memo: {e}"))?;
            let memo_bytes: [u8; 512] = memo_raw
                .as_slice()
                .try_into()
                .map_err(|_| format!("memo: expected 512 bytes, got {}", memo_raw.len()))?;
            let ovk = match ovk {
                None => None,
                Some(h) => Some(OutgoingViewingKey::from(bytes::<32>(&h, "ovk")?)),
            };
            let enc = NoteEncryption::<IronwoodDomain>::new(ovk, note, memo_bytes);
            Ok(Response::Encrypted {
                ok: true,
                epk: hex::encode(IronwoodDomain::epk_bytes(enc.epk()).0),
                ciphertext: hex::encode(enc.encrypt_note_plaintext()),
                cmx: cmx_of(&note),
            })
        }

        Request::Decrypt {
            fvk,
            nullifier,
            cmx,
            epk,
            ciphertext,
        } => {
            let fvk = parse_fvk(&fvk)?;
            let nf = ct(
                Nullifier::from_bytes(&bytes(&nullifier, "nullifier")?),
                "nullifier",
            )?;
            let cmx_bytes: [u8; 32] = bytes(&cmx, "cmx")?;
            let cmx_value = ct(ExtractedNoteCommitment::from_bytes(&cmx_bytes), "cmx")?;
            let epk_bytes: [u8; 32] = bytes(&epk, "epk")?;

            let enc_raw = hex::decode(&ciphertext).map_err(|e| format!("ciphertext: {e}"))?;
            let enc: [u8; ENC_CIPHERTEXT_SIZE] = enc_raw.as_slice().try_into().map_err(|_| {
                format!(
                    "ciphertext: expected {ENC_CIPHERTEXT_SIZE} bytes, got {}",
                    enc_raw.len()
                )
            })?;

            // rho comes from the nullifier spent in the same action. This is
            // the property ASH stands on, and it is why the nullifier is a
            // required input here rather than an optional hint.
            let compact: [u8; COMPACT_NOTE_SIZE] = enc[..COMPACT_NOTE_SIZE]
                .try_into()
                .map_err(|_| "ciphertext: shorter than a compact note".to_string())?;
            let action =
                CompactAction::from_parts(nf, cmx_value, EphemeralKeyBytes(epk_bytes), compact);
            let domain = IronwoodDomain::for_compact_action(&action);

            let output = RawOutput {
                epk: EphemeralKeyBytes(epk_bytes),
                cmx: cmx_bytes,
                enc,
            };
            let prepared = PreparedIncomingViewingKey::new(&fvk.to_ivk(Scope::External));

            Ok(match try_note_decryption(&domain, &prepared, &output) {
                None => Response::Decrypted {
                    ok: true,
                    note: None,
                },
                Some((note, address, memo)) => Response::Decrypted {
                    ok: true,
                    note: Some(DecryptedNote {
                        recipient: hex::encode(note.recipient().to_raw_address_bytes()),
                        address: hex::encode(address.to_raw_address_bytes()),
                        value: note.value().inner(),
                        rho: hex::encode(note.rho().to_bytes()),
                        rseed: hex::encode(note.rseed().as_bytes()),
                        cmx: cmx_of(&note),
                        memo: hex::encode(memo),
                    }),
                },
            })
        }
    }
}

// ─────────────────────────────────────────────────────────── main

fn main() -> io::Result<()> {
    let stdin = io::stdin();
    let mut out = io::stdout().lock();
    for line in stdin.lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let response = match serde_json::from_str::<Request>(&line) {
            Ok(req) => handle(req),
            Err(e) => Response::Error {
                ok: false,
                error: format!("bad request: {e}"),
            },
        };
        writeln!(out, "{}", serde_json::to_string(&response).unwrap())?;
        out.flush()?;
    }
    Ok(())
}
