//! Strict JSON request-body decoder matching `internal/httpapi/strict.go`
//! and `DecodeBody` in `internal/httpapi/httpapi.go`.
//!
//! Runs the same 3-pass validation order as Go:
//! 1. Strict traversal (`empty_body`, `invalid_text`, `duplicate_field`,
//!    `unknown_field`, `too_many_items`, `invalid_json`).
//! 2. Typed deserialization (`invalid_field_type` / `invalid_json`).
//! 3. Trailing-token check (`trailing_data`).

use std::collections::HashSet;

use serde::de::DeserializeOwned;

use crate::{ApiError, ErrorKind};

const MAX_JSON_DEPTH: usize = 127;

/// Strict JSON structural schema for Pass 1 validation.
#[derive(Debug, Clone, Copy)]
pub enum Schema {
    /// Any JSON value; still rejects duplicate keys and `U+FFFD` recursively.
    Any,
    /// Object with a closed set of exact (case-sensitive) field names.
    Object(&'static [FieldRule]),
    /// Object with arbitrary keys whose values match `elem` (e.g. Go maps).
    Map(&'static Schema),
    /// Array whose length must not exceed `max_items` (when `Some`) and whose
    /// elements match `elem`.
    Array {
        /// Optional maximum element count enforced before allocating.
        max_items: Option<usize>,
        /// Schema for each element.
        elem: &'static Schema,
    },
}

/// One allowed field in a [`Schema::Object`].
#[derive(Debug, Clone, Copy)]
pub struct FieldRule {
    /// Exact JSON member name (case-sensitive).
    pub name: &'static str,
    /// Schema for the field's value.
    pub schema: &'static Schema,
}

/// Convenient constant for scalar or unstructured fields.
pub const ANY: Schema = Schema::Any;

/// Decode `body` strictly against `schema` into `T`.
pub fn decode_body<T: DeserializeOwned>(
    body: &[u8],
    schema: &'static Schema,
) -> Result<T, ApiError> {
    if body.iter().all(u8::is_ascii_whitespace) {
        return Err(ApiError::new(
            ErrorKind::BadRequest,
            "empty_body",
            "request body is empty",
        ));
    }

    let text = std::str::from_utf8(body).map_err(|err| {
        ApiError::new(
            ErrorKind::BadRequest,
            "invalid_text",
            "request body has text that is not valid UTF-8",
        )
        .with_cause(err.to_string())
    })?;

    // Pass 1: strict RFC 8259 syntax & structural check (exact names, no duplicates,
    // no U+FFFD or lone surrogates, array caps, numbers unchecked for range so values
    // like 1e999 reach Pass 2 as invalid_field_type). Object/map-vs-array mismatches
    // are deferred until Pass 1 finishes so syntax and strictness errors keep precedence.
    let mut scanner = StrictScanner::new(text);
    scanner.scan_value(schema, 0)?;
    if scanner.array_for_object {
        return Err(invalid_field_type("expected JSON object, got array"));
    }

    // Pass 2: typed deserialization.
    let mut typed_de = serde_json::Deserializer::from_str(text);
    let value = T::deserialize(&mut typed_de).map_err(classify_pass2_error)?;

    // Pass 3: trailing tokens after the first JSON value.
    typed_de.end().map_err(|err| {
        ApiError::new(
            ErrorKind::BadRequest,
            "trailing_data",
            "request body has trailing data",
        )
        .with_cause(err.to_string())
    })?;

    Ok(value)
}

fn unknown_field(key: &str) -> ApiError {
    ApiError::new(
        ErrorKind::BadRequest,
        "unknown_field",
        "request body has an unknown field",
    )
    .with_cause(format!("unknown field {key:?}"))
}

fn duplicate_field(key: &str) -> ApiError {
    ApiError::new(
        ErrorKind::BadRequest,
        "duplicate_field",
        "request body repeats a field",
    )
    .with_cause(format!("duplicate field {key:?}"))
}

fn invalid_text(cause: impl Into<String>) -> ApiError {
    ApiError::new(
        ErrorKind::BadRequest,
        "invalid_text",
        "request body has text that is not valid UTF-8",
    )
    .with_cause(cause)
}

fn too_many_items(limit: usize) -> ApiError {
    ApiError::new(
        ErrorKind::BadRequest,
        "too_many_items",
        "request body has an array with too many items",
    )
    .with_cause(format!("array has more than {limit} items"))
}

fn invalid_field_type(cause: impl Into<String>) -> ApiError {
    ApiError::new(
        ErrorKind::BadRequest,
        "invalid_field_type",
        "a field has the wrong type",
    )
    .with_cause(cause)
}

fn invalid_json(cause: impl Into<String>) -> ApiError {
    ApiError::new(
        ErrorKind::BadRequest,
        "invalid_json",
        "request body is not valid JSON",
    )
    .with_cause(cause)
}

fn classify_pass2_error(err: serde_json::Error) -> ApiError {
    let raw = err.to_string();
    // Pass 1 already verified RFC 8259 syntax; serde_json reports `number out of range`
    // as a syntax error when decoding huge valid JSON numbers like `1e999` into a typed
    // field (including `Option<String>`).
    if err.is_data() || raw.starts_with("number out of range") {
        invalid_field_type(raw)
    } else {
        invalid_json(raw)
    }
}

struct StrictScanner<'a> {
    src: &'a str,
    bytes: &'a [u8],
    pos: usize,
    array_for_object: bool,
}

impl<'a> StrictScanner<'a> {
    const fn new(src: &'a str) -> Self {
        Self {
            src,
            bytes: src.as_bytes(),
            pos: 0,
            array_for_object: false,
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn skip_ws(&mut self) {
        while let Some(b' ' | b'\t' | b'\n' | b'\r') = self.peek() {
            self.pos += 1;
        }
    }

    fn expect_byte(&mut self, want: u8) -> Result<(), ApiError> {
        match self.peek() {
            Some(b) if b == want => {
                self.pos += 1;
                Ok(())
            }
            Some(_) => Err(invalid_json(format!(
                "expected {:?} at byte {}",
                want as char, self.pos
            ))),
            None => Err(invalid_json("unexpected EOF")),
        }
    }

    fn scan_value(&mut self, schema: &'static Schema, depth: usize) -> Result<(), ApiError> {
        if depth > MAX_JSON_DEPTH {
            return Err(invalid_json("recursion limit exceeded"));
        }
        self.skip_ws();
        let Some(first) = self.peek() else {
            return Err(invalid_json("unexpected EOF"));
        };
        match first {
            b'{' => {
                if depth >= MAX_JSON_DEPTH {
                    return Err(invalid_json("recursion limit exceeded"));
                }
                self.scan_object(schema, depth + 1)
            }
            b'[' => {
                if depth >= MAX_JSON_DEPTH {
                    return Err(invalid_json("recursion limit exceeded"));
                }
                self.scan_array(schema, depth + 1)
            }
            b'"' => {
                let s = self.scan_string()?;
                check_text(&s)
            }
            b't' => self.expect_literal(b"true"),
            b'f' => self.expect_literal(b"false"),
            b'n' => self.expect_literal(b"null"),
            b'-' | b'0'..=b'9' => self.scan_number(),
            _ => Err(invalid_json(format!(
                "unexpected byte {first:#x} at {}",
                self.pos
            ))),
        }
    }

    fn expect_literal(&mut self, lit: &[u8]) -> Result<(), ApiError> {
        if self.bytes[self.pos..].starts_with(lit) {
            self.pos += lit.len();
            Ok(())
        } else {
            Err(invalid_json(format!(
                "invalid literal at byte {}",
                self.pos
            )))
        }
    }

    fn scan_object(&mut self, schema: &'static Schema, depth: usize) -> Result<(), ApiError> {
        self.pos += 1; // '{'
        self.skip_ws();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Ok(());
        }

        let mut seen: HashSet<String> = HashSet::new();
        loop {
            self.skip_ws();
            if self.peek() != Some(b'"') {
                return Err(invalid_json(format!(
                    "expected object key at byte {}",
                    self.pos
                )));
            }
            let key = self.scan_string()?;
            check_text(&key)?;
            if !seen.insert(key.clone()) {
                return Err(duplicate_field(&key));
            }
            let next_schema = match schema {
                Schema::Object(fields) => {
                    let Some(rule) = fields.iter().find(|r| r.name == key) else {
                        return Err(unknown_field(&key));
                    };
                    rule.schema
                }
                Schema::Map(elem) => *elem,
                Schema::Any | Schema::Array { .. } => &ANY,
            };
            self.skip_ws();
            self.expect_byte(b':')?;
            self.scan_value(next_schema, depth)?;
            self.skip_ws();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b'}') => {
                    self.pos += 1;
                    return Ok(());
                }
                Some(_) => {
                    return Err(invalid_json(format!(
                        "expected ',' or '}}' at byte {}",
                        self.pos
                    )));
                }
                None => return Err(invalid_json("unexpected EOF in object")),
            }
        }
    }

    fn scan_array(&mut self, schema: &'static Schema, depth: usize) -> Result<(), ApiError> {
        let (max_items, elem) = match schema {
            Schema::Object(_) | Schema::Map(_) => {
                self.array_for_object = true;
                (None, &ANY)
            }
            Schema::Array { max_items, elem } => (*max_items, *elem),
            Schema::Any => (None, &ANY),
        };
        self.pos += 1; // '['
        self.skip_ws();
        if self.peek() == Some(b']') {
            self.pos += 1;
            return Ok(());
        }

        let mut count = 0usize;
        loop {
            if let Some(limit) = max_items {
                if count >= limit {
                    return Err(too_many_items(limit));
                }
            }
            self.scan_value(elem, depth)?;
            count += 1;
            self.skip_ws();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b']') => {
                    self.pos += 1;
                    return Ok(());
                }
                Some(_) => {
                    return Err(invalid_json(format!(
                        "expected ',' or ']' at byte {}",
                        self.pos
                    )));
                }
                None => return Err(invalid_json("unexpected EOF in array")),
            }
        }
    }

    fn scan_string(&mut self) -> Result<String, ApiError> {
        self.expect_byte(b'"')?;
        let mut out = String::new();
        let mut chunk_start = self.pos;

        while let Some(b) = self.peek() {
            if b == b'"' {
                if let Some(slice) = self.src.get(chunk_start..self.pos) {
                    out.push_str(slice);
                }
                self.pos += 1;
                return Ok(out);
            }
            if b < 0x20 {
                return Err(invalid_json(format!(
                    "unescaped control character at byte {}",
                    self.pos
                )));
            }
            if b == b'\\' {
                if let Some(slice) = self.src.get(chunk_start..self.pos) {
                    out.push_str(slice);
                }
                self.pos += 1;
                let esc = self.scan_escape()?;
                out.push(esc);
                chunk_start = self.pos;
            } else {
                self.pos += 1;
            }
        }

        Err(invalid_json("unterminated string"))
    }

    fn scan_escape(&mut self) -> Result<char, ApiError> {
        let Some(b) = self.peek() else {
            return Err(invalid_json("unexpected EOF in escape"));
        };
        self.pos += 1;
        match b {
            b'"' => Ok('"'),
            b'\\' => Ok('\\'),
            b'/' => Ok('/'),
            b'b' => Ok('\u{0008}'),
            b'f' => Ok('\u{000C}'),
            b'n' => Ok('\n'),
            b'r' => Ok('\r'),
            b't' => Ok('\t'),
            b'u' => {
                let first = self.scan_hex4()?;
                if (0xD800..=0xDBFF).contains(&first) {
                    if !self.bytes[self.pos..].starts_with(br"\u") {
                        return Err(invalid_text("lone leading surrogate"));
                    }
                    self.pos += 2;
                    let second = self.scan_hex4()?;
                    if !(0xDC00..=0xDFFF).contains(&second) {
                        return Err(invalid_text("invalid trailing surrogate"));
                    }
                    let combined =
                        0x10000 + ((u32::from(first - 0xD800)) << 10) + u32::from(second - 0xDC00);
                    char::from_u32(combined)
                        .ok_or_else(|| invalid_text("invalid unicode scalar value"))
                } else if (0xDC00..=0xDFFF).contains(&first) {
                    Err(invalid_text("lone trailing surrogate"))
                } else {
                    char::from_u32(u32::from(first))
                        .ok_or_else(|| invalid_text("invalid unicode scalar value"))
                }
            }
            _ => Err(invalid_json(format!(
                "invalid escape sequence at byte {}",
                self.pos.saturating_sub(1)
            ))),
        }
    }

    fn scan_hex4(&mut self) -> Result<u16, ApiError> {
        let Some(slice) = self
            .pos
            .checked_add(4)
            .and_then(|end| self.bytes.get(self.pos..end))
        else {
            return Err(invalid_text("unexpected end of hex escape"));
        };
        let mut val = 0u16;
        for &b in slice {
            let digit = match b {
                b'0'..=b'9' => u16::from(b - b'0'),
                b'a'..=b'f' => u16::from(b - b'a' + 10),
                b'A'..=b'F' => u16::from(b - b'A' + 10),
                _ => return Err(invalid_json("invalid hex digit in unicode escape")),
            };
            val = (val << 4) | digit;
        }
        self.pos += 4;
        Ok(val)
    }

    /// Scan an RFC 8259 number without converting to `i64`/`f64`, so huge
    /// syntactically valid numbers (e.g. `1e999`) reach Pass 2.
    fn scan_number(&mut self) -> Result<(), ApiError> {
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        match self.peek() {
            Some(b'0') => {
                self.pos += 1;
            }
            Some(b'1'..=b'9') => {
                self.pos += 1;
                while matches!(self.peek(), Some(b'0'..=b'9')) {
                    self.pos += 1;
                }
            }
            _ => return Err(invalid_json("invalid number")),
        }
        if self.peek() == Some(b'.') {
            self.pos += 1;
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return Err(invalid_json("invalid fractional number"));
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.pos += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return Err(invalid_json("invalid exponent"));
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        Ok(())
    }
}

fn check_text(s: &str) -> Result<(), ApiError> {
    if s.contains(char::REPLACEMENT_CHARACTER) {
        return Err(invalid_text("contains U+FFFD replacement character"));
    }
    Ok(())
}

/// Deserialize a JSON string, accepting `null` as `""` (matching Go `encoding/json`).
pub fn null_as_empty_string<'de, D: serde::Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let opt = <Option<String> as serde::Deserialize>::deserialize(d)?;
    Ok(opt.unwrap_or_default())
}

/// Deserialize a JSON `i64`, accepting `null` as `0` (matching Go `encoding/json`).
pub fn null_as_zero_i64<'de, D: serde::Deserializer<'de>>(d: D) -> Result<i64, D::Error> {
    let opt = <Option<i64> as serde::Deserialize>::deserialize(d)?;
    Ok(opt.unwrap_or(0))
}

/// Deserialize a JSON string vec, accepting `null` as empty vec (matching Go `encoding/json`).
pub fn null_as_empty_vec<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<String>, D::Error> {
    let opt = <Option<Vec<String>> as serde::Deserialize>::deserialize(d)?;
    Ok(opt.unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use serde::Deserialize;

    use super::{decode_body, FieldRule, Schema, ANY, MAX_JSON_DEPTH};

    #[derive(Debug, Default, Deserialize, PartialEq, Eq)]
    struct Child {
        #[serde(default)]
        flag: bool,
    }

    #[derive(Debug, Default, Deserialize, PartialEq, Eq)]
    struct Sample {
        #[serde(default)]
        code: String,
        #[serde(default)]
        items: Vec<String>,
        #[serde(default)]
        empty: Vec<String>,
        #[serde(default)]
        child: Child,
        #[serde(default)]
        labels: BTreeMap<String, String>,
        #[serde(default)]
        meta: serde_json::Map<String, serde_json::Value>,
    }

    const ITEMS: Schema = Schema::Array {
        max_items: Some(2),
        elem: &ANY,
    };
    const EMPTY_ITEMS: Schema = Schema::Array {
        max_items: Some(0),
        elem: &ANY,
    };
    const CHILD_SCHEMA: Schema = Schema::Object(&[FieldRule {
        name: "flag",
        schema: &ANY,
    }]);
    const LABELS_SCHEMA: Schema = Schema::Map(&ANY);
    const SAMPLE_SCHEMA: Schema = Schema::Object(&[
        FieldRule {
            name: "code",
            schema: &ANY,
        },
        FieldRule {
            name: "items",
            schema: &ITEMS,
        },
        FieldRule {
            name: "empty",
            schema: &EMPTY_ITEMS,
        },
        FieldRule {
            name: "child",
            schema: &CHILD_SCHEMA,
        },
        FieldRule {
            name: "labels",
            schema: &LABELS_SCHEMA,
        },
        FieldRule {
            name: "meta",
            schema: &ANY,
        },
    ]);

    const MAP_SCHEMA: Schema = Schema::Map(&CHILD_SCHEMA);

    #[test]
    fn enforces_error_codes_and_pass_precedence() {
        let cases: &[(&str, &[u8], &str)] = &[
            // Empty / whitespace-only bodies.
            ("empty", b"", "empty_body"),
            ("ascii whitespace", b" \t\r\n ", "empty_body"),
            // Top-level UTF-8 and literal checks.
            ("raw invalid utf-8", b"{\"code\":\"\xff\"}", "invalid_text"),
            (
                "escaped ufffd in value",
                br#"{"code":"\ufffd"}"#,
                "invalid_text",
            ),
            (
                "escaped ufffd uppercase",
                br#"{"code":"\uFFFD"}"#,
                "invalid_text",
            ),
            ("escaped ufffd in key", br#"{"\ufffd":"a"}"#, "invalid_text"),
            (
                "escaped ufffd in nested value",
                br#"{"meta":{"k":["\ufffd"]}}"#,
                "invalid_text",
            ),
            ("unexpected leading byte", b"@", "invalid_json"),
            ("truncated true", b"tru", "invalid_json"),
            ("truncated false", b"fals", "invalid_json"),
            ("truncated null", b"nul", "invalid_json"),
            (
                "invalid literal suffix in value",
                br#"{"meta":{"x":truee}}"#,
                "invalid_json",
            ),
            (
                "valid literal followed by trailing garbage",
                b"truee",
                "invalid_field_type",
            ),
            // Object structure, unknown/duplicate keys, case sensitivity.
            (
                "unknown field",
                br#"{"code":"a","extra":1}"#,
                "unknown_field",
            ),
            (
                "wrong case field",
                br#"{"code":"a","CODE":"b"}"#,
                "unknown_field",
            ),
            (
                "duplicate field",
                br#"{"code":"a","code":"b"}"#,
                "duplicate_field",
            ),
            (
                "escaped duplicate key",
                br#"{"code":"a","\u0063ode":"b"}"#,
                "duplicate_field",
            ),
            (
                "nested duplicate in Any",
                br#"{"meta":{"x":{"y":1,"y":2}}}"#,
                "duplicate_field",
            ),
            (
                "nested duplicate in Map",
                br#"{"labels":{"a":"1","a":"2"}}"#,
                "duplicate_field",
            ),
            ("non-string key", br#"{1:"a"}"#, "invalid_json"),
            ("missing colon", br#"{"code" "a"}"#, "invalid_json"),
            (
                "missing comma in object",
                br#"{"code":"a" "meta":{}}"#,
                "invalid_json",
            ),
            (
                "trailing comma in object",
                br#"{"code":"a",}"#,
                "invalid_json",
            ),
            ("unterminated object", br#"{"code":"a""#, "invalid_json"),
            // Array caps and syntax.
            (
                "array exceeds max_items 2",
                br#"{"items":["a","b","c"]}"#,
                "too_many_items",
            ),
            (
                "array exceeds max_items 0",
                br#"{"empty":["a"]}"#,
                "too_many_items",
            ),
            (
                "trailing comma in array",
                br#"{"items":["a",]}"#,
                "invalid_json",
            ),
            (
                "missing comma in array",
                br#"{"items":["a" "b"]}"#,
                "invalid_json",
            ),
            ("unterminated array", br#"{"items":["a""#, "invalid_json"),
            (
                "too_many_items on 3rd slot with bad token",
                br#"{"items":["a","b",]}"#,
                "too_many_items",
            ),
            // Object/map-vs-array type mismatch deferred behind Pass 1 errors.
            ("top-level empty array", b"[]", "invalid_field_type"),
            (
                "top-level array with valid elem",
                b"[1,2]",
                "invalid_field_type",
            ),
            ("top-level null", b"null", "invalid_field_type"),
            ("top-level string", br#""x""#, "invalid_field_type"),
            ("top-level number", b"1", "invalid_field_type"),
            (
                "nested object gets array",
                br#"{"child":[]}"#,
                "invalid_field_type",
            ),
            (
                "nested map gets array",
                br#"{"labels":[]}"#,
                "invalid_field_type",
            ),
            ("truncated array for object", b"[", "invalid_json"),
            (
                "truncated nested array for object",
                br#"{"child":["#,
                "invalid_json",
            ),
            (
                "invalid utf-8 inside array for object",
                br#"["\ufffd"]"#,
                "invalid_text",
            ),
            (
                "duplicate key inside array for object",
                br#"[{"a":1,"a":2}]"#,
                "duplicate_field",
            ),
            (
                "unknown field after array for object",
                br#"{"child":[1],"extra":1}"#,
                "unknown_field",
            ),
            (
                "duplicate field after array for map",
                br#"{"labels":[1],"labels":{}}"#,
                "duplicate_field",
            ),
            (
                "array for object beats trailing data",
                b"[] {}",
                "invalid_field_type",
            ),
            // Numbers: valid RFC 8259 huge/tiny numbers reach Pass 2; malformed fail Pass 1.
            (
                "huge exponent on string",
                br#"{"code":1e999}"#,
                "invalid_field_type",
            ),
            (
                "negative huge exponent on string",
                br#"{"code":-1e999}"#,
                "invalid_field_type",
            ),
            (
                "plus huge exponent on string",
                br#"{"code":1e+999}"#,
                "invalid_field_type",
            ),
            (
                "tiny exponent on string",
                br#"{"code":1e-999}"#,
                "invalid_field_type",
            ),
            (
                "huge int on string",
                &format!(r#"{{"code":{}}}"#, "9".repeat(400)).into_bytes(),
                "invalid_field_type",
            ),
            (
                "huge number in Any value",
                br#"{"meta":{"x":1e999}}"#,
                "invalid_field_type",
            ),
            (
                "huge number beaten by unknown field",
                br#"{"code":1e999,"extra":1}"#,
                "unknown_field",
            ),
            (
                "huge number beats trailing data",
                br#"{"code":1e999}{}"#,
                "invalid_field_type",
            ),
            ("bare minus", br#"{"code":-}"#, "invalid_json"),
            ("leading zeros", br#"{"code":00}"#, "invalid_json"),
            ("negative leading zeros", br#"{"code":-00}"#, "invalid_json"),
            (
                "leading zero before digit",
                br#"{"code":01}"#,
                "invalid_json",
            ),
            ("trailing dot", br#"{"code":1.}"#, "invalid_json"),
            ("leading dot", br#"{"code":.1}"#, "invalid_json"),
            ("dot before exponent", br#"{"code":1.e5}"#, "invalid_json"),
            ("empty exponent", br#"{"code":1e}"#, "invalid_json"),
            (
                "sign-only exponent plus",
                br#"{"code":1e+}"#,
                "invalid_json",
            ),
            (
                "sign-only exponent minus",
                br#"{"code":1e-}"#,
                "invalid_json",
            ),
            ("leading plus", br#"{"code":+1}"#, "invalid_json"),
            // Strings, control characters, escapes, and UTF-16 surrogates.
            ("unescaped nul", b"{\"code\":\"a\x00b\"}", "invalid_json"),
            ("unescaped newline", b"{\"code\":\"a\nb\"}", "invalid_json"),
            ("unescaped tab", b"{\"code\":\"a\tb\"}", "invalid_json"),
            ("unescaped 0x1f", b"{\"code\":\"a\x1fb\"}", "invalid_json"),
            ("unterminated string", br#"{"code":"abc"#, "invalid_json"),
            ("unterminated escape", br#"{"code":"\"#, "invalid_json"),
            ("invalid escape \\x", br#"{"code":"\x20"}"#, "invalid_json"),
            ("invalid escape \\a", br#"{"code":"\a"}"#, "invalid_json"),
            (
                "invalid escape single quote",
                br#"{"code":"\'"}"#,
                "invalid_json",
            ),
            (
                "lone leading surrogate",
                br#"{"code":"\ud800"}"#,
                "invalid_text",
            ),
            (
                "lone trailing surrogate",
                br#"{"code":"\udc00"}"#,
                "invalid_text",
            ),
            (
                "high surrogate + non-low escape",
                br#"{"code":"\ud800\u0041"}"#,
                "invalid_text",
            ),
            (
                "high surrogate + plain char",
                br#"{"code":"\ud800x"}"#,
                "invalid_text",
            ),
            (
                "short unicode escape before quote",
                br#"{"code":"\u12"}"#,
                "invalid_json",
            ),
            (
                "truncated unicode escape at eof",
                br#"{"code":"\u12"#,
                "invalid_text",
            ),
            (
                "short trailing surrogate before quote",
                br#"{"code":"\ud800\u12"}"#,
                "invalid_json",
            ),
            (
                "truncated trailing surrogate at eof",
                br#"{"code":"\ud800\u12"#,
                "invalid_text",
            ),
            (
                "invalid hex digit in escape",
                br#"{"code":"\u123g"}"#,
                "invalid_json",
            ),
            // Pass 2 before Pass 3, and Pass 3 trailing data.
            (
                "type error before trailing data",
                br#"{"code":1}{"code":"b"}"#,
                "invalid_field_type",
            ),
            (
                "trailing token garbage",
                br#"{"code":"a"}x"#,
                "trailing_data",
            ),
            (
                "trailing second object",
                br#"{"code":"a"}{"code":"b"}"#,
                "trailing_data",
            ),
        ];

        for &(name, input, want_code) in cases {
            let got = decode_body::<Sample>(input, &SAMPLE_SCHEMA).map_err(|e| e.code);
            assert_eq!(got, Err(want_code), "case {name:?} failed for {input:?}");
        }
    }

    #[test]
    fn decodes_valid_escapes_utf8_surrogates_numbers_and_bounds() {
        let cases: &[(&str, &[u8], &str)] = &[
            ("empty object", b"{}", ""),
            ("empty array at max_items 0", br#"{"empty":[]}"#, ""),
            ("array at max_items 2", br#"{"items":["a","b"]}"#, ""),
            (
                "standard escapes",
                br#"{"code":"\"\\\/\b\f\n\r\t"}"#,
                "\"\\/\u{0008}\u{000C}\n\r\t",
            ),
            (
                "uppercase unicode hex",
                br#"{"code":"\u0041\u00E9"}"#,
                "A\u{00e9}",
            ),
            (
                "surrogate pair lowercase",
                br#"{"code":"\ud83d\ude00"}"#,
                "\u{1f600}",
            ),
            (
                "surrogate pair uppercase",
                br#"{"code":"\uD83D\uDE00"}"#,
                "\u{1f600}",
            ),
            (
                "multibyte utf8 mixed with escapes",
                "{\"code\":\"caf\u{00e9}\\n\u{1f680}\"}".as_bytes(),
                "caf\u{00e9}\n\u{1f680}",
            ),
            (
                "valid numbers in Any",
                br#"{"meta":{"z":0,"nz":-0,"i":42,"f":-1.25e-3,"e":1E+2,"d":0.0}}"#,
                "",
            ),
            (
                "valid whitespace around object",
                b" \t\r\n{\"code\":\"ok\"} \n",
                "ok",
            ),
            (
                "escaped key matching schema field",
                br#"{"\u0063ode":"hi"}"#,
                "hi",
            ),
            (
                "valid surrogate pair in key",
                br#"{"meta":{"\ud83d\ude00":1}}"#,
                "",
            ),
        ];

        for &(name, input, want_code) in cases {
            let got = decode_body::<Sample>(input, &SAMPLE_SCHEMA)
                .map(|s| s.code)
                .map_err(|e| format!("{}: {e}", e.code));
            assert_eq!(got, Ok(want_code.to_owned()), "case {name:?}");
        }
    }

    #[test]
    fn enforces_map_schema_and_nesting_depth_limits() {
        let map_cases: &[(&str, &[u8], Option<&str>)] = &[
            ("valid empty map", b"{}", None),
            ("valid map entry", br#"{"a":{"flag":true}}"#, None),
            ("top-level array for map", b"[]", Some("invalid_field_type")),
            (
                "nested array for map value object",
                br#"{"a":[]}"#,
                Some("invalid_field_type"),
            ),
            (
                "unknown field inside map value",
                br#"{"a":{"nope":1}}"#,
                Some("unknown_field"),
            ),
            (
                "duplicate key inside map",
                br#"{"a":{},"a":{}}"#,
                Some("duplicate_field"),
            ),
            (
                "truncated array inside map value",
                br#"{"a":["#,
                Some("invalid_json"),
            ),
        ];

        for &(name, input, want_err) in map_cases {
            let got = decode_body::<BTreeMap<String, Child>>(input, &MAP_SCHEMA)
                .map(|_| ())
                .map_err(|e| e.code);
            let expected = want_err.map_or(Ok(()), Err);
            assert_eq!(got, expected, "map case {name:?}");
        }

        // Exact MAX_JSON_DEPTH nesting of empty arrays passes for Schema::Any;
        // MAX_JSON_DEPTH + 1 fails with invalid_json even when innermost array is empty.
        let at_limit = format!(
            "{}{}",
            "[".repeat(MAX_JSON_DEPTH),
            "]".repeat(MAX_JSON_DEPTH)
        );
        let over_limit = format!(
            "{}{}",
            "[".repeat(MAX_JSON_DEPTH + 1),
            "]".repeat(MAX_JSON_DEPTH + 1)
        );
        assert!(decode_body::<serde_json::Value>(at_limit.as_bytes(), &ANY).is_ok());
        assert_eq!(
            decode_body::<serde_json::Value>(over_limit.as_bytes(), &ANY).map_err(|e| e.code),
            Err("invalid_json")
        );

        let deep_obj_over = format!(
            "{}{}",
            "{\"a\":".repeat(MAX_JSON_DEPTH + 1),
            "}".repeat(MAX_JSON_DEPTH + 1)
        );
        assert_eq!(
            decode_body::<serde_json::Value>(deep_obj_over.as_bytes(), &ANY).map_err(|e| e.code),
            Err("invalid_json")
        );
    }

    #[test]
    fn neg_zero_integer_and_null_vec_elements() {
        #[derive(Debug, Default, Deserialize, PartialEq, Eq)]
        struct GoLike {
            #[serde(default, deserialize_with = "super::null_as_zero_i64")]
            n: i64,
            #[serde(default, deserialize_with = "super::null_as_empty_vec")]
            items: Vec<String>,
        }

        let got = decode_body::<GoLike>(br#"{"n":0,"items":["usb"]}"#, &ANY);
        assert_eq!(
            got.map_err(|e| e.code),
            Ok(GoLike {
                n: 0,
                items: vec!["usb".to_owned()],
            })
        );

        let outer_null = decode_body::<GoLike>(br#"{"n":null,"items":null}"#, &ANY);
        assert_eq!(outer_null.map_err(|e| e.code), Ok(GoLike::default()));

        for (name, input, want) in [
            (
                "neg zero -0",
                br#"{"n":-0}"#.as_slice(),
                "invalid_field_type",
            ),
            (
                "float -0.0",
                br#"{"n":-0.0}"#.as_slice(),
                "invalid_field_type",
            ),
            (
                "exp -0e0",
                br#"{"n":-0e0}"#.as_slice(),
                "invalid_field_type",
            ),
            ("invalid -00", br#"{"n":-00}"#.as_slice(), "invalid_json"),
            (
                "null in items",
                br#"{"items":["usb",null]}"#.as_slice(),
                "invalid_field_type",
            ),
            (
                "int in items",
                br#"{"items":[5]}"#.as_slice(),
                "invalid_field_type",
            ),
        ] {
            assert_eq!(
                decode_body::<GoLike>(input, &ANY).map_err(|e| e.code),
                Err(want),
                "case {name:?}"
            );
        }

        assert_eq!(
            decode_body::<Sample>(br#"{"code":-0}"#, &SAMPLE_SCHEMA).map_err(|e| e.code),
            Err("invalid_field_type")
        );
    }
}
