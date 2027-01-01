//! Route declarations, access metadata, and the async request-dispatch boundary.
//!
//! Every feature declares its endpoints as [`RouteSpec`] values with explicit
//! [`Credential`], [`Media`], [`BodyLimit`], and [`ErrorFormat`]. Rust enums
//! make omitting a credential or handler unrepresentable at compile time.

pub mod challenge;
pub mod crypto;
pub mod webauthn;

use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;

use authsu_http::{
    self, ApiError, BodyLimit, ErrorFormat, ErrorKind, Media, Method, RequestMeta, Response,
};
use authsu_input::{Env, Unicode};
use authsu_store::{Store, StoreError};
use thiserror::Error;

#[cfg(not(target_arch = "wasm32"))]
pub use crypto::HostCrypto;
pub use crypto::{Crypto, CryptoError};

/// Failure returned by a [`RequestBody`] port while reading a bounded body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BodyReadError {
    /// Request body exceeded the route's byte limit.
    TooLarge,
    /// Underlying stream or host-bridge failure.
    Failed(String),
}

/// Boxed future returned by [`RequestBody::read`].
pub type BodyFuture<'a> = Pin<Box<dyn Future<Output = Result<Vec<u8>, BodyReadError>> + 'a>>;

/// Asynchronous bounded request body reader port.
///
/// Implemented by `authsu-worker` over the incoming Fetch `Request.body`
/// stream and by host tests over in-memory byte buffers or fakes.
pub trait RequestBody {
    /// Read the request body up to `limit` bytes.
    fn read<'a>(&'a self, limit: usize) -> BodyFuture<'a>;
}

/// Proof of identity a route requires from its caller.
///
/// There is intentionally no default or zero value: every route must declare
/// its credential policy explicitly.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Credential {
    /// Open to any caller; never reads cookies, `Authorization`, or the
    /// credential store.
    None,
}

/// Failure returned by a [`Clock`] port when reading wall-clock time fails.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("clock error: {0}")]
pub struct ClockError(pub String);

/// Reads the current wall-clock time as Unix seconds.
///
/// Implemented by `authsu-worker` over JS `Date.now()` and by host tests over
/// deterministic fake clocks.
pub trait Clock {
    /// Current Unix timestamp in seconds.
    fn now_unix(&self) -> Result<i64, ClockError>;
}

/// Map a [`ClockError`] into a redacted HTTP 500 [`ApiError`].
#[must_use]
pub fn map_clock_error(err: ClockError) -> ApiError {
    ApiError::new(ErrorKind::Internal, "clock_failed", "internal error").with_cause(err.0)
}

/// Request context passed to every matched route handler.
pub struct RequestContext<'a> {
    /// HTTP request metadata; route prechecks enforce applicable limits.
    pub req: &'a RequestMeta,
    /// Lazy deployment environment reader.
    pub env: &'a dyn Env,
    /// Wall-clock Unix-seconds port.
    pub clock: &'a dyn Clock,
    /// Platform crypto port (CSPRNG and P-256 curve validation).
    pub crypto: &'a dyn Crypto,
    /// Platform Unicode port (NFC normalization and General Category queries).
    pub unicode: &'a dyn Unicode,
    /// Typed async database store.
    pub store: Store<'a>,
}

/// Complete declaration of one HTTP method on one path, parameterized by a
/// lightweight `Copy` handler key `H` (typically a route-ID enum).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RouteSpec<H> {
    /// Allowed HTTP method.
    pub method: Method,
    /// Exact URL path (must start with `'/'`).
    pub path: &'static str,
    /// Maximum request body and query size.
    pub body_limit: BodyLimit,
    /// Required `Content-Type` for unsafe methods.
    pub media: Media,
    /// Error body format for this route.
    pub errors: ErrorFormat,
    /// Required caller credential.
    pub credential: Credential,
    /// Handler key used by the application composition root to dispatch.
    pub handle: H,
}

impl RouteSpec<()> {
    /// Attach a handler key `handle` to this route's metadata.
    #[must_use]
    pub const fn with_handle<T>(self, handle: T) -> RouteSpec<T> {
        RouteSpec {
            method: self.method,
            path: self.path,
            body_limit: self.body_limit,
            media: self.media,
            errors: self.errors,
            credential: self.credential,
            handle,
        }
    }
}

/// Map a transport-agnostic [`StoreError`] into an HTTP [`ApiError`].
#[must_use]
pub fn map_store_error(err: StoreError) -> ApiError {
    match err {
        StoreError::Unavailable {
            code,
            message,
            cause,
        } => ApiError::new(ErrorKind::Unavailable, code, message).with_cause(cause),
        StoreError::Defect { code, cause } => {
            ApiError::new(ErrorKind::Internal, code, "internal error").with_cause(cause)
        }
        StoreError::Conflict { cause } => {
            ApiError::new(ErrorKind::Conflict, "conflict", "resource conflict").with_cause(cause)
        }
    }
}

/// Errors detected when constructing a [`RouteTable`].
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum RouteTableError {
    /// Route path did not start with `'/'`.
    #[error("route {method} {path:?}: path must start with '/'")]
    InvalidPath {
        /// HTTP method.
        method: Method,
        /// Invalid path.
        path: &'static str,
    },
    /// Route declared a method reserved for transport handling (e.g. `OPTIONS`).
    #[error("route {method} {path:?}: unsupported HTTP method")]
    InvalidMethod {
        /// Invalid method.
        method: Method,
        /// Route path.
        path: &'static str,
    },
    /// Duplicate `(method, path)` route registration.
    #[error("route {method} {path:?} is declared twice")]
    DuplicateRoute {
        /// HTTP method.
        method: Method,
        /// Route path.
        path: &'static str,
    },
    /// Safe method (`GET`/`HEAD`) declared a non-JSON body media type.
    #[error("route {method} {path:?}: GET/HEAD routes have no body so Media must be Json")]
    MediaOnSafeMethod {
        /// HTTP method.
        method: Method,
        /// Route path.
        path: &'static str,
    },
}

struct PathGroup<H> {
    allowed_methods: Vec<&'static str>,
    routes: BTreeMap<Method, RouteSpec<H>>,
}

/// Validated, immutable routing table grouped by exact path.
pub struct RouteTable<H> {
    paths: BTreeMap<&'static str, PathGroup<H>>,
}

impl<H> Default for RouteTable<H> {
    fn default() -> Self {
        Self::empty()
    }
}

impl<H> RouteTable<H> {
    /// Construct an empty routing table.
    #[must_use]
    pub const fn empty() -> Self {
        Self {
            paths: BTreeMap::new(),
        }
    }
}

impl<H: Copy> RouteTable<H> {
    /// Validate and index `specs` by path and method.
    pub fn new(specs: impl IntoIterator<Item = RouteSpec<H>>) -> Result<Self, RouteTableError> {
        let mut paths: BTreeMap<&'static str, PathGroup<H>> = BTreeMap::new();

        for spec in specs {
            validate_spec(&spec)?;
            let group = paths.entry(spec.path).or_insert_with(|| PathGroup {
                allowed_methods: Vec::new(),
                routes: BTreeMap::new(),
            });
            if group.routes.insert(spec.method, spec).is_some() {
                return Err(RouteTableError::DuplicateRoute {
                    method: spec.method,
                    path: spec.path,
                });
            }
        }

        for group in paths.values_mut() {
            group.allowed_methods = group.routes.keys().map(|m| m.as_str()).collect();
        }

        Ok(Self { paths })
    }

    /// Match a request, enforce route prechecks and credentials, and return
    /// the matched [`RouteSpec`] or an [`ApiError`].
    pub fn resolve(&self, ctx: &RequestContext<'_>) -> Result<&RouteSpec<H>, ApiError> {
        // Bound path length before map lookup.
        if ctx.req.path.len() > authsu_http::MAX_PATH_BYTES {
            return Err(authsu_http::not_found_error());
        }

        let Some(group) = self.paths.get(ctx.req.path.as_str()) else {
            return Err(authsu_http::not_found_error());
        };

        let Some(spec) = ctx
            .req
            .parsed_method()
            .and_then(|method| group.routes.get(&method))
        else {
            return Err(authsu_http::method_not_allowed_error(
                &group.allowed_methods,
            ));
        };

        authsu_http::precheck_route(ctx.req, spec.method, spec.media, spec.body_limit)?;

        // Credential enforcement boundary.
        match spec.credential {
            Credential::None => {}
        }

        Ok(spec)
    }

    /// Resolve a request, enforce its body limit, and invoke `run` with the
    /// matched handler key and read body bytes, turning any returned [`ApiError`]
    /// into a redacted [`Response`].
    pub async fn dispatch<'a, 'b, F, Fut>(
        &self,
        ctx: &'a RequestContext<'b>,
        body: &dyn RequestBody,
        run: F,
    ) -> Response
    where
        F: FnOnce(H, &'a RequestContext<'b>, Vec<u8>) -> Fut,
        Fut: Future<Output = Result<Response, ApiError>>,
    {
        let result = match self.resolve(ctx) {
            Ok(spec) => match body.read(spec.body_limit.body_limit()).await {
                Ok(bytes) => run(spec.handle, ctx, bytes).await,
                Err(BodyReadError::TooLarge) => Err(authsu_http::body_too_large_error()),
                Err(BodyReadError::Failed(cause)) => {
                    Err(authsu_http::body_read_failed_error(cause))
                }
            },
            Err(err) => Err(err),
        };

        match result {
            Ok(resp) => resp,
            Err(err) => Response::from_error(ctx.req, &err),
        }
    }
}

fn validate_spec<H>(spec: &RouteSpec<H>) -> Result<(), RouteTableError> {
    if spec.method == Method::Options {
        return Err(RouteTableError::InvalidMethod {
            method: spec.method,
            path: spec.path,
        });
    }
    if !spec.path.starts_with('/') {
        return Err(RouteTableError::InvalidPath {
            method: spec.method,
            path: spec.path,
        });
    }
    if spec.method.is_safe() && spec.media != Media::Json {
        return Err(RouteTableError::MediaOnSafeMethod {
            method: spec.method,
            path: spec.path,
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use authsu_http::{BodyLimit, ErrorFormat, ErrorKind, Media, Method};
    use authsu_store::StoreError;

    use super::{map_store_error, Credential, RouteSpec, RouteTable, RouteTableError};

    const fn spec(method: Method, path: &'static str, media: Media) -> RouteSpec<()> {
        RouteSpec {
            method,
            path,
            body_limit: BodyLimit::None,
            media,
            errors: ErrorFormat::Api,
            credential: Credential::None,
            handle: (),
        }
    }

    #[test]
    fn route_table_validates_specs() {
        assert_eq!(
            RouteTable::new([spec(Method::Options, "/a", Media::Json)]).err(),
            Some(RouteTableError::InvalidMethod {
                method: Method::Options,
                path: "/a",
            })
        );
        assert_eq!(
            RouteTable::new([spec(Method::Get, "no-slash", Media::Json)]).err(),
            Some(RouteTableError::InvalidPath {
                method: Method::Get,
                path: "no-slash",
            })
        );
        assert_eq!(
            RouteTable::new([spec(Method::Get, "/a", Media::Form)]).err(),
            Some(RouteTableError::MediaOnSafeMethod {
                method: Method::Get,
                path: "/a",
            })
        );
        assert_eq!(
            RouteTable::new([
                spec(Method::Get, "/a", Media::Json),
                spec(Method::Get, "/a", Media::Json),
            ])
            .err(),
            Some(RouteTableError::DuplicateRoute {
                method: Method::Get,
                path: "/a",
            })
        );
    }

    #[test]
    fn map_store_error_preserves_classification() {
        let unavail = map_store_error(StoreError::Unavailable {
            code: "db_down",
            message: "try later",
            cause: "timeout".to_owned(),
        });
        assert_eq!(unavail.kind, ErrorKind::Unavailable);
        assert_eq!(unavail.code, "db_down");

        let defect = map_store_error(StoreError::Defect {
            code: "bad_row",
            cause: "extra col".to_owned(),
        });
        assert_eq!(defect.kind, ErrorKind::Internal);
        assert_eq!(defect.client_fields(), ("internal", "internal error"));

        let conflict = map_store_error(StoreError::Conflict {
            cause: "unique".to_owned(),
        });
        assert_eq!(conflict.kind, ErrorKind::Conflict);
    }
}
