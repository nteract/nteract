//! `POST /api/pre-register` — advisory invitation offer lookup.

use authsu_auth::{map_clock_error, map_store_error, Credential, RequestContext, RouteSpec};
use authsu_http::strict::{decode_body, null_as_empty_string, FieldRule, Schema, ANY};
use authsu_http::{ApiError, BodyLimit, ErrorFormat, Media, Method, Response};
use authsu_input::InvitationToken;
use serde::{Deserialize, Serialize};

use super::{not_redeemable, MAX_PRE_REGISTER_BODY, PATH_PRE_REGISTER};

/// Route declaration for `POST /api/pre-register`.
pub const ROUTE_PRE_REGISTER: RouteSpec<()> = RouteSpec {
    method: Method::Post,
    path: PATH_PRE_REGISTER,
    body_limit: BodyLimit::Bytes(MAX_PRE_REGISTER_BODY),
    media: Media::Json,
    errors: ErrorFormat::Api,
    credential: Credential::None,
    handle: (),
};

const PRE_REGISTER_SCHEMA: Schema = Schema::Object(&[FieldRule {
    name: "invitationCode",
    schema: &ANY,
}]);

#[derive(Default, Deserialize)]
struct PreRegisterBody {
    #[serde(
        rename = "invitationCode",
        default,
        deserialize_with = "null_as_empty_string"
    )]
    invitation_code: String,
}

#[derive(Serialize)]
struct PreRegisterResponse {
    org: Option<InvitedOrgResponse>,
}

#[derive(Serialize)]
struct InvitedOrgResponse {
    name: String,
    role: &'static str,
}

/// Handle `POST /api/pre-register`. Advisory and read-only: creates no
/// challenge and does not consult deployment HMAC/origin configuration.
pub async fn handle_pre_register(
    ctx: &RequestContext<'_>,
    body: &[u8],
) -> Result<Response, ApiError> {
    let now = ctx.clock.now_unix().map_err(map_clock_error)?;
    let parsed: PreRegisterBody = decode_body(body, &PRE_REGISTER_SCHEMA)?;
    let token = InvitationToken::parse(&parsed.invitation_code)?;
    let token_hash = token.hash();
    let Some(offer) = ctx
        .store
        .invitation_offer(&token_hash, now)
        .await
        .map_err(map_store_error)?
    else {
        return Err(not_redeemable());
    };

    Response::json(
        200,
        &PreRegisterResponse {
            org: offer.org.map(|o| InvitedOrgResponse {
                name: o.name,
                role: o.role.as_str(),
            }),
        },
    )
}
