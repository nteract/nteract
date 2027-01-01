//! Byte-range Parquet reading.
//!
//! The host owns the file and reads ranges on request; WASM never holds the
//! whole file. A `ParquetFile` is opened from the footer alone, exposes the
//! byte ranges each row group needs, and decodes one row group at a time from
//! the bytes the host fetched for those ranges. Decoded row groups append to a
//! regular `DataStore`, so everything downstream (cells, summaries, sort,
//! filter, casts) is unchanged.
//!
//! Every appended row group stays resident, so limits are cumulative: the
//! decoded-bytes cap is a cap on the whole table. The overflow policy decides
//! what happens when rows or decoded bytes run out:
//!
//! - `Error` admits the file from the footer only if it fits, and fails any
//!   row group that would push the table past a limit.
//! - `Truncate` treats rows and decoded bytes as a budget. The footer check
//!   keeps only the column limits; row groups decode batch by batch and stop
//!   at the first batch the budget cannot hold, leaving a bounded prefix of
//!   the file. Columns stay a hard limit because a partial column set is not
//!   a meaningful preview. The fixed-width floor still applies, scaled to the
//!   rows a decode asks for: it bounds what the decoder allocates before a
//!   batch can be measured.
//!
//! These limits are loading guardrails, not isolation from hostile files:
//! page decompression and one decoder batch still allocate before a batch is
//! admitted.

use crate::column_stats::{file_column_stats, ColumnFileStats, ParquetFileStats};
use crate::footer_thrift::{read_raw_footer, RawFooter};
use crate::page_sizes::{Load, Refusal, Scope};
use crate::store::{
    admit_parquet_footer, admit_parquet_footer_columns, append_batches_to_store, check_file_limit,
    collect_file_batches_into, empty_streaming_store, fixed_width_rows_within,
    minimum_fixed_width_bytes, next_handle, parquet_footer_rows, set_store_schema, with_stores,
    FileLimits, FileUsage,
};
use arrow::array::{Array, ArrayData, ArrayRef, BinaryViewArray, StringViewArray};
use arrow::datatypes::DataType;
use arrow::record_batch::RecordBatch;
use bytes::{Buf, Bytes};
use nteract_predicate::parquet_features::{
    file_key_value_metadata, parse_parquet_column_hints, ParquetColumnHint,
};
use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;
use parquet::arrow::arrow_reader::{ArrowReaderMetadata, ArrowReaderOptions};
use parquet::errors::{ParquetError, Result as ParquetResult};
use parquet::file::metadata::{ParquetMetaData, ParquetMetaDataReader};
use parquet::file::reader::{ChunkReader, Length};
use parquet::file::FOOTER_SIZE;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use wasm_bindgen::prelude::*;

/// Smallest file that can carry a footer: leading magic, footer, trailing magic.
const MIN_PARQUET_FILE_LEN: u64 = 4 + FOOTER_SIZE as u64;

/// What a ranged load does when the rows or decoded-bytes limit runs out.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum LimitOverflow {
    /// Reject the file or row group.
    Error,
    /// Keep what fits and stop loading.
    Truncate,
}

/// Where a truncating load stands. Both stay false under `Error`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub(crate) struct BudgetState {
    /// The budget is spent; no further row group may be fetched or appended.
    exhausted: bool,
    /// The budget stopped loading before the footer's last row.
    truncated: bool,
}

struct ParquetFile {
    arrow: ArrowReaderMetadata,
    file_len: u64,
    /// Validated once at open against the sum of every row group's count.
    total_rows: u64,
    limits: FileLimits,
    overflow: LimitOverflow,
    /// Rows and retained memory of every batch committed to the store.
    /// Updated only after a row group both decodes and appends, so a rejected
    /// group never shows up here.
    usage: FileUsage,
    budget: BudgetState,
    /// Whole-file column statistics from the footer, computed at open.
    column_stats: ParquetFileStats,
    /// One flag per row group. A row group may be appended once per file
    /// handle, so a retried fetch cannot duplicate rows in the store. A row
    /// group the budget cut short counts as appended.
    appended: Vec<bool>,
}

impl ParquetFile {
    fn metadata(&self) -> &Arc<ParquetMetaData> {
        self.arrow.metadata()
    }

    fn remaining_decoded_bytes(&self) -> u64 {
        u64::from(self.limits.decoded_bytes).saturating_sub(self.usage.memory.bytes)
    }

    fn check_budget_open(&self) -> Result<(), String> {
        if self.budget.exhausted {
            return Err(
                "Parquet preview budget is exhausted; no more row groups can be loaded".to_string(),
            );
        }
        Ok(())
    }
}

/// Byte range of a column chunk, validated. The parquet crate keeps these as
/// signed thrift values and `byte_range()` asserts on negatives, so a hostile
/// footer must be rejected here rather than trapping the module.
pub(crate) fn chunk_range(
    column: &parquet::file::metadata::ColumnChunkMetaData,
) -> Result<(u64, u64), String> {
    if column.data_page_offset() < 0 {
        return Err("Parquet column chunk data page offset is negative".to_string());
    }
    let start = match column.dictionary_page_offset() {
        Some(offset) => offset,
        None => column.data_page_offset(),
    };
    let start = u64::try_from(start).map_err(|_| "Parquet column chunk offset is negative")?;
    let length = u64::try_from(column.compressed_size())
        .map_err(|_| "Parquet column chunk size is negative")?;
    start
        .checked_add(length)
        .ok_or("Parquet column chunk range overflows")?;
    Ok((start, length))
}

/// Check every column chunk against the data region `[4, file_end)` and the
/// reader's addressable range. parquet's sync page reader narrows offsets to
/// `usize`, so on wasm32 anything past 4 GiB cannot be read correctly.
fn validate_chunk_ranges(
    metadata: &ParquetMetaData,
    file_end: u64,
    addressable: u64,
) -> Result<(), String> {
    for (group_index, group) in metadata.row_groups().iter().enumerate() {
        if group.num_rows() < 0 || group.total_byte_size() < 0 {
            return Err(format!(
                "Parquet row group {group_index} has a negative size"
            ));
        }
        for column in group.columns() {
            let (offset, length) =
                chunk_range(column).map_err(|e| format!("{e} (row group {group_index})"))?;
            let end = offset + length;
            if offset < 4 || end > file_end {
                return Err(format!(
                    "Parquet row group {group_index} column chunk lies outside the file"
                ));
            }
            if end > addressable {
                return Err(format!(
                    "Parquet row group {group_index} lies beyond {addressable} bytes, which this build cannot address"
                ));
            }
        }
    }
    Ok(())
}

static FILES: Mutex<Option<HashMap<u32, ParquetFile>>> = Mutex::new(None);

fn with_files<F, R>(f: F) -> R
where
    F: FnOnce(&mut HashMap<u32, ParquetFile>) -> R,
{
    let mut guard = FILES.lock().unwrap_or_else(|e| e.into_inner());
    let files = guard.get_or_insert_with(HashMap::new);
    f(files)
}

fn with_file<F, R>(handle: u32, f: F) -> Result<R, String>
where
    F: FnOnce(&mut ParquetFile) -> Result<R, String>,
{
    with_files(|files| {
        let file = files
            .get_mut(&handle)
            .ok_or_else(|| format!("Invalid Parquet file handle: {handle}"))?;
        f(file)
    })
}

fn js_err(message: impl std::fmt::Display) -> JsValue {
    JsValue::from_str(&message.to_string())
}

/// Decode the 8-byte footer tail and return the metadata length.
fn footer_metadata_length(tail: &[u8]) -> Result<usize, String> {
    if tail.len() < FOOTER_SIZE {
        return Err(format!(
            "Parquet footer needs {FOOTER_SIZE} bytes, got {}",
            tail.len()
        ));
    }
    let footer: [u8; FOOTER_SIZE] = tail[tail.len() - FOOTER_SIZE..]
        .try_into()
        .map_err(|_| "Parquet footer tail is not 8 bytes".to_string())?;
    let footer = ParquetMetaDataReader::decode_footer_tail(&footer).map_err(|e| e.to_string())?;
    if footer.is_encrypted_footer() {
        return Err("Encrypted Parquet files are not supported".to_string());
    }
    Ok(footer.metadata_length())
}

fn file_len_from_js(file_len: f64) -> Result<u64, String> {
    if !file_len.is_finite()
        || file_len < 0.0
        || file_len.fract() != 0.0
        || file_len > u64::MAX as f64
    {
        return Err("Parquet file length must be a non-negative integer".to_string());
    }
    Ok(file_len as u64)
}

/// Metadata length encoded in the last 8 bytes of a Parquet file. Rejects a
/// bad or encrypted magic before the host reads anything else. `tail` is the
/// end of the file; only its last 8 bytes are inspected.
#[wasm_bindgen]
pub fn parquet_footer_length(tail: &[u8]) -> Result<u32, JsValue> {
    let length = footer_metadata_length(tail).map_err(js_err)?;
    u32::try_from(length).map_err(|_| js_err("Parquet footer length exceeds u32"))
}

/// Open a Parquet file from its tail. `tail` must end with the footer and
/// contain at least `parquet_footer_length(tail) + 8` bytes. `file_len` is the
/// full file length, used to validate column chunk ranges. Admission limits
/// are checked from the footer here and cumulatively on every appended row
/// group. With `truncate` set, rows and decoded bytes are a budget instead:
/// the footer is not rejected for its row count or decoded-size floor, and
/// appends stop once the budget is spent (see `parquet_file_budget`).
/// Returns a file handle; free it with `parquet_close`.
#[wasm_bindgen]
pub fn parquet_open(
    tail: &[u8],
    file_len: f64,
    max_rows: u32,
    max_columns: u32,
    max_decoded_bytes: u32,
    truncate: bool,
) -> Result<u32, JsValue> {
    let limits = FileLimits {
        rows: max_rows,
        columns: max_columns,
        decoded_bytes: max_decoded_bytes,
    };
    let overflow = if truncate {
        LimitOverflow::Truncate
    } else {
        LimitOverflow::Error
    };
    open_parquet_file_with_overflow(
        tail,
        file_len_from_js(file_len).map_err(js_err)?,
        limits,
        overflow,
    )
    .map_err(js_err)
}

/// Decode a file's footer from its tail: the Arrow view of the metadata and
/// the raw thrift facts the decoder drops. Checks the footer against
/// `file_len` and every column chunk's range against the data before it.
/// Reads no bytes beyond `tail`.
fn decode_footer(tail: &[u8], file_len: u64) -> Result<(ArrowReaderMetadata, RawFooter), String> {
    let metadata_len = footer_metadata_length(tail)?;
    // The footer must leave room for the leading `PAR1` magic.
    if (metadata_len as u64) + MIN_PARQUET_FILE_LEN > file_len {
        return Err("Parquet footer length exceeds the file length".to_string());
    }
    let metadata_end = tail.len() - FOOTER_SIZE;
    let metadata_start = metadata_end.checked_sub(metadata_len).ok_or_else(|| {
        format!(
            "Parquet tail is too short for its footer: need {} bytes, got {}",
            metadata_len + FOOTER_SIZE,
            tail.len()
        )
    })?;
    let footer = &tail[metadata_start..metadata_end];
    // Runs first: the decoder below aborts the module on some crafted
    // footers instead of returning an error. See `footer_thrift`.
    let raw = read_raw_footer(footer)?;
    raw.check_int96_statistics()?;
    let metadata = ParquetMetaDataReader::decode_metadata(footer).map_err(|e| e.to_string())?;
    let file_end = file_len - FOOTER_SIZE as u64 - metadata_len as u64;
    validate_chunk_ranges(&metadata, file_end, usize::MAX as u64)?;
    let arrow = ArrowReaderMetadata::try_new(Arc::new(metadata), ArrowReaderOptions::default())
        .map_err(|e| e.to_string())?;
    Ok((arrow, raw))
}

fn open_parquet_file_with_overflow(
    tail: &[u8],
    file_len: u64,
    limits: FileLimits,
    overflow: LimitOverflow,
) -> Result<u32, String> {
    let (arrow, raw) = decode_footer(tail, file_len)?;
    let total_rows = match overflow {
        LimitOverflow::Error => admit_parquet_footer(arrow.schema(), arrow.metadata(), limits)?,
        LimitOverflow::Truncate => {
            let rows = parquet_footer_rows(arrow.metadata())?;
            admit_parquet_footer_columns(arrow.schema(), arrow.metadata(), limits)?;
            // Appends shrink each decode to the rows whose fixed-width floor
            // fits the remaining budget, so the file is unloadable only when
            // a single row does not fit.
            check_file_limit(
                minimum_fixed_width_bytes(arrow.schema(), rows.min(1)),
                limits.decoded_bytes,
                "minimum decoded bytes",
            )?;
            rows
        }
    };
    let column_stats = file_column_stats(arrow.metadata(), arrow.schema(), &raw);
    let appended = vec![false; arrow.metadata().num_row_groups()];
    let handle = next_handle();
    with_files(|files| {
        files.insert(
            handle,
            ParquetFile {
                arrow,
                file_len,
                total_rows,
                limits,
                overflow,
                usage: FileUsage::default(),
                budget: BudgetState::default(),
                column_stats,
                appended,
            },
        );
    });
    Ok(handle)
}

/// Budget state of an open file as `{ exhausted, truncated }`: `exhausted`
/// once a truncating load can take no more rows (stop appending and finish
/// the store), `truncated` once it stopped before the footer's last row. Both
/// stay false under the default error policy.
#[wasm_bindgen]
pub fn parquet_file_budget(file: u32) -> Result<JsValue, JsValue> {
    let state = budget_state(file).map_err(js_err)?;
    serde_wasm_bindgen::to_value(&state).map_err(js_err)
}

fn budget_state(file: u32) -> Result<BudgetState, String> {
    with_file(file, |file| Ok(file.budget))
}

/// Rows and retained Arrow bytes committed to the store so far, as
/// `{ rows, decoded_bytes }` JS numbers. Lets a host pause a load at a soft
/// budget below the hard `max_decoded_bytes` without guessing at batch sizes.
#[wasm_bindgen]
pub fn parquet_file_usage(file: u32) -> Result<JsValue, JsValue> {
    let usage = file_usage(file).map_err(js_err)?;
    serde_wasm_bindgen::to_value(&usage).map_err(js_err)
}

#[derive(Serialize)]
struct FileUsageJs {
    rows: f64,
    decoded_bytes: f64,
}

fn file_usage(file: u32) -> Result<FileUsageJs, String> {
    with_file(file, |file| {
        Ok(FileUsageJs {
            rows: file.usage.rows as f64,
            decoded_bytes: file.usage.memory.bytes as f64,
        })
    })
}

/// Whole-file column statistics merged from the footer, one entry per
/// top-level column: `{ num_rows, num_row_groups, columns: [{ null_count, min,
/// max, bounded_row_groups, bounds_exact, has_infinite }] }`. Absent values
/// are `null`. Numbers use the store's units (epoch milliseconds for temporal
/// columns, scaled decimals). Computed at open, so it reads no bytes.
#[wasm_bindgen]
pub fn parquet_file_column_stats(file: u32) -> Result<JsValue, JsValue> {
    let stats = with_file(file, |file| Ok(file.column_stats.clone())).map_err(js_err)?;
    let serializer = serde_wasm_bindgen::Serializer::new().serialize_missing_as_null(true);
    stats.serialize(&serializer).map_err(js_err)
}

#[derive(Serialize)]
struct ParquetFileInfo {
    /// Row count from the footer, as a JS number.
    num_rows: f64,
    num_row_groups: u32,
    /// Row count per row group, in file order.
    row_group_rows: Vec<f64>,
    column_names: Vec<String>,
}

/// Footer summary for an open file: row counts and top-level column names.
#[wasm_bindgen]
pub fn parquet_file_info(file: u32) -> Result<JsValue, JsValue> {
    let info = with_file(file, |file| {
        let metadata = file.metadata();
        Ok(ParquetFileInfo {
            num_rows: metadata.file_metadata().num_rows().max(0) as f64,
            num_row_groups: metadata.num_row_groups() as u32,
            row_group_rows: metadata
                .row_groups()
                .iter()
                .map(|group| group.num_rows().max(0) as f64)
                .collect(),
            column_names: file
                .arrow
                .schema()
                .fields()
                .iter()
                .map(|field| field.name().clone())
                .collect(),
        })
    })
    .map_err(js_err)?;
    serde_wasm_bindgen::to_value(&info).map_err(js_err)
}

/// Canonical column hints (pandas index, HF features) from the open file's
/// footer metadata. Same output as `parquet_column_hints` on the full file.
#[wasm_bindgen]
pub fn parquet_file_column_hints(file: u32) -> Result<JsValue, JsValue> {
    let hints = with_file(file, |file| {
        let metadata = file.metadata();
        let kv_metadata = file_key_value_metadata(metadata);
        let total_rows = metadata.file_metadata().num_rows().max(0) as u64;
        let column_names: Vec<String> = file
            .arrow
            .schema()
            .fields()
            .iter()
            .map(|field| field.name().clone())
            .collect();
        Ok(parse_parquet_column_hints(
            &column_names,
            total_rows,
            &kv_metadata,
        ))
    })
    .map_err(js_err)?;
    serde_wasm_bindgen::to_value(&hints).map_err(js_err)
}

/// What a file's footer says about it, read without decoding any data page.
#[derive(Debug, Serialize)]
pub(crate) struct ParquetFooterSummary {
    num_rows: f64,
    num_row_groups: u32,
    /// The writer's self-description, such as `parquet-cpp-arrow version 21.0.0`.
    created_by: Option<String>,
    /// One per top-level Arrow column, in schema order.
    columns: Vec<FooterColumn>,
    column_hints: Vec<ParquetColumnHint>,
}

#[derive(Debug, Serialize)]
struct FooterColumn {
    name: String,
    /// The Arrow type the file reads as, in Arrow's display form (`Utf8`,
    /// `Int64`, `Timestamp(Microsecond, Some("UTC"))`).
    data_type: String,
    nullable: bool,
    #[serde(flatten)]
    stats: ColumnFileStats,
}

/// Summarize a file from its tail alone. Shares the checks `parquet_open`
/// makes before it admits a file, without its row and memory limits: a
/// summary never decodes data.
pub(crate) fn footer_summary(tail: &[u8], file_len: u64) -> Result<ParquetFooterSummary, String> {
    let (arrow, raw) = decode_footer(tail, file_len)?;
    let metadata = arrow.metadata();
    let schema = arrow.schema();
    // A declared total the row groups disagree with would put row counts
    // beside statistics that describe other rows.
    let rows = parquet_footer_rows(metadata)?;
    let stats = file_column_stats(metadata, schema, &raw);
    let names: Vec<String> = schema.fields().iter().map(|f| f.name().clone()).collect();
    let column_hints = parse_parquet_column_hints(&names, rows, &file_key_value_metadata(metadata));
    let columns = schema
        .fields()
        .iter()
        .zip(stats.columns)
        .map(|(field, stats)| FooterColumn {
            name: field.name().clone(),
            data_type: field.data_type().to_string(),
            nullable: field.is_nullable(),
            stats,
        })
        .collect();
    Ok(ParquetFooterSummary {
        num_rows: rows as f64,
        num_row_groups: stats.num_row_groups,
        created_by: metadata.file_metadata().created_by().map(str::to_owned),
        columns,
        column_hints,
    })
}

/// Footer summary of a Parquet file from its tail, holding no file handle:
/// `{ num_rows, num_row_groups, created_by, columns, column_hints }`. Each
/// column is `{ name, data_type, nullable }` plus the fields of
/// `parquet_file_column_stats`, in the same units (epoch milliseconds for
/// temporal columns, scaled decimals). `tail` must end with the footer and
/// hold at least `parquet_footer_length(tail) + 8` bytes; `file_len` is the
/// whole file's length. Absent values are `null`.
#[wasm_bindgen]
pub fn parquet_footer_summary(tail: &[u8], file_len: f64) -> Result<JsValue, JsValue> {
    let summary =
        footer_summary(tail, file_len_from_js(file_len).map_err(js_err)?).map_err(js_err)?;
    // `flatten` serializes a column as a map; read it in JS as a plain object.
    let serializer = serde_wasm_bindgen::Serializer::new()
        .serialize_missing_as_null(true)
        .serialize_maps_as_objects(true);
    summary.serialize(&serializer).map_err(js_err)
}

/// Create an empty, appendable store carrying the file's Arrow schema. Row
/// groups are appended with `parquet_append_row_group`; call
/// `finish_arrow_stream_store` after the last one.
#[wasm_bindgen]
pub fn parquet_create_store(file: u32) -> Result<u32, JsValue> {
    create_store(file).map_err(js_err)
}

fn create_store(file: u32) -> Result<u32, String> {
    let schema = with_file(file, |file| Ok(file.arrow.schema().clone()))?;
    let mut store = empty_streaming_store();
    set_store_schema(&mut store, schema);
    let handle = next_handle();
    with_stores(|stores| {
        stores.insert(handle, store);
    });
    Ok(handle)
}

/// Byte ranges of every column chunk in a row group, flattened as
/// `[offset, length, offset, length, ...]` in leaf column order. The host
/// fetches these (coalescing as it likes) and passes the same list back to
/// `parquet_append_row_group` with the concatenated bytes.
#[wasm_bindgen]
pub fn parquet_row_group_ranges(file: u32, row_group: u32) -> Result<Vec<f64>, JsValue> {
    row_group_ranges(file, row_group).map_err(js_err)
}

fn row_group_ranges(file: u32, row_group: u32) -> Result<Vec<f64>, String> {
    with_file(file, |file| {
        let group = row_group_metadata(file.metadata(), row_group)?;
        let mut ranges = Vec::with_capacity(group.columns().len() * 2);
        let mut compressed = 0u64;
        for column in group.columns() {
            let (offset, length) = chunk_range(column)?;
            compressed = compressed.saturating_add(length);
            ranges.push(offset as f64);
            ranges.push(length as f64);
        }
        if file.overflow == LimitOverflow::Truncate {
            file.check_budget_open()?;
            // Decode is bounded batch by batch against the budget, so only
            // the fetch itself needs a guard. Its bytes are transient: the
            // store keeps decoded batches, never the compressed chunks.
            let limit = u64::from(file.limits.decoded_bytes);
            if compressed > limit {
                return Err(format!(
                    "Parquet row group {row_group} is too large to preview ({compressed} compressed bytes > {limit})"
                ));
            }
            return Ok(ranges);
        }
        // Reject before the host fetches anything it cannot keep. Compressed
        // bytes are what the fetch retains; the footer's uncompressed size is
        // the closer estimate of decoded Arrow memory when the writer is honest.
        let estimate = compressed.max(group.total_byte_size().max(0) as u64);
        let remaining = file.remaining_decoded_bytes();
        if estimate > remaining {
            return Err(format!(
                "Parquet row group {row_group} exceeds decoded bytes limit ({estimate} > {remaining} remaining)"
            ));
        }
        Ok(ranges)
    })
}

fn row_group_metadata(
    metadata: &ParquetMetaData,
    row_group: u32,
) -> Result<&parquet::file::metadata::RowGroupMetaData, String> {
    let index = row_group as usize;
    if index >= metadata.num_row_groups() {
        return Err(format!(
            "Parquet row group {row_group} out of range ({} row groups)",
            metadata.num_row_groups()
        ));
    }
    Ok(metadata.row_group(index))
}

/// Decode one row group from host-fetched bytes and append it to `store`.
/// `ranges` is `[offset, length, ...]`; `data` is the concatenation of those
/// ranges in the same order. Ranges may be coalesced supersets of the ones
/// returned by `parquet_row_group_ranges`, but every column chunk of the row
/// group must lie inside a single range. Returns the number of rows appended.
/// A truncating load may append only part of the row group; check
/// `parquet_file_budget` afterwards.
#[wasm_bindgen]
pub fn parquet_append_row_group(
    file: u32,
    store: u32,
    row_group: u32,
    ranges: &[f64],
    data: &[u8],
) -> Result<u32, JsValue> {
    append_row_group(file, store, row_group, ranges, data).map_err(js_err)
}

/// Everything decode needs, copied out of the registry so no lock is held
/// while the decoder runs. A decoder trap under the lock would poison every
/// later call on wasm32, where panics abort instead of unwinding.
struct AppendPlan {
    arrow: ArrowReaderMetadata,
    limits: FileLimits,
    overflow: LimitOverflow,
    usage: FileUsage,
    expected_rows: u64,
    total_rows: u64,
    reader: RangeSetReader,
}

/// Batches a truncating append keeps, and whether the decoded-bytes budget
/// refused a batch before the row group ran out.
struct BudgetedBatches {
    batches: Vec<RecordBatch>,
    stopped_by_bytes: bool,
}

/// Whether a type, or any type nested in it, is `wanted`.
pub(crate) fn contains_type(data_type: &DataType, wanted: fn(&DataType) -> bool) -> bool {
    let inside = |inner: &DataType| contains_type(inner, wanted);
    wanted(data_type)
        || match data_type {
            DataType::List(field)
            | DataType::LargeList(field)
            | DataType::FixedSizeList(field, _)
            | DataType::ListView(field)
            | DataType::LargeListView(field)
            | DataType::Map(field, _) => inside(field.data_type()),
            DataType::Struct(fields) => fields.iter().any(|f| inside(f.data_type())),
            DataType::Union(fields, _) => fields.iter().any(|(_, f)| inside(f.data_type())),
            DataType::Dictionary(_, values) => inside(values),
            DataType::RunEndEncoded(_, values) => inside(values.data_type()),
            _ => false,
        }
}

pub(crate) fn is_view(data_type: &DataType) -> bool {
    matches!(data_type, DataType::Utf8View | DataType::BinaryView)
}

fn has_view_type(data_type: &DataType) -> bool {
    contains_type(data_type, is_view)
}

/// Copy every view array in `data`, at any depth, into buffers holding only
/// the bytes its views reference.
fn compact_view_data(data: ArrayData) -> Result<ArrayData, String> {
    match data.data_type() {
        DataType::Utf8View => Ok(StringViewArray::from(data).gc().into_data()),
        DataType::BinaryView => Ok(BinaryViewArray::from(data).gc().into_data()),
        data_type if !has_view_type(data_type) => Ok(data),
        _ => {
            let children = data
                .child_data()
                .iter()
                .cloned()
                .map(compact_view_data)
                .collect::<Result<Vec<_>, _>>()?;
            data.into_builder()
                .child_data(children)
                .build()
                .map_err(|e| e.to_string())
        }
    }
}

/// The parquet reader builds view arrays over slices of whole decompressed
/// pages, which keep level data and other batches' values alive. The ledger
/// can only see each slice, not the page allocation behind it, so a view
/// batch would retain more than it is charged. Compacting copies just the
/// referenced bytes into owned buffers, making retained memory what the
/// ledger counts, and keeps column types the same under either policy.
fn compact_view_arrays(batch: RecordBatch) -> Result<RecordBatch, String> {
    if !batch
        .schema()
        .fields()
        .iter()
        .any(|field| has_view_type(field.data_type()))
    {
        return Ok(batch);
    }
    let columns = batch
        .columns()
        .iter()
        .map(|column| compact_view_data(column.to_data()).map(arrow::array::make_array))
        .collect::<Result<Vec<ArrayRef>, _>>()?;
    RecordBatch::try_new(batch.schema(), columns).map_err(|e| e.to_string())
}

/// Keep decoded batches while the decoded-bytes budget holds them. The row
/// budget is applied by the reader's limit. `usage` grows only by the kept
/// batches. The first batch of the table must fit: an empty preview is an
/// error, not a result.
fn collect_budgeted_batches(
    reader: impl Iterator<Item = Result<RecordBatch, arrow::error::ArrowError>>,
    limits: FileLimits,
    usage: &mut FileUsage,
) -> Result<BudgetedBatches, String> {
    let limit = u64::from(limits.decoded_bytes);
    let mut batches = Vec::new();
    for batch in reader {
        let batch = compact_view_arrays(batch.map_err(|e| e.to_string())?)?;
        check_file_limit(batch.num_columns() as u64, limits.columns, "column")?;
        if !usage.memory.try_add_batch(&batch, limit) {
            if usage.rows == 0 {
                return Err(format!(
                    "Parquet preview budget cannot hold the first {} rows (decoded bytes limit {limit})",
                    batch.num_rows()
                ));
            }
            return Ok(BudgetedBatches {
                batches,
                stopped_by_bytes: true,
            });
        }
        usage.rows = usage.rows.saturating_add(batch.num_rows() as u64);
        batches.push(batch);
    }
    Ok(BudgetedBatches {
        batches,
        stopped_by_bytes: false,
    })
}

fn append_row_group(
    file: u32,
    store: u32,
    row_group: u32,
    ranges: &[f64],
    data: &[u8],
) -> Result<u32, String> {
    let index = row_group as usize;
    let plan = with_file(file, |file| {
        let group = row_group_metadata(file.metadata(), row_group)?;
        let expected_rows = u64::try_from(group.num_rows())
            .map_err(|_| "Invalid negative Parquet row group row count")?;
        if file.appended[index] {
            return Err(format!("Parquet row group {row_group} is already loaded"));
        }
        if file.overflow == LimitOverflow::Truncate {
            file.check_budget_open()?;
        }
        let reader = RangeSetReader::new(file.file_len, ranges, data)?;
        for column in group.columns() {
            let (offset, length) = chunk_range(column)?;
            if !reader.covers(offset, length) {
                return Err(format!(
                    "Parquet row group {row_group} column chunk at {offset}+{length} is not covered by the fetched ranges"
                ));
            }
        }
        Ok(AppendPlan {
            arrow: file.arrow.clone(),
            limits: file.limits,
            overflow: file.overflow,
            // A snapshot: the registry's totals change only once the group is
            // in the store, so a rejected group leaves them describing exactly
            // what the store holds.
            usage: file.usage.clone(),
            expected_rows,
            total_rows: file.total_rows,
            reader,
        })
    })?;

    let AppendPlan {
        arrow,
        limits,
        overflow,
        mut usage,
        expected_rows,
        total_rows,
        reader,
    } = plan;
    let scope = match overflow {
        LimitOverflow::Error => Scope::Whole,
        LimitOverflow::Truncate => Scope::Prefix,
    };
    let load = Load {
        metadata: arrow.metadata(),
        schema: arrow.schema(),
        scope,
        limits,
        usage: &usage,
    };
    let plan = match load.admit(&Arc::new(reader.clone()), index..index + 1) {
        Ok(plan) => Some(plan),
        // A preview that has rows already ends before this group.
        Err(Refusal::TooLarge(_)) if overflow == LimitOverflow::Truncate && usage.rows > 0 => None,
        Err(refusal) => return Err(refusal.into_message()),
    };
    let builder = ParquetRecordBatchReaderBuilder::new_with_metadata(reader, arrow.clone())
        .with_row_groups(vec![index])
        .with_batch_size(plan.as_ref().map_or(1, |plan| plan.batch_rows));
    let (batches, budget) = match overflow {
        LimitOverflow::Error => {
            let batch_reader = builder.build().map_err(|e| e.to_string())?;
            let batches = collect_file_batches_into(batch_reader, limits, &mut usage)?;
            let decoded_rows: u64 = batches.iter().map(|batch| batch.num_rows() as u64).sum();
            if decoded_rows != expected_rows {
                return Err("Parquet row group row count does not match its metadata".to_string());
            }
            (batches, BudgetState::default())
        }
        LimitOverflow::Truncate => {
            let schema = arrow.schema();
            let decoded_limit = u64::from(limits.decoded_bytes);
            let allowed_rows = u64::from(limits.rows).saturating_sub(usage.rows);
            // Shrink the decode so its fixed-width floor fits what is left:
            // the decoder allocates that floor, nulls included, before a
            // batch can be measured.
            let floor_rows =
                fixed_width_rows_within(schema, decoded_limit.saturating_sub(usage.memory.bytes));
            let wanted_rows = expected_rows.min(allowed_rows).min(floor_rows);
            if wanted_rows == 0 && expected_rows > 0 && usage.rows == 0 {
                return Err(format!(
                    "Parquet preview budget cannot hold one row (decoded bytes limit {decoded_limit})"
                ));
            }
            // Limit the reader only when the budget cuts this group short.
            // An uncut group decodes in full so its footer row count is
            // checked exactly.
            let builder = if wanted_rows < expected_rows {
                builder.with_limit(usize::try_from(wanted_rows).unwrap_or(usize::MAX))
            } else {
                builder
            };
            let batch_reader = builder.build().map_err(|e| e.to_string())?;
            let collected = if plan.is_some() {
                collect_budgeted_batches(batch_reader, limits, &mut usage)?
            } else {
                BudgetedBatches {
                    batches: Vec::new(),
                    stopped_by_bytes: wanted_rows > 0,
                }
            };
            let decoded_rows: u64 = collected
                .batches
                .iter()
                .map(|batch| batch.num_rows() as u64)
                .sum();
            // Only a refused batch may leave the group short of what the row
            // budget allows; otherwise the footer count must hold exactly.
            let consistent = if collected.stopped_by_bytes {
                decoded_rows < wanted_rows
            } else {
                decoded_rows == wanted_rows
            };
            if !consistent {
                return Err("Parquet row group row count does not match its metadata".to_string());
            }
            // Spent once a batch was refused, the row budget is full, or what
            // is left cannot hold another row. Checking here keeps the host
            // from fetching a row group that cannot add anything.
            let remaining_bytes = decoded_limit.saturating_sub(usage.memory.bytes);
            let exhausted = collected.stopped_by_bytes
                || usage.rows >= u64::from(limits.rows)
                || remaining_bytes == 0
                || fixed_width_rows_within(schema, remaining_bytes) == 0;
            let budget = BudgetState {
                exhausted,
                truncated: exhausted && usage.rows < total_rows,
            };
            (collected.batches, budget)
        }
    };
    let decoded_rows: u64 = batches.iter().map(|batch| batch.num_rows() as u64).sum();

    with_stores(|stores| {
        let target = stores
            .get_mut(&store)
            .ok_or_else(|| format!("Invalid handle: {store}"))?;
        append_batches_to_store(target, arrow.schema().clone(), batches)
    })?;
    // The file may have been closed while decoding; the store still holds the
    // rows, and a closed file cannot be appended to again, so that is fine.
    let _ = with_file(file, |file| {
        file.usage = usage;
        file.budget = budget;
        file.appended[index] = true;
        Ok(())
    });
    u32::try_from(decoded_rows).map_err(|_| "Parquet row group exceeds u32 rows".to_string())
}

/// Release an open file's footer metadata. Stores created from it stay valid.
#[wasm_bindgen]
pub fn parquet_close(file: u32) {
    with_files(|files| {
        files.remove(&file);
    });
}

/// A `ChunkReader` over a sparse set of byte ranges from a larger file.
/// Reads must fall entirely inside one fetched range.
#[derive(Clone, Debug)]
struct RangeSetReader {
    file_len: u64,
    /// Sorted by offset, non-overlapping.
    segments: Vec<(u64, Bytes)>,
}

impl RangeSetReader {
    fn new(file_len: u64, ranges: &[f64], data: &[u8]) -> Result<Self, String> {
        if !ranges.len().is_multiple_of(2) {
            return Err("Parquet byte ranges must be [offset, length] pairs".to_string());
        }
        let mut segments = Vec::with_capacity(ranges.len() / 2);
        // One copy out of the wasm-bindgen buffer; segments are slices of it.
        let data = Bytes::copy_from_slice(data);
        let mut cursor = 0usize;
        for pair in ranges.as_chunks::<2>().0 {
            let offset = range_component(pair[0], "offset")?;
            let length = range_component(pair[1], "length")?;
            if offset.saturating_add(length) > file_len {
                return Err("Parquet byte range lies outside the file".to_string());
            }
            let length = usize::try_from(length)
                .map_err(|_| "Parquet byte range length exceeds usize".to_string())?;
            let end = cursor
                .checked_add(length)
                .filter(|end| *end <= data.len())
                .ok_or_else(|| "Parquet byte range data is shorter than its ranges".to_string())?;
            // An empty range covers nothing; keeping it would let `locate`
            // land on it instead of a real segment at the same offset.
            if length > 0 {
                segments.push((offset, data.slice(cursor..end)));
            }
            cursor = end;
        }
        if cursor != data.len() {
            return Err("Parquet byte range data is longer than its ranges".to_string());
        }
        segments.sort_by_key(|(offset, _)| *offset);
        for pair in segments.windows(2) {
            if pair[0].0 + pair[0].1.len() as u64 > pair[1].0 {
                return Err("Parquet byte ranges overlap".to_string());
            }
        }
        Ok(Self { file_len, segments })
    }

    fn locate(&self, start: u64) -> Option<(&Bytes, usize)> {
        let index = match self
            .segments
            .binary_search_by(|(offset, _)| offset.cmp(&start))
        {
            Ok(index) => index,
            Err(0) => return None,
            Err(index) => index - 1,
        };
        let (offset, bytes) = &self.segments[index];
        let relative = start - offset;
        if relative >= bytes.len() as u64 {
            return None;
        }
        Some((bytes, relative as usize))
    }

    fn covers(&self, offset: u64, length: u64) -> bool {
        if length == 0 {
            return true;
        }
        match self.locate(offset) {
            Some((bytes, relative)) => relative as u64 + length <= bytes.len() as u64,
            None => false,
        }
    }
}

fn range_component(value: f64, label: &str) -> Result<u64, String> {
    if !value.is_finite() || value < 0.0 || value.fract() != 0.0 || value > u64::MAX as f64 {
        return Err(format!(
            "Parquet byte range {label} must be a non-negative integer"
        ));
    }
    Ok(value as u64)
}

impl Length for RangeSetReader {
    fn len(&self) -> u64 {
        self.file_len
    }
}

impl ChunkReader for RangeSetReader {
    type T = bytes::buf::Reader<Bytes>;

    fn get_read(&self, start: u64) -> ParquetResult<Self::T> {
        let (bytes, relative) = self.locate(start).ok_or_else(|| {
            ParquetError::General(format!("byte {start} is not in a fetched range"))
        })?;
        Ok(bytes.slice(relative..).reader())
    }

    fn get_bytes(&self, start: u64, length: usize) -> ParquetResult<Bytes> {
        let (bytes, relative) = self.locate(start).ok_or_else(|| {
            ParquetError::General(format!("byte {start} is not in a fetched range"))
        })?;
        let end = relative
            .checked_add(length)
            .filter(|end| *end <= bytes.len());
        match end {
            Some(end) => Ok(bytes.slice(relative..end)),
            None => Err(ParquetError::General(format!(
                "bytes {start}+{length} cross the end of a fetched range"
            ))),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::column_stats::StatValue;
    use crate::store::{free, get_cell_string, is_null, num_rows, PARQUET_BATCH_ROWS};
    use crate::test_footers::{
        annotated_root_footer, group_footer, int96_footer, parquet_with_footer_total,
        primitive_map_entry_footer, thrift_footer, ROOT_MAP_OR_LIST_ANNOTATIONS,
    };
    use arrow::array::{ArrayRef, Int64Array, StringArray};
    use arrow::record_batch::RecordBatch;
    use std::sync::Arc;

    fn limits() -> FileLimits {
        FileLimits {
            rows: 100_000,
            columns: 256,
            decoded_bytes: 128 * 1024 * 1024,
        }
    }

    /// Opens with the default `error` overflow policy.
    fn open_parquet_file(tail: &[u8], file_len: u64, limits: FileLimits) -> Result<u32, String> {
        open_parquet_file_with_overflow(tail, file_len, limits, LimitOverflow::Error)
    }

    fn fixture_batch(rows: i64) -> RecordBatch {
        let numbers: Vec<Option<i64>> = (0..rows)
            .map(|i| if i % 5 == 3 { None } else { Some(i * 7) })
            .collect();
        let text: Vec<Option<String>> = (0..rows)
            .map(|i| {
                if i % 7 == 2 {
                    None
                } else {
                    Some(format!("row-{i}-東京"))
                }
            })
            .collect();
        RecordBatch::try_from_iter(vec![
            ("number", Arc::new(Int64Array::from(numbers)) as ArrayRef),
            ("text", Arc::new(StringArray::from(text)) as ArrayRef),
        ])
        .unwrap()
    }

    fn parquet_bytes(batch: &RecordBatch, row_group_size: usize) -> Vec<u8> {
        let mut bytes = Vec::new();
        let properties = parquet::file::properties::WriterProperties::builder()
            .set_max_row_group_size(row_group_size)
            .set_compression(parquet::basic::Compression::SNAPPY)
            .build();
        let mut writer =
            parquet::arrow::ArrowWriter::try_new(&mut bytes, batch.schema(), Some(properties))
                .unwrap();
        writer.write(batch).unwrap();
        writer.close().unwrap();
        bytes
    }

    /// Simulates the host: read the tail, grow it if the footer is longer,
    /// open the file.
    fn open_from_tail(file: &[u8], initial_tail: usize, limits: FileLimits) -> Result<u32, String> {
        let tail_start = file.len().saturating_sub(initial_tail);
        let metadata_len = footer_metadata_length(&file[tail_start..])?;
        let needed = metadata_len + FOOTER_SIZE;
        let tail = &file[file.len().saturating_sub(needed.max(initial_tail))..];
        open_parquet_file(tail, file.len() as u64, limits)
    }

    /// Simulates the host fetching exactly the ranges Rust asked for.
    fn fetch_ranges(file: &[u8], ranges: &[f64]) -> Vec<u8> {
        let mut data = Vec::new();
        for pair in ranges.as_chunks::<2>().0 {
            let start = pair[0] as usize;
            let end = start + pair[1] as usize;
            data.extend_from_slice(&file[start..end]);
        }
        data
    }

    fn load_all_groups(file: &[u8], handle: u32) -> u32 {
        let store = create_store(handle).unwrap();
        let groups = with_file(handle, |f| Ok(f.metadata().num_row_groups())).unwrap();
        for group in 0..groups as u32 {
            let ranges = row_group_ranges(handle, group).unwrap();
            let data = fetch_ranges(file, &ranges);
            append_row_group(handle, store, group, &ranges, &data).unwrap();
        }
        crate::store::finish_arrow_stream_store(store).unwrap();
        store
    }

    #[test]
    fn ranged_load_matches_whole_file_decode() {
        let batch = fixture_batch(1000);
        let file = parquet_bytes(&batch, 128);
        let handle = open_from_tail(&file, 64, limits()).unwrap();
        let info = with_file(handle, |f| Ok(f.metadata().num_row_groups())).unwrap();
        assert_eq!(info, 8);

        let ranged = load_all_groups(&file, handle);
        parquet_close(handle);
        let whole = crate::store::load_parquet_bounded(&file, 100_000, 256, 128 << 20).unwrap();

        assert_eq!(num_rows(ranged).unwrap(), 1000);
        assert_eq!(num_rows(ranged).unwrap(), num_rows(whole).unwrap());
        for row in [0usize, 1, 127, 128, 129, 500, 998, 999] {
            for col in 0..2 {
                assert_eq!(
                    is_null(ranged, row, col).unwrap(),
                    is_null(whole, row, col).unwrap(),
                    "null mismatch at {row},{col}"
                );
                assert_eq!(
                    get_cell_string(ranged, row, col).unwrap(),
                    get_cell_string(whole, row, col).unwrap(),
                    "cell mismatch at {row},{col}"
                );
            }
        }
        free(ranged);
        free(whole);
    }

    #[test]
    fn coalesced_ranges_decode_too() {
        let batch = fixture_batch(300);
        let file = parquet_bytes(&batch, 100);
        let handle = open_from_tail(&file, 8, limits()).unwrap();
        let store = create_store(handle).unwrap();
        // The host may fetch one span covering every column chunk.
        let ranges = row_group_ranges(handle, 1).unwrap();
        let start = ranges
            .as_chunks::<2>()
            .0
            .iter()
            .map(|p| p[0])
            .fold(f64::INFINITY, f64::min);
        let end = ranges
            .as_chunks::<2>()
            .0
            .iter()
            .map(|p| p[0] + p[1])
            .fold(0.0, f64::max);
        let coalesced = vec![start, end - start];
        let data = fetch_ranges(&file, &coalesced);
        let appended = append_row_group(handle, store, 1, &coalesced, &data).unwrap();
        assert_eq!(appended, 100);
        assert_eq!(num_rows(store).unwrap(), 100);
        // Row group 1 starts at global row 100 in the file.
        assert_eq!(get_cell_string(store, 0, 0).unwrap(), (100 * 7).to_string());
        free(store);
        parquet_close(handle);
    }

    #[test]
    fn footer_rejects_bad_magic_and_short_tails() {
        let file = parquet_bytes(&fixture_batch(10), 10);
        let mut bad = file.clone();
        let n = bad.len();
        bad[n - 4..].copy_from_slice(b"NOPE");
        assert!(footer_metadata_length(&bad)
            .unwrap_err()
            .contains("Corrupt footer"));
        assert!(footer_metadata_length(&file[n - 3..])
            .unwrap_err()
            .contains("needs 8 bytes"));
        let mut encrypted = file.clone();
        encrypted[n - 4..].copy_from_slice(b"PARE");
        assert!(footer_metadata_length(&encrypted)
            .unwrap_err()
            .contains("Encrypted"));
        // A tail shorter than the footer metadata cannot be opened.
        assert!(open_parquet_file(&file[n - 8..], n as u64, limits())
            .unwrap_err()
            .contains("too short"));
        // A footer that claims more bytes than the file has is rejected.
        let metadata_len = footer_metadata_length(&file).unwrap();
        assert!(
            open_parquet_file(&file, (metadata_len + 8) as u64, limits())
                .unwrap_err()
                .contains("exceeds the file length")
        );
    }

    #[test]
    fn footer_admission_applies_before_any_row_group() {
        let file = parquet_bytes(&fixture_batch(50), 10);
        let mut tight = limits();
        tight.rows = 10;
        assert!(open_from_tail(&file, 64, tight)
            .unwrap_err()
            .contains("row limit"));
        tight = limits();
        tight.columns = 1;
        assert!(open_from_tail(&file, 64, tight)
            .unwrap_err()
            .contains("column limit"));
    }

    #[test]
    fn decoded_bytes_limit_accumulates_across_row_groups() {
        let batch = fixture_batch(400);
        let file = parquet_bytes(&batch, 200);
        // Measure what one row group retains, then cap just under two.
        let open = open_from_tail(&file, 64, limits()).unwrap();
        let store = create_store(open).unwrap();
        let ranges0 = row_group_ranges(open, 0).unwrap();
        let ranges1 = row_group_ranges(open, 1).unwrap();
        append_row_group(open, store, 0, &ranges0, &fetch_ranges(&file, &ranges0)).unwrap();
        let one_group = with_file(open, |f| Ok(f.usage.memory.bytes)).unwrap();
        assert!(one_group > 0);
        free(store);
        parquet_close(open);

        let mut tight = limits();
        tight.decoded_bytes = (one_group + one_group / 2) as u32;
        let handle = open_from_tail(&file, 64, tight).unwrap();
        let store = create_store(handle).unwrap();
        append_row_group(handle, store, 0, &ranges0, &fetch_ranges(&file, &ranges0)).unwrap();
        let ledger = with_file(handle, |f| Ok((f.usage.rows, f.usage.memory.bytes))).unwrap();
        assert_eq!(ledger.0, 200);
        // The host-facing usage mirrors the ledger exactly.
        let usage = file_usage(handle).unwrap();
        assert_eq!(usage.rows, 200.0);
        assert_eq!(usage.decoded_bytes, ledger.1 as f64);

        // The footer sizes alone show the second group cannot fit, so the
        // host is told before it fetches anything.
        let early = row_group_ranges(handle, 1).unwrap_err();
        assert!(early.contains("decoded bytes limit"), "{early}");

        // A host that fetches anyway is stopped by the decode-time check, and
        // the rejected group leaves the store and both ledgers untouched.
        let late = append_row_group(handle, store, 1, &ranges1, &fetch_ranges(&file, &ranges1))
            .unwrap_err();
        assert!(late.contains("decoded bytes limit"), "{late}");
        assert_eq!(num_rows(store).unwrap(), 200);
        assert_eq!(
            with_file(handle, |f| Ok((f.usage.rows, f.usage.memory.bytes))).unwrap(),
            ledger
        );
        assert!(!with_file(handle, |f| Ok(f.appended[1])).unwrap());

        // A failed store append (freed target) also leaves the ledger alone.
        free(store);
        let gone = append_row_group(handle, store, 1, &ranges1, &fetch_ranges(&file, &ranges1));
        assert!(gone.is_err());
        assert_eq!(
            with_file(handle, |f| Ok((f.usage.rows, f.usage.memory.bytes))).unwrap(),
            ledger
        );
        parquet_close(handle);
    }

    /// Re-encode a file's footer with one column chunk's metadata replaced.
    fn footer_with_chunk(
        file: &[u8],
        edit: impl Fn(
            parquet::file::metadata::ColumnChunkMetaDataBuilder,
        ) -> parquet::file::metadata::ColumnChunkMetaDataBuilder,
    ) -> Vec<u8> {
        use parquet::file::metadata::ParquetMetaDataWriter;
        let metadata_len = footer_metadata_length(file).unwrap();
        let start = file.len() - FOOTER_SIZE - metadata_len;
        let metadata =
            ParquetMetaDataReader::decode_metadata(&file[start..file.len() - FOOTER_SIZE]).unwrap();
        let mut groups = metadata.row_groups().to_vec();
        let group = groups.remove(0);
        let mut columns = group.columns().to_vec();
        let column = columns.remove(0);
        columns.insert(0, edit(column.into_builder()).build().unwrap());
        groups.insert(
            0,
            group
                .into_builder()
                .set_column_metadata(columns)
                .build()
                .unwrap(),
        );
        let rewritten = ParquetMetaData::new(metadata.file_metadata().clone(), groups);
        let mut out = Vec::new();
        ParquetMetaDataWriter::new(&mut out, &rewritten)
            .finish()
            .unwrap();
        out
    }

    #[test]
    fn an_empty_row_group_with_no_bytes_appends_no_rows() {
        use parquet::file::metadata::{FileMetaData, ParquetMetaDataWriter};
        let column: ArrayRef = Arc::new(Int64Array::from_iter_values(0..8));
        let batch = RecordBatch::try_from_iter([("n", column)]).unwrap();
        let file = parquet_bytes(&batch, 8);
        let start = file.len() - FOOTER_SIZE - footer_metadata_length(&file).unwrap();
        let metadata =
            ParquetMetaDataReader::decode_metadata(&file[start..file.len() - FOOTER_SIZE]).unwrap();
        let group = metadata.row_group(0).clone();
        let chunk = group.column(0).clone().into_builder();
        let chunk = chunk
            .set_num_values(0)
            .set_total_compressed_size(0)
            .set_total_uncompressed_size(0);
        let group = group
            .into_builder()
            .set_num_rows(0)
            .set_column_metadata(vec![chunk.build().unwrap()])
            .build()
            .unwrap();
        let schema = metadata.file_metadata().schema_descr_ptr();
        let empty = ParquetMetaData::new(
            FileMetaData::new(1, 0, None, None, schema, None),
            vec![group],
        );
        let mut out = file[..start].to_vec();
        let mut tail = Vec::new();
        ParquetMetaDataWriter::new(&mut tail, &empty)
            .finish()
            .unwrap();
        out.extend_from_slice(&tail);

        for truncate in [false, true] {
            let handle = if truncate {
                open_truncating(&out, limits()).unwrap()
            } else {
                open_from_tail(&out, 64, limits()).unwrap()
            };
            let store = create_store(handle).unwrap();
            let ranges = row_group_ranges(handle, 0).unwrap();
            assert_eq!(ranges[1], 0.0);
            assert_eq!(append_row_group(handle, store, 0, &ranges, &[]), Ok(0));
            free(store);
            parquet_close(handle);
        }
    }

    #[test]
    fn hostile_footers_are_rejected_not_trapped() {
        let file = parquet_bytes(&fixture_batch(30), 10);
        let len = file.len() as u64;
        for (label, tail) in [
            (
                "negative data page offset behind a dictionary page",
                footer_with_chunk(&file, |c| c.set_data_page_offset(-1)),
            ),
            (
                "negative data page offset",
                footer_with_chunk(&file, |c| {
                    c.set_dictionary_page_offset(None).set_data_page_offset(-1)
                }),
            ),
            (
                "negative dictionary page offset",
                footer_with_chunk(&file, |c| c.set_dictionary_page_offset(Some(-8))),
            ),
            (
                "negative compressed size",
                footer_with_chunk(&file, |c| c.set_total_compressed_size(-100)),
            ),
            (
                "offset before the magic",
                footer_with_chunk(&file, |c| {
                    c.set_dictionary_page_offset(None).set_data_page_offset(2)
                }),
            ),
            (
                "range past the data region",
                footer_with_chunk(&file, |c| c.set_total_compressed_size(1 << 40)),
            ),
            (
                "offset past the data region",
                footer_with_chunk(&file, |c| {
                    c.set_dictionary_page_offset(None)
                        .set_data_page_offset(1 << 40)
                }),
            ),
        ] {
            let error = open_parquet_file(&tail, len, limits()).unwrap_err();
            assert!(
                error.contains("Parquet") && !error.is_empty(),
                "{label}: {error}"
            );
        }
        // The same footer with honest values still opens.
        let honest = footer_with_chunk(&file, |c| c);
        let handle = open_parquet_file(&honest, len, limits()).unwrap();
        parquet_close(handle);

        // parquet's decoder asserts INT96 statistics are 12 bytes, which
        // would abort the module. The pre-pass rejects the footer first.
        let (tail, file_len) = int96_footer(12);
        let handle = open_parquet_file(&tail, file_len, limits()).unwrap();
        parquet_close(handle);
        for length in [13, 11, 0] {
            let (tail, file_len) = int96_footer(length);
            let error = open_parquet_file(&tail, file_len, limits()).unwrap_err();
            assert_eq!(
                error, "Parquet footer has malformed INT96 statistics",
                "{length}-byte INT96 min"
            );
        }
    }

    #[test]
    fn column_stats_distrust_a_missing_null_count() {
        // parquet 54.3.1 decodes an absent null_count as Some(0); the raw
        // pre-pass knows it was absent.
        let bounds = |null_count: Option<i64>| {
            parquet::format::Statistics::new(
                None,
                None,
                null_count,
                None,
                9i64.to_le_bytes().to_vec(),
                (-4i64).to_le_bytes().to_vec(),
                None,
                None,
            )
        };
        for (null_count, expected) in [(None, None), (Some(0), Some(0.0))] {
            let (tail, file_len) = thrift_footer(parquet::format::Type::INT64, bounds(null_count));
            let handle = open_parquet_file(&tail, file_len, limits()).unwrap();
            let decoded_count = with_file(handle, |f| {
                Ok(f.metadata()
                    .row_group(0)
                    .column(0)
                    .statistics()
                    .unwrap()
                    .null_count_opt())
            })
            .unwrap();
            assert_eq!(decoded_count, Some(0), "the decoder cannot tell");
            let stats = with_file(handle, |f| Ok(f.column_stats.clone())).unwrap();
            parquet_close(handle);
            let column = &stats.columns[0];
            assert_eq!(column.null_count, expected, "raw null_count {null_count:?}");
            assert_eq!(
                (column.min.clone(), column.max.clone()),
                (number(-4.0), number(9.0))
            );
            // No column_orders in this footer, but INT64 sorts signed.
            assert_eq!(column.bounded_row_groups, 1);
        }
    }

    fn column_stats_of(file: &[u8]) -> ParquetFileStats {
        let handle = open_from_tail(file, 64, limits()).unwrap();
        let stats = with_file(handle, |f| Ok(f.column_stats.clone())).unwrap();
        parquet_close(handle);
        stats
    }

    /// The shortest tail a host can pass `parquet_footer_summary`: the footer
    /// and its 8-byte trailer.
    fn exact_tail(file: &[u8]) -> &[u8] {
        let metadata_len = footer_metadata_length(file).unwrap();
        &file[file.len() - metadata_len - FOOTER_SIZE..]
    }

    #[test]
    fn footer_summary_matches_an_open_file_from_the_tail_alone() {
        let file = parquet_bytes(&fixture_batch(1000), 128);
        let summary = footer_summary(exact_tail(&file), file.len() as u64).unwrap();

        assert_eq!(summary.num_rows, 1000.0);
        assert_eq!(summary.num_row_groups, 8);
        assert!(summary
            .created_by
            .as_deref()
            .is_some_and(|by| by.starts_with("parquet-rs")));
        let described: Vec<_> = summary
            .columns
            .iter()
            .map(|c| (c.name.as_str(), c.data_type.as_str(), c.nullable))
            .collect();
        assert_eq!(
            described,
            [("number", "Int64", true), ("text", "Utf8", true)]
        );
        let stats: Vec<_> = summary.columns.iter().map(|c| c.stats.clone()).collect();
        assert_eq!(stats, column_stats_of(&file).columns);
        // Every fifth value from the fourth is null; the rest are i * 7.
        let numbers = &summary.columns[0].stats;
        assert_eq!(numbers.null_count, Some(200.0));
        assert_eq!(
            (numbers.min.clone(), numbers.max.clone()),
            (number(0.0), number(6993.0))
        );
        assert!(numbers.bounds_exact);
    }

    #[test]
    fn footer_summary_columns_are_flat_objects() {
        let file = parquet_bytes(&fixture_batch(10), 10);
        let summary = footer_summary(exact_tail(&file), file.len() as u64).unwrap();
        let json = serde_json::to_value(&summary).unwrap();
        let keys: Vec<_> = json["columns"][0]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(
            keys,
            [
                "name",
                "data_type",
                "nullable",
                "null_count",
                "min",
                "max",
                "bounded_row_groups",
                "bounds_exact",
                "has_infinite"
            ]
        );
    }

    #[test]
    fn footer_summary_carries_the_footer_column_hints() {
        let file = write_parquet(&fixture_batch(10), 10, |builder| {
            builder.set_key_value_metadata(Some(vec![parquet::file::metadata::KeyValue::new(
                "pandas".to_string(),
                r#"{"index_columns":["number"]}"#.to_string(),
            )]))
        });
        let summary = footer_summary(exact_tail(&file), file.len() as u64).unwrap();
        assert!(summary
            .column_hints
            .iter()
            .any(|hint| hint.name == "number" && hint.pandas_index));
    }

    #[test]
    fn footer_summary_refuses_a_tail_that_cannot_hold_its_footer() {
        let file = parquet_bytes(&fixture_batch(10), 10);
        let tail = exact_tail(&file);
        let short = footer_summary(&tail[1..], file.len() as u64).unwrap_err();
        assert!(short.contains("too short"), "{short}");
        // A footer longer than the file it claims to end.
        assert!(footer_summary(tail, tail.len() as u64 - 1).is_err());
        assert!(footer_summary(b"not a parquet file", 18).is_err());
    }

    #[test]
    fn footer_summary_refuses_a_declared_row_count_its_row_groups_disagree_with() {
        let batch = fixture_batch(30);
        for declared in [0, 29, -1] {
            let file = parquet_with_footer_total(&batch, 10, declared);
            let refused = footer_summary(exact_tail(&file), file.len() as u64).unwrap_err();
            assert!(refused.contains("row count"), "{declared}: {refused}");
        }
        let file = parquet_with_footer_total(&batch, 10, 30);
        let summary = footer_summary(exact_tail(&file), file.len() as u64).unwrap();
        assert_eq!(summary.num_rows, 30.0);
    }

    #[test]
    fn a_schema_group_without_repetition_is_an_error_not_an_abort() {
        let (tail, file_len) = group_footer(None);
        let summary = footer_summary(&tail, file_len).unwrap_err();
        assert!(summary.contains("repetition"), "{summary}");
        let open = open_parquet_file(&tail, file_len, limits()).unwrap_err();
        assert!(open.contains("repetition"), "{open}");

        let (tail, file_len) = group_footer(Some(parquet::format::FieldRepetitionType::REQUIRED));
        let summary = footer_summary(&tail, file_len).unwrap();
        assert_eq!(summary.columns[0].name, "g");
    }

    #[test]
    fn a_root_annotated_as_a_map_or_a_list_is_an_error_not_an_abort() {
        for annotation in ROOT_MAP_OR_LIST_ANNOTATIONS {
            let (tail, file_len) = annotated_root_footer(annotation());
            let summary = footer_summary(&tail, file_len).unwrap_err();
            assert!(summary.contains("map or a list"), "{summary}");
            let open = open_parquet_file(&tail, file_len, limits()).unwrap_err();
            assert!(open.contains("map or a list"), "{open}");
        }
    }

    #[test]
    fn a_map_whose_entry_is_a_primitive_is_an_error_not_an_abort() {
        for logical in [false, true] {
            let (tail, file_len) = primitive_map_entry_footer(logical);
            let summary = footer_summary(&tail, file_len).unwrap_err();
            assert!(summary.contains("map entry"), "{summary}");
            let open = open_parquet_file(&tail, file_len, limits()).unwrap_err();
            assert!(open.contains("map entry"), "{open}");
        }
    }

    fn write_parquet(
        batch: &RecordBatch,
        row_group_size: usize,
        edit: impl FnOnce(
            parquet::file::properties::WriterPropertiesBuilder,
        ) -> parquet::file::properties::WriterPropertiesBuilder,
    ) -> Vec<u8> {
        let mut bytes = Vec::new();
        let properties = edit(
            parquet::file::properties::WriterProperties::builder()
                .set_max_row_group_size(row_group_size),
        )
        .build();
        let mut writer =
            parquet::arrow::ArrowWriter::try_new(&mut bytes, batch.schema(), Some(properties))
                .unwrap();
        writer.write(batch).unwrap();
        writer.close().unwrap();
        bytes
    }

    fn number(value: f64) -> Option<StatValue> {
        Some(StatValue::Number(value))
    }

    #[test]
    fn column_stats_merge_row_groups_in_store_units() {
        use arrow::array::{BooleanArray, Decimal128Array, TimestampMillisecondArray};
        let base = 1_700_000_000_000i64;
        let decimals = Decimal128Array::from(vec![
            Some(125),
            Some(-350),
            None,
            Some(1000),
            Some(0),
            Some(1),
            Some(2),
            Some(3),
            Some(4),
        ])
        .with_precision_and_scale(10, 2)
        .unwrap();
        let batch = RecordBatch::try_from_iter(vec![
            (
                "n",
                Arc::new(Int64Array::from(vec![
                    Some(5),
                    None,
                    Some(-2),
                    Some(10),
                    Some(7),
                    None,
                    Some(3),
                    Some(0),
                    Some(1),
                ])) as ArrayRef,
            ),
            (
                "s",
                Arc::new(StringArray::from(vec![
                    Some("m"),
                    Some("b"),
                    None,
                    Some("z"),
                    Some("a"),
                    Some("q"),
                    None,
                    None,
                    Some("c"),
                ])) as ArrayRef,
            ),
            (
                "t",
                Arc::new(TimestampMillisecondArray::from(vec![
                    Some(base + 4_000),
                    Some(base),
                    Some(base + 8_000),
                    None,
                    Some(base + 1_000),
                    Some(base + 2_000),
                    Some(base + 3_000),
                    Some(base + 5_000),
                    Some(base + 6_000),
                ])) as ArrayRef,
            ),
            ("d", Arc::new(decimals) as ArrayRef),
            (
                "b",
                Arc::new(BooleanArray::from(vec![
                    Some(true),
                    Some(true),
                    None,
                    Some(true),
                    Some(true),
                    Some(true),
                    Some(false),
                    None,
                    Some(true),
                ])) as ArrayRef,
            ),
        ])
        .unwrap();
        let stats = column_stats_of(&write_parquet(&batch, 3, |p| p));
        assert_eq!(stats.num_rows, 9.0);
        assert_eq!(stats.num_row_groups, 3);
        let [n, s, t, d, b] = stats.columns.as_slice() else {
            panic!("expected five columns: {stats:?}");
        };

        assert_eq!(n.null_count, Some(2.0));
        assert_eq!((n.min.clone(), n.max.clone()), (number(-2.0), number(10.0)));
        assert_eq!(s.null_count, Some(3.0));
        assert_eq!(
            (s.min.clone(), s.max.clone()),
            (
                Some(StatValue::Text("a".to_string())),
                Some(StatValue::Text("z".to_string()))
            )
        );
        assert_eq!(t.null_count, Some(1.0));
        assert_eq!(
            (t.min.clone(), t.max.clone()),
            (number(base as f64), number((base + 8_000) as f64))
        );
        assert_eq!(d.null_count, Some(1.0));
        assert_eq!((d.min.clone(), d.max.clone()), (number(-3.5), number(10.0)));
        assert_eq!(b.null_count, Some(2.0));
        assert_eq!(
            (b.min.clone(), b.max.clone()),
            (Some(StatValue::Bool(false)), Some(StatValue::Bool(true)))
        );
        for column in [n, s, t, d, b] {
            assert_eq!(column.bounded_row_groups, 3, "{column:?}");
            assert!(!column.has_infinite, "{column:?}");
        }
        for column in [n, t, d] {
            assert!(column.bounds_exact, "{column:?}");
        }
    }

    #[test]
    fn column_stats_without_statistics_are_unknown() {
        let batch = RecordBatch::try_from_iter(vec![
            (
                "x",
                Arc::new(Int64Array::from(vec![Some(1), None, Some(3), Some(4)])) as ArrayRef,
            ),
            (
                "y",
                Arc::new(Int64Array::from(vec![Some(1), Some(2), None, Some(4)])) as ArrayRef,
            ),
        ])
        .unwrap();
        let file = write_parquet(&batch, 2, |p| {
            p.set_column_statistics_enabled(
                parquet::schema::types::ColumnPath::from("x"),
                parquet::file::properties::EnabledStatistics::None,
            )
        });
        let stats = column_stats_of(&file);
        let x = &stats.columns[0];
        assert_eq!(x.null_count, None);
        assert_eq!((x.min.clone(), x.max.clone()), (None, None));
        assert_eq!(x.bounded_row_groups, 0);
        assert!(!x.bounds_exact);
        // The neighbouring column keeps its statistics.
        let y = &stats.columns[1];
        assert_eq!(y.null_count, Some(1.0));
        assert_eq!((y.min.clone(), y.max.clone()), (number(1.0), number(4.0)));
    }

    #[test]
    fn column_stats_bound_all_null_columns_by_their_null_count() {
        let batch = RecordBatch::try_from_iter(vec![(
            "empty",
            Arc::new(Int64Array::from(vec![None::<i64>; 6])) as ArrayRef,
        )])
        .unwrap();
        let stats = column_stats_of(&write_parquet(&batch, 3, |p| p));
        let column = &stats.columns[0];
        assert_eq!(column.null_count, Some(6.0));
        assert_eq!((column.min.clone(), column.max.clone()), (None, None));
        assert_eq!(column.bounded_row_groups, stats.num_row_groups);
        assert_eq!(stats.num_row_groups, 2);
    }

    #[test]
    fn column_stats_flag_infinite_bounds() {
        let batch = RecordBatch::try_from_iter(vec![(
            "f",
            Arc::new(arrow::array::Float64Array::from(vec![
                Some(1.5),
                Some(f64::INFINITY),
                Some(-0.5),
                Some(f64::NAN),
            ])) as ArrayRef,
        )])
        .unwrap();
        let stats = column_stats_of(&write_parquet(&batch, 2, |p| p));
        let column = &stats.columns[0];
        assert!(column.has_infinite);
        assert_eq!(column.max, number(f64::INFINITY));
        assert_eq!(column.min, number(-0.5));
    }

    #[test]
    fn column_stats_required_columns_have_no_nulls_without_statistics() {
        use arrow::datatypes::{DataType, Field, Schema};
        let schema = Arc::new(Schema::new(vec![Field::new("id", DataType::Int32, false)]));
        let batch = RecordBatch::try_new(
            schema,
            vec![Arc::new(arrow::array::Int32Array::from(vec![1, 2, 3])) as ArrayRef],
        )
        .unwrap();
        let file = write_parquet(&batch, 2, |p| {
            p.set_statistics_enabled(parquet::file::properties::EnabledStatistics::None)
        });
        let column = &column_stats_of(&file).columns[0];
        assert_eq!(column.null_count, Some(0.0));
        assert_eq!((column.min.clone(), column.max.clone()), (None, None));
        assert_eq!(column.bounded_row_groups, 0);
    }

    #[test]
    fn chunks_beyond_the_addressable_range_are_rejected() {
        let file = parquet_bytes(&fixture_batch(30), 10);
        let metadata_len = footer_metadata_length(&file).unwrap();
        let start = file.len() - FOOTER_SIZE - metadata_len;
        let metadata =
            ParquetMetaDataReader::decode_metadata(&file[start..file.len() - FOOTER_SIZE]).unwrap();
        let file_end = (file.len() - FOOTER_SIZE - metadata_len) as u64;
        validate_chunk_ranges(&metadata, file_end, u64::MAX).unwrap();
        // Pretend the build can only address the first 16 bytes.
        let error = validate_chunk_ranges(&metadata, file_end, 16).unwrap_err();
        assert!(error.contains("cannot address"), "{error}");
    }

    #[test]
    fn row_groups_append_once_and_need_their_bytes() {
        let file = parquet_bytes(&fixture_batch(30), 10);
        let handle = open_from_tail(&file, 64, limits()).unwrap();
        let store = create_store(handle).unwrap();
        let ranges = row_group_ranges(handle, 2).unwrap();
        let data = fetch_ranges(&file, &ranges);
        append_row_group(handle, store, 2, &ranges, &data).unwrap();
        let again = append_row_group(handle, store, 2, &ranges, &data).unwrap_err();
        assert!(again.contains("already loaded"));

        // Bytes for row group 0 do not cover row group 1.
        let wrong = row_group_ranges(handle, 0).unwrap();
        let error =
            append_row_group(handle, store, 1, &wrong, &fetch_ranges(&file, &wrong)).unwrap_err();
        assert!(error.contains("not covered"));

        // Data shorter than the declared ranges is rejected before decoding.
        let short =
            append_row_group(handle, store, 1, &ranges, &data[..data.len() - 1]).unwrap_err();
        assert!(short.contains("shorter"));

        assert!(row_group_ranges(handle, 3).is_err());
        assert_eq!(num_rows(store).unwrap(), 10);
        free(store);
        parquet_close(handle);
        assert!(row_group_ranges(handle, 0).is_err());
    }

    #[test]
    fn range_set_reader_bounds_reads_to_fetched_segments() {
        let data: Vec<u8> = (0..=255u8).collect();
        let reader = RangeSetReader::new(1000, &[100.0, 128.0, 500.0, 128.0], &data).unwrap();
        assert_eq!(reader.len(), 1000);
        assert_eq!(reader.get_bytes(100, 4).unwrap().as_ref(), &[0, 1, 2, 3]);
        assert_eq!(reader.get_bytes(600, 2).unwrap().as_ref(), &[228, 229]);
        assert!(reader.get_bytes(99, 1).is_err());
        assert!(reader.get_bytes(227, 2).is_err(), "crosses a segment end");
        assert!(reader.get_bytes(300, 1).is_err(), "gap between segments");
        assert!(reader.covers(100, 128));
        assert!(!reader.covers(100, 129));
        assert!(!reader.covers(228, 1));
        let mut read = reader.get_read(126).unwrap();
        let mut buf = [0u8; 2];
        std::io::Read::read_exact(&mut read, &mut buf).unwrap();
        assert_eq!(buf, [26, 27]);

        assert!(RangeSetReader::new(1000, &[0.0, 10.0, 5.0, 10.0], &[0; 20])
            .unwrap_err()
            .contains("overlap"));
        assert!(RangeSetReader::new(1000, &[990.0, 20.0], &[0; 20])
            .unwrap_err()
            .contains("outside the file"));
        assert!(RangeSetReader::new(1000, &[0.0, 10.0], &[0; 11])
            .unwrap_err()
            .contains("longer"));
        // An empty range at the same offset as a real one must not shadow it.
        let shadowed =
            RangeSetReader::new(1000, &[100.0, 0.0, 100.0, 4.0], &[7, 8, 9, 10]).unwrap();
        assert_eq!(shadowed.get_bytes(100, 4).unwrap().as_ref(), &[7, 8, 9, 10]);
        assert!(shadowed.covers(100, 0));
    }

    fn open_truncating(file: &[u8], limits: FileLimits) -> Result<u32, String> {
        let metadata_len = footer_metadata_length(file)?;
        let tail = &file[file.len() - metadata_len - FOOTER_SIZE..];
        open_parquet_file_with_overflow(tail, file.len() as u64, limits, LimitOverflow::Truncate)
    }

    /// Simulates the streaming host: append row groups in order until the
    /// budget says stop. Returns the store and the row groups fetched.
    fn load_until_exhausted(file: &[u8], handle: u32) -> (u32, Vec<u32>) {
        let store = create_store(handle).unwrap();
        let groups = with_file(handle, |f| Ok(f.metadata().num_row_groups())).unwrap();
        let mut fetched = Vec::new();
        for group in 0..groups as u32 {
            let ranges = row_group_ranges(handle, group).unwrap();
            fetched.push(group);
            append_row_group(handle, store, group, &ranges, &fetch_ranges(file, &ranges)).unwrap();
            if budget_state(handle).unwrap().exhausted {
                break;
            }
        }
        crate::store::finish_arrow_stream_store(store).unwrap();
        (store, fetched)
    }

    fn retained_bytes(handle: u32) -> u64 {
        with_file(handle, |f| Ok(f.usage.memory.bytes)).unwrap()
    }

    #[test]
    fn truncate_opens_past_the_row_limit_and_stops_at_exactly_max_rows() {
        // 1000 rows in row groups of 128; 300 rows ends 44 rows into group 2.
        let file = parquet_bytes(&fixture_batch(1000), 128);
        let mut budget = limits();
        budget.rows = 300;
        assert!(open_from_tail(&file, 64, budget)
            .unwrap_err()
            .contains("row limit"));

        let handle = open_truncating(&file, budget).unwrap();
        let (store, fetched) = load_until_exhausted(&file, handle);
        assert_eq!(fetched, vec![0, 1, 2]);
        assert_eq!(num_rows(store).unwrap(), 300);
        assert_eq!(
            budget_state(handle).unwrap(),
            BudgetState {
                exhausted: true,
                truncated: true
            }
        );
        assert_eq!(with_file(handle, |f| Ok(f.usage.rows)).unwrap(), 300);
        // The last resident row is row 299 of the file.
        let whole = crate::store::load_parquet_bounded(&file, 100_000, 256, 128 << 20).unwrap();
        for col in 0..2 {
            assert_eq!(
                get_cell_string(store, 299, col).unwrap(),
                get_cell_string(whole, 299, col).unwrap()
            );
        }
        // Nothing more loads once the budget is spent.
        let more = row_group_ranges(handle, 3).unwrap_err();
        assert!(more.contains("budget is exhausted"), "{more}");
        free(whole);
        free(store);
        parquet_close(handle);
    }

    #[test]
    fn truncate_stops_at_a_batch_boundary_within_the_decoded_budget() {
        // Row groups of 1000 rows decode as 256-row batches.
        let file = parquet_bytes(&fixture_batch(2000), 1000);
        let full = open_from_tail(&file, 64, limits()).unwrap();
        let store = create_store(full).unwrap();
        let ranges = row_group_ranges(full, 0).unwrap();
        append_row_group(full, store, 0, &ranges, &fetch_ranges(&file, &ranges)).unwrap();
        let one_group = retained_bytes(full);
        free(store);
        parquet_close(full);

        let compressed: u64 = ranges.as_chunks::<2>().0.iter().map(|p| p[1] as u64).sum();
        let mut budget = limits();
        budget.decoded_bytes = (one_group * 3 / 4) as u32;
        assert!(compressed < u64::from(budget.decoded_bytes));

        let handle = open_truncating(&file, budget).unwrap();
        let (store, fetched) = load_until_exhausted(&file, handle);
        assert_eq!(fetched, vec![0], "later row groups are never fetched");
        let rows = num_rows(store).unwrap();
        assert!(rows > 0 && rows < 1000, "{rows}");
        assert_eq!(u64::from(rows) % PARQUET_BATCH_ROWS, 0);
        assert!(retained_bytes(handle) <= u64::from(budget.decoded_bytes));
        assert_eq!(
            with_file(handle, |f| Ok(f.usage.rows)).unwrap(),
            u64::from(rows)
        );
        assert_eq!(
            budget_state(handle).unwrap(),
            BudgetState {
                exhausted: true,
                truncated: true
            }
        );
        free(store);
        parquet_close(handle);
    }

    #[test]
    fn truncate_rejects_a_row_group_too_large_to_fetch() {
        let file = parquet_bytes(&fixture_batch(500), 500);
        let handle = open_truncating(&file, limits()).unwrap();
        let ranges = row_group_ranges(handle, 0).unwrap();
        parquet_close(handle);
        let compressed: u64 = ranges.as_chunks::<2>().0.iter().map(|p| p[1] as u64).sum();

        let mut budget = limits();
        budget.decoded_bytes = (compressed - 1) as u32;
        let handle = open_truncating(&file, budget).unwrap();
        let error = row_group_ranges(handle, 0).unwrap_err();
        assert_eq!(
            error,
            format!(
                "Parquet row group 0 is too large to preview ({compressed} compressed bytes > {})",
                compressed - 1
            )
        );
        parquet_close(handle);
    }

    #[test]
    fn truncate_errors_when_not_even_the_first_batch_fits() {
        let file = parquet_bytes(&fixture_batch(256), 256);
        let handle = open_truncating(&file, limits()).unwrap();
        let ranges = row_group_ranges(handle, 0).unwrap();
        parquet_close(handle);
        let compressed: u64 = ranges.as_chunks::<2>().0.iter().map(|p| p[1] as u64).sum();

        let mut budget = limits();
        budget.decoded_bytes = compressed as u32;
        let handle = open_truncating(&file, budget).unwrap();
        let store = create_store(handle).unwrap();
        let ranges = row_group_ranges(handle, 0).unwrap();
        let error =
            append_row_group(handle, store, 0, &ranges, &fetch_ranges(&file, &ranges)).unwrap_err();
        assert!(error.contains("cannot hold the first"), "{error}");
        assert_eq!(num_rows(store).unwrap(), 0);
        assert_eq!(retained_bytes(handle), 0);
        free(store);
        parquet_close(handle);
    }

    #[test]
    fn truncate_reports_a_corrupt_page_after_rows_it_kept() {
        let properties = parquet::file::properties::WriterProperties::builder()
            .set_dictionary_enabled(false)
            .set_max_row_group_size(4)
            .build();
        let column: ArrayRef = Arc::new(Int64Array::from_iter_values(0..8));
        let batch = RecordBatch::try_from_iter([("n", column)]).unwrap();
        let mut file = Vec::new();
        let mut writer =
            parquet::arrow::ArrowWriter::try_new(&mut file, batch.schema(), Some(properties))
                .unwrap();
        writer.write(&batch).unwrap();
        writer.close().unwrap();

        let handle = open_truncating(&file, limits()).unwrap();
        let store = create_store(handle).unwrap();
        let first = row_group_ranges(handle, 0).unwrap();
        append_row_group(handle, store, 0, &first, &fetch_ranges(&file, &first)).unwrap();
        let second = row_group_ranges(handle, 1).unwrap();
        let mut data = fetch_ranges(&file, &second);
        // A data page (field 1 is 0), then its decoded size as a zigzag
        // varint, whose low bit is the sign.
        assert_eq!(data[..3], [0x15, 0x00, 0x15]);
        data[3] |= 1;
        let error = append_row_group(handle, store, 1, &second, &data).unwrap_err();
        assert!(error.contains("size is negative"), "{error}");
        assert_eq!(num_rows(store).unwrap(), 4);
        free(store);
        parquet_close(handle);
    }

    #[test]
    fn truncate_still_rejects_too_many_columns() {
        let file = parquet_bytes(&fixture_batch(50), 10);
        let mut budget = limits();
        budget.columns = 1;
        assert!(open_truncating(&file, budget)
            .unwrap_err()
            .contains("column limit"));
    }

    #[test]
    fn truncate_loads_a_file_that_fits_completely() {
        let file = parquet_bytes(&fixture_batch(1000), 128);
        let handle = open_truncating(&file, limits()).unwrap();
        let (store, fetched) = load_until_exhausted(&file, handle);
        assert_eq!(fetched.len(), 8);
        assert_eq!(num_rows(store).unwrap(), 1000);
        assert_eq!(budget_state(handle).unwrap(), BudgetState::default());
        free(store);
        parquet_close(handle);

        // A row budget equal to the file fills on the last row: spent, but
        // nothing was cut off.
        let mut exact = limits();
        exact.rows = 1000;
        let handle = open_truncating(&file, exact).unwrap();
        let (store, fetched) = load_until_exhausted(&file, handle);
        assert_eq!(fetched.len(), 8);
        assert_eq!(num_rows(store).unwrap(), 1000);
        assert_eq!(
            budget_state(handle).unwrap(),
            BudgetState {
                exhausted: true,
                truncated: false
            }
        );
        free(store);
        parquet_close(handle);
    }

    /// Bytes a view array's data buffers hold, and bytes its non-inline
    /// values reference. Equal only when the buffers carry nothing else.
    fn view_bytes(data: &arrow::array::ArrayData) -> (usize, usize) {
        let held = data.buffers()[1..].iter().map(|b| b.len()).sum();
        let views = data.buffers()[0].typed_data::<u128>();
        let referenced = views[data.offset()..data.offset() + data.len()]
            .iter()
            .enumerate()
            .filter(|(i, _)| data.is_valid(*i))
            .map(|(_, view)| *view as u32 as usize)
            .filter(|len| *len > 12)
            .sum();
        (held, referenced)
    }

    /// Visit every view array in `data`, including nested children.
    fn each_view_array(
        data: &arrow::array::ArrayData,
        visit: &mut impl FnMut(&arrow::array::ArrayData),
    ) {
        use arrow::datatypes::DataType;
        if matches!(data.data_type(), DataType::Utf8View | DataType::BinaryView) {
            visit(data);
        }
        for child in data.child_data() {
            each_view_array(child, visit);
        }
    }

    #[test]
    fn truncate_retains_only_the_view_bytes_it_charges() {
        use arrow::array::{BinaryViewArray, ListArray, StringViewArray, StructArray};
        use arrow::datatypes::{DataType, Field, Int32Type};
        let rows = 600usize;
        // Values past 12 bytes live in data buffers rather than inline.
        let text = StringViewArray::from_iter(
            (0..rows).map(|i| (i % 9 != 4).then(|| format!("string-view-value-{i:05}-padding"))),
        );
        let blob = BinaryViewArray::from_iter((0..rows).map(|i| {
            (i % 7 != 1).then(|| format!("binary-view-value-{i:05}-padding").into_bytes())
        }));
        let tags_item = Arc::new(Field::new("item", DataType::Utf8View, true));
        let tags_values = StringViewArray::from_iter(
            (0..rows * 2).map(|i| (i % 5 != 2).then(|| format!("nested-view-tag-{i:06}"))),
        );
        let offsets = arrow::buffer::OffsetBuffer::from_lengths(std::iter::repeat_n(2, rows));
        let tags = ListArray::new(tags_item, offsets, Arc::new(tags_values), None);
        let inner = StructArray::from(vec![(
            Arc::new(Field::new("label", DataType::Utf8View, true)),
            Arc::new(StringViewArray::from_iter((0..rows).map(|i| {
                (i % 3 != 0).then(|| format!("struct-view-label-{i:05}"))
            }))) as ArrayRef,
        )]);
        let ids = arrow::array::PrimitiveArray::<Int32Type>::from_iter_values(0..rows as i32);
        let batch = RecordBatch::try_from_iter(vec![
            ("id", Arc::new(ids) as ArrayRef),
            ("text", Arc::new(text) as ArrayRef),
            ("blob", Arc::new(blob) as ArrayRef),
            ("tags", Arc::new(tags) as ArrayRef),
            ("inner", Arc::new(inner) as ArrayRef),
        ])
        .unwrap();
        let file = parquet_bytes(&batch, rows);

        let handle = open_truncating(&file, limits()).unwrap();
        let (store, _) = load_until_exhausted(&file, handle);
        assert_eq!(num_rows(store).unwrap() as usize, rows);
        let mut seen = 0;
        for batch in crate::store::batches_snapshot(store) {
            for column in batch.columns() {
                each_view_array(&column.to_data(), &mut |data| {
                    seen += 1;
                    let (held, referenced) = view_bytes(data);
                    assert!(referenced > 0);
                    assert_eq!(
                        held,
                        referenced,
                        "{:?} holds bytes it does not use",
                        data.data_type()
                    );
                });
            }
        }
        // Four view columns (text, blob, tags.item, inner.label) per batch.
        assert_eq!(seen % 4, 0);
        assert!(seen >= 4);
        free(store);
        parquet_close(handle);
    }

    /// A Parquet file with one optional FIXED_LEN_BYTE_ARRAY column of
    /// `width` bytes and `rows` nulls, written without an Arrow schema. Null
    /// rows carry no value bytes, so the file stays tiny whatever the width.
    fn null_fixed_width_file(width: i32, rows: usize, rows_per_group: usize) -> Vec<u8> {
        use parquet::data_type::FixedLenByteArrayType;
        use parquet::file::writer::SerializedFileWriter;
        let schema = Arc::new(
            parquet::schema::parser::parse_message_type(&format!(
                "message hostile {{ optional fixed_len_byte_array({width}) wide; }}"
            ))
            .unwrap(),
        );
        let properties = Arc::new(
            parquet::file::properties::WriterProperties::builder()
                .set_statistics_enabled(parquet::file::properties::EnabledStatistics::None)
                .build(),
        );
        let mut bytes = Vec::new();
        let mut writer = SerializedFileWriter::new(&mut bytes, schema, properties).unwrap();
        let mut written = 0;
        while written < rows {
            let group = rows_per_group.min(rows - written);
            let mut row_group = writer.next_row_group().unwrap();
            let mut column = row_group.next_column().unwrap().unwrap();
            column
                .typed::<FixedLenByteArrayType>()
                .write_batch(&[], Some(&vec![0i16; group]), None)
                .unwrap();
            column.close().unwrap();
            row_group.close().unwrap();
            written += group;
        }
        writer.close().unwrap();
        bytes
    }

    #[test]
    fn truncate_rejects_a_fixed_width_column_no_row_of_which_fits() {
        // Decoding two null rows would ask for 2 x i32::MAX zeroed bytes.
        let file = null_fixed_width_file(i32::MAX, 2, 2);
        let mut budget = limits();
        budget.rows = 2;
        assert!(open_from_tail(&file, 64, budget)
            .unwrap_err()
            .contains("minimum decoded bytes"));
        let error = open_truncating(&file, budget).unwrap_err();
        assert!(error.contains("minimum decoded bytes"), "{error}");
    }

    #[test]
    fn truncate_caps_a_row_group_to_the_rows_its_fixed_widths_allow() {
        // 300 null rows of 64 KiB each: a 256-row batch would allocate 16 MiB.
        let width = 64 * 1024;
        let file = null_fixed_width_file(width, 300, 300);
        let mut budget = limits();
        budget.decoded_bytes = 100 * width as u32 + 4096;
        let handle = open_truncating(&file, budget).unwrap();
        let (store, fetched) = load_until_exhausted(&file, handle);
        assert_eq!(fetched, vec![0]);
        assert_eq!(num_rows(store).unwrap(), 100);
        assert!(retained_bytes(handle) <= u64::from(budget.decoded_bytes));
        assert_eq!(
            budget_state(handle).unwrap(),
            BudgetState {
                exhausted: true,
                truncated: true
            }
        );
        free(store);
        parquet_close(handle);
    }

    /// Re-encode a file's footer with row group 0's row count replaced.
    fn footer_with_group_rows(file: &[u8], rows: i64) -> Vec<u8> {
        use parquet::file::metadata::ParquetMetaDataWriter;
        let metadata_len = footer_metadata_length(file).unwrap();
        let start = file.len() - FOOTER_SIZE - metadata_len;
        let metadata =
            ParquetMetaDataReader::decode_metadata(&file[start..file.len() - FOOTER_SIZE]).unwrap();
        let mut groups = metadata.row_groups().to_vec();
        let group = groups.remove(0);
        groups.insert(0, group.into_builder().set_num_rows(rows).build().unwrap());
        let rewritten = ParquetMetaData::new(metadata.file_metadata().clone(), groups);
        let mut out = Vec::new();
        ParquetMetaDataWriter::new(&mut out, &rewritten)
            .finish()
            .unwrap();
        out
    }

    #[test]
    fn ranged_open_rejects_inconsistent_footer_totals() {
        let mut budget = limits();
        budget.rows = 5;
        for rows in [5, 0, 31] {
            let file = parquet_with_footer_total(&fixture_batch(30), 10, rows);
            let tail = &file[file.len() - FOOTER_SIZE - footer_metadata_length(&file).unwrap()..];
            for overflow in [LimitOverflow::Truncate, LimitOverflow::Error] {
                let result =
                    open_parquet_file_with_overflow(tail, file.len() as u64, budget, overflow);
                if let Ok(handle) = result {
                    parquet_close(handle);
                }
                let error = result.expect_err("must reject before any row group is loaded");
                assert!(error.contains("does not match"), "{overflow:?}: {error}");
            }
        }
    }

    #[test]
    fn consistent_footer_reports_a_five_row_preview_of_thirty_rows() {
        let file = parquet_with_footer_total(&fixture_batch(30), 10, 30);
        let mut budget = limits();
        budget.rows = 5;
        let handle = open_truncating(&file, budget).unwrap();
        let (store, fetched) = load_until_exhausted(&file, handle);
        assert_eq!(fetched, vec![0]);
        assert_eq!(num_rows(store).unwrap(), 5);
        assert_eq!(
            budget_state(handle).unwrap(),
            BudgetState {
                exhausted: true,
                truncated: true,
            }
        );
        assert!(row_group_ranges(handle, 1)
            .unwrap_err()
            .contains("budget is exhausted"));
        free(store);
        parquet_close(handle);
    }

    #[test]
    fn truncate_still_rejects_a_row_group_that_understates_its_rows() {
        let file = parquet_bytes(&fixture_batch(30), 10);
        let tail = footer_with_group_rows(&file, 9);
        for overflow in [LimitOverflow::Error, LimitOverflow::Truncate] {
            let handle =
                open_parquet_file_with_overflow(&tail, file.len() as u64, limits(), overflow)
                    .unwrap();
            let store = create_store(handle).unwrap();
            let ranges = row_group_ranges(handle, 0).unwrap();
            let error = append_row_group(handle, store, 0, &ranges, &fetch_ranges(&file, &ranges))
                .unwrap_err();
            assert!(error.contains("does not match"), "{overflow:?}: {error}");
            assert_eq!(num_rows(store).unwrap(), 0);
            free(store);
            parquet_close(handle);
        }
    }

    #[test]
    fn truncate_stops_fetching_once_a_row_group_spends_the_budget_exactly() {
        let file = parquet_bytes(&fixture_batch(1000), 250);
        let measure = open_truncating(&file, limits()).unwrap();
        let store = create_store(measure).unwrap();
        let ranges = row_group_ranges(measure, 0).unwrap();
        append_row_group(measure, store, 0, &ranges, &fetch_ranges(&file, &ranges)).unwrap();
        let one_group = retained_bytes(measure);
        free(store);
        parquet_close(measure);

        let mut budget = limits();
        budget.decoded_bytes = one_group as u32;
        let handle = open_truncating(&file, budget).unwrap();
        let (store, fetched) = load_until_exhausted(&file, handle);
        assert_eq!(fetched, vec![0]);
        assert_eq!(num_rows(store).unwrap(), 250);
        assert_eq!(retained_bytes(handle), one_group);
        assert_eq!(
            budget_state(handle).unwrap(),
            BudgetState {
                exhausted: true,
                truncated: true
            }
        );
        free(store);
        parquet_close(handle);
    }

    #[test]
    fn error_mode_never_reports_a_spent_budget() {
        let file = parquet_bytes(&fixture_batch(300), 100);
        let mut exact = limits();
        exact.rows = 300;
        let handle = open_from_tail(&file, 64, exact).unwrap();
        let store = load_all_groups(&file, handle);
        assert_eq!(num_rows(store).unwrap(), 300);
        assert_eq!(budget_state(handle).unwrap(), BudgetState::default());
        free(store);
        parquet_close(handle);
    }

    #[test]
    fn column_hints_and_info_come_from_the_footer() {
        let file = parquet_bytes(&fixture_batch(25), 10);
        let handle = open_from_tail(&file, 64, limits()).unwrap();
        let (rows, groups, per_group) = with_file(handle, |f| {
            let m = f.metadata();
            Ok((
                m.file_metadata().num_rows(),
                m.num_row_groups(),
                m.row_groups()
                    .iter()
                    .map(|g| g.num_rows())
                    .collect::<Vec<_>>(),
            ))
        })
        .unwrap();
        assert_eq!(rows, 25);
        assert_eq!(groups, 3);
        assert_eq!(per_group, vec![10, 10, 5]);
        // Native wasm-bindgen stubs cannot build JsValues, so compare the
        // hint computation directly against the whole-file path.
        let from_file = with_file(handle, |f| {
            let m = f.metadata();
            let names: Vec<String> = f
                .arrow
                .schema()
                .fields()
                .iter()
                .map(|x| x.name().clone())
                .collect();
            Ok(parse_parquet_column_hints(
                &names,
                m.file_metadata().num_rows() as u64,
                &file_key_value_metadata(m),
            ))
        })
        .unwrap();
        let from_bytes = nteract_predicate::parquet_column_hints(&file).unwrap();
        assert_eq!(from_file.len(), from_bytes.len());
        parquet_close(handle);
    }
}
