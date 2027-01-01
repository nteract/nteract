//! Deployment configuration reading and bare-origin validation.
//!
//! Environment values are read lazily through [`Env`] so secrets like
//! `FIRST_RUN_SECRET` are never consulted when not needed.

use std::fmt;
use std::net::Ipv6Addr;
use std::str::FromStr;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;
use thiserror::Error;

/// Worker secret holding the root HMAC key material.
pub const SECRET_HMAC: &str = "AUTH_HMAC_SECRET";

/// Shortest accepted `AUTH_HMAC_SECRET` in bytes.
pub const MIN_SECRET_LEN: usize = 32;

const REGISTRATION_CONTEXT: &str = "authsu/registration-challenge/v1";

/// Worker secret holding the first-run invitation token.
pub const SECRET_FIRST_RUN: &str = "FIRST_RUN_SECRET";

/// Worker secret holding the base64url PKCS#8 DER RSA private key used for
/// OAuth tokens and signed event-queue messages.
pub const SECRET_OAUTH_SIGNING_KEY: &str = "OAUTH_SIGNING_KEY";

/// Maximum accepted encoded character length of `OAUTH_SIGNING_KEY`.
pub const MAX_SIGNING_KEY_CHARS: usize = 8192;

/// Production Pages application origin (used as the event audience).
pub const PRODUCTION_APP_ORIGIN: &str = "https://app.susu.dev";

/// Local development Pages application origin (used when `API_ORIGIN` is local).
pub const DEVELOPMENT_APP_ORIGIN: &str = "http://localhost:9894";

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

/// WebAuthn relying party configuration derived from `UI_ORIGIN`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelyingParty {
    /// RP ID (`UI_ORIGIN` hostname without scheme or port).
    pub id: String,
    /// Exact origin allowed for WebAuthn ceremonies (`UI_ORIGIN`).
    pub origin: String,
}

/// Validated deployment configuration loaded per request for registration.
#[derive(Clone, PartialEq, Eq)]
pub struct AppConfig {
    /// Derived 32-byte HMAC key for registration challenges.
    pub registration_key: [u8; 32],
    /// Worker origin (`API_ORIGIN`).
    pub api: Origin,
    /// UI origin (`UI_ORIGIN`).
    pub ui: Origin,
    /// Relying party (`id = ui.host()`, `origin = ui.as_str()`).
    pub rp: RelyingParty,
    /// Display name shown by the browser (`ui.host()`).
    pub rp_name: String,
}

impl fmt::Debug for AppConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AppConfig")
            .field("registration_key", &"[REDACTED]")
            .field("api", &self.api)
            .field("ui", &self.ui)
            .field("rp", &self.rp)
            .field("rp_name", &self.rp_name)
            .finish()
    }
}

/// Deployment configuration errors matching `internal/config/config.go`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum ConfigError {
    /// `AUTH_HMAC_SECRET` is unset or shorter than [`MIN_SECRET_LEN`].
    #[error("signing secret is missing or too short")]
    MissingSecret,
    /// `API_ORIGIN` or `UI_ORIGIN` is missing or not a canonical bare origin.
    #[error("{0}: origin configuration is missing or invalid")]
    InvalidOrigin(&'static str),
}

/// Read and validate `AUTH_HMAC_SECRET`, `API_ORIGIN`, and `UI_ORIGIN` from `env`.
pub fn load_config(env: &dyn Env) -> Result<AppConfig, ConfigError> {
    let secret = env.get(SECRET_HMAC).ok_or(ConfigError::MissingSecret)?;
    if secret.len() < MIN_SECRET_LEN {
        return Err(ConfigError::MissingSecret);
    }

    let api = env
        .get(VAR_API_ORIGIN)
        .ok_or(ConfigError::InvalidOrigin(VAR_API_ORIGIN))?;
    let api = Origin::parse(&api).map_err(|_| ConfigError::InvalidOrigin(VAR_API_ORIGIN))?;

    let ui = env
        .get(VAR_UI_ORIGIN)
        .ok_or(ConfigError::InvalidOrigin(VAR_UI_ORIGIN))?;
    let ui = Origin::parse(&ui).map_err(|_| ConfigError::InvalidOrigin(VAR_UI_ORIGIN))?;

    let rp = RelyingParty {
        id: ui.host().to_owned(),
        origin: ui.as_str().to_owned(),
    };
    let rp_name = ui.host().to_owned();

    Ok(AppConfig {
        registration_key: derive_key(secret.as_bytes(), REGISTRATION_CONTEXT),
        api,
        ui,
        rp,
        rp_name,
    })
}

/// Select the canonical application audience for `api_origin`.
///
/// Matches `internal/audience.Select(apiOrigin).App()` in the Go oracle:
/// `http://localhost[:port]` selects [`DEVELOPMENT_APP_ORIGIN`]; every other
/// valid origin selects [`PRODUCTION_APP_ORIGIN`].
#[must_use]
pub const fn app_audience(api_origin: &Origin) -> &'static str {
    if api_origin.is_local() {
        DEVELOPMENT_APP_ORIGIN
    } else {
        PRODUCTION_APP_ORIGIN
    }
}

/// Errors returned when reading or decoding `OAUTH_SIGNING_KEY`.
///
/// Messages never include any portion of the configured secret value.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum SigningKeyError {
    /// `OAUTH_SIGNING_KEY` is unset or empty.
    #[error("oauth signing key is missing or invalid: OAUTH_SIGNING_KEY: is not set")]
    Missing,
    /// Value exceeds [`MAX_SIGNING_KEY_CHARS`] or contains CR/LF.
    #[error(
        "oauth signing key is missing or invalid: OAUTH_SIGNING_KEY: is not one line of at most {MAX_SIGNING_KEY_CHARS} characters"
    )]
    InvalidLine,
    /// Value is not canonical unpadded base64url.
    #[error(
        "oauth signing key is missing or invalid: OAUTH_SIGNING_KEY: is not base64url without padding"
    )]
    InvalidEncoding,
    /// Decoded bytes are not a single DER-encoded PKCS#8 `SEQUENCE` with no trailing data.
    #[error(
        "oauth signing key is missing or invalid: OAUTH_SIGNING_KEY: is not a canonical PKCS#8 DER sequence"
    )]
    InvalidDer,
}

/// Read `OAUTH_SIGNING_KEY` lazily from `env` and decode its PKCS#8 DER bytes.
pub fn load_signing_key_der(env: &dyn Env) -> Result<Vec<u8>, SigningKeyError> {
    let raw = env
        .get(SECRET_OAUTH_SIGNING_KEY)
        .ok_or(SigningKeyError::Missing)?;
    decode_signing_key_der(&raw)
}

/// Strictly decode an encoded `OAUTH_SIGNING_KEY` value into PKCS#8 DER bytes.
///
/// Rejects empty strings, values longer than [`MAX_SIGNING_KEY_CHARS`], CR/LF,
/// padded or non-canonical base64url, and trailing bytes after the outer DER
/// `SEQUENCE`. RSA modulus bounds and public exponent are verified by the
/// platform crypto signer port.
pub fn decode_signing_key_der(value: &str) -> Result<Vec<u8>, SigningKeyError> {
    if value.is_empty() {
        return Err(SigningKeyError::Missing);
    }
    if value.len() > MAX_SIGNING_KEY_CHARS || value.contains(['\r', '\n']) {
        return Err(SigningKeyError::InvalidLine);
    }
    let der = URL_SAFE_NO_PAD
        .decode(value.as_bytes())
        .map_err(|_| SigningKeyError::InvalidEncoding)?;
    validate_single_der_sequence(&der)?;
    Ok(der)
}

/// Verify that `der` is exactly one canonical DER `SEQUENCE` with definite
/// minimal-length encoding and zero trailing bytes.
fn validate_single_der_sequence(der: &[u8]) -> Result<(), SigningKeyError> {
    let (&tag, rest) = der.split_first().ok_or(SigningKeyError::InvalidDer)?;
    if tag != 0x30 {
        return Err(SigningKeyError::InvalidDer);
    }
    let (&len_byte, rest) = rest.split_first().ok_or(SigningKeyError::InvalidDer)?;
    let (content_len, content) = if len_byte & 0x80 == 0 {
        (usize::from(len_byte), rest)
    } else {
        let len_octets = usize::from(len_byte & 0x7f);
        if len_octets == 0 || len_octets > std::mem::size_of::<usize>() {
            return Err(SigningKeyError::InvalidDer);
        }
        if rest.len() < len_octets {
            return Err(SigningKeyError::InvalidDer);
        }
        let (len_bytes, tail) = rest.split_at(len_octets);
        // Canonical DER forbids leading zero length octets and short lengths
        // encoded in long form (< 128).
        if len_bytes[0] == 0 {
            return Err(SigningKeyError::InvalidDer);
        }
        let mut length = 0usize;
        for &byte in len_bytes {
            length = length
                .checked_shl(8)
                .and_then(|v| v.checked_add(usize::from(byte)))
                .ok_or(SigningKeyError::InvalidDer)?;
        }
        if length < 128 {
            return Err(SigningKeyError::InvalidDer);
        }
        (length, tail)
    };
    if content.len() != content_len {
        return Err(SigningKeyError::InvalidDer);
    }
    Ok(())
}

fn derive_key(root: &[u8], context: &str) -> [u8; 32] {
    // HMAC accepts any key length; `new_from_slice` is infallible for HMAC.
    #[allow(clippy::expect_used)]
    let mut mac = Hmac::<Sha256>::new_from_slice(root).expect("HMAC accepts any key length");
    mac.update(context.as_bytes());
    mac.finalize().into_bytes().into()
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

    #[test]
    fn app_audience_selects_dev_or_prod() -> Result<(), super::OriginError> {
        let prod = Origin::parse("https://auth.susu.dev")?;
        assert_eq!(super::app_audience(&prod), super::PRODUCTION_APP_ORIGIN);

        let local = Origin::parse("http://localhost:8787")?;
        assert_eq!(super::app_audience(&local), super::DEVELOPMENT_APP_ORIGIN);

        let local_default = Origin::parse("http://localhost")?;
        assert_eq!(
            super::app_audience(&local_default),
            super::DEVELOPMENT_APP_ORIGIN
        );
        Ok(())
    }

    #[test]
    fn decode_signing_key_der_validates_strictly() {
        use base64::engine::general_purpose::URL_SAFE_NO_PAD;
        use base64::Engine as _;

        // Short-form DER SEQUENCE containing 2 bytes (0x01, 0x02).
        let short_seq = [0x30u8, 0x02, 0x01, 0x02];
        let encoded_short = URL_SAFE_NO_PAD.encode(short_seq);
        assert_eq!(
            super::decode_signing_key_der(&encoded_short),
            Ok(short_seq.to_vec())
        );

        // Long-form DER SEQUENCE with 128 content bytes.
        let mut long_seq = vec![0x30u8, 0x81, 0x80];
        long_seq.extend(std::iter::repeat_n(0xaa, 128));
        let encoded_long = URL_SAFE_NO_PAD.encode(&long_seq);
        assert_eq!(super::decode_signing_key_der(&encoded_long), Ok(long_seq));

        // Empty / line / length rejections.
        assert_eq!(
            super::decode_signing_key_der(""),
            Err(super::SigningKeyError::Missing)
        );
        assert_eq!(
            super::decode_signing_key_der(&format!("{encoded_short}\n")),
            Err(super::SigningKeyError::InvalidLine)
        );
        assert_eq!(
            super::decode_signing_key_der(&format!("{encoded_short}\r")),
            Err(super::SigningKeyError::InvalidLine)
        );
        assert_eq!(
            super::decode_signing_key_der(&"A".repeat(super::MAX_SIGNING_KEY_CHARS + 1)),
            Err(super::SigningKeyError::InvalidLine)
        );

        // Padding and non-base64url rejections.
        assert_eq!(
            super::decode_signing_key_der(&format!("{encoded_short}==")),
            Err(super::SigningKeyError::InvalidEncoding)
        );
        assert_eq!(
            super::decode_signing_key_der("@@@"),
            Err(super::SigningKeyError::InvalidEncoding)
        );

        // Wrong tag, trailing byte, truncated, indefinite length, non-minimal length.
        let mut trailing = short_seq.to_vec();
        trailing.push(0x00);
        assert_eq!(
            super::validate_single_der_sequence(&[]),
            Err(super::SigningKeyError::InvalidDer)
        );
        let bad_der_cases = [
            vec![0x31, 0x02, 0x01, 0x02],
            trailing,
            vec![0x30, 0x03, 0x01, 0x02],
            vec![0x30, 0x80, 0x00, 0x00],
            vec![0x30, 0x81, 0x02, 0x01, 0x02],
            vec![0x30, 0x82, 0x00, 0x80],
        ];
        for bad in bad_der_cases {
            let encoded = URL_SAFE_NO_PAD.encode(&bad);
            assert_eq!(
                super::decode_signing_key_der(&encoded),
                Err(super::SigningKeyError::InvalidDer),
                "expected InvalidDer for {bad:?}"
            );
        }

        // Load from Env.
        let env = SingleEnv(super::SECRET_OAUTH_SIGNING_KEY, encoded_short);
        assert_eq!(super::load_signing_key_der(&env), Ok(short_seq.to_vec()));
        assert_eq!(
            super::load_signing_key_der(&SingleEnv("OTHER", "x".to_owned())),
            Err(super::SigningKeyError::Missing)
        );
    }
}
