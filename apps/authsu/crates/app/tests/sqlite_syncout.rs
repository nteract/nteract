//! Integration tests for the generic outbox producer and concrete profile-sync
//! dispatcher against the real `migrations/0001_schema.sql` SQLite schema.

mod common;

use std::cell::{Cell, RefCell};
use std::collections::HashMap;

use authsu_app::outbox::{
    DispatchTask, NotifySink, PassLimits, PassStats, PortFuture, QueueProducer, TaskCollector,
};
use authsu_app::store::{Store, SubjectKind};
use authsu_app::syncout::{
    new_profile_dispatcher, run_sync_task, JwsSignError, JwsSigner, PreparedJwsKey, ProfileSubject,
    SyncLogCollector, CODE_SYNC_FAILED, SYNC_EVENT_TYPE, SYNC_EVENT_VERSION,
};
use authsu_app::{handle_scheduled, outbox::EventDispatcher};
use authsu_input::{SECRET_OAUTH_SIGNING_KEY, VAR_API_ORIGIN};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use common::{block_on, open_schema_db, table_count, MapEnv, SqliteExec, TestResult, TEST_NOW};
use serde_json::Value;

const USER_ID: &str = "01930000-0000-7000-8000-000000000010";
const ORG_ID: &str = "01930000-0000-7000-8000-000000000020";
const AGENT_ID: &str = "01930000-0000-7000-8000-000000000030";

struct FakeSigner {
    prepares: Cell<usize>,
    fail_prepare: Option<String>,
}

impl FakeSigner {
    fn ok() -> Self {
        Self {
            prepares: Cell::new(0),
            fail_prepare: None,
        }
    }
}

struct FakePreparedKey;

impl PreparedJwsKey for FakePreparedKey {
    fn sign_rs256(&self, claims_json: &str) -> Result<String, JwsSignError> {
        let header = URL_SAFE_NO_PAD.encode(r#"{"alg":"RS256","kid":"test-kid","typ":"JWT"}"#);
        let payload = URL_SAFE_NO_PAD.encode(claims_json);
        Ok(format!("{header}.{payload}.sig"))
    }
}

impl JwsSigner for FakeSigner {
    type Key<'a>
        = FakePreparedKey
    where
        Self: 'a;

    fn prepare_pkcs8_rsa(&self, _pkcs8_der: &[u8]) -> Result<Self::Key<'_>, JwsSignError> {
        self.prepares.set(self.prepares.get() + 1);
        if let Some(err) = &self.fail_prepare {
            return Err(JwsSignError(err.clone()));
        }
        Ok(FakePreparedKey)
    }
}

struct RecordingQueue {
    sent: RefCell<Vec<String>>,
    fail_all: Cell<bool>,
}

impl RecordingQueue {
    fn new() -> Self {
        Self {
            sent: RefCell::new(Vec::new()),
            fail_all: Cell::new(false),
        }
    }
}

impl QueueProducer for &RecordingQueue {
    type Error = String;

    fn send<'a>(&'a self, body: &'a str) -> PortFuture<'a, Result<(), Self::Error>> {
        let fail = self.fail_all.get();
        if !fail {
            self.sent.borrow_mut().push(body.to_owned());
        }
        Box::pin(async move {
            if fail {
                Err("queue down".to_owned())
            } else {
                Ok(())
            }
        })
    }
}

fn decode_claims(jws: &str) -> Result<Value, Box<dyn std::error::Error>> {
    let parts: Vec<&str> = jws.split('.').collect();
    assert_eq!(parts.len(), 3, "expected 3 compact JWS segments");
    let raw = URL_SAFE_NO_PAD.decode(parts[1])?;
    Ok(serde_json::from_slice(&raw)?)
}

fn env_with(api_origin: &str) -> MapEnv {
    let mut map = HashMap::new();
    map.insert(VAR_API_ORIGIN.to_owned(), api_origin.to_owned());
    let valid_der = [0x30u8, 0x02, 0x01, 0x02];
    map.insert(
        SECRET_OAUTH_SIGNING_KEY.to_owned(),
        URL_SAFE_NO_PAD.encode(valid_der),
    );
    MapEnv(map)
}

fn seed_user_org_agent(conn: &rusqlite::Connection) -> TestResult {
    conn.execute(
        "INSERT INTO orgs (id, kind, name, created_by, created_at) VALUES (?1, 'standard', 'Acme', ?2, ?3)",
        rusqlite::params![ORG_ID, USER_ID, TEST_NOW],
    )?;
    conn.execute(
        "INSERT INTO users (id, user_handle, role, name, email, picture, org_id, org_kind, created_at) \
         VALUES (?1, ?2, 'admin', 'Alice', 'alice@example.com', 'sprite:fox', ?3, 'standard', ?4)",
        rusqlite::params![USER_ID, vec![0x42u8; 32], ORG_ID, TEST_NOW],
    )?;
    conn.execute(
        "INSERT INTO agents (id, user_id, name, picture, scopes, created_at) \
         VALUES (?1, ?2, 'Bot', 'sprite:owl', '[]', ?3)",
        rusqlite::params![AGENT_ID, USER_ID, TEST_NOW],
    )?;
    Ok(())
}

#[test]
fn triggers_populate_profile_pending_and_dispatcher_drains_all_kinds() -> TestResult {
    let conn = open_schema_db()?;
    seed_user_org_agent(&conn)?;
    assert_eq!(table_count(&conn, "profile_pending")?, 3);

    let db = SqliteExec(&conn);
    let queue = RecordingQueue::new();
    let env = env_with("https://auth.susu.dev");
    let signer = FakeSigner::ok();

    let report = block_on(handle_scheduled("*/10 * * * *", &db, &queue, &env, &signer))?;
    assert_eq!(report.sent, 3);
    assert_eq!(report.superseded, 0);
    assert_eq!(report.failed, 0);
    assert!(report.log_events.is_empty());
    assert_eq!(signer.prepares.get(), 1);
    assert_eq!(table_count(&conn, "profile_pending")?, 0);

    let sent = queue.sent.borrow();
    assert_eq!(sent.len(), 3);
    let kinds = [SubjectKind::Org, SubjectKind::User, SubjectKind::Agent];
    let ids = [ORG_ID, USER_ID, AGENT_ID];
    for (i, body) in sent.iter().enumerate() {
        let claims = decode_claims(body)?;
        assert_eq!(claims["typ"], SYNC_EVENT_TYPE);
        assert_eq!(claims["v"], SYNC_EVENT_VERSION);
        assert_eq!(claims["iss"], "https://auth.susu.dev");
        assert_eq!(claims["aud"], "https://app.susu.dev");
        assert_eq!(claims["kind"], kinds[i].as_str());
        assert_eq!(claims["id"], ids[i]);
        let obj = claims.as_object().ok_or("claims must be JSON object")?;
        assert_eq!(obj.len(), 6, "no extra claims allowed: {obj:?}");
    }
    Ok(())
}

#[test]
fn stale_clear_against_real_sqlite_preserves_newer_trigger_marker() -> TestResult {
    let conn = open_schema_db()?;
    seed_user_org_agent(&conn)?;

    let db = SqliteExec(&conn);
    let store = Store::new(&db);

    let before =
        block_on(store.profile_pending("user", USER_ID))??.ok_or("expected pending user marker")?;
    assert!(before.marker >= 1);

    // Update user name; SQLite trigger replaces the marker with a strictly larger seq.
    conn.execute(
        "UPDATE users SET name = 'Alice Updated' WHERE id = ?1",
        rusqlite::params![USER_ID],
    )?;
    let after = block_on(store.profile_pending("user", USER_ID))??
        .ok_or("expected updated pending user marker")?;
    assert!(after.marker > before.marker);

    // Stale ack for the earlier marker must return false and preserve the newer marker.
    let cleared_stale = block_on(store.ack_profile("user", USER_ID, before.marker))??;
    assert!(!cleared_stale);
    let still_there = block_on(store.profile_pending("user", USER_ID))??
        .ok_or("newer marker must survive stale ack")?;
    assert_eq!(still_there.marker, after.marker);

    // Ack for the exact newer marker removes it.
    let cleared_fresh = block_on(store.ack_profile("user", USER_ID, after.marker))??;
    assert!(cleared_fresh);
    assert_eq!(block_on(store.profile_pending("user", USER_ID))??, None);
    Ok(())
}

#[test]
fn queue_outage_leaves_markers_pending_until_recovery() -> TestResult {
    let conn = open_schema_db()?;
    seed_user_org_agent(&conn)?;

    let db = SqliteExec(&conn);
    let queue = RecordingQueue::new();
    queue.fail_all.set(true);
    let env = env_with("http://localhost:8787");
    let signer = FakeSigner::ok();

    let failed = block_on(handle_scheduled("*/10 * * * *", &db, &queue, &env, &signer))?;
    assert_eq!(failed.sent, 0);
    assert_eq!(failed.failed, 3);
    assert_eq!(failed.log_events.len(), 3);
    assert!(failed.log_events.iter().all(|e| e.code == CODE_SYNC_FAILED));
    assert_eq!(table_count(&conn, "profile_pending")?, 3);

    // Recovery delivers every pending marker with the development audience.
    queue.fail_all.set(false);
    let recovered = block_on(handle_scheduled("*/10 * * * *", &db, &queue, &env, &signer))?;
    assert_eq!(recovered.sent, 3);
    assert_eq!(recovered.failed, 0);
    assert_eq!(table_count(&conn, "profile_pending")?, 0);

    for body in queue.sent.borrow().iter() {
        let claims = decode_claims(body)?;
        assert_eq!(claims["iss"], "http://localhost:8787");
        assert_eq!(claims["aud"], "http://localhost:9894");
    }
    Ok(())
}

#[test]
fn missing_signing_key_leaves_markers_pending_and_logs_sync_failure() -> TestResult {
    let conn = open_schema_db()?;
    seed_user_org_agent(&conn)?;

    let db = SqliteExec(&conn);
    let queue = RecordingQueue::new();
    let mut map = HashMap::new();
    map.insert(
        VAR_API_ORIGIN.to_owned(),
        "https://auth.susu.dev".to_owned(),
    );
    let env = MapEnv(map);
    let signer = FakeSigner::ok();

    let report = block_on(handle_scheduled("*/10 * * * *", &db, &queue, &env, &signer))?;
    assert_eq!(report.sent, 0);
    assert_eq!(report.failed, 3);
    assert_eq!(signer.prepares.get(), 0);
    assert!(queue.sent.borrow().is_empty());
    assert_eq!(table_count(&conn, "profile_pending")?, 3);
    Ok(())
}

#[test]
fn direct_and_drain_task_clears_named_subject_then_drains_rest() -> TestResult {
    let conn = open_schema_db()?;
    seed_user_org_agent(&conn)?;

    let collector = TaskCollector::new();
    collector.notify_and_drain(vec![ProfileSubject::org(ORG_ID)]);
    let tasks = collector.into_tasks();
    assert_eq!(tasks.len(), 1);
    assert!(matches!(tasks[0], DispatchTask::DirectAndDrain { .. }));

    let db = SqliteExec(&conn);
    let queue = RecordingQueue::new();
    let env = env_with("https://auth.susu.dev");
    let signer = FakeSigner::ok();

    let report = block_on(run_sync_task(
        &tasks[0],
        Store::new(&db),
        &queue,
        &env,
        &signer,
    ))?;
    assert_eq!(report.sent, 3);
    assert_eq!(report.failed, 0);
    assert_eq!(table_count(&conn, "profile_pending")?, 0);

    // First message sent must be the direct org subject.
    let first_claims = decode_claims(&queue.sent.borrow()[0])?;
    assert_eq!(first_claims["kind"], "org");
    assert_eq!(first_claims["id"], ORG_ID);
    Ok(())
}

#[test]
fn unknown_cron_returns_failed_report_without_touching_outbox() -> TestResult {
    let conn = open_schema_db()?;
    seed_user_org_agent(&conn)?;

    let db = SqliteExec(&conn);
    let queue = RecordingQueue::new();
    let env = env_with("https://auth.susu.dev");
    let signer = FakeSigner::ok();

    let report = block_on(handle_scheduled("0 0 * * *", &db, &queue, &env, &signer))?;
    assert_eq!(report.sent, 0);
    assert_eq!(report.superseded, 0);
    assert_eq!(report.failed, 1);
    assert_eq!(report.log_events.len(), 1);
    assert_eq!(report.log_events[0].code, authsu_app::CODE_UNKNOWN_CRON);
    assert_eq!(signer.prepares.get(), 0);
    assert!(queue.sent.borrow().is_empty());
    assert_eq!(table_count(&conn, "profile_pending")?, 3);
    Ok(())
}

#[test]
fn non_positive_marker_is_visible_to_both_get_and_drain() -> TestResult {
    let conn = open_schema_db()?;
    conn.execute(
        "INSERT INTO profile_pending (marker, subject_kind, subject_id) VALUES (0, 'user', ?1)",
        rusqlite::params![USER_ID],
    )?;

    let db = SqliteExec(&conn);
    let queue = RecordingQueue::new();
    let env = env_with("https://auth.susu.dev");
    let signer = FakeSigner::ok();
    let logs = SyncLogCollector::new();
    let d = new_profile_dispatcher(Store::new(&db), &queue, &env, &signer, &logs);

    let direct = block_on(d.send(&ProfileSubject::user(USER_ID)))?;
    let drained = block_on(d.drain())?;
    assert_eq!(direct.sent, 0);
    assert_eq!(direct.failed, 1);
    assert_eq!(drained.sent, 0);
    assert_eq!(drained.failed, 1);
    assert_eq!(signer.prepares.get(), 0);
    assert!(queue.sent.borrow().is_empty());
    assert_eq!(table_count(&conn, "profile_pending")?, 1);

    let events = logs.into_events();
    assert_eq!(events.len(), 2);
    assert!(events.iter().all(|e| e.detail.contains("has seq 0")));
    Ok(())
}

#[test]
fn generic_dispatcher_works_on_arbitrary_event_type() -> TestResult {
    struct NoopOutbox;
    impl authsu_app::outbox::Outbox for NoopOutbox {
        type Key = u64;
        type Marker = (u64, &'static str);
        type Error = &'static str;

        fn pending<'a>(
            &'a self,
            _after_seq: Option<i64>,
            _limit: usize,
        ) -> PortFuture<'a, Result<Vec<Self::Marker>, Self::Error>> {
            Box::pin(async { Ok(vec![(1, "custom.event")]) })
        }

        fn get<'a>(
            &'a self,
            _key: &'a Self::Key,
        ) -> PortFuture<'a, Result<Option<Self::Marker>, Self::Error>> {
            Box::pin(async { Ok(Some((1, "custom.event"))) })
        }

        fn clear<'a>(
            &'a self,
            _marker: &'a Self::Marker,
        ) -> PortFuture<'a, Result<bool, Self::Error>> {
            Box::pin(async { Ok(true) })
        }
    }

    struct PlainEncoder;
    struct PlainPrepared;
    impl authsu_app::outbox::PreparedEncoder<(u64, &'static str)> for PlainPrepared {
        type Error = &'static str;
        fn encode(&self, marker: &(u64, &'static str)) -> Result<String, Self::Error> {
            Ok(format!("{}:{}", marker.0, marker.1))
        }
    }
    impl authsu_app::outbox::MessageEncoder<(u64, &'static str)> for PlainEncoder {
        type Error = &'static str;
        type Prepared<'a> = PlainPrepared;
        fn validate(&self, _marker: &(u64, &'static str)) -> Result<(), Self::Error> {
            Ok(())
        }
        fn prepare(&self) -> Result<Self::Prepared<'_>, Self::Error> {
            Ok(PlainPrepared)
        }
    }

    let queue = RecordingQueue::new();
    let d = EventDispatcher::new(
        NoopOutbox,
        &queue,
        PlainEncoder,
        authsu_app::outbox::NoopDispatchLog,
        PassLimits::new(10, 2).ok_or("valid limits")?,
    );
    let stats = block_on(d.drain())?;
    assert_eq!(
        stats,
        PassStats {
            sent: 1,
            superseded: 0,
            failed: 0,
        }
    );
    assert_eq!(queue.sent.borrow().as_slice(), ["1:custom.event"]);

    // Verify new_profile_dispatcher + SyncLogCollector compile and work on empty store.
    let conn = open_schema_db()?;
    let db = SqliteExec(&conn);
    let env = env_with("https://auth.susu.dev");
    let signer = FakeSigner::ok();
    let logs = SyncLogCollector::new();
    let pd = new_profile_dispatcher(Store::new(&db), &queue, &env, &signer, &logs);
    assert_eq!(block_on(pd.drain())?, PassStats::default());
    assert_eq!(signer.prepares.get(), 0);
    Ok(())
}
