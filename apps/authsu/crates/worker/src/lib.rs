//! Thin `wasm-bindgen` shim for the authsu Cloudflare Worker.
//!
//! Contains no business logic; it adapts platform values to and from
//! `authsu-app`.

use authsu_app::Response;
use wasm_bindgen::prelude::wasm_bindgen;

/// Serialized HTTP response crossed back into the JS Worker wrapper.
#[wasm_bindgen]
pub struct FetchResult {
    status: u16,
    content_type: &'static str,
    body: String,
}

#[wasm_bindgen]
impl FetchResult {
    /// HTTP status code.
    #[wasm_bindgen(getter)]
    #[must_use]
    pub fn status(&self) -> u16 {
        self.status
    }

    /// `Content-Type` header value.
    #[wasm_bindgen(getter, js_name = contentType)]
    #[must_use]
    pub fn content_type(&self) -> String {
        self.content_type.to_owned()
    }

    /// UTF-8 response body.
    #[wasm_bindgen(getter)]
    #[must_use]
    pub fn body(&self) -> String {
        self.body.clone()
    }
}

impl From<Response> for FetchResult {
    fn from(value: Response) -> Self {
        Self {
            status: value.status,
            content_type: value.content_type,
            body: value.body,
        }
    }
}

/// Dispatch an HTTP request into `authsu-app`.
#[wasm_bindgen]
#[must_use]
pub fn handle_fetch(method: &str, path: &str) -> FetchResult {
    authsu_app::handle_request(method, path).into()
}

/// Dispatch a scheduled cron trigger into `authsu-app`.
#[wasm_bindgen]
pub fn handle_scheduled(cron: &str) {
    authsu_app::handle_scheduled(cron);
}
