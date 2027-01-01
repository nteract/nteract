//! The values of a decompressed Parquet data page, measured but not copied.
//!
//! `None` means the page isn't laid out as its header says, or uses an
//! encoding not read here. The decoder is what reports a broken page.

use parquet::basic::Encoding;
use parquet::column::page::Page;

/// How a column's levels are read.
#[derive(Clone, Copy)]
pub(crate) struct Levels {
    pub(crate) max_rep: i16,
    pub(crate) max_def: i16,
    /// The values themselves can be null.
    pub(crate) nullable: bool,
}

/// One value of a data page, or the place of one that is null.
pub(crate) struct Item {
    pub(crate) starts_row: bool,
    /// Bytes of text or binary.
    pub(crate) length: u32,
    /// It stands for a null or empty list, and no list holds it.
    pub(crate) is_gap: bool,
}

/// Call `each` for every value in a data page until it returns false. `entries`
/// are the lengths of a text
/// column's dictionary values; without them every length is 0.
pub(crate) fn for_each_value(
    page: &Page,
    Levels {
        max_rep,
        max_def,
        nullable,
    }: Levels,
    entries: Option<&[u32]>,
    mut each: impl FnMut(Item) -> bool,
) -> Option<()> {
    let parts = split(page, max_rep, max_def)?;
    let mut repetition = Runs::new(parts.repetition, level_width(max_rep));
    let mut definition = Runs::new(parts.definition, level_width(max_def));
    let mut lengths = match entries {
        None => Lengths::None,
        Some(entries) => Lengths::new(parts.values, parts.encoding, entries)?,
    };
    for _ in 0..parts.count {
        let starts_row = repetition.next()? == 0;
        let missing = max_def as u32 - definition.next()?.min(max_def as u32);
        let item = Item {
            starts_row,
            length: if missing == 0 { lengths.next()? } else { 0 },
            is_gap: missing > u32::from(nullable),
        };
        if !each(item) {
            break;
        }
    }
    Some(())
}

/// The lengths of a dictionary page's text or binary values.
pub(crate) fn entry_lengths(page: &[u8]) -> Vec<u32> {
    let mut rest = page;
    std::iter::from_fn(|| plain_length(&mut rest)).collect()
}

/// The level streams and values of one data page.
struct Parts<'a> {
    repetition: &'a [u8],
    definition: &'a [u8],
    values: &'a [u8],
    encoding: Encoding,
    count: u32,
}

fn split(page: &Page, max_rep: i16, max_def: i16) -> Option<Parts<'_>> {
    match page {
        Page::DataPage {
            buf,
            num_values,
            encoding,
            def_level_encoding,
            rep_level_encoding,
            ..
        } => {
            let mut rest = buf.as_ref();
            let mut levels = |max: i16, encoding: &Encoding| {
                if max == 0 {
                    return Some(&[][..]);
                }
                if *encoding != Encoding::RLE {
                    return None;
                }
                let (length, after) = rest.split_first_chunk::<4>()?;
                let length = u32::from_le_bytes(*length) as usize;
                let (levels, after) = after.split_at_checked(length)?;
                rest = after;
                Some(levels)
            };
            let repetition = levels(max_rep, rep_level_encoding)?;
            let definition = levels(max_def, def_level_encoding)?;
            Some(Parts {
                repetition,
                definition,
                values: rest,
                encoding: *encoding,
                count: *num_values,
            })
        }
        Page::DataPageV2 {
            buf,
            num_values,
            encoding,
            def_levels_byte_len,
            rep_levels_byte_len,
            ..
        } => {
            let (repetition, rest) = buf.split_at_checked(*rep_levels_byte_len as usize)?;
            let (definition, values) = rest.split_at_checked(*def_levels_byte_len as usize)?;
            Some(Parts {
                repetition,
                definition,
                values,
                encoding: *encoding,
                count: *num_values,
            })
        }
        Page::DictionaryPage { .. } => None,
    }
}

enum Lengths<'a> {
    None,
    Plain(&'a [u8]),
    Entries(Runs<'a>, &'a [u32]),
    Delta(Deltas<'a>),
    /// Each value is a prefix of the one before it, then a suffix.
    Prefixed(Deltas<'a>, Deltas<'a>),
}

impl<'a> Lengths<'a> {
    fn new(values: &'a [u8], encoding: Encoding, entries: &'a [u32]) -> Option<Self> {
        Some(match encoding {
            Encoding::PLAIN => Self::Plain(values),
            Encoding::PLAIN_DICTIONARY | Encoding::RLE_DICTIONARY => {
                // A page of nulls may have no index width.
                let (width, runs) = values.split_first().unwrap_or((&0, &[]));
                if *width > 32 {
                    return None;
                }
                Self::Entries(Runs::new(runs, u32::from(*width)), entries)
            }
            Encoding::DELTA_LENGTH_BYTE_ARRAY => Self::Delta(Deltas::new(values)?),
            Encoding::DELTA_BYTE_ARRAY => {
                let prefixes = Deltas::new(values)?;
                let mut after = prefixes.clone();
                while after.left > 0 {
                    after.next()?;
                }
                Self::Prefixed(prefixes, Deltas::new(after.buf)?)
            }
            _ => return None,
        })
    }

    fn next(&mut self) -> Option<u32> {
        match self {
            Self::None => Some(0),
            Self::Plain(rest) => plain_length(rest),
            Self::Entries(runs, entries) => entries.get(runs.next()? as usize).copied(),
            Self::Delta(lengths) => lengths.next(),
            Self::Prefixed(prefixes, suffixes) => prefixes.next()?.checked_add(suffixes.next()?),
        }
    }
}

fn plain_length(rest: &mut &[u8]) -> Option<u32> {
    let (length, after) = rest.split_first_chunk::<4>()?;
    let length = u32::from_le_bytes(*length);
    *rest = after.get(length as usize..)?;
    Some(length)
}

fn level_width(max: i16) -> u32 {
    16 - max.leading_zeros()
}

/// Parquet's mix of run-length and bit-packed integers.
struct Runs<'a> {
    buf: &'a [u8],
    width: u32,
    left: u64,
    /// The repeated value, or the packed ones and the next one's position.
    run: Result<u32, (&'a [u8], usize)>,
}

impl<'a> Runs<'a> {
    fn new(buf: &'a [u8], width: u32) -> Self {
        Self {
            buf,
            width,
            // No bits need no runs: every value is 0.
            left: if width == 0 { u64::MAX } else { 0 },
            run: Ok(0),
        }
    }

    fn next(&mut self) -> Option<u32> {
        while self.left == 0 {
            let header = varint(&mut self.buf)?;
            let count = header >> 1;
            if header & 1 == 0 {
                let (value, rest) = (self.buf).split_at_checked(self.width.div_ceil(8) as usize)?;
                self.buf = rest;
                self.run = Ok(bits(value, 0, self.width));
                self.left = count;
            } else {
                let length = count.checked_mul(u64::from(self.width))?;
                // The last run can be cut short.
                let length = usize::try_from(length).ok()?.min(self.buf.len());
                let (packed, rest) = self.buf.split_at(length);
                self.buf = rest;
                self.run = Err((packed, 0));
                self.left = length as u64 * 8 / u64::from(self.width);
            }
        }
        self.left -= 1;
        Some(match &mut self.run {
            Ok(value) => *value,
            Err((packed, at)) => {
                let value = bits(packed, *at, self.width);
                *at += self.width as usize;
                value
            }
        })
    }
}

/// `DELTA_BINARY_PACKED` lengths.
#[derive(Clone)]
struct Deltas<'a> {
    buf: &'a [u8],
    left: u64,
    value: i32,
    is_first: bool,
    miniblocks: usize,
    /// Values in a miniblock.
    size: usize,
    widths: &'a [u8],
    min_delta: i32,
    packed: &'a [u8],
    width: u32,
    /// The next value's position in its miniblock.
    at: usize,
}

impl<'a> Deltas<'a> {
    fn new(mut buf: &'a [u8]) -> Option<Self> {
        let block = usize::try_from(varint(&mut buf)?).ok()?;
        let miniblocks = usize::try_from(varint(&mut buf)?).ok()?;
        let left = varint(&mut buf)?;
        let value = zigzag(&mut buf)?;
        let size = block.checked_div(miniblocks)?;
        if size == 0 || !size.is_multiple_of(8) || left > u64::from(u32::MAX) {
            return None;
        }
        Some(Self {
            buf,
            left,
            value,
            is_first: true,
            miniblocks,
            size,
            widths: &[],
            min_delta: 0,
            packed: &[],
            width: 0,
            at: size,
        })
    }

    fn next(&mut self) -> Option<u32> {
        self.left = self.left.checked_sub(1)?;
        if std::mem::take(&mut self.is_first) {
            return u32::try_from(self.value).ok();
        }
        if self.at == self.size {
            if self.widths.is_empty() {
                self.min_delta = zigzag(&mut self.buf)?;
                (self.widths, self.buf) = self.buf.split_at_checked(self.miniblocks)?;
            }
            let (&width, widths) = self.widths.split_first()?;
            if width > 32 {
                return None;
            }
            (self.widths, self.width) = (widths, u32::from(width));
            let length = (self.size / 8).checked_mul(usize::from(width))?;
            (self.packed, self.buf) = self.buf.split_at_checked(length)?;
            self.at = 0;
        }
        let delta = bits(self.packed, self.at * self.width as usize, self.width);
        self.at += 1;
        // 32-bit and wrapping, as it was encoded.
        self.value = (self.value)
            .wrapping_add(self.min_delta)
            .wrapping_add(delta as i32);
        u32::try_from(self.value).ok()
    }
}

/// `width` bits, at most 32, from bit `at` of a little-endian bit stream.
fn bits(buf: &[u8], at: usize, width: u32) -> u32 {
    let start = (at / 8).min(buf.len());
    let mut word = [0u8; 8];
    let bytes = &buf[start..buf.len().min(start + 8)];
    word[..bytes.len()].copy_from_slice(bytes);
    ((u64::from_le_bytes(word) >> (at % 8)) & ((1u64 << width) - 1)) as u32
}

fn varint(buf: &mut &[u8]) -> Option<u64> {
    let mut value = 0u64;
    for shift in (0..64).step_by(7) {
        let (&byte, rest) = buf.split_first()?;
        *buf = rest;
        value |= u64::from(byte & 0x7F) << shift;
        if byte & 0x80 == 0 {
            return Some(value);
        }
    }
    None
}

fn zigzag(buf: &mut &[u8]) -> Option<i32> {
    let value = varint(buf)?;
    Some(((value >> 1) as i64 ^ -((value & 1) as i64)) as i32)
}
