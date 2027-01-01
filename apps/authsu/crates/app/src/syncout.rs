//! Profile-change invalidation event producer built on [`crate::outbox`].
//!
//! Matches `internal/syncout` in the Go oracle:
//! - Messages carry strictly `typ`, `v`, `iss`, `aud`, `kind`, and `id` — never
//!   the outbox marker sequence number, timestamps, or subject state.
//! - Payloads are compact RS256 JWS tokens signed with `OAUTH_SIGNING_KEY`.
//! - `API_ORIGIN` determines `iss` and selects `aud` (`http://localhost:9894`
//!   for local development, `https://app.susu.dev` otherwise).
//! - Both `API_ORIGIN` and `OAUTH_SIGNING_KEY` are loaded lazily at most once
//!   per pass and only after a marker passes validation.

use std::cell::RefCell;
use std::fmt;

use authsu_input::{app_audience, load_signing_key_der, Env, Origin, VAR_API_ORIGIN};
use authsu_store::{PendingProfile, Store, StoreError, SubjectKind};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::outbox::{
    DispatchError, DispatchLog, DispatchTask, EventDispatcher, MessageEncoder, Outbox, PassLimits,
    PassStats, PortFuture, PreparedEncoder, QueueProducer,
};

/// `"typ"` claim separating invalidation messages from ID tokens and other JWTs.
pub const SYNC_EVENT_TYPE: &str = "authsu.change";

/// `"v"` schema version claim of every profile invalidation message.
pub const SYNC_EVENT_VERSION: i64 = 2;

/// Maximum pending markers examined per scheduled drain pass.
///
/// Each marker takes two subrequests (queue send + conditional D1 ack) plus one
/// initial pending query. `400` stays comfortably under the Cloudflare Workers
/// Paid 1,000-subrequest limit (`1 + 2 * 400 = 801`).
pub const SYNC_BATCH: usize = 400;

/// Consecutive I/O failures that stop a drain pass before the next marker.
pub const SYNC_MAX_IO_FAILURES: usize = 3;

/// Log code emitted when a profile synchronization step fails.
pub const CODE_SYNC_FAILED: &str = "profile_sync_failed";

/// Validated limits for the profile-sync dispatcher (`batch = 100`, `max_io_failures = 3`).
#[allow(clippy::panic)]
pub const SYNC_LIMITS: PassLimits = match PassLimits::new(SYNC_BATCH, SYNC_MAX_IO_FAILURES) {
    Some(limits) => limits,
    None => panic!("SYNC_BATCH and SYNC_MAX_IO_FAILURES must be positive"),
};

/// Logical subject key for `profile_pending` notifications.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ProfileSubject {
    /// Subject kind (`"user"`, `"agent"`, or `"org"`).
    pub kind: SubjectKind,
    /// Subject ID.
    pub id: String,
}

impl ProfileSubject {
    /// Construct a user subject key.
    #[must_use]
    pub fn user(id: impl Into<String>) -> Self {
        Self {
            kind: SubjectKind::User,
            id: id.into(),
        }
    }

    /// Construct an agent subject key.
    #[must_use]
    pub fn agent(id: impl Into<String>) -> Self {
        Self {
            kind: SubjectKind::Agent,
            id: id.into(),
        }
    }

    /// Construct an organization or sandbox subject key.
    #[must_use]
    pub fn org(id: impl Into<String>) -> Self {
        Self {
            kind: SubjectKind::Org,
            id: id.into(),
        }
    }
}

/// Post-response background dispatch task for profile-change events.
pub type SyncTask = DispatchTask<ProfileSubject>;

/// Wire claim set of a signed profile-change invalidation message.
///
/// Field order matches `internal/syncout/testdata/messages.json` byte for byte.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ProfileChangeMessage<'a> {
    /// Always [`SYNC_EVENT_TYPE`].
    pub typ: &'static str,
    /// Always [`SYNC_EVENT_VERSION`].
    pub v: i64,
    /// Canonical issuer origin (`API_ORIGIN`).
    pub iss: &'a str,
    /// Intended application audience (`app_audience(API_ORIGIN)`).
    pub aud: &'a str,
    /// Subject kind literal (`"user"`, `"agent"`, or `"org"`).
    pub kind: &'a str,
    /// Subject ID.
    pub id: &'a str,
}

/// Failure returned by a [`JwsSigner`] or [`PreparedJwsKey`] port.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("jws sign error: {0}")]
pub struct JwsSignError(pub String);

/// RSA signing key already validated and parsed for one pass.
pub trait PreparedJwsKey {
    /// Sign `claims_json` (a JSON object string) as a compact deterministic
    /// RS256 JWS token with header `{"alg":"RS256","kid":"<kid>","typ":"JWT"}`.
    fn sign_rs256(&self, claims_json: &str) -> Result<String, JwsSignError>;
}

/// Platform port for parsing a PKCS#8 DER RSA private key and signing RS256 JWS.
///
/// In WASM (`workerd`), implemented over `node:crypto` (`createPrivateKey`,
/// `createHash`, `createSign`) so no heavy RSA crate enters the WASM bundle.
pub trait JwsSigner {
    /// Prepared key handle reused across all messages in one pass.
    type Key<'a>: PreparedJwsKey
    where
        Self: 'a;

    /// Validate RSA key shape (2048..=4096 bits, exponent 65537), compute its
    /// `kid`, and prepare a reusable signing handle for one pass.
    fn prepare_pkcs8_rsa(&self, pkcs8_der: &[u8]) -> Result<Self::Key<'_>, JwsSignError>;
}

/// Adapter exposing `profile_pending` through the generic [`Outbox`] port.
#[derive(Clone, Copy)]
pub struct ProfileOutbox<'a> {
    store: Store<'a>,
}

impl<'a> ProfileOutbox<'a> {
    /// Wrap a [`Store`].
    #[must_use]
    pub const fn new(store: Store<'a>) -> Self {
        Self { store }
    }
}

impl Outbox for ProfileOutbox<'_> {
    type Key = ProfileSubject;
    type Marker = PendingProfile;
    type Error = StoreError;

    fn pending<'a>(
        &'a self,
        after_seq: Option<i64>,
        limit: usize,
    ) -> PortFuture<'a, Result<Vec<Self::Marker>, Self::Error>> {
        Box::pin(async move { self.store.pending_profiles(after_seq, limit).await })
    }

    fn get<'a>(
        &'a self,
        key: &'a Self::Key,
    ) -> PortFuture<'a, Result<Option<Self::Marker>, Self::Error>> {
        Box::pin(async move { self.store.profile_pending(key.kind.as_str(), &key.id).await })
    }

    fn clear<'a>(&'a self, marker: &'a Self::Marker) -> PortFuture<'a, Result<bool, Self::Error>> {
        Box::pin(async move {
            self.store
                .ack_profile(&marker.kind, &marker.id, marker.marker)
                .await
        })
    }
}

/// Errors emitted while validating, preparing, or encoding a profile event.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum ProfileEncodeError {
    /// Stored marker failed subject/ID/sequence validation (`ErrMarker`).
    #[error("syncout: marker is not a valid subject: {0}")]
    InvalidMarker(String),
    /// `API_ORIGIN` is missing or invalid.
    #[error("syncout: resolve issuer and audience: {0}")]
    IssuerAudience(String),
    /// `OAUTH_SIGNING_KEY` is missing, malformed, or refused by the signer.
    #[error("syncout: load signer: {0}")]
    Signer(String),
    /// Claim serialization or RS256 signing failed.
    #[error("syncout: sign {kind} {id}: {cause}")]
    Sign {
        /// Subject kind.
        kind: String,
        /// Subject ID.
        id: String,
        /// Underlying failure message.
        cause: String,
    },
}

/// Pass-scoped encoder already holding the resolved issuer/audience and parsed
/// RS256 signing key.
pub struct PreparedProfileEncoder<K> {
    issuer: String,
    audience: &'static str,
    key: K,
}

impl<K: PreparedJwsKey> PreparedEncoder<PendingProfile> for PreparedProfileEncoder<K> {
    type Error = ProfileEncodeError;

    fn encode(&self, marker: &PendingProfile) -> Result<String, Self::Error> {
        let message = ProfileChangeMessage {
            typ: SYNC_EVENT_TYPE,
            v: SYNC_EVENT_VERSION,
            iss: &self.issuer,
            aud: self.audience,
            kind: &marker.kind,
            id: &marker.id,
        };
        let claims_json =
            serde_json::to_string(&message).map_err(|err| ProfileEncodeError::Sign {
                kind: marker.kind.clone(),
                id: marker.id.clone(),
                cause: err.to_string(),
            })?;
        self.key
            .sign_rs256(&claims_json)
            .map_err(|err| ProfileEncodeError::Sign {
                kind: marker.kind.clone(),
                id: marker.id.clone(),
                cause: err.0,
            })
    }
}

/// Lazy [`MessageEncoder`] for `profile_pending` invalidation events.
pub struct ProfileEncoder<'a, S> {
    env: &'a dyn Env,
    signer: &'a S,
}

impl<'a, S> ProfileEncoder<'a, S> {
    /// Construct a profile encoder reading config lazily from `env` and signing
    /// through `signer`.
    #[must_use]
    pub const fn new(env: &'a dyn Env, signer: &'a S) -> Self {
        Self { env, signer }
    }
}

impl<S: JwsSigner> MessageEncoder<PendingProfile> for ProfileEncoder<'_, S> {
    type Error = ProfileEncodeError;
    type Prepared<'a>
        = PreparedProfileEncoder<S::Key<'a>>
    where
        Self: 'a;

    fn validate(&self, marker: &PendingProfile) -> Result<(), Self::Error> {
        if SubjectKind::parse(&marker.kind).is_none() {
            return Err(ProfileEncodeError::InvalidMarker(format!(
                "kind {:?}",
                marker.kind
            )));
        }
        if marker.id.is_empty() {
            return Err(ProfileEncodeError::InvalidMarker(format!(
                "{} has no id",
                marker.kind
            )));
        }
        if marker.marker < 1 {
            return Err(ProfileEncodeError::InvalidMarker(format!(
                "{} {} has seq {}",
                marker.kind, marker.id, marker.marker
            )));
        }
        Ok(())
    }

    fn prepare(&self) -> Result<Self::Prepared<'_>, Self::Error> {
        let raw_api = self
            .env
            .get(VAR_API_ORIGIN)
            .ok_or_else(|| ProfileEncodeError::IssuerAudience("API_ORIGIN is unset".to_owned()))?;
        let api = Origin::parse(&raw_api)
            .map_err(|err| ProfileEncodeError::IssuerAudience(err.to_string()))?;
        let audience = app_audience(&api);
        let der = load_signing_key_der(self.env)
            .map_err(|err| ProfileEncodeError::Signer(err.to_string()))?;
        let key = self
            .signer
            .prepare_pkcs8_rsa(&der)
            .map_err(|err| ProfileEncodeError::Signer(err.0))?;
        Ok(PreparedProfileEncoder {
            issuer: api.as_str().to_owned(),
            audience,
            key,
        })
    }
}

/// Concrete [`EventDispatcher`] specialized for `profile_pending`.
pub type ProfileDispatcher<'a, Q, S, L> =
    EventDispatcher<ProfileOutbox<'a>, Q, ProfileEncoder<'a, S>, L>;

/// Build a profile-sync dispatcher configured with [`SYNC_LIMITS`].
#[must_use]
pub const fn new_profile_dispatcher<'a, Q, S, L>(
    store: Store<'a>,
    queue: Q,
    env: &'a dyn Env,
    signer: &'a S,
    log: L,
) -> ProfileDispatcher<'a, Q, S, L>
where
    Q: QueueProducer,
    S: JwsSigner,
    L: DispatchLog,
{
    EventDispatcher::new(
        ProfileOutbox::new(store),
        queue,
        ProfileEncoder::new(env, signer),
        log,
        SYNC_LIMITS,
    )
}

/// Structured operational log entry produced during dispatch or scheduled drain.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncLogEvent {
    /// Stable log code (always [`CODE_SYNC_FAILED`] for sync failures).
    pub code: String,
    /// Full diagnostic detail (never sent to HTTP clients).
    pub detail: String,
}

/// [`DispatchLog`] that records absorbed sync errors as [`SyncLogEvent`]s.
#[derive(Debug, Default)]
pub struct SyncLogCollector(RefCell<Vec<SyncLogEvent>>);

impl SyncLogCollector {
    /// Create an empty collector.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Consume and return collected log events.
    #[must_use]
    pub fn into_events(self) -> Vec<SyncLogEvent> {
        self.0.into_inner()
    }
}

impl DispatchLog for &SyncLogCollector {
    fn record(&self, error: &DispatchError) {
        self.0.borrow_mut().push(SyncLogEvent {
            code: CODE_SYNC_FAILED.to_owned(),
            detail: format!("profile synchronization failed: {error}"),
        });
    }
}

/// Outcome returned by executing a [`SyncTask`] or scheduled drain pass.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DispatchReport {
    /// Markers accepted by the queue and cleared.
    pub sent: usize,
    /// Markers accepted by the queue whose marker had already been cleared or replaced.
    pub superseded: usize,
    /// Markers or outbox reads that failed (left pending for retry).
    pub failed: usize,
    /// Structured error logs emitted during the pass.
    pub log_events: Vec<SyncLogEvent>,
}

impl DispatchReport {
    /// Assemble a report from pass counters and collected logs.
    #[must_use]
    pub fn new(stats: PassStats, log_events: Vec<SyncLogEvent>) -> Self {
        Self {
            sent: stats.sent,
            superseded: stats.superseded,
            failed: stats.failed,
            log_events,
        }
    }
}

impl fmt::Display for DispatchReport {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "sent={} superseded={} failed={}",
            self.sent, self.superseded, self.failed
        )
    }
}

/// Run a serialized [`SyncTask`] against the profile-sync dispatcher.
pub async fn run_sync_task<Q, S>(
    task: &SyncTask,
    store: Store<'_>,
    queue: Q,
    env: &dyn Env,
    signer: &S,
) -> DispatchReport
where
    Q: QueueProducer,
    S: JwsSigner,
{
    let logs = SyncLogCollector::new();
    let dispatcher = new_profile_dispatcher(store, queue, env, signer, &logs);
    let stats = dispatcher.run_task(task).await;
    DispatchReport::new(stats, logs.into_events())
}

#[cfg(test)]
mod tests {
    use std::cell::{Cell, RefCell};
    use std::collections::HashMap;
    use std::future::Future;
    use std::task::{Context, Poll, Waker};

    use authsu_input::{Env, SECRET_OAUTH_SIGNING_KEY, VAR_API_ORIGIN};
    use authsu_store::{
        BatchExec, BatchExecError, BatchFuture, BatchResult, SqlValue, Statement, Store,
        SubjectKind,
    };
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine as _;

    use super::{
        new_profile_dispatcher, JwsSignError, JwsSigner, PreparedJwsKey, ProfileChangeMessage,
        ProfileSubject, SyncLogCollector, SYNC_BATCH, SYNC_EVENT_TYPE, SYNC_EVENT_VERSION,
        SYNC_MAX_IO_FAILURES,
    };
    use crate::outbox::{PassStats, PortFuture, QueueProducer};

    fn block_on<F: Future>(fut: F) -> Result<F::Output, &'static str> {
        let mut cx = Context::from_waker(Waker::noop());
        let mut pinned = Box::pin(fut);
        match pinned.as_mut().poll(&mut cx) {
            Poll::Ready(out) => Ok(out),
            Poll::Pending => Err("unexpected Poll::Pending"),
        }
    }

    struct MapEnv(HashMap<String, String>);

    impl Env for MapEnv {
        fn get(&self, name: &str) -> Option<String> {
            self.0.get(name).cloned()
        }
    }

    struct FakeSigner {
        prepares: Cell<usize>,
    }

    struct FakePreparedKey;

    impl PreparedJwsKey for FakePreparedKey {
        fn sign_rs256(&self, claims_json: &str) -> Result<String, JwsSignError> {
            Ok(format!("fake.jws.{claims_json}"))
        }
    }

    impl JwsSigner for FakeSigner {
        type Key<'a>
            = FakePreparedKey
        where
            Self: 'a;

        fn prepare_pkcs8_rsa(&self, _pkcs8_der: &[u8]) -> Result<Self::Key<'_>, JwsSignError> {
            self.prepares.set(self.prepares.get() + 1);
            Ok(FakePreparedKey)
        }
    }

    struct RecordingQueue(RefCell<Vec<String>>);

    impl QueueProducer for &RecordingQueue {
        type Error = String;

        fn send<'a>(&'a self, body: &'a str) -> PortFuture<'a, Result<(), Self::Error>> {
            self.0.borrow_mut().push(body.to_owned());
            Box::pin(async { Ok(()) })
        }
    }

    struct ScriptedDb {
        responses: RefCell<Vec<Result<Vec<BatchResult>, BatchExecError>>>,
        queries: RefCell<Vec<String>>,
    }

    impl BatchExec for ScriptedDb {
        fn exec<'a>(&'a self, statements: &'a [Statement]) -> BatchFuture<'a> {
            for s in statements {
                self.queries.borrow_mut().push(s.query.to_string());
            }
            let next = self.responses.borrow_mut().remove(0);
            Box::pin(async move { next })
        }
    }

    fn full_env(api_origin: &str) -> MapEnv {
        let mut map = HashMap::new();
        map.insert(VAR_API_ORIGIN.to_owned(), api_origin.to_owned());
        let dummy_der = [0x30u8, 0x02, 0x01, 0x02];
        map.insert(
            SECRET_OAUTH_SIGNING_KEY.to_owned(),
            URL_SAFE_NO_PAD.encode(dummy_der),
        );
        MapEnv(map)
    }

    #[test]
    fn wire_message_contains_strictly_contract_fields() -> Result<(), serde_json::Error> {
        let msg = ProfileChangeMessage {
            typ: SYNC_EVENT_TYPE,
            v: SYNC_EVENT_VERSION,
            iss: "https://auth.susu.dev",
            aud: "https://app.susu.dev",
            kind: SubjectKind::User.as_str(),
            id: "11111111-1111-4111-8111-111111111111",
        };
        assert_eq!(
            serde_json::to_string(&msg)?,
            r#"{"typ":"authsu.change","v":2,"iss":"https://auth.susu.dev","aud":"https://app.susu.dev","kind":"user","id":"11111111-1111-4111-8111-111111111111"}"#
        );
        Ok(())
    }

    #[test]
    fn dispatcher_sends_exact_claims_and_selects_audience() -> Result<(), &'static str> {
        let db = ScriptedDb {
            responses: RefCell::new(vec![
                Ok(vec![BatchResult {
                    changes: 0,
                    rows: vec![vec![
                        SqlValue::Integer(424_242),
                        SqlValue::Text("org".to_owned()),
                        SqlValue::Text("22222222-2222-4222-8222-222222222222".to_owned()),
                    ]],
                }]),
                Ok(vec![BatchResult {
                    changes: 1,
                    rows: vec![],
                }]),
            ]),
            queries: RefCell::new(Vec::new()),
        };
        let queue = RecordingQueue(RefCell::new(Vec::new()));
        let env = full_env("http://localhost:8787");
        let signer = FakeSigner {
            prepares: Cell::new(0),
        };
        let logs = SyncLogCollector::new();
        let d = new_profile_dispatcher(Store::new(&db), &queue, &env, &signer, &logs);

        assert_eq!(d.limits().batch(), SYNC_BATCH);
        assert_eq!(d.limits().max_io_failures(), SYNC_MAX_IO_FAILURES);

        let stats = block_on(d.send(&ProfileSubject::org("22222222-2222-4222-8222-222222222222")))?;
        assert_eq!(
            stats,
            PassStats {
                sent: 1,
                superseded: 0,
                failed: 0,
            }
        );
        assert_eq!(signer.prepares.get(), 1);
        let sent = queue.0.borrow();
        assert_eq!(sent.len(), 1);
        assert!(!sent[0].contains("424242"), "marker seq must never be sent");
        assert!(sent[0].contains(r#""iss":"http://localhost:8787""#));
        assert!(sent[0].contains(r#""aud":"http://localhost:9894""#));
        assert!(sent[0].contains(r#""typ":"authsu.change""#));
        assert!(sent[0].contains(r#""v":2"#));
        assert!(logs.into_events().is_empty());
        Ok(())
    }

    #[test]
    fn bad_marker_is_skipped_without_loading_signer_when_alone() -> Result<(), &'static str> {
        let db = ScriptedDb {
            responses: RefCell::new(vec![Ok(vec![BatchResult {
                changes: 0,
                rows: vec![vec![
                    SqlValue::Integer(1),
                    SqlValue::Text("robot".to_owned()),
                    SqlValue::Text("bad-id".to_owned()),
                ]],
            }])]),
            queries: RefCell::new(Vec::new()),
        };
        let queue = RecordingQueue(RefCell::new(Vec::new()));
        let env = MapEnv(HashMap::new());
        let signer = FakeSigner {
            prepares: Cell::new(0),
        };
        let logs = SyncLogCollector::new();
        let d = new_profile_dispatcher(Store::new(&db), &queue, &env, &signer, &logs);

        let stats = block_on(d.drain())?;
        assert_eq!(
            stats,
            PassStats {
                sent: 0,
                superseded: 0,
                failed: 1,
            }
        );
        assert_eq!(signer.prepares.get(), 0);
        assert!(queue.0.borrow().is_empty());
        let events = logs.into_events();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].code, "profile_sync_failed");
        Ok(())
    }
}
