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

use std::sync::Arc;

use parquet::basic::Type;
use parquet::column::page::{Page, PageReader};
use parquet::file::metadata::{ColumnChunkMetaData, ParquetMetaData};
use parquet::file::reader::ChunkReader;
use parquet::file::serialized_reader::SerializedPageReader;

use crate::alloc_cap::headroom;
use crate::footer_thrift::{read_page_header, RawPageHeader};
use crate::parquet_file::chunk_range;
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

/// The rows to decode in each batch of `groups`, or why they can't be decoded
/// at all. `usage` is what the load already keeps.
pub(crate) fn admit_pages<R: ChunkReader + 'static>(
    reader: &Arc<R>,
    metadata: &ParquetMetaData,
    groups: impl Iterator<Item = usize>,
    scope: Scope,
    limits: FileLimits,
    usage: &FileUsage,
) -> Result<usize, Refusal> {
    let room = match headroom() {
        // No cap, so no estimate is too large. On wasm32 `usize::MAX` is only
        // 4 GiB, and a file that loads can be estimated above that.
        usize::MAX => u64::MAX,
        // Half of what is left: a batch's buffers double as they grow.
        left => left as u64 / 2,
    };
    admit_within(reader, metadata, groups, scope, limits, usage, room)
}

/// `admit_pages`, with `room` for what worst cases are compared to.
fn admit_within<R: ChunkReader + 'static>(
    reader: &Arc<R>,
    metadata: &ParquetMetaData,
    groups: impl Iterator<Item = usize>,
    scope: Scope,
    limits: FileLimits,
    usage: &FileUsage,
    room: u64,
) -> Result<usize, Refusal> {
    let limit = u64::from(limits.decoded_bytes);
    let mut text = usage.memory.bytes;
    let mut slack = 0u64;
    let mut batch_rows = PARQUET_BATCH_ROWS;
    for group in groups {
        let group = metadata.row_group(group);
        let rows = u64::try_from(group.num_rows()).unwrap_or(0);
        // Every column of a batch is decoded before the batch is measured.
        let (mut open_pages, mut widest_row, mut nested) = (0u64, 0u64, 0u64);
        for column in group.columns() {
            let sizes = ChunkSizes::read(reader.as_ref(), column).map_err(Refusal::Invalid)?;
            open_pages = open_pages.saturating_add(sizes.open);
            let binary = column.column_type() == Type::BYTE_ARRAY;
            if binary {
                text = text.saturating_add(sizes.stored);
                slack = slack.saturating_add(sizes.slack);
            }
            if scope == Scope::Whole && text > limit.saturating_add(slack) {
                check_file_limit(text, limits.decoded_bytes, "decoded bytes")
                    .map_err(Refusal::TooLarge)?;
            }
            fits(open_pages, room, "pages")?;
            let widest = match column.column_type() {
                Type::BYTE_ARRAY if sizes.dictionary => {
                    widest_entry(reader, column, rows).map_err(Refusal::Invalid)?
                }
                _ => 0,
            };
            if column.column_descr().max_rep_level() == 0 {
                widest_row = widest_row.saturating_add(widest);
                continue;
            }
            // A row of a list can hold any number of values.
            let width = match column.column_type() {
                Type::BOOLEAN => 1,
                Type::INT32 | Type::FLOAT | Type::BYTE_ARRAY => 4,
                Type::INT64 | Type::DOUBLE | Type::INT96 => 8,
                Type::FIXED_LEN_BYTE_ARRAY => {
                    u64::try_from(column.column_descr().type_length()).unwrap_or(0)
                }
            };
            nested = nested
                .saturating_add(sizes.values.saturating_mul(width))
                .saturating_add(sizes.dictionary_values.saturating_mul(widest));
        }
        fits(widest_row, room, "text in one row")?;
        match scope {
            Scope::Whole => fits(nested, room, "lists")?,
            // Only the first batches are decoded. An average can't see one
            // long list among short ones.
            Scope::Prefix => {
                let row = nested.div_ceil(rows.max(1));
                fits(row, room, "lists")?;
                batch_rows = batch_rows.min(room / row.max(1));
            }
        }
        let left = limit.saturating_sub(usage.memory.bytes);
        batch_rows = batch_rows.min(left / widest_row.max(1));
    }
    Ok(batch_rows.max(1) as usize)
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
    /// The most held decompressed at once: the dictionary and one data page.
    open: u64,
    values: u64,
    dictionary: bool,
    /// Values in the pages that refer to the dictionary.
    dictionary_values: u64,
    /// Level lengths and checksums, which no array keeps.
    slack: u64,
}

impl ChunkSizes {
    fn read<R: ChunkReader>(reader: &R, column: &ColumnChunkMetaData) -> Result<Self, String> {
        let mut sizes = Self::default();
        let (mut dictionary, mut largest) = (0, 0);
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
        let mut at = 0;
        // To the end of the chunk, as the decoder reads it: the footer's count
        // of values can be wrong.
        while at < chunk.len() {
            // The decoder reports a header it can't parse, too.
            let Ok((header, header_length)) = read_page_header(&chunk[at..]) else {
                break;
            };
            let RawPageHeader {
                uncompressed,
                compressed,
                values,
                dictionary: is_dictionary,
                uses_dictionary,
            } = header;
            let size = |bytes: i32| {
                u64::try_from(bytes).map_err(|_| "Parquet page size is negative".to_string())
            };
            let uncompressed = size(uncompressed)?;
            if is_dictionary {
                sizes.dictionary = true;
                sizes.stored = sizes.stored.saturating_add(uncompressed);
                dictionary = uncompressed;
            } else {
                let values = size(values)?;
                largest = largest.max(uncompressed);
                sizes.values = sizes.values.saturating_add(values);
                sizes.slack = sizes.slack.saturating_add(64 + values / 2);
                if uses_dictionary {
                    sizes.dictionary_values = sizes.dictionary_values.saturating_add(values);
                } else {
                    sizes.stored = sizes.stored.saturating_add(uncompressed);
                }
            }
            let page = header_length as u64 + size(compressed)?;
            at = usize::try_from(page)
                .ok()
                .and_then(|page| at.checked_add(page))
                .unwrap_or(chunk.len());
        }
        sizes.open = dictionary + largest;
        Ok(sizes)
    }
}

/// The longest value in a text or binary column's dictionary.
fn widest_entry<R: ChunkReader + 'static>(
    reader: &Arc<R>,
    column: &ColumnChunkMetaData,
    rows: u64,
) -> Result<u64, String> {
    let mut pages = SerializedPageReader::new(reader.clone(), column, rows as usize, None)
        .map_err(|e| e.to_string())?;
    let Some(Page::DictionaryPage { buf, .. }) =
        pages.get_next_page().map_err(|e| e.to_string())?
    else {
        return Ok(0);
    };
    let (mut widest, mut rest) = (0, buf.as_ref());
    while let Some((length, after)) = rest.split_first_chunk::<4>() {
        let length = u32::from_le_bytes(*length);
        let Some(after) = after.get(length as usize..) else {
            break;
        };
        widest = widest.max(u64::from(length));
        rest = after;
    }
    Ok(widest)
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

    fn admit(bytes: &Bytes, scope: Scope, limit: u32, room: u64) -> Result<usize, Refusal> {
        let builder = ParquetRecordBatchReaderBuilder::try_new(bytes.clone()).unwrap();
        let metadata = builder.metadata();
        admit_within(
            &Arc::new(bytes.clone()),
            metadata,
            0..metadata.num_row_groups(),
            scope,
            limits(limit),
            &FileUsage::default(),
            room,
        )
    }

    fn texts(list: impl IntoIterator<Item = String>) -> ArrayRef {
        Arc::new(StringArray::from_iter_values(list))
    }

    const MIB: u32 = 1 << 20;

    #[test]
    fn a_small_file_of_large_text_is_refused_before_it_is_decoded() {
        let one = file(texts(["a".repeat(3 << 20)]), WriterProperties::builder());
        for scope in [Scope::Whole, Scope::Prefix] {
            assert_eq!(admit(&one, scope, 4 * MIB, u64::MAX), Ok(1));
            let refused = admit(&one, scope, 4 * MIB, 1 << 20)
                .unwrap_err()
                .into_message();
            assert!(refused.contains("more than the memory left"), "{refused}");
        }
        // Past the decoded-bytes limit, no memory cap is needed to refuse it.
        let refused = admit(&one, Scope::Whole, 2 * MIB, u64::MAX)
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
            assert_eq!(admit(&bytes, scope, 2 * MIB, u64::MAX), Ok(20));
        }
        // 200 MB spelled out; the limit stops it a batch past 2 MiB.
        assert!(load_parquet_bounded_error(&bytes, 2 * MIB).contains("decoded bytes limit"));
    }

    fn load_parquet_bounded_error(bytes: &Bytes, limit: u32) -> String {
        crate::store::bounded_parquet_batches(bytes, limits(limit)).unwrap_err()
    }

    #[test]
    fn a_list_is_weighed_whole_or_by_its_average_row() {
        let rows = (0..100).map(|_| Some(vec![Some(7i64); 1000]));
        let lists: ArrayRef = Arc::new(ListArray::from_iter_primitive::<Int64Type, _, _>(rows));
        let bytes = file(lists, WriterProperties::builder());
        // 100,000 values of 8 bytes.
        assert_eq!(admit(&bytes, Scope::Whole, 2 * MIB, 800_000), Ok(256));
        assert!(admit(&bytes, Scope::Whole, 2 * MIB, 799_999).is_err());
        assert_eq!(admit(&bytes, Scope::Prefix, 2 * MIB, 80_000), Ok(10));
        assert!(admit(&bytes, Scope::Prefix, 2 * MIB, 7_999).is_err());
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
                let admitted = admit(&bytes, Scope::Whole, decoded as u32, u64::MAX);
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
        let refused = admit(&file, Scope::Prefix, 4 * MIB, 1 << 20);
        assert!(matches!(refused, Err(Refusal::TooLarge(_))), "{refused:?}");
    }

    #[test]
    fn a_chunk_that_leaves_the_file_is_an_error() {
        for length in [1 << 20, 1 << 40] {
            let long = with_footer("text".into(), |chunk| chunk.total_compressed_size = length);
            assert_eq!(admit(&long, Scope::Whole, MIB, u64::MAX), Ok(256));
            let error = load_parquet_bounded_error(&long, MIB);
            assert!(error.contains("protocol error"), "{error}");
        }
        let outside = with_footer("text".into(), |chunk| {
            chunk.dictionary_page_offset = None;
            chunk.data_page_offset = 1 << 40;
        });
        let refused = load_parquet_bounded_error(&outside, MIB);
        assert!(refused.contains("outside the file"), "{refused}");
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
        assert!(read_page_header(&[]).is_err());
        assert!(read_page_header(&[0x15]).is_err());
    }
}
