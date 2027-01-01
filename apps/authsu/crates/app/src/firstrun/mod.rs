//! First-run bootstrap feature (`POST /api/first-run`).
//!
//! This endpoint is public, delegates the pure promotion/status decision to
//! `authsu_policy::firstrun`, keeps `FIRST_RUN_SECRET` reads lazy, and
//! atomically promotes a valid secret into a single-use admin invitation at
//! most once when the database has no users and no invitations.

use authsu_auth::{map_clock_error, map_store_error, Credential, RequestContext, RouteSpec};
use authsu_http::{ApiError, BodyLimit, ErrorFormat, ErrorKind, Media, Method, Response};
use authsu_policy::firstrun::{
    decide_first_run, needs_secret_check, FirstRunDecision, FirstRunStatus,
};
use authsu_store::{
    PromoteFirstRunOutcome, StoreError, CODE_FIRST_RUN_CHECK_FAILED, FIRST_RUN_INVITATION_TTL_SECS,
};
use serde::Serialize;
use uuid::Uuid;

/// URL path of `POST /api/first-run`.
pub const PATH: &str = "/api/first-run";

/// Error code returned when first-run setup cannot finish on the current database.
pub const CODE_BLOCKED: &str = "first_run_blocked";

/// Error code returned when an account already exists and first-run is closed.
pub const CODE_ACCEPTED: &str = "invitation_accepted";

/// Error code returned when the database is empty and `FIRST_RUN_SECRET` is unset or invalid.
pub const CODE_MISSING_SECRET: &str = "missing_secret";

const BLOCKED_MESSAGE: &str =
    "first-run setup cannot finish with this database: wipe it and redeploy";
const ACCEPTED_MESSAGE: &str = "first-run setup has already completed";
const MISSING_SECRET_MESSAGE: &str = "FIRST_RUN_SECRET is missing or invalid";
const UNAVAILABLE_MESSAGE: &str = "first-run status is temporarily unavailable";

#[derive(Serialize)]
struct StatusBody {
    status: &'static str,
}

/// Route declaration for `POST /api/first-run`.
pub const ROUTE: RouteSpec<()> = RouteSpec {
    method: Method::Post,
    path: PATH,
    body_limit: BodyLimit::Default,
    media: Media::Json,
    errors: ErrorFormat::Api,
    credential: Credential::None,
    handle: (),
};

fn response_for_non_promote(decision: FirstRunDecision) -> Result<Response, ApiError> {
    match decision {
        FirstRunDecision::AlreadyPending => Response::json(
            200,
            &StatusBody {
                status: FirstRunStatus::InvitationPending.as_str(),
            },
        ),
        FirstRunDecision::Consumed => {
            Err(
                ApiError::new(ErrorKind::Conflict, CODE_ACCEPTED, ACCEPTED_MESSAGE)
                    .with_cause("at least one user account already exists"),
            )
        }
        FirstRunDecision::Blocked => {
            Err(
                ApiError::new(ErrorKind::Conflict, CODE_BLOCKED, BLOCKED_MESSAGE)
                    .with_cause("an invitation exists, but no first-run invitation and no account"),
            )
        }
        FirstRunDecision::MissingSecret => Err(ApiError::new(
            ErrorKind::Misconfigured,
            CODE_MISSING_SECRET,
            MISSING_SECRET_MESSAGE,
        )
        .with_cause("database is empty and FIRST_RUN_SECRET is missing or malformed")),
        FirstRunDecision::Promote => Err(ApiError::new(
            ErrorKind::Unavailable,
            CODE_FIRST_RUN_CHECK_FAILED,
            UNAVAILABLE_MESSAGE,
        )
        .with_cause("first-run promotion did not insert against an empty database")),
    }
}

/// Handle `POST /api/first-run`.
pub async fn handle_post(ctx: &RequestContext<'_>) -> Result<Response, ApiError> {
    let state = ctx.store.first_run_state().await.map_err(map_store_error)?;
    let secret = if needs_secret_check(state) {
        authsu_input::first_run_secret(ctx.env)
    } else {
        None
    };

    match decide_first_run(state, secret.is_some()) {
        FirstRunDecision::Promote => {
            let Some(token) = secret else {
                return Err(ApiError::new(
                    ErrorKind::Misconfigured,
                    CODE_MISSING_SECRET,
                    MISSING_SECRET_MESSAGE,
                ));
            };
            let now = ctx.clock.now_unix().map_err(map_clock_error)?;
            let expires_at = now
                .checked_add(FIRST_RUN_INVITATION_TTL_SECS)
                .ok_or_else(|| {
                    ApiError::new(ErrorKind::Internal, "clock_overflow", "internal error")
                        .with_cause("first-run invitation expiry overflowed i64")
                })?;
            let id = Uuid::now_v7().to_string();
            let outcome = ctx
                .store
                .promote_first_run_invitation(&id, &token.hash(), now, expires_at)
                .await
                .map_err(|err| match err {
                    StoreError::Conflict { cause } => {
                        ApiError::new(ErrorKind::Conflict, CODE_BLOCKED, BLOCKED_MESSAGE)
                            .with_cause(cause)
                    }
                    other => map_store_error(other),
                })?;
            match outcome {
                PromoteFirstRunOutcome::Created => Response::json(
                    201,
                    &StatusBody {
                        status: FirstRunStatus::InvitationPending.as_str(),
                    },
                ),
                PromoteFirstRunOutcome::Skipped => {
                    let latest = ctx.store.first_run_state().await.map_err(map_store_error)?;
                    response_for_non_promote(decide_first_run(latest, true))
                }
            }
        }
        other => response_for_non_promote(other),
    }
}
