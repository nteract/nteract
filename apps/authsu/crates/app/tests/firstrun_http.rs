//! HTTP boundary, CORS, secret-read laziness, and boundedness tests for first-run.

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::task::{Context, Poll, Waker};

use authsu_app::auth::{
    BodyFuture, BodyReadError, Clock, ClockError, Credential, HostCrypto, RequestBody,
};
use authsu_app::firstrun;
use authsu_app::health;
use authsu_app::http::{
    BodyLimit, Media, Method, RequestMeta, Response, DEFAULT_MAX_BODY, MAX_PATH_BYTES,
};
use authsu_app::input::{Env, HostUnicode, InvitationToken, SECRET_FIRST_RUN, VAR_UI_ORIGIN};
use authsu_app::policy::firstrun::{decide_first_run, FirstRunDecision};
use authsu_app::store::{
    BatchExec, BatchExecError, BatchFuture, BatchResult, FirstRunState, SqlValue, Statement,
};
use authsu_app::{handle_fetch, try_build_route_table};

const VALID_BODY: &str = "k3Jx9Qp-Zr2_LmN8vB5tYcD1fGhWaXeUoIiS7dTqA0E";
const VALID_SECRET: &str = "susu_inv_k3Jx9Qp-Zr2_LmN8vB5tYcD1fGhWaXeUoIiS7dTqA0E";

type TestResult = Result<(), Box<dyn std::error::Error>>;

fn block_on<F: Future>(fut: F) -> Result<F::Output, String> {
    let mut cx = Context::from_waker(Waker::noop());
    let mut pinned = Box::pin(fut);
    match pinned.as_mut().poll(&mut cx) {
        Poll::Ready(out) => Ok(out),
        Poll::Pending => Err("sync test future unexpectedly returned Poll::Pending".to_owned()),
    }
}

struct TrackingEnv {
    values: HashMap<String, String>,
    reads: RefCell<HashMap<String, usize>>,
}

impl TrackingEnv {
    fn new(pairs: &[(&str, &str)]) -> Self {
        Self {
            values: pairs
                .iter()
                .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
                .collect(),
            reads: RefCell::new(HashMap::new()),
        }
    }

    fn read_count(&self, name: &str) -> usize {
        self.reads.borrow().get(name).copied().unwrap_or(0)
    }
}

impl Env for TrackingEnv {
    fn get(&self, name: &str) -> Option<String> {
        *self.reads.borrow_mut().entry(name.to_owned()).or_insert(0) += 1;
        self.values.get(name).cloned()
    }
}

struct FakeDb {
    outcomes: RefCell<VecDeque<Result<Vec<BatchResult>, BatchExecError>>>,
    calls: Cell<usize>,
}

impl FakeDb {
    fn state_outcome(state: FirstRunState) -> Result<Vec<BatchResult>, BatchExecError> {
        Ok(vec![BatchResult {
            changes: 0,
            rows: vec![vec![
                SqlValue::Integer(i64::from(state.has_users)),
                SqlValue::Integer(i64::from(state.has_invitations)),
                SqlValue::Integer(i64::from(state.has_first_run_invitation)),
            ]],
        }])
    }

    fn of_state(state: FirstRunState) -> Self {
        Self::of_outcomes(vec![Self::state_outcome(state)])
    }

    fn of_outcomes(outcomes: Vec<Result<Vec<BatchResult>, BatchExecError>>) -> Self {
        Self {
            outcomes: RefCell::new(VecDeque::from(outcomes)),
            calls: Cell::new(0),
        }
    }

    fn unused() -> Self {
        Self::of_outcomes(vec![])
    }
}

impl BatchExec for FakeDb {
    fn exec<'a>(&'a self, _statements: &'a [Statement]) -> BatchFuture<'a> {
        self.calls.set(self.calls.get() + 1);
        let outcome = self.outcomes.borrow_mut().pop_front().unwrap_or_else(|| {
            Err(BatchExecError::Protocol(
                "DB called more times than expected".to_owned(),
            ))
        });
        Box::pin(async move { outcome })
    }
}

const TEST_NOW: i64 = 1_767_225_600;

struct FixedClock(i64);

impl Clock for FixedClock {
    fn now_unix(&self) -> Result<i64, ClockError> {
        Ok(self.0)
    }
}

struct FailingClock;

impl Clock for FailingClock {
    fn now_unix(&self) -> Result<i64, ClockError> {
        Err(ClockError("clock source unavailable".to_owned()))
    }
}

fn post_req(path: &str) -> RequestMeta {
    let mut req = RequestMeta::get(path);
    req.method = "POST".to_owned();
    req.content_types = vec!["application/json".to_owned()];
    req
}

struct FakeBody {
    mode: FakeBodyMode,
    calls: Cell<usize>,
    last_limit: Cell<Option<usize>>,
}

enum FakeBodyMode {
    Len(usize),
    Fail(&'static str),
}

impl FakeBody {
    fn empty() -> Self {
        Self::of_len(0)
    }

    fn of_len(len: usize) -> Self {
        Self {
            mode: FakeBodyMode::Len(len),
            calls: Cell::new(0),
            last_limit: Cell::new(None),
        }
    }

    fn failing(msg: &'static str) -> Self {
        Self {
            mode: FakeBodyMode::Fail(msg),
            calls: Cell::new(0),
            last_limit: Cell::new(None),
        }
    }
}

impl RequestBody for FakeBody {
    fn read<'a>(&'a self, limit: usize) -> BodyFuture<'a> {
        self.calls.set(self.calls.get() + 1);
        self.last_limit.set(Some(limit));
        let outcome = match self.mode {
            FakeBodyMode::Len(len) if len > limit => Err(BodyReadError::TooLarge),
            FakeBodyMode::Len(len) => Ok(vec![b'x'; len]),
            FakeBodyMode::Fail(msg) => Err(BodyReadError::Failed(msg.to_owned())),
        };
        Box::pin(async move { outcome })
    }
}

fn assert_secret_not_leaked(resp: &Response, secret: &str) -> TestResult {
    if secret.len() < 8 {
        return Ok(());
    }
    let mut combined = String::from_utf8(resp.body.clone())?;
    for (k, v) in &resp.headers {
        combined.push_str(k);
        combined.push_str(": ");
        combined.push_str(v);
        combined.push('\n');
    }
    let mut start = 0;
    while start + 8 <= secret.len() {
        let slice = &secret[start..start + 8];
        assert!(
            !combined.contains(slice),
            "response leaked secret fragment {slice:?}"
        );
        start += 4;
    }
    Ok(())
}

#[test]
fn route_table_and_firstrun_declaration_are_valid() -> TestResult {
    assert!(try_build_route_table().is_ok());

    let route = firstrun::ROUTE;
    assert_eq!(route.method, Method::Post);
    assert_eq!(route.path, "/api/first-run");
    assert_eq!(route.credential, Credential::None);
    assert_eq!(route.media, Media::Json);
    assert_eq!(route.body_limit, BodyLimit::Default);
    Ok(())
}

#[test]
fn firstrun_post_matrix_and_lazy_secret_reads() -> TestResult {
    struct Case {
        state: FirstRunState,
        secret: &'static str,
        promote_changes: Option<(i64, i64)>,
        follow_up_state: Option<FirstRunState>,
        want_status: u16,
        want_body: &'static str,
        want_db_calls: usize,
        want_secret_read: bool,
    }

    let cases = [
        Case {
            state: FirstRunState {
                has_users: true,
                has_invitations: false,
                has_first_run_invitation: false,
            },
            secret: VALID_SECRET,
            promote_changes: None,
            follow_up_state: None,
            want_status: 409,
            want_body: r#"{"error":{"code":"invitation_accepted","message":"first-run setup has already completed"}}"#,
            want_db_calls: 1,
            want_secret_read: false,
        },
        Case {
            state: FirstRunState {
                has_users: false,
                has_invitations: true,
                has_first_run_invitation: true,
            },
            secret: "",
            promote_changes: None,
            follow_up_state: None,
            want_status: 200,
            want_body: r#"{"status":"invitation_pending"}"#,
            want_db_calls: 1,
            want_secret_read: false,
        },
        Case {
            state: FirstRunState {
                has_users: false,
                has_invitations: true,
                has_first_run_invitation: false,
            },
            secret: VALID_SECRET,
            promote_changes: None,
            follow_up_state: None,
            want_status: 409,
            want_body: r#"{"error":{"code":"first_run_blocked","message":"first-run setup cannot finish with this database: wipe it and redeploy"}}"#,
            want_db_calls: 1,
            want_secret_read: false,
        },
        Case {
            state: FirstRunState::default(),
            secret: "",
            promote_changes: None,
            follow_up_state: None,
            want_status: 500,
            want_body: r#"{"error":{"code":"missing_secret","message":"FIRST_RUN_SECRET is missing or invalid"}}"#,
            want_db_calls: 1,
            want_secret_read: true,
        },
        Case {
            state: FirstRunState::default(),
            secret: "not-a-valid-token",
            promote_changes: None,
            follow_up_state: None,
            want_status: 500,
            want_body: r#"{"error":{"code":"missing_secret","message":"FIRST_RUN_SECRET is missing or invalid"}}"#,
            want_db_calls: 1,
            want_secret_read: true,
        },
        Case {
            state: FirstRunState::default(),
            secret: VALID_SECRET,
            promote_changes: Some((1, 1)),
            follow_up_state: None,
            want_status: 201,
            want_body: r#"{"status":"invitation_pending"}"#,
            want_db_calls: 2,
            want_secret_read: true,
        },
        Case {
            state: FirstRunState::default(),
            secret: VALID_SECRET,
            promote_changes: Some((0, 0)),
            follow_up_state: Some(FirstRunState {
                has_users: false,
                has_invitations: true,
                has_first_run_invitation: true,
            }),
            want_status: 200,
            want_body: r#"{"status":"invitation_pending"}"#,
            want_db_calls: 3,
            want_secret_read: true,
        },
        Case {
            state: FirstRunState::default(),
            secret: VALID_SECRET,
            promote_changes: Some((0, 0)),
            follow_up_state: Some(FirstRunState::default()),
            want_status: 503,
            want_body: r#"{"error":{"code":"first_run_check_failed","message":"first-run status is temporarily unavailable"}}"#,
            want_db_calls: 3,
            want_secret_read: true,
        },
    ];

    for case in cases {
        let env = TrackingEnv::new(&[(SECRET_FIRST_RUN, case.secret)]);
        let mut outcomes = vec![FakeDb::state_outcome(case.state)];
        if let Some((s_changes, i_changes)) = case.promote_changes {
            outcomes.push(Ok(vec![
                BatchResult {
                    changes: s_changes,
                    rows: vec![],
                },
                BatchResult {
                    changes: i_changes,
                    rows: vec![],
                },
            ]));
        }
        if let Some(follow_up) = case.follow_up_state {
            outcomes.push(FakeDb::state_outcome(follow_up));
        }
        let db = FakeDb::of_outcomes(outcomes);
        let body = FakeBody::empty();
        let req = post_req(firstrun::PATH);
        let clock = FixedClock(TEST_NOW);
        let resp = block_on(handle_fetch(
            &req,
            &body,
            &db,
            &env,
            &clock,
            &HostCrypto,
            &HostUnicode,
        ))?;

        assert_eq!(db.calls.get(), case.want_db_calls);
        assert_eq!(resp.status, case.want_status);
        assert_eq!(std::str::from_utf8(&resp.body)?, case.want_body);
        assert_eq!(resp.header("Cache-Control"), Some("no-store"));
        assert_eq!(
            env.read_count(SECRET_FIRST_RUN) > 0,
            case.want_secret_read,
            "unexpected FIRST_RUN_SECRET read behavior"
        );
        assert_secret_not_leaked(&resp, case.secret)?;
    }

    Ok(())
}

#[test]
fn invitation_token_parser_enforces_exact_canonical_shape_and_bounds() -> TestResult {
    let tok = InvitationToken::parse(VALID_SECRET)?;
    let canonical_zero = format!("susu_inv_{}", "A".repeat(43));
    assert!(InvitationToken::parse(&canonical_zero).is_ok());

    // Redacted Debug never leaks token contents.
    let dbg = format!("{tok:?}");
    assert!(!dbg.contains(VALID_BODY));

    let huge = "k".repeat(1 << 16);
    let non_canonical_tail = format!("{}F", &VALID_SECRET[..VALID_SECRET.len() - 1]);
    let bad_inputs = [
        "",
        VALID_BODY,
        "susu_inv_",
        &format!("susu_ses_{VALID_BODY}"),
        &format!("susu_key_{VALID_BODY}"),
        &format!("SUSU_INV_{VALID_BODY}"),
        &VALID_SECRET[..VALID_SECRET.len() - 1],
        &format!("{VALID_SECRET}A"),
        &format!(" {VALID_SECRET}"),
        &format!("{VALID_SECRET} "),
        &format!("{VALID_SECRET}\n"),
        &format!("{VALID_SECRET}\0"),
        &non_canonical_tail,
        &format!("susu_inv_{}+", &VALID_BODY[..42]),
        &format!("{}=", &VALID_SECRET[..VALID_SECRET.len() - 1]),
        &huge,
    ];

    for bad in bad_inputs {
        assert!(
            InvitationToken::parse(bad).is_err(),
            "expected invalid token to be rejected: len={}",
            bad.len()
        );
    }
    Ok(())
}

#[test]
fn http_method_and_size_bounds_refuse_before_db_or_env() -> TestResult {
    let env = TrackingEnv::new(&[(SECRET_FIRST_RUN, VALID_SECRET)]);
    let db = FakeDb::unused();

    let clock = FixedClock(TEST_NOW);
    // Missing Content-Type on POST is refused with 415 before body, DB, or env.
    let mut missing_type = RequestMeta::get(firstrun::PATH);
    missing_type.method = "POST".to_owned();
    let body = FakeBody::empty();
    let resp = block_on(handle_fetch(
        &missing_type,
        &body,
        &db,
        &env,
        &clock,
        &HostCrypto,
        &HostUnicode,
    ))?;
    assert_eq!(resp.status, 415);
    assert_eq!(
        std::str::from_utf8(&resp.body)?,
        r#"{"error":{"code":"unsupported_media_type","message":"request Content-Type must be application/json"}}"#
    );
    assert_eq!(body.calls.get(), 0);
    assert_eq!(db.calls.get(), 0);
    assert_eq!(env.read_count(SECRET_FIRST_RUN), 0);

    for method in ["GET", "PUT", "DELETE"] {
        let mut req = RequestMeta::get(firstrun::PATH);
        req.method = method.to_owned();
        let body = FakeBody::of_len(DEFAULT_MAX_BODY + 1);
        let resp = block_on(handle_fetch(
            &req,
            &body,
            &db,
            &env,
            &clock,
            &HostCrypto,
            &HostUnicode,
        ))?;
        assert_eq!(resp.status, 405);
        assert_eq!(resp.header("Allow"), Some("POST"));
        assert_eq!(resp.header("Cache-Control"), Some("no-store"));
        assert_eq!(body.calls.get(), 0);
    }

    // Oversized query string rejected with 413 before reading body or DB.
    let mut oversized_query = post_req(firstrun::PATH);
    oversized_query.raw_query = "a".repeat(DEFAULT_MAX_BODY + 1);
    let body = FakeBody::of_len(DEFAULT_MAX_BODY + 1);
    let resp = block_on(handle_fetch(
        &oversized_query,
        &body,
        &db,
        &env,
        &clock,
        &HostCrypto,
        &HostUnicode,
    ))?;
    assert_eq!(resp.status, 413);
    assert_eq!(body.calls.get(), 0);
    assert_eq!(
        std::str::from_utf8(&resp.body)?,
        r#"{"error":{"code":"query_too_large","message":"request query string is too large"}}"#
    );

    // Oversized path rejected with 404 before reading body or DB.
    let oversized_path = post_req(&format!("/{}", "x".repeat(MAX_PATH_BYTES + 1)));
    let body = FakeBody::empty();
    let resp = block_on(handle_fetch(
        &oversized_path,
        &body,
        &db,
        &env,
        &clock,
        &HostCrypto,
        &HostUnicode,
    ))?;
    assert_eq!(resp.status, 404);
    assert_eq!(body.calls.get(), 0);

    // Oversized POST body rejected with 413 body_too_large before DB or env, keeping CORS.
    let env_with_origin = TrackingEnv::new(&[
        (VAR_UI_ORIGIN, "https://app.susu.dev"),
        (SECRET_FIRST_RUN, VALID_SECRET),
    ]);
    let mut oversized_body_req = post_req(firstrun::PATH);
    oversized_body_req.origin = Some("https://app.susu.dev".to_owned());
    let oversized_body = FakeBody::of_len(DEFAULT_MAX_BODY + 1);
    let resp = block_on(handle_fetch(
        &oversized_body_req,
        &oversized_body,
        &db,
        &env_with_origin,
        &clock,
        &HostCrypto,
        &HostUnicode,
    ))?;
    assert_eq!(resp.status, 413);
    assert_eq!(oversized_body.calls.get(), 1);
    assert_eq!(oversized_body.last_limit.get(), Some(DEFAULT_MAX_BODY));
    assert_eq!(
        std::str::from_utf8(&resp.body)?,
        r#"{"error":{"code":"body_too_large","message":"request body is too large"}}"#
    );
    assert_eq!(
        resp.header("Access-Control-Allow-Origin"),
        Some("https://app.susu.dev")
    );
    assert_eq!(env_with_origin.read_count(SECRET_FIRST_RUN), 0);

    // Body read failure returns redacted 500 logged as body_read_failed.
    let failing_body = FakeBody::failing("stream reset");
    let resp = block_on(handle_fetch(
        &post_req(firstrun::PATH),
        &failing_body,
        &db,
        &env,
        &clock,
        &HostCrypto,
        &HostUnicode,
    ))?;
    assert_eq!(resp.status, 500);
    assert_eq!(
        std::str::from_utf8(&resp.body)?,
        r#"{"error":{"code":"internal","message":"internal error"}}"#
    );
    assert_eq!(resp.log_events[0].code, "body_read_failed");
    assert!(resp.log_events[0].detail.contains("stream reset"));

    // Body at or under 1 MiB succeeds (matches oracle's MaxBody: 0 -> defaultCap).
    for len in [4096, DEFAULT_MAX_BODY] {
        let ok_db = FakeDb::of_state(FirstRunState {
            has_users: false,
            has_invitations: true,
            has_first_run_invitation: true,
        });
        let body = FakeBody::of_len(len);
        let resp = block_on(handle_fetch(
            &post_req(firstrun::PATH),
            &body,
            &ok_db,
            &env,
            &clock,
            &HostCrypto,
            &HostUnicode,
        ))?;
        assert_eq!(resp.status, 200);
        assert_eq!(body.calls.get(), 1);
        assert_eq!(body.last_limit.get(), Some(DEFAULT_MAX_BODY));
    }

    // Failing clock during promotion returns redacted 500 without writing.
    let empty_db = FakeDb::of_state(FirstRunState::default());
    let resp = block_on(handle_fetch(
        &post_req(firstrun::PATH),
        &FakeBody::empty(),
        &empty_db,
        &env,
        &FailingClock,
        &HostCrypto,
        &HostUnicode,
    ))?;
    assert_eq!(resp.status, 500);
    assert_eq!(
        std::str::from_utf8(&resp.body)?,
        r#"{"error":{"code":"internal","message":"internal error"}}"#
    );
    assert_eq!(resp.log_events[0].code, "clock_failed");
    assert_eq!(empty_db.calls.get(), 1);

    assert_eq!(db.calls.get(), 0);
    assert_eq!(env.read_count(SECRET_FIRST_RUN), 1);
    Ok(())
}

#[test]
fn cors_preflight_and_credentialed_headers_behave_correctly() -> TestResult {
    let env = TrackingEnv::new(&[
        (VAR_UI_ORIGIN, "https://app.susu.dev"),
        (SECRET_FIRST_RUN, VALID_SECRET),
    ]);
    let db = FakeDb::unused();
    let clock = FixedClock(TEST_NOW);

    // Allowed preflight short-circuits with 204 before routing or DB.
    let mut preflight = RequestMeta::get(firstrun::PATH);
    preflight.method = "OPTIONS".to_owned();
    preflight.origin = Some("https://app.susu.dev".to_owned());
    preflight.access_control_request_method = Some("POST".to_owned());
    preflight.access_control_request_headers = Some("Content-Type".to_owned());

    let resp = block_on(handle_fetch(
        &preflight,
        &FakeBody::empty(),
        &db,
        &env,
        &clock,
        &HostCrypto,
        &HostUnicode,
    ))?;
    assert_eq!(resp.status, 204);
    assert_eq!(
        resp.header("Access-Control-Allow-Origin"),
        Some("https://app.susu.dev")
    );
    assert_eq!(
        resp.header("Access-Control-Allow-Credentials"),
        Some("true")
    );
    assert_eq!(resp.header("Access-Control-Allow-Methods"), Some("POST"));
    assert_eq!(
        resp.header("Access-Control-Allow-Headers"),
        Some("Content-Type")
    );
    assert_eq!(resp.header("Cache-Control"), Some("no-store"));

    // Disallowed origin gets Vary: Origin and no Allow-Origin.
    let mut foreign = RequestMeta::get(health::PATH);
    foreign.origin = Some("https://evil.example".to_owned());
    let resp = block_on(handle_fetch(
        &foreign,
        &FakeBody::empty(),
        &db,
        &env,
        &clock,
        &HostCrypto,
        &HostUnicode,
    ))?;
    assert_eq!(resp.status, 200);
    assert_eq!(resp.header("Vary"), Some("Origin"));
    assert_eq!(resp.header("Access-Control-Allow-Origin"), None);

    // Comma-joined duplicate Origin (as workerd merges repeated wire headers) is refused.
    let mut dup_origin = RequestMeta::get(health::PATH);
    dup_origin.origin = Some("https://app.susu.dev, https://app.susu.dev".to_owned());
    let resp = block_on(handle_fetch(
        &dup_origin,
        &FakeBody::empty(),
        &db,
        &env,
        &clock,
        &HostCrypto,
        &HostUnicode,
    ))?;
    assert_eq!(resp.status, 200);
    assert_eq!(resp.header("Vary"), Some("Origin"));
    assert_eq!(resp.header("Access-Control-Allow-Origin"), None);

    // Comma-joined duplicate Content-Type is refused by has_media_type.
    assert!(!authsu_app::http::has_media_type(
        &["application/json, application/json".to_owned()],
        authsu_app::http::Media::Json
    ));
    assert!(!authsu_app::http::has_media_type(
        &["application/json; charset=utf-8, text/plain".to_owned()],
        authsu_app::http::Media::Json
    ));

    assert_eq!(db.calls.get(), 0);
    Ok(())
}

#[test]
fn decide_first_run_pure_function_covers_all_branches() {
    assert_eq!(
        decide_first_run(
            FirstRunState {
                has_users: true,
                has_invitations: false,
                has_first_run_invitation: false,
            },
            false
        ),
        FirstRunDecision::Consumed
    );
    assert_eq!(
        decide_first_run(FirstRunState::default(), true),
        FirstRunDecision::Promote
    );
    assert_eq!(
        decide_first_run(FirstRunState::default(), false),
        FirstRunDecision::MissingSecret
    );
}

#[test]
fn firstrun_promote_uses_independent_uuidv7_label_and_never_leaks_secret_or_hash() -> TestResult {
    struct CapturingDb {
        outcomes: RefCell<VecDeque<Result<Vec<BatchResult>, BatchExecError>>>,
        captured: RefCell<Vec<Vec<Statement>>>,
    }

    impl BatchExec for CapturingDb {
        fn exec<'a>(&'a self, statements: &'a [Statement]) -> BatchFuture<'a> {
            self.captured.borrow_mut().push(statements.to_vec());
            let outcome = self.outcomes.borrow_mut().pop_front().unwrap_or_else(|| {
                Err(BatchExecError::Protocol(
                    "DB called more times than expected".to_owned(),
                ))
            });
            Box::pin(async move { outcome })
        }
    }

    let token_hash = InvitationToken::parse(VALID_SECRET)?.hash();
    let hash_prefix_hex: String = token_hash[..16]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let hash_hex: String = token_hash.iter().map(|b| format!("{b:02x}")).collect();
    let env = TrackingEnv::new(&[(SECRET_FIRST_RUN, VALID_SECRET)]);
    let clock = FixedClock(TEST_NOW);

    let mut seen_ids = Vec::new();
    for _ in 0..2 {
        let db = CapturingDb {
            outcomes: RefCell::new(VecDeque::from([
                FakeDb::state_outcome(FirstRunState::default()),
                Ok(vec![
                    BatchResult {
                        changes: 1,
                        rows: vec![],
                    },
                    BatchResult {
                        changes: 1,
                        rows: vec![],
                    },
                ]),
            ])),
            captured: RefCell::new(Vec::new()),
        };

        let resp = block_on(handle_fetch(
            &post_req(firstrun::PATH),
            &FakeBody::empty(),
            &db,
            &env,
            &clock,
            &HostCrypto,
            &HostUnicode,
        ))?;
        assert_eq!(resp.status, 201);

        let batches = db.captured.borrow();
        let promote = &batches[1];
        assert_eq!(promote.len(), 2);

        let (SqlValue::Text(secret_id), SqlValue::Text(inv_id), SqlValue::Text(label)) = (
            &promote[0].args[0],
            &promote[1].args[0],
            &promote[1].args[2],
        ) else {
            return Err("unexpected argument types in promote batch".into());
        };
        assert_eq!(secret_id, inv_id);
        assert_eq!(label, "First run: initial administrator");
        assert_eq!(inv_id.len(), 36);
        assert_eq!(inv_id.as_bytes()[14], b'7', "invitation id must be UUIDv7");
        assert!(
            matches!(inv_id.as_bytes()[19], b'8' | b'9' | b'a' | b'b'),
            "invitation id must have RFC 4122 variant"
        );
        let id_hex = inv_id.replace('-', "");
        assert_ne!(
            id_hex, hash_prefix_hex,
            "invitation id must never be derived from secret hash"
        );
        assert_secret_not_leaked(&resp, VALID_SECRET)?;
        let resp_blob = format!("{}{:?}", std::str::from_utf8(&resp.body)?, resp.headers);
        assert!(!resp_blob.contains(&hash_hex));
        assert!(!resp_blob.contains(&hash_hex.to_ascii_uppercase()));
        assert!(!resp_blob.contains(inv_id.as_str()));
        seen_ids.push(inv_id.clone());
    }
    assert_ne!(
        seen_ids[0], seen_ids[1],
        "independent promotions of the same secret must generate distinct UUIDv7 ids"
    );
    Ok(())
}

#[test]
fn firstrun_secret_hash_collision_returns_409_first_run_blocked() -> TestResult {
    let env = TrackingEnv::new(&[(SECRET_FIRST_RUN, VALID_SECRET)]);
    let db = FakeDb::of_outcomes(vec![
        FakeDb::state_outcome(FirstRunState::default()),
        Err(BatchExecError::Database(
            "SQLITE_CONSTRAINT_UNIQUE: secrets.hash".to_owned(),
        )),
    ]);
    let clock = FixedClock(TEST_NOW);

    let resp = block_on(handle_fetch(
        &post_req(firstrun::PATH),
        &FakeBody::empty(),
        &db,
        &env,
        &clock,
        &HostCrypto,
        &HostUnicode,
    ))?;
    assert_eq!(resp.status, 409);
    assert_eq!(
        std::str::from_utf8(&resp.body)?,
        r#"{"error":{"code":"first_run_blocked","message":"first-run setup cannot finish with this database: wipe it and redeploy"}}"#
    );
    assert_secret_not_leaked(&resp, VALID_SECRET)?;
    Ok(())
}
