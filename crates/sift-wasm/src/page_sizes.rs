//! What a Parquet file's pages say they decode to, checked before any of them
//! is decoded.
//!
//! The decoded-bytes limit is measured on finished batches, so it can't stop
//! an allocation inside one. Text compresses without bound: a page of a few
//! hundred bytes can hold one 60 MB value, and a dictionary can repeat a
//! 3 MB value in every row of a batch. Under an allocation cap, one such
//! batch aborts the instance for everyone who shares it.
//!
//! Two kinds of check here, which must not be mixed up:
//!
//! - The pages that store text and binary values are never larger than what
//!   they decode to, so a sum past the decoded-bytes limit refuses only files
//!   that limit refuses too.
//! - The rest are worst cases, and many good files fall under them. They are
//!   compared to the memory left under the allocation cap, and never refuse
//!   anything without one.
//!
//! Sizes come from page headers, which is where the decoder takes them. A page
//! whose compressed bytes expand past its own header is not caught.

use std::ops::Range;
use std::sync::Arc;

use arrow::datatypes::{DataType, Schema};
use parquet::basic::Type;
use parquet::column::page::{Page, PageReader};
use parquet::errors::ParquetError;
use parquet::file::metadata::{ColumnChunkMetaData, ParquetMetaData};
use parquet::file::reader::ChunkReader;
use parquet::file::serialized_reader::SerializedPageReader;
use parquet::schema::types::ColumnDescriptor;

use crate::alloc_cap::headroom;
use crate::footer_thrift::{read_page_header, PageKind};
use crate::page_values::{entry_lengths, for_each_value, Levels};
use crate::parquet_file::{chunk_range, contains_type, is_view};
use crate::store::{check_file_limit, FileLimits, FileUsage, PARQUET_BATCH_ROWS};

/// How much of the chosen row groups a load needs.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Scope {
    Whole,
    /// Rows from the start, for as long as they fit.
    Prefix,
}

/// Why pages were not admitted.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Refusal {
    /// They are, or may be, too large for what the load has left.
    TooLarge(String),
    /// They can't be decoded at any size.
    Invalid(String),
}

impl Refusal {
    pub(crate) fn into_message(self) -> String {
        match self {
            Self::TooLarge(message) | Self::Invalid(message) => message,
        }
    }
}

/// How to decode the row groups a load was admitted for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Plan {
    /// The groups to decode together.
    pub(crate) groups: Range<usize>,
    pub(crate) batch_rows: usize,
}

/// What some values decode to, in bytes.
#[derive(Clone, Copy, Default)]
struct Weight {
    /// At least this much is kept.
    certain: u64,
    /// About this much is kept.
    kept: u64,
    /// The most held at once to decode them.
    peak: u64,
    /// `peak`, when nothing is decoded with them, so no buffer has to grow.
    alone: u64,
}

impl Weight {
    fn and(self, other: Self) -> Self {
        Self {
            certain: self.certain.saturating_add(other.certain),
            kept: self.kept.saturating_add(other.kept),
            peak: self.peak.saturating_add(other.peak),
            alone: self.alone.saturating_add(other.alone),
        }
    }

    /// A copy of these values, made and dropped while they are decoded.
    fn copied(self) -> Self {
        Self {
            certain: 0,
            kept: 0,
            peak: self.kept,
            alone: self.kept,
        }
    }

    fn times(self, count: u64) -> Self {
        Self {
            certain: self.certain.saturating_mul(count),
            kept: self.kept.saturating_mul(count),
            peak: self.peak.saturating_mul(count),
            alone: self.alone.saturating_mul(count),
        }
    }
}

/// One load's view of a file. `usage` is what the load already keeps.
pub(crate) struct Load<'a> {
    pub(crate) metadata: &'a ParquetMetaData,
    pub(crate) schema: &'a Schema,
    pub(crate) scope: Scope,
    pub(crate) limits: FileLimits,
    pub(crate) usage: &'a FileUsage,
}

impl Load<'_> {
    /// How to decode the first of `groups`, and as many more as fill a batch
    /// with it, or why it can't be decoded at all.
    pub(crate) fn admit<R: ChunkReader + 'static>(
        &self,
        reader: &Arc<R>,
        groups: Range<usize>,
    ) -> Result<Plan, Refusal> {
        // On wasm32 `usize::MAX` is only 4 GiB, and a file that loads can be
        // estimated above that.
        let free = Some(headroom()).filter(|free| *free != usize::MAX);
        self.admit_within(reader, groups, free.map(|free| free as u64))
    }

    /// `admit`, with the bytes `free` under the allocation cap. `None` is no
    /// cap, and then no estimate is too large.
    fn admit_within<R: ChunkReader + 'static>(
        &self,
        reader: &Arc<R>,
        groups: Range<usize>,
        free: Option<u64>,
    ) -> Result<Plan, Refusal> {
        let limit = u64::from(self.limits.decoded_bytes);
        let left = limit.saturating_sub(self.usage.memory.bytes);
        let mut plan = Plan {
            groups: groups.start..groups.start,
            batch_rows: PARQUET_BATCH_ROWS as usize,
        };
        let (mut text, mut rows, mut all) = (Text::default(), 0u64, Weight::default());
        for index in groups {
            let first = index == plan.groups.start;
            let group = match self.read_group(reader, index, free, &mut text) {
                Ok(group) => group,
                // Refused on its own, after the groups before it.
                Err(_) if !first => break,
                Err(refusal) => return Err(refusal),
            };
            all = all.and(group.all());
            let room = free.map(|free| free.saturating_sub(group.pages));
            match room.filter(|room| all.peak > *room) {
                None => {
                    let batch_rows = left / group.widest_entries.max(1);
                    plan.batch_rows = plan.batch_rows.min(batch_rows.max(1) as usize);
                }
                Some(_) if !first => break,
                Some(room) => {
                    plan.batch_rows = self.measured_batch(reader, &group, left, room)?;
                    plan.groups.end = index + 1;
                    break;
                }
            }
            plan.groups.end = index + 1;
            rows = rows.saturating_add(group.rows);
            if rows >= PARQUET_BATCH_ROWS {
                break;
            }
        }
        Ok(plan)
    }

    fn read_group<R: ChunkReader + 'static>(
        &self,
        reader: &Arc<R>,
        index: usize,
        free: Option<u64>,
        text: &mut Text,
    ) -> Result<Group<'_>, Refusal> {
        let limit = u64::from(self.limits.decoded_bytes);
        let has = |wanted: fn(&DataType) -> bool| {
            (self.schema.fields().iter()).any(|field| contains_type(field.data_type(), wanted))
        };
        let views = has(is_view);
        let large_lists = has(|t| matches!(t, DataType::LargeList(_)));
        let metadata = self.metadata.row_group(index);
        let mut group = Group {
            rows: u64::try_from(metadata.num_rows()).unwrap_or(0),
            columns: Vec::with_capacity(metadata.num_columns()),
            pages: 0,
            widest_entries: 0,
        };
        // Every column of a batch is decoded before the batch is measured.
        for chunk in metadata.columns() {
            let sizes = ChunkSizes::read(reader.as_ref(), chunk).map_err(Refusal::Invalid)?;
            let binary = chunk.column_type() == Type::BYTE_ARRAY;
            if binary {
                text.stored = text.stored.saturating_add(sizes.stored);
                text.slack = text.slack.saturating_add(sizes.slack);
            }
            let stored = self.usage.memory.bytes.saturating_add(text.stored);
            if self.scope == Scope::Whole && stored > limit.saturating_add(text.slack) {
                check_file_limit(stored, self.limits.decoded_bytes, "decoded bytes")
                    .map_err(Refusal::TooLarge)?;
            }
            if let Some(free) = free {
                fits(group.pages.saturating_add(sizes.open), free, "pages")?;
            }
            group.pages = group.pages.saturating_add(sizes.held);
            let entry = if binary && sizes.dictionary {
                let entries = dictionary(reader, chunk).map_err(Refusal::Invalid)?;
                entries.into_iter().max().map_or(0, u64::from)
            } else {
                0
            };
            if chunk.column_descr().max_rep_level() == 0 {
                group.widest_entries = group.widest_entries.saturating_add(entry);
            }
            group.columns.push(Column {
                chunk,
                views,
                large_lists,
                entry,
                sizes,
            });
        }
        Ok(group)
    }

    /// The most rows a batch of `group` can have without running out of `room`
    /// before the load ends or the decoded-bytes limit stops it.
    fn measured_batch<R: ChunkReader + 'static>(
        &self,
        reader: &Arc<R>,
        group: &Group<'_>,
        left: u64,
        room: u64,
    ) -> Result<usize, Refusal> {
        let wanted = match self.scope {
            Scope::Whole => group.rows,
            Scope::Prefix => {
                let rows = u64::from(self.limits.rows).saturating_sub(self.usage.rows);
                group.rows.min(rows)
            }
        };
        fits(
            wanted.saturating_mul(size_of::<Weight>() as u64),
            room / 2,
            "rows",
        )?;
        let mut rows = vec![Weight::default(); wanted as usize];
        for column in &group.columns {
            column.weigh_rows(reader, &mut rows, left.saturating_add(room))?;
        }
        let most = (left / group.widest_entries.max(1)).clamp(1, PARQUET_BATCH_ROWS);
        let mut batch = most as usize;
        loop {
            match run_out(&rows, batch, left, room) {
                // A preview shows something only if its first batch fits.
                None if self.scope == Scope::Whole || self.usage.rows > 0 => return Ok(batch),
                None if batch == 1
                    || with_spare(sum(&rows[..batch.min(rows.len())]).kept) <= left =>
                {
                    return Ok(batch)
                }
                Some(peak) if batch == 1 => fits(peak, room, "rows")?,
                _ => {}
            }
            batch /= 2;
        }
    }
}

fn sum(rows: &[Weight]) -> Weight {
    rows.iter()
        .fold(Weight::default(), |all, row| all.and(*row))
}

/// What `kept` bytes take with the spare room of the buffers they grew in.
fn with_spare(kept: u64) -> u64 {
    kept.saturating_add(kept / 2)
}

/// The memory needed by the first batch that `room` can't hold, if the load
/// gets to one.
fn run_out(rows: &[Weight], batch: usize, left: u64, room: u64) -> Option<u64> {
    let mut before = Weight::default();
    for rows in rows.chunks(batch) {
        let rows = sum(rows);
        // The limit counts spare room too, so what is kept never passes it.
        let peak = if batch == 1 { rows.alone } else { rows.peak };
        let needed = with_spare(before.kept).min(left).saturating_add(peak);
        if needed > room {
            return Some(needed);
        }
        before = before.and(rows);
        if before.certain > left {
            break;
        }
    }
    None
}

/// Text certain to be kept, across the groups read so far.
#[derive(Default)]
struct Text {
    stored: u64,
    slack: u64,
}

struct Group<'a> {
    rows: u64,
    columns: Vec<Column<'a>>,
    /// What can be held at once for pages while rows are decoded.
    pages: u64,
    /// The widest dictionary value of each flat column.
    widest_entries: u64,
}

impl Group<'_> {
    fn all(&self) -> Weight {
        (self.columns.iter()).fold(Weight::default(), |all, column| all.and(column.all()))
    }
}

struct Column<'a> {
    chunk: &'a ColumnChunkMetaData,
    sizes: ChunkSizes,
    /// Text may be decoded to views.
    views: bool,
    /// Lists may be decoded with 64-bit offsets.
    large_lists: bool,
    /// The widest dictionary value.
    entry: u64,
}

impl Column<'_> {
    /// One value of the column, apart from its text.
    fn value(&self) -> Weight {
        let descr = self.chunk.column_descr();
        // A narrow integer takes 1 byte and is stored as 4; a boolean, a bit.
        let (certain, kept) = match self.chunk.column_type() {
            Type::BOOLEAN => (0, 1),
            Type::INT32 => (1, 4),
            Type::FLOAT => (4, 4),
            Type::INT64 | Type::DOUBLE | Type::INT96 => (8, 8),
            Type::BYTE_ARRAY => (4, if self.views { 16 } else { 4 }),
            Type::FIXED_LEN_BYTE_ARRAY => {
                let width = u64::try_from(descr.type_length()).unwrap_or(0);
                (width, width)
            }
        };
        // Buffers double as they grow.
        let (mut peak, mut alone) = (2 * kept, kept);
        if descr.max_rep_level() > 0 {
            // For each value of a list, the decoder holds two 16-bit levels,
            // and sets memory aside for an offset and a copy.
            let extra = kept + if self.large_lists { 8 } else { 4 };
            (peak, alone) = (peak + extra + 8, alone + extra + 6);
            if self.chunk.column_type() == Type::BYTE_ARRAY {
                alone = peak;
            }
        }
        Weight {
            certain,
            kept,
            peak,
            alone,
        }
    }

    fn text(&self, length: u64) -> Weight {
        // The decoder keeps a copy of the last value when the next one can
        // start with it.
        let copies = if self.sizes.shares_prefixes { 3 } else { 2 };
        Weight {
            certain: length,
            kept: length,
            peak: length.saturating_mul(copies),
            alone: if self.chunk.column_descr().max_rep_level() > 0 {
                length.saturating_mul(copies)
            } else {
                length.saturating_mul(copies - 1)
            },
        }
    }

    /// At least what the whole chunk decodes to.
    fn all(&self) -> Weight {
        let text = if self.sizes.shares_prefixes {
            u64::MAX
        } else if self.chunk.column_type() == Type::BYTE_ARRAY {
            (self.sizes.dictionary_values.saturating_mul(self.entry))
                .saturating_add(self.sizes.stored)
        } else {
            0
        };
        let text = self.text(text);
        let all = self.value().times(self.sizes.values).and(text);
        if self.chunk.column_descr().max_rep_level() == 0 {
            return all;
        }
        all.and(text.copied())
    }

    /// Add to each of `rows` what the column takes there. Rows after the
    /// column alone keeps `most` bytes are never decoded: the last batch to
    /// start under the limit would have to be larger than the room for it.
    fn weigh_rows<R: ChunkReader + 'static>(
        &self,
        reader: &Arc<R>,
        rows: &mut [Weight],
        most: u64,
    ) -> Result<(), Refusal> {
        let descr = self.chunk.column_descr();
        let levels = levels(descr);
        let is_text = self.chunk.column_type() == Type::BYTE_ARRAY;
        let value = self.value();
        if levels.max_rep == 0 && !is_text {
            rows.iter_mut().for_each(|row| *row = row.and(value));
            return Ok(());
        }
        let entries = if is_text && self.sizes.dictionary {
            dictionary(reader, self.chunk).map_err(Refusal::Invalid)?
        } else {
            Vec::new()
        };
        let entries = is_text.then_some(entries.as_slice());
        let mut add = |weigh: &dyn Fn(u32) -> Weight| -> Result<bool, Refusal> {
            let invalid = |e: ParquetError| Refusal::Invalid(e.to_string());
            let mut pages = page_reader(reader, self.chunk).map_err(invalid)?;
            let (mut started, mut certain, mut gaps) = (0usize, 0u64, false);
            while let Some(page) = pages.get_next_page().map_err(invalid)? {
                if matches!(page, Page::DictionaryPage { .. }) {
                    continue;
                }
                let read = for_each_value(&page, levels, entries, |item| {
                    started += usize::from(item.starts_row);
                    let Some(row) = rows.get_mut(started.saturating_sub(1)) else {
                        return false;
                    };
                    *row = row.and(weigh(item.length));
                    gaps |= item.is_gap;
                    certain = certain.saturating_add(value.certain + u64::from(item.length));
                    certain <= most
                });
                if read.is_none() {
                    // Unreadable here, so take the chunk to be spread evenly.
                    let each = self.all().peak.min(most) / rows.len().max(1) as u64;
                    let each = Weight {
                        certain: 0,
                        kept: each / 3,
                        peak: each,
                        alone: each,
                    };
                    rows.iter_mut().for_each(|row| *row = row.and(each));
                    return Ok(false);
                }
                if certain > most || started > rows.len() {
                    break;
                }
            }
            Ok(gaps)
        };
        let weigh = |length| value.and(self.text(u64::from(length)));
        // Text around an empty or null list is copied to leave its place out.
        if add(&weigh)? && is_text && levels.max_rep > 0 {
            add(&|length| self.text(u64::from(length)).copied())?;
        }
        Ok(())
    }
}

fn levels(column: &ColumnDescriptor) -> Levels {
    Levels {
        max_rep: column.max_rep_level(),
        max_def: column.max_def_level(),
        nullable: column.self_type().is_optional(),
    }
}

fn page_reader<R: ChunkReader + 'static>(
    reader: &Arc<R>,
    column: &ColumnChunkMetaData,
) -> Result<SerializedPageReader<R>, ParquetError> {
    // The row count matters only when page locations are given.
    SerializedPageReader::new(reader.clone(), column, 0, None)
}

fn fits(bytes: u64, room: u64, what: &str) -> Result<(), Refusal> {
    if bytes > room {
        return Err(Refusal::TooLarge(format!(
            "Parquet {what} can take {bytes} decoded bytes, more than the memory left"
        )));
    }
    Ok(())
}

/// What one column chunk's page headers declare.
#[derive(Default)]
struct ChunkSizes {
    /// The pages that hold values themselves, decompressed: the dictionary, and
    /// the data pages that don't refer to it.
    stored: u64,
    /// The most held at once for pages while rows are decoded: the dictionary,
    /// two data pages as the decoder moves between them, and the compressed
    /// bytes of the one being read.
    held: u64,
    /// `held`, or what it takes to copy the dictionary out of its page.
    open: u64,
    values: u64,
    dictionary: bool,
    /// Values in the pages that refer to the dictionary.
    dictionary_values: u64,
    /// Level lengths and checksums, which no array keeps.
    slack: u64,
    /// Some values are stored without the prefix they share, so `stored` is
    /// less than they decode to.
    shares_prefixes: bool,
}

impl ChunkSizes {
    fn read<R: ChunkReader>(reader: &R, column: &ColumnChunkMetaData) -> Result<Self, String> {
        let mut sizes = Self::default();
        let (mut dictionary, mut packed) = (0, 0);
        let (mut largest, mut second) = (0u64, 0u64);
        let (start, length) = chunk_range(column)?;
        // `get_bytes` may panic past the end of the file. The decoder reports a
        // length that reaches past it.
        let length = reader
            .len()
            .checked_sub(start)
            .ok_or("Parquet column chunk lies outside the file")?
            .min(length);
        // A chunk of an empty row group has no bytes, so none are fetched.
        if length == 0 {
            return Ok(sizes);
        }
        let chunk = reader
            .get_bytes(start, length as usize)
            .map_err(|e| e.to_string())?;
        let int96 = column.column_type() == Type::INT96;
        let (mut at, mut is_first) = (0, true);
        // To the end of the chunk, as the decoder reads it: the footer's count
        // of values can be wrong.
        while at < chunk.len() {
            let (header, header_length) = read_page_header(&chunk[at..], int96)?;
            let uncompressed = header.uncompressed;
            match header.kind {
                PageKind::Index => {}
                PageKind::Dictionary if is_first => {
                    sizes.dictionary = true;
                    sizes.stored = sizes.stored.saturating_add(uncompressed);
                    dictionary = uncompressed;
                }
                // The decoder takes one at any time, and its size then counts
                // on top of what is measured here.
                PageKind::Dictionary => {
                    return Err("Parquet column chunk has a misplaced dictionary page".to_string());
                }
                PageKind::Data => {
                    let values = header.values;
                    let mut held = uncompressed;
                    if header.shares_prefixes() {
                        sizes.shares_prefixes = true;
                        // The decoder lists every prefix and suffix length.
                        held = held.saturating_add(values.saturating_mul(8));
                    }
                    second = second.max(held.min(largest));
                    largest = largest.max(held);
                    sizes.values = sizes.values.saturating_add(values);
                    sizes.slack = sizes.slack.saturating_add(64 + values / 2);
                    if header.uses_dictionary() {
                        sizes.dictionary_values = sizes.dictionary_values.saturating_add(values);
                    } else {
                        sizes.stored = sizes.stored.saturating_add(uncompressed);
                    }
                }
            }
            is_first &= header.kind == PageKind::Index;
            packed = packed.max(header.compressed);
            // No page ends after the chunk.
            at += header_length + header.compressed as usize;
        }
        let data = largest + second;
        sizes.held = dictionary + data + packed;
        sizes.open = dictionary + dictionary.max(data) + packed;
        Ok(sizes)
    }
}

/// The lengths of a text or binary column's dictionary values.
fn dictionary<R: ChunkReader + 'static>(
    reader: &Arc<R>,
    column: &ColumnChunkMetaData,
) -> Result<Vec<u32>, String> {
    let mut pages = page_reader(reader, column).map_err(|e| e.to_string())?;
    match pages.get_next_page().map_err(|e| e.to_string())? {
        Some(Page::DictionaryPage { buf, .. }) => Ok(entry_lengths(&buf)),
        _ => Ok(Vec::new()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{free, load_parquet_bounded, num_rows};
    use arrow::array::{ArrayRef, BinaryArray, Int64Array, ListArray, RecordBatch, StringArray};
    use arrow::datatypes::Int64Type;
    use bytes::Bytes;
    use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;
    use parquet::arrow::ArrowWriter;
    use parquet::basic::{Compression, Encoding, ZstdLevel};
    use parquet::file::properties::{WriterProperties, WriterPropertiesBuilder, WriterVersion};

    fn file(column: ArrayRef, properties: WriterPropertiesBuilder) -> Bytes {
        let batch = RecordBatch::try_from_iter([("c", column)]).unwrap();
        let zstd = Compression::ZSTD(ZstdLevel::try_new(3).unwrap());
        let properties = properties.set_compression(zstd).build();
        let mut writer =
            ArrowWriter::try_new(Vec::new(), batch.schema(), Some(properties)).unwrap();
        writer.write(&batch).unwrap();
        writer.into_inner().unwrap().into()
    }

    fn limits(decoded_bytes: u32) -> FileLimits {
        FileLimits {
            rows: 1_000_000,
            columns: 256,
            decoded_bytes,
        }
    }

    fn admit(bytes: &Bytes, scope: Scope, limit: u32, free: Option<u64>) -> Result<usize, Refusal> {
        let builder = ParquetRecordBatchReaderBuilder::try_new(bytes.clone()).unwrap();
        let metadata = builder.metadata();
        let load = Load {
            metadata,
            schema: builder.schema(),
            scope,
            limits: limits(limit),
            usage: &FileUsage::default(),
        };
        let groups = 0..metadata.num_row_groups();
        load.admit_within(&Arc::new(bytes.clone()), groups, free)
            .map(|plan| plan.batch_rows)
    }

    fn texts(list: impl IntoIterator<Item = String>) -> ArrayRef {
        Arc::new(StringArray::from_iter_values(list))
    }

    const MIB: u32 = 1 << 20;

    #[test]
    fn a_small_file_of_large_text_is_refused_before_it_is_decoded() {
        let one = file(texts(["a".repeat(3 << 20)]), WriterProperties::builder());
        for scope in [Scope::Whole, Scope::Prefix] {
            assert_eq!(admit(&one, scope, 4 * MIB, None), Ok(1));
            let refused = admit(&one, scope, 4 * MIB, Some(2 << 20))
                .unwrap_err()
                .into_message();
            assert!(refused.contains("more than the memory left"), "{refused}");
        }
        // Past the decoded-bytes limit, no memory cap is needed to refuse it.
        let refused = admit(&one, Scope::Whole, 2 * MIB, None)
            .unwrap_err()
            .into_message();
        assert!(refused.contains("decoded bytes limit"), "{refused}");
    }

    #[test]
    fn a_wide_dictionary_value_makes_batches_small_enough_to_stop() {
        let wide = "w".repeat(100 << 10);
        let bytes = file(texts(vec![wide; 2000]), WriterProperties::builder());
        assert!(bytes.len() < 500_000);
        for scope in [Scope::Whole, Scope::Prefix] {
            assert_eq!(admit(&bytes, scope, 2 * MIB, None), Ok(20));
        }
        // 200 MB spelled out; the limit stops it a batch past 2 MiB.
        assert!(load_parquet_bounded_error(&bytes, 2 * MIB).contains("decoded bytes limit"));
    }

    fn load_parquet_bounded_error(bytes: &Bytes, limit: u32) -> String {
        crate::store::bounded_parquet_batches(bytes, limits(limit)).unwrap_err()
    }

    #[test]
    fn a_batch_of_lists_is_sized_by_the_rows_it_holds() {
        let list = |length: usize| Some(vec![Some(7i64); length]);
        let file_of = |long, at| {
            let rows = (0..1000).map(|row| list(if row == at { long } else { 10 }));
            let lists = ListArray::from_iter_primitive::<Int64Type, _, _>(rows);
            file(Arc::new(lists), WriterProperties::builder())
        };
        let free = Some(1 << 20);
        for scope in [Scope::Whole, Scope::Prefix] {
            // Up to 36 bytes a value while it is decoded.
            assert_eq!(admit(&file_of(10, 0), scope, 2 * MIB, free), Ok(256));
            assert_eq!(admit(&file_of(10_000, 500), scope, 2 * MIB, free), Ok(256));
            let batch = admit(&file_of(28_500, 500), scope, 2 * MIB, free).unwrap();
            assert!(batch < 256, "{batch}");
            let refused = admit(&file_of(40_000, 500), scope, 2 * MIB, free);
            assert!(matches!(refused, Err(Refusal::TooLarge(_))), "{refused:?}");
        }
    }

    #[test]
    fn rows_a_preview_never_reaches_are_not_weighed() {
        let rows =
            (0..5000).map(|row| Some(vec![Some(7i64); if row == 2000 { 90_000 } else { 9 }]));
        let lists = ListArray::from_iter_primitive::<Int64Type, _, _>(rows);
        let bytes = file(Arc::new(lists), WriterProperties::builder());
        let builder = ParquetRecordBatchReaderBuilder::try_new(bytes.clone()).unwrap();
        for (rows, fits) in [(1000, true), (3000, false)] {
            let load = Load {
                metadata: builder.metadata(),
                schema: builder.schema(),
                scope: Scope::Prefix,
                limits: FileLimits {
                    rows,
                    ..limits(8 * MIB)
                },
                usage: &FileUsage::default(),
            };
            let plan = load.admit_within(&Arc::new(bytes.clone()), 0..1, Some(1 << 20));
            assert_eq!(plan.is_ok(), fits, "{plan:?}");
        }
    }

    #[test]
    fn wide_values_shrink_the_batch_in_every_layout() {
        use arrow::array::{FixedSizeBinaryArray, StructArray};
        use arrow::datatypes::{DataType, Field};
        let wide = "p".repeat(100 << 10);
        let fixed = FixedSizeBinaryArray::try_from_iter(std::iter::repeat_n(&wide, 200)).unwrap();
        let field = Field::new("x", DataType::FixedSizeBinary(100 << 10), false);
        let nested = StructArray::from(vec![(Arc::new(field), Arc::new(fixed) as ArrayRef)]);
        let plain = || {
            WriterProperties::builder()
                .set_dictionary_enabled(false)
                .set_data_page_row_count_limit(1)
                .set_write_batch_size(1)
        };
        for (layout, bytes) in [
            (
                "dictionary",
                file(texts(vec![wide.clone(); 200]), WriterProperties::builder()),
            ),
            (
                "shared prefixes",
                file(
                    texts(vec![wide.clone(); 200]),
                    WriterProperties::builder()
                        .set_dictionary_enabled(false)
                        .set_encoding(Encoding::DELTA_BYTE_ARRAY),
                ),
            ),
            ("in a struct", file(Arc::new(nested), plain())),
        ] {
            // 20 MB, kept to 2 MiB by the limit.
            let batch = admit(&bytes, Scope::Whole, 2 * MIB, Some(8 << 20)).unwrap();
            assert!((8..=32).contains(&batch), "{layout} {batch}");
            let refused = admit(&bytes, Scope::Whole, 64 * MIB, Some(8 << 20));
            assert!(
                matches!(refused, Err(Refusal::TooLarge(_))),
                "{layout} {refused:?}"
            );
        }
    }

    #[test]
    fn ordinary_shared_prefixes_keep_whole_batches() {
        let short = texts((0..20_000).map(|i| format!("a shared prefix {i:06}")));
        let delta = WriterProperties::builder()
            .set_dictionary_enabled(false)
            .set_encoding(Encoding::DELTA_BYTE_ARRAY);
        let admitted = admit(&file(short, delta), Scope::Whole, 2 * MIB, Some(8 << 20));
        assert_eq!(admitted, Ok(256));
    }

    #[test]
    fn a_group_that_may_not_fit_is_decoded_after_the_ones_before_it() {
        let text = |rows: usize, width: usize| {
            texts((0..rows).map(|i| "x".repeat(width - 1) + &((i * 7 + rows) % 1000).to_string()))
        };
        let batch = |column| RecordBatch::try_from_iter([("c", column)]).unwrap();
        let schema = batch(text(1, 1)).schema();
        let plain = WriterProperties::builder()
            .set_dictionary_enabled(false)
            .set_data_page_row_count_limit(1)
            .set_write_batch_size(1);
        let mut writer = ArrowWriter::try_new(Vec::new(), schema, Some(plain.build())).unwrap();
        for (rows, width) in [(10, 9), (10, 9), (20, 100 << 10), (300, 9)] {
            writer.write(&batch(text(rows, width))).unwrap();
            writer.flush().unwrap();
        }
        let bytes: Bytes = writer.into_inner().unwrap().into();
        let builder = ParquetRecordBatchReaderBuilder::try_new(bytes.clone()).unwrap();
        let load = Load {
            metadata: builder.metadata(),
            schema: builder.schema(),
            scope: Scope::Whole,
            limits: limits(64 * MIB),
            usage: &FileUsage::default(),
        };
        let reader = Arc::new(bytes.clone());
        let groups = |start, free| load.admit_within(&reader, start..4, free).unwrap().groups;
        assert_eq!(groups(0, None), 0..4);
        assert_eq!(groups(0, Some(4 << 20)), 0..2);
        assert_eq!(groups(2, Some(4 << 20)), 2..3);
        assert_eq!(groups(3, Some(4 << 20)), 3..4);
        let (_, batches) = crate::store::bounded_parquet_batches(&bytes, limits(64 * MIB)).unwrap();
        assert_eq!(batches.iter().map(|b| b.num_rows()).sum::<usize>(), 340);
    }

    /// Values of every width, in every encoding and page layout.
    #[test]
    fn measured_values_match_the_written_ones() {
        use arrow::array::{LargeStringArray, ListBuilder, StringBuilder};
        let mut seed = 7u32;
        let mut next = move |below: u32| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (seed >> 8) % below
        };
        for round in 0..24 {
            let value = |next: &mut dyn FnMut(u32) -> u32| {
                let width = if next(50) == 0 { 3000 } else { 40 };
                format!("{:0>1$}", next(900), next(width) as usize)
            };
            let flat: Vec<_> = (0..700)
                .map(|_| (next(9) > 0).then(|| value(&mut next)))
                .collect();
            let length = |item: &Option<String>| item.as_ref().map_or(0, |v| v.len() as u32);
            let flat_lengths: Vec<_> = flat.iter().map(|v| (true, length(v))).collect();
            let mut lists = ListBuilder::new(StringBuilder::new());
            let mut list_lengths = Vec::new();
            for _ in 0..300 {
                let count = if next(40) == 0 { next(900) } else { next(4) };
                if count == 0 {
                    list_lengths.push((true, 0));
                }
                for index in 0..count {
                    let item = (next(9) > 0).then(|| value(&mut next));
                    list_lengths.push((index == 0, length(&item)));
                    lists.values().append_option(item);
                }
                lists.append(next(9) > 0 || count > 0);
            }
            let text: ArrayRef = Arc::new(LargeStringArray::from(flat));
            let lists: ArrayRef = Arc::new(lists.finish());
            for encoding in [
                None,
                Some(Encoding::PLAIN),
                Some(Encoding::DELTA_LENGTH_BYTE_ARRAY),
                Some(Encoding::DELTA_BYTE_ARRAY),
            ] {
                for (column, written) in [(&text, &flat_lengths), (&lists, &list_lengths)] {
                    let version = [WriterVersion::PARQUET_1_0, WriterVersion::PARQUET_2_0];
                    let mut properties = WriterProperties::builder()
                        .set_writer_version(version[round % 2])
                        .set_dictionary_enabled(encoding.is_none())
                        .set_data_page_row_count_limit([20, 100_000][round / 2 % 2])
                        .set_write_batch_size(10);
                    if let Some(encoding) = encoding {
                        properties = properties.set_encoding(encoding);
                    }
                    let bytes = Arc::new(file(column.clone(), properties));
                    let builder =
                        ParquetRecordBatchReaderBuilder::try_new(bytes.as_ref().clone()).unwrap();
                    let chunk = builder.metadata().row_group(0).column(0);
                    let descr = chunk.column_descr();
                    let levels = levels(descr);
                    let entries = dictionary(&bytes, chunk).unwrap();
                    let mut read = Vec::new();
                    let mut pages = page_reader(&bytes, chunk).unwrap();
                    while let Some(page) = pages.get_next_page().unwrap() {
                        if matches!(page, Page::DictionaryPage { .. }) {
                            continue;
                        }
                        for_each_value(&page, levels, Some(&entries), |item| {
                            read.push((item.starts_row, item.length));
                            true
                        })
                        .unwrap();
                    }
                    assert!(read == *written, "{encoding:?} round {round}");
                }
            }
        }
    }

    #[test]
    fn files_at_their_decoded_size_load_in_every_layout() {
        // Binary statistics in a page header are not text.
        let blobs = (0..3000u32).map(|i| {
            let mut blob = i.wrapping_mul(2_654_435_761).to_le_bytes().to_vec();
            blob.resize(4 + i as usize % 700, 0xFF);
            blob
        });
        let blobs: ArrayRef = Arc::new(BinaryArray::from_iter_values(blobs));
        let short = texts((0..20_000).map(|i| format!("run {}", i % 500)));
        let empty = texts((0..20_000).map(|_| String::new()));
        let numbers: ArrayRef = Arc::new(Int64Array::from_iter_values(0..20_000));
        let plain = || WriterProperties::builder().set_dictionary_enabled(false);
        for column in [blobs, short, empty, numbers] {
            for (layout, properties) in [
                ("dictionary", WriterProperties::builder()),
                ("plain", plain()),
                ("v2", plain().set_writer_version(WriterVersion::PARQUET_2_0)),
                (
                    "small pages",
                    plain()
                        .set_data_page_row_count_limit(50)
                        .set_write_batch_size(50),
                ),
            ] {
                let bytes = file(column.clone(), properties);
                let (_, batches) =
                    crate::store::bounded_parquet_batches(&bytes, limits(64 * MIB)).unwrap();
                let decoded: usize = batches
                    .iter()
                    .map(|batch| batch.column(0).to_data().get_slice_memory_size().unwrap())
                    .sum();
                // No larger than the arrays themselves: never refused early.
                let admitted = admit(&bytes, Scope::Whole, decoded as u32, None);
                assert_eq!(admitted, Ok(256), "{layout} {:?}", column.data_type());
                let handle = load_parquet_bounded(&bytes, 1_000_000, 9, 64 * MIB).unwrap();
                assert_eq!(num_rows(handle).unwrap() as usize, column.len());
                free(handle);
            }
        }
    }

    /// One uncompressed text value, under a footer that `change` rewrites.
    fn with_footer(text: String, change: impl Fn(&mut parquet::format::ColumnMetaData)) -> Bytes {
        use parquet::file::{metadata::ParquetMetaDataReader, FOOTER_SIZE};
        use parquet::thrift::{TCompactOutputProtocol, TSerializable};
        let batch = RecordBatch::try_from_iter([("c", texts([text]))]).unwrap();
        let mut file = Vec::new();
        let mut writer = ArrowWriter::try_new(&mut file, batch.schema(), None).unwrap();
        writer.write(&batch).unwrap();
        let mut metadata = writer.close().unwrap();
        let chunk = metadata.row_groups[0].columns[0].meta_data.as_mut();
        change(chunk.unwrap());
        let tail = file[file.len() - FOOTER_SIZE..].try_into().unwrap();
        let footer = ParquetMetaDataReader::decode_footer_tail(tail).unwrap();
        file.truncate(file.len() - FOOTER_SIZE - footer.metadata_length());
        let start = file.len();
        metadata
            .write_to_out_protocol(&mut TCompactOutputProtocol::new(&mut file))
            .unwrap();
        let length = (file.len() - start) as u32;
        file.extend_from_slice(&length.to_le_bytes());
        file.extend_from_slice(b"PAR1");
        file.into()
    }

    #[test]
    fn a_footer_that_understates_its_values_hides_no_pages() {
        let file = with_footer("a".repeat(3 << 20), |chunk| chunk.num_values = 0);
        let refused = admit(&file, Scope::Prefix, 4 * MIB, Some(2 << 20));
        assert!(matches!(refused, Err(Refusal::TooLarge(_))), "{refused:?}");
    }

    #[test]
    fn a_chunk_that_leaves_the_file_is_an_error() {
        for length in [1 << 20, 1 << 40] {
            let long = with_footer("text".into(), |chunk| chunk.total_compressed_size = length);
            // What follows the last page is not a page header.
            let refused = admit(&long, Scope::Whole, MIB, None);
            assert!(matches!(refused, Err(Refusal::Invalid(_))), "{refused:?}");
        }
        let outside = with_footer("text".into(), |chunk| {
            chunk.dictionary_page_offset = None;
            chunk.data_page_offset = 1 << 40;
        });
        let refused = load_parquet_bounded_error(&outside, MIB);
        assert!(refused.contains("outside the file"), "{refused}");
    }

    /// Header bytes changed at random. Whatever is accepted here, the decoder
    /// takes without a panic, and reads the same sizes from.
    #[test]
    fn no_accepted_page_header_traps_the_decoder() {
        use arrow::array::TimestampNanosecondArray;
        use parquet::file::metadata::ParquetMetaData;
        use std::panic::{catch_unwind, AssertUnwindSafe};
        let words = texts((0..60).map(|i| format!("word {}", i % 7)));
        let numbers: ArrayRef = Arc::new(Int64Array::from_iter((0..60).map(|i| {
            if i % 5 == 0 {
                None
            } else {
                Some(i)
            }
        })));
        let times: ArrayRef = Arc::new(TimestampNanosecondArray::from_iter_values(0..60));
        let mut seed = 11u32;
        let mut next = move |below: usize| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (seed >> 8) as usize % below
        };
        let (mut accepted, mut refused, mut panics) = (0, 0, 0);
        for column in [words, numbers, times] {
            for version in [WriterVersion::PARQUET_1_0, WriterVersion::PARQUET_2_0] {
                let properties = WriterProperties::builder()
                    .set_writer_version(version)
                    .set_data_page_row_count_limit(20)
                    .set_write_batch_size(20);
                let bytes = file(column.clone(), properties);
                let metadata: Arc<ParquetMetaData> =
                    ParquetRecordBatchReaderBuilder::try_new(bytes.clone())
                        .unwrap()
                        .metadata()
                        .clone();
                let chunk = metadata.row_group(0).column(0);
                let (start, length) = chunk_range(chunk).unwrap();
                let (start, end) = (start as usize, (start + length) as usize);
                let mut headers = Vec::new();
                let mut at = start;
                while at < end {
                    let (header, length) = read_page_header(&bytes[at..end], false).unwrap();
                    headers.push(at..at + length);
                    at += length + header.compressed as usize;
                }
                for _ in 0..1500 {
                    let mut changed = bytes.to_vec();
                    let header = headers[next(headers.len())].clone();
                    for _ in 0..=next(3) {
                        changed[header.start + next(header.len())] = next(256) as u8;
                    }
                    let changed = Arc::new(Bytes::from(changed));
                    let decoded = catch_unwind(AssertUnwindSafe(|| {
                        let mut values = 0u64;
                        for page in page_reader(&changed, chunk).map_err(drop)? {
                            let page = page.map_err(drop)?;
                            if !matches!(page, Page::DictionaryPage { .. }) {
                                values += u64::from(page.num_values());
                            }
                        }
                        Ok::<_, ()>(values)
                    }));
                    panics += usize::from(decoded.is_err());
                    match ChunkSizes::read(changed.as_ref(), chunk) {
                        Ok(sizes) => {
                            accepted += 1;
                            if let Ok(values) = decoded.expect("the decoder panicked") {
                                assert_eq!(sizes.values, values);
                            }
                        }
                        Err(error) => {
                            refused += 1;
                            assert!(!matches!(decoded, Ok(Ok(_))), "{error}");
                        }
                    }
                }
            }
        }
        // All three happen often enough to mean something.
        assert!(
            accepted > 1000 && refused > 1000 && panics > 100,
            "{panics}"
        );
    }

    #[test]
    fn crafted_page_headers_hide_nothing() {
        use parquet::basic::Type as Physical;
        use parquet::format::{
            DataPageHeader, DataPageHeaderV2, DictionaryPageHeader, Encoding as E, PageHeader,
            PageType, Statistics,
        };
        use parquet::schema::parser::parse_message_type;
        use parquet::schema::types::SchemaDescriptor;
        use parquet::thrift::{TCompactOutputProtocol, TSerializable};

        // Each page is a header, the fields to add after it, and its bytes.
        let read = |physical: Physical, pages: &[(PageHeader, &[u8], usize)]| {
            let mut file = b"PAR1".to_vec();
            for (header, more, size) in pages {
                let mut out = Vec::new();
                header
                    .write_to_out_protocol(&mut TCompactOutputProtocol::new(&mut out))
                    .unwrap();
                assert_eq!(out.pop(), Some(0));
                file.extend(out.iter().chain(*more).chain(&[0]));
                file.extend(vec![0; *size]);
            }
            let schema = parse_message_type(&format!("message m {{ required {physical} c; }}"));
            let schema = SchemaDescriptor::new(Arc::new(schema.unwrap()));
            let chunk = ColumnChunkMetaData::builder(schema.column(0))
                .set_data_page_offset(4)
                .set_total_compressed_size(file.len() as i64 - 4)
                .build()
                .unwrap();
            ChunkSizes::read(&Bytes::from(file), &chunk).map(|sizes| (sizes.open, sizes.values))
        };
        let page = |kind, uncompressed, compressed| {
            PageHeader::new(kind, uncompressed, compressed, None, None, None, None, None)
        };
        let data = |statistics| {
            let mut header = page(PageType::DATA_PAGE, 60 << 20, 10);
            let fields = DataPageHeader::new(5, E::PLAIN, E::RLE, E::RLE, statistics);
            header.data_page_header = Some(fields);
            header
        };
        let dictionary = |size| {
            let mut header = page(PageType::DICTIONARY_PAGE, size, 10);
            header.dictionary_page_header = Some(DictionaryPageHeader::new(9, E::PLAIN, None));
            header
        };
        let open = (60 << 20) + 10;
        let (bytes, int96) = (Physical::BYTE_ARRAY, Physical::INT96);
        assert_eq!(read(bytes, &[(data(None), &[], 10)]), Ok((open, 5)));

        // Field 20 as a set of one i32, then as a map of one boolean to an i32.
        assert_eq!(
            read(bytes, &[(data(None), &[0x0A, 40, 0x15, 2], 10)]),
            Ok((open, 5))
        );
        assert_eq!(
            read(bytes, &[(data(None), &[0x0B, 40, 1, 0x15, 1, 2], 10)]),
            Ok((open, 5))
        );
        // A page's type picks its header, whatever others it carries.
        let mut both = data(None);
        both.dictionary_page_header = Some(DictionaryPageHeader::new(0, E::PLAIN, None));
        assert_eq!(read(bytes, &[(both, &[], 10)]), Ok((open, 5)));
        // The decoder steps over an index page.
        let index = page(PageType::INDEX_PAGE, 7, 10);
        let pages = [(index, &[][..], 10), (data(None), &[], 10)];
        assert_eq!(read(bytes, &pages), Ok((open, 5)));

        let refused = |physical, pages: &[(PageHeader, &[u8], usize)], reason: &str| {
            let error = read(physical, pages).unwrap_err();
            assert!(error.contains(reason), "{error}");
        };
        let pages = [
            (dictionary(60 << 20), &[][..], 10),
            (dictionary(0), &[], 10),
        ];
        refused(bytes, &pages, "misplaced dictionary");
        let pages = [(data(None), &[][..], 10), (dictionary(60 << 20), &[], 10)];
        refused(bytes, &pages, "misplaced dictionary");
        refused(bytes, &[(page(PageType(9), 1, 1), &[], 1)], "type 9");
        refused(bytes, &[(data(None), &[], 9)], "after its column chunk");
        for (definition, repetition) in [(6, 5), (-1, 0), (i32::MAX, i32::MAX)] {
            // Cut off the page whether or not it says it is version 2.
            for kind in [PageType::DATA_PAGE_V2, PageType::DATA_PAGE] {
                let mut header = data(None);
                header.type_ = kind;
                header.data_page_header_v2 = Some(DataPageHeaderV2::new(
                    5,
                    0,
                    5,
                    E::PLAIN,
                    definition,
                    repetition,
                    None,
                    None,
                ));
                assert!(read(bytes, &[(header, &[], 10)]).is_err());
            }
        }
        let bound = |length| {
            let min = Some(vec![0u8; length]);
            data(Some(Statistics::new(
                None, None, None, None, None, min, None, None,
            )))
        };
        refused(int96, &[(bound(13), &[], 10)], "INT96");
        assert_eq!(read(int96, &[(bound(12), &[], 10)]), Ok((open, 5)));
        assert_eq!(read(bytes, &[(bound(13), &[], 10)]), Ok((open, 5)));
    }

    #[test]
    fn page_headers_read_as_the_decoder_reads_them() {
        let column = texts((0..5000).map(|i| format!("{}", i % 9)));
        for version in [WriterVersion::PARQUET_1_0, WriterVersion::PARQUET_2_0] {
            let bytes = file(
                column.clone(),
                WriterProperties::builder().set_writer_version(version),
            );
            let builder = ParquetRecordBatchReaderBuilder::try_new(bytes.clone()).unwrap();
            let chunk = builder.metadata().row_group(0).column(0);
            assert!(chunk.encodings().contains(&Encoding::RLE_DICTIONARY));
            let sizes = ChunkSizes::read(&bytes, chunk).unwrap();
            assert!(sizes.dictionary);
            assert_eq!((sizes.values, sizes.dictionary_values), (5000, 5000));
            // Nine values of one byte, each after its length.
            assert_eq!(sizes.stored, 9 * 5);
        }
        assert!(read_page_header(&[], false).is_err());
        assert!(read_page_header(&[0x15], false).is_err());
    }
}
