//! Generic transactional-outbox queue producer.
//!
//! Decouples the durable delivery protocol from any specific event schema,
//! storage table, signing algorithm, or queue transport:
//!
//! 1. Read pending marker(s) from an [`Outbox`].
//! 2. Validate each marker via [`MessageEncoder::validate`] *before* loading
//!    expensive pass resources (keys, config). Invalid markers stay pending,
//!    are logged, and never trip the consecutive I/O failure circuit breaker.
//! 3. Lazily call [`MessageEncoder::prepare`] at most once per pass.
//! 4. Encode the marker via [`PreparedEncoder::encode`].
//! 5. Deliver the opaque payload to [`QueueProducer::send`].
//! 6. Conditionally clear the exact marker read in step 1 via [`Outbox::clear`].
//!    A `false` result means a concurrent change superseded the marker or a
//!    rival sender already cleared it — both prove the queue accepted a
//!    message, so the failure streak resets to zero.
//!
//! State transitions and circuit-breaking delegate to `authsu_policy::outbox`.

use std::cell::RefCell;
use std::fmt;
use std::future::Future;
use std::pin::Pin;

pub use authsu_policy::outbox::{DeliveryOutcome, DrainGate, PassLimits, PassState, PassStats};

/// Boxed future returned by async outbox and queue ports (matches `BatchFuture`
/// and `BodyFuture` across this workspace).
pub type PortFuture<'a, T> = Pin<Box<dyn Future<Output = T> + 'a>>;

/// Durable outbox persistence port for at-least-once event delivery.
///
/// Every method must execute as a single atomic operation. [`Outbox::clear`]
/// must delete only the exact marker revision/sequence previously read so a
/// concurrent write that replaced the marker stays pending (ABA-safe).
pub trait Outbox {
    /// Logical subject identifier used for direct single-item lookups.
    type Key;
    /// Pending outbox row carrying the key and a monotonic, non-reused sequence.
    type Marker;
    /// Storage error type (formatted into logs, never sent to clients).
    type Error: fmt::Display;

    /// Return up to `limit` pending markers ordered oldest first, starting
    /// strictly after `after_seq` when provided (or from the beginning when `None`).
    fn pending<'a>(
        &'a self,
        after_seq: Option<i64>,
        limit: usize,
    ) -> PortFuture<'a, Result<Vec<Self::Marker>, Self::Error>>;

    /// Return the currently pending marker for `key`, if any.
    fn get<'a>(
        &'a self,
        key: &'a Self::Key,
    ) -> PortFuture<'a, Result<Option<Self::Marker>, Self::Error>>;

    /// Conditionally remove `marker` if it is still the exact pending row.
    ///
    /// Returns `Ok(true)` if removed, or `Ok(false)` if it was already cleared
    /// or superseded by a newer marker.
    fn clear<'a>(&'a self, marker: &'a Self::Marker) -> PortFuture<'a, Result<bool, Self::Error>>;
}

/// Durable queue producer port (e.g. Cloudflare Queues `env.SYNC_QUEUE.send`).
///
/// Implementations must return `Ok(())` only after the queue has accepted the
/// message.
pub trait QueueProducer {
    /// Transport error type (formatted into logs).
    type Error: fmt::Display;

    /// Send one encoded message body to the queue.
    fn send<'a>(&'a self, body: &'a str) -> PortFuture<'a, Result<(), Self::Error>>;
}

/// Encoder already prepared with pass-scoped resources (such as a parsed
/// signing key and resolved issuer/audience).
pub trait PreparedEncoder<M> {
    /// Encoding or signing error type.
    type Error: fmt::Display;

    /// Serialize and optionally sign one validated marker into its wire body.
    fn encode(&self, marker: &M) -> Result<String, Self::Error>;
}

/// Factory for a pass-scoped [`PreparedEncoder`].
///
/// [`MessageEncoder::prepare`] is invoked lazily at most once per pass and
/// only after at least one marker passes [`MessageEncoder::validate`].
pub trait MessageEncoder<M> {
    /// Validation, preparation, or encoding error type.
    type Error: fmt::Display;

    /// Prepared per-pass encoder instance.
    type Prepared<'a>: PreparedEncoder<M, Error = Self::Error>
    where
        Self: 'a;

    /// Validate a stored marker before preparing pass resources or sending.
    ///
    /// Returning `Err` classifies the failure as [`DispatchErrorKind::InvalidMarker`]:
    /// the marker stays pending, is logged, and does not increment the
    /// consecutive I/O failure counter.
    fn validate(&self, marker: &M) -> Result<(), Self::Error>;

    /// Load pass-scoped resources once for the current pass.
    fn prepare(&self) -> Result<Self::Prepared<'_>, Self::Error>;
}

/// Category of failure absorbed by [`EventDispatcher`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DispatchErrorKind {
    /// Failed to list pending markers from the outbox.
    ReadPending,
    /// Failed to read a single subject's marker from the outbox.
    ReadMarker,
    /// Stored marker failed domain validation (data defect, not outage).
    InvalidMarker,
    /// Failed to prepare pass-scoped encoder resources (config or signing key).
    Prepare,
    /// Failed to encode or sign a validated marker.
    Encode,
    /// Queue rejected or failed to accept a message.
    QueueSend,
    /// Queue accepted the message, but conditional outbox clear failed.
    Clear,
}

impl DispatchErrorKind {
    /// Map this failure category to the pure state-machine outcome.
    #[must_use]
    pub const fn delivery_outcome(self) -> DeliveryOutcome {
        match self {
            Self::InvalidMarker => DeliveryOutcome::InvalidMarker,
            Self::ReadPending
            | Self::ReadMarker
            | Self::Prepare
            | Self::Encode
            | Self::QueueSend
            | Self::Clear => DeliveryOutcome::IoFailure,
        }
    }
}

/// Structured error absorbed and recorded by [`EventDispatcher`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DispatchError {
    /// Failure stage.
    pub kind: DispatchErrorKind,
    /// Internal diagnostic message (never sent to HTTP clients).
    pub detail: String,
}

impl DispatchError {
    /// Construct a new [`DispatchError`].
    #[must_use]
    pub fn new(kind: DispatchErrorKind, detail: impl Into<String>) -> Self {
        Self {
            kind,
            detail: detail.into(),
        }
    }
}

impl fmt::Display for DispatchError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.detail)
    }
}

/// Receiver for failures absorbed by [`EventDispatcher`].
pub trait DispatchLog {
    /// Record a non-fatal dispatch error for observability.
    fn record(&self, error: &DispatchError);
}

/// A no-op [`DispatchLog`] useful in tests that inspect returned [`PassStats`].
#[derive(Debug, Default, Clone, Copy)]
pub struct NoopDispatchLog;

impl DispatchLog for NoopDispatchLog {
    fn record(&self, _error: &DispatchError) {}
}

/// A [`DispatchLog`] that collects absorbed errors in memory.
#[derive(Debug, Default)]
pub struct RecordingDispatchLog(RefCell<Vec<DispatchError>>);

impl RecordingDispatchLog {
    /// Construct an empty recorder.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Take all recorded errors.
    #[must_use]
    pub fn take(&self) -> Vec<DispatchError> {
        self.0.borrow_mut().drain(..).collect()
    }
}

impl DispatchLog for RecordingDispatchLog {
    fn record(&self, error: &DispatchError) {
        self.0.borrow_mut().push(error.clone());
    }
}

/// A post-response background task emitted by a write handler for scheduling
/// on the platform's after-response hook (Cloudflare `ctx.waitUntil`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DispatchTask<K> {
    /// Deliver one subject's pending marker directly (`Notify`).
    Direct {
        /// Subject key to read and deliver.
        key: K,
    },
    /// Run one bounded oldest-first drain pass (`NotifyDrain`).
    Drain,
    /// Deliver `keys` directly in order, then run one bounded drain pass
    /// (`NotifyAndDrain`), so direct markers are cleared before scanning.
    DirectAndDrain {
        /// Subject keys to attempt directly before draining.
        keys: Vec<K>,
    },
}

impl<K> DispatchTask<K> {
    /// Expand keys into independent [`DispatchTask::Direct`] tasks so one
    /// slow or failing subject cannot delay the others.
    pub fn notify(keys: impl IntoIterator<Item = K>) -> impl Iterator<Item = Self> {
        keys.into_iter().map(|key| Self::Direct { key })
    }

    /// Construct a bounded background drain task.
    #[must_use]
    pub const fn notify_drain() -> Self {
        Self::Drain
    }

    /// Construct a sequential direct-then-drain cascade task.
    #[must_use]
    pub const fn notify_and_drain(keys: Vec<K>) -> Self {
        Self::DirectAndDrain { keys }
    }
}

/// Collector for post-response [`DispatchTask`]s emitted during request handling.
pub trait NotifySink<K> {
    /// Record a task to execute after the HTTP response is returned.
    fn emit(&self, task: DispatchTask<K>);

    /// Record one independent direct-send task per key.
    fn notify(&self, keys: impl IntoIterator<Item = K>)
    where
        Self: Sized,
    {
        for task in DispatchTask::notify(keys) {
            self.emit(task);
        }
    }

    /// Record a single independent direct-send task.
    fn notify_one(&self, key: K) {
        self.emit(DispatchTask::Direct { key });
    }

    /// Record a bounded drain task.
    fn notify_drain(&self) {
        self.emit(DispatchTask::notify_drain());
    }

    /// Record a sequential direct-then-drain cascade task.
    fn notify_and_drain(&self, keys: Vec<K>) {
        self.emit(DispatchTask::notify_and_drain(keys));
    }
}

/// Discards all emitted post-response tasks.
#[derive(Debug, Default, Clone, Copy)]
pub struct NoopNotifySink;

impl<K> NotifySink<K> for NoopNotifySink {
    fn emit(&self, _task: DispatchTask<K>) {}
}

/// Buffers post-response tasks emitted during request handling.
#[derive(Debug)]
pub struct TaskCollector<K>(RefCell<Vec<DispatchTask<K>>>);

impl<K> Default for TaskCollector<K> {
    fn default() -> Self {
        Self::new()
    }
}

impl<K> TaskCollector<K> {
    /// Create an empty collector.
    #[must_use]
    pub fn new() -> Self {
        Self(RefCell::new(Vec::new()))
    }

    /// Drain all collected tasks in emission order.
    #[must_use]
    pub fn into_tasks(self) -> Vec<DispatchTask<K>> {
        self.0.into_inner()
    }
}

impl<K> NotifySink<K> for TaskCollector<K> {
    fn emit(&self, task: DispatchTask<K>) {
        self.0.borrow_mut().push(task);
    }
}

/// Generic outbox-to-queue dispatcher.
///
/// Safe to invoke concurrently across any number of workers/tasks: every
/// clear is conditional on the exact marker read earlier.
pub struct EventDispatcher<O, Q, E, L> {
    outbox: O,
    queue: Q,
    encoder: E,
    log: L,
    limits: PassLimits,
}

impl<O, Q, E, L> EventDispatcher<O, Q, E, L>
where
    O: Outbox,
    Q: QueueProducer,
    E: MessageEncoder<O::Marker>,
    L: DispatchLog,
{
    /// Construct a dispatcher with validated batch and circuit-breaker limits.
    #[must_use]
    pub const fn new(outbox: O, queue: Q, encoder: E, log: L, limits: PassLimits) -> Self {
        Self {
            outbox,
            queue,
            encoder,
            log,
            limits,
        }
    }

    /// Configured batch and circuit-breaker limits.
    #[must_use]
    pub const fn limits(&self) -> PassLimits {
        self.limits
    }

    /// Deliver the pending marker for a single subject key, if present.
    ///
    /// Failures are logged and left pending for a later [`Self::drain`] pass.
    pub async fn send(&self, key: &O::Key) -> PassStats {
        let mut pass = Pass::new(self);
        let marker = match self.outbox.get(key).await {
            Ok(Some(marker)) => marker,
            Ok(None) => return pass.state.stats(),
            Err(err) => {
                pass.fail(DispatchError::new(
                    DispatchErrorKind::ReadMarker,
                    format!("read marker: {err}"),
                ));
                return pass.state.stats();
            }
        };
        pass.record(&marker).await;
        pass.state.stats()
    }

    /// Attempt a bounded oldest-first page of pending markers.
    ///
    /// Stops early if consecutive I/O failures reach `limits.max_io_failures()`.
    pub async fn drain(&self) -> PassStats {
        let mut pass = Pass::new(self);
        let markers = match self.outbox.pending(None, self.limits.batch()).await {
            Ok(markers) => markers,
            Err(err) => {
                pass.fail(DispatchError::new(
                    DispatchErrorKind::ReadPending,
                    format!("list pending markers: {err}"),
                ));
                return pass.state.stats();
            }
        };

        for marker in &markers {
            if pass.state.gate(self.limits) == DrainGate::CircuitOpen {
                break;
            }
            pass.record(marker).await;
        }
        pass.state.stats()
    }

    /// Execute one [`DispatchTask`].
    ///
    /// For [`DispatchTask::DirectAndDrain`], each direct send runs sequentially
    /// as its own pass before `drain`, matching `NotifyAndDrain` in the Go
    /// oracle so direct markers are cleared before scanning and direct failures
    /// do not shrink the drain pass's circuit-breaker budget.
    pub async fn run_task(&self, task: &DispatchTask<O::Key>) -> PassStats {
        match task {
            DispatchTask::Direct { key } => self.send(key).await,
            DispatchTask::Drain => self.drain().await,
            DispatchTask::DirectAndDrain { keys } => {
                let mut total = PassStats::default();
                for key in keys {
                    total = add_stats(total, self.send(key).await);
                }
                add_stats(total, self.drain().await)
            }
        }
    }
}

struct Pass<'a, O, Q, E, L>
where
    O: Outbox,
    E: MessageEncoder<O::Marker>,
{
    dispatcher: &'a EventDispatcher<O, Q, E, L>,
    state: PassState,
    prepared: Option<Result<E::Prepared<'a>, String>>,
}

impl<'a, O, Q, E, L> Pass<'a, O, Q, E, L>
where
    O: Outbox,
    Q: QueueProducer,
    E: MessageEncoder<O::Marker>,
    L: DispatchLog,
{
    const fn new(dispatcher: &'a EventDispatcher<O, Q, E, L>) -> Self {
        Self {
            dispatcher,
            state: PassState::new(),
            prepared: None,
        }
    }

    fn fail(&mut self, error: DispatchError) {
        self.state = self.state.apply(error.kind.delivery_outcome());
        self.dispatcher.log.record(&error);
    }

    fn ensure_prepared(&mut self) -> Result<&E::Prepared<'a>, String> {
        let slot = self.prepared.get_or_insert_with(|| {
            self.dispatcher
                .encoder
                .prepare()
                .map_err(|err| err.to_string())
        });
        match slot {
            Ok(encoder) => Ok(encoder),
            Err(err) => Err(err.clone()),
        }
    }

    async fn record(&mut self, marker: &O::Marker) {
        match self.deliver(marker).await {
            Ok(true) => {
                self.state = self.state.apply(DeliveryOutcome::Sent);
            }
            Ok(false) => {
                self.state = self.state.apply(DeliveryOutcome::Superseded);
            }
            Err(err) => {
                self.fail(err);
            }
        }
    }

    async fn deliver(&mut self, marker: &O::Marker) -> Result<bool, DispatchError> {
        self.dispatcher
            .encoder
            .validate(marker)
            .map_err(|err| DispatchError::new(DispatchErrorKind::InvalidMarker, err.to_string()))?;

        let encoder = self
            .ensure_prepared()
            .map_err(|err| DispatchError::new(DispatchErrorKind::Prepare, err))?;

        let body = encoder
            .encode(marker)
            .map_err(|err| DispatchError::new(DispatchErrorKind::Encode, err.to_string()))?;

        self.dispatcher
            .queue
            .send(&body)
            .await
            .map_err(|err| DispatchError::new(DispatchErrorKind::QueueSend, err.to_string()))?;

        self.dispatcher
            .outbox
            .clear(marker)
            .await
            .map_err(|err| DispatchError::new(DispatchErrorKind::Clear, err.to_string()))
    }
}

const fn add_stats(a: PassStats, b: PassStats) -> PassStats {
    PassStats {
        sent: a.sent.saturating_add(b.sent),
        superseded: a.superseded.saturating_add(b.superseded),
        failed: a.failed.saturating_add(b.failed),
    }
}

#[cfg(test)]
mod tests {
    use std::cell::{Cell, RefCell};
    use std::collections::BTreeMap;
    use std::future::Future;
    use std::rc::Rc;
    use std::task::{Context, Poll, Waker};

    use super::{
        DispatchErrorKind, DispatchTask, EventDispatcher, MessageEncoder, NotifySink, Outbox,
        PassLimits, PassStats, PortFuture, PreparedEncoder, QueueProducer, RecordingDispatchLog,
        TaskCollector,
    };

    fn block_on<F: Future>(fut: F) -> Result<F::Output, &'static str> {
        let mut cx = Context::from_waker(Waker::noop());
        let mut pinned = Box::pin(fut);
        match pinned.as_mut().poll(&mut cx) {
            Poll::Ready(out) => Ok(out),
            Poll::Pending => Err("sync test future unexpectedly returned Poll::Pending"),
        }
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    struct TestMarker {
        key: String,
        seq: i64,
        valid: bool,
    }

    type BeforeClearHook = Box<dyn FnMut(&MemOutbox, &TestMarker)>;
    type SendHook = Box<dyn FnMut(&str) -> Result<(), String>>;

    struct MemOutbox {
        rows: RefCell<BTreeMap<String, TestMarker>>,
        next_seq: Cell<i64>,
        get_err: RefCell<Option<String>>,
        pending_err: RefCell<Option<String>>,
        clear_err: RefCell<Option<String>>,
        before_clear: RefCell<Option<BeforeClearHook>>,
        observed_after: RefCell<Vec<Option<i64>>>,
        observed_limits: RefCell<Vec<usize>>,
    }

    impl MemOutbox {
        fn new(markers: impl IntoIterator<Item = TestMarker>) -> Rc<Self> {
            let mut rows = BTreeMap::new();
            let mut max_seq = 0i64;
            for m in markers {
                max_seq = max_seq.max(m.seq);
                rows.insert(m.key.clone(), m);
            }
            Rc::new(Self {
                rows: RefCell::new(rows),
                next_seq: Cell::new(max_seq + 1),
                get_err: RefCell::new(None),
                pending_err: RefCell::new(None),
                clear_err: RefCell::new(None),
                before_clear: RefCell::new(None),
                observed_after: RefCell::new(Vec::new()),
                observed_limits: RefCell::new(Vec::new()),
            })
        }

        fn mutate(&self, key: &str) -> i64 {
            let seq = self.next_seq.get();
            self.next_seq.set(seq + 1);
            self.rows.borrow_mut().insert(
                key.to_owned(),
                TestMarker {
                    key: key.to_owned(),
                    seq,
                    valid: true,
                },
            );
            seq
        }

        fn len(&self) -> usize {
            self.rows.borrow().len()
        }

        fn seq_of(&self, key: &str) -> Option<i64> {
            self.rows.borrow().get(key).map(|m| m.seq)
        }
    }

    impl Outbox for Rc<MemOutbox> {
        type Key = String;
        type Marker = TestMarker;
        type Error = String;

        fn pending<'a>(
            &'a self,
            after_seq: Option<i64>,
            limit: usize,
        ) -> PortFuture<'a, Result<Vec<Self::Marker>, Self::Error>> {
            self.observed_after.borrow_mut().push(after_seq);
            self.observed_limits.borrow_mut().push(limit);
            let res = if let Some(err) = self.pending_err.borrow().clone() {
                Err(err)
            } else {
                let mut list: Vec<TestMarker> = self
                    .rows
                    .borrow()
                    .values()
                    .filter(|m| after_seq.is_none_or(|seq| m.seq > seq))
                    .cloned()
                    .collect();
                list.sort_by_key(|m| m.seq);
                list.truncate(limit);
                Ok(list)
            };
            Box::pin(async move { res })
        }

        fn get<'a>(
            &'a self,
            key: &'a Self::Key,
        ) -> PortFuture<'a, Result<Option<Self::Marker>, Self::Error>> {
            let res = if let Some(err) = self.get_err.borrow().clone() {
                Err(err)
            } else {
                Ok(self.rows.borrow().get(key).cloned())
            };
            Box::pin(async move { res })
        }

        fn clear<'a>(
            &'a self,
            marker: &'a Self::Marker,
        ) -> PortFuture<'a, Result<bool, Self::Error>> {
            let hook = self.before_clear.borrow_mut().take();
            if let Some(mut f) = hook {
                f(self, marker);
            }
            let res = if let Some(err) = self.clear_err.borrow().clone() {
                Err(err)
            } else {
                let mut rows = self.rows.borrow_mut();
                if rows.get(&marker.key).is_some_and(|m| m.seq == marker.seq) {
                    rows.remove(&marker.key);
                    Ok(true)
                } else {
                    Ok(false)
                }
            };
            Box::pin(async move { res })
        }
    }

    struct MemQueue {
        sent: RefCell<Vec<String>>,
        fail: RefCell<Option<SendHook>>,
    }

    impl MemQueue {
        fn new() -> Rc<Self> {
            Rc::new(Self {
                sent: RefCell::new(Vec::new()),
                fail: RefCell::new(None),
            })
        }
    }

    impl QueueProducer for Rc<MemQueue> {
        type Error = String;

        fn send<'a>(&'a self, body: &'a str) -> PortFuture<'a, Result<(), Self::Error>> {
            let res = if let Some(f) = self.fail.borrow_mut().as_mut() {
                f(body)
            } else {
                Ok(())
            };
            if res.is_ok() {
                self.sent.borrow_mut().push(body.to_owned());
            }
            Box::pin(async move { res })
        }
    }

    struct TestEncoder {
        prepares: Rc<Cell<usize>>,
        prepare_err: Rc<RefCell<Option<String>>>,
        encode_err: Rc<RefCell<Option<String>>>,
    }

    struct TestPrepared;

    impl PreparedEncoder<TestMarker> for TestPrepared {
        type Error = String;

        fn encode(&self, marker: &TestMarker) -> Result<String, Self::Error> {
            Ok(format!("event:{}", marker.key))
        }
    }

    struct FailingPrepared(String);

    impl PreparedEncoder<TestMarker> for FailingPrepared {
        type Error = String;

        fn encode(&self, _marker: &TestMarker) -> Result<String, Self::Error> {
            Err(self.0.clone())
        }
    }

    enum EitherPrepared {
        Ok(TestPrepared),
        Fail(FailingPrepared),
    }

    impl PreparedEncoder<TestMarker> for EitherPrepared {
        type Error = String;

        fn encode(&self, marker: &TestMarker) -> Result<String, Self::Error> {
            match self {
                Self::Ok(p) => p.encode(marker),
                Self::Fail(p) => p.encode(marker),
            }
        }
    }

    impl MessageEncoder<TestMarker> for TestEncoder {
        type Error = String;
        type Prepared<'a>
            = EitherPrepared
        where
            Self: 'a;

        fn validate(&self, marker: &TestMarker) -> Result<(), Self::Error> {
            if !marker.valid || marker.key.is_empty() || marker.seq < 1 {
                return Err("invalid marker".to_owned());
            }
            Ok(())
        }

        fn prepare(&self) -> Result<Self::Prepared<'_>, Self::Error> {
            self.prepares.set(self.prepares.get() + 1);
            if let Some(err) = self.prepare_err.borrow().clone() {
                return Err(err);
            }
            if let Some(err) = self.encode_err.borrow().clone() {
                return Ok(EitherPrepared::Fail(FailingPrepared(err)));
            }
            Ok(EitherPrepared::Ok(TestPrepared))
        }
    }

    fn make_marker(key: &str, seq: i64) -> TestMarker {
        TestMarker {
            key: key.to_owned(),
            seq,
            valid: true,
        }
    }

    #[test]
    fn direct_send_delivers_clears_and_skips_absent() -> Result<(), &'static str> {
        let outbox = MemOutbox::new([make_marker("a", 1), make_marker("b", 2)]);
        let queue = MemQueue::new();
        let prepares = Rc::new(Cell::new(0));
        let log = RecordingDispatchLog::new();
        let limits = PassLimits::new(10, 3).ok_or("valid limits")?;
        let d = EventDispatcher::new(
            outbox.clone(),
            queue.clone(),
            TestEncoder {
                prepares: prepares.clone(),
                prepare_err: Rc::new(RefCell::new(None)),
                encode_err: Rc::new(RefCell::new(None)),
            },
            log,
            limits,
        );

        assert_eq!(
            block_on(d.send(&"missing".to_owned()))?,
            PassStats::default()
        );
        assert_eq!(prepares.get(), 0);
        assert_eq!(outbox.len(), 2);

        assert_eq!(
            block_on(d.send(&"a".to_owned()))?,
            PassStats {
                sent: 1,
                superseded: 0,
                failed: 0,
            }
        );
        assert_eq!(queue.sent.borrow().as_slice(), ["event:a"]);
        assert_eq!(outbox.seq_of("a"), None);
        assert_eq!(outbox.seq_of("b"), Some(2));
        Ok(())
    }

    #[test]
    fn stale_clear_preserves_newer_marker_and_counts_superseded() -> Result<(), &'static str> {
        let outbox = MemOutbox::new([make_marker("a", 1)]);
        *outbox.before_clear.borrow_mut() = Some(Box::new(|ob, m| {
            ob.mutate(&m.key);
        }));
        let queue = MemQueue::new();
        let d = EventDispatcher::new(
            outbox.clone(),
            queue.clone(),
            TestEncoder {
                prepares: Rc::new(Cell::new(0)),
                prepare_err: Rc::new(RefCell::new(None)),
                encode_err: Rc::new(RefCell::new(None)),
            },
            RecordingDispatchLog::new(),
            PassLimits::new(10, 2).ok_or("valid limits")?,
        );

        assert_eq!(
            block_on(d.send(&"a".to_owned()))?,
            PassStats {
                sent: 0,
                superseded: 1,
                failed: 0,
            }
        );
        assert_eq!(outbox.seq_of("a"), Some(2));

        assert_eq!(
            block_on(d.drain())?,
            PassStats {
                sent: 1,
                superseded: 0,
                failed: 0,
            }
        );
        assert_eq!(outbox.len(), 0);
        assert_eq!(queue.sent.borrow().len(), 2);
        Ok(())
    }

    #[test]
    fn drain_prepares_lazily_once_and_skips_bad_markers_without_tripping_breaker(
    ) -> Result<(), &'static str> {
        // Empty outbox never calls prepare.
        let prepares = Rc::new(Cell::new(0));
        let empty = EventDispatcher::new(
            MemOutbox::new([]),
            MemQueue::new(),
            TestEncoder {
                prepares: prepares.clone(),
                prepare_err: Rc::new(RefCell::new(None)),
                encode_err: Rc::new(RefCell::new(None)),
            },
            RecordingDispatchLog::new(),
            PassLimits::new(8, 1).ok_or("valid limits")?,
        );
        assert_eq!(block_on(empty.drain())?, PassStats::default());
        assert_eq!(prepares.get(), 0);

        // 4 bad markers followed by 4 good ones with max_io_failures = 1:
        // all 4 good ones are sent, bad ones remain pending, prepare runs once.
        let mut markers = Vec::new();
        for i in 0..4 {
            markers.push(TestMarker {
                key: format!("bad-{i}"),
                seq: i + 1,
                valid: false,
            });
        }
        for i in 0..4 {
            markers.push(make_marker(&format!("ok-{i}"), i + 5));
        }
        let outbox = MemOutbox::new(markers);
        let queue = MemQueue::new();
        let d = EventDispatcher::new(
            outbox.clone(),
            queue.clone(),
            TestEncoder {
                prepares: prepares.clone(),
                prepare_err: Rc::new(RefCell::new(None)),
                encode_err: Rc::new(RefCell::new(None)),
            },
            RecordingDispatchLog::new(),
            PassLimits::new(8, 1).ok_or("valid limits")?,
        );
        let stats = block_on(d.drain())?;
        assert_eq!(
            stats,
            PassStats {
                sent: 4,
                superseded: 0,
                failed: 4,
            }
        );
        assert_eq!(prepares.get(), 1);
        assert_eq!(outbox.len(), 4);
        assert_eq!(d.log.take().len(), 4);
        Ok(())
    }

    #[test]
    fn drain_caches_prepare_failure_and_trips_circuit_breaker() -> Result<(), &'static str> {
        let outbox = MemOutbox::new((1..=10).map(|i| make_marker(&format!("k-{i:02}"), i)));
        let prepares = Rc::new(Cell::new(0));
        let queue = MemQueue::new();
        let d = EventDispatcher::new(
            outbox.clone(),
            queue.clone(),
            TestEncoder {
                prepares: prepares.clone(),
                prepare_err: Rc::new(RefCell::new(Some("missing key".to_owned()))),
                encode_err: Rc::new(RefCell::new(None)),
            },
            RecordingDispatchLog::new(),
            PassLimits::new(10, 3).ok_or("valid limits")?,
        );
        let stats = block_on(d.drain())?;
        assert_eq!(
            stats,
            PassStats {
                sent: 0,
                superseded: 0,
                failed: 3,
            }
        );
        assert_eq!(prepares.get(), 1);
        assert_eq!(queue.sent.borrow().len(), 0);
        assert_eq!(outbox.len(), 10);
        assert_eq!(
            d.log.take().iter().map(|e| e.kind).collect::<Vec<_>>(),
            vec![
                DispatchErrorKind::Prepare,
                DispatchErrorKind::Prepare,
                DispatchErrorKind::Prepare,
            ]
        );
        Ok(())
    }

    #[test]
    fn drain_bounds_pages_and_resets_breaker_on_superseded() -> Result<(), &'static str> {
        let outbox = MemOutbox::new((1..=6).map(|i| make_marker(&format!("u-{i}"), i)));
        let queue = MemQueue::new();
        let calls = Rc::new(Cell::new(0usize));
        let calls_ref = calls.clone();
        *queue.fail.borrow_mut() = Some(Box::new(move |_| {
            let n = calls_ref.get() + 1;
            calls_ref.set(n);
            if n % 2 == 1 {
                Err("transient".to_owned())
            } else {
                Ok(())
            }
        }));
        let d = EventDispatcher::new(
            outbox.clone(),
            queue.clone(),
            TestEncoder {
                prepares: Rc::new(Cell::new(0)),
                prepare_err: Rc::new(RefCell::new(None)),
                encode_err: Rc::new(RefCell::new(None)),
            },
            RecordingDispatchLog::new(),
            PassLimits::new(6, 2).ok_or("valid limits")?,
        );

        let stats = block_on(d.drain())?;
        assert_eq!(
            stats,
            PassStats {
                sent: 3,
                superseded: 0,
                failed: 3,
            }
        );
        assert_eq!(calls.get(), 6);
        assert_eq!(outbox.observed_after.borrow().as_slice(), [None]);
        assert_eq!(outbox.observed_limits.borrow().as_slice(), [6]);
        Ok(())
    }

    #[test]
    fn notify_and_drain_runs_direct_before_drain_with_independent_budgets(
    ) -> Result<(), &'static str> {
        let outbox = MemOutbox::new([make_marker("org-1", 1), make_marker("user-1", 2)]);
        let queue = MemQueue::new();
        let d = EventDispatcher::new(
            outbox.clone(),
            queue.clone(),
            TestEncoder {
                prepares: Rc::new(Cell::new(0)),
                prepare_err: Rc::new(RefCell::new(None)),
                encode_err: Rc::new(RefCell::new(None)),
            },
            RecordingDispatchLog::new(),
            PassLimits::new(2, 1).ok_or("valid limits")?,
        );

        let collector = TaskCollector::new();
        collector.notify_and_drain(vec!["org-1".to_owned()]);
        let tasks = collector.into_tasks();
        assert_eq!(tasks.len(), 1);
        assert_eq!(
            tasks[0],
            DispatchTask::DirectAndDrain {
                keys: vec!["org-1".to_owned()],
            }
        );

        let stats = block_on(d.run_task(&tasks[0]))?;
        assert_eq!(
            stats,
            PassStats {
                sent: 2,
                superseded: 0,
                failed: 0,
            }
        );
        assert_eq!(
            queue.sent.borrow().as_slice(),
            ["event:org-1", "event:user-1"]
        );
        assert_eq!(outbox.len(), 0);
        Ok(())
    }

    #[test]
    fn read_and_clear_failures_are_classified_and_keep_markers_pending() -> Result<(), &'static str>
    {
        let outbox = MemOutbox::new([make_marker("a", 1)]);
        *outbox.clear_err.borrow_mut() = Some("db down".to_owned());
        let queue = MemQueue::new();
        let d = EventDispatcher::new(
            outbox.clone(),
            queue.clone(),
            TestEncoder {
                prepares: Rc::new(Cell::new(0)),
                prepare_err: Rc::new(RefCell::new(None)),
                encode_err: Rc::new(RefCell::new(None)),
            },
            RecordingDispatchLog::new(),
            PassLimits::new(5, 2).ok_or("valid limits")?,
        );

        let stats = block_on(d.send(&"a".to_owned()))?;
        assert_eq!(stats.failed, 1);
        assert_eq!(outbox.seq_of("a"), Some(1));
        assert_eq!(queue.sent.borrow().len(), 1);
        assert_eq!(d.log.take()[0].kind, DispatchErrorKind::Clear);

        *outbox.get_err.borrow_mut() = Some("read down".to_owned());
        let stats = block_on(d.send(&"a".to_owned()))?;
        assert_eq!(stats.failed, 1);
        assert_eq!(d.log.take()[0].kind, DispatchErrorKind::ReadMarker);

        *outbox.pending_err.borrow_mut() = Some("list down".to_owned());
        let stats = block_on(d.drain())?;
        assert_eq!(stats.failed, 1);
        assert_eq!(d.log.take()[0].kind, DispatchErrorKind::ReadPending);
        Ok(())
    }
}
