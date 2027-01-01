//! Display-text parsers matching `internal/input/text.go` and `primitives.go`.

use std::fmt;

use crate::unicode::Unicode;
use crate::InputError;

/// Bounds `AccountName` in UTF-8 bytes (`users.name`).
pub const MAX_ACCOUNT_NAME_BYTES: usize = 128;

/// Bounds `OrgName` in Unicode scalar values (`orgs.name`).
pub const MAX_ORG_NAME_RUNES: usize = 256;

/// Error code for a refused [`AccountName`].
pub const CODE_INVALID_NAME: &str = "invalid_name";

/// Error code for a refused [`OrgName`] or [`OrgNameChoice`].
pub const CODE_INVALID_ORG_NAME: &str = "invalid_org_name";

const DESC_INVALID_NAME: &str =
    "name must be 1 to 128 bytes of normalised text without control or formatting characters";
const DESC_INVALID_ORG_NAME: &str =
    "organization name must be 1 to 256 characters of normalised text without control characters or hidden formatting";

const PERSONAL_ORG_SUFFIX: &str = "'s org";
const MAX_RUNE_BYTES: usize = 4;
const ZERO_WIDTH_NON_JOINER: char = '\u{200c}';
const ZERO_WIDTH_JOINER: char = '\u{200d}';

#[derive(Clone, Copy)]
enum TextUnit {
    Bytes,
    Runes,
}

#[derive(Clone, Copy)]
struct TextRule {
    unit: TextUnit,
    max: usize,
    allow_empty: bool,
    identifying: bool,
}

/// The display name a person gives their account.
///
/// Identifying text admits no format character at all, joiners included.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AccountName(String);

impl AccountName {
    /// Parse display text of 1 to [`MAX_ACCOUNT_NAME_BYTES`] UTF-8 bytes.
    pub fn parse(raw: &str, unicode: &dyn Unicode) -> Result<Self, InputError> {
        let rule = TextRule {
            unit: TextUnit::Bytes,
            max: MAX_ACCOUNT_NAME_BYTES,
            allow_empty: false,
            identifying: true,
        };
        if !display_text(raw, rule, unicode) {
            return Err(InputError::new(CODE_INVALID_NAME, DESC_INVALID_NAME));
        }
        Ok(Self(raw.to_owned()))
    }

    /// Returns the name verbatim as parsed.
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for AccountName {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// The name of an organization or a sandbox.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct OrgName(String);

impl OrgName {
    /// Parse display text of 1 to [`MAX_ORG_NAME_RUNES`] Unicode scalar values.
    pub fn parse(raw: &str, unicode: &dyn Unicode) -> Result<Self, InputError> {
        let rule = TextRule {
            unit: TextUnit::Runes,
            max: MAX_ORG_NAME_RUNES,
            allow_empty: false,
            identifying: false,
        };
        if !display_text(raw, rule, unicode) {
            return Err(InputError::new(
                CODE_INVALID_ORG_NAME,
                DESC_INVALID_ORG_NAME,
            ));
        }
        Ok(Self(raw.to_owned()))
    }

    /// Default personal organization name (`"<name>'s org"`) for `name`.
    #[must_use]
    pub fn of(name: &AccountName) -> Self {
        Self(format!("{}{PERSONAL_ORG_SUFFIX}", name.as_str()))
    }

    /// Returns the name verbatim as parsed.
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for OrgName {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Optional organization name a registrant provides (`""` means default).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct OrgNameChoice(String);

impl OrgNameChoice {
    /// Accepts `""` as no choice; any non-empty value must parse as [`OrgName`].
    pub fn parse(raw: &str, unicode: &dyn Unicode) -> Result<Self, InputError> {
        if raw.is_empty() {
            return Ok(Self(String::new()));
        }
        let name = OrgName::parse(raw, unicode)?;
        Ok(Self(name.0))
    }

    /// Returns the choice verbatim (`""` when none was provided).
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// Returns the registrant's choice, or else [`OrgName::of`].
    #[must_use]
    pub fn or_name_of(&self, name: &AccountName) -> OrgName {
        if self.0.is_empty() {
            OrgName::of(name)
        } else {
            OrgName(self.0.clone())
        }
    }
}

fn display_text(s: &str, rule: TextRule, unicode: &dyn Unicode) -> bool {
    let byte_limit = match rule.unit {
        TextUnit::Bytes => rule.max,
        TextUnit::Runes => rule.max.saturating_mul(MAX_RUNE_BYTES),
    };
    if s.len() > byte_limit {
        return false;
    }
    if s.is_empty() {
        return rule.allow_empty;
    }
    if !showable(s, rule.identifying, unicode) || !unicode.is_nfc(s) {
        return false;
    }
    match rule.unit {
        TextUnit::Bytes => true,
        TextUnit::Runes => s.chars().count() <= rule.max,
    }
}

fn showable(s: &str, identifying: bool, unicode: &dyn Unicode) -> bool {
    let mut visible = false;
    for r in s.chars() {
        let joiner = !identifying && matches!(r, ZERO_WIDTH_NON_JOINER | ZERO_WIDTH_JOINER);
        let is_bad = r == char::REPLACEMENT_CHARACTER
            || r.is_control()
            || (!joiner && !r.is_ascii() && unicode.is_format(r));
        if is_bad {
            return false;
        }
        visible = visible || (!joiner && !is_go_space(r, unicode));
    }
    visible
}

pub(crate) fn is_go_space(r: char, unicode: &dyn Unicode) -> bool {
    if r.is_ascii() {
        matches!(r, '\t' | '\n' | '\x0b' | '\x0c' | '\r' | ' ')
    } else {
        matches!(r, '\u{0085}' | '\u{00a0}') || unicode.is_space_separator(r)
    }
}

#[cfg(test)]
mod tests {
    use super::{
        AccountName, OrgName, OrgNameChoice, CODE_INVALID_NAME, CODE_INVALID_ORG_NAME,
        MAX_ACCOUNT_NAME_BYTES, MAX_ORG_NAME_RUNES,
    };
    use crate::unicode::HostUnicode;

    #[test]
    fn account_name_enforces_bytes_nfc_and_no_joiners() {
        assert_eq!(
            AccountName::parse("Alice", &HostUnicode).map(|n| n.as_str().to_owned()),
            Ok("Alice".to_owned())
        );
        assert!(AccountName::parse(&"a".repeat(MAX_ACCOUNT_NAME_BYTES), &HostUnicode).is_ok());
        assert_eq!(
            AccountName::parse(&"a".repeat(MAX_ACCOUNT_NAME_BYTES + 1), &HostUnicode)
                .map_err(|e| e.code),
            Err(CODE_INVALID_NAME)
        );
        // NFD "e\u{0301}" is rejected; NFC "\u{00e9}" is accepted.
        assert_eq!(
            AccountName::parse("e\u{0301}", &HostUnicode).map_err(|e| e.code),
            Err(CODE_INVALID_NAME)
        );
        assert!(AccountName::parse("\u{00e9}", &HostUnicode).is_ok());
        // Identifying text refuses ZWJ/ZWNJ.
        assert_eq!(
            AccountName::parse("a\u{200d}b", &HostUnicode).map_err(|e| e.code),
            Err(CODE_INVALID_NAME)
        );
        assert_eq!(
            AccountName::parse("   ", &HostUnicode).map_err(|e| e.code),
            Err(CODE_INVALID_NAME)
        );
        assert_eq!(
            AccountName::parse("a\u{fffd}b", &HostUnicode).map_err(|e| e.code),
            Err(CODE_INVALID_NAME)
        );
        assert_eq!(
            AccountName::parse("a\0b", &HostUnicode).map_err(|e| e.code),
            Err(CODE_INVALID_NAME)
        );
    }

    #[test]
    fn org_name_and_choice_match_go_limits_and_default() {
        let alice = AccountName::parse("Alice", &HostUnicode).ok();
        let choice = OrgNameChoice::parse("", &HostUnicode).ok();
        assert_eq!(
            alice
                .as_ref()
                .zip(choice.as_ref())
                .map(|(a, c)| c.or_name_of(a).as_str().to_owned()),
            Some("Alice's org".to_owned())
        );

        let exact_runes = "\u{00e9}".repeat(MAX_ORG_NAME_RUNES);
        assert!(OrgName::parse(&exact_runes, &HostUnicode).is_ok());
        let too_many_runes = "\u{00e9}".repeat(MAX_ORG_NAME_RUNES + 1);
        assert_eq!(
            OrgName::parse(&too_many_runes, &HostUnicode).map_err(|e| e.code),
            Err(CODE_INVALID_ORG_NAME)
        );
        // Non-identifying text permits ZWJ/ZWNJ when visible content is present.
        assert!(OrgName::parse("a\u{200d}b", &HostUnicode).is_ok());
        assert_eq!(
            OrgName::parse("\u{200d}", &HostUnicode).map_err(|e| e.code),
            Err(CODE_INVALID_ORG_NAME)
        );
    }
}
