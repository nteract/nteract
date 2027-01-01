//! Passkey registration verification matching `internal/webauthn/register.go`.

use authsu_input::RelyingParty;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use sha2::{Digest, Sha256};

use crate::crypto::Crypto;
use crate::webauthn::cbor::{decode_canonical_item, CtapValue, SliceCursor};
use crate::webauthn::clientdata::{parse_client_data, MAX_CLIENT_DATA_JSON};
use crate::webauthn::cose::parse_cose_key;
use crate::webauthn::{Credential, Flags, Registration, Verified, WebAuthnError};

/// Maximum accepted byte length of decoded `attestationObject`.
pub const MAX_ATTESTATION_OBJECT: usize = 4096;

/// Maximum number of transport hints accepted on registration.
pub const MAX_TRANSPORTS: usize = 100;

const MAX_CREDENTIAL_ID_LEN: usize = 1023;
const MAX_TRANSPORT_LEN: usize = 32;
const MIN_PRINTABLE: u8 = 0x20;
const MAX_PRINTABLE: u8 = 0x7e;

const RP_ID_HASH_LEN: usize = 32;
const FLAGS_LEN: usize = 1;
const SIGN_COUNT_LEN: usize = 4;
const AAGUID_LEN: usize = 16;
const CRED_ID_LEN_BYTES: usize = 2;
const FIXED_AUTH_DATA: usize = RP_ID_HASH_LEN + FLAGS_LEN + SIGN_COUNT_LEN;
const ATTESTED_HEADER: usize = AAGUID_LEN + CRED_ID_LEN_BYTES;

const NONE_FORMAT: &str = "none";

/// Verify a WebAuthn registration response against `rp` and `crypto`.
///
/// The caller must still open and verify the returned `challenge`.
pub fn verify(
    reg: Registration<'_>,
    rp: &RelyingParty,
    crypto: &dyn Crypto,
) -> Result<Verified, WebAuthnError> {
    let client_data = decode_b64_bounded(reg.client_data_json, MAX_CLIENT_DATA_JSON)
        .map_err(|err| WebAuthnError::ClientData(format!("clientDataJSON: {err}")))?;
    let challenge = parse_client_data(&client_data, rp)?;

    let att_raw = decode_b64_bounded(reg.attestation_object, MAX_ATTESTATION_OBJECT)
        .map_err(|err| WebAuthnError::Attestation(format!("attestationObject: {err}")))?;
    let auth_data = parse_attestation_object(&att_raw)?;

    let mut credential = parse_auth_data(auth_data, rp, crypto)?;
    check_credential_id(&credential.id, reg.id, reg.raw_id)?;
    credential.transports = canonical_transports(reg.transports)?;

    Ok(Verified {
        challenge,
        credential,
    })
}

fn decode_b64_bounded(encoded: &str, max_decoded: usize) -> Result<Vec<u8>, &'static str> {
    // Exact unpadded base64url decoded length bound before allocating.
    let approx = (encoded.len() / 4) * 3
        + match encoded.len() % 4 {
            0 => 0,
            2 => 1,
            3 => 2,
            _ => return Err("decode base64url: invalid length"),
        };
    if approx > max_decoded {
        return Err("too large");
    }
    decode_base64url(encoded)
}

pub(crate) fn decode_base64url(encoded: &str) -> Result<Vec<u8>, &'static str> {
    if encoded.bytes().any(|b| b == b'\r' || b == b'\n') {
        return Err("line break in base64url");
    }
    URL_SAFE_NO_PAD
        .decode(encoded.as_bytes())
        .map_err(|_| "decode base64url: invalid encoding")
}

fn parse_attestation_object(raw: &[u8]) -> Result<&[u8], WebAuthnError> {
    let mut cursor = SliceCursor::new(raw);
    let value = decode_canonical_item(&mut cursor)
        .map_err(|err| WebAuthnError::Attestation(err.to_owned()))?;
    if !cursor.remaining().is_empty() {
        return Err(WebAuthnError::Attestation(
            "trailing bytes after attestation object".to_owned(),
        ));
    }

    let CtapValue::Map(entries) = value else {
        return Err(WebAuthnError::Attestation(
            "attestation object is not a CBOR map".to_owned(),
        ));
    };

    let mut fmt: Option<&str> = None;
    let mut att_stmt: Option<Vec<(CtapValue<'_>, CtapValue<'_>)>> = None;
    let mut auth_data: Option<&[u8]> = None;

    for (key, val) in entries {
        let CtapValue::Text(name) = key else {
            return Err(WebAuthnError::Attestation(
                "unknown attestation object key".to_owned(),
            ));
        };
        match (name, val) {
            ("fmt", CtapValue::Text(s)) => fmt = Some(s),
            ("attStmt", CtapValue::Map(m)) => att_stmt = Some(m),
            ("authData", CtapValue::Bytes(b)) => auth_data = Some(b),
            ("fmt" | "attStmt" | "authData", _) => {
                return Err(WebAuthnError::Attestation(format!(
                    "invalid type for field {name:?}"
                )));
            }
            _ => {
                return Err(WebAuthnError::Attestation(format!(
                    "unknown field {name:?}"
                )));
            }
        }
    }

    let fmt_val = fmt.unwrap_or("");
    if fmt_val != NONE_FORMAT {
        return Err(WebAuthnError::Attestation(format!(
            "attestation format is not \"none\": {fmt_val:?}"
        )));
    }
    if att_stmt.as_ref().is_some_and(|m| !m.is_empty()) {
        return Err(WebAuthnError::Attestation(
            "attestation statement is not empty".to_owned(),
        ));
    }
    auth_data.ok_or_else(|| WebAuthnError::Attestation("missing authData".to_owned()))
}

fn parse_auth_data(
    data: &[u8],
    rp: &RelyingParty,
    crypto: &dyn Crypto,
) -> Result<Credential, WebAuthnError> {
    if data.len() < FIXED_AUTH_DATA + ATTESTED_HEADER {
        return Err(WebAuthnError::AuthData(format!(
            "too short ({} bytes)",
            data.len()
        )));
    }

    let want_rp_hash = Sha256::digest(rp.id.as_bytes());
    if data[..RP_ID_HASH_LEN] != want_rp_hash[..] {
        return Err(WebAuthnError::AuthData(
            "rp id hash does not match".to_owned(),
        ));
    }

    let flags = Flags(data[RP_ID_HASH_LEN]);
    check_flags(flags)?;

    // signCount (data[33..37]) is ignored: synced passkeys always report zero.
    let rest = &data[FIXED_AUTH_DATA..];
    let mut aaguid = [0u8; AAGUID_LEN];
    aaguid.copy_from_slice(&rest[..AAGUID_LEN]);

    let id_len = usize::from(u16::from_be_bytes([rest[AAGUID_LEN], rest[AAGUID_LEN + 1]]));
    let rest = &rest[ATTESTED_HEADER..];

    if id_len == 0 || id_len > MAX_CREDENTIAL_ID_LEN || id_len > rest.len() {
        return Err(WebAuthnError::AuthData(format!(
            "credential id length {id_len}"
        )));
    }

    let id = rest[..id_len].to_vec();
    let public_key = parse_cose_key(&rest[id_len..], crypto)?;

    Ok(Credential {
        id,
        public_key,
        flags,
        aaguid,
        transports: Vec::new(),
    })
}

fn check_flags(flags: Flags) -> Result<(), WebAuthnError> {
    let bits = flags.0;
    if bits & Flags::USER_PRESENT == 0 {
        return Err(WebAuthnError::AuthData("user presence not set".to_owned()));
    }
    if bits & Flags::USER_VERIFIED == 0 {
        return Err(WebAuthnError::AuthData(
            "user verification not set".to_owned(),
        ));
    }
    if bits & Flags::ATTESTED_CREDENTIAL_DATA == 0 {
        return Err(WebAuthnError::AuthData(
            "no attested credential data".to_owned(),
        ));
    }
    if bits & Flags::EXTENSION_DATA != 0 {
        return Err(WebAuthnError::AuthData(
            "unexpected extension data".to_owned(),
        ));
    }
    if bits & Flags::RESERVED_MASK != 0 {
        return Err(WebAuthnError::AuthData("reserved flag bits set".to_owned()));
    }
    if bits & Flags::BACKUP_STATE != 0 && bits & Flags::BACKUP_ELIGIBLE == 0 {
        return Err(WebAuthnError::AuthData(
            "backup state set without backup eligibility".to_owned(),
        ));
    }
    Ok(())
}

fn check_credential_id(
    id: &[u8],
    reported_id: &str,
    reported_raw_id: &str,
) -> Result<(), WebAuthnError> {
    for reported in [reported_id, reported_raw_id] {
        let decoded = decode_base64url(reported).map_err(|_| {
            WebAuthnError::AuthData("credential id does not match id and rawId".to_owned())
        })?;
        if decoded != id {
            return Err(WebAuthnError::AuthData(
                "credential id does not match id and rawId".to_owned(),
            ));
        }
    }
    Ok(())
}

fn canonical_transports(transports: &[String]) -> Result<Vec<String>, WebAuthnError> {
    if transports.len() > MAX_TRANSPORTS {
        return Err(WebAuthnError::Transports(format!(
            "transports are not a short list of printable-ASCII strings: {} entries",
            transports.len()
        )));
    }
    for transport in transports {
        if transport.is_empty()
            || transport.len() > MAX_TRANSPORT_LEN
            || !transport
                .bytes()
                .all(|b| (MIN_PRINTABLE..=MAX_PRINTABLE).contains(&b))
        {
            return Err(WebAuthnError::Transports(format!(
                "transports are not a short list of printable-ASCII strings: {transport:?}"
            )));
        }
    }
    if transports.is_empty() {
        return Ok(Vec::new());
    }
    let mut out = transports.to_vec();
    out.sort();
    out.dedup();
    Ok(out)
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests {
    use authsu_input::RelyingParty;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine as _;
    use p256::ecdsa::SigningKey;
    use sha2::{Digest, Sha256};

    use super::{verify, Flags, Registration, WebAuthnError, MAX_TRANSPORTS};
    use crate::crypto::{Crypto, HostCrypto};
    use crate::webauthn::cbor::{decode_canonical_item, encode_value, CtapValue, SliceCursor};

    fn rp() -> RelyingParty {
        RelyingParty {
            id: "app.susu.dev".to_owned(),
            origin: "https://app.susu.dev".to_owned(),
        }
    }

    fn valid_xy() -> Result<([u8; 32], [u8; 32]), Box<dyn std::error::Error>> {
        let sk = SigningKey::from_bytes(&[0x42; 32].into())?;
        let point = sk.verifying_key().to_encoded_point(false);
        let x: [u8; 32] = point.x().ok_or("missing x")?[..].try_into()?;
        let y: [u8; 32] = point.y().ok_or("missing y")?[..].try_into()?;
        Ok((x, y))
    }

    fn encode_cose(
        kty: i128,
        alg: i128,
        crv: i128,
        x: &[u8],
        y: &[u8],
    ) -> Result<Vec<u8>, &'static str> {
        let map = CtapValue::Map(vec![
            (CtapValue::Int(1), CtapValue::Int(kty)),
            (CtapValue::Int(3), CtapValue::Int(alg)),
            (CtapValue::Int(-1), CtapValue::Int(crv)),
            (CtapValue::Int(-2), CtapValue::Bytes(x)),
            (CtapValue::Int(-3), CtapValue::Bytes(y)),
        ]);
        encode_value(&map)
    }

    fn encode_attestation(
        fmt: &str,
        att_stmt: Vec<(CtapValue<'_>, CtapValue<'_>)>,
        auth_data: &[u8],
    ) -> Result<Vec<u8>, &'static str> {
        // CTAP2 canonical key order by length then bytes: "fmt"(3), "attStmt"(7), "authData"(8).
        let map = CtapValue::Map(vec![
            (CtapValue::Text("fmt"), CtapValue::Text(fmt)),
            (CtapValue::Text("attStmt"), CtapValue::Map(att_stmt)),
            (CtapValue::Text("authData"), CtapValue::Bytes(auth_data)),
        ]);
        encode_value(&map)
    }

    fn build_auth_data(rp_id: &str, flags: u8, cred_id: &[u8], cose_key: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&Sha256::digest(rp_id.as_bytes()));
        out.push(flags);
        out.extend_from_slice(&0u32.to_be_bytes());
        out.extend_from_slice(&[0u8; 16]);
        out.extend_from_slice(&(cred_id.len() as u16).to_be_bytes());
        out.extend_from_slice(cred_id);
        out.extend_from_slice(cose_key);
        out
    }

    fn client_data_b64(challenge: &[u8]) -> String {
        let json = format!(
            r#"{{"type":"webauthn.create","challenge":"{}","origin":"https://app.susu.dev","crossOrigin":false}}"#,
            URL_SAFE_NO_PAD.encode(challenge)
        );
        URL_SAFE_NO_PAD.encode(json.as_bytes())
    }

    #[test]
    fn accepts_valid_registration_and_canonicalizes_transports(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let (x, y) = valid_xy()?;
        let cred_id = b"cred-id-123";
        let cose = encode_cose(2, -7, 1, &x, &y)?;
        let flags = Flags::USER_PRESENT
            | Flags::USER_VERIFIED
            | Flags::BACKUP_ELIGIBLE
            | Flags::BACKUP_STATE
            | Flags::ATTESTED_CREDENTIAL_DATA;
        let auth_data = build_auth_data("app.susu.dev", flags, cred_id, &cose);
        let att = encode_attestation("none", vec![], &auth_data)?;
        let id_b64 = URL_SAFE_NO_PAD.encode(cred_id);
        let cd_b64 = client_data_b64(b"challenge-bytes");
        let att_b64 = URL_SAFE_NO_PAD.encode(&att);
        let transports = vec![
            "usb".to_owned(),
            "internal".to_owned(),
            "usb".to_owned(),
            "x-future".to_owned(),
        ];

        let verified = verify(
            Registration {
                id: &id_b64,
                raw_id: &id_b64,
                client_data_json: &cd_b64,
                attestation_object: &att_b64,
                transports: &transports,
            },
            &rp(),
            &HostCrypto,
        )?;
        assert_eq!(verified.challenge, b"challenge-bytes");
        assert_eq!(verified.credential.id, cred_id);
        assert_eq!(
            verified.credential.flags.stored(),
            Flags::USER_PRESENT
                | Flags::USER_VERIFIED
                | Flags::BACKUP_ELIGIBLE
                | Flags::BACKUP_STATE
        );
        assert_eq!(
            verified.credential.transports,
            vec!["internal", "usb", "x-future"]
        );
        Ok(())
    }

    #[test]
    fn rejects_bad_flags_rp_hash_id_mismatch_and_transports(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let (x, y) = valid_xy()?;
        let cred_id = b"cred-1";
        let cose = encode_cose(2, -7, 1, &x, &y)?;
        let ok_flags = Flags::USER_PRESENT | Flags::USER_VERIFIED | Flags::ATTESTED_CREDENTIAL_DATA;
        let id_b64 = URL_SAFE_NO_PAD.encode(cred_id);
        let other_id_b64 = URL_SAFE_NO_PAD.encode(b"cred-2");
        let cd_b64 = client_data_b64(b"ch");

        let check = |auth_data: Vec<u8>,
                     raw_id: &str,
                     transports: &[String]|
         -> Result<_, Box<dyn std::error::Error>> {
            let att = encode_attestation("none", vec![], &auth_data)?;
            let att_b64 = URL_SAFE_NO_PAD.encode(&att);
            Ok(verify(
                Registration {
                    id: &id_b64,
                    raw_id,
                    client_data_json: &cd_b64,
                    attestation_object: &att_b64,
                    transports,
                },
                &rp(),
                &HostCrypto,
            ))
        };

        // Missing UP, missing UV, missing AT, ED set, RFU bit set, BS without BE.
        for bad_flags in [
            Flags::USER_VERIFIED | Flags::ATTESTED_CREDENTIAL_DATA,
            Flags::USER_PRESENT | Flags::ATTESTED_CREDENTIAL_DATA,
            Flags::USER_PRESENT | Flags::USER_VERIFIED,
            ok_flags | Flags::EXTENSION_DATA,
            ok_flags | (1 << 1),
            ok_flags | (1 << 5),
            ok_flags | Flags::BACKUP_STATE,
        ] {
            assert!(matches!(
                check(
                    build_auth_data("app.susu.dev", bad_flags, cred_id, &cose),
                    &id_b64,
                    &[]
                )?,
                Err(WebAuthnError::AuthData(_))
            ));
        }

        // Wrong RP ID hash.
        assert!(matches!(
            check(
                build_auth_data("evil.example", ok_flags, cred_id, &cose),
                &id_b64,
                &[]
            )?,
            Err(WebAuthnError::AuthData(_))
        ));

        // id != rawId.
        assert!(matches!(
            check(
                build_auth_data("app.susu.dev", ok_flags, cred_id, &cose),
                &other_id_b64,
                &[]
            )?,
            Err(WebAuthnError::AuthData(_))
        ));

        // Transports validation.
        let bad_transports: &[&[String]] =
            &[&[String::new()], &["usb\n".to_owned()], &["a".repeat(33)]];
        for ts in bad_transports {
            assert!(matches!(
                check(
                    build_auth_data("app.susu.dev", ok_flags, cred_id, &cose),
                    &id_b64,
                    ts
                )?,
                Err(WebAuthnError::Transports(_))
            ));
        }
        let too_many: Vec<String> = (0..=MAX_TRANSPORTS).map(|i| format!("t{i}")).collect();
        assert!(matches!(
            check(
                build_auth_data("app.susu.dev", ok_flags, cred_id, &cose),
                &id_b64,
                &too_many
            )?,
            Err(WebAuthnError::Transports(_))
        ));
        Ok(())
    }

    #[test]
    fn rejects_invalid_cose_key_and_off_curve_point() -> Result<(), Box<dyn std::error::Error>> {
        let (x, y) = valid_xy()?;
        let cred_id = b"cred-1";
        let ok_flags = Flags::USER_PRESENT | Flags::USER_VERIFIED | Flags::ATTESTED_CREDENTIAL_DATA;
        let id_b64 = URL_SAFE_NO_PAD.encode(cred_id);
        let cd_b64 = client_data_b64(b"ch");

        let check_cose = |cose: Vec<u8>| -> Result<_, Box<dyn std::error::Error>> {
            let auth_data = build_auth_data("app.susu.dev", ok_flags, cred_id, &cose);
            let att = encode_attestation("none", vec![], &auth_data)?;
            let att_b64 = URL_SAFE_NO_PAD.encode(&att);
            Ok(verify(
                Registration {
                    id: &id_b64,
                    raw_id: &id_b64,
                    client_data_json: &cd_b64,
                    attestation_object: &att_b64,
                    transports: &[],
                },
                &rp(),
                &HostCrypto,
            ))
        };

        // Wrong kty, alg, crv, short x, off-curve point.
        assert!(matches!(
            check_cose(encode_cose(1, -7, 1, &x, &y)?)?,
            Err(WebAuthnError::PublicKey(_))
        ));
        assert!(matches!(
            check_cose(encode_cose(2, -257, 1, &x, &y)?)?,
            Err(WebAuthnError::PublicKey(_))
        ));
        assert!(matches!(
            check_cose(encode_cose(2, -7, 2, &x, &y)?)?,
            Err(WebAuthnError::PublicKey(_))
        ));
        assert!(matches!(
            check_cose(encode_cose(2, -7, 1, &x[..31], &y)?)?,
            Err(WebAuthnError::PublicKey(_))
        ));
        let mut bad_y = y;
        bad_y[31] ^= 0x01;
        assert!(matches!(
            check_cose(encode_cose(2, -7, 1, &x, &bad_y)?)?,
            Err(WebAuthnError::PublicKey(_))
        ));
        assert!(HostCrypto
            .validate_p256_point(&[0u8; 32], &[0u8; 32])
            .is_err());

        // Trailing bytes after COSE_Key.
        let mut with_tail = encode_cose(2, -7, 1, &x, &y)?;
        with_tail.push(0x00);
        assert!(matches!(
            check_cose(with_tail)?,
            Err(WebAuthnError::PublicKey(_))
        ));
        Ok(())
    }

    #[test]
    fn cbor_rejects_non_canonical_indefinite_tags_duplicates_and_limits() {
        // Non-minimal int encoding for 1 (0x18 0x01 instead of 0x01).
        assert!(decode_canonical_item(&mut SliceCursor::new(&[0x18, 0x01])).is_err());
        // Indefinite-length map (0xbf 0xff).
        assert!(decode_canonical_item(&mut SliceCursor::new(&[0xbf, 0xff])).is_err());
        // Tagged integer (tag 0 wrapping 1: 0xc0 0x01).
        assert!(decode_canonical_item(&mut SliceCursor::new(&[0xc0, 0x01])).is_err());
        // Duplicate map keys: {1: 1, 1: 2}.
        assert!(
            decode_canonical_item(&mut SliceCursor::new(&[0xa2, 0x01, 0x01, 0x01, 0x02])).is_err()
        );
        // Out-of-order map keys: {3: 1, 1: 2}.
        assert!(
            decode_canonical_item(&mut SliceCursor::new(&[0xa2, 0x03, 0x01, 0x01, 0x02])).is_err()
        );
        // Nesting depth > 4: [[[[[1]]]]].
        assert!(decode_canonical_item(&mut SliceCursor::new(&[
            0x81, 0x81, 0x81, 0x81, 0x81, 0x01
        ]))
        .is_err());
        // Collection length > 16: array of 17 zeros.
        let mut arr17 = vec![0x91];
        arr17.extend(core::iter::repeat_n(0x00u8, 17));
        assert!(decode_canonical_item(&mut SliceCursor::new(&arr17)).is_err());
    }
}
