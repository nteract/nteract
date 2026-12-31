//! Deployment configuration reading and bare-origin validation.
//!
//! Environment values are read lazily through [`Env`] so secrets like
//! `FIRST_RUN_SECRET` are never consulted when not needed.

use std::fmt;
use std::net::Ipv6Addr;
use std::str::FromStr;

use thiserror::Error;

/// Worker secret holding the first-run invitation token.
pub const SECRET_FIRST_RUN: &str = "FIRST_RUN_SECRET";

/// Worker variable holding this Worker's own origin.
pub const VAR_API_ORIGIN: &str = "API_ORIGIN";

/// Worker variable holding the UI origin allowed for CORS and WebAuthn RP ID.
pub const VAR_UI_ORIGIN: &str = "UI_ORIGIN";

/// The sole hostname allowed over plain `http://`.
pub const LOCAL_HOST: &str = "localhost";

/// Maximum accepted byte length of a bare origin string.
pub const MAX_ORIGIN_LEN: usize = 255;

/// Lazily reads deploy-time environment variables and secrets.
pub trait Env {
    /// Returns the value of `name` if set, or `None`.
    fn get(&self, name: &str) -> Option<String>;
}

/// Errors returned when parsing a configured origin.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
#[error("origin configuration is missing or invalid")]
pub struct OriginError;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Scheme {
    Http,
    Https,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ParsedHost<'a> {
    RegName(&'a str),
    Ipv6(&'a str),
}

impl<'a> ParsedHost<'a> {
    const fn as_str(self) -> &'a str {
        match self {
            Self::RegName(h) | Self::Ipv6(h) => h,
        }
    }
}

/// A validated bare origin: lowercase scheme, host, and optional numeric port,
/// with no userinfo, path, query, or fragment.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Origin {
    raw: String,
    host: String,
    local: bool,
}

impl Origin {
    /// Parse and validate `value` as a bare origin.
    ///
    /// Accepts `https://<host>[:<port>]` for any valid ASCII host, and plain
    /// `http://localhost[:<port>]` for local development. Refuses uppercase,
    /// whitespace, userinfo, trailing slashes, paths, queries, fragments, and
    /// empty or non-numeric ports.
    pub fn parse(value: &str) -> Result<Self, OriginError> {
        if value.is_empty() || value.len() > MAX_ORIGIN_LEN || !value.is_ascii() {
            return Err(OriginError);
        }

        let (scheme, authority) = if let Some(rest) = value.strip_prefix("https://") {
            (Scheme::Https, rest)
        } else if let Some(rest) = value.strip_prefix("http://") {
            (Scheme::Http, rest)
        } else {
            return Err(OriginError);
        };

        // Refuse any uppercase ASCII so the value matches canonical browser Origin headers.
        if authority.is_empty() || authority.bytes().any(|b| b.is_ascii_uppercase()) {
            return Err(OriginError);
        }

        let (host, port) = split_host_port(authority)?;
        validate_host(host)?;

        if let Some(p) = port {
            validate_port(p)?;
        }

        let host_str = host.as_str();
        let local = scheme == Scheme::Http && host_str == LOCAL_HOST;
        if scheme != Scheme::Https && !local {
            return Err(OriginError);
        }

        Ok(Self {
            raw: value.to_owned(),
            host: host_str.to_owned(),
            local,
        })
    }

    /// The exact canonical origin string, as sent in a browser `Origin` header.
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.raw
    }

    /// The hostname alone (without scheme or port).
    #[must_use]
    pub fn host(&self) -> &str {
        &self.host
    }

    /// Whether this origin is `http://localhost` (with or without a port).
    #[must_use]
    pub const fn is_local(&self) -> bool {
        self.local
    }
}

impl FromStr for Origin {
    type Err = OriginError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse(s)
    }
}

impl AsRef<str> for Origin {
    fn as_ref(&self) -> &str {
        self.as_str()
    }
}

impl fmt::Display for Origin {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

fn split_host_port(authority: &str) -> Result<(ParsedHost<'_>, Option<&str>), OriginError> {
    if let Some(rest) = authority.strip_prefix('[') {
        let close = rest.find(']').ok_or(OriginError)?;
        let host = &rest[..close];
        let after = &rest[close + 1..];
        if after.is_empty() {
            Ok((ParsedHost::Ipv6(host), None))
        } else if let Some(port) = after.strip_prefix(':') {
            Ok((ParsedHost::Ipv6(host), Some(port)))
        } else {
            Err(OriginError)
        }
    } else if let Some((host, port)) = authority.split_once(':') {
        if port.contains(':') {
            return Err(OriginError);
        }
        Ok((ParsedHost::RegName(host), Some(port)))
    } else {
        Ok((ParsedHost::RegName(authority), None))
    }
}

fn validate_host(host: ParsedHost<'_>) -> Result<(), OriginError> {
    match host {
        ParsedHost::Ipv6(addr) => addr
            .parse::<Ipv6Addr>()
            .map(|_| ())
            .map_err(|_| OriginError),
        ParsedHost::RegName(name) => {
            if name.is_empty() {
                return Err(OriginError);
            }
            let valid = name.split('.').all(|label| {
                !label.is_empty()
                    && !label.starts_with('-')
                    && !label.ends_with('-')
                    && label
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            });
            if valid {
                Ok(())
            } else {
                Err(OriginError)
            }
        }
    }
}

fn validate_port(port: &str) -> Result<(), OriginError> {
    if port.is_empty() || port.starts_with('0') || !port.bytes().all(|b| b.is_ascii_digit()) {
        return Err(OriginError);
    }
    port.parse::<u16>().map(|_| ()).map_err(|_| OriginError)
}

/// Reads and validates `UI_ORIGIN` for CORS, returning `None` when unset or invalid.
#[must_use]
pub fn allowed_ui_origin(env: &dyn Env) -> Option<Origin> {
    let raw = env.get(VAR_UI_ORIGIN)?;
    Origin::parse(&raw).ok()
}

#[cfg(test)]
mod tests {
    use super::{allowed_ui_origin, Env, Origin, MAX_ORIGIN_LEN, VAR_UI_ORIGIN};

    struct SingleEnv(&'static str, String);

    impl Env for SingleEnv {
        fn get(&self, name: &str) -> Option<String> {
            (name == self.0).then(|| self.1.clone())
        }
    }

    #[test]
    fn accepts_valid_origins() -> Result<(), super::OriginError> {
        let https = Origin::parse("https://app.susu.dev")?;
        assert_eq!(https.as_str(), "https://app.susu.dev");
        assert_eq!(https.host(), "app.susu.dev");
        assert!(!https.is_local());

        let with_port = Origin::parse("https://app.susu.dev:8443")?;
        assert_eq!(with_port.host(), "app.susu.dev");
        assert!(!with_port.is_local());

        let local = Origin::parse("http://localhost:3000")?;
        assert_eq!(local.host(), "localhost");
        assert!(local.is_local());

        let local_no_port = Origin::parse("http://localhost")?;
        assert!(local_no_port.is_local());

        let ipv6 = Origin::parse("https://[::1]:443")?;
        assert_eq!(ipv6.host(), "::1");
        assert!(!ipv6.is_local());

        assert_eq!("https://app.susu.dev".parse::<Origin>()?, https);
        assert_eq!(https.to_string(), "https://app.susu.dev");
        Ok(())
    }

    #[test]
    fn rejects_invalid_origins() {
        let too_long = format!("https://{}.com", "a".repeat(MAX_ORIGIN_LEN));
        let bad = [
            "",
            "app.susu.dev",
            "ftp://app.susu.dev",
            "http://app.susu.dev",
            "http://127.0.0.1:3000",
            "http://[::1]:3000",
            "https://APP.susu.dev",
            "HTTPS://app.susu.dev",
            "https://app.susu.dev/",
            "https://app.susu.dev/path",
            "https://app.susu.dev?q=1",
            "https://app.susu.dev#frag",
            "https://user@app.susu.dev",
            "https://app.susu.dev ",
            " https://app.susu.dev",
            "https://",
            "https://:443",
            "https://app.susu.dev:",
            "https://app.susu.dev:0",
            "https://app.susu.dev:080",
            "https://app.susu.dev:65536",
            "https://app.susu.dev:abc",
            "https://.",
            "https://..",
            "https://.susu.dev",
            "https://susu.dev.",
            "https://app..susu.dev",
            "https://-app.susu.dev",
            "https://app-.susu.dev",
            "https://[]",
            "https://[not-ipv6]",
            "https://[::1]extra",
            &too_long,
        ];
        for raw in bad {
            assert!(
                Origin::parse(raw).is_err(),
                "expected origin to be rejected: {raw:?}"
            );
        }
    }

    #[test]
    fn allowed_ui_origin_parses_or_returns_none() {
        let ok_env = SingleEnv(VAR_UI_ORIGIN, "https://app.susu.dev".to_owned());
        assert_eq!(
            allowed_ui_origin(&ok_env).as_ref().map(Origin::as_str),
            Some("https://app.susu.dev")
        );

        let bad_env = SingleEnv(VAR_UI_ORIGIN, "http://evil.example".to_owned());
        assert_eq!(allowed_ui_origin(&bad_env), None);
    }
}
