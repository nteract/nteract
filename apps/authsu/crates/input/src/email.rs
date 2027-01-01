//! Email parser matching `internal/input/email.go`.

use std::fmt;
use std::str::FromStr;

use crate::InputError;

/// Maximum byte length of an email address (`users.email`).
pub const MAX_EMAIL_BYTES: usize = 200;

/// Maximum byte length of the local part (RFC 5321).
pub const MAX_EMAIL_LOCAL_BYTES: usize = 64;

/// Maximum byte length of one DNS label (RFC 1035).
pub const MAX_EMAIL_LABEL_BYTES: usize = 63;

/// Error code for a refused [`Email`].
pub const CODE_INVALID_EMAIL: &str = "invalid_email";

const DESC_INVALID_EMAIL: &str =
    "email must be an address of the form local@domain, 5 to 200 bytes, in ASCII, with a dotted domain name";

/// RFC 5322 `atext` less alphanumerics, `.`, and `&` (which Go's JSON escapes).
const EMAIL_LOCAL_SPECIALS: &[u8] = b"!#$%'*+-/=?^_`{|}~";

const MIN_DOMAIN_LABELS: usize = 2;

/// Validated conservative ASCII email address (`local@domain`).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Email(String);

impl Email {
    /// Parse an ASCII email address of at most [`MAX_EMAIL_BYTES`] bytes.
    pub fn parse(raw: &str) -> Result<Self, InputError> {
        if !valid_email(raw) {
            return Err(InputError::new(CODE_INVALID_EMAIL, DESC_INVALID_EMAIL));
        }
        Ok(Self(raw.to_owned()))
    }

    /// Returns the address verbatim as parsed.
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl FromStr for Email {
    type Err = InputError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse(s)
    }
}

impl fmt::Display for Email {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

fn valid_email(s: &str) -> bool {
    if s.len() > MAX_EMAIL_BYTES {
        return false;
    }
    let Some((local, domain)) = s.split_once('@') else {
        return false;
    };
    if domain.contains('@') {
        return false;
    }
    valid_email_local(local) && valid_email_domain(domain)
}

fn valid_email_local(s: &str) -> bool {
    if s.is_empty() || s.len() > MAX_EMAIL_LOCAL_BYTES {
        return false;
    }
    s.split('.').all(|atom| {
        !atom.is_empty()
            && atom
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || EMAIL_LOCAL_SPECIALS.contains(&b))
    })
}

fn valid_email_domain(s: &str) -> bool {
    let labels: Vec<&str> = s.split('.').collect();
    if labels.len() < MIN_DOMAIN_LABELS {
        return false;
    }
    if !labels.iter().all(|label| valid_email_label(label)) {
        return false;
    }
    let Some(tld) = labels.last() else {
        return false;
    };
    !tld.bytes().all(|b| b.is_ascii_digit())
}

fn valid_email_label(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.is_empty()
        || bytes.len() > MAX_EMAIL_LABEL_BYTES
        || bytes[0] == b'-'
        || bytes[bytes.len() - 1] == b'-'
    {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'-')
}

#[cfg(test)]
mod tests {
    use super::{Email, CODE_INVALID_EMAIL, MAX_EMAIL_BYTES};

    #[test]
    fn accepts_valid_ascii_emails() {
        for ok in [
            "a@b.c",
            "alice@example.com",
            "first.last+tag@sub-1.example.co.uk",
            "user_name!#$%'*-/=?^`{|}~@example.com",
        ] {
            assert_eq!(
                Email::parse(ok).map(|e| e.as_str().to_owned()),
                Ok(ok.to_owned())
            );
        }
    }

    #[test]
    fn rejects_invalid_emails() {
        let too_long = format!("{}@example.com", "a".repeat(MAX_EMAIL_BYTES));
        for bad in [
            "",
            "alice",
            "alice@localhost",
            "alice@@example.com",
            ".alice@example.com",
            "alice.@example.com",
            "a..b@example.com",
            "a&b@example.com",
            "alice@-example.com",
            "alice@example-.com",
            "alice@127.0.0.1",
            "alice@ex\u{00e9}.com",
            &too_long,
        ] {
            assert_eq!(
                Email::parse(bad).map_err(|e| e.code),
                Err(CODE_INVALID_EMAIL),
                "expected rejection for {bad:?}"
            );
        }
    }
}
