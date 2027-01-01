//! Passkey registration endpoints (`POST /api/register/begin` and
//! `POST /api/register/finish`).
//!
//! First-run bootstrap is promoted into a real `first_run` invitation by
//! `POST /api/first-run`, so registration does not special-case it.

use authsu_auth::challenge;
use authsu_auth::webauthn::{self, MAX_TRANSPORTS};
use authsu_auth::{map_clock_error, map_store_error, Credential, RequestContext, RouteSpec};
use authsu_http::strict::{
    decode_body, null_as_empty_string, null_as_empty_vec, null_as_zero_i64, FieldRule, Schema, ANY,
};
use authsu_http::{ApiError, BodyLimit, ErrorFormat, ErrorKind, Media, Method, Response};
use authsu_input::{
    default_picture_of, load_config, AccountName, Client, ClientFacts, Email, InvitationToken,
    OrgNameChoice, Unicode,
};
use authsu_policy::registration::role_for_invitation;
use authsu_store::{NewAccount, RegisterAuditClient, StoreError};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// URL path of `POST /api/register/begin`.
pub const PATH_BEGIN: &str = "/api/register/begin";

/// URL path of `POST /api/register/finish`.
pub const PATH_FINISH: &str = "/api/register/finish";

/// How long a begin challenge stays valid (5 minutes, in seconds).
pub const CHALLENGE_TTL_SECS: i64 = 5 * 60;

/// Maximum request body size for `/api/register/begin` (16 KiB).
pub const MAX_BEGIN_BODY: usize = 16 << 10;

/// Maximum request body size for `/api/register/finish` (32 KiB).
pub const MAX_FINISH_BODY: usize = 32 << 10;

/// Error code shared by malformed (400) and unredeemable (403) invitation tokens.
pub const CODE_INVALID_INVITATION: &str = authsu_input::CODE_INVALID_INVITATION;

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
const DESC_CHALLENGE_FAILED: &str = "could not start registration";
const DESC_INVALID_CHALLENGE: &str = "the registration challenge is not valid or has expired";
const DESC_INVALID_CREDENTIAL: &str = "the passkey registration response is not valid";
const DESC_CONFLICT: &str = "registration could not be completed: the invitation was already used or this registration was already submitted";

const PUBLIC_KEY_CREDENTIAL_TYPE: &str = "public-key";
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

/// Route declaration for `POST /api/register/finish`.
pub const ROUTE_FINISH: RouteSpec<()> = RouteSpec {
    method: Method::Post,
    path: PATH_FINISH,
    body_limit: BodyLimit::Bytes(MAX_FINISH_BODY),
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

const TRANSPORTS_SCHEMA: Schema = Schema::Array {
    max_items: Some(MAX_TRANSPORTS),
    elem: &ANY,
};

const RESPONSE_SCHEMA: Schema = Schema::Object(&[
    FieldRule {
        name: "clientDataJSON",
        schema: &ANY,
    },
    FieldRule {
        name: "attestationObject",
        schema: &ANY,
    },
    FieldRule {
        name: "transports",
        schema: &TRANSPORTS_SCHEMA,
    },
    FieldRule {
        name: "authenticatorData",
        schema: &ANY,
    },
    FieldRule {
        name: "publicKey",
        schema: &ANY,
    },
    FieldRule {
        name: "publicKeyAlgorithm",
        schema: &ANY,
    },
]);

const CREDENTIAL_SCHEMA: Schema = Schema::Object(&[
    FieldRule {
        name: "id",
        schema: &ANY,
    },
    FieldRule {
        name: "rawId",
        schema: &ANY,
    },
    FieldRule {
        name: "type",
        schema: &ANY,
    },
    FieldRule {
        name: "response",
        schema: &RESPONSE_SCHEMA,
    },
    FieldRule {
        name: "authenticatorAttachment",
        schema: &ANY,
    },
    FieldRule {
        name: "clientExtensionResults",
        schema: &ANY,
    },
]);

const FINISH_SCHEMA: Schema = Schema::Object(&[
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
    FieldRule {
        name: "credential",
        schema: &CREDENTIAL_SCHEMA,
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

#[derive(Default, Deserialize)]
struct FinishBody {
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
    #[serde(default, deserialize_with = "null_as_default_credential")]
    credential: CredentialBody,
}

#[derive(Default, Deserialize)]
struct CredentialBody {
    #[serde(default, deserialize_with = "null_as_empty_string")]
    id: String,
    #[serde(rename = "rawId", default, deserialize_with = "null_as_empty_string")]
    raw_id: String,
    #[serde(rename = "type", default, deserialize_with = "null_as_empty_string")]
    cred_type: String,
    #[serde(default, deserialize_with = "null_as_default_attestation")]
    response: AttestationBody,
    #[serde(
        rename = "authenticatorAttachment",
        default,
        deserialize_with = "null_as_empty_string"
    )]
    _authenticator_attachment: String,
    #[serde(rename = "clientExtensionResults", default)]
    client_extension_results: Option<serde_json::Map<String, serde_json::Value>>,
}

#[derive(Default, Deserialize)]
struct AttestationBody {
    #[serde(
        rename = "clientDataJSON",
        default,
        deserialize_with = "null_as_empty_string"
    )]
    client_data_json: String,
    #[serde(
        rename = "attestationObject",
        default,
        deserialize_with = "null_as_empty_string"
    )]
    attestation_object: String,
    #[serde(default, deserialize_with = "null_as_empty_vec")]
    transports: Vec<String>,
    #[serde(
        rename = "authenticatorData",
        default,
        deserialize_with = "null_as_empty_string"
    )]
    _authenticator_data: String,
    #[serde(
        rename = "publicKey",
        default,
        deserialize_with = "null_as_empty_string"
    )]
    _public_key: String,
    #[serde(
        rename = "publicKeyAlgorithm",
        default,
        deserialize_with = "null_as_zero_i64"
    )]
    _public_key_algorithm: i64,
}

fn null_as_default_credential<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<CredentialBody, D::Error> {
    Ok(Option::<CredentialBody>::deserialize(d)?.unwrap_or_default())
}

fn null_as_default_attestation<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<AttestationBody, D::Error> {
    Ok(Option::<AttestationBody>::deserialize(d)?.unwrap_or_default())
}

struct Ceremony {
    token: InvitationToken,
    name: AccountName,
    email: Email,
    org_name: OrgNameChoice,
}

impl Ceremony {
    fn parse(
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

    fn associated_data(&self) -> [&[u8]; 4] {
        [
            self.token.as_str().as_bytes(),
            self.name.as_str().as_bytes(),
            self.email.as_str().as_bytes(),
            self.org_name.as_str().as_bytes(),
        ]
    }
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

#[derive(Serialize)]
struct FinishResponse {
    #[serde(rename = "userId")]
    user_id: String,
    role: &'static str,
}

fn not_redeemable() -> ApiError {
    ApiError::new(
        ErrorKind::Forbidden,
        CODE_INVALID_INVITATION,
        DESC_NOT_REDEEMABLE,
    )
}

fn invalid_credential(cause: impl Into<String>) -> ApiError {
    ApiError::new(
        ErrorKind::BadRequest,
        CODE_INVALID_CREDENTIAL,
        DESC_INVALID_CREDENTIAL,
    )
    .with_cause(cause)
}

fn check_envelope(cred: &CredentialBody) -> Result<(), ApiError> {
    if cred.cred_type != PUBLIC_KEY_CREDENTIAL_TYPE {
        return Err(invalid_credential(format!(
            "credential type is not public-key: {:?}",
            cred.cred_type
        )));
    }
    if cred
        .client_extension_results
        .as_ref()
        .is_some_and(|m| !m.is_empty())
    {
        return Err(invalid_credential(
            "client extension results for extensions that were not requested",
        ));
    }
    Ok(())
}

fn format_aaguid(id: [u8; 16]) -> String {
    Uuid::from_bytes(id).hyphenated().to_string()
}

fn audit_client(ctx: &RequestContext<'_>) -> RegisterAuditClient {
    let client = Client::parse(ClientFacts {
        ip: ctx.req.cf_connecting_ip.as_deref().unwrap_or(""),
        user_agent: ctx.req.user_agent.as_deref().unwrap_or(""),
        ray: ctx.req.cf_ray.as_deref().unwrap_or(""),
        country: ctx.req.cf_ipcountry.as_deref().unwrap_or(""),
        detail: None,
    });
    RegisterAuditClient {
        ip: client.ip().to_owned(),
        user_agent: client.user_agent().to_owned(),
        ray_id: client.ray().to_owned(),
        country: client.country().to_owned(),
        detail: client.detail().to_owned(),
    }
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

    let cfg = load_config(ctx.env).map_err(|err| {
        ApiError::new(ErrorKind::Internal, CODE_CHALLENGE_FAILED, "internal error")
            .with_cause(err.to_string())
    })?;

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

/// Handle `POST /api/register/finish`.
pub async fn handle_finish(ctx: &RequestContext<'_>, body: &[u8]) -> Result<Response, ApiError> {
    let now = ctx.clock.now_unix().map_err(map_clock_error)?;
    let parsed: FinishBody = decode_body(body, &FINISH_SCHEMA)?;
    let cmd = Ceremony::parse(
        &parsed.invitation_code,
        &parsed.name,
        &parsed.email,
        &parsed.org_name,
        ctx.unicode,
    )?;

    let cfg = load_config(ctx.env).map_err(|err| {
        ApiError::new(
            ErrorKind::Internal,
            CODE_REGISTRATION_FAILED,
            "internal error",
        )
        .with_cause(err.to_string())
    })?;

    check_envelope(&parsed.credential)?;

    let verified = webauthn::verify(
        webauthn::Registration {
            id: &parsed.credential.id,
            raw_id: &parsed.credential.raw_id,
            client_data_json: &parsed.credential.response.client_data_json,
            attestation_object: &parsed.credential.response.attestation_object,
            transports: &parsed.credential.response.transports,
        },
        &cfg.rp,
        ctx.crypto,
    )
    .map_err(|err| invalid_credential(err.to_string()))?;

    let handle = challenge::open(
        &cfg.registration_key,
        &verified.challenge,
        now,
        CHALLENGE_TTL_SECS,
        &cmd.associated_data(),
    )
    .map_err(|err| {
        ApiError::new(
            ErrorKind::BadRequest,
            CODE_INVALID_CHALLENGE,
            DESC_INVALID_CHALLENGE,
        )
        .with_cause(err.to_string())
    })?;

    let token_hash = cmd.token.hash();
    let Some(invitation_type) = ctx
        .store
        .redeemable_invitation_type(&token_hash, now)
        .await
        .map_err(map_store_error)?
    else {
        return Err(not_redeemable());
    };

    let Some(role) = role_for_invitation(&invitation_type) else {
        return Err(ApiError::new(
            ErrorKind::Internal,
            CODE_REGISTRATION_FAILED,
            "internal error",
        )
        .with_cause(format!("invitation type has no role: {invitation_type:?}")));
    };

    let user_id = Uuid::now_v7().to_string();
    let org_id = Uuid::now_v7().to_string();
    let credential_row_id = Uuid::now_v7().to_string();
    let audit_id = Uuid::now_v7().to_string();

    let account = NewAccount {
        user_id: user_id.clone(),
        user_handle: handle,
        role: role.to_owned(),
        org_id,
        org_name: cmd.org_name.or_name_of(&cmd.name).as_str().to_owned(),
        name: cmd.name.as_str().to_owned(),
        email: cmd.email.as_str().to_owned(),
        picture: default_picture_of(&cmd.name, ctx.unicode),
        token_hash,
        invitation_type,
        credential_row_id,
        credential_id: verified.credential.id,
        public_key: verified.credential.public_key,
        flags: verified.credential.flags.stored(),
        aaguid: format_aaguid(verified.credential.aaguid),
        transports: verified.credential.transports,
        created_at: now,
        audit_id,
        audit_client: audit_client(ctx),
    };

    ctx.store.create_account(&account).await.map_err(|err| {
        if let StoreError::Conflict { cause } = err {
            ApiError::new(ErrorKind::Conflict, CODE_ACCEPT_FAILED, DESC_CONFLICT).with_cause(cause)
        } else {
            map_store_error(err)
        }
    })?;

    Response::json(201, &FinishResponse { user_id, role })
}
