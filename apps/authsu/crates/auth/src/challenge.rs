//! Stateless HMAC-SHA256 WebAuthn challenge framing matching `internal/challenge/challenge.go`.
//!
//! Version 1 wire format (73 bytes):
//! ```text
//! state     = version(1) || expires_unix_be(8) || nonce(32)
//! tag       = HMAC-SHA256(key, state || SHA256(ad_1) || SHA256(ad_2) || ...)
//! challenge = state || tag
//! ```

use hmac::{Hmac, KeyInit, Mac};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use thiserror::Error;

use crate::crypto::{Crypto, CryptoError};

/// Length of the random nonce / WebAuthn user handle.
pub const NONCE_LEN: usize = 32;

/// Required length of the HMAC signing key.
pub const KEY_LEN: usize = 32;

/// Exact byte length of every version-1 challenge.
pub const CHALLENGE_LEN: usize = STATE_LEN + TAG_LEN;

const VERSION: u8 = 1;
const VERSION_LEN: usize = 1;
const EXPIRES_LEN: usize = 8;
const NONCE_START: usize = VERSION_LEN + EXPIRES_LEN;
const STATE_LEN: usize = NONCE_START + NONCE_LEN;
const TAG_LEN: usize = 32;

/// Upper bound on decoded Unix seconds matching Go's `time.Duration` clamping
/// (`math.MaxInt64 / time.Second`).
const MAX_SECONDS: u64 = (i64::MAX as u64) / 1_000_000_000;

/// Errors returned by [`create`] and [`open`].
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum ChallengeError {
    /// CSPRNG failure when creating a challenge.
    #[error("read entropy for challenge: {0}")]
    Entropy(#[from] CryptoError),
    /// Challenge failed length, version, signature, or expiry validation.
    #[error("challenge is invalid: {0}")]
    Invalid(&'static str),
}

/// Create a 73-byte version-1 challenge expiring at `expires_unix` and bound to
/// `ad`, returning `(challenge_bytes, nonce)`.
pub fn create(
    key: &[u8; KEY_LEN],
    crypto: &dyn Crypto,
    expires_unix: i64,
    ad: &[&[u8]],
) -> Result<(Vec<u8>, [u8; NONCE_LEN]), ChallengeError> {
    let nonce = crypto.random_nonce()?;
    Ok((assemble(key, nonce, expires_unix, ad), nonce))
}

#[cfg(test)]
pub(crate) fn create_with_nonce(
    key: &[u8; KEY_LEN],
    nonce: [u8; NONCE_LEN],
    expires_unix: i64,
    ad: &[&[u8]],
) -> Vec<u8> {
    assemble(key, nonce, expires_unix, ad)
}

fn assemble(
    key: &[u8; KEY_LEN],
    nonce: [u8; NONCE_LEN],
    expires_unix: i64,
    ad: &[&[u8]],
) -> Vec<u8> {
    let mut buf = Vec::with_capacity(CHALLENGE_LEN);
    buf.push(VERSION);
    let secs = if expires_unix > 0 {
        expires_unix as u64
    } else {
        0
    };
    buf.extend_from_slice(&secs.to_be_bytes());
    buf.extend_from_slice(&nonce);
    let tag = sign(key, &buf, ad);
    buf.extend_from_slice(&tag);
    buf
}

/// Verify `challenge` at `now_unix` against `ad` and return its 32-byte nonce.
///
/// Check order matches Go: length -> version -> constant-time HMAC tag -> expiry.
pub fn open(
    key: &[u8; KEY_LEN],
    challenge: &[u8],
    now_unix: i64,
    max_ttl_secs: i64,
    ad: &[&[u8]],
) -> Result<[u8; NONCE_LEN], ChallengeError> {
    if challenge.len() != CHALLENGE_LEN {
        return Err(ChallengeError::Invalid("challenge has the wrong length"));
    }
    if challenge[0] != VERSION {
        return Err(ChallengeError::Invalid("challenge has an unknown version"));
    }

    let (state, tag) = challenge.split_at(STATE_LEN);
    let expected = sign(key, state, ad);
    if expected.ct_eq(tag).unwrap_u8() != 1 {
        return Err(ChallengeError::Invalid(
            "challenge signature does not match",
        ));
    }

    let mut expires_bytes = [0u8; EXPIRES_LEN];
    expires_bytes.copy_from_slice(&state[VERSION_LEN..NONCE_START]);
    let expires_u64 = u64::from_be_bytes(expires_bytes).min(MAX_SECONDS);
    let expires_unix = i64::try_from(expires_u64).unwrap_or(i64::MAX);

    if now_unix >= expires_unix {
        return Err(ChallengeError::Invalid("challenge has expired"));
    }
    let max_expires = now_unix.saturating_add(max_ttl_secs);
    if expires_unix > max_expires {
        return Err(ChallengeError::Invalid(
            "challenge expires implausibly far ahead",
        ));
    }

    let mut nonce = [0u8; NONCE_LEN];
    nonce.copy_from_slice(&state[NONCE_START..STATE_LEN]);
    Ok(nonce)
}

fn sign(key: &[u8; KEY_LEN], state: &[u8], ad: &[&[u8]]) -> [u8; TAG_LEN] {
    // HMAC accepts any key length; fixed 32-byte key cannot fail.
    #[allow(clippy::expect_used)]
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC accepts 32-byte key");
    mac.update(state);
    for item in ad {
        let sum = Sha256::digest(item);
        mac.update(&sum);
    }
    mac.finalize().into_bytes().into()
}

#[cfg(test)]
mod tests {
    use super::{create_with_nonce, open, ChallengeError, CHALLENGE_LEN};

    const KEY: [u8; 32] = [0x11; 32];
    const NONCE: [u8; 32] = [0x22; 32];
    const NOW: i64 = 1_767_225_600;
    const TTL: i64 = 300;

    #[test]
    fn roundtrip_and_ad_boundary_binding() {
        let chal = create_with_nonce(&KEY, NONCE, NOW + TTL, &[b"ab", b"c"]);
        assert_eq!(chal.len(), CHALLENGE_LEN);
        assert_eq!(chal[0], 1);
        assert_eq!(open(&KEY, &chal, NOW, TTL, &[b"ab", b"c"]), Ok(NONCE));

        // Shifted boundary ("a", "bc") and different count ("abc") must fail tag check.
        assert!(matches!(
            open(&KEY, &chal, NOW, TTL, &[b"a", b"bc"]),
            Err(ChallengeError::Invalid(msg)) if msg.contains("signature")
        ));
        assert!(matches!(
            open(&KEY, &chal, NOW, TTL, &[b"abc"]),
            Err(ChallengeError::Invalid(msg)) if msg.contains("signature")
        ));
    }

    #[test]
    fn check_order_length_version_tag_expiry() {
        let chal = create_with_nonce(&KEY, NONCE, NOW + TTL, &[b"x"]);

        // Length checked first.
        assert_eq!(
            open(&KEY, &chal[..10], NOW, TTL, &[b"x"]),
            Err(ChallengeError::Invalid("challenge has the wrong length"))
        );

        // Version checked before tag (even if tag is wrong).
        let mut bad_ver = chal.clone();
        bad_ver[0] = 2;
        bad_ver[CHALLENGE_LEN - 1] ^= 0xff;
        assert_eq!(
            open(&KEY, &bad_ver, NOW, TTL, &[b"x"]),
            Err(ChallengeError::Invalid("challenge has an unknown version"))
        );

        // Tag checked before expiry (expired + tampered tag reports tag error).
        let mut expired_tampered = create_with_nonce(&KEY, NONCE, NOW - 10, &[b"x"]);
        expired_tampered[CHALLENGE_LEN - 1] ^= 0xff;
        assert_eq!(
            open(&KEY, &expired_tampered, NOW, TTL, &[b"x"]),
            Err(ChallengeError::Invalid(
                "challenge signature does not match"
            ))
        );

        // Valid expired challenge fails at now >= expires.
        let expired = create_with_nonce(&KEY, NONCE, NOW, &[b"x"]);
        assert_eq!(
            open(&KEY, &expired, NOW, TTL, &[b"x"]),
            Err(ChallengeError::Invalid("challenge has expired"))
        );

        // Valid challenge expiring past now + max_ttl fails.
        let too_far = create_with_nonce(&KEY, NONCE, NOW + TTL + 1, &[b"x"]);
        assert_eq!(
            open(&KEY, &too_far, NOW, TTL, &[b"x"]),
            Err(ChallengeError::Invalid(
                "challenge expires implausibly far ahead"
            ))
        );

        // Huge expiry beyond i64::MAX / 1e9 is clamped and refused as too far ahead.
        let clamped = create_with_nonce(&KEY, NONCE, i64::MAX, &[b"x"]);
        assert_eq!(
            open(&KEY, &clamped, NOW, TTL, &[b"x"]),
            Err(ChallengeError::Invalid(
                "challenge expires implausibly far ahead"
            ))
        );
    }

    #[test]
    fn negative_expiry_encodes_as_zero() {
        let chal = create_with_nonce(&KEY, NONCE, -5, &[]);
        assert_eq!(&chal[1..9], &0u64.to_be_bytes());
        assert_eq!(
            open(&KEY, &chal, 0, TTL, &[]),
            Err(ChallengeError::Invalid("challenge has expired"))
        );
    }

    #[test]
    fn matches_wire_format_known_answer_vector() {
        let key: [u8; 32] = core::array::from_fn(|i| i as u8);
        let nonce: [u8; 32] = core::array::from_fn(|i| (i + 32) as u8);
        let ad: [&[u8]; 4] = [b"susu_inv_test", b"Alice", b"alice@example.com", b""];
        let got = create_with_nonce(&key, nonce, 1_767_225_900, &ad);
        let hex: String = got.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(
            hex,
            "01000000006955ba2c202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f00fe6f84e1747ca46fa555a51b82ffd1f0e73587972b56ab4e000023dcb10727"
        );
    }
}
