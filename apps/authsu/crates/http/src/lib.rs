//! Pure HTTP boundary types, prechecks, CORS, and JSON response formatting.
//!
//! Handlers operate on [`RequestMeta`] and return [`Response`] or [`ApiError`];
//! they never touch platform HTTP APIs directly.

pub mod apierr;
pub mod cors;
pub mod strict;

pub use apierr::{ApiError, ErrorKind};

use std::fmt;

use serde::{Deserialize, Serialize};

/// Default maximum request body and query string size in bytes (1 MiB).
pub const DEFAULT_MAX_BODY: usize = 1 << 20;

/// Maximum accepted URL path length in bytes before early refusal.
pub const MAX_PATH_BYTES: usize = 4096;

/// Known HTTP request method.
///
/// Variants are ordered alphabetically by their canonical uppercase name so
/// collections keyed by `Method` produce deterministic `Allow` headers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Method {
    /// `DELETE`
    Delete,
    /// `GET`
    Get,
    /// `HEAD`
    Head,
    /// `OPTIONS`
    Options,
    /// `PATCH`
    Patch,
    /// `POST`
    Post,
    /// `PUT`
    Put,
}

impl Method {
    /// Parse a canonical uppercase HTTP method token, or return `None` for
    /// unknown/unsupported methods.
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "DELETE" => Some(Self::Delete),
            "GET" => Some(Self::Get),
            "HEAD" => Some(Self::Head),
            "OPTIONS" => Some(Self::Options),
            "PATCH" => Some(Self::Patch),
            "POST" => Some(Self::Post),
            "PUT" => Some(Self::Put),
            _ => None,
        }
    }

    /// Canonical uppercase HTTP method name.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Delete => "DELETE",
            Self::Get => "GET",
            Self::Head => "HEAD",
            Self::Options => "OPTIONS",
            Self::Patch => "PATCH",
            Self::Post => "POST",
            Self::Put => "PUT",
        }
    }

    /// Whether this method is read-only (`GET` or `HEAD`).
    #[must_use]
    pub const fn is_safe(self) -> bool {
        matches!(self, Self::Get | Self::Head)
    }
}

impl fmt::Display for Method {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Content-Type an unsafe request to a route must carry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Media {
    /// Route does not require a specific `Content-Type` header.
    None,
    /// `application/json` (optionally with `charset=utf-8`).
    Json,
    /// `application/x-www-form-urlencoded` (optionally with `charset=utf-8`).
    Form,
    /// `image/png`, `image/jpeg`, or `image/webp` (no parameters).
    Image,
}

impl Media {
    const fn expected_description(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Json => "application/json",
            Self::Form => "application/x-www-form-urlencoded",
            Self::Image => "image/png, image/jpeg, or image/webp",
        }
    }
}

/// Error body format declared by a route.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorFormat {
    /// Standard authsu API envelope: `{"error":{"code","message"}}`.
    Api,
    /// RFC 6749 OAuth error envelope.
    OAuth,
    /// RFC 6750 Bearer resource error envelope.
    Bearer,
}

/// Maximum request body size a route allows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BodyLimit {
    /// Route accepts no request body (`0` bytes).
    None,
    /// Route accepts up to [`DEFAULT_MAX_BODY`] bytes.
    Default,
    /// Route accepts up to `n` bytes (clamped to [`DEFAULT_MAX_BODY`]).
    Bytes(usize),
}

impl BodyLimit {
    /// Effective byte limit for query strings and bodies.
    #[must_use]
    pub const fn query_limit(self) -> usize {
        match self {
            Self::None | Self::Default => DEFAULT_MAX_BODY,
            Self::Bytes(n) => clamp_body_limit(n),
        }
    }

    /// Effective byte limit for reading the request body.
    #[must_use]
    pub const fn body_limit(self) -> usize {
        match self {
            Self::None => 0,
            Self::Default => DEFAULT_MAX_BODY,
            Self::Bytes(n) => clamp_body_limit(n),
        }
    }
}

const fn clamp_body_limit(n: usize) -> usize {
    if n > DEFAULT_MAX_BODY {
        DEFAULT_MAX_BODY
    } else {
        n
    }
}

/// HTTP request metadata crossed from the Worker wrapper into Rust.
///
/// The request body is intentionally excluded here so routes that reject a
/// request during precheck (or take no body) never read or buffer it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RequestMeta {
    /// HTTP method (e.g. `"GET"`).
    pub method: String,
    /// URL pathname (e.g. `"/api/first-run"`).
    pub path: String,
    /// Raw URL query string without the leading `'?'`.
    #[serde(default)]
    pub raw_query: String,
    /// Value of the `Origin` header, if present.
    #[serde(default)]
    pub origin: Option<String>,
    /// `Content-Type` values; the Worker may combine duplicate wire headers.
    #[serde(default)]
    pub content_types: Vec<String>,
    /// Value of `Access-Control-Request-Method` (for CORS preflight).
    #[serde(default)]
    pub access_control_request_method: Option<String>,
    /// Value of `Access-Control-Request-Headers` (for CORS preflight).
    #[serde(default)]
    pub access_control_request_headers: Option<String>,
    /// `Authorization` values; the Worker may combine duplicate wire headers.
    #[serde(default)]
    pub authorization: Vec<String>,
    /// Cloudflare request ID (`Cf-Ray`), if present.
    #[serde(default)]
    pub cf_ray: Option<String>,
    /// Client IP (`CF-Connecting-IP`), if present.
    #[serde(default)]
    pub cf_connecting_ip: Option<String>,
    /// Cloudflare country code (`CF-IPCountry`), if present.
    #[serde(default)]
    pub cf_ipcountry: Option<String>,
    /// Request `User-Agent`, if present.
    #[serde(default)]
    pub user_agent: Option<String>,
}

impl RequestMeta {
    /// Construct a minimal GET request metadata value (useful in tests).
    #[must_use]
    pub fn get(path: impl Into<String>) -> Self {
        Self {
            method: "GET".to_owned(),
            path: path.into(),
            raw_query: String::new(),
            origin: None,
            content_types: Vec::new(),
            access_control_request_method: None,
            access_control_request_headers: None,
            authorization: Vec::new(),
            cf_ray: None,
            cf_connecting_ip: None,
            cf_ipcountry: None,
            user_agent: None,
        }
    }

    /// Parsed [`Method`] of this request, or `None` if unknown.
    #[must_use]
    pub fn parsed_method(&self) -> Option<Method> {
        Method::parse(&self.method)
    }
}

/// Structured server-side error log emitted by the HTTP boundary.
///
/// Carried back to the Worker runtime for `console.error` logging; never sent
/// to HTTP clients.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LogEvent {
    /// Stable error code (including internal codes redacted from the client).
    pub code: String,
    /// HTTP status code sent to the client.
    pub status: u16,
    /// Request HTTP method.
    pub method: String,
    /// Request pathname.
    pub path: String,
    /// Cloudflare request ID (`Cf-Ray`), if present.
    pub ray: Option<String>,
    /// Full internal diagnostic message, including underlying cause.
    pub detail: String,
}

/// Pure HTTP response produced by the application boundary.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Response {
    /// HTTP status code.
    pub status: u16,
    /// Response headers as `(name, value)` pairs.
    pub headers: Vec<(String, String)>,
    /// Raw response body bytes.
    pub body: Vec<u8>,
    /// Structured error logs to emit on the host.
    pub log_events: Vec<LogEvent>,
}

#[derive(Serialize)]
struct ErrorEnvelope<'a> {
    error: ErrorDetail<'a>,
}

#[derive(Serialize)]
struct ErrorDetail<'a> {
    code: &'a str,
    message: &'a str,
}

fn json_headers() -> Vec<(String, String)> {
    vec![
        ("Cache-Control".to_owned(), "no-store".to_owned()),
        (
            "Content-Type".to_owned(),
            "application/json; charset=utf-8".to_owned(),
        ),
    ]
}

impl Response {
    /// Construct an empty response with `Cache-Control: no-store`.
    #[must_use]
    pub fn empty(status: u16) -> Self {
        Self {
            status,
            headers: vec![("Cache-Control".to_owned(), "no-store".to_owned())],
            body: Vec::new(),
            log_events: Vec::new(),
        }
    }

    /// Construct a JSON response with `Content-Type: application/json; charset=utf-8`
    /// and `Cache-Control: no-store`.
    pub fn json<T: Serialize>(status: u16, value: &T) -> Result<Self, ApiError> {
        let body = serde_json::to_vec(value).map_err(|err| {
            ApiError::new(ErrorKind::Internal, "marshal_failed", "internal error")
                .with_cause(err.to_string())
        })?;
        Ok(Self {
            status,
            headers: json_headers(),
            body,
            log_events: Vec::new(),
        })
    }

    /// Turn a classified [`ApiError`] into a redacted JSON HTTP error response
    /// plus its full server-side [`LogEvent`].
    #[must_use]
    pub fn from_error(req: &RequestMeta, err: &ApiError) -> Self {
        let status = err.kind.status();
        let (client_code, client_message) = err.client_fields();

        let body = serde_json::to_vec(&ErrorEnvelope {
            error: ErrorDetail {
                code: client_code,
                message: client_message,
            },
        })
        .unwrap_or_else(|_| {
            br#"{"error":{"code":"internal","message":"internal error"}}"#.to_vec()
        });

        let log_event = LogEvent {
            code: err.code.to_owned(),
            status,
            method: req.method.clone(),
            path: req.path.clone(),
            ray: req.cf_ray.clone(),
            detail: err.to_string(),
        };

        let mut res = Self {
            status,
            headers: json_headers(),
            body,
            log_events: vec![log_event],
        };

        if err.kind == ErrorKind::Unauthorized {
            if let Some(challenge) = &err.challenge {
                res.set_header("WWW-Authenticate", challenge.as_ref());
            }
        }

        for (name, value) in &err.headers {
            res.set_header(*name, value.as_ref());
        }

        res
    }

    /// Set or replace all occurrences of a header (case-insensitive name match).
    pub fn set_header(&mut self, name: impl Into<String>, value: impl Into<String>) {
        let name = name.into();
        let mut replacement = Some(value.into());
        self.headers.retain_mut(|(k, existing)| {
            if !k.eq_ignore_ascii_case(&name) {
                return true;
            }
            if let Some(val) = replacement.take() {
                *existing = val;
                true
            } else {
                false
            }
        });
        if let Some(val) = replacement {
            self.headers.push((name, val));
        }
    }

    /// Append a header value (used for multi-valued headers such as `Vary`).
    pub fn append_header(&mut self, name: impl Into<String>, value: impl Into<String>) {
        self.headers.push((name.into(), value.into()));
    }

    /// Return the first header value matching `name` (case-insensitive).
    #[must_use]
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

/// Precheck a request against a matched route's media type and size bounds.
///
/// Runs before authentication and before reading any request body.
pub fn precheck_route(
    req: &RequestMeta,
    method: Method,
    media: Media,
    body_limit: BodyLimit,
) -> Result<(), ApiError> {
    if !method.is_safe() && media != Media::None && !has_media_type(&req.content_types, media) {
        return Err(ApiError::new(
            ErrorKind::UnsupportedMediaType,
            "unsupported_media_type",
            format!(
                "request Content-Type must be {}",
                media.expected_description()
            ),
        ));
    }

    if req.raw_query.len() > body_limit.query_limit() {
        return Err(ApiError::new(
            ErrorKind::PayloadTooLarge,
            "query_too_large",
            "request query string is too large",
        ));
    }

    Ok(())
}

/// Construct a 404 Not Found [`ApiError`] for an unmatched route.
#[must_use]
pub fn not_found_error() -> ApiError {
    ApiError::new(ErrorKind::NotFound, "not_found", "no such route")
}

/// Construct a 405 Method Not Allowed [`ApiError`] with the sorted `Allow` header.
#[must_use]
pub fn method_not_allowed_error(allowed_methods: &[&str]) -> ApiError {
    ApiError::new(
        ErrorKind::MethodNotAllowed,
        "method_not_allowed",
        "method not allowed",
    )
    .with_header("Allow", allowed_methods.join(", "))
}

/// Construct a 413 Payload Too Large [`ApiError`] when a request body exceeds its limit.
#[must_use]
pub fn body_too_large_error() -> ApiError {
    ApiError::new(
        ErrorKind::PayloadTooLarge,
        "body_too_large",
        "request body is too large",
    )
}

/// Construct a 500 Internal Server Error [`ApiError`] when reading a request body fails.
#[must_use]
pub fn body_read_failed_error(cause: impl Into<String>) -> ApiError {
    ApiError::new(
        ErrorKind::Internal,
        "body_read_failed",
        "request body could not be read",
    )
    .with_cause(cause)
}

/// Construct a 404 Not Found response for an unmatched route.
#[must_use]
pub fn not_found(req: &RequestMeta) -> Response {
    Response::from_error(req, &not_found_error())
}

/// Construct a 405 Method Not Allowed response with the sorted `Allow` header.
#[must_use]
pub fn method_not_allowed(req: &RequestMeta, allowed_methods: &[&str]) -> Response {
    Response::from_error(req, &method_not_allowed_error(allowed_methods))
}

/// Validate that `values` contains exactly one `Content-Type` header matching `media`.
#[must_use]
pub fn has_media_type(values: &[String], media: Media) -> bool {
    let [raw] = values else {
        return false;
    };

    let (media_type, params) = match raw.split_once(';') {
        Some((mt, p)) => (mt.trim(), Some(p)),
        None => (raw.trim(), None),
    };

    match media {
        Media::None => true,
        Media::Image => {
            params.is_none()
                && (media_type.eq_ignore_ascii_case("image/png")
                    || media_type.eq_ignore_ascii_case("image/jpeg")
                    || media_type.eq_ignore_ascii_case("image/webp"))
        }
        Media::Json => {
            media_type.eq_ignore_ascii_case("application/json") && valid_utf8_params(params)
        }
        Media::Form => {
            media_type.eq_ignore_ascii_case("application/x-www-form-urlencoded")
                && valid_utf8_params(params)
        }
    }
}

fn valid_utf8_params(params: Option<&str>) -> bool {
    match params {
        None => true,
        Some(p) => p.trim().eq_ignore_ascii_case("charset=utf-8"),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        has_media_type, precheck_route, ApiError, BodyLimit, ErrorKind, Media, Method, RequestMeta,
        Response, DEFAULT_MAX_BODY,
    };

    #[test]
    fn method_parse_and_ordering() {
        assert_eq!(Method::parse("GET"), Some(Method::Get));
        assert_eq!(Method::parse("OPTIONS"), Some(Method::Options));
        assert_eq!(Method::parse("get"), None);
        assert_eq!(Method::parse("PROPFIND"), None);
        assert!(Method::Get.is_safe());
        assert!(Method::Head.is_safe());
        assert!(!Method::Post.is_safe());
        assert!(Method::Delete < Method::Get);
        assert!(Method::Get < Method::Post);
    }

    #[test]
    fn body_limit_clamps_to_default_max() {
        assert_eq!(BodyLimit::None.body_limit(), 0);
        assert_eq!(BodyLimit::None.query_limit(), DEFAULT_MAX_BODY);
        assert_eq!(BodyLimit::Bytes(512).body_limit(), 512);
        assert_eq!(BodyLimit::Bytes(512).query_limit(), 512);
        assert_eq!(
            BodyLimit::Bytes(DEFAULT_MAX_BODY + 100).body_limit(),
            DEFAULT_MAX_BODY
        );
    }

    #[test]
    fn has_media_type_validates_strictly() {
        assert!(has_media_type(
            &["application/json".to_owned()],
            Media::Json
        ));
        assert!(has_media_type(
            &["APPLICATION/JSON; charset=UTF-8".to_owned()],
            Media::Json
        ));
        assert!(!has_media_type(&[], Media::Json));
        assert!(!has_media_type(
            &["application/json".to_owned(), "application/json".to_owned()],
            Media::Json
        ));
        assert!(!has_media_type(
            &["application/json; charset=utf-8; charset=utf-8".to_owned()],
            Media::Json
        ));
        assert!(!has_media_type(
            &["application/json; charset=latin1".to_owned()],
            Media::Json
        ));
        assert!(!has_media_type(
            &["application/json, application/json".to_owned()],
            Media::Json
        ));
        assert!(has_media_type(&["image/webp".to_owned()], Media::Image));
        assert!(!has_media_type(
            &["image/png; charset=utf-8".to_owned()],
            Media::Image
        ));
    }

    #[test]
    fn response_set_header_replaces_duplicates() {
        let mut res = Response::empty(200);
        res.append_header("X-Test", "one");
        res.append_header("x-test", "two");
        res.set_header("X-Test", "three");
        let values: Vec<&str> = res
            .headers
            .iter()
            .filter(|(k, _)| k.eq_ignore_ascii_case("x-test"))
            .map(|(_, v)| v.as_str())
            .collect();
        assert_eq!(values, vec!["three"]);
    }

    #[test]
    fn response_from_error_redacts_internal_and_attaches_challenge() {
        let req = RequestMeta::get("/test");
        let internal = ApiError::new(ErrorKind::Internal, "db_defect", "secret detail")
            .with_cause("sql error");
        let res = Response::from_error(&req, &internal);
        assert_eq!(res.status, 500);
        assert_eq!(
            res.body,
            br#"{"error":{"code":"internal","message":"internal error"}}"#
        );
        assert_eq!(res.log_events.len(), 1);
        assert_eq!(res.log_events[0].code, "db_defect");

        let unauth = ApiError::new(ErrorKind::Unauthorized, "unauth", "sign in")
            .with_challenge("Bearer realm=\"authsu\"");
        let res = Response::from_error(&req, &unauth);
        assert_eq!(res.status, 401);
        assert_eq!(
            res.header("WWW-Authenticate"),
            Some("Bearer realm=\"authsu\"")
        );

        let misconf = ApiError::new(ErrorKind::Misconfigured, "missing_secret", "secret missing")
            .with_cause("raw detail");
        let res = Response::from_error(&req, &misconf);
        assert_eq!(res.status, 500);
        assert_eq!(
            res.body,
            br#"{"error":{"code":"missing_secret","message":"secret missing"}}"#
        );
        assert_eq!(res.log_events.len(), 1);
        assert_eq!(res.log_events[0].code, "missing_secret");
    }

    #[test]
    fn precheck_route_enforces_media_and_query_bounds() {
        let mut post = RequestMeta::get("/items");
        post.method = "POST".to_owned();
        assert_eq!(
            precheck_route(&post, Method::Post, Media::Json, BodyLimit::Default)
                .map_err(|e| e.kind),
            Err(ErrorKind::UnsupportedMediaType)
        );
        assert!(precheck_route(&post, Method::Post, Media::None, BodyLimit::Default).is_ok());

        post.content_types = vec!["application/json".to_owned()];
        post.raw_query = "x".repeat(65);
        assert_eq!(
            precheck_route(&post, Method::Post, Media::Json, BodyLimit::Bytes(64))
                .map_err(|e| e.kind),
            Err(ErrorKind::PayloadTooLarge)
        );
    }
}
