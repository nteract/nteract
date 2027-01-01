//! Default monogram picture derivation matching `internal/input/picture.go`.

use crate::text::{is_go_space, AccountName};
use crate::unicode::Unicode;

/// Default monogram theme for newly created accounts.
pub const DEFAULT_MONOGRAM_THEME: &str = "vermilion";

const DEFAULT_MONOGRAM_TEXT: &str = "SU";
const MONOGRAM_PREFIX: &str = "monogram:";
const MONOGRAM_INITIALS_LEN: usize = 2;

/// Returns the default monogram picture descriptor (`"monogram:vermilion:<text>"`)
/// for `name`, matching the Go implementation and frontend suggestion.
#[must_use]
pub fn default_picture_of(name: &AccountName, unicode: &dyn Unicode) -> String {
    format!(
        "{MONOGRAM_PREFIX}{DEFAULT_MONOGRAM_THEME}:{}",
        suggest_monogram_text(name.as_str(), unicode)
    )
}

fn suggest_monogram_text(name: &str, unicode: &dyn Unicode) -> String {
    let mut words: [[char; MONOGRAM_INITIALS_LEN]; MONOGRAM_INITIALS_LEN] =
        [['\0'; MONOGRAM_INITIALS_LEN]; MONOGRAM_INITIALS_LEN];
    let mut lens: [usize; MONOGRAM_INITIALS_LEN] = [0; MONOGRAM_INITIALS_LEN];
    let mut count = 0usize;
    let mut cur = 0usize;

    let finish_word =
        |lens: &mut [usize; MONOGRAM_INITIALS_LEN], count: &mut usize, cur: &mut usize| {
            if *cur > 0 {
                lens[*count] = *cur;
                *count += 1;
                *cur = 0;
            }
        };

    for r in name.chars() {
        if is_go_space(r, unicode) || r == '_' || r == '-' {
            finish_word(&mut lens, &mut count, &mut cur);
            if count == MONOGRAM_INITIALS_LEN {
                break;
            }
            continue;
        }
        let is_word_char = if r.is_ascii() {
            r.is_ascii_alphanumeric()
        } else {
            unicode.is_letter_or_digit(r)
        };
        if cur < MONOGRAM_INITIALS_LEN && is_word_char {
            words[count][cur] = r;
            cur += 1;
        }
    }
    if count < MONOGRAM_INITIALS_LEN {
        finish_word(&mut lens, &mut count, &mut cur);
    }

    if count == 0 {
        return DEFAULT_MONOGRAM_TEXT.to_owned();
    }
    if count == 1 {
        return uppercase_monogram(&words[0][..lens[0]], unicode);
    }
    uppercase_monogram(&[words[0][0], words[1][0]], unicode)
}

fn uppercase_monogram(chars: &[char], unicode: &dyn Unicode) -> String {
    let mut out = String::new();
    for &c in chars {
        for upper in c.to_uppercase() {
            out.push(upper);
        }
    }
    unicode.normalize_nfc(&out)
}

#[cfg(test)]
mod tests {
    use super::default_picture_of;
    use crate::text::AccountName;
    use crate::unicode::HostUnicode;

    #[test]
    fn derives_expected_default_monograms() {
        for (input, want) in [
            ("Alice", "monogram:vermilion:AL"),
            ("Alice Smith", "monogram:vermilion:AS"),
            ("alice_bob-carol", "monogram:vermilion:AB"),
            ("a", "monogram:vermilion:A"),
            ("...", "monogram:vermilion:SU"),
            ("  \u{00e9}mile zola", "monogram:vermilion:\u{00c9}Z"),
        ] {
            if let Ok(name) = AccountName::parse(input, &HostUnicode) {
                assert_eq!(
                    default_picture_of(&name, &HostUnicode),
                    want,
                    "input={input:?}"
                );
            }
        }
    }
}
