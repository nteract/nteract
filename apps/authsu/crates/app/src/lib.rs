//! Feature handlers and async request composition root for `authsu`.
//!
//! ## Workspace crate DAG (enforced at compile time by Cargo)
//!
//! - `authsu-policy` — zero-dependency, Verus-verifiable policy decisions and state machines.
//! - `authsu-input` — cohesive parse-don't-validate inbound value types and secret/config readers.
//! - `authsu-http` — pure HTTP framing, CORS, prechecks, and structured `ApiError`.
//! - `authsu-store` — all SQL statements, `RowDecoder`, `BatchExec` port, and `Store`.
//! - `authsu-auth` — `RouteTable`, credential/access boundary, and `RequestContext`.
//! - `authsu-app` — feature handlers (`health`, `firstrun`, ...) and [`handle_fetch`] composition root.
//! - `authsu-worker` — thin `wasm-bindgen` / `wasm-bindgen-futures` shim.

pub mod firstrun;
pub mod health;
pub mod outbox;
pub mod registration;
pub mod syncout;

pub use authsu_auth as auth;
pub use authsu_http as http;
pub use authsu_input as input;
pub use authsu_policy as policy;
pub use authsu_store as store;

use std::sync::OnceLock;

use authsu_auth::{
    Clock, Crypto, RequestBody, RequestContext, RouteSpec, RouteTable, RouteTableError,
};
use authsu_http::cors::{self, CorsDecision, CorsPaths};
use authsu_http::{ApiError, ErrorKind, RequestMeta, Response};
use authsu_input::{Env, Unicode};
use authsu_store::{BatchExec, Store};

use outbox::{DispatchTask, NotifySink, QueueProducer, TaskCollector};
use syncout::{run_sync_task, DispatchReport, JwsSigner, ProfileSubject, SyncLogEvent, SyncTask};

/// Cron expression registered in `wrangler.jsonc` for periodic profile-sync drains.
pub const SYNC_CRON: &str = "*/10 * * * *";

/// Log code emitted when `handle_scheduled` receives an unrecognized cron expression.
pub const CODE_UNKNOWN_CRON: &str = "unknown_cron";

static ROUTES: OnceLock<Result<RouteTable<RouteId>, RouteTableError>> = OnceLock::new();
static CORS_PATHS: CorsPaths = CorsPaths::EMPTY;

/// HTTP response paired with any post-response background dispatch tasks to
/// schedule after the response returns (`ctx.waitUntil`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FetchOutcome {
    /// Completed HTTP response.
    pub response: Response,
    /// Post-commit queue dispatch tasks to run asynchronously after the response.
    pub tasks: Vec<SyncTask>,
}

macro_rules! define_routes {
    ($( $id:ident => ($spec:expr, $handler:path $(, $mode:ident)?) ),* $(,)?) => {
        /// Compile-time route identifier for static, allocation-free dispatch.
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
        pub enum RouteId {
            $(
                #[doc = concat!("Route handled by `", stringify!($handler), "`.")]
                $id,
            )*
        }

        const ROUTE_SPECS: &[RouteSpec<RouteId>] = &[
            $( $spec.with_handle(RouteId::$id), )*
        ];

        async fn dispatch_route(
            id: RouteId,
            ctx: &RequestContext<'_>,
            body: Vec<u8>,
            notify: &dyn NotifySink<ProfileSubject>,
        ) -> Result<Response, ApiError> {
            match id {
                $( RouteId::$id => define_routes!(@call $handler, ctx, body, notify $(, $mode)?), )*
            }
        }
    };
    (@call $handler:path, $ctx:expr, $body:expr, $notify:expr) => {
        $handler($ctx).await
    };
    (@call $handler:path, $ctx:expr, $body:expr, $notify:expr, with_body) => {
        $handler($ctx, &$body).await
    };
    (@call $handler:path, $ctx:expr, $body:expr, $notify:expr, with_body_and_notify) => {
        $handler($ctx, &$body, $notify).await
    };
}

define_routes! {
    Health => (health::ROUTE, health::handle_health),
    FirstRun => (firstrun::ROUTE, firstrun::handle_post),
    PreRegister => (registration::ROUTE_PRE_REGISTER, registration::handle_pre_register, with_body),
    RegisterBegin => (registration::ROUTE_BEGIN, registration::handle_begin, with_body),
    RegisterFinish => (registration::ROUTE_FINISH, registration::handle_finish_with_notify, with_body_and_notify),
}

/// Build and validate the service's full route table.
pub fn try_build_route_table() -> Result<RouteTable<RouteId>, RouteTableError> {
    RouteTable::new(ROUTE_SPECS.iter().copied())
}

/// Return the cached route table or its construction error for this isolate.
pub fn route_table() -> Result<&'static RouteTable<RouteId>, &'static RouteTableError> {
    ROUTES.get_or_init(try_build_route_table).as_ref()
}

/// Build the service's CORS path configuration.
#[must_use]
pub const fn cors_paths() -> CorsPaths {
    CorsPaths::EMPTY
}

/// Handle a single incoming HTTP request asynchronously over platform ports.
#[allow(clippy::too_many_arguments)]
pub async fn handle_fetch(
    req: &RequestMeta,
    body: &dyn RequestBody,
    db: &dyn BatchExec,
    env: &dyn Env,
    clock: &dyn Clock,
    crypto: &dyn Crypto,
    unicode: &dyn Unicode,
) -> Response {
    handle_fetch_with_tasks(req, body, db, env, clock, crypto, unicode)
        .await
        .response
}

/// Handle a single incoming HTTP request and return any post-response
/// background dispatch tasks scheduled by committed writes.
#[allow(clippy::too_many_arguments)]
pub async fn handle_fetch_with_tasks(
    req: &RequestMeta,
    body: &dyn RequestBody,
    db: &dyn BatchExec,
    env: &dyn Env,
    clock: &dyn Clock,
    crypto: &dyn Crypto,
    unicode: &dyn Unicode,
) -> FetchOutcome {
    handle_fetch_with_routes(
        route_table(),
        &CORS_PATHS,
        req,
        body,
        db,
        env,
        clock,
        crypto,
        unicode,
    )
    .await
}

/// Handle a single incoming HTTP request against an explicit route table and
/// CORS config, returning both the response and any post-response dispatch tasks.
#[allow(clippy::too_many_arguments)]
pub async fn handle_fetch_with(
    routes: &RouteTable<RouteId>,
    paths: &CorsPaths,
    req: &RequestMeta,
    body: &dyn RequestBody,
    db: &dyn BatchExec,
    env: &dyn Env,
    clock: &dyn Clock,
    crypto: &dyn Crypto,
    unicode: &dyn Unicode,
) -> FetchOutcome {
    handle_fetch_with_routes(
        Ok(routes),
        paths,
        req,
        body,
        db,
        env,
        clock,
        crypto,
        unicode,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn handle_fetch_with_routes(
    routes: Result<&RouteTable<RouteId>, &RouteTableError>,
    paths: &CorsPaths,
    req: &RequestMeta,
    body: &dyn RequestBody,
    db: &dyn BatchExec,
    env: &dyn Env,
    clock: &dyn Clock,
    crypto: &dyn Crypto,
    unicode: &dyn Unicode,
) -> FetchOutcome {
    match cors::evaluate(req, paths, env) {
        CorsDecision::ShortCircuit(response) => FetchOutcome {
            response,
            tasks: Vec::new(),
        },
        CorsDecision::Continue(cors_headers) => {
            let collector = TaskCollector::new();
            let mut response = match routes {
                Ok(routes) => {
                    let ctx = RequestContext {
                        req,
                        env,
                        clock,
                        crypto,
                        unicode,
                        store: Store::new(db),
                    };
                    routes
                        .dispatch(&ctx, body, |id, ctx, body| {
                            dispatch_route(id, ctx, body, &collector)
                        })
                        .await
                }
                Err(error) => Response::from_error(
                    req,
                    &ApiError::new(ErrorKind::Internal, "invalid_route_table", "internal error")
                        .with_cause(error.to_string()),
                ),
            };
            cors::apply_headers(&mut response, cors_headers);
            FetchOutcome {
                response,
                tasks: collector.into_tasks(),
            }
        }
    }
}

/// Handle a scheduled cron trigger by dispatching on `cron`.
///
/// Recognized triggers:
/// - [`SYNC_CRON`] (`"*/10 * * * *"`): runs one bounded oldest-first drain pass
///   over `profile_pending`.
///
/// Unrecognized cron expressions return a failed report with [`CODE_UNKNOWN_CRON`]
/// instead of silently running the wrong job.
pub async fn handle_scheduled<Q, S>(
    cron: &str,
    db: &dyn BatchExec,
    queue: Q,
    env: &dyn Env,
    signer: &S,
) -> DispatchReport
where
    Q: QueueProducer,
    S: JwsSigner,
{
    match cron {
        SYNC_CRON => run_sync_task(&DispatchTask::Drain, Store::new(db), queue, env, signer).await,
        other => DispatchReport {
            sent: 0,
            superseded: 0,
            failed: 1,
            log_events: vec![SyncLogEvent {
                code: CODE_UNKNOWN_CRON.to_owned(),
                detail: format!("unrecognized cron trigger: {other:?}"),
            }],
        },
    }
}

#[cfg(test)]
mod tests {
    use std::future::Future;
    use std::task::{Context, Poll, Waker};

    use authsu_auth::{
        BodyFuture, BodyReadError, Clock, ClockError, HostCrypto, RequestBody, RouteTableError,
    };
    use authsu_http::cors::CorsPaths;
    use authsu_http::{Method, RequestMeta};
    use authsu_input::{Env, HostUnicode, VAR_UI_ORIGIN};
    use authsu_store::{BatchExec, BatchFuture, Statement};

    use super::handle_fetch_with_routes;

    struct UnusedBody;

    impl RequestBody for UnusedBody {
        fn read<'a>(&'a self, _limit: usize) -> BodyFuture<'a> {
            Box::pin(async { Err(BodyReadError::Failed("unexpected body read".into())) })
        }
    }

    struct UnusedDb;

    impl BatchExec for UnusedDb {
        fn exec<'a>(&'a self, _statements: &'a [Statement]) -> BatchFuture<'a> {
            Box::pin(async {
                Err(authsu_store::BatchExecError::Protocol(
                    "unexpected query".into(),
                ))
            })
        }
    }

    struct UiEnv;

    impl Env for UiEnv {
        fn get(&self, name: &str) -> Option<String> {
            (name == VAR_UI_ORIGIN).then(|| "https://app.susu.dev".to_owned())
        }
    }

    struct UnusedClock;

    impl Clock for UnusedClock {
        fn now_unix(&self) -> Result<i64, ClockError> {
            Err(ClockError("unexpected clock read".into()))
        }
    }

    #[test]
    fn invalid_route_table_returns_redacted_error_with_cors() -> Result<(), &'static str> {
        let error = RouteTableError::DuplicateRoute {
            method: Method::Get,
            path: "/healthz",
        };
        let mut request = RequestMeta::get("/healthz");
        request.origin = Some("https://app.susu.dev".to_owned());
        let mut future = Box::pin(handle_fetch_with_routes(
            Err(&error),
            &CorsPaths::EMPTY,
            &request,
            &UnusedBody,
            &UnusedDb,
            &UiEnv,
            &UnusedClock,
            &HostCrypto,
            &HostUnicode,
        ));
        let Poll::Ready(outcome) = future
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
        else {
            return Err("request unexpectedly suspended");
        };
        let response = outcome.response;
        assert!(outcome.tasks.is_empty());
        assert_eq!(response.status, 500);
        assert_eq!(
            response.body,
            br#"{"error":{"code":"internal","message":"internal error"}}"#
        );
        assert_eq!(
            response.header("Access-Control-Allow-Origin"),
            Some("https://app.susu.dev")
        );
        assert_eq!(response.log_events[0].code, "invalid_route_table");
        assert!(response.log_events[0].detail.contains("declared twice"));
        Ok(())
    }
}
