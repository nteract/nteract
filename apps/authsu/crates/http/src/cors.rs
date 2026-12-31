//! CORS preflight handling and response header decoration.
//!
//! CORS runs outermost before routing so allowed preflight `OPTIONS` requests
//! are answered with `204 No Content` rather than `405 Method Not Allowed`.

use authsu_input::config::{self, Env};

use crate::{Method, RequestMeta, Response};

const PREFLIGHT_MAX_AGE: &str = "600";
const CREDENTIALED_METHODS: &[&str] = &["GET", "POST", "PUT", "PATCH", "DELETE"];
const PUBLIC_METHODS: &[&str] = &["GET", "POST"];

/// CORS policy selected for a request path.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CorsPolicy {
    /// Default policy: allows the single configured `UI_ORIGIN` with credentials.
    Credentialed,
    /// Allows any origin (`*`), never with credentials.
    Public,
    /// Sends no CORS headers at all.
    None,
    /// Public when presenting `Authorization`, credentialed otherwise.
    Split,
}

/// Exact-path CORS policy table. Paths not listed default to [`CorsPolicy::Credentialed`].
#[derive(Debug, Default, Clone)]
pub struct CorsPaths {
    /// Paths served with [`CorsPolicy::Public`].
    pub public: &'static [&'static str],
    /// Paths served with [`CorsPolicy::Split`].
    pub split: &'static [&'static str],
    /// Paths served with [`CorsPolicy::None`].
    pub none: &'static [&'static str],
}

impl CorsPaths {
    /// Empty policy table where every path defaults to [`CorsPolicy::Credentialed`].
    pub const EMPTY: Self = Self {
        public: &[],
        split: &[],
        none: &[],
    };

    /// Resolve the CORS policy for `path` by exact match.
    #[must_use]
    pub fn policy_for(&self, path: &str) -> CorsPolicy {
        if self.public.contains(&path) {
            CorsPolicy::Public
        } else if self.split.contains(&path) {
            CorsPolicy::Split
        } else if self.none.contains(&path) {
            CorsPolicy::None
        } else {
            CorsPolicy::Credentialed
        }
    }
}

/// Outcome of evaluating CORS before routing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CorsDecision {
    /// Request was a CORS preflight and is answered immediately.
    ShortCircuit(Response),
    /// Request should proceed to routing; apply these headers to the final response.
    Continue(Vec<(String, String)>),
}

/// Evaluate CORS for an incoming request before routing.
#[must_use]
pub fn evaluate(req: &RequestMeta, paths: &CorsPaths, env: &dyn Env) -> CorsDecision {
    match paths.policy_for(&req.path) {
        CorsPolicy::None => CorsDecision::Continue(Vec::new()),
        CorsPolicy::Public => evaluate_public(req, false),
        CorsPolicy::Split => {
            let mut decision = if presents_bearer(req) {
                evaluate_public(req, true)
            } else {
                evaluate_credentialed(req, env)
            };
            append_vary(&mut decision, "Authorization");
            decision
        }
        CorsPolicy::Credentialed => evaluate_credentialed(req, env),
    }
}

/// Apply deferred CORS headers to a routed [`Response`].
pub fn apply_headers(response: &mut Response, headers: impl IntoIterator<Item = (String, String)>) {
    for (name, value) in headers {
        if name.eq_ignore_ascii_case("Vary") {
            response.append_header(name, value);
        } else {
            response.set_header(name, value);
        }
    }
}

fn append_vary(decision: &mut CorsDecision, header: &str) {
    match decision {
        CorsDecision::ShortCircuit(res) => res.append_header("Vary", header),
        CorsDecision::Continue(hdrs) => hdrs.push(("Vary".to_owned(), header.to_owned())),
    }
}

fn is_preflight(req: &RequestMeta) -> bool {
    req.parsed_method() == Some(Method::Options)
        && req
            .access_control_request_method
            .as_deref()
            .is_some_and(|m| !m.is_empty())
}

fn presents_bearer(req: &RequestMeta) -> bool {
    if !is_preflight(req) {
        return !req.authorization.is_empty();
    }
    req.access_control_request_headers
        .as_deref()
        .is_some_and(|hdrs| {
            hdrs.split(',')
                .any(|name| name.trim().eq_ignore_ascii_case("authorization"))
        })
}

fn evaluate_public(req: &RequestMeta, allow_authorization: bool) -> CorsDecision {
    if is_preflight(req) {
        let mut res = build_preflight(req, PUBLIC_METHODS, allow_authorization);
        res.set_header("Access-Control-Allow-Origin", "*");
        return CorsDecision::ShortCircuit(res);
    }

    CorsDecision::Continue(vec![(
        "Access-Control-Allow-Origin".to_owned(),
        "*".to_owned(),
    )])
}

fn evaluate_credentialed(req: &RequestMeta, env: &dyn Env) -> CorsDecision {
    let Some(origin) = req.origin.as_deref().filter(|o| !o.is_empty()) else {
        return CorsDecision::Continue(Vec::new());
    };

    let allowed = config::allowed_ui_origin(env);
    let matches = allowed.as_ref().is_some_and(|ui| ui.as_str() == origin);

    if !matches {
        return CorsDecision::Continue(vec![("Vary".to_owned(), "Origin".to_owned())]);
    }

    if is_preflight(req) {
        let mut res = build_preflight(req, CREDENTIALED_METHODS, false);
        res.append_header("Vary", "Origin");
        res.set_header("Access-Control-Allow-Origin", origin);
        res.set_header("Access-Control-Allow-Credentials", "true");
        return CorsDecision::ShortCircuit(res);
    }

    CorsDecision::Continue(vec![
        ("Vary".to_owned(), "Origin".to_owned()),
        ("Access-Control-Allow-Origin".to_owned(), origin.to_owned()),
        (
            "Access-Control-Allow-Credentials".to_owned(),
            "true".to_owned(),
        ),
    ])
}

fn build_preflight(
    req: &RequestMeta,
    allowed_methods: &[&str],
    allow_authorization: bool,
) -> Response {
    let mut res = Response::empty(204);
    res.append_header("Vary", "Access-Control-Request-Method");
    res.append_header("Vary", "Access-Control-Request-Headers");

    if let Some(method) = req.access_control_request_method.as_deref() {
        if allowed_methods.contains(&method) {
            res.set_header("Access-Control-Allow-Methods", method);
        }
    }

    if let Some(allowed_headers) = requested_headers(
        req.access_control_request_headers.as_deref().unwrap_or(""),
        allow_authorization,
    ) {
        res.set_header("Access-Control-Allow-Headers", allowed_headers);
    }

    res.set_header("Access-Control-Max-Age", PREFLIGHT_MAX_AGE);
    res
}

fn requested_headers(requested: &str, allow_authorization: bool) -> Option<&'static str> {
    let mut wants_authorization = false;
    for part in requested.split(',') {
        let name = part.trim();
        if name.is_empty() || name.eq_ignore_ascii_case("content-type") {
            continue;
        }
        if allow_authorization && name.eq_ignore_ascii_case("authorization") {
            wants_authorization = true;
            continue;
        }
        return None;
    }

    if wants_authorization {
        Some("Content-Type, Authorization")
    } else {
        Some("Content-Type")
    }
}

#[cfg(test)]
mod tests {
    use authsu_input::{Env, VAR_UI_ORIGIN};

    use super::{apply_headers, evaluate, CorsDecision, CorsPaths};
    use crate::{RequestMeta, Response};

    struct UiEnv(&'static str);

    impl Env for UiEnv {
        fn get(&self, name: &str) -> Option<String> {
            (name == VAR_UI_ORIGIN).then(|| self.0.to_owned())
        }
    }

    #[test]
    fn none_policy_emits_no_headers() {
        let paths = CorsPaths {
            none: &["/internal"],
            ..CorsPaths::EMPTY
        };
        let mut req = RequestMeta::get("/internal");
        req.origin = Some("https://app.susu.dev".to_owned());
        assert_eq!(
            evaluate(&req, &paths, &UiEnv("https://app.susu.dev")),
            CorsDecision::Continue(Vec::new())
        );
    }

    #[test]
    fn public_policy_allows_wildcard_and_preflight() -> Result<(), &'static str> {
        let paths = CorsPaths {
            public: &["/oauth/token"],
            ..CorsPaths::EMPTY
        };
        let env = UiEnv("https://app.susu.dev");

        let req = RequestMeta::get("/oauth/token");
        let CorsDecision::Continue(hdrs) = evaluate(&req, &paths, &env) else {
            return Err("ordinary requests must proceed to routing");
        };
        let mut res = Response::empty(200);
        apply_headers(&mut res, hdrs);
        assert_eq!(res.header("Access-Control-Allow-Origin"), Some("*"));
        assert_eq!(res.header("Access-Control-Allow-Credentials"), None);

        let mut preflight = RequestMeta::get("/oauth/token");
        preflight.method = "OPTIONS".to_owned();
        preflight.access_control_request_method = Some("POST".to_owned());
        let decision = evaluate(&preflight, &paths, &env);
        assert!(matches!(decision, CorsDecision::ShortCircuit(_)));
        if let CorsDecision::ShortCircuit(res) = decision {
            assert_eq!(res.status, 204);
            assert_eq!(res.header("Access-Control-Allow-Origin"), Some("*"));
            assert_eq!(res.header("Access-Control-Allow-Methods"), Some("POST"));
        }
        Ok(())
    }

    #[test]
    fn split_policy_varies_on_authorization() {
        let paths = CorsPaths {
            split: &["/api/me"],
            ..CorsPaths::EMPTY
        };
        let env = UiEnv("https://app.susu.dev");

        let mut bearer = RequestMeta::get("/api/me");
        bearer.authorization = vec!["Bearer tok".to_owned()];
        let decision = evaluate(&bearer, &paths, &env);
        assert!(matches!(decision, CorsDecision::Continue(_)));
        if let CorsDecision::Continue(hdrs) = decision {
            let mut res = Response::empty(200);
            apply_headers(&mut res, hdrs);
            assert_eq!(res.header("Access-Control-Allow-Origin"), Some("*"));
            assert_eq!(res.header("Vary"), Some("Authorization"));
        }
    }
}
