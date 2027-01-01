//! Unicode NFC and General Category port.
//!
//! Keeps large Unicode lookup tables out of the WASM binary:
//! - In WASM (`workerd`), `worker/index.ts` delegates to `String.prototype.normalize("NFC")`
//!   and V8's built-in Unicode property regexes (`\p{Cf}`, `\p{Zs}`, `\p{L}`, `\p{Nd}`).
//! - On native hosts (`cargo test`), [`HostUnicode`] uses `unicode-normalization`
//!   and `unicode-general-category`.

/// Platform Unicode operations used by domain text parsers and monogram derivation.
pub trait Unicode {
    /// Return `s` normalized to Unicode Normalization Form C (NFC).
    fn normalize_nfc(&self, s: &str) -> String;

    /// Return `true` if `s` is already in Unicode NFC form.
    fn is_nfc(&self, s: &str) -> bool {
        self.normalize_nfc(s) == s
    }

    /// Return `true` if `ch` has Unicode General Category `Cf` (Format).
    fn is_format(&self, ch: char) -> bool;

    /// Return `true` if `ch` has Unicode General Category `Zs` (Space_Separator).
    fn is_space_separator(&self, ch: char) -> bool;

    /// Return `true` if `ch` has Unicode General Category `L` (Letter) or `Nd` (Decimal_Number).
    fn is_letter_or_digit(&self, ch: char) -> bool;
}

/// Native host implementation backed by `unicode-normalization` and `unicode-general-category`.
#[cfg(not(target_arch = "wasm32"))]
#[derive(Debug, Default, Clone, Copy)]
pub struct HostUnicode;

#[cfg(not(target_arch = "wasm32"))]
impl Unicode for HostUnicode {
    fn normalize_nfc(&self, s: &str) -> String {
        use unicode_normalization::UnicodeNormalization;
        s.nfc().collect()
    }

    fn is_nfc(&self, s: &str) -> bool {
        unicode_normalization::is_nfc(s)
    }

    fn is_format(&self, ch: char) -> bool {
        use unicode_general_category::{get_general_category, GeneralCategory};
        get_general_category(ch) == GeneralCategory::Format
    }

    fn is_space_separator(&self, ch: char) -> bool {
        use unicode_general_category::{get_general_category, GeneralCategory};
        get_general_category(ch) == GeneralCategory::SpaceSeparator
    }

    fn is_letter_or_digit(&self, ch: char) -> bool {
        use unicode_general_category::{get_general_category, GeneralCategory};
        matches!(
            get_general_category(ch),
            GeneralCategory::UppercaseLetter
                | GeneralCategory::LowercaseLetter
                | GeneralCategory::TitlecaseLetter
                | GeneralCategory::ModifierLetter
                | GeneralCategory::OtherLetter
                | GeneralCategory::DecimalNumber
        )
    }
}
