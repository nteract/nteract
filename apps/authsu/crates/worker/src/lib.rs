//! Thin `wasm-bindgen` + `wasm-bindgen-futures` shim for the authsu Cloudflare Worker.
//!
//! Contains no business logic; it bridges Cloudflare JS Promises (D1, env) into
//! `authsu-app`'s async platform ports.

use authsu_app::auth::{
    BodyFuture, BodyReadError, Clock, ClockError, Crypto, CryptoError, RequestBody,
};
use authsu_app::http::{RequestMeta, Response};
use authsu_app::input::{Env, Unicode};
use authsu_app::outbox::{PortFuture, QueueProducer};
use authsu_app::store::{BatchExec, BatchExecError, BatchFuture, BatchResult, Statement, Store};
use authsu_app::syncout::{DispatchReport, JwsSignError, JwsSigner, PreparedJwsKey, SyncTask};
use js_sys::{Function, Promise, Uint8Array};
use wasm_bindgen::prelude::{wasm_bindgen, JsCast, JsValue};
use wasm_bindgen_futures::JsFuture;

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

struct JsBatchExec(Function);

impl BatchExec for JsBatchExec {
    fn exec<'a>(&'a self, statements: &'a [Statement]) -> BatchFuture<'a> {
        Box::pin(async move {
            let stmts_json = serde_json::to_string(statements)
                .map_err(|err| BatchExecError::Protocol(format!("encode batch: {err}")))?;
            let promise_val = self
                .0
                .call1(&JsValue::NULL, &JsValue::from_str(&stmts_json))
                .map_err(|err| BatchExecError::Protocol(js_error_string(err)))?;
            let promise: Promise = promise_val.dyn_into().map_err(|_| {
                BatchExecError::Protocol("DB batch callback did not return a Promise".to_owned())
            })?;
            let resolved = JsFuture::from(promise)
                .await
                .map_err(|err| BatchExecError::Database(js_error_string(err)))?;
            let json_str = resolved.as_string().ok_or_else(|| {
                BatchExecError::Protocol(
                    "DB batch Promise did not resolve to a JSON string".to_owned(),
                )
            })?;
            serde_json::from_str::<Vec<BatchResult>>(&json_str)
                .map_err(|err| BatchExecError::Protocol(format!("decode batch result: {err}")))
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
        const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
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

    /// Response headers serialized as JSON `[name, value][]`.
    #[wasm_bindgen(js_name = headersJson)]
    pub fn headers_json(&self) -> Result<String, JsValue> {
        serde_json::to_string(&self.inner.headers)
            .map_err(|err| JsValue::from_str(&err.to_string()))
    }

    /// Raw response body bytes.
    #[wasm_bindgen(getter)]
    #[must_use]
    pub fn body(&self) -> Vec<u8> {
        self.inner.body.clone()
    }

    /// Server-side error log events serialized as JSON `LogEvent[]`.
    #[wasm_bindgen(js_name = logEventsJson)]
    pub fn log_events_json(&self) -> Result<String, JsValue> {
        serde_json::to_string(&self.inner.log_events)
            .map_err(|err| JsValue::from_str(&err.to_string()))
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

    /// Structured sync error logs serialized as JSON `SyncLogEvent[]`.
    #[wasm_bindgen(js_name = logEventsJson)]
    pub fn log_events_json(&self) -> Result<String, JsValue> {
        serde_json::to_string(&self.inner.log_events)
            .map_err(|err| JsValue::from_str(&err.to_string()))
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
    request_meta_json: String,
    exec_batch: Function,
    getenv: Function,
    read_body: Function,
    now_unix: Function,
    random_bytes: Function,
    validate_p256_point: Function,
    normalize_nfc: Function,
    char_flags: Function,
) -> Result<JsResponse, JsValue> {
    let meta: RequestMeta = serde_json::from_str(&request_meta_json)
        .map_err(|err| JsValue::from_str(&err.to_string()))?;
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
    let outcome =
        authsu_app::handle_fetch_with_tasks(&meta, &body, &db, &env, &clock, &crypto, &unicode)
            .await;
    Ok(JsResponse {
        inner: outcome.response,
        dispatch_tasks: outcome.tasks,
    })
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
