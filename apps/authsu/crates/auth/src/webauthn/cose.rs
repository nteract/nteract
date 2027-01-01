//! ES256 P-256 `COSE_Key` parsing matching `internal/webauthn/cose.go`.

use crate::crypto::Crypto;
use crate::webauthn::cbor::{decode_canonical_item, CtapValue, SliceCursor};
use crate::webauthn::WebAuthnError;

const COSE_KEY_TYPE_EC2: i128 = 2; // kty (1): EC2
const COSE_ALG_ES256: i128 = -7; // alg (3): ECDSA w/ SHA-256
const COSE_CURVE_P256: i128 = 1; // crv (-1): P-256
const COORDINATE_LEN: usize = 32;

/// Parse the trailing `COSE_Key` from `authData`, validating schema, CTAP2
/// canonical encoding, no trailing bytes, and P-256 curve membership via `crypto`.
pub(crate) fn parse_cose_key(data: &[u8], crypto: &dyn Crypto) -> Result<Vec<u8>, WebAuthnError> {
    let mut cursor = SliceCursor::new(data);
    let value = decode_canonical_item(&mut cursor)
        .map_err(|err| WebAuthnError::PublicKey(err.to_owned()))?;

    if !cursor.remaining().is_empty() {
        return Err(WebAuthnError::PublicKey(
            "bytes after the public key".to_owned(),
        ));
    }

    let CtapValue::Map(entries) = value else {
        return Err(WebAuthnError::PublicKey("not a CBOR map".to_owned()));
    };

    let mut kty: Option<i128> = None;
    let mut alg: Option<i128> = None;
    let mut crv: Option<i128> = None;
    let mut x: Option<&[u8]> = None;
    let mut y: Option<&[u8]> = None;

    for (key, val) in entries {
        let CtapValue::Int(label) = key else {
            return Err(WebAuthnError::PublicKey(
                "unknown COSE key field".to_owned(),
            ));
        };
        match (label, val) {
            (1, CtapValue::Int(v)) => kty = Some(v),
            (3, CtapValue::Int(v)) => alg = Some(v),
            (-1, CtapValue::Int(v)) => crv = Some(v),
            (-2, CtapValue::Bytes(b)) => x = Some(b),
            (-3, CtapValue::Bytes(b)) => y = Some(b),
            (1 | 3 | -1, _) => {
                return Err(WebAuthnError::PublicKey(
                    "invalid COSE integer field type".to_owned(),
                ));
            }
            (-2 | -3, _) => {
                return Err(WebAuthnError::PublicKey(
                    "invalid COSE coordinate field type".to_owned(),
                ));
            }
            _ => {
                return Err(WebAuthnError::PublicKey(
                    "unknown COSE key field".to_owned(),
                ));
            }
        }
    }

    if kty != Some(COSE_KEY_TYPE_EC2) {
        return Err(WebAuthnError::PublicKey("not an EC2 key".to_owned()));
    }
    if alg != Some(COSE_ALG_ES256) {
        return Err(WebAuthnError::PublicKey("not ES256".to_owned()));
    }
    if crv != Some(COSE_CURVE_P256) {
        return Err(WebAuthnError::PublicKey("not curve P-256".to_owned()));
    }

    let (Some(x_bytes), Some(y_bytes)) = (x, y) else {
        return Err(WebAuthnError::PublicKey(
            "coordinate is not 32 bytes".to_owned(),
        ));
    };
    let (Ok(x_arr), Ok(y_arr)) = (
        <[u8; COORDINATE_LEN]>::try_from(x_bytes),
        <[u8; COORDINATE_LEN]>::try_from(y_bytes),
    ) else {
        return Err(WebAuthnError::PublicKey(
            "coordinate is not 32 bytes".to_owned(),
        ));
    };

    crypto
        .validate_p256_point(&x_arr, &y_arr)
        .map_err(|err| WebAuthnError::PublicKey(format!("point is not on the curve: {err}")))?;

    Ok(data.to_vec())
}
