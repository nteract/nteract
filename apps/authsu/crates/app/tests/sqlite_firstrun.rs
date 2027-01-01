//! Real SQLite integration tests for first-run queries against `migrations/0001_schema.sql`.

mod common;

use std::collections::HashMap;
use std::future::Future;
use std::task::{Context, Poll, Waker};

use authsu_app::auth::{map_store_error, BodyFuture, Clock, ClockError, HostCrypto, RequestBody};
use authsu_app::firstrun;
use authsu_app::handle_fetch;
use authsu_app::http::RequestMeta;
use authsu_app::input::{Env, HostUnicode, InvitationToken, SECRET_FIRST_RUN};
use authsu_app::store::{
    decode_first_run_state, decode_promote_first_run, first_run_state_statement,
    promote_first_run_statements, BatchExec, BatchExecError, BatchFuture, BatchResult,
    FirstRunState, PromoteFirstRunOutcome, SqlValue, Statement, CODE_FIRST_RUN_CHECK_FAILED,
    CODE_FIRST_RUN_CHECK_REJECTED, FIRST_RUN_INVITATION_LABEL, FIRST_RUN_INVITATION_TTL_SECS,
    INVITATION_FIRST_RUN,
};
use rusqlite::{params_from_iter, types::ValueRef, Connection};

const SCHEMA_SQL: &str = include_str!("../../../migrations/0001_schema.sql");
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

struct MapEnv(HashMap<String, String>);

impl Env for MapEnv {
    fn get(&self, name: &str) -> Option<String> {
        self.0.get(name).cloned()
    }
}

const TEST_NOW: i64 = 1_767_225_600;

struct FixedClock(i64);

impl Clock for FixedClock {
    fn now_unix(&self) -> Result<i64, ClockError> {
        Ok(self.0)
    }
}

struct EmptyBody;

impl RequestBody for EmptyBody {
    fn read<'a>(&'a self, _limit: usize) -> BodyFuture<'a> {
        Box::pin(async { Ok(Vec::new()) })
    }
}

struct SqliteExec<'a>(&'a Connection);

impl BatchExec for SqliteExec<'_> {
    fn exec<'a>(&'a self, statements: &'a [Statement]) -> BatchFuture<'a> {
        let outcome = run_batch(self.0, statements);
        Box::pin(async move { outcome })
    }
}

fn open_schema_db() -> Result<Connection, rusqlite::Error> {
    let conn = Connection::open_in_memory()?;
    conn.execute_batch("PRAGMA foreign_keys = ON;")?;
    conn.execute_batch(SCHEMA_SQL)?;
    Ok(conn)
}

fn post_req(path: &str) -> RequestMeta {
    let mut req = RequestMeta::get(path);
    req.method = "POST".to_owned();
    req.content_types = vec!["application/json".to_owned()];
    req
}

use common::map_rusqlite_error;

fn run_batch(conn: &Connection, stmts: &[Statement]) -> Result<Vec<BatchResult>, BatchExecError> {
    conn.execute_batch("BEGIN;").map_err(map_rusqlite_error)?;

    let mut results = Vec::with_capacity(stmts.len());
    for stmt in stmts {
        let step: Result<BatchResult, BatchExecError> = (|| {
            let mut prepared = conn
                .prepare(stmt.query.as_ref())
                .map_err(map_rusqlite_error)?;
            let col_count = prepared.column_count();

            let params: Vec<rusqlite::types::Value> = stmt
                .args
                .iter()
                .map(|v| match v {
                    SqlValue::Null => rusqlite::types::Value::Null,
                    SqlValue::Integer(n) => rusqlite::types::Value::Integer(*n),
                    SqlValue::Real(f) => rusqlite::types::Value::Real(*f),
                    SqlValue::Text(s) => rusqlite::types::Value::Text(s.clone()),
                    SqlValue::Blob(b) => rusqlite::types::Value::Blob(b.clone()),
                })
                .collect();

            if col_count == 0 {
                let changes = prepared
                    .execute(params_from_iter(params))
                    .map_err(map_rusqlite_error)?;
                let changes_i64 =
                    i64::try_from(changes).map_err(|e| BatchExecError::Protocol(e.to_string()))?;
                return Ok(BatchResult {
                    changes: changes_i64,
                    rows: Vec::new(),
                });
            }

            let mut rows_out = Vec::new();
            let mut rows = prepared
                .query(params_from_iter(params))
                .map_err(map_rusqlite_error)?;
            while let Some(row) = rows.next().map_err(map_rusqlite_error)? {
                let mut vals = Vec::with_capacity(col_count);
                for i in 0..col_count {
                    let val = match row.get_ref(i).map_err(map_rusqlite_error)? {
                        ValueRef::Null => SqlValue::Null,
                        ValueRef::Integer(n) => SqlValue::Integer(n),
                        ValueRef::Real(f) => SqlValue::Real(f),
                        ValueRef::Text(bytes) => {
                            let s = std::str::from_utf8(bytes)
                                .map_err(|e| BatchExecError::Protocol(e.to_string()))?;
                            SqlValue::Text(s.to_owned())
                        }
                        ValueRef::Blob(b) => SqlValue::Blob(b.to_vec()),
                    };
                    vals.push(val);
                }
                rows_out.push(vals);
            }

            Ok(BatchResult {
                changes: 0,
                rows: rows_out,
            })
        })();

        match step {
            Ok(res) => results.push(res),
            Err(err) => {
                let _ = conn.execute_batch("ROLLBACK;");
                return Err(err);
            }
        }
    }

    conn.execute_batch("COMMIT;").map_err(map_rusqlite_error)?;
    Ok(results)
}

fn insert_invitation(conn: &Connection, id: &str, inv_type: &str, hash_byte: u8) -> TestResult {
    let hash = vec![hash_byte; 32];
    conn.execute(
        "INSERT INTO secrets (id, kind, hash, expires_at, created_at) VALUES (?1, 'invitation', ?2, 2000000000, 1700000000)",
        rusqlite::params![id, hash],
    )?;
    conn.execute(
        "INSERT INTO invitations (id, kind, type, label, num_invites) VALUES (?1, 'invitation', ?2, '', 1)",
        rusqlite::params![id, inv_type],
    )?;
    Ok(())
}

fn insert_user(conn: &Connection, org_id: &str, user_id: &str) -> TestResult {
    let handle = vec![0x42u8; 16];
    conn.execute(
        "INSERT INTO orgs (id, kind, name, created_by, expires_at, created_at) VALUES (?1, 'standard', 'Test Org', ?2, NULL, 1700000000)",
        rusqlite::params![org_id, user_id],
    )?;
    conn.execute(
        "INSERT INTO users (id, user_handle, role, org_id, org_kind, created_at) VALUES (?1, ?2, 'admin', ?3, 'standard', 1700000000)",
        rusqlite::params![user_id, handle, org_id],
    )?;
    Ok(())
}

#[test]
fn first_run_query_matches_real_sqlite_states() -> TestResult {
    let conn = open_schema_db()?;

    // 1. Empty database.
    let res = run_batch(&conn, &[first_run_state_statement()]);
    assert_eq!(
        decode_first_run_state(res)?,
        FirstRunState {
            has_users: false,
            has_invitations: false,
            has_first_run_invitation: false,
        }
    );

    // 2. Non-first-run invitation exists without users -> blocked state.
    insert_invitation(
        &conn,
        "01930000-0000-7000-8000-000000000001",
        "member",
        0x01,
    )?;
    let res = run_batch(&conn, &[first_run_state_statement()]);
    assert_eq!(
        decode_first_run_state(res)?,
        FirstRunState {
            has_users: false,
            has_invitations: true,
            has_first_run_invitation: false,
        }
    );

    // 3. First-run invitation also exists without users.
    insert_invitation(
        &conn,
        "01930000-0000-7000-8000-000000000002",
        INVITATION_FIRST_RUN,
        0x02,
    )?;
    let res = run_batch(&conn, &[first_run_state_statement()]);
    assert_eq!(
        decode_first_run_state(res)?,
        FirstRunState {
            has_users: false,
            has_invitations: true,
            has_first_run_invitation: true,
        }
    );

    // 4. User account exists -> setup is over.
    insert_user(
        &conn,
        "01930000-0000-7000-8000-000000000010",
        "01930000-0000-7000-8000-000000000020",
    )?;
    let res = run_batch(&conn, &[first_run_state_statement()]);
    assert_eq!(
        decode_first_run_state(res)?,
        FirstRunState {
            has_users: true,
            has_invitations: true,
            has_first_run_invitation: true,
        }
    );

    Ok(())
}

#[test]
fn end_to_end_handle_fetch_against_real_sqlite() -> TestResult {
    let conn = open_schema_db()?;
    let env = MapEnv(HashMap::from([(
        SECRET_FIRST_RUN.to_owned(),
        VALID_SECRET.to_owned(),
    )]));
    let db = SqliteExec(&conn);
    let clock = FixedClock(TEST_NOW);
    let req = post_req(firstrun::PATH);

    // 1. Empty DB + valid secret -> 201 Created, promotes single-use admin invitation.
    let resp = block_on(handle_fetch(
        &req,
        &EmptyBody,
        &db,
        &env,
        &clock,
        &HostCrypto,
        &HostUnicode,
    ))?;
    assert_eq!(resp.status, 201);
    assert_eq!(
        std::str::from_utf8(&resp.body)?,
        r#"{"status":"invitation_pending"}"#
    );

    let (inv_id, inv_type, inv_label, num_invites, uses, hash, created_at, expires_at): (
        String,
        String,
        String,
        i64,
        i64,
        Vec<u8>,
        i64,
        i64,
    ) = conn.query_row(
        "SELECT i.id, i.type, i.label, i.num_invites, i.uses, s.hash, s.created_at, s.expires_at
         FROM invitations i
         JOIN secrets s ON s.id = i.id AND s.kind = i.kind",
        [],
        |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get(6)?,
                r.get(7)?,
            ))
        },
    )?;
    let expected_hash = InvitationToken::parse(VALID_SECRET)?.hash();
    let hash_prefix_hex: String = expected_hash[..16]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    assert_eq!(inv_id.len(), 36);
    assert_eq!(inv_id.as_bytes()[14], b'7', "invitation id must be UUIDv7");
    assert_ne!(
        inv_id.replace('-', ""),
        hash_prefix_hex,
        "invitation id must not be derived from secret hash"
    );
    assert_eq!(inv_type, INVITATION_FIRST_RUN);
    assert_eq!(inv_label, FIRST_RUN_INVITATION_LABEL);
    assert_eq!(num_invites, 1);
    assert_eq!(uses, 0);
    assert_eq!(hash, expected_hash.to_vec());
    assert_eq!(created_at, TEST_NOW);
    assert_eq!(expires_at, TEST_NOW + FIRST_RUN_INVITATION_TTL_SECS);

    // 2. Repeated POST -> 200 OK (idempotent, no second promotion).
    let resp = block_on(handle_fetch(
        &req,
        &EmptyBody,
        &db,
        &env,
        &clock,
        &HostCrypto,
        &HostUnicode,
    ))?;
    assert_eq!(resp.status, 200);
    assert_eq!(
        std::str::from_utf8(&resp.body)?,
        r#"{"status":"invitation_pending"}"#
    );
    let inv_count: i64 = conn.query_row("SELECT count(*) FROM invitations", [], |r| r.get(0))?;
    assert_eq!(inv_count, 1);

    // 3. Direct promote batch on non-empty DB returns Skipped without inserting.
    let stmts = promote_first_run_statements(
        "01930000-0000-7000-8000-000000000099",
        &[0x55u8; 32],
        TEST_NOW,
        TEST_NOW + FIRST_RUN_INVITATION_TTL_SECS,
    );
    let skipped = decode_promote_first_run(run_batch(&conn, &stmts))?;
    assert_eq!(skipped, PromoteFirstRunOutcome::Skipped);

    // 4. User inserted -> 409 invitation_accepted.
    insert_user(
        &conn,
        "01930000-0000-7000-8000-000000000010",
        "01930000-0000-7000-8000-000000000020",
    )?;
    let resp = block_on(handle_fetch(
        &req,
        &EmptyBody,
        &db,
        &env,
        &clock,
        &HostCrypto,
        &HostUnicode,
    ))?;
    assert_eq!(resp.status, 409);
    assert_eq!(
        std::str::from_utf8(&resp.body)?,
        r#"{"error":{"code":"invitation_accepted","message":"first-run setup has already completed"}}"#
    );

    // 5. Sweep invitations after user exists -> still 409 invitation_accepted.
    conn.execute("DELETE FROM invitations", [])?;
    conn.execute("DELETE FROM secrets WHERE kind = 'invitation'", [])?;
    let resp = block_on(handle_fetch(
        &req,
        &EmptyBody,
        &db,
        &env,
        &clock,
        &HostCrypto,
        &HostUnicode,
    ))?;
    assert_eq!(resp.status, 409);
    assert_eq!(
        std::str::from_utf8(&resp.body)?,
        r#"{"error":{"code":"invitation_accepted","message":"first-run setup has already completed"}}"#
    );

    // 6. Non-first-run invitation + no user -> 409 first_run_blocked.
    let blocked_conn = open_schema_db()?;
    let blocked_db = SqliteExec(&blocked_conn);
    insert_invitation(
        &blocked_conn,
        "01930000-0000-7000-8000-000000000001",
        "member",
        0x01,
    )?;
    let resp = block_on(handle_fetch(
        &req,
        &EmptyBody,
        &blocked_db,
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

    Ok(())
}

#[test]
fn decode_promote_first_run_rejects_inconsistent_change_counts() -> TestResult {
    let defective: Vec<Result<Vec<BatchResult>, BatchExecError>> = vec![
        Ok(vec![]),
        Ok(vec![BatchResult {
            changes: 1,
            rows: vec![],
        }]),
        Ok(vec![
            BatchResult {
                changes: 1,
                rows: vec![],
            },
            BatchResult {
                changes: 0,
                rows: vec![],
            },
        ]),
        Ok(vec![
            BatchResult {
                changes: 0,
                rows: vec![],
            },
            BatchResult {
                changes: 1,
                rows: vec![],
            },
        ]),
        Ok(vec![
            BatchResult {
                changes: 2,
                rows: vec![],
            },
            BatchResult {
                changes: 2,
                rows: vec![],
            },
        ]),
    ];

    for outcome in defective {
        let Err(api_err) = decode_promote_first_run(outcome).map_err(map_store_error) else {
            return Err("expected inconsistent promote batch to fail decoding".into());
        };
        assert_eq!(api_err.code, CODE_FIRST_RUN_CHECK_REJECTED);
        assert_eq!(api_err.kind.status(), 500);
        assert_eq!(api_err.client_fields(), ("internal", "internal error"));
    }

    Ok(())
}

#[test]
fn decode_first_run_state_rejects_malformed_shapes_and_classifies_failures() -> TestResult {
    let defective_outcomes: Vec<Result<Vec<BatchResult>, BatchExecError>> = vec![
        Ok(vec![]),
        Ok(vec![
            BatchResult {
                changes: 0,
                rows: vec![vec![
                    SqlValue::Integer(0),
                    SqlValue::Integer(0),
                    SqlValue::Integer(0),
                ]],
            },
            BatchResult {
                changes: 0,
                rows: vec![],
            },
        ]),
        Ok(vec![BatchResult {
            changes: 0,
            rows: vec![],
        }]),
        Ok(vec![BatchResult {
            changes: 0,
            rows: vec![
                vec![
                    SqlValue::Integer(0),
                    SqlValue::Integer(0),
                    SqlValue::Integer(0),
                ],
                vec![
                    SqlValue::Integer(0),
                    SqlValue::Integer(0),
                    SqlValue::Integer(0),
                ],
            ],
        }]),
        Ok(vec![BatchResult {
            changes: 0,
            rows: vec![vec![
                SqlValue::Integer(2),
                SqlValue::Integer(0),
                SqlValue::Integer(0),
            ]],
        }]),
        Ok(vec![BatchResult {
            changes: 0,
            rows: vec![vec![
                SqlValue::Real(1.0),
                SqlValue::Integer(0),
                SqlValue::Integer(0),
            ]],
        }]),
        Ok(vec![BatchResult {
            changes: 0,
            rows: vec![vec![
                SqlValue::Integer(0),
                SqlValue::Text("1".to_owned()),
                SqlValue::Integer(0),
            ]],
        }]),
        Ok(vec![BatchResult {
            changes: 0,
            rows: vec![vec![
                SqlValue::Null,
                SqlValue::Integer(0),
                SqlValue::Integer(0),
            ]],
        }]),
        Ok(vec![BatchResult {
            changes: 0,
            rows: vec![vec![SqlValue::Integer(0), SqlValue::Integer(0)]],
        }]),
        Ok(vec![BatchResult {
            changes: 0,
            rows: vec![vec![
                SqlValue::Integer(0),
                SqlValue::Integer(0),
                SqlValue::Integer(0),
                SqlValue::Integer(0),
            ]],
        }]),
        Err(BatchExecError::Database(
            "SQLITE_CONSTRAINT_CHECK: failed".to_owned(),
        )),
    ];

    for outcome in defective_outcomes {
        let Err(api_err) = decode_first_run_state(outcome).map_err(map_store_error) else {
            return Err("expected defective outcome to fail decoding".into());
        };
        assert_eq!(api_err.code, CODE_FIRST_RUN_CHECK_REJECTED);
        assert_eq!(api_err.kind.status(), 500);
        assert_eq!(api_err.client_fields(), ("internal", "internal error"));
    }

    let unavailable_outcomes = [
        Err(BatchExecError::Database(format!(
            "D1 timeout near {VALID_SECRET}"
        ))),
        Err(BatchExecError::Protocol(format!(
            "decode batch result near {VALID_SECRET}"
        ))),
    ];
    for outcome in unavailable_outcomes {
        let Err(api_err) = decode_first_run_state(outcome).map_err(map_store_error) else {
            return Err("expected transport/protocol failure to be unavailable".into());
        };
        assert_eq!(api_err.code, CODE_FIRST_RUN_CHECK_FAILED);
        assert_eq!(api_err.kind.status(), 503);
        let (client_code, client_msg) = api_err.client_fields();
        assert_eq!(client_code, CODE_FIRST_RUN_CHECK_FAILED);
        assert_eq!(client_msg, "first-run status is temporarily unavailable");
        assert!(!client_msg.contains(VALID_SECRET));
    }
    Ok(())
}

#[test]
fn secret_hash_collision_returns_first_run_blocked_conflict() -> TestResult {
    let conn = open_schema_db()?;
    let hash = InvitationToken::parse(VALID_SECRET)?.hash();
    conn.execute(
        "INSERT INTO secrets (id, kind, hash, expires_at, created_at) VALUES (?1, 'session', ?2, 2000000000, 1700000000)",
        rusqlite::params!["01930000-0000-7000-8000-00000000f201", hash.as_slice()],
    )?;

    let env = MapEnv(HashMap::from([(
        SECRET_FIRST_RUN.to_owned(),
        VALID_SECRET.to_owned(),
    )]));
    let db = SqliteExec(&conn);
    let clock = FixedClock(TEST_NOW);
    let resp = block_on(handle_fetch(
        &post_req(firstrun::PATH),
        &EmptyBody,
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

    let inv_count: i64 = conn.query_row("SELECT count(*) FROM invitations", [], |r| r.get(0))?;
    let sec_count: i64 = conn.query_row("SELECT count(*) FROM secrets", [], |r| r.get(0))?;
    let user_count: i64 = conn.query_row("SELECT count(*) FROM users", [], |r| r.get(0))?;
    assert_eq!(inv_count, 0);
    assert_eq!(sec_count, 1);
    assert_eq!(user_count, 0);
    Ok(())
}
