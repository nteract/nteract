//! Bearer secret prefixes and hashing.
//!
//! Tokens follow the form `"susu_<tag>_<43-char-unpadded-base64url>"`.
//! Stored rows hold only the SHA-256 hash of the complete token string,
//! prefix included.

use sha2::{Digest, Sha256};

/// Number of random bytes in a secret token body.
pub const BODY_BYTES: usize = 32;

/// Length of an unpadded base64url encoding of [`BODY_BYTES`] bytes.
pub const BODY_LEN: usize = 43;

/// Identifies a kind of bearer secret inside its token prefix.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Tag {
    /// Invitation token (`susu_inv_`).
    Invitation,
    /// Session cookie token (`susu_ses_`).
    Session,
    /// API key bearer token (`susu_key_`).
    ApiKey,
    /// OAuth authorization code (`susu_code_`).
    OAuthCode,
    /// OAuth refresh token (`susu_rt_`).
    OAuthRefresh,
    /// OAuth access token (`susu_at_`).
    OAuthAccess,
}

impl Tag {
    /// Prefix prepended to tokens of this kind.
    #[must_use]
    pub const fn prefix(self) -> &'static str {
        match self {
            Self::Invitation => "susu_inv_",
            Self::Session => "susu_ses_",
            Self::ApiKey => "susu_key_",
            Self::OAuthCode => "susu_code_",
            Self::OAuthRefresh => "susu_rt_",
            Self::OAuthAccess => "susu_at_",
        }
    }

    /// Exact byte length of a canonical token of this kind.
    #[must_use]
    pub const fn token_len(self) -> usize {
        self.prefix().len() + BODY_LEN
    }
}

/// Returns the SHA-256 digest of the complete token string, prefix included.
#[must_use]
pub fn hash(token: &str) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(token.as_bytes());
    hasher.finalize().into()
}

#[cfg(test)]
mod tests {
    use super::{hash, Tag, BODY_LEN};

    #[test]
    fn tag_lengths_match_prefix_plus_body() {
        for tag in [
            Tag::Invitation,
            Tag::Session,
            Tag::ApiKey,
            Tag::OAuthCode,
            Tag::OAuthRefresh,
            Tag::OAuthAccess,
        ] {
            assert_eq!(tag.token_len(), tag.prefix().len() + BODY_LEN);
        }
    }

    #[test]
    fn hash_matches_sha256_vector() {
        // SHA-256("") = e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
        let empty = hash("");
        assert_eq!(empty[0], 0xe3);
        assert_eq!(empty[1], 0xb0);
        assert_eq!(empty[31], 0x55);
    }
}
