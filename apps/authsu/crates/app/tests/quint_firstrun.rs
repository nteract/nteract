//! Deterministic concurrency and Quint MBT conformance tests for `POST /api/first-run`.
//!
//! Uses a gated [`BatchExec`] adapter over real in-memory SQLite loaded with
//! `migrations/0001_schema.sql` to pause each in-flight `handle_fetch` future
//! right before every D1 batch (`first_run_state` #1, atomic promote #2, and
//! follow-up `first_run_state` #3 after `Skipped`). No threads, sleeps, or
//! production test hooks are needed.

use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::future::{poll_fn, Future};
use std::pin::Pin;
use std::process::Command;
use std::rc::Rc;
use std::task::{Context, Poll, Waker};

use authsu_app::auth::{BodyFuture, Clock, ClockError, RequestBody};
use authsu_app::firstrun;
use authsu_app::handle_fetch;
use authsu_app::http::{RequestMeta, Response};
use authsu_app::input::{Env, InvitationToken, SECRET_FIRST_RUN};
use authsu_app::store::{
    BatchExec, BatchExecError, BatchFuture, BatchResult, SqlValue, Statement,
    CODE_FIRST_RUN_CHECK_FAILED, CODE_FIRST_RUN_CHECK_REJECTED, FIRST_RUN_INVITATION_TTL_SECS,
    INVITATION_FIRST_RUN,
};
use rusqlite::{params_from_iter, types::ValueRef, Connection};
use serde_json::Value;

const SCHEMA_SQL: &str = include_str!("../../../migrations/0001_schema.sql");
const TEST_NOW: i64 = 1_767_225_600;
const SECRET_MALFORMED: &str = "not-a-valid-token";
const SECRET_TOK_A: &str = "susu_inv_CgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgo";
const SECRET_TOK_B: &str = "susu_inv_CwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCws";

type TestResult = Result<(), Box<dyn std::error::Error>>;

struct EmptyBody;

impl RequestBody for EmptyBody {
    fn read<'a>(&'a self, _limit: usize) -> BodyFuture<'a> {
        Box::pin(async { Ok(Vec::new()) })
    }
}

struct FixedClock(i64);

impl Clock for FixedClock {
    fn now_unix(&self) -> Result<i64, ClockError> {
        Ok(self.0)
    }
}

struct SharedEnv(Rc<RefCell<Option<String>>>);

impl Env for SharedEnv {
    fn get(&self, name: &str) -> Option<String> {
        if name == SECRET_FIRST_RUN {
            self.0.borrow().clone()
        } else {
            None
        }
    }
}

#[derive(Default)]
struct GateState {
    pending: RefCell<HashMap<String, Vec<Statement>>>,
    resolved: RefCell<HashMap<String, Result<Vec<BatchResult>, BatchExecError>>>,
}

struct GatedBatchExec {
    req_id: String,
    gate: Rc<GateState>,
}

impl BatchExec for GatedBatchExec {
    fn exec<'a>(&'a self, statements: &'a [Statement]) -> BatchFuture<'a> {
        let req_id = self.req_id.clone();
        let owned = statements.to_vec();
        let gate = Rc::clone(&self.gate);
        let mut submitted = false;
        Box::pin(poll_fn(move |_cx| {
            if let Some(res) = gate.resolved.borrow_mut().remove(&req_id) {
                return Poll::Ready(res);
            }
            if !submitted {
                gate.pending
                    .borrow_mut()
                    .insert(req_id.clone(), owned.clone());
                submitted = true;
            }
            Poll::Pending
        }))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Fault {
    None,
    Unavailable,
    Defective,
}

enum StepOutcome {
    Parked { stmt_count: usize },
    Done(Response),
}

struct DriverEnv {
    req: RequestMeta,
    body: EmptyBody,
    clock: FixedClock,
    env: SharedEnv,
    secret_cell: Rc<RefCell<Option<String>>>,
    gate: Rc<GateState>,
    db_r1: GatedBatchExec,
    db_r2: GatedBatchExec,
}

impl DriverEnv {
    fn new() -> Self {
        let secret_cell = Rc::new(RefCell::new(None));
        let gate = Rc::new(GateState::default());
        let mut req = RequestMeta::get(firstrun::PATH);
        req.method = "POST".to_owned();
        req.content_types = vec!["application/json".to_owned()];
        Self {
            req,
            body: EmptyBody,
            clock: FixedClock(TEST_NOW),
            env: SharedEnv(Rc::clone(&secret_cell)),
            secret_cell,
            db_r1: GatedBatchExec {
                req_id: "r1".to_owned(),
                gate: Rc::clone(&gate),
            },
            db_r2: GatedBatchExec {
                req_id: "r2".to_owned(),
                gate: Rc::clone(&gate),
            },
            gate,
        }
    }

    fn db_for(&self, rid: &str) -> Result<&GatedBatchExec, String> {
        match rid {
            "r1" => Ok(&self.db_r1),
            "r2" => Ok(&self.db_r2),
            other => Err(format!("unknown req_id: {other}")),
        }
    }

    fn set_secret(&self, secret: Option<&str>) {
        *self.secret_cell.borrow_mut() = secret.map(str::to_owned);
    }
}

struct ConcurrencyDriver<'a> {
    env: &'a DriverEnv,
    conn: Connection,
    active: HashMap<String, Pin<Box<dyn Future<Output = Response> + 'a>>>,
    next_id: u64,
    promotion_count: i64,
}

impl<'a> ConcurrencyDriver<'a> {
    fn new(env: &'a DriverEnv) -> Result<Self, rusqlite::Error> {
        let conn = open_schema_db()?;
        Ok(Self {
            env,
            conn,
            active: HashMap::new(),
            next_id: 1,
            promotion_count: 0,
        })
    }

    fn reset(&mut self) -> Result<(), rusqlite::Error> {
        self.active.clear();
        self.env.gate.pending.borrow_mut().clear();
        self.env.gate.resolved.borrow_mut().clear();
        wipe_all_tables(&self.conn)?;
        self.next_id = 1;
        self.promotion_count = 0;
        Ok(())
    }

    fn start(&mut self, rid: &str) -> Result<usize, String> {
        if self.active.contains_key(rid) {
            return Err(format!("request {rid} already in flight"));
        }
        let db = self.env.db_for(rid)?;
        let mut fut = Box::pin(handle_fetch(
            &self.env.req,
            &self.env.body,
            db,
            &self.env.env,
            &self.env.clock,
            &authsu_app::auth::HostCrypto,
            &authsu_app::input::HostUnicode,
        ));
        let mut cx = Context::from_waker(Waker::noop());
        match fut.as_mut().poll(&mut cx) {
            Poll::Pending => {
                let stmt_count = self
                    .env
                    .gate
                    .pending
                    .borrow()
                    .get(rid)
                    .map(Vec::len)
                    .ok_or_else(|| format!("request {rid} suspended without pending batch"))?;
                self.active.insert(rid.to_owned(), fut);
                Ok(stmt_count)
            }
            Poll::Ready(resp) => Err(format!(
                "request {rid} finished unexpectedly without hitting BatchExec: status={}",
                resp.status
            )),
        }
    }

    fn step_batch(&mut self, rid: &str, fault: Fault) -> Result<(StepOutcome, bool), String> {
        let stmts = self
            .env
            .gate
            .pending
            .borrow_mut()
            .remove(rid)
            .ok_or_else(|| format!("no pending batch for {rid}"))?;
        let before = snapshot_db(&self.conn)?;
        let batch_outcome = match fault {
            Fault::None => run_batch(&self.conn, &stmts),
            Fault::Unavailable => Err(BatchExecError::Database("D1_ERROR: overloaded".to_owned())),
            Fault::Defective => Err(BatchExecError::Database(
                "SQLITE_CONSTRAINT_CHECK: simulated defect".to_owned(),
            )),
        };
        let after = snapshot_db(&self.conn)?;
        let mutated = before != after;
        self.env
            .gate
            .resolved
            .borrow_mut()
            .insert(rid.to_owned(), batch_outcome);

        let mut fut = self
            .active
            .remove(rid)
            .ok_or_else(|| format!("no active future for {rid}"))?;
        let mut cx = Context::from_waker(Waker::noop());
        match fut.as_mut().poll(&mut cx) {
            Poll::Pending => {
                let stmt_count = self
                    .env
                    .gate
                    .pending
                    .borrow()
                    .get(rid)
                    .map(Vec::len)
                    .ok_or_else(|| format!("request {rid} re-suspended without pending batch"))?;
                self.active.insert(rid.to_owned(), fut);
                Ok((StepOutcome::Parked { stmt_count }, mutated))
            }
            Poll::Ready(resp) => Ok((StepOutcome::Done(resp), mutated)),
        }
    }

    fn send_non_post(&self, method: &str) -> Result<Response, String> {
        let mut req = RequestMeta::get(firstrun::PATH);
        req.method = method.to_owned();
        let db = self.env.db_for("r1")?;
        let mut fut = Box::pin(handle_fetch(
            &req,
            &self.env.body,
            db,
            &self.env.env,
            &self.env.clock,
            &authsu_app::auth::HostCrypto,
            &authsu_app::input::HostUnicode,
        ));
        let mut cx = Context::from_waker(Waker::noop());
        match fut.as_mut().poll(&mut cx) {
            Poll::Ready(resp) => Ok(resp),
            Poll::Pending => Err(format!("non-POST {method} unexpectedly hit BatchExec")),
        }
    }

    fn seed_other_invitation(&mut self) -> Result<(), rusqlite::Error> {
        let id = test_uuid(self.next_id);
        self.next_id += 1;
        let hash = [u8::try_from(self.next_id & 0xff).unwrap_or(1); 32];
        self.conn.execute(
            "INSERT INTO secrets (id, kind, hash, expires_at, created_at) VALUES (?1, 'invitation', ?2, 2000000000, 1700000000)",
            rusqlite::params![id, hash.as_slice()],
        )?;
        self.conn.execute(
            "INSERT INTO invitations (id, kind, type, label, num_invites) VALUES (?1, 'invitation', 'member', '', 1)",
            rusqlite::params![id],
        )?;
        Ok(())
    }

    fn redeem_first_run_invitation(&mut self) -> Result<(), String> {
        let org_id = test_uuid(self.next_id);
        self.next_id += 1;
        let user_id = test_uuid(self.next_id);
        self.next_id += 1;
        let mut handle = [0u8; 16];
        handle[..8].copy_from_slice(&self.next_id.to_be_bytes());
        let changes = self
            .conn
            .execute(
                "UPDATE invitations SET uses = uses + 1 WHERE type = 'first_run' AND uses < num_invites",
                [],
            )
            .map_err(|e| e.to_string())?;
        if changes != 1 {
            return Err(format!(
                "expected 1 redeemable first_run invitation, updated {changes}"
            ));
        }
        self.conn
            .execute(
                "INSERT INTO orgs (id, kind, name, created_by, expires_at, created_at) VALUES (?1, 'standard', 'First Org', ?2, NULL, 1700000000)",
                rusqlite::params![org_id, user_id],
            )
            .map_err(|e| e.to_string())?;
        self.conn
            .execute(
                "INSERT INTO users (id, user_handle, role, org_id, org_kind, created_at) VALUES (?1, ?2, 'admin', ?3, 'standard', 1700000000)",
                rusqlite::params![user_id, handle.as_slice(), org_id],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn register_user_from_other_invitation(&mut self) -> Result<(), String> {
        let org_id = test_uuid(self.next_id);
        self.next_id += 1;
        let user_id = test_uuid(self.next_id);
        self.next_id += 1;
        let mut handle = [0u8; 16];
        handle[..8].copy_from_slice(&self.next_id.to_be_bytes());
        let changes = self
            .conn
            .execute(
                "UPDATE invitations SET uses = uses + 1 WHERE type <> 'first_run' AND uses < num_invites",
                [],
            )
            .map_err(|e| e.to_string())?;
        if changes != 1 {
            return Err(format!(
                "expected 1 redeemable other invitation, updated {changes}"
            ));
        }
        self.conn
            .execute(
                "INSERT INTO orgs (id, kind, name, created_by, expires_at, created_at) VALUES (?1, 'standard', 'Other Org', ?2, NULL, 1700000000)",
                rusqlite::params![org_id, user_id],
            )
            .map_err(|e| e.to_string())?;
        self.conn
            .execute(
                "INSERT INTO users (id, user_handle, role, org_id, org_kind, created_at) VALUES (?1, ?2, 'member', ?3, 'standard', 1700000000)",
                rusqlite::params![user_id, handle.as_slice(), org_id],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn sweep_invitations(&self) -> Result<(), rusqlite::Error> {
        self.conn.execute("DELETE FROM invitations", [])?;
        self.conn
            .execute("DELETE FROM secrets WHERE kind = 'invitation'", [])?;
        Ok(())
    }

    fn wipe(&mut self) -> Result<(), rusqlite::Error> {
        wipe_all_tables(&self.conn)?;
        self.promotion_count = 0;
        Ok(())
    }

    fn observed_db(&self) -> Result<ObservedDb, rusqlite::Error> {
        let user_count: i64 = self
            .conn
            .query_row("SELECT count(*) FROM users", [], |r| r.get(0))?;
        let inv_count: i64 = self
            .conn
            .query_row("SELECT count(*) FROM invitations", [], |r| r.get(0))?;
        let other_count: i64 = self.conn.query_row(
            "SELECT count(*) FROM invitations WHERE type <> ?1",
            [INVITATION_FIRST_RUN],
            |r| r.get(0),
        )?;
        let mut stmt = self.conn.prepare(
            "SELECT i.type, i.num_invites, i.uses, s.hash, s.created_at, s.expires_at, s.revoked_at
             FROM invitations i
             JOIN secrets s ON s.id = i.id AND s.kind = i.kind
             WHERE i.type = ?1
             ORDER BY i.id",
        )?;
        let mut first_run_rows = Vec::new();
        let rows = stmt.query_map([INVITATION_FIRST_RUN], |r| {
            Ok(FirstRunRow {
                inv_type: r.get(0)?,
                num_invites: r.get(1)?,
                uses: r.get(2)?,
                hash: r.get(3)?,
                created_at: r.get(4)?,
                expires_at: r.get(5)?,
                revoked_at: r.get(6)?,
            })
        })?;
        for row in rows {
            first_run_rows.push(row?);
        }
        Ok(ObservedDb {
            has_users: user_count > 0,
            has_invitations: inv_count > 0,
            has_other_invitation: other_count > 0,
            has_first_run_invitation: !first_run_rows.is_empty(),
            first_run_rows,
        })
    }
}

struct FirstRunRow {
    inv_type: String,
    num_invites: i64,
    uses: i64,
    hash: Vec<u8>,
    created_at: i64,
    expires_at: i64,
    revoked_at: Option<i64>,
}

struct ObservedDb {
    has_users: bool,
    has_invitations: bool,
    has_other_invitation: bool,
    has_first_run_invitation: bool,
    first_run_rows: Vec<FirstRunRow>,
}

fn open_schema_db() -> Result<Connection, rusqlite::Error> {
    let conn = Connection::open_in_memory()?;
    conn.execute_batch("PRAGMA foreign_keys = ON;")?;
    conn.execute_batch(SCHEMA_SQL)?;
    Ok(conn)
}

fn list_user_tables(conn: &Connection) -> Result<Vec<String>, rusqlite::Error> {
    let mut stmt = conn.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )?;
    let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
    rows.collect()
}

fn wipe_all_tables(conn: &Connection) -> Result<(), rusqlite::Error> {
    conn.execute_batch("PRAGMA foreign_keys = OFF; BEGIN;")?;
    let tables = list_user_tables(conn)?;
    for table in tables {
        if let Err(err) = conn.execute(&format!(r#"DELETE FROM "{table}""#), []) {
            let _ = conn.execute_batch("ROLLBACK; PRAGMA foreign_keys = ON;");
            return Err(err);
        }
    }
    conn.execute_batch("COMMIT; PRAGMA foreign_keys = ON;")
}

fn snapshot_db(conn: &Connection) -> Result<String, String> {
    let tables = list_user_tables(conn).map_err(|e| e.to_string())?;
    let mut snap: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for table in tables {
        let mut stmt = conn
            .prepare(&format!(r#"SELECT * FROM "{table}""#))
            .map_err(|e| e.to_string())?;
        let col_count = stmt.column_count();
        let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
        let mut encoded_rows = Vec::new();
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let mut cols = Vec::with_capacity(col_count);
            for i in 0..col_count {
                let s = match row.get_ref(i).map_err(|e| e.to_string())? {
                    ValueRef::Null => "null".to_owned(),
                    ValueRef::Integer(n) => format!("i:{n}"),
                    ValueRef::Real(f) => format!("f:{f}"),
                    ValueRef::Text(b) => format!("t:{}", String::from_utf8_lossy(b)),
                    ValueRef::Blob(b) => format!("b:{b:?}"),
                };
                cols.push(s);
            }
            encoded_rows.push(cols.join("|"));
        }
        encoded_rows.sort();
        snap.insert(table, encoded_rows);
    }
    serde_json::to_string(&snap).map_err(|e| e.to_string())
}

fn test_uuid(n: u64) -> String {
    format!("01930000-0000-7000-8000-{n:012x}")
}

fn run_batch(conn: &Connection, stmts: &[Statement]) -> Result<Vec<BatchResult>, BatchExecError> {
    conn.execute_batch("BEGIN;")
        .map_err(|e| BatchExecError::Database(e.to_string()))?;

    let mut results = Vec::with_capacity(stmts.len());
    for stmt in stmts {
        let step: Result<BatchResult, BatchExecError> = (|| {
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

            if col_count == 0 {
                let changes = prepared
                    .execute(params_from_iter(params))
                    .map_err(|e| BatchExecError::Database(e.to_string()))?;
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

    conn.execute_batch("COMMIT;")
        .map_err(|e| BatchExecError::Database(e.to_string()))?;
    Ok(results)
}

fn secret_for_name(name: &str) -> Result<Option<&'static str>, String> {
    match name {
        "unset" => Ok(None),
        "malformed" => Ok(Some(SECRET_MALFORMED)),
        "tok_a" => Ok(Some(SECRET_TOK_A)),
        "tok_b" => Ok(Some(SECRET_TOK_B)),
        other => Err(format!("unknown secret key: {other}")),
    }
}

fn secret_key_from_itf(v: &Value) -> Result<&'static str, String> {
    match v.get("tag").and_then(Value::as_str) {
        Some("SecretUnset") => Ok("unset"),
        Some("SecretMalformed") => Ok("malformed"),
        Some("SecretValidToken") => match v.get("value").and_then(Value::as_str) {
            Some("tok_a") => Ok("tok_a"),
            Some("tok_b") => Ok("tok_b"),
            other => Err(format!("unknown SecretValidToken value: {other:?}")),
        },
        other => Err(format!("unknown SecretConfig tag: {other:?}")),
    }
}

fn method_from_itf(v: &Value) -> Result<&'static str, String> {
    match v.get("tag").and_then(Value::as_str) {
        Some("MethodGet") => Ok("GET"),
        Some("MethodPost") => Ok("POST"),
        Some("MethodPut") => Ok("PUT"),
        Some("MethodDelete") => Ok("DELETE"),
        Some("MethodHead") => Ok("HEAD"),
        Some("MethodPatch") => Ok("PATCH"),
        Some("MethodOptions") => Ok("OPTIONS"),
        other => Err(format!("unknown HttpMethod tag: {other:?}")),
    }
}

fn fault_from_itf(v: &Value) -> Result<Fault, String> {
    match v.get("tag").and_then(Value::as_str) {
        Some("FaultUnavailable") => Ok(Fault::Unavailable),
        Some("FaultDefective") => Ok(Fault::Defective),
        other => Err(format!("unknown StoreFault tag: {other:?}")),
    }
}

fn require_pick<'a>(state: &'a Value, name: &str) -> Result<&'a Value, String> {
    let pick = state
        .get("mbt::nondetPicks")
        .and_then(|p| p.get(name))
        .ok_or_else(|| format!("missing mbt::nondetPicks.{name}"))?;
    if pick.get("tag").and_then(Value::as_str) != Some("Some") {
        return Err(format!("expected Some for mbt::nondetPicks.{name}: {pick}"));
    }
    pick.get("value")
        .ok_or_else(|| format!("missing value for mbt::nondetPicks.{name}"))
}

fn parse_bigint(v: &Value) -> Result<i64, String> {
    v.get("#bigint")
        .and_then(Value::as_str)
        .ok_or_else(|| format!("expected #bigint, got {v}"))?
        .parse::<i64>()
        .map_err(|e| e.to_string())
}

fn assert_secret_not_leaked(resp: &Response, secret: Option<&str>) -> Result<(), String> {
    let Some(secret) = secret else {
        return Ok(());
    };
    if secret.len() < 8 {
        return Ok(());
    }
    let mut combined = String::from_utf8_lossy(&resp.body).into_owned();
    for (k, v) in &resp.headers {
        combined.push('\n');
        combined.push_str(k);
        combined.push_str(": ");
        combined.push_str(v);
    }
    let bytes = secret.as_bytes();
    let mut start = 0;
    while start + 8 <= bytes.len() {
        let slice = std::str::from_utf8(&bytes[start..start + 8]).map_err(|e| e.to_string())?;
        if combined.contains(slice) {
            return Err(format!("response leaked secret fragment {slice}"));
        }
        start += 4;
    }
    Ok(())
}

fn assert_db_matches(actual: &ObservedDb, expected: &Value) -> Result<(), String> {
    let want_users = expected
        .get("hasUsers")
        .and_then(Value::as_bool)
        .ok_or("missing db.hasUsers")?;
    let want_invs = expected
        .get("hasInvitations")
        .and_then(Value::as_bool)
        .ok_or("missing db.hasInvitations")?;
    let want_other = expected
        .get("hasOtherInvitation")
        .and_then(Value::as_bool)
        .ok_or("missing db.hasOtherInvitation")?;
    let want_fr = expected
        .get("hasFirstRunInvitation")
        .and_then(Value::as_bool)
        .ok_or("missing db.hasFirstRunInvitation")?;

    if actual.has_users != want_users
        || actual.has_invitations != want_invs
        || actual.has_other_invitation != want_other
        || actual.has_first_run_invitation != want_fr
    {
        return Err(format!(
            "db flags mismatch: actual=({}, {}, {}, {}), expected=({}, {}, {}, {})",
            actual.has_users,
            actual.has_invitations,
            actual.has_other_invitation,
            actual.has_first_run_invitation,
            want_users,
            want_invs,
            want_other,
            want_fr
        ));
    }

    let opt = expected
        .get("firstRunInvitation")
        .ok_or("missing db.firstRunInvitation")?;
    match opt.get("tag").and_then(Value::as_str) {
        Some("None") => {
            if !actual.first_run_rows.is_empty() {
                return Err(format!(
                    "expected 0 first_run rows, got {}",
                    actual.first_run_rows.len()
                ));
            }
            Ok(())
        }
        Some("Some") => {
            if actual.first_run_rows.len() != 1 {
                return Err(format!(
                    "expected 1 first_run row, got {}",
                    actual.first_run_rows.len()
                ));
            }
            let inv = opt.get("value").ok_or("missing firstRunInvitation value")?;
            let row = &actual.first_run_rows[0];
            let role_tag = inv
                .get("role")
                .and_then(|r| r.get("tag"))
                .and_then(Value::as_str)
                .ok_or("missing role")?;
            let expected_inv_type = match role_tag {
                "RoleAdmin" => INVITATION_FIRST_RUN,
                other => {
                    return Err(format!(
                        "unsupported promoted invitation role for schema type mapping: {other}"
                    ));
                }
            };
            if row.inv_type != expected_inv_type {
                return Err(format!(
                    "invitation type mismatch: actual={}, expected={expected_inv_type} (for role {role_tag})",
                    row.inv_type
                ));
            }
            let want_num = parse_bigint(inv.get("numInvites").ok_or("missing numInvites")?)?;
            let want_uses = parse_bigint(inv.get("uses").ok_or("missing uses")?)?;
            if row.num_invites != want_num || row.uses != want_uses {
                return Err(format!(
                    "first_run row mismatch: actual=({}, {}), expected=({}, {})",
                    row.num_invites, row.uses, want_num, want_uses
                ));
            }
            if row.created_at != TEST_NOW
                || row.expires_at != TEST_NOW + FIRST_RUN_INVITATION_TTL_SECS
                || row.revoked_at.is_some()
            {
                return Err(format!(
                    "first_run secret timestamps mismatch: created_at={} expires_at={} revoked_at={:?}",
                    row.created_at, row.expires_at, row.revoked_at
                ));
            }
            let tok_name = inv
                .get("token")
                .and_then(Value::as_str)
                .ok_or("missing token")?;
            let tok_str = secret_for_name(tok_name)?.ok_or("token resolved to None")?;
            let want_hash = InvitationToken::parse(tok_str)
                .map_err(|e| e.to_string())?
                .hash()
                .to_vec();
            if row.hash != want_hash {
                return Err(format!("promoted hash mismatch for {tok_name}"));
            }
            Ok(())
        }
        other => Err(format!("unexpected Option tag: {other:?}")),
    }
}

fn assert_response_matches(resp: &Response, expected: &Value) -> Result<(), String> {
    let body_text = std::str::from_utf8(&resp.body).map_err(|e| e.to_string())?;
    let json: Value = serde_json::from_str(body_text).map_err(|e| e.to_string())?;
    let tag = expected
        .get("tag")
        .and_then(Value::as_str)
        .ok_or("missing response tag")?;

    if resp.header("Cache-Control") != Some("no-store") {
        return Err(format!(
            "expected Cache-Control: no-store, got {:?}",
            resp.header("Cache-Control")
        ));
    }

    match tag {
        "RespCreated" => {
            if resp.status != 201
                || json.get("status").and_then(Value::as_str) != Some("invitation_pending")
            {
                return Err(format!(
                    "expected 201 invitation_pending, got {} {body_text}",
                    resp.status
                ));
            }
            Ok(())
        }
        "RespOk" => {
            if resp.status != 200
                || json.get("status").and_then(Value::as_str) != Some("invitation_pending")
            {
                return Err(format!(
                    "expected 200 invitation_pending, got {} {body_text}",
                    resp.status
                ));
            }
            Ok(())
        }
        "RespMisconfigured" => {
            let code = json.pointer("/error/code").and_then(Value::as_str);
            if resp.status != 500 || code != Some(firstrun::CODE_MISSING_SECRET) {
                return Err(format!(
                    "expected 500 missing_secret, got {} {body_text}",
                    resp.status
                ));
            }
            Ok(())
        }
        "RespConflict" => {
            let reason = expected
                .pointer("/value/tag")
                .and_then(Value::as_str)
                .ok_or("missing ConflictReason tag")?;
            let want_code = if reason == "ConflictAccepted" {
                firstrun::CODE_ACCEPTED
            } else {
                firstrun::CODE_BLOCKED
            };
            let code = json.pointer("/error/code").and_then(Value::as_str);
            if resp.status != 409 || code != Some(want_code) {
                return Err(format!(
                    "expected 409 {want_code}, got {} {body_text}",
                    resp.status
                ));
            }
            Ok(())
        }
        "RespMethodNotAllowed" => {
            let want_allow = expected
                .get("value")
                .and_then(Value::as_str)
                .ok_or("missing allow")?;
            if resp.status != 405 || resp.header("Allow") != Some(want_allow) {
                return Err(format!(
                    "expected 405 Allow: {want_allow}, got {} Allow={:?}",
                    resp.status,
                    resp.header("Allow")
                ));
            }
            Ok(())
        }
        "RespStoreError" => {
            let status_tag = expected
                .pointer("/value/status/tag")
                .and_then(Value::as_str);
            let code_tag = expected.pointer("/value/code/tag").and_then(Value::as_str);
            let code = json.pointer("/error/code").and_then(Value::as_str);
            match (status_tag, code_tag) {
                (Some("Http503"), Some("ErrCheckFailed")) => {
                    if resp.status != 503 || code != Some(CODE_FIRST_RUN_CHECK_FAILED) {
                        return Err(format!(
                            "expected 503 {CODE_FIRST_RUN_CHECK_FAILED}, got {} {body_text}",
                            resp.status
                        ));
                    }
                    Ok(())
                }
                (Some("Http500"), Some("ErrInternalRedacted")) => {
                    if resp.status != 500 || code != Some("internal") {
                        return Err(format!(
                            "expected 500 internal, got {} {body_text}",
                            resp.status
                        ));
                    }
                    Ok(())
                }
                other => Err(format!("unexpected RespStoreError: {other:?}")),
            }
        }
        other => Err(format!("unexpected response tag: {other}")),
    }
}

#[test]
fn deterministic_batchexec_concurrency_interleavings() -> TestResult {
    let env = DriverEnv::new();
    let mut driver = ConcurrencyDriver::new(&env)?;

    // 1. Two callers both read empty DB, secret rotates between reads,
    //    r1 promotes tok_a (201), r2 gets Skipped -> re-reads -> 200 (tok_a intact).
    env.set_secret(Some(SECRET_TOK_A));
    assert_eq!(driver.start("r1")?, 1);
    assert_eq!(driver.start("r2")?, 1);
    let (out1, mut1) = driver.step_batch("r1", Fault::None)?;
    assert!(matches!(out1, StepOutcome::Parked { stmt_count: 2 }));
    assert!(!mut1);

    env.set_secret(Some(SECRET_TOK_B));
    let (out2, mut2) = driver.step_batch("r2", Fault::None)?;
    assert!(matches!(out2, StepOutcome::Parked { stmt_count: 2 }));
    assert!(!mut2);

    let (StepOutcome::Done(r1_resp), r1_mut) = driver.step_batch("r1", Fault::None)? else {
        return Err("expected r1 promote to finish with 201".into());
    };
    assert_eq!(r1_resp.status, 201);
    assert!(r1_mut);

    let (StepOutcome::Parked { stmt_count: 1 }, r2_mut) = driver.step_batch("r2", Fault::None)?
    else {
        return Err("expected r2 promote to skip and park on re-read".into());
    };
    assert!(!r2_mut);

    let (StepOutcome::Done(r2_resp), r2_reread_mut) = driver.step_batch("r2", Fault::None)? else {
        return Err("expected r2 re-read to finish with 200".into());
    };
    assert_eq!(r2_resp.status, 200);
    assert!(!r2_reread_mut);

    let obs = driver.observed_db()?;
    assert_eq!(obs.first_run_rows.len(), 1);
    assert_eq!(
        obs.first_run_rows[0].hash,
        InvitationToken::parse(SECRET_TOK_A)?.hash().to_vec()
    );

    // 2. r1 gets Skipped because another invite landed before promote, then DB is
    //    wiped before r1's re-read -> 503 first_run_check_failed.
    driver.reset()?;
    env.set_secret(Some(SECRET_TOK_A));
    assert_eq!(driver.start("r1")?, 1);
    assert!(matches!(
        driver.step_batch("r1", Fault::None)?.0,
        StepOutcome::Parked { stmt_count: 2 }
    ));
    driver.seed_other_invitation()?;
    assert!(matches!(
        driver.step_batch("r1", Fault::None)?.0,
        StepOutcome::Parked { stmt_count: 1 }
    ));
    driver.wipe()?;
    let (StepOutcome::Done(resp_503), mut_503) = driver.step_batch("r1", Fault::None)? else {
        return Err("expected r1 re-read after wipe to finish with 503".into());
    };
    assert!(!mut_503);
    assert_eq!(resp_503.status, 503);
    assert_eq!(resp_503.log_events[0].code, CODE_FIRST_RUN_CHECK_FAILED);

    // 3. Defective error on batch #2 (promote) and unavailable on batch #3 (re-read)
    //    never mutate DB and return redacted "internal" / 503.
    driver.reset()?;
    env.set_secret(Some(SECRET_TOK_A));
    assert_eq!(driver.start("r1")?, 1);
    assert!(matches!(
        driver.step_batch("r1", Fault::None)?.0,
        StepOutcome::Parked { stmt_count: 2 }
    ));
    let (StepOutcome::Done(resp_defect), mut_defect) = driver.step_batch("r1", Fault::Defective)?
    else {
        return Err("expected batch #2 defect to finish request".into());
    };
    assert!(!mut_defect);
    assert_eq!(resp_defect.status, 500);
    assert_eq!(
        std::str::from_utf8(&resp_defect.body)?,
        r#"{"error":{"code":"internal","message":"internal error"}}"#
    );
    assert_eq!(
        resp_defect.log_events[0].code,
        CODE_FIRST_RUN_CHECK_REJECTED
    );

    assert_eq!(driver.start("r1")?, 1);
    assert!(matches!(
        driver.step_batch("r1", Fault::None)?.0,
        StepOutcome::Parked { stmt_count: 2 }
    ));
    driver.seed_other_invitation()?;
    assert!(matches!(
        driver.step_batch("r1", Fault::None)?.0,
        StepOutcome::Parked { stmt_count: 1 }
    ));
    let (StepOutcome::Done(resp_unavail), mut_unavail) =
        driver.step_batch("r1", Fault::Unavailable)?
    else {
        return Err("expected batch #3 unavailable to finish request".into());
    };
    assert!(!mut_unavail);
    assert_eq!(resp_unavail.status, 503);
    assert_eq!(resp_unavail.log_events[0].code, CODE_FIRST_RUN_CHECK_FAILED);

    Ok(())
}

#[test]
fn non_post_methods_refused_counter_case() -> TestResult {
    let env = DriverEnv::new();
    let driver = ConcurrencyDriver::new(&env)?;
    env.set_secret(Some(SECRET_TOK_A));
    let before = snapshot_db(&driver.conn)?;

    for method in ["GET", "PUT", "DELETE", "HEAD", "PATCH", "OPTIONS"] {
        let resp = driver.send_non_post(method)?;
        assert_eq!(resp.status, 405, "expected 405 for {method}");
        assert_eq!(
            resp.header("Allow"),
            Some("POST"),
            "expected Allow: POST for {method}"
        );
        assert_eq!(
            resp.header("Cache-Control"),
            Some("no-store"),
            "expected Cache-Control: no-store for {method}"
        );
        assert_secret_not_leaked(&resp, Some(SECRET_TOK_A))?;
    }

    assert_eq!(snapshot_db(&driver.conn)?, before);
    assert_eq!(driver.promotion_count, 0);
    Ok(())
}

#[test]
fn quint_mbt_concurrent_first_run_replay() -> TestResult {
    let app_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()?;
    let external_dir = std::env::var_os("QUINT_TRACES_DIR").map(std::path::PathBuf::from);
    let traces_dir = external_dir
        .clone()
        .unwrap_or_else(|| app_dir.join("target/quint-traces/first_run"));
    let seed_str = std::env::var("QUINT_SEED").unwrap_or_else(|_| "0x2a".to_owned());

    let result: TestResult = (|| {
        if external_dir.is_none() {
            // Skip cleanly on developer machines without `quint` installed; CI
            // passes `QUINT_TRACES_DIR` downloaded from the `formal` job.
            match Command::new("quint").arg("--version").status() {
                Ok(s) if s.success() => {}
                Ok(s) => return Err(format!("quint --version exited with {s}").into()),
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                    eprintln!("skipping Quint trace generation: `quint` CLI not found on PATH");
                    return Ok(());
                }
                Err(err) => return Err(err.into()),
            }
            let status = Command::new("node")
                .current_dir(&app_dir)
                .arg("scripts/quint-traces.mjs")
                .env("QUINT_SEED", &seed_str)
                .status()?;
            if !status.success() {
                return Err(format!(
                    "node scripts/quint-traces.mjs (seed={seed_str}) exited with {status}"
                )
                .into());
            }
        }

        let mut files: Vec<std::path::PathBuf> = std::fs::read_dir(&traces_dir)?
            .collect::<Result<Vec<_>, _>>()?
            .into_iter()
            .map(|e| e.path())
            .filter(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.ends_with(".itf.json"))
            })
            .collect();
        files.sort();
        if files.is_empty() {
            return Err("no .itf.json trace files generated".into());
        }

        let trace_count = files.len();
        let env = DriverEnv::new();
        let mut driver = ConcurrencyDriver::new(&env)?;
        let mut action_counts: BTreeMap<String, usize> = BTreeMap::new();
        let mut seen_responses: HashSet<String> = HashSet::new();

        for file in files {
            let raw = std::fs::read_to_string(&file)?;
            let parsed: Value = serde_json::from_str(&raw)?;
            let states = parsed
                .get("states")
                .and_then(Value::as_array)
                .ok_or("missing states array")?;
            driver.reset()?;
            let init_sec = secret_key_from_itf(
                states[0]
                    .get("secretConfig")
                    .ok_or("missing init secretConfig")?,
            )?;
            let mut active_secret = init_sec;
            env.set_secret(secret_for_name(active_secret)?);
            assert_db_matches(
                &driver.observed_db()?,
                states[0].get("db").ok_or("missing init db")?,
            )?;

            for (idx, state) in states.iter().enumerate().skip(1) {
                let action = state
                    .get("mbt::actionTaken")
                    .and_then(Value::as_str)
                    .ok_or("missing mbt::actionTaken")?;
                *action_counts.entry(action.to_owned()).or_insert(0) += 1;
                let expected_db = state.get("db").ok_or("missing db")?;
                let expected_resp = state.get("lastResponse").ok_or("missing lastResponse")?;
                let expected_mut = state
                    .get("lastDbMutated")
                    .and_then(Value::as_bool)
                    .ok_or("missing lastDbMutated")?;
                let expected_promos = parse_bigint(
                    state
                        .get("promotionCount")
                        .ok_or("missing promotionCount")?,
                )?;
                let resp_tag = expected_resp
                    .get("tag")
                    .and_then(Value::as_str)
                    .ok_or("missing response tag")?;
                match resp_tag {
                    "RespNone" => {}
                    "RespConflict" => {
                        if let Some(reason) =
                            expected_resp.pointer("/value/tag").and_then(Value::as_str)
                        {
                            seen_responses.insert(format!("RespConflict:{reason}"));
                        }
                    }
                    "RespStoreError" => {
                        if let Some(code) = expected_resp
                            .pointer("/value/code/tag")
                            .and_then(Value::as_str)
                        {
                            seen_responses.insert(format!("RespStoreError:{code}"));
                        }
                    }
                    other => {
                        seen_responses.insert(other.to_owned());
                    }
                }

                let ctx = format!("[seed={seed_str}] {} step {idx} {action}", file.display());
                match action {
                    "startFirstRun" => {
                        let rid = require_pick(state, "rid")?
                            .as_str()
                            .ok_or("rid not string")?;
                        let stmt_count = driver.start(rid).map_err(|e| format!("{ctx}: {e}"))?;
                        if stmt_count != 1 {
                            return Err(
                                format!("{ctx}: expected 1 read stmt, got {stmt_count}").into()
                            );
                        }
                    }
                    "finishFirstRunRead" | "finishFirstRunPromote" | "finishFirstRunReRead" => {
                        let rid = require_pick(state, "rid")?
                            .as_str()
                            .ok_or("rid not string")?;
                        let (outcome, mutated) = driver
                            .step_batch(rid, Fault::None)
                            .map_err(|e| format!("{ctx}: {e}"))?;
                        if mutated != expected_mut {
                            return Err(format!(
                                "{ctx}: mutated mismatch actual={mutated} expected={expected_mut}"
                            )
                            .into());
                        }
                        if resp_tag == "RespNone" {
                            if !matches!(outcome, StepOutcome::Parked { .. }) {
                                return Err(
                                    format!("{ctx}: expected request to remain parked").into()
                                );
                            }
                        } else {
                            let StepOutcome::Done(resp) = outcome else {
                                return Err(format!(
                                    "{ctx}: expected request to finish with {resp_tag}"
                                )
                                .into());
                            };
                            assert_response_matches(&resp, expected_resp)
                                .map_err(|e| format!("{ctx}: {e}"))?;
                            assert_secret_not_leaked(&resp, secret_for_name(active_secret)?)
                                .map_err(|e| format!("{ctx}: {e}"))?;
                            if resp.status == 201 {
                                driver.promotion_count += 1;
                            }
                        }
                    }
                    "failFirstRunStep" => {
                        let rid = require_pick(state, "rid")?
                            .as_str()
                            .ok_or("rid not string")?;
                        let fault = fault_from_itf(require_pick(state, "fault")?)?;
                        let (outcome, mutated) = driver
                            .step_batch(rid, fault)
                            .map_err(|e| format!("{ctx}: {e}"))?;
                        if mutated {
                            return Err(format!("{ctx}: faulted step mutated DB").into());
                        }
                        let StepOutcome::Done(resp) = outcome else {
                            return Err(format!("{ctx}: expected faulted step to finish").into());
                        };
                        assert_response_matches(&resp, expected_resp)
                            .map_err(|e| format!("{ctx}: {e}"))?;
                        assert_secret_not_leaked(&resp, secret_for_name(active_secret)?)
                            .map_err(|e| format!("{ctx}: {e}"))?;
                    }
                    "nonPostMethodRefused" => {
                        let method = method_from_itf(require_pick(state, "method")?)?;
                        let resp = driver
                            .send_non_post(method)
                            .map_err(|e| format!("{ctx}: {e}"))?;
                        assert_response_matches(&resp, expected_resp)
                            .map_err(|e| format!("{ctx}: {e}"))?;
                        assert_secret_not_leaked(&resp, secret_for_name(active_secret)?)
                            .map_err(|e| format!("{ctx}: {e}"))?;
                    }
                    "setSecretConfig" => {
                        active_secret = secret_key_from_itf(require_pick(state, "nextSec")?)?;
                        env.set_secret(secret_for_name(active_secret)?);
                    }
                    "seedOtherInvitation" => driver.seed_other_invitation()?,
                    "redeemPromotedFirstRunInvitation" => {
                        driver
                            .redeem_first_run_invitation()
                            .map_err(|e| format!("{ctx}: {e}"))?;
                    }
                    "registerUserFromOtherInvitation" => {
                        driver
                            .register_user_from_other_invitation()
                            .map_err(|e| format!("{ctx}: {e}"))?;
                    }
                    "sweepInvitationsAfterSetup" => driver.sweep_invitations()?,
                    "wipeDatabase" => driver.wipe()?,
                    other => return Err(format!("{ctx}: unhandled action {other}").into()),
                }

                if driver.promotion_count != expected_promos {
                    return Err(format!(
                        "{ctx}: promotionCount mismatch actual={} expected={expected_promos}",
                        driver.promotion_count
                    )
                    .into());
                }
                assert_db_matches(&driver.observed_db()?, expected_db)
                    .map_err(|e| format!("{ctx}: {e}"))?;
            }
        }

        // Verify all major actions and responses actually ran (no silent 0-hit regression).
        for required_action in [
            "startFirstRun",
            "finishFirstRunRead",
            "finishFirstRunPromote",
            "finishFirstRunReRead",
            "failFirstRunStep",
            "setSecretConfig",
            "seedOtherInvitation",
            "redeemPromotedFirstRunInvitation",
            "registerUserFromOtherInvitation",
            "sweepInvitationsAfterSetup",
            "wipeDatabase",
        ] {
            if !action_counts.contains_key(required_action) {
                return Err(format!("missing coverage for action {required_action}").into());
            }
        }
        for required_resp in [
            "RespCreated",
            "RespOk",
            "RespMisconfigured",
            "RespConflict:ConflictAccepted",
            "RespConflict:ConflictBlocked",
            "RespStoreError:ErrCheckFailed",
            "RespStoreError:ErrInternalRedacted",
        ] {
            if !seen_responses.contains(required_resp) {
                return Err(format!("missing coverage for response {required_resp}").into());
            }
        }

        eprintln!(
            "replayed {} traces (seed={seed_str}) action_counts={action_counts:?}",
            trace_count
        );
        Ok(())
    })();

    result
}
