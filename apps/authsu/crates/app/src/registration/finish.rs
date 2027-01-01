//! `POST /api/register/finish` — verify passkey attestation and create account.

use authsu_auth::challenge;
use authsu_auth::webauthn::{self, MAX_TRANSPORTS};
use authsu_auth::{map_clock_error, map_store_error, Credential, RequestContext, RouteSpec};
use authsu_http::strict::{
    decode_body, null_as_empty_string, null_as_empty_vec, null_as_zero_i64, FieldRule, Schema, ANY,
};
use authsu_http::{ApiError, BodyLimit, ErrorFormat, ErrorKind, Media, Method, Response};
use authsu_input::{default_picture_of, Client, ClientFacts};
use authsu_store::{NewAccount, RegisterAuditClient, StoreError};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::outbox::{NoopNotifySink, NotifySink};
use crate::syncout::ProfileSubject;

use super::{
    load_registration_config, not_redeemable, Ceremony, CHALLENGE_TTL_SECS, CODE_ACCEPT_FAILED,
    CODE_INVALID_CHALLENGE, CODE_INVALID_CREDENTIAL, MAX_FINISH_BODY, PATH_FINISH,
    PUBLIC_KEY_CREDENTIAL_TYPE,
};

const DESC_INVALID_CHALLENGE: &str = "the registration challenge is not valid or has expired";
const DESC_INVALID_CREDENTIAL: &str = "the passkey registration response is not valid";
const DESC_CONFLICT: &str = "registration could not be completed: the invitation was already used or this registration was already submitted";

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

#[derive(Serialize)]
struct FinishResponse {
    #[serde(rename = "userId")]
    user_id: String,
    role: &'static str,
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

/// Handle `POST /api/register/finish` without emitting post-response sync tasks.
pub async fn handle_finish(ctx: &RequestContext<'_>, body: &[u8]) -> Result<Response, ApiError> {
    handle_finish_with_notify(ctx, body, &NoopNotifySink).await
}

/// Handle `POST /api/register/finish` and emit post-commit profile-sync
/// notifications for the created user and personal organization (if any).
pub async fn handle_finish_with_notify(
    ctx: &RequestContext<'_>,
    body: &[u8],
    notify: &dyn NotifySink<ProfileSubject>,
) -> Result<Response, ApiError> {
    let now = ctx.clock.now_unix().map_err(map_clock_error)?;
    let parsed: FinishBody = decode_body(body, &FINISH_SCHEMA)?;
    let cmd = Ceremony::parse(
        &parsed.invitation_code,
        &parsed.name,
        &parsed.email,
        &parsed.org_name,
        ctx.unicode,
    )?;

    let cfg = load_registration_config(ctx)?;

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

    let role = invitation_type.role().as_str();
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

    let created = ctx.store.create_account(&account).await.map_err(|err| {
        if let StoreError::Conflict { cause } = err {
            ApiError::new(ErrorKind::Conflict, CODE_ACCEPT_FAILED, DESC_CONFLICT).with_cause(cause)
        } else {
            map_store_error(err)
        }
    })?;

    notify.notify_one(ProfileSubject::user(user_id.clone()));
    if let Some(personal_org_id) = created.personal_org_id {
        notify.notify_one(ProfileSubject::org(personal_org_id));
    }

    Response::json(201, &FinishResponse { user_id, role })
}
