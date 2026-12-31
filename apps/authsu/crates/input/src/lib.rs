//! Parse-don't-validate inbound value types, bearer secret helpers, and
//! deployment configuration readers.
//!
//! Every client-supplied value is parsed once into a newtype with a private
//! inner field so lower layers (`authsu-store`, `authsu-auth`, features) can
//! only receive validated values. Parsers refuse invalid input and never
//! rewrite (no trimming, case-folding, or normalization).

pub mod config;
pub mod secret;
pub mod token;

use thiserror::Error;

pub use config::{
    allowed_ui_origin, Env, Origin, OriginError, LOCAL_HOST, MAX_ORIGIN_LEN, SECRET_FIRST_RUN,
    VAR_API_ORIGIN, VAR_UI_ORIGIN,
};
pub use token::{first_run_secret, InvitationToken, CODE_INVALID_INVITATION};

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
