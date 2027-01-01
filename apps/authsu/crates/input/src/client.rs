//! Caller observation sanitization matching `internal/input/client.go`.

use std::collections::BTreeMap;

/// Maximum byte length of `audit_events.ip`.
pub const MAX_CLIENT_IP_BYTES: usize = 64;

/// Maximum byte length of `audit_events.user_agent`.
pub const MAX_CLIENT_USER_AGENT_BYTES: usize = 512;

/// Maximum byte length of `audit_events.ray_id`.
pub const MAX_CLIENT_RAY_BYTES: usize = 64;

/// Maximum byte length of `audit_events.country`.
pub const MAX_CLIENT_COUNTRY_BYTES: usize = 8;

/// Maximum byte length of serialized `audit_events.client` JSON.
pub const MAX_CLIENT_DETAIL_BYTES: usize = 1024;

const UNREPORTED: &str = "<undefined>";

/// Unparsed caller observations collected at the HTTP boundary.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ClientFacts<'a> {
    /// Connection IP address.
    pub ip: &'a str,
    /// `User-Agent` header value.
    pub user_agent: &'a str,
    /// `Cf-Ray` request identifier.
    pub ray: &'a str,
    /// Two-letter country code from Cloudflare edge metadata.
    pub country: &'a str,
    /// Additional edge facts.
    pub detail: Option<&'a BTreeMap<String, String>>,
}

/// Sanitized caller observations ready to store in `audit_events`.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Client {
    ip: String,
    user_agent: String,
    ray: String,
    country: String,
    detail: String,
}

impl Client {
    /// Keep each fact that is printable and within its schema bound.
    #[must_use]
    pub fn parse(facts: ClientFacts<'_>) -> Self {
        Self {
            ip: keep(facts.ip, MAX_CLIENT_IP_BYTES),
            user_agent: keep_capped(facts.user_agent, MAX_CLIENT_USER_AGENT_BYTES),
            ray: keep(facts.ray, MAX_CLIENT_RAY_BYTES),
            country: keep(facts.country, MAX_CLIENT_COUNTRY_BYTES),
            detail: detail_json(facts.detail),
        }
    }

    /// Sanitized IP address, or `""`.
    #[must_use]
    pub fn ip(&self) -> &str {
        &self.ip
    }

    /// Sanitized `User-Agent` (truncated at a UTF-8 boundary if oversized), or `""`.
    #[must_use]
    pub fn user_agent(&self) -> &str {
        &self.user_agent
    }

    /// Sanitized `Cf-Ray`, or `""`.
    #[must_use]
    pub fn ray(&self) -> &str {
        &self.ray
    }

    /// Sanitized country code, or `""`.
    #[must_use]
    pub fn country(&self) -> &str {
        &self.country
    }

    /// Sanitized JSON object of edge facts, or `""`.
    #[must_use]
    pub fn detail(&self) -> &str {
        &self.detail
    }
}

fn printable(s: &str) -> bool {
    if s.is_empty() || s == UNREPORTED {
        return false;
    }
    s.chars()
        .all(|r| !(r < ' ' || r == '\x7f' || ('\u{80}'..'\u{a0}').contains(&r)))
}

fn keep(s: &str, limit: usize) -> String {
    if s.len() > limit || !printable(s) {
        String::new()
    } else {
        s.to_owned()
    }
}

fn keep_capped(s: &str, limit: usize) -> String {
    if !printable(s) {
        return String::new();
    }
    if s.len() <= limit {
        return s.to_owned();
    }
    let mut cut = limit;
    while cut > 0 && !s.is_char_boundary(cut) {
        cut -= 1;
    }
    s[..cut].to_owned()
}

fn detail_json(detail: Option<&BTreeMap<String, String>>) -> String {
    let Some(detail) = detail else {
        return String::new();
    };
    let kept: BTreeMap<&str, &str> = detail
        .iter()
        .filter(|(k, v)| {
            k.len() <= MAX_CLIENT_RAY_BYTES
                && printable(k)
                && v.len() <= MAX_CLIENT_RAY_BYTES
                && printable(v)
        })
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    if kept.is_empty() {
        return String::new();
    }
    let Ok(encoded) = serde_json::to_string(&kept) else {
        return String::new();
    };
    if encoded.len() > MAX_CLIENT_DETAIL_BYTES {
        String::new()
    } else {
        encoded
    }
}

#[cfg(test)]
mod tests {
    use super::{Client, ClientFacts, MAX_CLIENT_USER_AGENT_BYTES};

    #[test]
    fn sanitizes_drops_controls_and_caps_user_agent() {
        let long_ua = "\u{00e9}".repeat(MAX_CLIENT_USER_AGENT_BYTES);
        let client = Client::parse(ClientFacts {
            ip: "203.0.113.1",
            user_agent: &long_ua,
            ray: "<undefined>",
            country: "US\n",
            detail: None,
        });
        assert_eq!(client.ip(), "203.0.113.1");
        assert!(client.user_agent().len() <= MAX_CLIENT_USER_AGENT_BYTES);
        assert_eq!(client.user_agent().len() % 2, 0);
        assert_eq!(client.ray(), "");
        assert_eq!(client.country(), "");
        assert_eq!(client.detail(), "");
    }
}
