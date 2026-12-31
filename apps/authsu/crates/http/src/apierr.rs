//! Structured, client-safe HTTP errors.
//!
//! Handlers return [`ApiError`]; the HTTP boundary turns it into an HTTP status
//! and JSON body while keeping internal causes for server logs only.

use std::borrow::Cow;
use std::fmt;

use authsu_input::InputError;

/// Classifies an error and selects its HTTP status code.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ErrorKind {
    /// 500 Internal Server Error. Client responses are always redacted.
    Internal,
    /// 500 Internal Server Error caused by deployment misconfiguration.
    /// The fixed `code` and `message` are returned verbatim to clients.
    Misconfigured,
    /// 400 Bad Request.
    BadRequest,
    /// 401 Unauthorized.
    Unauthorized,
    /// 403 Forbidden.
    Forbidden,
    /// 404 Not Found.
    NotFound,
    /// 405 Method Not Allowed.
    MethodNotAllowed,
    /// 409 Conflict.
    Conflict,
    /// 413 Payload Too Large.
    PayloadTooLarge,
    /// 415 Unsupported Media Type.
    UnsupportedMediaType,
    /// 429 Too Many Requests.
    RateLimited,
    /// 503 Service Unavailable.
    Unavailable,
}

impl ErrorKind {
    /// HTTP status code corresponding to this error kind.
    #[must_use]
    pub const fn status(self) -> u16 {
        match self {
            Self::Internal | Self::Misconfigured => 500,
            Self::BadRequest => 400,
            Self::Unauthorized => 401,
            Self::Forbidden => 403,
            Self::NotFound => 404,
            Self::MethodNotAllowed => 405,
            Self::Conflict => 409,
            Self::PayloadTooLarge => 413,
            Self::UnsupportedMediaType => 415,
            Self::RateLimited => 429,
            Self::Unavailable => 503,
        }
    }
}

/// A classified application error.
///
/// `message` must be fixed, client-safe text (never raw underlying error text).
/// Attach diagnostic detail via [`ApiError::with_cause`], which is logged only
/// and never sent to clients.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApiError {
    /// Error category determining HTTP status and redaction behavior.
    pub kind: ErrorKind,
    /// Stable machine-readable error code.
    pub code: &'static str,
    /// Client-safe description (redacted when `kind == ErrorKind::Internal`).
    pub message: Cow<'static, str>,
    /// Optional `WWW-Authenticate` header value for 401 responses.
    pub challenge: Option<Cow<'static, str>>,
    /// Additional response headers attached to the error response (e.g. `Allow`).
    pub headers: Vec<(&'static str, Cow<'static, str>)>,
    /// Internal diagnostic cause for logs only; never serialized to clients.
    pub cause: Option<String>,
}

impl ApiError {
    /// Construct a classified error with no internal cause.
    #[must_use]
    pub fn new(kind: ErrorKind, code: &'static str, message: impl Into<Cow<'static, str>>) -> Self {
        Self {
            kind,
            code,
            message: message.into(),
            challenge: None,
            headers: Vec::new(),
            cause: None,
        }
    }

    /// Attach an internal diagnostic cause (logged only, never sent to clients).
    #[must_use]
    pub fn with_cause(mut self, cause: impl Into<String>) -> Self {
        self.cause = Some(cause.into());
        self
    }

    /// Attach a `WWW-Authenticate` challenge value for 401 responses.
    #[must_use]
    pub fn with_challenge(mut self, challenge: impl Into<Cow<'static, str>>) -> Self {
        self.challenge = Some(challenge.into());
        self
    }

    /// Attach a response header to the rendered error response (e.g. `Allow`).
    #[must_use]
    pub fn with_header(mut self, name: &'static str, value: impl Into<Cow<'static, str>>) -> Self {
        self.headers.push((name, value.into()));
        self
    }

    /// Returns the client-safe `(code, message)` pair, redacting internal errors.
    #[must_use]
    pub fn client_fields(&self) -> (&str, &str) {
        if self.kind == ErrorKind::Internal {
            ("internal", "internal error")
        } else {
            (self.code, self.message.as_ref())
        }
    }
}

impl From<InputError> for ApiError {
    fn from(err: InputError) -> Self {
        Self::new(ErrorKind::BadRequest, err.code, err.message)
    }
}

impl fmt::Display for ApiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.cause {
            Some(cause) => write!(f, "{}: {}: {cause}", self.code, self.message),
            None => write!(f, "{}: {}", self.code, self.message),
        }
    }
}

impl std::error::Error for ApiError {}
