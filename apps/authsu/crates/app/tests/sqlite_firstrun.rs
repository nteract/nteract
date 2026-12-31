//! Real SQLite integration tests for first-run queries against `migrations/0001_schema.sql`.

use std::collections::HashMap;
use std::future::Future;
use std::task::{Context, Poll, Waker};

use authsu_app::auth::{map_store_error, BodyFuture, RequestBody};
use authsu_app::firstrun;
use authsu_app::handle_fetch;
use authsu_app::http::RequestMeta;
use authsu_app::input::{Env, SECRET_FIRST_RUN};
use authsu_app::store::{
    decode_first_run_state, first_run_state_statement, BatchExec, BatchExecError, BatchFuture,
    BatchResult, FirstRunState, SqlValue, Statement, CODE_FIRST_RUN_CHECK_FAILED,
    CODE_FIRST_RUN_CHECK_REJECTED, INVITATION_FIRST_RUN,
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

fn run_batch(conn: &Connection, stmts: &[Statement]) -> Result<Vec<BatchResult>, BatchExecError> {
    let mut results = Vec::with_capacity(stmts.len());
    for stmt in stmts {
        let mut prepared = conn
            .prepare(stmt.query.as_ref())
            .map_err(|e| BatchExecError::Database(e.to_string()))?;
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

        let mut rows_out = Vec::new();
        let mut rows = prepared
            .query(params_from_iter(params))
            .map_err(|e| BatchExecError::Database(e.to_string()))?;
        while let Some(row) = rows
            .next()
            .map_err(|e| BatchExecError::Database(e.to_string()))?
        {
            let mut vals = Vec::with_capacity(col_count);
            for i in 0..col_count {
                let val = match row
                    .get_ref(i)
                    .map_err(|e| BatchExecError::Database(e.to_string()))?
                {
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

        results.push(BatchResult {
            changes: 0,
            rows: rows_out,
        });
    }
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
    let req = RequestMeta::get(firstrun::PATH);

    // Empty DB + valid secret -> invitation_pending.
    let resp = block_on(handle_fetch(&req, &EmptyBody, &db, &env))?;
    assert_eq!(resp.status, 200);
    assert_eq!(
        std::str::from_utf8(&resp.body)?,
        r#"{"status":"invitation_pending"}"#
    );

    // Non-first-run invitation + no user -> 409 first_run_blocked.
    insert_invitation(
        &conn,
        "01930000-0000-7000-8000-000000000001",
        "member",
        0x01,
    )?;
    let resp = block_on(handle_fetch(&req, &EmptyBody, &db, &env))?;
    assert_eq!(resp.status, 409);
    assert_eq!(
        std::str::from_utf8(&resp.body)?,
        r#"{"error":{"code":"first_run_blocked","message":"first-run setup cannot finish with this database: wipe it and redeploy"}}"#
    );

    // User inserted -> 200 invitation_accepted.
    insert_user(
        &conn,
        "01930000-0000-7000-8000-000000000010",
        "01930000-0000-7000-8000-000000000020",
    )?;
    let resp = block_on(handle_fetch(&req, &EmptyBody, &db, &env))?;
    assert_eq!(resp.status, 200);
    assert_eq!(
        std::str::from_utf8(&resp.body)?,
        r#"{"status":"invitation_accepted"}"#
    );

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
