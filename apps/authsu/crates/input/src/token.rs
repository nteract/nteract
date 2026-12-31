//! Bearer token parsers.
//!
//! Each token type accepts only its own prefix followed by a canonical
//! 43-character unpadded base64url body representing 32 random bytes.

use std::fmt;
use std::str::FromStr;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;

use crate::config::{Env, SECRET_FIRST_RUN};
use crate::secret::{self, Tag};
use crate::InputError;

/// Error code returned when an invitation token fails parsing.
pub const CODE_INVALID_INVITATION: &str = "invalid_invitation";

const DESC_INVALID_INVITATION: &str =
    "invitation token must be susu_inv_ followed by 43 base64url characters";

/// A validated invitation token (`susu_inv_<43 base64url chars>`).
///
/// The inner string is private so values can only be constructed through
/// [`InvitationToken::parse`]. [`fmt::Debug`] is redacted to prevent accidental
/// secret leakage into logs, and [`fmt::Display`] is intentionally omitted.
#[derive(Clone, PartialEq, Eq)]
pub struct InvitationToken(String);

impl InvitationToken {
    /// Parse `raw` as a canonical invitation token.
    ///
    /// Performs an O(1) exact-length check before inspecting bytes, refuses any
    /// non-base64url bytes, and rejects non-canonical trailing bits. Never trims
    /// or rewrites input.
    pub fn parse(raw: &str) -> Result<Self, InputError> {
        parse_token(
            raw,
            Tag::Invitation,
            CODE_INVALID_INVITATION,
            DESC_INVALID_INVITATION,
        )?;
        Ok(Self(raw.to_owned()))
    }

    /// Returns the token verbatim as parsed.
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// Returns the 32-byte SHA-256 digest of the complete token, prefix included.
    #[must_use]
    pub fn hash(&self) -> [u8; 32] {
        secret::hash(&self.0)
    }
}

impl FromStr for InvitationToken {
    type Err = InputError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse(s)
    }
}

impl fmt::Debug for InvitationToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("InvitationToken([REDACTED])")
    }
}

/// Reads `FIRST_RUN_SECRET` from `env` and parses it as an [`InvitationToken`].
///
/// Returns `None` when unset or invalid without describing or logging the
/// rejected value, so the configured secret cannot leak.
#[must_use]
pub fn first_run_secret(env: &dyn Env) -> Option<InvitationToken> {
    let raw = env.get(SECRET_FIRST_RUN)?;
    InvitationToken::parse(&raw).ok()
}

fn parse_token(
    raw: &str,
    tag: Tag,
    code: &'static str,
    description: &'static str,
) -> Result<(), InputError> {
    let invalid = || InputError::new(code, description);

    // O(1) bounded length check first so arbitrarily large inputs are rejected
    // immediately without scanning.
    if raw.len() != tag.token_len() {
        return Err(invalid());
    }

    let body = raw.strip_prefix(tag.prefix()).ok_or_else(invalid)?;

    // `URL_SAFE_NO_PAD` validates the base64url alphabet and rejects
    // non-canonical trailing bits by default (`decode_allow_trailing_bits == false`).
    let mut decoded = [0u8; secret::BODY_BYTES];
    match URL_SAFE_NO_PAD.decode_slice(body.as_bytes(), &mut decoded) {
        Ok(secret::BODY_BYTES) => Ok(()),
        _ => Err(invalid()),
    }
}

#[cfg(test)]
mod tests {
    use super::{first_run_secret, InvitationToken, CODE_INVALID_INVITATION};
    use crate::config::{Env, SECRET_FIRST_RUN};

    const VALID_BODY: &str = "k3Jx9Qp-Zr2_LmN8vB5tYcD1fGhWaXeUoIiS7dTqA0E";
    const VALID_TOKEN: &str = "susu_inv_k3Jx9Qp-Zr2_LmN8vB5tYcD1fGhWaXeUoIiS7dTqA0E";

    struct SingleEnv(Option<String>);

    impl Env for SingleEnv {
        fn get(&self, name: &str) -> Option<String> {
            (name == SECRET_FIRST_RUN).then(|| self.0.clone()).flatten()
        }
    }

    #[test]
    fn parses_canonical_tokens_and_redacts_debug() -> Result<(), crate::InputError> {
        let tok = InvitationToken::parse(VALID_TOKEN)?;
        assert_eq!(tok.as_str(), VALID_TOKEN);
        assert_eq!(VALID_TOKEN.parse::<InvitationToken>()?, tok);
        assert_eq!(tok.hash(), crate::secret::hash(VALID_TOKEN));

        let dbg = format!("{tok:?}");
        assert_eq!(dbg, "InvitationToken([REDACTED])");
        assert!(!dbg.contains(VALID_BODY));

        let canonical_zero = format!("susu_inv_{}", "A".repeat(43));
        assert!(InvitationToken::parse(&canonical_zero).is_ok());
        Ok(())
    }

    #[test]
    fn rejects_non_canonical_or_malformed_tokens() {
        let huge = "k".repeat(1 << 16);
        let non_canonical_tail = format!("{}F", &VALID_TOKEN[..VALID_TOKEN.len() - 1]);
        let bad_inputs = [
            "",
            VALID_BODY,
            "susu_inv_",
            &format!("susu_ses_{VALID_BODY}"),
            &format!("susu_key_{VALID_BODY}"),
            &format!("SUSU_INV_{VALID_BODY}"),
            &VALID_TOKEN[..VALID_TOKEN.len() - 1],
            &format!("{VALID_TOKEN}A"),
            &format!(" {VALID_TOKEN}"),
            &format!("{VALID_TOKEN} "),
            &format!("{VALID_TOKEN}\n"),
            &format!("{VALID_TOKEN}\0"),
            &non_canonical_tail,
            &format!("susu_inv_{}+", &VALID_BODY[..42]),
            &format!("{}=", &VALID_TOKEN[..VALID_TOKEN.len() - 1]),
            &huge,
        ];

        for bad in bad_inputs {
            assert_eq!(
                InvitationToken::parse(bad).map_err(|e| e.code),
                Err(CODE_INVALID_INVITATION),
                "expected invalid token to be rejected: len={}",
                bad.len()
            );
        }
    }

    #[test]
    fn first_run_secret_reads_and_validates_lazily() {
        assert_eq!(first_run_secret(&SingleEnv(None)), None);
        assert_eq!(
            first_run_secret(&SingleEnv(Some("bad-token".to_owned()))),
            None
        );
        assert_eq!(
            first_run_secret(&SingleEnv(Some(VALID_TOKEN.to_owned())))
                .as_ref()
                .map(InvitationToken::as_str),
            Some(VALID_TOKEN)
        );
    }
}
