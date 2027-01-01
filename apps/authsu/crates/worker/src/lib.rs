//! Thin `wasm-bindgen` + `wasm-bindgen-futures` shim for the authsu Cloudflare Worker.
//!
//! Contains no business logic; it bridges Cloudflare JS Promises (D1, env) into
//! `authsu-app`'s async platform ports.

use std::cell::RefCell;
use std::rc::Rc;

use authsu_app::auth::{
    BodyFuture, BodyReadError, Clock, ClockError, Crypto, CryptoError, RequestBody,
};
use authsu_app::http::{RequestMeta, Response};
use authsu_app::input::{Env, Unicode};
use authsu_app::outbox::{PortFuture, QueueProducer};
use authsu_app::store::{
    BatchExec, BatchExecError, BatchFuture, BatchResult, SqlValue, Statement, Store,
};
use authsu_app::syncout::{DispatchReport, JwsSignError, JwsSigner, PreparedJwsKey, SyncTask};
use js_sys::{Array, Function, Promise, Uint8Array};
use wasm_bindgen::prelude::{wasm_bindgen, JsCast, JsValue};
use wasm_bindgen_futures::JsFuture;

const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

struct JsEnv(Function);

impl Env for JsEnv {
    fn get(&self, name: &str) -> Option<String> {
        let val = self
            .0
            .call1(&JsValue::NULL, &JsValue::from_str(name))
            .ok()?;
        val.as_string()
    }
}

fn sql_value_to_js(value: &SqlValue) -> JsValue {
    match value {
        SqlValue::Null => JsValue::NULL,
        SqlValue::Integer(n) =>
        {
            #[allow(clippy::cast_precision_loss)]
            JsValue::from_f64(*n as f64)
        }
        SqlValue::Real(r) => JsValue::from_f64(*r),
        SqlValue::Text(s) => JsValue::from_str(s),
        SqlValue::Blob(bytes) => Uint8Array::from(bytes.as_slice()).into(),
    }
}

fn encode_statements(statements: &[Statement]) -> Array {
    let out = Array::new_with_length(statements.len() as u32);
    for (i, stmt) in statements.iter().enumerate() {
        let args = Array::new_with_length(stmt.args.len() as u32);
        for (j, arg) in stmt.args.iter().enumerate() {
            args.set(j as u32, sql_value_to_js(arg));
        }
        let pair = Array::new_with_length(2);
        pair.set(0, JsValue::from_str(&stmt.query));
        pair.set(1, args.into());
        out.set(i as u32, pair.into());
    }
    out
}
fn checked_safe_i64(value: f64, label: &str) -> Result<i64, JsValue> {
    if !value.is_finite()
        || value.fract() != 0.0
        || !(-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(&value)
    {
        return Err(JsValue::from_str(&format!(
            "{label} is not a safe integer: {value}"
        )));
    }
    #[allow(clippy::cast_possible_truncation)]
    Ok(value as i64)
}

/// Typed builder passed to the JS `exec_batch(statements, out)` callback so D1
/// rows cross into Rust without JSON serialization or untyped `JsValue`
/// sniffing in Rust.
#[wasm_bindgen]
pub struct JsBatchResults {
    inner: Rc<RefCell<Option<Vec<BatchResult>>>>,
}

impl JsBatchResults {
    fn with_results<R>(
        &self,
        f: impl FnOnce(&mut Vec<BatchResult>) -> Result<R, JsValue>,
    ) -> Result<R, JsValue> {
        let mut slot = self.inner.borrow_mut();
        let results = slot
            .as_mut()
            .ok_or_else(|| JsValue::from_str("batch results builder is closed"))?;
        f(results)
    }

    fn push_value(&self, value: SqlValue) -> Result<(), JsValue> {
        self.with_results(|results| {
            let result = results
                .last_mut()
                .ok_or_else(|| JsValue::from_str("pushValue called before pushResult"))?;
            let row = result
                .rows
                .last_mut()
                .ok_or_else(|| JsValue::from_str("pushValue called before pushRow"))?;
            row.push(value);
            Ok(())
        })
    }
}

#[wasm_bindgen]
impl JsBatchResults {
    /// Start a new statement result with the given row-change count.
    #[wasm_bindgen(js_name = pushResult)]
    pub fn push_result(&self, changes: f64) -> Result<(), JsValue> {
        let changes = checked_safe_i64(changes, "batch result changes")?;
        self.with_results(|results| {
            results.push(BatchResult {
                changes,
                rows: Vec::new(),
            });
            Ok(())
        })
    }

    /// Start a new row in the current statement result.
    #[wasm_bindgen(js_name = pushRow)]
    pub fn push_row(&self) -> Result<(), JsValue> {
        self.with_results(|results| {
            let result = results
                .last_mut()
                .ok_or_else(|| JsValue::from_str("pushRow called before pushResult"))?;
            result.rows.push(Vec::new());
            Ok(())
        })
    }

    /// Append SQL `NULL` to the current row.
    #[wasm_bindgen(js_name = pushNull)]
    pub fn push_null(&self) -> Result<(), JsValue> {
        self.push_value(SqlValue::Null)
    }

    /// Append a safe integer SQL `INTEGER` to the current row.
    #[wasm_bindgen(js_name = pushInt)]
    pub fn push_int(&self, value: f64) -> Result<(), JsValue> {
        let value = checked_safe_i64(value, "SQL integer")?;
        self.push_value(SqlValue::Integer(value))
    }

    /// Append a SQL `REAL` to the current row.
    #[wasm_bindgen(js_name = pushReal)]
    pub fn push_real(&self, value: f64) -> Result<(), JsValue> {
        self.push_value(SqlValue::Real(value))
    }

    /// Append a SQL `TEXT` string to the current row.
    #[wasm_bindgen(js_name = pushText)]
    pub fn push_text(&self, value: String) -> Result<(), JsValue> {
        self.push_value(SqlValue::Text(value))
    }

    /// Append a SQL `BLOB` byte slice to the current row.
    #[wasm_bindgen(js_name = pushBlob)]
    pub fn push_blob(&self, value: Vec<u8>) -> Result<(), JsValue> {
        self.push_value(SqlValue::Blob(value))
    }
}

struct JsBatchExec(Function);

impl BatchExec for JsBatchExec {
    fn exec<'a>(&'a self, statements: &'a [Statement]) -> BatchFuture<'a> {
        Box::pin(async move {
            let js_stmts = encode_statements(statements);
            let inner = Rc::new(RefCell::new(Some(Vec::with_capacity(statements.len()))));
            let builder = JsBatchResults {
                inner: Rc::clone(&inner),
            };
            let promise_val = self
                .0
                .call2(&JsValue::NULL, &js_stmts, &builder.into())
                .map_err(|err| BatchExecError::Protocol(js_error_string(err)))?;
            let promise: Promise = promise_val.dyn_into().map_err(|_| {
                BatchExecError::Protocol("DB batch callback did not return a Promise".to_owned())
            })?;
            JsFuture::from(promise)
                .await
                .map_err(|err| BatchExecError::Database(js_error_string(err)))?;
            let results = inner.borrow_mut().take();
            results.ok_or_else(|| {
                BatchExecError::Protocol("DB batch results were already consumed".to_owned())
            })
        })
    }
}
struct JsRequestBody(Function);

impl RequestBody for JsRequestBody {
    fn read<'a>(&'a self, limit: usize) -> BodyFuture<'a> {
        Box::pin(async move {
            let limit_arg = u32::try_from(limit)
                .map_err(|_| BodyReadError::Failed("body limit exceeds u32".to_owned()))?;
            let promise_val = self
                .0
                .call1(&JsValue::NULL, &JsValue::from_f64(f64::from(limit_arg)))
                .map_err(|err| BodyReadError::Failed(js_error_string(err)))?;
            let promise: Promise = promise_val.dyn_into().map_err(|_| {
                BodyReadError::Failed("body reader callback did not return a Promise".to_owned())
            })?;
            let resolved = JsFuture::from(promise)
                .await
                .map_err(|err| BodyReadError::Failed(js_error_string(err)))?;
            if resolved.is_null() {
                return Err(BodyReadError::TooLarge);
            }
            let bytes: Uint8Array = resolved.dyn_into().map_err(|_| {
                BodyReadError::Failed(
                    "body reader Promise did not resolve to a Uint8Array or null".to_owned(),
                )
            })?;
            Ok(bytes.to_vec())
        })
    }
}

struct JsClock(Function);

impl Clock for JsClock {
    fn now_unix(&self) -> Result<i64, ClockError> {
        let val = self
            .0
            .call0(&JsValue::NULL)
            .map_err(|err| ClockError(js_error_string(err)))?;
        let secs = val
            .as_f64()
            .ok_or_else(|| ClockError("clock callback did not return a number".to_owned()))?;
        if !secs.is_finite() || secs.fract() != 0.0 || secs < 0.0 || secs > MAX_SAFE_INTEGER {
            return Err(ClockError(format!(
                "clock returned invalid Unix seconds: {secs}"
            )));
        }
        #[allow(clippy::cast_possible_truncation)]
        Ok(secs as i64)
    }
}

fn js_error_string(val: JsValue) -> String {
    if let Some(s) = val.as_string() {
        return s;
    }
    if let Some(err) = val.dyn_ref::<js_sys::Error>() {
        return err.message().into();
    }
    format!("{val:?}")
}

/// HTTP request metadata constructed directly in JS and moved into
/// [`handle_fetch`] without JSON serialization.
#[wasm_bindgen]
pub struct JsRequestMeta {
    inner: RequestMeta,
}

#[wasm_bindgen]
impl JsRequestMeta {
    /// Construct request metadata directly from Worker `Request` fields.
    #[wasm_bindgen(constructor)]
    #[allow(clippy::too_many_arguments)]
    #[must_use]
    pub fn new(
        method: String,
        path: String,
        raw_query: String,
        origin: Option<String>,
        content_types: Vec<String>,
        access_control_request_method: Option<String>,
        access_control_request_headers: Option<String>,
        authorization: Vec<String>,
        cf_ray: Option<String>,
        cf_connecting_ip: Option<String>,
        cf_ipcountry: Option<String>,
        user_agent: Option<String>,
    ) -> Self {
        Self {
            inner: RequestMeta {
                method,
                path,
                raw_query,
                origin,
                content_types,
                access_control_request_method,
                access_control_request_headers,
                authorization,
                cf_ray,
                cf_connecting_ip,
                cf_ipcountry,
                user_agent,
            },
        }
    }
}

/// Completed HTTP response crossed back across the `wasm-bindgen` boundary.
#[wasm_bindgen]
pub struct JsResponse {
    inner: Response,
    dispatch_tasks: Vec<SyncTask>,
}

#[wasm_bindgen]
impl JsResponse {
    /// HTTP status code.
    #[wasm_bindgen(getter)]
    #[must_use]
    pub fn status(&self) -> u16 {
        self.inner.status
    }

    /// Invoke `cb(name, value)` for each response header without JSON encoding.
    #[wasm_bindgen(js_name = forEachHeader)]
    pub fn for_each_header(&self, cb: &Function) -> Result<(), JsValue> {
        for (name, value) in &self.inner.headers {
            cb.call2(
                &JsValue::NULL,
                &JsValue::from_str(name),
                &JsValue::from_str(value),
            )?;
        }
        Ok(())
    }

    /// Raw response body bytes.
    #[wasm_bindgen(getter)]
    #[must_use]
    pub fn body(&self) -> Vec<u8> {
        self.inner.body.clone()
    }

    /// Invoke `cb(code, status, method, path, ray, detail)` for each server-side
    /// error log event without JSON encoding.
    #[wasm_bindgen(js_name = forEachLogEvent)]
    pub fn for_each_log_event(&self, cb: &Function) -> Result<(), JsValue> {
        for event in &self.inner.log_events {
            let args = Array::new_with_length(6);
            args.set(0, JsValue::from_str(&event.code));
            args.set(1, JsValue::from_f64(f64::from(event.status)));
            args.set(2, JsValue::from_str(&event.method));
            args.set(3, JsValue::from_str(&event.path));
            args.set(
                4,
                event
                    .ray
                    .as_deref()
                    .map_or(JsValue::NULL, JsValue::from_str),
            );
            args.set(5, JsValue::from_str(&event.detail));
            cb.apply(&JsValue::NULL, &args)?;
        }
        Ok(())
    }

    /// Take opaque post-response dispatch task handles, each intended for its
    /// own `ctx.waitUntil` Promise via [`run_dispatch_task`].
    #[wasm_bindgen(js_name = takeDispatchTasks)]
    pub fn take_dispatch_tasks(&mut self) -> Vec<JsSyncTask> {
        self.dispatch_tasks
            .drain(..)
            .map(|inner| JsSyncTask { inner })
            .collect()
    }
}

/// Opaque post-response dispatch task passed from [`JsResponse::take_dispatch_tasks`]
/// back into [`run_dispatch_task`] without crossing JSON/serde.
#[wasm_bindgen]
pub struct JsSyncTask {
    inner: SyncTask,
}

/// Outcome of executing one background dispatch task or scheduled drain pass.
#[wasm_bindgen]
pub struct JsDispatchReport {
    inner: DispatchReport,
}

#[wasm_bindgen]
impl JsDispatchReport {
    /// Number of markers accepted by the queue and cleared.
    #[wasm_bindgen(getter)]
    #[must_use]
    pub fn sent(&self) -> usize {
        self.inner.sent
    }

    /// Number of markers accepted by the queue that were already cleared or superseded.
    #[wasm_bindgen(getter)]
    #[must_use]
    pub fn superseded(&self) -> usize {
        self.inner.superseded
    }

    /// Number of markers or reads that failed and remain pending.
    #[wasm_bindgen(getter)]
    #[must_use]
    pub fn failed(&self) -> usize {
        self.inner.failed
    }

    /// Invoke `cb(code, detail)` for each structured sync error log without
    /// JSON encoding.
    #[wasm_bindgen(js_name = forEachLogEvent)]
    pub fn for_each_log_event(&self, cb: &Function) -> Result<(), JsValue> {
        for event in &self.inner.log_events {
            cb.call2(
                &JsValue::NULL,
                &JsValue::from_str(&event.code),
                &JsValue::from_str(&event.detail),
            )?;
        }
        Ok(())
    }
}

struct JsQueueProducer(Function);

impl QueueProducer for &JsQueueProducer {
    type Error = String;

    fn send<'a>(&'a self, body: &'a str) -> PortFuture<'a, Result<(), Self::Error>> {
        Box::pin(async move {
            let promise_val = self
                .0
                .call1(&JsValue::NULL, &JsValue::from_str(body))
                .map_err(js_error_string)?;
            let promise: Promise = promise_val
                .dyn_into()
                .map_err(|_| "queue send callback did not return a Promise".to_owned())?;
            JsFuture::from(promise).await.map_err(js_error_string)?;
            Ok(())
        })
    }
}

struct JsJwsSigner {
    prepare: Function,
    sign: Function,
}

struct JsPreparedJwsKey<'a> {
    handle: JsValue,
    sign: &'a Function,
}

impl PreparedJwsKey for JsPreparedJwsKey<'_> {
    fn sign_rs256(&self, claims_json: &str) -> Result<String, JwsSignError> {
        let val = self
            .sign
            .call2(
                &JsValue::NULL,
                &self.handle,
                &JsValue::from_str(claims_json),
            )
            .map_err(|err| JwsSignError(js_error_string(err)))?;
        val.as_string()
            .ok_or_else(|| JwsSignError("signRs256 callback did not return a string".to_owned()))
    }
}

impl JwsSigner for JsJwsSigner {
    type Key<'a>
        = JsPreparedJwsKey<'a>
    where
        Self: 'a;

    fn prepare_pkcs8_rsa(&self, pkcs8_der: &[u8]) -> Result<Self::Key<'_>, JwsSignError> {
        let bytes = Uint8Array::from(pkcs8_der);
        let handle = self
            .prepare
            .call1(&JsValue::NULL, &bytes)
            .map_err(|err| JwsSignError(js_error_string(err)))?;
        Ok(JsPreparedJwsKey {
            handle,
            sign: &self.sign,
        })
    }
}

struct JsCrypto {
    random_bytes: Function,
    validate_p256_point: Function,
}

impl Crypto for JsCrypto {
    fn random_nonce(&self) -> Result<[u8; 32], CryptoError> {
        let val = self
            .random_bytes
            .call1(&JsValue::NULL, &JsValue::from_f64(32.0))
            .map_err(|err| CryptoError(js_error_string(err)))?;
        let bytes: Uint8Array = val.dyn_into().map_err(|_| {
            CryptoError("randomBytes callback did not return Uint8Array".to_owned())
        })?;
        if bytes.length() != 32 {
            return Err(CryptoError(format!(
                "randomBytes returned {} bytes, expected 32",
                bytes.length()
            )));
        }
        let mut out = [0u8; 32];
        bytes.copy_to(&mut out);
        Ok(out)
    }

    fn validate_p256_point(&self, x: &[u8; 32], y: &[u8; 32]) -> Result<(), CryptoError> {
        let x_arr = Uint8Array::from(x.as_slice());
        let y_arr = Uint8Array::from(y.as_slice());
        self.validate_p256_point
            .call2(&JsValue::NULL, &x_arr, &y_arr)
            .map(|_| ())
            .map_err(|err| CryptoError(js_error_string(err)))
    }
}

struct JsUnicode {
    normalize_nfc: Function,
    char_flags: Function,
}

impl JsUnicode {
    fn flags(&self, ch: char) -> u32 {
        let mut buf = [0u8; 4];
        let s = ch.encode_utf8(&mut buf);
        self.char_flags
            .call1(&JsValue::NULL, &JsValue::from_str(s))
            .ok()
            .and_then(|v| v.as_f64())
            .map_or(0, |v| {
                #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
                {
                    v as u32
                }
            })
    }
}

impl Unicode for JsUnicode {
    fn normalize_nfc(&self, s: &str) -> String {
        self.normalize_nfc
            .call1(&JsValue::NULL, &JsValue::from_str(s))
            .ok()
            .and_then(|v| v.as_string())
            .unwrap_or_default()
    }

    fn is_format(&self, ch: char) -> bool {
        self.flags(ch) & 1 != 0
    }

    fn is_space_separator(&self, ch: char) -> bool {
        self.flags(ch) & 2 != 0
    }

    fn is_letter_or_digit(&self, ch: char) -> bool {
        self.flags(ch) & 4 != 0
    }
}

/// Handle an incoming HTTP request asynchronously via `authsu-app`.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub async fn handle_fetch(
    meta: JsRequestMeta,
    exec_batch: Function,
    getenv: Function,
    read_body: Function,
    now_unix: Function,
    random_bytes: Function,
    validate_p256_point: Function,
    normalize_nfc: Function,
    char_flags: Function,
) -> JsResponse {
    let body = JsRequestBody(read_body);
    let db = JsBatchExec(exec_batch);
    let env = JsEnv(getenv);
    let clock = JsClock(now_unix);
    let crypto = JsCrypto {
        random_bytes,
        validate_p256_point,
    };
    let unicode = JsUnicode {
        normalize_nfc,
        char_flags,
    };

    let outcome = authsu_app::handle_fetch_with_tasks(
        &meta.inner,
        &body,
        &db,
        &env,
        &clock,
        &crypto,
        &unicode,
    )
    .await;
    JsResponse {
        inner: outcome.response,
        dispatch_tasks: outcome.tasks,
    }
}

/// Execute one opaque post-response queue dispatch task emitted by [`handle_fetch`].
#[wasm_bindgen]
pub async fn run_dispatch_task(
    task: JsSyncTask,
    exec_batch: Function,
    getenv: Function,
    queue_send: Function,
    prepare_rs256_key: Function,
    sign_rs256: Function,
) -> JsDispatchReport {
    let db = JsBatchExec(exec_batch);
    let env = JsEnv(getenv);
    let queue = JsQueueProducer(queue_send);
    let signer = JsJwsSigner {
        prepare: prepare_rs256_key,
        sign: sign_rs256,
    };
    let inner =
        authsu_app::syncout::run_sync_task(&task.inner, Store::new(&db), &queue, &env, &signer)
            .await;
    JsDispatchReport { inner }
}

/// Dispatch a scheduled cron trigger into `authsu-app`.
#[wasm_bindgen]
pub async fn handle_scheduled(
    cron: String,
    exec_batch: Function,
    getenv: Function,
    queue_send: Function,
    prepare_rs256_key: Function,
    sign_rs256: Function,
) -> JsDispatchReport {
    let db = JsBatchExec(exec_batch);
    let env = JsEnv(getenv);
    let queue = JsQueueProducer(queue_send);
    let signer = JsJwsSigner {
        prepare: prepare_rs256_key,
        sign: sign_rs256,
    };
    let inner = authsu_app::handle_scheduled(&cron, &db, &queue, &env, &signer).await;
    JsDispatchReport { inner }
}
