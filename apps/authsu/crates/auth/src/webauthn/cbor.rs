//! Thin CTAP2 canonical CBOR validation on top of `cbor4ii`.
//!
//! Enforces the same strict profile as Go `internal/webauthn/cbor.go`:
//! - Definite lengths only (no indefinite-length byte/text strings, arrays, or maps).
//! - No CBOR tags.
//! - No duplicate map keys.
//! - CTAP2 canonical map key ordering (encoded byte length first, then lexicographical).
//! - Minimal-length integer and length encodings (verified via `cbor4ii::core::enc`).
//! - Nesting depth `<= 4` and collection length `<= 16`.

use std::collections::HashSet;

use cbor4ii::core::dec::{self, Decode, Read};
use cbor4ii::core::enc::{self, Encode};
use cbor4ii::core::utils::BufWriter;
use cbor4ii::core::{major, marker, types};

pub(crate) const MAX_NESTED_LEVELS: usize = 4;
pub(crate) const MAX_CBOR_COLLECTION: usize = 16;

/// Reader over a byte slice that tracks exact offset and enforces nesting depth.
pub(crate) struct SliceCursor<'a> {
    full: &'a [u8],
    pos: usize,
    depth: usize,
}

impl<'a> SliceCursor<'a> {
    pub(crate) fn new(buf: &'a [u8]) -> Self {
        Self {
            full: buf,
            pos: 0,
            depth: 0,
        }
    }

    pub(crate) fn pos(&self) -> usize {
        self.pos
    }

    pub(crate) fn slice_from(&self, start: usize) -> &'a [u8] {
        &self.full[start..self.pos]
    }

    pub(crate) fn remaining(&self) -> &'a [u8] {
        &self.full[self.pos..]
    }

    pub(crate) fn peek_byte(&self) -> Result<u8, &'static str> {
        self.full
            .get(self.pos)
            .copied()
            .ok_or("unexpected EOF in CBOR")
    }
}

impl<'de> Read<'de> for SliceCursor<'de> {
    type Error = cbor4ii::core::error::Never;

    fn fill<'short>(
        &'short mut self,
        want: usize,
    ) -> Result<dec::Reference<'de, 'short>, Self::Error> {
        let end = self.pos.saturating_add(want).min(self.full.len());
        Ok(dec::Reference::Long(&self.full[self.pos..end]))
    }

    fn advance(&mut self, n: usize) {
        self.pos = self.pos.saturating_add(n).min(self.full.len());
    }

    fn step_in(&mut self) -> bool {
        if self.depth >= MAX_NESTED_LEVELS {
            return false;
        }
        self.depth += 1;
        true
    }

    fn step_out(&mut self) {
        self.depth = self.depth.saturating_sub(1);
    }
}

/// Decoded CBOR item retained only for canonicality & schema checks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum CtapValue<'a> {
    Int(i128),
    Bytes(&'a [u8]),
    Text(&'a str),
    Bool(bool),
    Null,
    Array(Vec<CtapValue<'a>>),
    Map(Vec<(CtapValue<'a>, CtapValue<'a>)>),
}

fn write_major_len<W: enc::Write>(
    major_type: u8,
    len: usize,
    w: &mut W,
) -> Result<(), enc::Error<W::Error>> {
    let prefix = major_type << 5;
    if len <= 23 {
        w.push(&[prefix | (len as u8)])?;
    } else if let Ok(v) = u8::try_from(len) {
        w.push(&[prefix | 24, v])?;
    } else if let Ok(v) = u16::try_from(len) {
        let mut buf = [prefix | 25, 0, 0];
        buf[1..].copy_from_slice(&v.to_be_bytes());
        w.push(&buf)?;
    } else if let Ok(v) = u32::try_from(len) {
        let mut buf = [prefix | 26, 0, 0, 0, 0];
        buf[1..].copy_from_slice(&v.to_be_bytes());
        w.push(&buf)?;
    } else {
        let mut buf = [prefix | 27, 0, 0, 0, 0, 0, 0, 0, 0];
        buf[1..].copy_from_slice(&(len as u64).to_be_bytes());
        w.push(&buf)?;
    }
    Ok(())
}

pub(crate) fn encode_value(val: &CtapValue<'_>) -> Result<Vec<u8>, &'static str> {
    let mut writer = BufWriter::new(Vec::new());
    write_value(val, &mut writer).map_err(|_| "CBOR re-encode failed")?;
    Ok(writer.into_inner())
}

fn write_value<W: enc::Write>(val: &CtapValue<'_>, w: &mut W) -> Result<(), enc::Error<W::Error>> {
    match val {
        CtapValue::Int(v) => v.encode(w),
        CtapValue::Bytes(b) => types::Bytes(*b).encode(w),
        CtapValue::Text(s) => s.encode(w),
        CtapValue::Bool(b) => b.encode(w),
        CtapValue::Null => types::Null.encode(w),
        CtapValue::Array(items) => {
            write_major_len(major::ARRAY, items.len(), w)?;
            for item in items {
                write_value(item, w)?;
            }
            Ok(())
        }
        CtapValue::Map(entries) => {
            write_major_len(major::MAP, entries.len(), w)?;
            for (k, v) in entries {
                write_value(k, w)?;
                write_value(v, w)?;
            }
            Ok(())
        }
    }
}

/// Decode one strict CTAP2-canonical CBOR value starting at `cursor.pos()`,
/// verifying minimal encoding, definite lengths, no tags, no duplicate keys,
/// CTAP2 map key ordering, nesting depth `<= 4`, and collection sizes `<= 16`.
pub(crate) fn decode_canonical_item<'a>(
    cursor: &mut SliceCursor<'a>,
) -> Result<CtapValue<'a>, &'static str> {
    let start = cursor.pos();
    let value = decode_inner(cursor)?;
    let raw = cursor.slice_from(start);
    let canonical = encode_value(&value)?;
    if canonical != raw {
        return Err("not in CTAP2 canonical CBOR form");
    }
    Ok(value)
}

fn decode_inner<'a>(cursor: &mut SliceCursor<'a>) -> Result<CtapValue<'a>, &'static str> {
    let initial = cursor.peek_byte()?;
    if dec::low(initial) == marker::START {
        return Err("indefinite-length CBOR is forbidden");
    }

    match dec::if_major(initial) {
        major::UNSIGNED => {
            let v = u64::decode(cursor).map_err(|_| "invalid CBOR unsigned integer")?;
            Ok(CtapValue::Int(i128::from(v)))
        }
        major::NEGATIVE => {
            let types::Negative(v) = <types::Negative<u64>>::decode(cursor)
                .map_err(|_| "invalid CBOR negative integer")?;
            Ok(CtapValue::Int(-i128::from(v) - 1))
        }
        major::BYTES => {
            let types::Bytes(b) =
                <types::Bytes<&'a [u8]>>::decode(cursor).map_err(|_| "invalid CBOR byte string")?;
            Ok(CtapValue::Bytes(b))
        }
        major::STRING => {
            let s = <&'a str>::decode(cursor).map_err(|_| "invalid CBOR text string")?;
            Ok(CtapValue::Text(s))
        }
        major::ARRAY => {
            if !cursor.step_in() {
                return Err("CBOR nesting depth exceeded");
            }
            let len = types::Array::len(cursor)
                .map_err(|_| "invalid CBOR array")?
                .ok_or("indefinite-length CBOR array is forbidden")?;
            if len > MAX_CBOR_COLLECTION {
                cursor.step_out();
                return Err("CBOR array has too many elements");
            }
            let mut items = Vec::with_capacity(len);
            for _ in 0..len {
                match decode_inner(cursor) {
                    Ok(item) => items.push(item),
                    Err(e) => {
                        cursor.step_out();
                        return Err(e);
                    }
                }
            }
            cursor.step_out();
            Ok(CtapValue::Array(items))
        }
        major::MAP => {
            if !cursor.step_in() {
                return Err("CBOR nesting depth exceeded");
            }
            let len = types::Map::len(cursor)
                .map_err(|_| "invalid CBOR map")?
                .ok_or("indefinite-length CBOR map is forbidden")?;
            if len > MAX_CBOR_COLLECTION {
                cursor.step_out();
                return Err("CBOR map has too many pairs");
            }
            let mut entries = Vec::with_capacity(len);
            let mut seen: HashSet<Vec<u8>> = HashSet::with_capacity(len);
            let mut prev_key: Option<Vec<u8>> = None;
            for _ in 0..len {
                let k_start = cursor.pos();
                let key = match decode_inner(cursor) {
                    Ok(k) => k,
                    Err(e) => {
                        cursor.step_out();
                        return Err(e);
                    }
                };
                let k_raw = cursor.slice_from(k_start).to_vec();
                let k_canon = match encode_value(&key) {
                    Ok(c) => c,
                    Err(e) => {
                        cursor.step_out();
                        return Err(e);
                    }
                };
                if k_canon != k_raw {
                    cursor.step_out();
                    return Err("not in CTAP2 canonical CBOR form");
                }
                if !seen.insert(k_canon.clone()) {
                    cursor.step_out();
                    return Err("duplicate CBOR map key");
                }
                if let Some(prev) = &prev_key {
                    // CTAP2 canonical key order: shorter byte length first, then lexicographical.
                    if (prev.len(), prev.as_slice()) >= (k_canon.len(), k_canon.as_slice()) {
                        cursor.step_out();
                        return Err("not in CTAP2 canonical CBOR form");
                    }
                }
                prev_key = Some(k_canon);

                let val = match decode_inner(cursor) {
                    Ok(v) => v,
                    Err(e) => {
                        cursor.step_out();
                        return Err(e);
                    }
                };
                entries.push((key, val));
            }
            cursor.step_out();
            Ok(CtapValue::Map(entries))
        }
        major::TAG => Err("CBOR tags are forbidden"),
        major::SIMPLE => match initial {
            marker::FALSE => {
                cursor.advance(1);
                Ok(CtapValue::Bool(false))
            }
            marker::TRUE => {
                cursor.advance(1);
                Ok(CtapValue::Bool(true))
            }
            marker::NULL => {
                cursor.advance(1);
                Ok(CtapValue::Null)
            }
            _ => Err("unsupported CBOR simple value or float"),
        },
        _ => Err("invalid CBOR major type"),
    }
}
