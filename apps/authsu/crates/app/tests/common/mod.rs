//! Shared SQLite, async, and HTTP helpers for integration tests in `authsu-app`.
//!
//! Each integration test binary compiles this module independently and uses a
//! subset of its helpers, so unused-item warnings are allowed here.

#![allow(dead_code)]

use std::collections::HashMap;
use std::future::Future;
use std::task::{Context, Poll, Waker};

use authsu_app::auth::{BodyFuture, BodyReadError, Clock, ClockError, RequestBody};
use authsu_app::http::{RequestMeta, Response};
use authsu_app::input::{Env, InvitationToken};
use authsu_app::store::{BatchExec, BatchExecError, BatchFuture, BatchResult, SqlValue, Statement};
use rusqlite::{params_from_iter, types::ValueRef, Connection};
use serde_json::Value;

pub const SCHEMA_SQL: &str = include_str!("../../../../migrations/0001_schema.sql");
pub const TEST_NOW: i64 = 1_767_225_600;

pub type TestResult = Result<(), Box<dyn std::error::Error>>;

/// Poll a synchronous test future to completion without a runtime.
pub fn block_on<F: Future>(fut: F) -> Result<F::Output, String> {
    let mut cx = Context::from_waker(Waker::noop());
    let mut pinned = Box::pin(fut);
    match pinned.as_mut().poll(&mut cx) {
        Poll::Ready(out) => Ok(out),
        Poll::Pending => Err("sync test future unexpectedly returned Poll::Pending".to_owned()),
    }
}

/// Simple `HashMap`-backed [`Env`].
pub struct MapEnv(pub HashMap<String, String>);

impl Env for MapEnv {
    fn get(&self, name: &str) -> Option<String> {
        self.0.get(name).cloned()
    }
}

/// Deterministic [`Clock`] fixed at a single Unix-seconds timestamp.
pub struct FixedClock(pub i64);

impl Clock for FixedClock {
    fn now_unix(&self) -> Result<i64, ClockError> {
        Ok(self.0)
    }
}

/// [`RequestBody`] returning an empty payload.
pub struct EmptyBody;

impl RequestBody for EmptyBody {
    fn read<'a>(&'a self, _limit: usize) -> BodyFuture<'a> {
        Box::pin(async { Ok(Vec::new()) })
    }
}

/// [`RequestBody`] returning an in-memory byte slice, enforcing `limit`.
pub struct BytesBody(pub Vec<u8>);

impl RequestBody for BytesBody {
    fn read<'a>(&'a self, limit: usize) -> BodyFuture<'a> {
        let out = if self.0.len() > limit {
            Err(BodyReadError::TooLarge)
        } else {
            Ok(self.0.clone())
        };
        Box::pin(async move { out })
    }
}

/// Translate a `rusqlite::Error` into a [`BatchExecError`] using D1's
/// `SQLITE_CONSTRAINT_*` extended error tags so store classification behaves
/// the same in host SQLite tests as against Cloudflare D1.
pub fn map_rusqlite_error(err: rusqlite::Error) -> BatchExecError {
    if let rusqlite::Error::SqliteFailure(ffi, ref msg) = err {
        if ffi.code == rusqlite::ErrorCode::ConstraintViolation {
            let tag = match ffi.extended_code {
                2067 => "SQLITE_CONSTRAINT_UNIQUE",
                1555 => "SQLITE_CONSTRAINT_PRIMARYKEY",
                1299 => "SQLITE_CONSTRAINT_NOTNULL",
                275 => "SQLITE_CONSTRAINT_CHECK",
                787 => "SQLITE_CONSTRAINT_FOREIGNKEY",
                _ => "SQLITE_CONSTRAINT",
            };
            return BatchExecError::Database(format!("{tag}: {}", msg.as_deref().unwrap_or("")));
        }
    }
    BatchExecError::Database(err.to_string())
}

/// Open an in-memory SQLite database with `foreign_keys = ON` and `0001_schema.sql`.
pub fn open_schema_db() -> Result<Connection, rusqlite::Error> {
    let conn = Connection::open_in_memory()?;
    conn.execute_batch("PRAGMA foreign_keys = ON;")?;
    conn.execute_batch(SCHEMA_SQL)?;
    Ok(conn)
}

/// Execute `stmts` atomically inside a SQLite transaction matching D1 batch semantics.
pub fn run_batch(
    conn: &Connection,
    stmts: &[Statement],
) -> Result<Vec<BatchResult>, BatchExecError> {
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

/// [`BatchExec`] adapter over a borrowed `rusqlite::Connection`.
pub struct SqliteExec<'a>(pub &'a Connection);

impl BatchExec for SqliteExec<'_> {
    fn exec<'a>(&'a self, statements: &'a [Statement]) -> BatchFuture<'a> {
        let outcome = run_batch(self.0, statements);
        Box::pin(async move { outcome })
    }
}

/// Build a `POST` request metadata with `Content-Type: application/json`.
pub fn post_json(path: &str) -> RequestMeta {
    let mut req = RequestMeta::get(path);
    req.method = "POST".to_owned();
    req.content_types = vec!["application/json".to_owned()];
    req
}

/// Parameters for [`seed_invitation`].
pub struct SeedInvitation<'a> {
    pub id: &'a str,
    pub secret: &'a str,
    pub inv_type: &'a str,
    pub num_invites: i64,
    pub uses: i64,
    pub revoked_at: Option<i64>,
    pub expires_at: i64,
}

/// Insert a standard organization row at `TEST_NOW - 100`.
pub fn seed_org(conn: &Connection, org_id: &str, name: &str, founder_id: &str) -> TestResult {
    conn.execute(
        "INSERT INTO orgs (id, kind, name, created_by, created_at) VALUES (?1, 'standard', ?2, ?3, ?4)",
        rusqlite::params![org_id, name, founder_id, TEST_NOW - 100],
    )?;
    Ok(())
}

/// Insert an invitation secret and its matching `invitations` row.
pub fn seed_invitation(conn: &Connection, inv: SeedInvitation<'_>) -> TestResult {
    let hash = InvitationToken::parse(inv.secret)?.hash().to_vec();
    conn.execute(
        "INSERT INTO secrets (id, kind, hash, revoked_at, expires_at, created_at) VALUES (?1, 'invitation', ?2, ?3, ?4, ?5)",
        rusqlite::params![inv.id, hash, inv.revoked_at, inv.expires_at, TEST_NOW - 100],
    )?;
    conn.execute(
        "INSERT INTO invitations (id, kind, type, label, num_invites, uses) VALUES (?1, 'invitation', ?2, 'test', ?3, ?4)",
        rusqlite::params![inv.id, inv.inv_type, inv.num_invites, inv.uses],
    )?;
    Ok(())
}

/// Bind an invitation row to a standard organization with the given role.
pub fn bind_org(conn: &Connection, inv_id: &str, org_id: &str, role: &str) -> TestResult {
    conn.execute(
        "INSERT INTO invitation_orgs (invitation_id, org_id, kind, role, created_at) VALUES (?1, ?2, 'standard', ?3, ?4)",
        rusqlite::params![inv_id, org_id, role, TEST_NOW - 100],
    )?;
    Ok(())
}

/// Count rows in a table.
pub fn table_count(conn: &Connection, table: &str) -> Result<i64, rusqlite::Error> {
    conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
}

/// Assert status, `Cache-Control: no-store`, client error code, and server log code.
pub fn assert_error(resp: &Response, want_status: u16, want_code: &str, want_log_code: &str) {
    assert_eq!(
        resp.status,
        want_status,
        "body={:?}",
        String::from_utf8_lossy(&resp.body)
    );
    assert_eq!(resp.header("Cache-Control"), Some("no-store"));
    let parsed: Value = serde_json::from_slice(&resp.body).unwrap_or_default();
    assert_eq!(parsed["error"]["code"], want_code);
    assert_eq!(resp.log_events.len(), 1);
    assert_eq!(resp.log_events[0].code, want_log_code);
}
