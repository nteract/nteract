//! A stored table computed into a new Parquet file by
//! `nteract_predicate::derive`.

use std::sync::Arc;

use arrow::array::RecordBatch;
use arrow::datatypes::Schema;
use nteract_predicate::derive::{derive, Definition, DeriveError, ErrorCode, Limits};
use parquet::errors::ParquetError;
use wasm_bindgen::prelude::*;

use crate::alloc_cap::headroom;
use crate::store::{downgrade_view_types, with_store};
use crate::writer::write_parquet_within;

/// Compute a table from the one at `handle` and write it as ZSTD Parquet, in
/// one row group.
///
/// `definition` is JSON: `{where, group_by, every, aggregate, select, sort,
/// first, last}`, each optional, as `nteract_predicate::derive::Definition`
/// describes. It names columns of the stored table as it is now, casts
/// included.
///
/// A grouped result over `max_rows` rows, `max_cells` cells or
/// `max_text_bytes` bytes of text is refused before it is built, and any
/// result once its file passes `max_bytes`. A refusal
/// throws an `Error` whose `code` is `invalid_definition`, `missing_column`,
/// `type_mismatch`, `result_too_large` or `internal`, and whose message is for
/// the definition's author. An unknown handle throws a string, as it does
/// everywhere else.
#[wasm_bindgen]
pub fn derive_parquet(
    handle: u32,
    definition: &str,
    max_rows: u32,
    max_cells: u32,
    max_text_bytes: u32,
    max_bytes: u32,
) -> Result<Vec<u8>, JsValue> {
    let limits = Limits {
        rows: max_rows,
        cells: max_cells,
        text_bytes: max_text_bytes,
    };
    derived(handle, definition, limits, max_bytes)
        .map_err(|e| JsValue::from_str(&e))?
        .map_err(refusal)
}

/// What is copied out of the store at a time.
const ROWS_AT_ONCE: usize = 8192;
const BYTES_AT_ONCE: usize = 1024 * 1024;

/// The outer error is an unknown handle.
fn derived(
    handle: u32,
    definition: &str,
    limits: Limits,
    max_bytes: u32,
) -> Result<Result<Vec<u8>, DeriveError>, String> {
    with_store(handle, |store| {
        // A streamed store has no schema until its first batch.
        let schema = store
            .schema
            .clone()
            .unwrap_or_else(|| Arc::new(Schema::empty()));
        let definition = Definition::from_json(definition)?;
        let result = derive(&schema, &store.batches, &definition, limits)?;
        // apache-arrow in JS reads no view types.
        let plain = |batch: RecordBatch| downgrade_view_types(&batch).map_err(internal);
        let schema = plain(RecordBatch::new_empty(result.schema().clone()))?.schema();
        let batches = result
            .batches(ROWS_AT_ONCE, BYTES_AT_ONCE)
            .map(|batch| batch.and_then(plain).and_then(writable).map_err(Stopped));
        write_parquet_within(schema, batches, max_bytes as usize)
            .map_err(|Stopped(error)| error)?
            .ok_or_else(|| DeriveError {
                code: ErrorCode::ResultTooLarge,
                message: format!("The result is over {max_bytes} bytes of Parquet."),
            })
    })
}

/// The writer holds several copies of a part: in its dictionary, its page, and
/// the compressor's buffers. Without room for them it would abort the instance.
fn writable(batch: RecordBatch) -> Result<RecordBatch, DeriveError> {
    if batch.get_array_memory_size().saturating_mul(8) > headroom() {
        return Err(DeriveError {
            code: ErrorCode::ResultTooLarge,
            message: "A row of the result is too large to write.".to_string(),
        });
    }
    Ok(batch)
}

/// What ends a file early, from the batches or from the writer.
struct Stopped(DeriveError);

impl From<ParquetError> for Stopped {
    fn from(error: ParquetError) -> Self {
        Self(internal(error.to_string()))
    }
}

fn internal(message: String) -> DeriveError {
    DeriveError {
        code: ErrorCode::Internal,
        message,
    }
}

fn refusal(error: DeriveError) -> JsValue {
    let thrown = js_sys::Error::new(&error.message);
    // Setting a property on a new Error can't fail.
    let _ = js_sys::Reflect::set(&thrown, &"code".into(), &error.code.as_str().into());
    thrown.into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{free, load_ipc, load_parquet_bounded};
    use arrow::array::{ArrayRef, AsArray, BooleanArray, Int32Array, StringViewArray};
    use arrow::datatypes::{DataType, Field, Int32Type};
    use arrow::ipc::writer::StreamWriter;
    use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;
    use std::collections::HashMap;

    fn ipc(batch: &RecordBatch) -> Vec<u8> {
        let mut writer = StreamWriter::try_new(Vec::new(), &batch.schema()).unwrap();
        writer.write(batch).unwrap();
        writer.into_inner().unwrap()
    }

    fn read(parquet: Vec<u8>) -> RecordBatch {
        let reader = ParquetRecordBatchReaderBuilder::try_new(bytes::Bytes::from(parquet)).unwrap();
        let schema = reader.schema().clone();
        let batches: Vec<_> = reader.build().unwrap().map(Result::unwrap).collect();
        arrow::compute::concat_batches(&schema, &batches).unwrap()
    }

    fn metadata() -> HashMap<String, String> {
        ["pandas", "huggingface", "a", "b", "c"]
            .map(|key| (key.to_string(), format!("value {key}")))
            .into()
    }

    #[test]
    fn a_stored_file_gives_the_same_bytes_each_time() {
        let columns: Vec<ArrayRef> = vec![
            Arc::new(Int32Array::from(vec![1, 2, 3])),
            Arc::new(StringViewArray::from(vec!["Sol", "Luna", "Sol"])),
            Arc::new(BooleanArray::from(vec![None, None, None])),
        ];
        let fields = [("n", false), ("model", true), ("pass", true)];
        let fields: Vec<Field> = fields
            .iter()
            .zip(&columns)
            .map(|((name, nullable), column)| {
                Field::new(*name, column.data_type().clone(), *nullable).with_metadata(metadata())
            })
            .collect();
        let schema = Schema::new(fields).with_metadata(metadata());
        let input = ipc(&RecordBatch::try_new(Arc::new(schema), columns).unwrap());
        for (definition, rows) in [
            (r#"{"last":2}"#, 2),
            (
                r#"{"group_by":["model"],"aggregate":[{"fn":"max","column":"pass","as":"any"}]}"#,
                2,
            ),
        ] {
            let once = || {
                let store = load_ipc(&input).unwrap();
                let parquet = derive_parquet(store, definition, 10, 100, 100, 10_000).unwrap();
                free(store);
                parquet
            };
            let first = once();
            assert!((0..20).all(|_| once() == first), "{definition}");
            let table = read(first);
            assert_eq!(table.num_rows(), rows);
            let model = table.column_by_name("model").unwrap();
            assert_eq!(model.data_type(), &DataType::Utf8);
        }
    }

    #[test]
    fn a_result_over_the_file_limit_is_refused_and_one_at_it_is_not() {
        let rows = 3 * ROWS_AT_ONCE as i32;
        let mixed = (0..rows).map(|n| n.wrapping_mul(-1_640_531_527));
        let column: ArrayRef = Arc::new(Int32Array::from_iter_values(mixed));
        let batch = RecordBatch::try_from_iter([("n", column.clone())]).unwrap();
        let store = load_ipc(&ipc(&batch)).unwrap();
        let limits = Limits {
            rows: 10,
            cells: 100,
            text_bytes: 100,
        };
        let within = |max| derived(store, r#"{"sort":[{"column":"n"}]}"#, limits, max).unwrap();
        let file = within(u32::MAX).unwrap();
        let size = file.len() as u32;
        assert_eq!(within(size).unwrap(), file);
        for max in [size - 1, 4, 0] {
            assert_eq!(within(max).unwrap_err().code, ErrorCode::ResultTooLarge);
        }
        let read = read(file);
        let sorted = read.column(0).as_primitive::<Int32Type>().values();
        assert_eq!(sorted.len(), rows as usize);
        assert!(sorted.is_sorted());
        free(store);
    }

    #[test]
    fn a_file_with_no_rows_has_a_result() {
        let empty: ArrayRef = Arc::new(Int32Array::from(Vec::<i32>::new()));
        let batch = RecordBatch::try_from_iter([("n", empty)]).unwrap();
        let parquet = crate::write_parquet_ipc(&ipc(&batch)).unwrap();
        let store = load_parquet_bounded(&parquet, 10, 10, 1000).unwrap();
        let over =
            |definition| read(derive_parquet(store, definition, 10, 100, 100, 10_000).unwrap());
        assert_eq!(over(r#"{"last":2}"#).num_rows(), 0);
        let count = over(r#"{"aggregate":[{"fn":"count","as":"rows"}]}"#);
        assert_eq!(count.num_rows(), 1);
        free(store);
    }

    #[test]
    fn a_refusal_and_an_unknown_handle_are_told_apart() {
        let limits = Limits {
            rows: 10,
            cells: 100,
            text_bytes: 100,
        };
        let store = load_ipc(&ipc(&RecordBatch::new_empty(Arc::new(Schema::empty())))).unwrap();
        let refused = derived(store, r#"{"select":["n"]}"#, limits, 100).unwrap();
        assert_eq!(refused.unwrap_err().code, ErrorCode::MissingColumn);
        free(store);
        assert!(derived(store, "{}", limits, 100).is_err());
    }
}
