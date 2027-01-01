//! Raw thrift pre-pass over a Parquet footer.
//!
//! `ParquetMetaDataReader::decode_metadata` (parquet 54.3.1) can abort the
//! module on a crafted footer: INT96 statistics longer than 12 bytes hit an
//! `assert_eq!`, a known list with a negative or absurd length reaches
//! `Vec::with_capacity`, a non-root schema group without a repetition type
//! reaches an `assert!` in `SchemaDescriptor::new`, a root annotated as a map
//! or a list reaches one in Arrow's list conversion, and a map whose only
//! child is a primitive reaches a `panic!` in Arrow's map conversion. On
//! wasm32 a panic
//! aborts the instance. This module
//! reads the same bytes first and rejects those footers with an error.
//!
//! The parquet crate's compact input protocol is crate-private at 54.3.1, so
//! this is a small reader of its own. It mirrors the generated
//! `parquet::format` decoders byte for byte: a field the generated code knows
//! is read by its expected type whatever the wire type says, and any other
//! field is skipped by its wire type with the thrift crate's depth limit. That
//! keeps this reader positioned exactly where the real decoder is, so it sees
//! the statistics the real decoder will see. The field tables below follow
//! `parquet-54.3.1/src/format.rs`; a parquet upgrade that adds fields to these
//! structs must update them.
//!
//! The pre-pass also records what `decode_metadata` erases: whether each
//! column chunk's statistics carried a `null_count` at all. At 54.3.1 an
//! absent count decodes as `Some(0)`.

/// Thrift `Type::INT96`.
const THRIFT_INT96: i32 = 3;
/// Thrift `ConvertedType::MAP` and `MAP_KEY_VALUE`.
const CONVERTED_MAP: [i32; 2] = [1, 2];
/// Thrift `ConvertedType::LIST`.
const CONVERTED_LIST: i32 = 3;
/// The `LogicalType` union's `MAP` member.
const LOGICAL_MAP: i16 = 2;
/// The `LogicalType` union's `LIST` member.
const LOGICAL_LIST: i16 = 3;
/// The thrift crate's `MAXIMUM_SKIP_DEPTH`.
const MAX_SKIP_DEPTH: u8 = 64;
/// Longest varint a 64-bit value can need.
const MAX_VARINT_BYTES: usize = 10;

/// What the pre-pass keeps from a footer.
#[derive(Debug, Default)]
pub(crate) struct RawFooter {
    /// Thrift physical type of each schema leaf, in leaf order.
    pub(crate) leaf_types: Vec<Option<i32>>,
    /// Column chunks of each row group, in file order.
    pub(crate) row_groups: Vec<Vec<RawChunk>>,
}

/// The fields of one `SchemaElement` the pre-pass checks.
#[derive(Clone, Copy, Debug, Default)]
struct RawSchemaElement {
    physical: Option<i32>,
    repetition: Option<i32>,
    children: Option<i32>,
    /// Annotated as a map, by its converted type or its logical type: Arrow's
    /// conversion sends such a group to `visit_map`.
    map: bool,
    /// Annotated as a list, likewise sent to `visit_list`.
    list: bool,
}

impl RawSchemaElement {
    /// parquet-cpp writes `num_children: 0` on primitives, so 0 is a leaf too.
    fn is_leaf(&self) -> bool {
        matches!(self.children, None | Some(0))
    }
}

#[derive(Clone, Debug, Default)]
pub(crate) struct RawChunk {
    /// `ColumnMetaData.type`, when the chunk has metadata.
    pub(crate) physical_type: Option<i32>,
    pub(crate) statistics: Option<RawStatistics>,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct RawStatistics {
    pub(crate) null_count: Option<i64>,
    /// Byte lengths of `max`, `min`, `max_value`, `min_value`, when present.
    pub(crate) bound_lengths: [Option<usize>; 4],
}

impl RawFooter {
    /// Whether row group `group`'s chunk for `leaf` wrote a null count.
    pub(crate) fn null_count_present(&self, group: usize, leaf: usize) -> bool {
        self.row_groups
            .get(group)
            .and_then(|chunks| chunks.get(leaf))
            .and_then(|chunk| chunk.statistics.as_ref())
            .is_some_and(|stats| stats.null_count.is_some())
    }

    /// Reject INT96 statistics whose bounds are not 12 bytes. The chunk counts
    /// as INT96 when either its schema leaf or its own metadata says so.
    pub(crate) fn check_int96_statistics(&self) -> Result<(), String> {
        for chunks in &self.row_groups {
            for (leaf, chunk) in chunks.iter().enumerate() {
                let leaf_int96 = self.leaf_types.get(leaf).copied().flatten() == Some(THRIFT_INT96);
                if !leaf_int96 && chunk.physical_type != Some(THRIFT_INT96) {
                    continue;
                }
                let Some(stats) = &chunk.statistics else {
                    continue;
                };
                if stats
                    .bound_lengths
                    .iter()
                    .flatten()
                    .any(|length| *length != 12)
                {
                    return Err("Parquet footer has malformed INT96 statistics".to_string());
                }
            }
        }
        Ok(())
    }
}

/// Read a footer's `FileMetaData` thrift, rejecting what would trap the
/// parquet decoder.
pub(crate) fn read_raw_footer(buf: &[u8]) -> Result<RawFooter, String> {
    let mut reader = Reader {
        buf,
        pos: 0,
        pending_bool: None,
        skips_sets: false,
    };
    reader
        .file_metadata()
        .map_err(|e| format!("Could not parse Parquet footer: {e}"))
}

/// What a `PageHeader` says the page decodes to.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct RawPageHeader {
    pub(crate) kind: PageKind,
    pub(crate) uncompressed: u64,
    pub(crate) compressed: u64,
    /// Values in the page; for a data page, nulls too.
    pub(crate) values: u64,
    /// A data page's Thrift `Encoding`.
    encoding: i32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PageKind {
    Data,
    Dictionary,
    /// The decoder steps over it.
    Index,
}

impl RawPageHeader {
    /// A data page whose values are dictionary indexes.
    pub(crate) fn uses_dictionary(&self) -> bool {
        self.kind == PageKind::Data && DICTIONARY_ENCODINGS.contains(&self.encoding)
    }

    /// A data page whose values can share a prefix stored once.
    pub(crate) fn shares_prefixes(&self) -> bool {
        self.kind == PageKind::Data && self.encoding == DELTA_BYTE_ARRAY
    }
}

/// Thrift `Encoding::PLAIN_DICTIONARY` and `RLE_DICTIONARY`.
const DICTIONARY_ENCODINGS: [i32; 2] = [2, 8];
/// Thrift `Encoding::DELTA_BYTE_ARRAY`.
const DELTA_BYTE_ARRAY: i32 = 7;

/// Read the page header at the start of `chunk`, the rest of its column chunk,
/// and the header's length in bytes. Rejects a header that would trap the page
/// decoder, which parquet 54.3.1 does on a page type it doesn't know, level
/// lengths that don't fit a version 2 page, and INT96 statistics longer than
/// 12 bytes.
pub(crate) fn read_page_header(
    chunk: &[u8],
    int96: bool,
) -> Result<(RawPageHeader, usize), String> {
    let mut reader = Reader {
        buf: chunk,
        pos: 0,
        pending_bool: None,
        skips_sets: true,
    };
    let fields = reader
        .page_header()
        .map_err(|e| format!("Could not parse Parquet page header: {e}"))?;
    let header = fields.check(int96, reader.remaining() as u64)?;
    Ok((header, reader.pos))
}

/// A `PageHeader` as written. The decoder picks a page's own header by its
/// type, but reads all of them.
#[derive(Default)]
struct PageFields {
    page_type: i32,
    uncompressed: i32,
    compressed: i32,
    data: DataFields,
    dictionary_values: i32,
    data_v2: Option<DataFields>,
}

#[derive(Default)]
struct DataFields {
    values: i32,
    encoding: i32,
    /// Byte lengths of a version 2 page's levels.
    levels: [i32; 2],
    statistics: RawStatistics,
}

impl PageFields {
    fn check(self, int96: bool, rest: u64) -> Result<RawPageHeader, String> {
        let size = |bytes: i32| {
            u64::try_from(bytes).map_err(|_| "Parquet page size is negative".to_string())
        };
        let (uncompressed, compressed) = (size(self.uncompressed)?, size(self.compressed)?);
        if compressed > rest {
            return Err("Parquet page ends after its column chunk".to_string());
        }
        // The decoder cuts these levels off any page that has this header.
        if let Some(v2) = &self.data_v2 {
            let levels = size(v2.levels[0])? + size(v2.levels[1])?;
            if levels > compressed.min(uncompressed) {
                return Err("Parquet page is shorter than its levels".to_string());
            }
        }
        let data_v2 = self.data_v2.unwrap_or_default();
        for data in [&self.data, &data_v2] {
            let mut bounds = data.statistics.bound_lengths.iter().flatten();
            if int96 && bounds.any(|length| *length != 12) {
                return Err("Parquet page has malformed INT96 statistics".to_string());
            }
        }
        // Thrift `PageType`.
        let (kind, values, encoding) = match self.page_type {
            0 => (PageKind::Data, self.data.values, self.data.encoding),
            1 => (PageKind::Index, 0, 0),
            2 => (PageKind::Dictionary, self.dictionary_values, 0),
            3 => (PageKind::Data, data_v2.values, data_v2.encoding),
            other => return Err(format!("Parquet page type {other} is not supported")),
        };
        Ok(RawPageHeader {
            kind,
            uncompressed,
            compressed,
            values: size(values)?,
            encoding,
        })
    }
}

/// Locate the footer in a complete Parquet buffer and run the raw pre-pass.
/// Rejects bad magic, a footer length that does not fit, and anything
/// `read_raw_footer` / `check_int96_statistics` reject.
///
/// Every whole-buffer entry point calls this before handing the bytes to the
/// parquet crate, whose footer decoder can abort the module.
pub(crate) fn precheck_parquet_buffer(bytes: &[u8]) -> Result<RawFooter, String> {
    let len = bytes.len();
    if len < 12 {
        return Err("Parquet file is too small to hold a footer".to_string());
    }
    if &bytes[len - 4..] != b"PAR1" {
        return Err("Not a Parquet file: missing PAR1 footer magic".to_string());
    }
    let mut length = [0u8; 4];
    length.copy_from_slice(&bytes[len - 8..len - 4]);
    let metadata_len = u32::from_le_bytes(length) as usize;
    let footer_start = len
        .checked_sub(12)
        .and_then(|room| room.checked_sub(metadata_len))
        .map(|_| len - 8 - metadata_len)
        .ok_or("Parquet footer length exceeds the file length")?;
    let raw = read_raw_footer(&bytes[footer_start..len - 8])?;
    raw.check_int96_statistics()?;
    Ok(raw)
}

/// Compact protocol wire types.
mod wire {
    pub const STOP: u8 = 0x00;
    pub const BOOL: u8 = 0x01;
    pub const I8: u8 = 0x03;
    pub const I16: u8 = 0x04;
    pub const I32: u8 = 0x05;
    pub const I64: u8 = 0x06;
    pub const DOUBLE: u8 = 0x07;
    pub const BINARY: u8 = 0x08;
    pub const LIST: u8 = 0x09;
    pub const SET: u8 = 0x0A;
    pub const MAP: u8 = 0x0B;
    pub const STRUCT: u8 = 0x0C;
}

/// The type the generated decoder reads for a known field.
#[derive(Clone, Copy)]
enum Ty {
    Bool,
    I8,
    I16,
    I32,
    I64,
    Bytes,
    Str,
    List(&'static Ty),
    Struct(S),
}

/// Structs reachable from `FileMetaData` and `PageHeader`.
#[derive(Clone, Copy)]
enum S {
    /// Every struct with no fields (`StringType`, `TypeDefinedOrder`, ...).
    Empty,
    FileMetaData,
    SchemaElement,
    LogicalType,
    DecimalType,
    TimeUnit,
    /// `TimestampType` and `TimeType`.
    TimeLike,
    IntType,
    RowGroup,
    ColumnChunk,
    ColumnMetaData,
    Statistics,
    SizeStatistics,
    KeyValue,
    SortingColumn,
    PageEncodingStats,
    ColumnCryptoMetaData,
    EncryptionWithColumnKey,
    ColumnOrder,
    EncryptionAlgorithm,
    PageHeader,
    DataPageHeader,
    DictionaryPageHeader,
    DataPageHeaderV2,
    /// `AesGcmV1` and `AesGcmCtrV1`.
    Aes,
}

const LIST_I32: Ty = Ty::List(&Ty::I32);
const LIST_I64: Ty = Ty::List(&Ty::I64);
const LIST_STR: Ty = Ty::List(&Ty::Str);

/// Known fields per `parquet-54.3.1/src/format.rs`.
fn known_field(s: S, id: i16) -> Option<Ty> {
    use Ty::*;
    Some(match (s, id) {
        (S::FileMetaData, 1) => I32,
        (S::FileMetaData, 2) => List(&Struct(S::SchemaElement)),
        (S::FileMetaData, 3) => I64,
        (S::FileMetaData, 4) => List(&Struct(S::RowGroup)),
        (S::FileMetaData, 5) => List(&Struct(S::KeyValue)),
        (S::FileMetaData, 6) => Str,
        (S::FileMetaData, 7) => List(&Struct(S::ColumnOrder)),
        (S::FileMetaData, 8) => Struct(S::EncryptionAlgorithm),
        (S::FileMetaData, 9) => Bytes,
        (S::SchemaElement, 1 | 2 | 3 | 5 | 6 | 7 | 8 | 9) => I32,
        (S::SchemaElement, 4) => Str,
        (S::SchemaElement, 10) => Struct(S::LogicalType),
        (S::LogicalType, 1 | 2 | 3 | 4 | 6 | 11 | 12 | 13 | 14 | 15) => Struct(S::Empty),
        (S::LogicalType, 5) => Struct(S::DecimalType),
        (S::LogicalType, 7 | 8) => Struct(S::TimeLike),
        (S::LogicalType, 10) => Struct(S::IntType),
        (S::DecimalType, 1 | 2) => I32,
        (S::TimeUnit, 1..=3) => Struct(S::Empty),
        (S::TimeLike, 1) => Bool,
        (S::TimeLike, 2) => Struct(S::TimeUnit),
        (S::IntType, 1) => I8,
        (S::IntType, 2) => Bool,
        (S::RowGroup, 1) => List(&Struct(S::ColumnChunk)),
        (S::RowGroup, 2 | 3 | 5 | 6) => I64,
        (S::RowGroup, 4) => List(&Struct(S::SortingColumn)),
        (S::RowGroup, 7) => I16,
        (S::ColumnChunk, 1) => Str,
        (S::ColumnChunk, 2 | 4 | 6) => I64,
        (S::ColumnChunk, 3) => Struct(S::ColumnMetaData),
        (S::ColumnChunk, 5 | 7) => I32,
        (S::ColumnChunk, 8) => Struct(S::ColumnCryptoMetaData),
        (S::ColumnChunk, 9) => Bytes,
        (S::ColumnMetaData, 1 | 4 | 15) => I32,
        (S::ColumnMetaData, 2) => LIST_I32,
        (S::ColumnMetaData, 3) => LIST_STR,
        (S::ColumnMetaData, 5 | 6 | 7 | 9 | 10 | 11 | 14) => I64,
        (S::ColumnMetaData, 8) => List(&Struct(S::KeyValue)),
        (S::ColumnMetaData, 12) => Struct(S::Statistics),
        (S::ColumnMetaData, 13) => List(&Struct(S::PageEncodingStats)),
        (S::ColumnMetaData, 16) => Struct(S::SizeStatistics),
        (S::Statistics, 1 | 2 | 5 | 6) => Bytes,
        (S::Statistics, 3 | 4) => I64,
        (S::Statistics, 7 | 8) => Bool,
        (S::SizeStatistics, 1) => I64,
        (S::SizeStatistics, 2 | 3) => LIST_I64,
        (S::KeyValue, 1 | 2) => Str,
        (S::SortingColumn, 1) => I32,
        (S::SortingColumn, 2 | 3) => Bool,
        (S::PageEncodingStats, 1..=3) => I32,
        (S::ColumnCryptoMetaData, 1) => Struct(S::Empty),
        (S::ColumnCryptoMetaData, 2) => Struct(S::EncryptionWithColumnKey),
        (S::EncryptionWithColumnKey, 1) => LIST_STR,
        (S::EncryptionWithColumnKey, 2) => Bytes,
        (S::ColumnOrder, 1) => Struct(S::Empty),
        (S::EncryptionAlgorithm, 1 | 2) => Struct(S::Aes),
        (S::Aes, 1 | 2) => Bytes,
        (S::Aes, 3) => Bool,
        (S::PageHeader, 1..=4) => I32,
        (S::PageHeader, 5) => Struct(S::DataPageHeader),
        (S::PageHeader, 6) => Struct(S::Empty),
        (S::PageHeader, 7) => Struct(S::DictionaryPageHeader),
        (S::PageHeader, 8) => Struct(S::DataPageHeaderV2),
        (S::DataPageHeader, 1..=4) => I32,
        (S::DataPageHeader, 5) => Struct(S::Statistics),
        (S::DictionaryPageHeader, 1 | 2) => I32,
        (S::DictionaryPageHeader, 3) => Bool,
        (S::DataPageHeaderV2, 1..=6) => I32,
        (S::DataPageHeaderV2, 7) => Bool,
        (S::DataPageHeaderV2, 8) => Struct(S::Statistics),
        _ => return None,
    })
}

struct Reader<'a> {
    buf: &'a [u8],
    pos: usize,
    /// A boolean field's value travels in its field header. Like the parquet
    /// protocol, it waits here for the next `read_bool`, even when the
    /// generated code reads that field as another type.
    pending_bool: Option<bool>,
    /// Page headers are read through the thrift crate's own protocol, which can
    /// skip sets and maps. Parquet's, for footers, can't.
    skips_sets: bool,
}

type R<T> = Result<T, String>;

impl<'a> Reader<'a> {
    fn remaining(&self) -> usize {
        self.buf.len() - self.pos
    }

    fn byte(&mut self) -> R<u8> {
        let byte = *self.buf.get(self.pos).ok_or("unexpected end of footer")?;
        self.pos += 1;
        Ok(byte)
    }

    fn take(&mut self, length: usize) -> R<&'a [u8]> {
        if length > self.remaining() {
            return Err("unexpected end of footer".to_string());
        }
        let bytes = &self.buf[self.pos..self.pos + length];
        self.pos += length;
        Ok(bytes)
    }

    fn varint(&mut self) -> R<u64> {
        let mut value = 0u64;
        for index in 0..MAX_VARINT_BYTES {
            let byte = self.byte()?;
            value |= u64::from(byte & 0x7F).wrapping_shl(7 * index as u32);
            if byte & 0x80 == 0 {
                return Ok(value);
            }
        }
        Err("varint is too long".to_string())
    }

    fn zigzag(&mut self) -> R<i64> {
        let value = self.varint()?;
        Ok((value >> 1) as i64 ^ -((value & 1) as i64))
    }

    fn read_i16(&mut self) -> R<i16> {
        Ok(self.zigzag()? as i16)
    }

    fn read_i32(&mut self) -> R<i32> {
        Ok(self.zigzag()? as i32)
    }

    fn read_bytes(&mut self) -> R<&'a [u8]> {
        // `as usize` matches the parquet protocol, including on wasm32.
        let length = self.varint()? as usize;
        self.take(length)
    }

    fn read_str(&mut self) -> R<()> {
        let bytes = self.read_bytes()?;
        std::str::from_utf8(bytes).map_err(|e| e.to_string())?;
        Ok(())
    }

    fn read_bool(&mut self) -> R<bool> {
        if let Some(value) = self.pending_bool.take() {
            return Ok(value);
        }
        match self.byte()? {
            0x01 => Ok(true),
            0x00 | 0x02 => Ok(false),
            other => Err(format!("cannot convert {other} into bool")),
        }
    }

    fn wire_type(nibble: u8) -> R<u8> {
        match nibble {
            wire::STOP | wire::I8..=wire::STRUCT => Ok(nibble),
            other => Err(format!("cannot convert {other} into a thrift type")),
        }
    }

    fn element_type(nibble: u8) -> R<u8> {
        match nibble {
            0x01 | 0x02 => Ok(wire::BOOL),
            nibble => Self::wire_type(nibble),
        }
    }

    /// The next field's `(id, wire type)`, or `None` at the struct's stop.
    fn field_begin(&mut self, last_id: &mut i16) -> R<Option<(i16, u8)>> {
        let header = self.byte()?;
        let delta = header >> 4;
        let field_type = match header & 0x0F {
            0x01 => {
                self.pending_bool = Some(true);
                wire::BOOL
            }
            0x02 => {
                self.pending_bool = Some(false);
                wire::BOOL
            }
            nibble => Self::wire_type(nibble)?,
        };
        if field_type == wire::STOP {
            return Ok(None);
        }
        *last_id = if delta != 0 {
            last_id
                .checked_add(i16::from(delta))
                .ok_or("field id overflows")?
        } else {
            self.read_i16()?
        };
        Ok(Some((*last_id, field_type)))
    }

    fn list_begin(&mut self) -> R<(u8, i32)> {
        let header = self.byte()?;
        let element_type = Self::element_type(header & 0x0F)?;
        let short_count = header >> 4;
        let count = if short_count != 15 {
            i32::from(short_count)
        } else {
            self.varint()? as i32
        };
        Ok((element_type, count))
    }

    /// Begin a list the generated code collects into a `Vec`. It reserves the
    /// declared length up front, so a negative length or one the remaining
    /// bytes cannot hold would trap; every element takes at least one byte.
    fn known_list_begin(&mut self) -> R<usize> {
        let (_, count) = self.list_begin()?;
        let count = usize::try_from(count).map_err(|_| "list length is negative")?;
        if count > self.remaining() {
            return Err(format!(
                "list claims {count} elements but only {} bytes remain",
                self.remaining()
            ));
        }
        Ok(count)
    }

    fn skip(&mut self, field_type: u8, depth: u8) -> R<()> {
        if depth == 0 {
            return Err("thrift nesting is too deep".to_string());
        }
        match field_type {
            wire::BOOL => self.read_bool().map(drop),
            wire::I8 => self.byte().map(drop),
            wire::I16 | wire::I32 | wire::I64 => self.zigzag().map(drop),
            wire::DOUBLE => self.take(8).map(drop),
            wire::BINARY => self.read_str(),
            wire::STRUCT => {
                let mut last_id = 0;
                while let Some((_, field_type)) = self.field_begin(&mut last_id)? {
                    self.skip(field_type, depth - 1)?;
                }
                Ok(())
            }
            wire::LIST => {
                let (element_type, count) = self.list_begin()?;
                for _ in 0..count {
                    self.skip(element_type, depth - 1)?;
                }
                Ok(())
            }
            wire::SET if self.skips_sets => self.skip(wire::LIST, depth),
            wire::MAP if self.skips_sets => {
                let count = self.varint()? as i32;
                let types = if count == 0 { 0 } else { self.byte()? };
                for _ in 0..count {
                    for nibble in [types >> 4, types & 0x0F] {
                        self.skip(Self::element_type(nibble)?, depth - 1)?;
                    }
                }
                Ok(())
            }
            wire::SET | wire::MAP => Err("thrift sets and maps are not supported".to_string()),
            other => Err(format!("cannot skip thrift type {other}")),
        }
    }

    /// Read a known field, or skip an unknown one, the way the generated
    /// decoder does.
    fn field(&mut self, s: S, id: i16, field_type: u8) -> R<()> {
        match known_field(s, id) {
            Some(ty) => self.expected(ty),
            None => self.skip(field_type, MAX_SKIP_DEPTH),
        }
    }

    fn expected(&mut self, ty: Ty) -> R<()> {
        match ty {
            Ty::Bool => self.read_bool().map(drop),
            Ty::I8 => self.byte().map(drop),
            Ty::I16 | Ty::I32 | Ty::I64 => self.zigzag().map(drop),
            Ty::Bytes => self.read_bytes().map(drop),
            Ty::Str => self.read_str(),
            Ty::List(element) => {
                for _ in 0..self.known_list_begin()? {
                    self.expected(*element)?;
                }
                Ok(())
            }
            Ty::Struct(s) => self.known_struct(s),
        }
    }

    fn known_struct(&mut self, s: S) -> R<()> {
        let mut last_id = 0;
        while let Some((id, field_type)) = self.field_begin(&mut last_id)? {
            self.field(s, id, field_type)?;
        }
        Ok(())
    }

    fn page_header(&mut self) -> R<PageFields> {
        let mut header = PageFields::default();
        let mut last_id = 0;
        while let Some((id, field_type)) = self.field_begin(&mut last_id)? {
            match id {
                1 => header.page_type = self.read_i32()?,
                2 => header.uncompressed = self.read_i32()?,
                3 => header.compressed = self.read_i32()?,
                5 => header.data = self.data_header(S::DataPageHeader)?,
                7 => header.dictionary_values = self.data_header(S::DictionaryPageHeader)?.values,
                8 => header.data_v2 = Some(self.data_header(S::DataPageHeaderV2)?),
                _ => self.field(S::PageHeader, id, field_type)?,
            }
        }
        Ok(header)
    }

    fn data_header(&mut self, s: S) -> R<DataFields> {
        let mut header = DataFields::default();
        let mut last_id = 0;
        while let Some((id, field_type)) = self.field_begin(&mut last_id)? {
            match (s, id) {
                (_, 1) => header.values = self.read_i32()?,
                (S::DataPageHeader, 2) | (S::DataPageHeaderV2, 4) => {
                    header.encoding = self.read_i32()?;
                }
                (S::DataPageHeaderV2, 5) => header.levels[0] = self.read_i32()?,
                (S::DataPageHeaderV2, 6) => header.levels[1] = self.read_i32()?,
                (S::DataPageHeader, 5) | (S::DataPageHeaderV2, 8) => {
                    header.statistics = self.statistics()?;
                }
                _ => self.field(s, id, field_type)?,
            }
        }
        Ok(header)
    }

    fn file_metadata(&mut self) -> R<RawFooter> {
        let mut footer = RawFooter::default();
        let mut last_id = 0;
        while let Some((id, field_type)) = self.field_begin(&mut last_id)? {
            match id {
                2 => {
                    let count = self.known_list_begin()?;
                    let mut elements = Vec::with_capacity(count);
                    for _ in 0..count {
                        elements.push(self.schema_element()?);
                    }
                    // parquet's `from_thrift_helper` builds a non-root group
                    // without a repetition type, and `SchemaDescriptor::new`
                    // then asserts it has one.
                    if elements
                        .iter()
                        .skip(1)
                        .any(|e| !e.is_leaf() && e.repetition.is_none())
                    {
                        return Err("schema group has no repetition type".to_string());
                    }
                    // parquet keeps the root's annotation but never its
                    // repetition, and Arrow's list conversion, which a map
                    // with a one-field entry also takes, asserts one.
                    if elements.first().is_some_and(|root| root.map || root.list) {
                        return Err("schema root is annotated as a map or a list".to_string());
                    }
                    // `visit_map` reads the fields of a map's only child
                    // without checking it is a group, and parquet panics on a
                    // primitive's fields. In preorder that child comes next.
                    let primitive_entry = elements
                        .iter()
                        .zip(elements.iter().skip(1))
                        .any(|(map, entry)| map.map && map.children == Some(1) && entry.is_leaf());
                    if primitive_entry {
                        return Err("schema map entry is not a group".to_string());
                    }
                    // Preorder: every non-root element without children is a
                    // leaf, as in parquet's `from_thrift_helper`.
                    footer.leaf_types = elements
                        .iter()
                        .skip(1)
                        .filter(|e| e.is_leaf())
                        .map(|e| e.physical)
                        .collect();
                }
                4 => {
                    let count = self.known_list_begin()?;
                    let mut groups = Vec::with_capacity(count);
                    for _ in 0..count {
                        groups.push(self.row_group()?);
                    }
                    footer.row_groups = groups;
                }
                _ => self.field(S::FileMetaData, id, field_type)?,
            }
        }
        Ok(footer)
    }

    fn schema_element(&mut self) -> R<RawSchemaElement> {
        let mut element = RawSchemaElement::default();
        let mut last_id = 0;
        while let Some((id, field_type)) = self.field_begin(&mut last_id)? {
            match id {
                1 => element.physical = Some(self.read_i32()?),
                3 => element.repetition = Some(self.read_i32()?),
                5 => element.children = Some(self.read_i32()?),
                6 => {
                    let converted = self.read_i32()?;
                    element.map |= CONVERTED_MAP.contains(&converted);
                    element.list |= converted == CONVERTED_LIST;
                }
                10 => {
                    let (map, list) = self.logical_map_or_list()?;
                    element.map |= map;
                    element.list |= list;
                }
                _ => self.field(S::SchemaElement, id, field_type)?,
            }
        }
        Ok(element)
    }

    /// Read a `LogicalType` union as `known_struct` would, noting whether it
    /// names `MAP` and whether it names `LIST`.
    fn logical_map_or_list(&mut self) -> R<(bool, bool)> {
        let (mut map, mut list) = (false, false);
        let mut last_id = 0;
        while let Some((id, field_type)) = self.field_begin(&mut last_id)? {
            map |= id == LOGICAL_MAP;
            list |= id == LOGICAL_LIST;
            self.field(S::LogicalType, id, field_type)?;
        }
        Ok((map, list))
    }

    fn row_group(&mut self) -> R<Vec<RawChunk>> {
        let mut chunks = Vec::new();
        let mut last_id = 0;
        while let Some((id, field_type)) = self.field_begin(&mut last_id)? {
            match id {
                1 => {
                    let count = self.known_list_begin()?;
                    let mut next = Vec::with_capacity(count);
                    for _ in 0..count {
                        next.push(self.column_chunk()?);
                    }
                    chunks = next;
                }
                _ => self.field(S::RowGroup, id, field_type)?,
            }
        }
        Ok(chunks)
    }

    fn column_chunk(&mut self) -> R<RawChunk> {
        let mut chunk = RawChunk::default();
        let mut last_id = 0;
        while let Some((id, field_type)) = self.field_begin(&mut last_id)? {
            match id {
                3 => chunk = self.column_metadata()?,
                _ => self.field(S::ColumnChunk, id, field_type)?,
            }
        }
        Ok(chunk)
    }

    fn column_metadata(&mut self) -> R<RawChunk> {
        let mut chunk = RawChunk::default();
        let mut last_id = 0;
        while let Some((id, field_type)) = self.field_begin(&mut last_id)? {
            match id {
                1 => chunk.physical_type = Some(self.read_i32()?),
                12 => chunk.statistics = Some(self.statistics()?),
                _ => self.field(S::ColumnMetaData, id, field_type)?,
            }
        }
        Ok(chunk)
    }

    fn statistics(&mut self) -> R<RawStatistics> {
        let mut stats = RawStatistics::default();
        let mut last_id = 0;
        while let Some((id, field_type)) = self.field_begin(&mut last_id)? {
            match id {
                1 => stats.bound_lengths[0] = Some(self.read_bytes()?.len()),
                2 => stats.bound_lengths[1] = Some(self.read_bytes()?.len()),
                3 => stats.null_count = Some(self.zigzag()?),
                5 => stats.bound_lengths[2] = Some(self.read_bytes()?.len()),
                6 => stats.bound_lengths[3] = Some(self.read_bytes()?.len()),
                _ => self.field(S::Statistics, id, field_type)?,
            }
        }
        Ok(stats)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Footer bytes from a real writer, the way `open_parquet_file` sees them.
    fn footer_of(file: &[u8]) -> &[u8] {
        let n = file.len();
        let length = u32::from_le_bytes(file[n - 8..n - 4].try_into().unwrap()) as usize;
        &file[n - 8 - length..n - 8]
    }

    fn written_file() -> Vec<u8> {
        use arrow::array::{ArrayRef, Int64Array, StringArray};
        use arrow::record_batch::RecordBatch;
        use std::sync::Arc;
        let batch = RecordBatch::try_from_iter(vec![
            (
                "n",
                Arc::new(Int64Array::from(vec![Some(1), None, Some(3), Some(4)])) as ArrayRef,
            ),
            (
                "s",
                Arc::new(StringArray::from(vec![Some("a"), Some("b"), None, None])) as ArrayRef,
            ),
        ])
        .unwrap();
        let mut bytes = Vec::new();
        let properties = parquet::file::properties::WriterProperties::builder()
            .set_max_row_group_size(2)
            .build();
        let mut writer =
            parquet::arrow::ArrowWriter::try_new(&mut bytes, batch.schema(), Some(properties))
                .unwrap();
        writer.write(&batch).unwrap();
        writer.close().unwrap();
        bytes
    }

    #[test]
    fn reads_what_the_parquet_decoder_reads() {
        let file = written_file();
        let raw = read_raw_footer(footer_of(&file)).unwrap();
        let decoded =
            parquet::file::metadata::ParquetMetaDataReader::decode_metadata(footer_of(&file))
                .unwrap();
        assert_eq!(raw.leaf_types, vec![Some(2), Some(6)]);
        assert_eq!(raw.row_groups.len(), decoded.num_row_groups());
        for (group, chunks) in raw.row_groups.iter().enumerate() {
            assert_eq!(chunks.len(), 2);
            for (leaf, chunk) in chunks.iter().enumerate() {
                let stats = decoded.row_group(group).column(leaf).statistics().unwrap();
                let raw_stats = chunk.statistics.as_ref().unwrap();
                assert_eq!(
                    raw_stats.null_count.map(|n| n as u64),
                    stats.null_count_opt()
                );
                assert_eq!(
                    raw_stats.bound_lengths[3],
                    stats.min_bytes_opt().map(<[u8]>::len)
                );
                assert!(raw.null_count_present(group, leaf));
            }
        }
        raw.check_int96_statistics().unwrap();
    }

    #[test]
    fn truncated_and_absurd_footers_are_errors() {
        let file = written_file();
        let footer = footer_of(&file);
        for end in [0, 1, footer.len() / 2, footer.len() - 1] {
            assert!(read_raw_footer(&footer[..end]).is_err(), "prefix {end}");
        }
        // FileMetaData field 2 (schema): a list of structs claiming
        // 2^31 - 1 elements, which the generated decoder would reserve.
        let absurd = [0x29, 0xFC, 0xFF, 0xFF, 0xFF, 0xFF, 0x07, 0x00];
        let error = read_raw_footer(&absurd).unwrap_err();
        assert!(error.contains("list claims"), "{error}");
        // The same list with a negative length.
        let negative = [0x29, 0xFC, 0xFF, 0xFF, 0xFF, 0xFF, 0x0F, 0x00];
        let error = read_raw_footer(&negative).unwrap_err();
        assert!(error.contains("negative"), "{error}");
        // An unknown double field with fewer than 8 bytes left.
        let short_double = [0xA7, 0x00, 0x00];
        assert!(read_raw_footer(&short_double).is_err());
    }

    #[test]
    fn a_schema_group_without_repetition_is_an_error() {
        use crate::test_footers::group_footer;
        use parquet::format::FieldRepetitionType;
        let metadata = |tail: &[u8]| tail[..tail.len() - 8].to_vec();
        let (tail, _) = group_footer(None);
        let refused = read_raw_footer(&metadata(&tail)).unwrap_err();
        assert!(refused.contains("repetition"), "{refused}");
        for repetition in [FieldRepetitionType::REQUIRED, FieldRepetitionType::OPTIONAL] {
            let (tail, _) = group_footer(Some(repetition));
            let raw = read_raw_footer(&metadata(&tail)).unwrap();
            assert_eq!(raw.leaf_types, [Some(1)]);
        }
    }

    #[test]
    fn a_root_annotated_as_a_map_or_a_list_is_an_error() {
        use crate::test_footers::{annotated_root_footer, ROOT_MAP_OR_LIST_ANNOTATIONS};
        for annotation in ROOT_MAP_OR_LIST_ANNOTATIONS {
            let (tail, _) = annotated_root_footer(annotation());
            let refused = read_raw_footer(&tail[..tail.len() - 8]).unwrap_err();
            assert!(refused.contains("map or a list"), "{refused}");
        }
    }

    #[test]
    fn a_map_whose_entry_is_a_primitive_is_an_error() {
        use crate::test_footers::primitive_map_entry_footer;
        for logical in [false, true] {
            let (tail, _) = primitive_map_entry_footer(logical);
            let refused = read_raw_footer(&tail[..tail.len() - 8]).unwrap_err();
            assert!(refused.contains("map entry"), "{refused}");
        }
    }
}
