//! Liveness health check feature (`GET /healthz`).

use authsu_auth::{Credential, RequestContext, RouteSpec};
use authsu_http::{ApiError, BodyLimit, ErrorFormat, Media, Method, Response};
use serde::Serialize;

/// URL path of `GET /healthz`.
pub const PATH: &str = "/healthz";

#[derive(Serialize)]
struct HealthBody {
    status: &'static str,
}

/// Route declaration for `GET /healthz`.
pub const ROUTE: RouteSpec<()> = RouteSpec {
    method: Method::Get,
    path: PATH,
    body_limit: BodyLimit::Default,
    media: Media::Json,
    errors: ErrorFormat::Api,
    credential: Credential::None,
    handle: (),
};

/// Handle `GET /healthz`.
pub async fn handle_health(_ctx: &RequestContext<'_>) -> Result<Response, ApiError> {
    Response::json(200, &HealthBody { status: "ok" })
}
