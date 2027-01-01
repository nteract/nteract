//! Passkey registration endpoints (`POST /api/pre-register`,
//! `POST /api/register/begin`, and `POST /api/register/finish`).
//!
//! First-run bootstrap is promoted into a real `first_run` invitation by
//! `POST /api/first-run`, so registration does not special-case it.

mod begin;
mod finish;
mod preregister;

pub use begin::{handle_begin, ROUTE_BEGIN};
pub use finish::{handle_finish, handle_finish_with_notify, ROUTE_FINISH};
pub use preregister::{handle_pre_register, ROUTE_PRE_REGISTER};

use authsu_auth::RequestContext;
use authsu_http::{ApiError, ErrorKind};
use authsu_input::{
    load_config, AccountName, AppConfig, Email, InvitationToken, OrgNameChoice, Unicode,
};

/// URL path of `POST /api/pre-register`.
pub const PATH_PRE_REGISTER: &str = "/api/pre-register";

/// URL path of `POST /api/register/begin`.
pub const PATH_BEGIN: &str = "/api/register/begin";

/// URL path of `POST /api/register/finish`.
pub const PATH_FINISH: &str = "/api/register/finish";

/// How long a begin challenge stays valid (5 minutes, in seconds).
pub const CHALLENGE_TTL_SECS: i64 = 5 * 60;

/// Maximum request body size for `/api/pre-register` (1 KiB).
pub const MAX_PRE_REGISTER_BODY: usize = 1 << 10;

/// Maximum request body size for `/api/register/begin` (16 KiB).
pub const MAX_BEGIN_BODY: usize = 16 << 10;

/// Maximum request body size for `/api/register/finish` (32 KiB).
pub const MAX_FINISH_BODY: usize = 32 << 10;

/// Error code shared by malformed (400) and unredeemable (403) invitation tokens.
pub const CODE_INVALID_INVITATION: &str = authsu_input::CODE_INVALID_INVITATION;

/// Error code when deployment HMAC or origin configuration is missing or invalid (503).
pub const CODE_NOT_CONFIGURED: &str = "not_configured";

/// Error code when challenge generation fails (500).
pub const CODE_CHALLENGE_FAILED: &str = "registration_challenge_failed";

/// Error code when a challenge is invalid or expired (400).
pub const CODE_INVALID_CHALLENGE: &str = "invalid_challenge";

/// Error code when a WebAuthn registration response is invalid (400).
pub const CODE_INVALID_CREDENTIAL: &str = "invalid_credential";

/// Error code for internal registration defects (500).
pub const CODE_REGISTRATION_FAILED: &str = "registration_failed";

/// Error code when account acceptance conflicts (409) or fails (503).
pub const CODE_ACCEPT_FAILED: &str = authsu_store::CODE_REGISTRATION_ACCEPT_FAILED;

const DESC_NOT_REDEEMABLE: &str = "invitation token is not valid";
const DESC_NOT_CONFIGURED: &str = "the service is not configured";
const PUBLIC_KEY_CREDENTIAL_TYPE: &str = "public-key";

pub(super) struct Ceremony {
    pub(super) token: InvitationToken,
    pub(super) name: AccountName,
    pub(super) email: Email,
    pub(super) org_name: OrgNameChoice,
}

impl Ceremony {
    pub(super) fn parse(
        raw_token: &str,
        raw_name: &str,
        raw_email: &str,
        raw_org_name: &str,
        unicode: &dyn Unicode,
    ) -> Result<Self, ApiError> {
        let token = InvitationToken::parse(raw_token)?;
        let name = AccountName::parse(raw_name, unicode)?;
        let email = Email::parse(raw_email)?;
        let org_name = OrgNameChoice::parse(raw_org_name, unicode)?;
        Ok(Self {
            token,
            name,
            email,
            org_name,
        })
    }

    pub(super) fn associated_data(&self) -> [&[u8]; 4] {
        [
            self.token.as_str().as_bytes(),
            self.name.as_str().as_bytes(),
            self.email.as_str().as_bytes(),
            self.org_name.as_str().as_bytes(),
        ]
    }
}

pub(super) fn not_redeemable() -> ApiError {
    ApiError::new(
        ErrorKind::Forbidden,
        CODE_INVALID_INVITATION,
        DESC_NOT_REDEEMABLE,
    )
}

pub(super) fn load_registration_config(ctx: &RequestContext<'_>) -> Result<AppConfig, ApiError> {
    load_config(ctx.env).map_err(|err| {
        ApiError::new(
            ErrorKind::Unavailable,
            CODE_NOT_CONFIGURED,
            DESC_NOT_CONFIGURED,
        )
        .with_cause(err.to_string())
    })
}
