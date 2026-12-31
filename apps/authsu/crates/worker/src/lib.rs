//! Thin `wasm-bindgen` + `wasm-bindgen-futures` shim for the authsu Cloudflare Worker.
//!
//! Contains no business logic; it bridges Cloudflare JS Promises (D1, env) into
//! `authsu-app`'s async platform ports.

use authsu_app::auth::{BodyFuture, BodyReadError, Clock, ClockError, RequestBody};
use authsu_app::http::{RequestMeta, Response};
use authsu_app::input::Env;
use authsu_app::store::{BatchExec, BatchExecError, BatchFuture, BatchResult, Statement};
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
}

/// Handle an incoming HTTP request asynchronously via `authsu-app`.
#[wasm_bindgen]
pub async fn handle_fetch(
    request_meta_json: String,
    exec_batch: Function,
    getenv: Function,
    read_body: Function,
    now_unix: Function,
) -> Result<JsResponse, JsValue> {
    let meta: RequestMeta = serde_json::from_str(&request_meta_json)
        .map_err(|err| JsValue::from_str(&err.to_string()))?;
    let body = JsRequestBody(read_body);
    let db = JsBatchExec(exec_batch);
    let env = JsEnv(getenv);
    let clock = JsClock(now_unix);
    let inner = authsu_app::handle_fetch(&meta, &body, &db, &env, &clock).await;
    Ok(JsResponse { inner })
}

/// Dispatch a scheduled cron trigger into `authsu-app`.
#[wasm_bindgen]
pub fn handle_scheduled(cron: &str) {
    authsu_app::handle_scheduled(cron);
}
