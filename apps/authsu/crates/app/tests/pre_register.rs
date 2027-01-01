//! Tests for `POST /api/pre-register` ported from Go's
//! `internal/registration/preregister_test.go`, `routes_test.go`,
//! `firstrun_test.go`, `internal/app/routes_test.go`, and
//! `e2e/invitation_orgs_test.go`, plus Rust defect/enum guarantees and
//! Quint `pre_register.qnt` observations against real SQLite.

mod common;

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, VecDeque};

use authsu_app::auth::{Credential, HostCrypto};
use authsu_app::http::{BodyLimit, ErrorFormat, Media, Method, RequestMeta, Response};
use authsu_app::input::{
    Env, HostUnicode, InvitationToken, SECRET_FIRST_RUN, SECRET_HMAC, VAR_API_ORIGIN, VAR_UI_ORIGIN,
};
use authsu_app::store::{
    BatchExec, BatchExecError, BatchFuture, BatchResult, SqlValue, Statement,
    CODE_INVITATION_CHECK_FAILED, CODE_INVITATION_CHECK_REJECTED,
};
use authsu_app::{handle_fetch, registration, try_build_route_table};
use common::{
    assert_error, bind_org, block_on, open_schema_db, post_json, seed_invitation, seed_org,
    table_count, BytesBody, FixedClock, SeedInvitation, SqliteExec, TestResult, TEST_NOW,
};
use serde_json::{json, Value};

const TEST_CODE: &str = "susu_inv_edv2XbaMr24dSyI95lN8x7nAOloEjPObJbUYchtso2U";
const UNKNOWN_CODE: &str = "susu_inv_dFLNhvV0ciEeD06FuZjP7Ty-Og8cKv2K9NysZmJlzgw";
const FIRST_RUN_SECRET: &str = "susu_inv_k3Jx9Qp-Zr2_LmN8vB5tYcD1fGhWaXeUoIiS7dTqA0E";
const RECOVERY_SECRET: &str = "susu_inv_CgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgo";
const HMAC_SECRET: &str = "0123456789abcdef0123456789abcdef0123456789abcdef";
const UI_ORIGIN: &str = "https://app.susu.dev";
const API_ORIGIN: &str = "https://auth.susu.dev";
const MAX_INVITATION_TOKEN_BYTES: usize = "susu_inv_".len() + 43;

struct TrackingEnv {
    values: HashMap<String, String>,
    reads: Cell<usize>,
}

impl TrackingEnv {
    fn empty() -> Self {
        Self {
            values: HashMap::new(),
            reads: Cell::new(0),
        }
    }

    fn full() -> Self {
        Self {
            values: HashMap::from([
                (SECRET_HMAC.to_owned(), HMAC_SECRET.to_owned()),
                (VAR_API_ORIGIN.to_owned(), API_ORIGIN.to_owned()),
                (VAR_UI_ORIGIN.to_owned(), UI_ORIGIN.to_owned()),
            ]),
            reads: Cell::new(0),
        }
    }

    fn with(mut self, key: &str, value: &str) -> Self {
        self.values.insert(key.to_owned(), value.to_owned());
        self
    }
}

impl Env for TrackingEnv {
    fn get(&self, name: &str) -> Option<String> {
        self.reads.set(self.reads.get() + 1);
        self.values.get(name).cloned()
    }
}

struct FakeDb {
    outcomes: RefCell<VecDeque<Result<Vec<BatchResult>, BatchExecError>>>,
    calls: RefCell<Vec<Vec<Statement>>>,
}

impl FakeDb {
    fn unused() -> Self {
        Self {
            outcomes: RefCell::new(VecDeque::new()),
            calls: RefCell::new(Vec::new()),
        }
    }

    fn of_rows(rows: Vec<Vec<SqlValue>>) -> Self {
        Self::of_outcome(Ok(vec![BatchResult { changes: 0, rows }]))
    }

    fn of_outcome(outcome: Result<Vec<BatchResult>, BatchExecError>) -> Self {
        Self {
            outcomes: RefCell::new(VecDeque::from([outcome])),
            calls: RefCell::new(Vec::new()),
        }
    }

    fn call_count(&self) -> usize {
        self.calls.borrow().len()
    }
}

impl BatchExec for FakeDb {
    fn exec<'a>(&'a self, statements: &'a [Statement]) -> BatchFuture<'a> {
        self.calls.borrow_mut().push(statements.to_vec());
        let outcome =
            self.outcomes.borrow_mut().pop_front().unwrap_or_else(|| {
                Err(BatchExecError::Protocol("unexpected store call".to_owned()))
            });
        Box::pin(async move { outcome })
    }
}

fn pre_register_json(code: &str) -> Vec<u8> {
    serde_json::to_vec(&json!({ "invitationCode": code })).unwrap_or_default()
}

fn call_pre_register(
    db: &dyn BatchExec,
    env: &dyn Env,
    now: i64,
    body: &[u8],
) -> Result<Response, String> {
    let clock = FixedClock(now);
    block_on(handle_fetch(
        &post_json(registration::PATH_PRE_REGISTER),
        &BytesBody(body.to_vec()),
        db,
        env,
        &clock,
        &HostCrypto,
        &HostUnicode,
    ))
}

#[test]
fn route_declaration_and_boundary_guards() -> TestResult {
    assert!(try_build_route_table().is_ok());
    let spec = registration::ROUTE_PRE_REGISTER;
    assert_eq!(spec.method, Method::Post);
    assert_eq!(spec.path, "/api/pre-register");
    assert_eq!(spec.body_limit, BodyLimit::Bytes(1 << 10));
    assert_eq!(spec.media, Media::Json);
    assert_eq!(spec.errors, ErrorFormat::Api);
    assert_eq!(spec.credential, Credential::None);

    let env = TrackingEnv::full();
    let db = FakeDb::unused();
    let clock = FixedClock(TEST_NOW);

    for bad_method in ["GET", "PUT"] {
        let mut req = RequestMeta::get(registration::PATH_PRE_REGISTER);
        req.method = bad_method.to_owned();
        let resp = block_on(handle_fetch(
            &req,
            &BytesBody(b"{}".to_vec()),
            &db,
            &env,
            &clock,
            &HostCrypto,
            &HostUnicode,
        ))?;
        assert_error(&resp, 405, "method_not_allowed", "method_not_allowed");
        assert_eq!(resp.header("Allow"), Some("POST"));
    }

    for content_type in [None, Some("text/plain")] {
        let mut req = RequestMeta::get(registration::PATH_PRE_REGISTER);
        req.method = "POST".to_owned();
        req.content_types = content_type.into_iter().map(str::to_owned).collect();
        let resp = block_on(handle_fetch(
            &req,
            &BytesBody(pre_register_json(TEST_CODE)),
            &db,
            &env,
            &clock,
            &HostCrypto,
            &HostUnicode,
        ))?;
        assert_error(
            &resp,
            415,
            "unsupported_media_type",
            "unsupported_media_type",
        );
    }

    assert_eq!(db.call_count(), 0);
    Ok(())
}

#[test]
fn tells_what_the_invitation_offers_without_html_escaping_or_org_id() -> TestResult {
    let long_name = "o".repeat(256);
    let cases = [
        ("none", None, json!({ "org": null })),
        (
            "member",
            Some(("Acme", "member")),
            json!({ "org": { "name": "Acme", "role": "member" } }),
        ),
        (
            "admin",
            Some(("Acme", "admin")),
            json!({ "org": { "name": "Acme", "role": "admin" } }),
        ),
        (
            "special chars",
            Some(("<A&\"B\">", "member")),
            json!({ "org": { "name": "<A&\"B\">", "role": "member" } }),
        ),
        (
            "longest name",
            Some((long_name.as_str(), "member")),
            json!({ "org": { "name": long_name, "role": "member" } }),
        ),
    ];

    for (name, org, want_json) in cases {
        let row = match org {
            None => vec![
                SqlValue::Text("member".to_owned()),
                SqlValue::Null,
                SqlValue::Null,
            ],
            Some((org_name, role)) => vec![
                SqlValue::Text("member".to_owned()),
                SqlValue::Text(org_name.to_owned()),
                SqlValue::Text(role.to_owned()),
            ],
        };
        let db = FakeDb::of_rows(vec![row]);
        let env = TrackingEnv::full();
        let resp = call_pre_register(&db, &env, TEST_NOW, &pre_register_json(TEST_CODE))?;
        assert_eq!(resp.status, 200, "case {name:?}");
        assert_eq!(
            resp.header("Content-Type"),
            Some("application/json; charset=utf-8")
        );
        assert_eq!(resp.header("Cache-Control"), Some("no-store"));
        assert!(resp.log_events.is_empty());
        assert_eq!(
            serde_json::from_slice::<Value>(&resp.body)?,
            want_json,
            "case {name:?}"
        );
        assert_eq!(db.call_count(), 1);
    }

    // Confirm no HTML escaping or trailing newline (Rust serde_json convention).
    let db = FakeDb::of_rows(vec![vec![
        SqlValue::Text("member".to_owned()),
        SqlValue::Text("<A&\"B\">".to_owned()),
        SqlValue::Text("member".to_owned()),
    ]]);
    let resp = call_pre_register(
        &db,
        &TrackingEnv::full(),
        TEST_NOW,
        &pre_register_json(TEST_CODE),
    )?;
    assert_eq!(
        std::str::from_utf8(&resp.body)?,
        r#"{"org":{"name":"<A&\"B\">","role":"member"}}"#
    );

    Ok(())
}

fn invalid_invitation_tokens() -> Vec<(&'static str, String)> {
    let prefix = "susu_inv_";
    let body = &TEST_CODE[prefix.len()..];
    let last = TEST_CODE.len() - 1;
    let noncanonical = |c: &str| format!("{}{c}", &TEST_CODE[..last]);
    vec![
        ("empty", String::new()),
        ("session token", format!("susu_ses_{body}")),
        ("api key", format!("susu_key_{body}")),
        ("unknown tag", format!("susu_xyz_{body}")),
        ("uppercase prefix", format!("SUSU_INV_{body}")),
        ("capitalised prefix", format!("Susu_inv_{body}")),
        ("another brand", format!("xusu_inv_{body}")),
        ("no prefix", body.to_owned()),
        ("tag only", format!("inv_{body}")),
        ("prefix without body", prefix.to_owned()),
        ("prefix twice", format!("{prefix}{TEST_CODE}")),
        ("body one short", TEST_CODE[..last].to_owned()),
        ("body one long", format!("{TEST_CODE}A")),
        ("body doubled", format!("{TEST_CODE}{body}")),
        ("padding after body", format!("{TEST_CODE}=")),
        ("padding replacing last", format!("{}=", &TEST_CODE[..last])),
        ("two padding chars", format!("{}==", &TEST_CODE[..last - 1])),
        ("leading space", format!(" {TEST_CODE}")),
        ("trailing space", format!("{TEST_CODE} ")),
        ("trailing newline", format!("{TEST_CODE}\n")),
        ("trailing crlf", format!("{TEST_CODE}\r\n")),
        (
            "embedded newline",
            format!("{}\n{}", &TEST_CODE[..20], &TEST_CODE[21..]),
        ),
        ("leading tab", format!("\t{TEST_CODE}")),
        ("nul at end", format!("{TEST_CODE}\0")),
        (
            "nul in body",
            format!("{}\0{}", &TEST_CODE[..20], &TEST_CODE[21..]),
        ),
        (
            "non-ascii replacing two",
            format!("{}\u{00e9}{}", &TEST_CODE[..20], &TEST_CODE[22..]),
        ),
        ("non-ascii appended", format!("{TEST_CODE}\u{00e9}")),
        (
            "fullwidth letter",
            format!("{}\u{ff21}{}", &TEST_CODE[..20], &TEST_CODE[23..]),
        ),
        (
            "standard base64 plus",
            format!("{}+{}", &TEST_CODE[..20], &TEST_CODE[21..]),
        ),
        (
            "standard base64 slash",
            format!("{}/{}", &TEST_CODE[..20], &TEST_CODE[21..]),
        ),
        (
            "dot in body",
            format!("{}.{}", &TEST_CODE[..20], &TEST_CODE[21..]),
        ),
        ("last char bit 0 set", noncanonical("B")),
        ("last char bit 1 set", noncanonical("C")),
        ("last char both bits set", noncanonical("D")),
        ("last char 9", noncanonical("9")),
        ("last char _", noncanonical("_")),
        ("huge", "A".repeat(3000)),
        ("huge with prefix", format!("{prefix}{}", "A".repeat(3000))),
    ]
}

#[test]
fn rejects_malformed_requests_without_touching_store() -> TestResult {
    let env = TrackingEnv::full();
    let cases: Vec<(&str, Vec<u8>, u16, &str)> = vec![
        ("not JSON", b"{".to_vec(), 400, "invalid_json"),
        ("empty body", b"".to_vec(), 400, "empty_body"),
        (
            "unknown member",
            format!(r#"{{"invitationCode":"{TEST_CODE}","name":"b"}}"#).into_bytes(),
            400,
            "unknown_field",
        ),
        (
            "orgName member",
            format!(r#"{{"invitationCode":"{TEST_CODE}","orgName":"A"}}"#).into_bytes(),
            400,
            "unknown_field",
        ),
        (
            "wrong case member",
            format!(r#"{{"InvitationCode":"{TEST_CODE}"}}"#).into_bytes(),
            400,
            "unknown_field",
        ),
        (
            "repeated member",
            format!(r#"{{"invitationCode":"{TEST_CODE}","invitationCode":"{TEST_CODE}"}}"#)
                .into_bytes(),
            400,
            "duplicate_field",
        ),
        (
            "token as number",
            br#"{"invitationCode":7}"#.to_vec(),
            400,
            "invalid_field_type",
        ),
        (
            "token huge number",
            br#"{"invitationCode":1e999}"#.to_vec(),
            400,
            "invalid_field_type",
        ),
        (
            "token not utf8",
            b"{\"invitationCode\":\"a\xff\"}".to_vec(),
            400,
            "invalid_text",
        ),
        // Matches /begin and /finish: top-level null and array fail as invalid_field_type.
        (
            "top-level null",
            b"null".to_vec(),
            400,
            "invalid_field_type",
        ),
        ("top-level array", b"[]".to_vec(), 400, "invalid_field_type"),
        ("missing token", b"{}".to_vec(), 400, "invalid_invitation"),
        (
            "token as null",
            br#"{"invitationCode":null}"#.to_vec(),
            400,
            "invalid_invitation",
        ),
        (
            "empty token",
            pre_register_json(""),
            400,
            "invalid_invitation",
        ),
    ];

    for (name, body, want_status, want_code) in cases {
        let db = FakeDb::unused();
        let resp = call_pre_register(&db, &env, TEST_NOW, &body)?;
        assert_error(&resp, want_status, want_code, want_code);
        assert_eq!(db.call_count(), 0, "case {name:?}");
    }

    for (name, bad_tok) in invalid_invitation_tokens() {
        let body = pre_register_json(&bad_tok);
        let db = FakeDb::unused();
        let resp = call_pre_register(&db, &env, TEST_NOW, &body)?;
        if body.len() > registration::MAX_PRE_REGISTER_BODY {
            assert_error(&resp, 413, "body_too_large", "body_too_large");
        } else {
            assert_error(&resp, 400, "invalid_invitation", "invalid_invitation");
        }
        assert_eq!(db.call_count(), 0, "token case {name:?}");
    }
    Ok(())
}

#[test]
fn maps_store_outcomes_and_defects_to_expected_http_errors() -> TestResult {
    struct OutcomeCase {
        name: &'static str,
        outcome: Result<Vec<BatchResult>, BatchExecError>,
        want_status: u16,
        want_code: &'static str,
        want_log: &'static str,
    }

    let env = TrackingEnv::full();
    let body = pre_register_json(TEST_CODE);

    let cases = [
        OutcomeCase {
            name: "not redeemable",
            outcome: Ok(vec![BatchResult {
                changes: 0,
                rows: vec![],
            }]),
            want_status: 403,
            want_code: "invalid_invitation",
            want_log: "invalid_invitation",
        },
        OutcomeCase {
            name: "unavailable db error",
            outcome: Err(BatchExecError::Database("D1_ERROR: overloaded".to_owned())),
            want_status: 503,
            want_code: CODE_INVITATION_CHECK_FAILED,
            want_log: CODE_INVITATION_CHECK_FAILED,
        },
        OutcomeCase {
            name: "protocol error",
            outcome: Err(BatchExecError::Protocol("bad frame".to_owned())),
            want_status: 503,
            want_code: CODE_INVITATION_CHECK_FAILED,
            want_log: CODE_INVITATION_CHECK_FAILED,
        },
        OutcomeCase {
            name: "org name as blob",
            outcome: Ok(vec![BatchResult {
                changes: 0,
                rows: vec![vec![
                    SqlValue::Text("member".to_owned()),
                    SqlValue::Blob(b"Acme".to_vec()),
                    SqlValue::Text("admin".to_owned()),
                ]],
            }]),
            want_status: 500,
            want_code: "internal",
            want_log: CODE_INVITATION_CHECK_REJECTED,
        },
        OutcomeCase {
            name: "half-null org row",
            outcome: Ok(vec![BatchResult {
                changes: 0,
                rows: vec![vec![
                    SqlValue::Text("member".to_owned()),
                    SqlValue::Text("Acme".to_owned()),
                    SqlValue::Null,
                ]],
            }]),
            want_status: 500,
            want_code: "internal",
            want_log: CODE_INVITATION_CHECK_REJECTED,
        },
        OutcomeCase {
            name: "unknown invitation type",
            outcome: Ok(vec![BatchResult {
                changes: 0,
                rows: vec![vec![
                    SqlValue::Text("e2e_no_role".to_owned()),
                    SqlValue::Null,
                    SqlValue::Null,
                ]],
            }]),
            want_status: 500,
            want_code: "internal",
            want_log: CODE_INVITATION_CHECK_REJECTED,
        },
        OutcomeCase {
            name: "unknown org role",
            outcome: Ok(vec![BatchResult {
                changes: 0,
                rows: vec![vec![
                    SqlValue::Text("member".to_owned()),
                    SqlValue::Text("Acme".to_owned()),
                    SqlValue::Text("owner".to_owned()),
                ]],
            }]),
            want_status: 500,
            want_code: "internal",
            want_log: CODE_INVITATION_CHECK_REJECTED,
        },
    ];

    for case in cases {
        let db = FakeDb::of_outcome(case.outcome);
        let resp = call_pre_register(&db, &env, TEST_NOW, &body)?;
        assert_error(&resp, case.want_status, case.want_code, case.want_log);
        assert_eq!(db.call_count(), 1, "case {:?}", case.name);
    }
    Ok(())
}

#[test]
fn answers_like_begin_for_unusable_token_and_needs_no_config() -> TestResult {
    let env = TrackingEnv::full();
    let clock = FixedClock(TEST_NOW);

    let pre_db = FakeDb::of_rows(vec![]);
    let begin_db = FakeDb::of_rows(vec![]);
    let pre_resp = call_pre_register(&pre_db, &env, TEST_NOW, &pre_register_json(UNKNOWN_CODE))?;
    let begin_body = serde_json::to_vec(&json!({
        "invitationCode": UNKNOWN_CODE,
        "name": "Alice",
        "email": "alice@example.com"
    }))?;
    let begin_resp = block_on(handle_fetch(
        &post_json(registration::PATH_BEGIN),
        &BytesBody(begin_body),
        &begin_db,
        &env,
        &clock,
        &HostCrypto,
        &HostUnicode,
    ))?;
    assert_eq!(pre_resp.status, begin_resp.status);
    assert_eq!(pre_resp.body, begin_resp.body);

    // Unconfigured server still answers 200 without reading env vars,
    // while /register/begin returns 503 not_configured.
    let empty_env = TrackingEnv::empty();
    let ok_db = FakeDb::of_rows(vec![vec![
        SqlValue::Text("member".to_owned()),
        SqlValue::Null,
        SqlValue::Null,
    ]]);
    let ok_resp = call_pre_register(&ok_db, &empty_env, TEST_NOW, &pre_register_json(TEST_CODE))?;
    assert_eq!(ok_resp.status, 200);
    assert_eq!(ok_resp.body, br#"{"org":null}"#);
    assert_eq!(empty_env.reads.get(), 0);

    let unused_begin_db = FakeDb::unused();
    let begin_unconf = block_on(handle_fetch(
        &post_json(registration::PATH_BEGIN),
        &BytesBody(serde_json::to_vec(&json!({
            "invitationCode": TEST_CODE,
            "name": "Alice",
            "email": "alice@example.com"
        }))?),
        &unused_begin_db,
        &empty_env,
        &clock,
        &HostCrypto,
        &HostUnicode,
    ))?;
    assert_error(&begin_unconf, 503, "not_configured", "not_configured");
    assert_eq!(unused_begin_db.call_count(), 0);
    Ok(())
}

#[test]
fn enforces_exact_body_limit_and_fits_maximal_escaped_token() -> TestResult {
    let base = pre_register_json(TEST_CODE);
    let mut at_limit = base.clone();
    at_limit.resize(registration::MAX_PRE_REGISTER_BODY, b' ');
    let mut over_limit = base;
    over_limit.resize(registration::MAX_PRE_REGISTER_BODY + 1, b' ');

    let env = TrackingEnv::full();
    let db_ok = FakeDb::of_rows(vec![vec![
        SqlValue::Text("member".to_owned()),
        SqlValue::Null,
        SqlValue::Null,
    ]]);
    let resp_ok = call_pre_register(&db_ok, &env, TEST_NOW, &at_limit)?;
    assert_eq!(resp_ok.status, 200);

    let db_unused = FakeDb::unused();
    let resp_over = call_pre_register(&db_unused, &env, TEST_NOW, &over_limit)?;
    assert_error(&resp_over, 413, "body_too_large", "body_too_large");
    assert_eq!(db_unused.call_count(), 0);

    const { assert!(registration::MAX_PRE_REGISTER_BODY > MAX_INVITATION_TOKEN_BYTES * 6) };
    Ok(())
}

#[test]
fn sqlite_lifecycle_org_rename_clock_boundaries_recovery_and_corrupt_rows() -> TestResult {
    let conn = open_schema_db()?;
    let db = SqliteExec(&conn);
    let env = TrackingEnv::empty().with(SECRET_FIRST_RUN, FIRST_RUN_SECRET);

    // 1. Unpromoted FIRST_RUN_SECRET on empty DB -> 403, never leaked.
    let unpromoted = call_pre_register(&db, &env, TEST_NOW, &pre_register_json(FIRST_RUN_SECRET))?;
    assert_error(&unpromoted, 403, "invalid_invitation", "invalid_invitation");
    let body_text = String::from_utf8(unpromoted.body)?;
    assert!(!body_text.contains(FIRST_RUN_SECRET));
    assert!(!body_text.contains(&FIRST_RUN_SECRET["susu_inv_".len()..]));

    // 2. Active recovery token sharing `susu_inv_` format -> 403.
    let org_id = "01930000-0000-7000-8000-000000000001";
    let founder_id = "01930000-0000-7000-8000-000000000002";
    seed_org(&conn, org_id, "Acme", founder_id)?;
    conn.execute(
        "INSERT INTO users (id, user_handle, role, org_id, org_kind, created_at) VALUES (?1, ?2, 'admin', ?3, 'standard', ?4)",
        rusqlite::params![founder_id, vec![0x99u8; 32], org_id, TEST_NOW - 100],
    )?;
    let recovery_hash = InvitationToken::parse(RECOVERY_SECRET)?.hash().to_vec();
    conn.execute(
        "INSERT INTO secrets (id, kind, hash, revoked_at, expires_at, created_at) VALUES (?1, 'recovery', ?2, NULL, ?3, ?4)",
        rusqlite::params!["01930000-0000-7000-8000-000000000050", recovery_hash, TEST_NOW + 100, TEST_NOW - 100],
    )?;
    conn.execute(
        "INSERT INTO recovery_tokens (id, kind, target_user_id) VALUES (?1, 'recovery', ?2)",
        rusqlite::params!["01930000-0000-7000-8000-000000000050", founder_id],
    )?;
    let rec_resp = call_pre_register(&db, &env, TEST_NOW, &pre_register_json(RECOVERY_SECRET))?;
    assert_error(&rec_resp, 403, "invalid_invitation", "invalid_invitation");

    // 3. Bound org invitation: returns live name & role, never org_id, tracks rename.
    let inv_id = "01930000-0000-7000-8000-000000000010";
    seed_invitation(
        &conn,
        SeedInvitation {
            id: inv_id,
            secret: TEST_CODE,
            inv_type: "member",
            num_invites: 1,
            uses: 0,
            revoked_at: Some(TEST_NOW + 10),
            expires_at: TEST_NOW + 100,
        },
    )?;
    bind_org(&conn, inv_id, org_id, "admin")?;

    let users_before = table_count(&conn, "users")?;
    let orgs_before = table_count(&conn, "orgs")?;
    let offer1 = call_pre_register(&db, &env, TEST_NOW, &pre_register_json(TEST_CODE))?;
    assert_eq!(offer1.status, 200);
    assert_eq!(
        serde_json::from_slice::<Value>(&offer1.body)?,
        json!({ "org": { "name": "Acme", "role": "admin" } })
    );
    assert!(!String::from_utf8(offer1.body)?.contains(org_id));
    assert_eq!(table_count(&conn, "users")?, users_before);
    assert_eq!(table_count(&conn, "orgs")?, orgs_before);

    conn.execute(
        "UPDATE orgs SET name = 'Acme Renamed' WHERE id = ?1",
        [org_id],
    )?;
    let offer2 = call_pre_register(&db, &env, TEST_NOW, &pre_register_json(TEST_CODE))?;
    assert_eq!(offer2.status, 200);
    assert_eq!(
        serde_json::from_slice::<Value>(&offer2.body)?,
        json!({ "org": { "name": "Acme Renamed", "role": "admin" } })
    );

    // 4. Exact clock boundaries: revoked_at == now and expires_at == now -> 403.
    let at_revoke = call_pre_register(&db, &env, TEST_NOW + 10, &pre_register_json(TEST_CODE))?;
    assert_error(&at_revoke, 403, "invalid_invitation", "invalid_invitation");
    let at_expiry = call_pre_register(&db, &env, TEST_NOW + 100, &pre_register_json(TEST_CODE))?;
    assert_error(&at_expiry, 403, "invalid_invitation", "invalid_invitation");

    // 5. Exhausted invite reopened by raising num_invites; still 403 once expired.
    conn.execute(
        "UPDATE secrets SET revoked_at = NULL WHERE id = ?1",
        [inv_id],
    )?;
    conn.execute("UPDATE invitations SET uses = 1 WHERE id = ?1", [inv_id])?;
    let exhausted = call_pre_register(&db, &env, TEST_NOW, &pre_register_json(TEST_CODE))?;
    assert_error(&exhausted, 403, "invalid_invitation", "invalid_invitation");

    conn.execute(
        "UPDATE invitations SET num_invites = 2 WHERE id = ?1",
        [inv_id],
    )?;
    let reopened = call_pre_register(&db, &env, TEST_NOW, &pre_register_json(TEST_CODE))?;
    assert_eq!(reopened.status, 200);
    assert_eq!(
        serde_json::from_slice::<Value>(&reopened.body)?,
        json!({ "org": { "name": "Acme Renamed", "role": "admin" } })
    );
    let reopened_expired =
        call_pre_register(&db, &env, TEST_NOW + 100, &pre_register_json(TEST_CODE))?;
    assert_error(
        &reopened_expired,
        403,
        "invalid_invitation",
        "invalid_invitation",
    );

    // 6. Personal invitation returns {"org":null}.
    seed_invitation(
        &conn,
        SeedInvitation {
            id: "01930000-0000-7000-8000-000000000011",
            secret: UNKNOWN_CODE,
            inv_type: "first_run",
            num_invites: 1,
            uses: 0,
            revoked_at: None,
            expires_at: TEST_NOW + 100,
        },
    )?;
    let personal = call_pre_register(&db, &env, TEST_NOW, &pre_register_json(UNKNOWN_CODE))?;
    assert_eq!(personal.status, 200);
    assert_eq!(personal.body, br#"{"org":null}"#);

    // 7. Swept secret -> 403.
    conn.execute(
        "DELETE FROM secrets WHERE id = ?1",
        ["01930000-0000-7000-8000-000000000011"],
    )?;
    let swept = call_pre_register(&db, &env, TEST_NOW, &pre_register_json(UNKNOWN_CODE))?;
    assert_error(&swept, 403, "invalid_invitation", "invalid_invitation");

    // 8. Unknown inv_type / org_role in DB -> redacted 500 defect.
    conn.execute(
        "UPDATE invitations SET type = 'e2e_no_role' WHERE id = ?1",
        [inv_id],
    )?;
    let bad_type = call_pre_register(&db, &env, TEST_NOW, &pre_register_json(TEST_CODE))?;
    assert_error(&bad_type, 500, "internal", CODE_INVITATION_CHECK_REJECTED);

    conn.execute(
        "UPDATE invitations SET type = 'member' WHERE id = ?1",
        [inv_id],
    )?;
    conn.execute(
        "UPDATE invitation_orgs SET role = 'owner' WHERE invitation_id = ?1",
        [inv_id],
    )?;
    let bad_role = call_pre_register(&db, &env, TEST_NOW, &pre_register_json(TEST_CODE))?;
    assert_error(&bad_role, 500, "internal", CODE_INVITATION_CHECK_REJECTED);

    Ok(())
}
