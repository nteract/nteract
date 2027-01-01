//! `POST /api/register/begin` — start passkey registration ceremony.

use authsu_auth::challenge;
use authsu_auth::{map_clock_error, map_store_error, Credential, RequestContext, RouteSpec};
use authsu_http::strict::{decode_body, null_as_empty_string, FieldRule, Schema, ANY};
use authsu_http::{ApiError, BodyLimit, ErrorFormat, ErrorKind, Media, Method, Response};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use serde::{Deserialize, Serialize};

use super::{
    load_registration_config, not_redeemable, Ceremony, CHALLENGE_TTL_SECS, CODE_CHALLENGE_FAILED,
    MAX_BEGIN_BODY, PATH_BEGIN, PUBLIC_KEY_CREDENTIAL_TYPE,
};

const DESC_CHALLENGE_FAILED: &str = "could not start registration";
const ALG_ES256: i32 = -7;

/// Route declaration for `POST /api/register/begin`.
pub const ROUTE_BEGIN: RouteSpec<()> = RouteSpec {
    method: Method::Post,
    path: PATH_BEGIN,
    body_limit: BodyLimit::Bytes(MAX_BEGIN_BODY),
    media: Media::Json,
    errors: ErrorFormat::Api,
    credential: Credential::None,
    handle: (),
};

const BEGIN_SCHEMA: Schema = Schema::Object(&[
    FieldRule {
        name: "invitationCode",
        schema: &ANY,
    },
    FieldRule {
        name: "name",
        schema: &ANY,
    },
    FieldRule {
        name: "email",
        schema: &ANY,
    },
    FieldRule {
        name: "orgName",
        schema: &ANY,
    },
]);

#[derive(Default, Deserialize)]
struct BeginBody {
    #[serde(
        rename = "invitationCode",
        default,
        deserialize_with = "null_as_empty_string"
    )]
    invitation_code: String,
    #[serde(default, deserialize_with = "null_as_empty_string")]
    name: String,
    #[serde(default, deserialize_with = "null_as_empty_string")]
    email: String,
    #[serde(rename = "orgName", default, deserialize_with = "null_as_empty_string")]
    org_name: String,
}

#[derive(Serialize)]
struct CreationOptions {
    #[serde(rename = "publicKey")]
    public_key: PublicKeyOptions,
}

#[derive(Serialize)]
struct PublicKeyOptions {
    rp: RpEntity,
    user: UserEntity,
    challenge: String,
    #[serde(rename = "pubKeyCredParams")]
    pub_key_cred_params: [CredParam; 1],
    timeout: i64,
    attestation: &'static str,
    #[serde(rename = "authenticatorSelection")]
    authenticator_selection: AuthenticatorSelection,
}

#[derive(Serialize)]
struct RpEntity {
    id: String,
    name: String,
}

#[derive(Serialize)]
struct UserEntity {
    id: String,
    name: String,
    #[serde(rename = "displayName")]
    display_name: String,
}

#[derive(Serialize)]
struct CredParam {
    #[serde(rename = "type")]
    cred_type: &'static str,
    alg: i32,
}

#[derive(Serialize)]
struct AuthenticatorSelection {
    #[serde(rename = "residentKey")]
    resident_key: &'static str,
    #[serde(rename = "userVerification")]
    user_verification: &'static str,
}

/// Handle `POST /api/register/begin`. Writes nothing.
pub async fn handle_begin(ctx: &RequestContext<'_>, body: &[u8]) -> Result<Response, ApiError> {
    let now = ctx.clock.now_unix().map_err(map_clock_error)?;
    let parsed: BeginBody = decode_body(body, &BEGIN_SCHEMA)?;
    let cmd = Ceremony::parse(
        &parsed.invitation_code,
        &parsed.name,
        &parsed.email,
        &parsed.org_name,
        ctx.unicode,
    )?;

    let cfg = load_registration_config(ctx)?;

    let token_hash = cmd.token.hash();
    let inv_type = ctx
        .store
        .redeemable_invitation_type(&token_hash, now)
        .await
        .map_err(map_store_error)?;
    if inv_type.is_none() {
        return Err(not_redeemable());
    }

    let expires_at = now.checked_add(CHALLENGE_TTL_SECS).ok_or_else(|| {
        ApiError::new(ErrorKind::Internal, "clock_overflow", "internal error")
            .with_cause("registration challenge expiry overflowed i64")
    })?;
    let (issued, handle) = challenge::create(
        &cfg.registration_key,
        ctx.crypto,
        expires_at,
        &cmd.associated_data(),
    )
    .map_err(|err| {
        ApiError::new(
            ErrorKind::Internal,
            CODE_CHALLENGE_FAILED,
            DESC_CHALLENGE_FAILED,
        )
        .with_cause(err.to_string())
    })?;

    Response::json(
        200,
        &CreationOptions {
            public_key: PublicKeyOptions {
                rp: RpEntity {
                    id: cfg.rp.id,
                    name: cfg.rp_name,
                },
                user: UserEntity {
                    id: URL_SAFE_NO_PAD.encode(handle),
                    name: cmd.email.as_str().to_owned(),
                    display_name: cmd.name.as_str().to_owned(),
                },
                challenge: URL_SAFE_NO_PAD.encode(issued),
                pub_key_cred_params: [CredParam {
                    cred_type: PUBLIC_KEY_CREDENTIAL_TYPE,
                    alg: ALG_ES256,
                }],
                timeout: CHALLENGE_TTL_SECS * 1000,
                attestation: "none",
                authenticator_selection: AuthenticatorSelection {
                    resident_key: "required",
                    user_verification: "required",
                },
            },
        },
    )
}
