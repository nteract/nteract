//! First-run bootstrap status feature (`GET /api/first-run`).
//!
//! This endpoint is public, read-only, and delegates the pure status decision
//! to `authsu_policy::firstrun` while keeping `FIRST_RUN_SECRET` reads lazy.

use authsu_auth::{map_store_error, Credential, RequestContext, RouteSpec};
use authsu_http::{ApiError, BodyLimit, ErrorFormat, ErrorKind, Media, Method, Response};
use authsu_policy::firstrun::{decide_status, needs_secret_check, FirstRunDecision};
use serde::Serialize;

/// URL path of `GET /api/first-run`.
pub const PATH: &str = "/api/first-run";

/// Error code returned when first-run setup cannot finish on the current database.
pub const CODE_BLOCKED: &str = "first_run_blocked";

const BLOCKED_MESSAGE: &str =
    "first-run setup cannot finish with this database: wipe it and redeploy";

#[derive(Serialize)]
struct StatusBody {
    status: &'static str,
}

/// Route declaration for `GET /api/first-run`.
pub const ROUTE: RouteSpec<()> = RouteSpec {
    method: Method::Get,
    path: PATH,
    body_limit: BodyLimit::Default,
    media: Media::Json,
    errors: ErrorFormat::Api,
    credential: Credential::None,
    handle: (),
};

/// Handle `GET /api/first-run`.
pub async fn handle_status(ctx: &RequestContext<'_>) -> Result<Response, ApiError> {
    let state = ctx.store.first_run_state().await.map_err(map_store_error)?;
    let has_valid_secret =
        needs_secret_check(state) && authsu_input::first_run_secret(ctx.env).is_some();

    match decide_status(state, has_valid_secret) {
        FirstRunDecision::Status(status) => Response::json(
            200,
            &StatusBody {
                status: status.as_str(),
            },
        ),
        FirstRunDecision::Blocked => {
            Err(
                ApiError::new(ErrorKind::Conflict, CODE_BLOCKED, BLOCKED_MESSAGE)
                    .with_cause("an invitation exists, but no first-run invitation and no account"),
            )
        }
    }
}
