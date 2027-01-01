//! Parse-don't-validate inbound value types, bearer secret helpers, and
//! deployment configuration readers.
//!
//! Every client-supplied value is parsed once into a newtype with a private
//! inner field so lower layers (`authsu-store`, `authsu-auth`, features) can
//! only receive validated values. Parsers refuse invalid input and never
//! rewrite (no trimming, case-folding, or normalization).

pub mod client;
pub mod config;
pub mod email;
pub mod picture;
pub mod secret;
pub mod text;
pub mod token;
pub mod unicode;

use thiserror::Error;

pub use client::{Client, ClientFacts};
pub use config::{
    allowed_ui_origin, app_audience, decode_signing_key_der, load_config, load_signing_key_der,
    AppConfig, ConfigError, Env, Origin, OriginError, RelyingParty, SigningKeyError,
    DEVELOPMENT_APP_ORIGIN, LOCAL_HOST, MAX_ORIGIN_LEN, MAX_SIGNING_KEY_CHARS, MIN_SECRET_LEN,
    PRODUCTION_APP_ORIGIN, SECRET_FIRST_RUN, SECRET_HMAC, SECRET_OAUTH_SIGNING_KEY, VAR_API_ORIGIN,
    VAR_UI_ORIGIN,
};
pub use email::{Email, CODE_INVALID_EMAIL, MAX_EMAIL_BYTES};
pub use picture::{default_picture_of, DEFAULT_MONOGRAM_THEME};
pub use text::{
    AccountName, OrgName, OrgNameChoice, CODE_INVALID_NAME, CODE_INVALID_ORG_NAME,
    MAX_ACCOUNT_NAME_BYTES, MAX_ORG_NAME_RUNES,
};
pub use token::{first_run_secret, InvitationToken, CODE_INVALID_INVITATION};
#[cfg(not(target_arch = "wasm32"))]
pub use unicode::HostUnicode;
pub use unicode::Unicode;

/// Classified client input parse error (transport-agnostic; mapped to HTTP 400
/// by `authsu-http`).
#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("{code}: {message}")]
pub struct InputError {
    /// Stable machine-readable error code.
    pub code: &'static str,
    /// Fixed client-safe description (never echoes raw client input).
    pub message: &'static str,
}

impl InputError {
    /// Construct a new [`InputError`].
    #[must_use]
    pub const fn new(code: &'static str, message: &'static str) -> Self {
        Self { code, message }
    }
}
