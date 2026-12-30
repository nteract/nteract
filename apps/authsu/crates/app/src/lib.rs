//! Core authsu application logic.
//!
//! Keep this crate free of platform bindings and runtime I/O so it stays fast
//! to test on the host and straightforward to verify with Verus.

/// Pure HTTP response value returned by the application boundary.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Response {
    /// HTTP status code.
    pub status: u16,
    /// `Content-Type` header value.
    pub content_type: &'static str,
    /// UTF-8 response body.
    pub body: String,
}

impl Response {
    /// Construct a JSON response.
    #[must_use]
    pub fn json(status: u16, body: impl Into<String>) -> Self {
        Self {
            status,
            content_type: "application/json; charset=utf-8",
            body: body.into(),
        }
    }
}

/// Handle an incoming HTTP request.
#[must_use]
pub fn handle_request(method: &str, path: &str) -> Response {
    match (method, path) {
        ("GET", "/health") => Response::json(200, r#"{"ok":true,"service":"authsu"}"#),
        (_, "/health") => Response::json(405, r#"{"error":"method_not_allowed"}"#),
        _ => Response::json(404, r#"{"error":"not_found"}"#),
    }
}

/// Handle a scheduled cron trigger.
pub fn handle_scheduled(_cron: &str) {}

#[cfg(test)]
mod tests {
    use super::{handle_request, handle_scheduled, Response};

    #[test]
    fn json_sets_status_content_type_and_body() {
        let res = Response::json(200, r#"{"ok":true}"#);
        assert_eq!(res.status, 200);
        assert_eq!(res.content_type, "application/json; charset=utf-8");
        assert_eq!(res.body, r#"{"ok":true}"#);
    }

    #[test]
    fn health_returns_ok() {
        let res = handle_request("GET", "/health");
        assert_eq!(res.status, 200);
        assert_eq!(res.body, r#"{"ok":true,"service":"authsu"}"#);
    }

    #[test]
    fn health_rejects_non_get() {
        let res = handle_request("POST", "/health");
        assert_eq!(res.status, 405);
        assert_eq!(res.body, r#"{"error":"method_not_allowed"}"#);
    }

    #[test]
    fn unknown_path_returns_not_found() {
        let res = handle_request("GET", "/does-not-exist");
        assert_eq!(res.status, 404);
        assert_eq!(res.body, r#"{"error":"not_found"}"#);
    }

    #[test]
    fn scheduled_is_a_noop_stub() {
        handle_scheduled("*/10 * * * *");
    }
}
