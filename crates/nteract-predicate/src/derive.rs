//! One table computed from another by a fixed list of steps: filter, group by
//! columns and steps of time, aggregate, select, sort, and keep one end.
//!
//! A [`Definition`] is data. It has no expression, function call, file name or
//! clock in it, so a result depends on the input's rows and the definition
//! alone. Callers that accept definitions from people add their own limits on
//! its size; [`Limits`] bounds the result.
//!
//! Rows move by index and keep their exact Arrow types: a kept row, a group
//! key, a minimum and a maximum are the input's own cells. Text is the one
//! exception: every layout of it comes out as `Utf8`. Only counts, sums, means, medians and time
//! steps are new values.
//!
//! Columns carry names and types, without the input's schema or column
//! metadata. That describes the file it came from, such as a pandas index, and
//! arrow-rs writes it in hash order, so equal results would differ as files.

use std::cmp::Ordering;
use std::collections::HashMap;
use std::fmt;
use std::hash::Hash;
use std::rc::Rc;
use std::sync::Arc;

use arrow::array::{
    new_empty_array, Array, ArrayRef, AsArray, BooleanArray, Date32Array, Float64Array, Int32Array,
    Int64Array, RecordBatch, RecordBatchOptions, StringArray, StringBuilder,
    TimestampMillisecondArray, UInt32Array, UInt64Array,
};
use arrow::datatypes::{
    DataType, Field, Float64Type, Int64Type, Schema, SchemaRef, TimeUnit, UInt64Type,
};
use arrow_cast::cast;
use arrow_select::{concat::concat, interleave::interleave, take::take};
use chrono::{DateTime, Datelike, NaiveDate, NaiveTime, Timelike};
use serde::Deserialize;

use crate::arrow_utils::str_at;
use crate::utils::dict_key_at;

/// The steps, applied in field order. Every one is optional.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct Definition {
    /// Keep the rows that pass every filter.
    #[serde(rename = "where")]
    pub filters: Vec<Filter>,
    /// One row per distinct set of these columns' values. A null is a value.
    pub group_by: Vec<String>,
    /// One row per step of time in each group.
    pub every: Option<Every>,
    /// The columns of a grouped result, after its time and key columns. With
    /// neither `group_by` nor `every`, one row over every kept row.
    pub aggregate: Vec<Aggregate>,
    /// Keep these columns, in this order. Not with `aggregate`.
    pub select: Option<Vec<String>>,
    pub sort: Vec<Sort>,
    /// Keep this many rows from the start.
    pub first: Option<u32>,
    /// Keep this many rows from the end.
    pub last: Option<u32>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Filter {
    pub column: String,
    pub op: FilterOp,
    /// What `eq` to `gte` compare to.
    pub value: Option<FilterValue>,
    /// What `in` looks for.
    pub values: Option<Vec<FilterValue>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FilterOp {
    Eq,
    Ne,
    Lt,
    Lte,
    Gt,
    Gte,
    In,
    Null,
    NotNull,
}

/// A date column takes ISO text: `2026-11-01` or `2026-11-01T09:30:00Z`, in
/// UTC when it names no zone.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(untagged)]
pub enum FilterValue {
    Boolean(bool),
    Number(f64),
    Text(String),
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Every {
    pub column: String,
    pub step: Step,
    /// Keep this many steps, ending at the latest one a kept row falls in.
    pub last: Option<u32>,
}

/// A step of time in UTC. A week starts on Monday.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Step {
    Hour,
    Day,
    Week,
    Month,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Aggregate {
    #[serde(rename = "fn")]
    pub function: Function,
    /// Optional for `count` alone, which then counts rows.
    pub column: Option<String>,
    #[serde(rename = "as")]
    pub name: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Function {
    Count,
    Sum,
    Mean,
    Median,
    Min,
    Max,
}

impl Function {
    fn name(self) -> &'static str {
        match self {
            Self::Count => "count",
            Self::Sum => "sum",
            Self::Mean => "mean",
            Self::Median => "median",
            Self::Min => "min",
            Self::Max => "max",
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Sort {
    pub column: String,
    #[serde(default)]
    pub order: Order,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Order {
    #[default]
    Asc,
    Desc,
}

/// Bounds on a grouped result, checked before it is built: one old date under
/// an hourly step, or one long key in many steps, is a large result from a
/// small input. Without `aggregate` only `text_bytes` applies, and only to
/// dictionary columns, whose rows can repeat a long value.
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub rows: u32,
    /// Rows times columns.
    pub cells: u32,
    /// UTF-8 bytes across the text columns, at most `i32::MAX`.
    pub text_bytes: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorCode {
    /// The definition contradicts itself or doesn't parse.
    InvalidDefinition,
    MissingColumn,
    TypeMismatch,
    ResultTooLarge,
    /// Arrow refused a batch. No input or definition should reach this.
    Internal,
}

impl ErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::InvalidDefinition => "invalid_definition",
            Self::MissingColumn => "missing_column",
            Self::TypeMismatch => "type_mismatch",
            Self::ResultTooLarge => "result_too_large",
            Self::Internal => "internal",
        }
    }
}

/// Why there is no result. `message` is for the definition's author.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeriveError {
    pub code: ErrorCode,
    pub message: String,
}

impl fmt::Display for DeriveError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for DeriveError {}

impl From<arrow::error::ArrowError> for DeriveError {
    fn from(error: arrow::error::ArrowError) -> Self {
        fail(ErrorCode::Internal, error.to_string())
    }
}

type Result<T> = std::result::Result<T, DeriveError>;

fn fail(code: ErrorCode, message: impl Into<String>) -> DeriveError {
    DeriveError {
        code,
        message: message.into(),
    }
}

fn mismatch(message: impl Into<String>) -> DeriveError {
    fail(ErrorCode::TypeMismatch, message)
}

fn invalid(message: impl Into<String>) -> DeriveError {
    fail(ErrorCode::InvalidDefinition, message)
}

impl Definition {
    pub fn from_json(json: &str) -> Result<Self> {
        serde_json::from_str(json).map_err(|error| invalid(error.to_string()))
    }
}

/// `definition` over the rows of `batches`, which all have `schema`.
///
/// Memory beyond the input and the result is a few arrays of one fixed-width
/// value per row. Text, which can be far wider, is read where it is, and
/// [`Derived::batches`] copies out a part of the result at a time.
pub fn derive(
    schema: &SchemaRef,
    batches: &[RecordBatch],
    definition: &Definition,
    limits: Limits,
) -> Result<Derived> {
    let input = Table::new(schema, batches);
    if definition.aggregate.is_empty() {
        if !definition.group_by.is_empty() || definition.every.is_some() {
            return Err(invalid("group_by and every need aggregate"));
        }
        let indexes = match &definition.select {
            Some(names) => names
                .iter()
                .map(|name| input.index_of(name))
                .collect::<Result<_>>()?,
            None => (0..schema.fields().len()).collect(),
        };
        let kept = kept_rows(&input, &definition.filters)?;
        let rows = arranged(&input, kept, definition)?;
        return input.at_rows(indexes, rows, &mut TextBudget::new(limits));
    }
    if definition.select.is_some() {
        return Err(invalid("select goes without aggregate"));
    }
    let kept = kept_rows(&input, &definition.filters)?;
    let result = grouped(&input, kept, definition, limits)?;
    drop(input);
    let schema = result.schema();
    let table = Table::new(&schema, std::slice::from_ref(&result));
    let rows = arranged(&table, (0..result.num_rows() as u32).collect(), definition)?;
    let indexes = (0..result.num_columns()).collect();
    table.at_rows(indexes, rows, &mut TextBudget::new(limits))
}

/// A result: columns, and the rows of them it holds, in order.
pub struct Derived {
    schema: SchemaRef,
    /// Each column in the parts its table holds it in.
    columns: Vec<Vec<ArrayRef>>,
    /// Each row's part, and its row there.
    rows: Vec<(usize, usize)>,
}

impl Derived {
    pub fn schema(&self) -> &SchemaRef {
        &self.schema
    }

    /// The result, copied out in parts of at most `rows` rows. A part ends
    /// once it holds about `bytes` bytes, so only one wide row passes that.
    pub fn batches(
        &self,
        rows: usize,
        bytes: usize,
    ) -> impl Iterator<Item = Result<RecordBatch>> + '_ {
        let widths = self.fixed_widths();
        let mut left = self.rows.as_slice();
        std::iter::from_fn(move || {
            let mut size = 0;
            let within = left.iter().take(rows.max(1)).take_while(|&&(part, row)| {
                let fits = size < bytes;
                size += widths[part] + self.text_width(part, row);
                fits
            });
            // The first row always goes, so each part makes progress.
            let length = within.count().max(1).min(left.len());
            let (part, after) = left.split_at(length);
            left = after;
            (length > 0).then(|| self.copied(part))
        })
    }

    /// The mean bytes in a row of each part, without its text columns.
    fn fixed_widths(&self) -> Vec<usize> {
        let mut widths = Vec::new();
        for column in &self.columns {
            widths.resize(column.len().max(widths.len()), 0);
            for (width, part) in widths.iter_mut().zip(column) {
                if text_of(part.data_type()).is_none() && !part.is_empty() {
                    let bytes = part.to_data().get_slice_memory_size();
                    // An array that can't size itself counts in full.
                    let bytes = bytes.unwrap_or_else(|_| part.get_array_memory_size());
                    *width += bytes / part.len();
                }
            }
        }
        widths
    }

    fn text_width(&self, part: usize, row: usize) -> usize {
        let columns = self.columns.iter();
        columns
            .filter_map(|column| str_at(column[part].as_ref(), row))
            .map(str::len)
            .sum()
    }

    fn copied(&self, rows: &[(usize, usize)]) -> Result<RecordBatch> {
        let columns = self.columns.iter().map(|parts| -> Result<ArrayRef> {
            if text_of(parts[0].data_type()).is_some() {
                let cells = rows
                    .iter()
                    .map(|&(part, row)| str_at(parts[part].as_ref(), row));
                return Ok(Arc::new(StringArray::from_iter(cells)));
            }
            let parts: Vec<&dyn Array> = parts.iter().map(AsRef::as_ref).collect();
            Ok(interleave(&parts, rows)?)
        });
        let columns = columns.collect::<Result<Vec<_>>>()?;
        let options = RecordBatchOptions::new().with_row_count(Some(rows.len()));
        Ok(RecordBatch::try_new_with_options(
            self.schema.clone(),
            columns,
            &options,
        )?)
    }
}

struct Table<'a> {
    schema: &'a SchemaRef,
    batches: &'a [RecordBatch],
    /// Each row's batch, and its row there.
    places: Rc<[(u32, u32)]>,
}

impl<'a> Table<'a> {
    fn new(schema: &'a SchemaRef, batches: &'a [RecordBatch]) -> Self {
        let places = batches
            .iter()
            .enumerate()
            .flat_map(|(at, batch)| (0..batch.num_rows() as u32).map(move |row| (at as u32, row)));
        Self {
            schema,
            batches,
            places: places.collect(),
        }
    }

    fn index_of(&self, name: &str) -> Result<usize> {
        let fields = self.schema.fields();
        fields.iter().position(|f| f.name() == name).ok_or_else(|| {
            let names: Vec<&str> = fields.iter().take(20).map(|f| f.name().as_str()).collect();
            fail(
                ErrorCode::MissingColumn,
                format!("There is no {name} column. It has {}.", names.join(", ")),
            )
        })
    }

    fn parts(&self, index: usize) -> Vec<ArrayRef> {
        self.batches
            .iter()
            .map(|batch| batch.column(index).clone())
            .collect()
    }

    fn named(&self, name: &str) -> Result<Column> {
        self.column(name, self.index_of(name)?)
    }

    fn column(&self, name: &str, index: usize) -> Result<Column> {
        let kind = self.schema.field(index).data_type();
        let parts = self.parts(index);
        let cells = if let Some(layout) = text_of(kind) {
            Cells::Text {
                ranks: (layout == TextLayout::Dictionary).then(|| ranks(&parts)),
                parts,
                places: self.places.clone(),
            }
        } else {
            let parts: Vec<&dyn Array> = parts.iter().map(AsRef::as_ref).collect();
            // No step reads other types of varying width. They are refused
            // without joining parts that could be large.
            let readable = kind.primitive_width().is_some() || kind == &DataType::Boolean;
            let array = match parts.as_slice() {
                parts if readable && !parts.is_empty() => concat(parts)?,
                _ => new_empty_array(kind),
            };
            let values = Values::of(&array)?.ok_or_else(|| {
                mismatch(format!(
                    "{name} is {kind}, which can't be compared, grouped or summarized."
                ))
            })?;
            Cells::Fixed { array, values }
        };
        Ok(Column {
            name: name.to_string(),
            cells,
        })
    }

    fn at_rows(
        &self,
        indexes: Vec<usize>,
        rows: Vec<u32>,
        budget: &mut TextBudget,
    ) -> Result<Derived> {
        let mut fields = Vec::with_capacity(indexes.len());
        for &index in &indexes {
            let field = self.schema.field(index);
            let (name, kind) = (field.name(), field.data_type());
            if let Some(layout) = text_of(kind) {
                if layout == TextLayout::Dictionary {
                    let column = self.column(name, index)?;
                    let cells = rows.iter().map(|&row| column.text(row as usize));
                    budget.spend(name, cells)?;
                }
                fields.push(Field::new(name, DataType::Utf8, field.is_nullable()));
                continue;
            }
            if repeats(kind) {
                return Err(mismatch(format!(
                    "{name} is {kind}, which can't be copied. Select the other columns."
                )));
            }
            fields.push(Field::new(name, kind.clone(), field.is_nullable()));
        }
        let places = rows.iter().map(|&row| {
            let (part, row) = self.places[row as usize];
            (part as usize, row as usize)
        });
        Ok(Derived {
            schema: Arc::new(Schema::new(fields)),
            rows: places.collect(),
            columns: indexes.iter().map(|&index| self.parts(index)).collect(),
        })
    }
}

/// A column in the few shapes the steps compare and add.
struct Column {
    name: String,
    cells: Cells,
}

enum Cells {
    Fixed {
        /// The cells as the input holds them.
        array: ArrayRef,
        values: Values,
    },
    /// Read through [`str_at`] where the table holds it, dictionaries too.
    Text {
        parts: Vec<ArrayRef>,
        places: Rc<[(u32, u32)]>,
        /// For dictionaries, each part's values by their order among every
        /// part's. Rows repeat a value of any length, and comparing or hashing
        /// it for each one could cost far more than reading the input.
        ranks: Option<Vec<Vec<u32>>>,
    },
}

/// Each part's dictionary values, numbered in text order. Equal texts share a
/// number.
fn ranks(parts: &[ArrayRef]) -> Vec<Vec<u32>> {
    let values: Vec<&ArrayRef> = parts
        .iter()
        .map(|part| part.as_any_dictionary().values())
        .collect();
    // Batches of one file often share a dictionary.
    let mut distinct: Vec<&str> = Vec::new();
    for (at, part) in values.iter().enumerate() {
        if at == 0 || !Arc::ptr_eq(part, values[at - 1]) {
            distinct.extend((0..part.len()).filter_map(|row| str_at(part.as_ref(), row)));
        }
    }
    distinct.sort_unstable();
    distinct.dedup();
    let rank = |text| distinct.partition_point(|held| *held < text) as u32;
    let mut ranks: Vec<Vec<u32>> = Vec::with_capacity(parts.len());
    for (at, part) in values.iter().enumerate() {
        ranks.push(if at > 0 && Arc::ptr_eq(part, values[at - 1]) {
            ranks[at - 1].clone()
        } else {
            let texts = (0..part.len()).map(|row| str_at(part.as_ref(), row));
            texts.map(|text| text.map_or(0, rank)).collect()
        });
    }
    ranks
}

enum Values {
    Int(Int64Array),
    UInt(UInt64Array),
    Float(Float64Array),
    Bool(BooleanArray),
    /// Dates and timestamps, as counts of `unit` nanoseconds.
    Time {
        ticks: Int64Array,
        unit: i128,
    },
}

const NS_PER_MS: i128 = 1_000_000;
const NS_PER_DAY: i128 = 86_400_000 * NS_PER_MS;

impl Values {
    /// `None` for a type no step reads.
    fn of(array: &ArrayRef) -> Result<Option<Self>> {
        let ints = || -> Result<Int64Array> {
            Ok(cast(array, &DataType::Int64)?
                .as_primitive::<Int64Type>()
                .clone())
        };
        let time = |unit| {
            Ok::<_, DeriveError>(Self::Time {
                ticks: ints()?,
                unit,
            })
        };
        Ok(Some(match array.data_type() {
            DataType::Int8 | DataType::Int16 | DataType::Int32 | DataType::Int64 => {
                Self::Int(ints()?)
            }
            DataType::UInt8 | DataType::UInt16 | DataType::UInt32 | DataType::UInt64 => {
                let ints = cast(array, &DataType::UInt64)?;
                Self::UInt(ints.as_primitive::<UInt64Type>().clone())
            }
            DataType::Float32 | DataType::Float64 => {
                let floats = cast(array, &DataType::Float64)?;
                Self::Float(floats.as_primitive::<Float64Type>().clone())
            }
            DataType::Boolean => Self::Bool(array.as_boolean().clone()),
            DataType::Date32 => time(NS_PER_DAY)?,
            DataType::Date64 => time(NS_PER_MS)?,
            DataType::Timestamp(unit, _) => time(match unit {
                TimeUnit::Second => 1000 * NS_PER_MS,
                TimeUnit::Millisecond => NS_PER_MS,
                TimeUnit::Microsecond => 1000,
                TimeUnit::Nanosecond => 1,
            })?,
            _ => return Ok(None),
        }))
    }

    /// Two cells' order, neither null nor NaN.
    fn order(&self, a: usize, b: usize) -> Ordering {
        match self {
            Self::Int(cells) => cells.value(a).cmp(&cells.value(b)),
            Self::UInt(cells) => cells.value(a).cmp(&cells.value(b)),
            Self::Float(cells) => cells
                .value(a)
                .partial_cmp(&cells.value(b))
                .unwrap_or(Ordering::Equal),
            Self::Bool(cells) => cells.value(a).cmp(&cells.value(b)),
            Self::Time { ticks, .. } => ticks.value(a).cmp(&ticks.value(b)),
        }
    }

    /// An integer or boolean cell, exactly.
    fn integer(&self, row: usize) -> i128 {
        match self {
            Self::Int(cells) => cells.value(row).into(),
            Self::UInt(cells) => cells.value(row).into(),
            Self::Bool(cells) => cells.value(row).into(),
            Self::Float(_) | Self::Time { .. } => 0,
        }
    }

    /// A number or boolean cell, as the nearest float.
    fn number(&self, row: usize) -> f64 {
        match self {
            Self::Float(cells) => cells.value(row),
            _ => self.integer(row) as f64,
        }
    }
}

impl Column {
    fn holds(&self) -> &'static str {
        match &self.cells {
            Cells::Text { .. } => "text",
            Cells::Fixed { values, .. } => match values {
                Values::Int(_) | Values::UInt(_) | Values::Float(_) => "numbers",
                Values::Bool(_) => "true or false",
                Values::Time { .. } => "dates",
            },
        }
    }

    fn text(&self, row: usize) -> Option<&str> {
        match &self.cells {
            Cells::Text { parts, places, .. } => {
                let (part, row) = places[row];
                str_at(parts[part as usize].as_ref(), row as usize)
            }
            Cells::Fixed { .. } => None,
        }
    }

    /// A dictionary's present cell as its text's rank.
    fn rank(&self, row: usize) -> Option<u32> {
        let Cells::Text {
            parts,
            places,
            ranks: Some(ranks),
        } = &self.cells
        else {
            return None;
        };
        let (part, row) = places[row];
        let keys = parts[part as usize].as_any_dictionary().keys();
        ranks[part as usize]
            .get(dict_key_at(keys, row as usize)?)
            .copied()
    }

    /// Not null.
    fn present(&self, row: usize) -> bool {
        match &self.cells {
            Cells::Text { .. } => self.text(row).is_some(),
            Cells::Fixed { array, .. } => array.is_valid(row),
        }
    }

    /// Takes part in a comparison or an aggregate: not null, and not NaN,
    /// which has no order.
    fn usable(&self, row: usize) -> bool {
        self.present(row)
            && match &self.cells {
                Cells::Fixed {
                    values: Values::Float(cells),
                    ..
                } => !cells.value(row).is_nan(),
                _ => true,
            }
    }

    /// Two usable cells' order. Text orders by code point.
    fn order(&self, a: usize, b: usize) -> Ordering {
        match &self.cells {
            Cells::Text { ranks: Some(_), .. } => self.rank(a).cmp(&self.rank(b)),
            Cells::Text { .. } => self.text(a).cmp(&self.text(b)),
            Cells::Fixed { values, .. } => values.order(a, b),
        }
    }

    /// `value` as this column's cells compare to it.
    fn operand(&self, value: &FilterValue) -> Result<Operand> {
        let values = match (&self.cells, value) {
            (Cells::Text { .. }, FilterValue::Text(text)) => {
                return Ok(Operand::Text(text.clone()))
            }
            (Cells::Text { .. }, _) => None,
            (Cells::Fixed { values, .. }, _) => Some(values),
        };
        match (values, value) {
            (Some(Values::Time { .. }), value) => match value {
                FilterValue::Text(text) => iso_nanos(text),
                _ => None,
            }
            .map(Operand::Time)
            .ok_or_else(|| {
                mismatch(format!(
                    "{} holds dates. Compare it to an ISO date or time such as \"2026-11-01\".",
                    self.name
                ))
            }),
            (Some(Values::Bool(_)), FilterValue::Boolean(flag)) => Ok(Operand::Bool(*flag)),
            (
                Some(Values::Int(_) | Values::UInt(_) | Values::Float(_)),
                FilterValue::Number(number),
            ) => Ok(Operand::Number(*number)),
            (_, value) => {
                let value = match value {
                    FilterValue::Boolean(flag) => flag.to_string(),
                    FilterValue::Number(number) => number.to_string(),
                    FilterValue::Text(text) => format!("{text:?}"),
                };
                Err(mismatch(format!(
                    "{} holds {}, not {value}.",
                    self.name,
                    self.holds()
                )))
            }
        }
    }

    /// The order of the cell at `row` against `operand`; `None` for a null
    /// and for NaN.
    fn against(&self, row: usize, operand: &Operand) -> Option<Ordering> {
        if !self.usable(row) {
            return None;
        }
        let values = match (&self.cells, operand) {
            (Cells::Fixed { values, .. }, _) => values,
            (Cells::Text { .. }, Operand::Text(text)) => {
                return self.text(row).map(|cell| cell.cmp(text))
            }
            _ => return None,
        };
        match (values, operand) {
            (Values::Float(cells), Operand::Number(n)) => cells.value(row).partial_cmp(n),
            (Values::Int(_) | Values::UInt(_), Operand::Number(n)) => {
                Some(order_int_float(values.integer(row), *n))
            }
            (Values::Bool(cells), Operand::Bool(flag)) => Some(cells.value(row).cmp(flag)),
            (Values::Time { ticks, unit }, Operand::Time(at)) => {
                Some((i128::from(ticks.value(row)) * unit).cmp(at))
            }
            _ => None,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TextLayout {
    Plain,
    Dictionary,
}

fn text_of(kind: &DataType) -> Option<TextLayout> {
    match kind {
        DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View => Some(TextLayout::Plain),
        DataType::Dictionary(_, values) => text_of(values).map(|_| TextLayout::Dictionary),
        _ => None,
    }
}

/// Whether rows can share one value of any size, which a file of them then
/// holds once for each row.
fn repeats(kind: &DataType) -> bool {
    match kind {
        DataType::Dictionary(_, values) => values.primitive_width().is_none(),
        DataType::Union(..) | DataType::RunEndEncoded(..) => true,
        DataType::Struct(fields) => fields.iter().any(|field| repeats(field.data_type())),
        DataType::List(field)
        | DataType::LargeList(field)
        | DataType::ListView(field)
        | DataType::LargeListView(field)
        | DataType::FixedSizeList(field, _)
        | DataType::Map(field, _) => repeats(field.data_type()),
        _ => false,
    }
}

enum Operand {
    Number(f64),
    Bool(bool),
    /// Nanoseconds from 1970.
    Time(i128),
    Text(String),
}

/// An integer against a float, without rounding the integer.
fn order_int_float(int: i128, float: f64) -> Ordering {
    // Past every 64-bit integer, and inside i128.
    let bound = 2f64.powi(100);
    if float >= bound {
        return Ordering::Less;
    }
    if float <= -bound {
        return Ordering::Greater;
    }
    let whole = float.trunc();
    int.cmp(&(whole as i128))
        .then_with(|| whole.partial_cmp(&float).unwrap_or(Ordering::Equal))
}

/// `YYYY-MM-DD`, or that and `THH:MM`, optional seconds and an optional zone.
fn iso_nanos(text: &str) -> Option<i128> {
    let (date, time) = match text.split_once('T') {
        Some((date, time)) => (date, Some(time)),
        None => (text, None),
    };
    // chrono also reads shorter fields, so "1-2-26" would be a day in year 1.
    let shaped = date.len() == 10
        && date.bytes().enumerate().all(|(at, byte)| match at {
            4 | 7 => byte == b'-',
            _ => byte.is_ascii_digit(),
        });
    if !shaped {
        return None;
    }
    let date = NaiveDate::parse_from_str(date, "%Y-%m-%d").ok()?;
    let (clock, ahead) = match time {
        None => (NaiveTime::MIN, 0),
        Some(time) => zoned_clock(time)?,
    };
    let utc = date.and_time(clock).and_utc();
    let seconds = i128::from(utc.timestamp() - ahead);
    Some(seconds * 1000 * NS_PER_MS + i128::from(utc.timestamp_subsec_nanos()))
}

/// A clock time, and its zone's seconds ahead of UTC.
fn zoned_clock(time: &str) -> Option<(NaiveTime, i64)> {
    let (clock, ahead) = if let Some(clock) = time.strip_suffix('Z') {
        (clock, 0)
    } else if let Some(at) = time.find(['+', '-']) {
        let (clock, zone) = time.split_at(at);
        let offset = NaiveTime::parse_from_str(zone.get(1..)?, "%H:%M").ok()?;
        let seconds = i64::from(offset.num_seconds_from_midnight());
        let sign = if zone.starts_with('-') { -1 } else { 1 };
        (clock, sign * seconds)
    } else {
        (time, 0)
    };
    let clock = NaiveTime::parse_from_str(clock, "%H:%M:%S%.f")
        .or_else(|_| NaiveTime::parse_from_str(clock, "%H:%M"))
        .ok()?;
    Some((clock, ahead))
}

/// The rows that pass every filter. A null and NaN pass no comparison, `ne`
/// included.
fn kept_rows(table: &Table, filters: &[Filter]) -> Result<Vec<u32>> {
    let mut rows: Vec<u32> = (0..table.places.len() as u32).collect();
    for filter in filters {
        let column = table.named(&filter.column)?;
        let op = filter.op;
        match op {
            FilterOp::Null => rows.retain(|&row| !column.present(row as usize)),
            FilterOp::NotNull => rows.retain(|&row| column.present(row as usize)),
            FilterOp::In => {
                let wanted = filter
                    .values
                    .iter()
                    .flatten()
                    .map(|value| column.operand(value))
                    .collect::<Result<Vec<_>>>()?;
                if wanted.is_empty() {
                    return Err(invalid("in needs values"));
                }
                rows.retain(|&row| {
                    wanted
                        .iter()
                        .any(|value| column.against(row as usize, value) == Some(Ordering::Equal))
                });
            }
            _ => {
                let Some(value) = &filter.value else {
                    return Err(invalid("A comparison needs a value"));
                };
                let value = column.operand(value)?;
                rows.retain(|&row| {
                    column
                        .against(row as usize, &value)
                        .is_some_and(|order| match op {
                            FilterOp::Eq => order.is_eq(),
                            FilterOp::Ne => order.is_ne(),
                            FilterOp::Lt => order.is_lt(),
                            FilterOp::Lte => order.is_le(),
                            FilterOp::Gt => order.is_gt(),
                            _ => order.is_ge(),
                        })
                });
            }
        }
    }
    Ok(rows)
}

/// `rows` sorted and cut to one end. Nulls and NaN sort last either way, and
/// equal rows keep their order.
fn arranged(table: &Table, mut rows: Vec<u32>, definition: &Definition) -> Result<Vec<u32>> {
    let by = definition
        .sort
        .iter()
        .map(|sort| Ok((table.named(&sort.column)?, sort.order)))
        .collect::<Result<Vec<_>>>()?;
    if !by.is_empty() {
        rows.sort_unstable_by(|&a, &b| {
            let (left, right) = (a as usize, b as usize);
            by.iter()
                .map(|(column, order)| {
                    match (column.usable(left), column.usable(right), order) {
                        (true, true, Order::Asc) => column.order(left, right),
                        (true, true, Order::Desc) => column.order(right, left),
                        // The one with a value comes first.
                        (has_left, has_right, _) => has_right.cmp(&has_left),
                    }
                })
                .find(|order| order.is_ne())
                .unwrap_or_else(|| a.cmp(&b))
        });
    }
    if let Some(first) = definition.first {
        rows.truncate(first as usize);
    }
    if let Some(last) = definition.last {
        rows.drain(..rows.len().saturating_sub(last as usize));
    }
    Ok(rows)
}

impl Step {
    /// The step holding `ns`, as consecutive integers; `None` past the
    /// calendar.
    fn of(self, ns: i128) -> Option<i64> {
        let ms = i64::try_from(ns.div_euclid(NS_PER_MS)).ok()?;
        let date = DateTime::from_timestamp_millis(ms)?;
        Some(match self {
            Self::Hour => ms.div_euclid(3_600_000),
            Self::Day => ms.div_euclid(86_400_000),
            // 1970 began on a Thursday.
            Self::Week => (ms.div_euclid(86_400_000) + 3).div_euclid(7),
            Self::Month => i64::from(date.year()) * 12 + i64::from(date.month0()),
        })
    }

    /// Where a step starts: milliseconds from 1970 for an hour, days for the
    /// others.
    fn start(self, step: i64) -> Option<i64> {
        Some(match self {
            Self::Hour => step * 3_600_000,
            Self::Day => step,
            Self::Week => step * 7 - 3,
            Self::Month => {
                let year = i32::try_from(step.div_euclid(12)).ok()?;
                let first = NaiveDate::from_ymd_opt(year, step.rem_euclid(12) as u32 + 1, 1)?;
                (first - NaiveDate::default()).num_days()
            }
        })
    }
}

/// The shape of a grouped result, and where each kept row falls in it.
struct Grid {
    /// The row each group first appears in.
    first_rows: Vec<u32>,
    /// The result row of each kept row.
    cell_of: Vec<u32>,
    length: usize,
    /// One row over everything, there even when no row is kept.
    whole: bool,
}

/// One row per group. With `every`, one row per step from the first step any
/// kept row falls in to the last, in each group: a step with no rows is null
/// in every aggregate, counts included, so a day nobody measured is a gap and
/// never a zero. Rows are in step order, then in the order groups first
/// appear. A row with no date falls in no step and is left out.
///
/// `every.last` drops the rows before its steps first, so a group with none in
/// them has no rows in the result. With neither `every` nor `group_by` there
/// is always one row: over no kept rows its counts are 0 and the rest is null.
fn grouped(
    table: &Table,
    mut rows: Vec<u32>,
    definition: &Definition,
    limits: Limits,
) -> Result<RecordBatch> {
    let keys = definition
        .group_by
        .iter()
        .map(|name| table.named(name))
        .collect::<Result<Vec<_>>>()?;
    let mut steps = Vec::new();
    let mut low = 0;
    let mut span = 1;
    if let Some(every) = &definition.every {
        steps = steps_of(&table.named(&every.column)?, &mut rows, every.step)?;
        let first = steps.iter().copied().min().unwrap_or_default();
        let high = steps.iter().copied().max().unwrap_or_default();
        low = every
            .last
            .map_or(first, |last| first.max(high - i64::from(last) + 1));
        if low > first {
            let mut at = steps.iter();
            rows.retain(|_| at.next().is_some_and(|&step| step >= low));
            steps.retain(|&step| step >= low);
        }
        span = high.abs_diff(low) + 1;
    }
    let whole = definition.every.is_none() && keys.is_empty();
    let (mut cell_of, first_rows) = groups_of(&keys, &rows);
    let groups = if whole { 1 } else { first_rows.len() as u64 };
    let length = groups.saturating_mul(span);
    let width = usize::from(definition.every.is_some()) + keys.len() + definition.aggregate.len();
    if length > limits.rows.into() || length.saturating_mul(width as u64) > limits.cells.into() {
        return Err(fail(
            ErrorCode::ResultTooLarge,
            format!(
                "The result has {length} rows of {width} columns, over {} rows or {} cells.",
                limits.rows, limits.cells
            ),
        ));
    }
    for (cell, step) in cell_of.iter_mut().zip(&steps) {
        // Below `length`, so inside `limits.rows`.
        *cell += (step.abs_diff(low) * groups) as u32;
    }
    let grid = Grid {
        first_rows,
        cell_of,
        length: length as usize,
        whole,
    };

    let mut fields: Vec<Field> = Vec::with_capacity(width);
    let mut columns: Vec<ArrayRef> = Vec::with_capacity(width);
    let mut add = |name: &str, column: ArrayRef| {
        if fields.iter().any(|field| field.name() == name) {
            return Err(invalid(format!("The result has two {name} columns")));
        }
        fields.push(Field::new(name, column.data_type().clone(), true));
        columns.push(column);
        Ok(())
    };
    if let Some(every) = &definition.every {
        add(&every.column, step_column(every.step, low, &grid)?)?;
    }
    let mut text = TextBudget::new(limits);
    if !keys.is_empty() {
        let one_step = grid.first_rows.iter().map(|&row| Some(row));
        let key_rows: Vec<Option<u32>> = one_step.cycle().take(grid.length).collect();
        for key in &keys {
            add(&key.name, picked(key, key_rows.clone(), &mut text)?)?;
        }
    }
    for aggregate in &definition.aggregate {
        let column = aggregate
            .column
            .as_ref()
            .map(|name| table.named(name))
            .transpose()?;
        let cells = aggregated(aggregate.function, column.as_ref(), &rows, &grid, &mut text)?;
        add(&aggregate.name, cells)?;
    }
    Ok(RecordBatch::try_new(
        Arc::new(Schema::new(fields)),
        columns,
    )?)
}

/// Each row's step, after dropping the rows with no date.
fn steps_of(dates: &Column, rows: &mut Vec<u32>, step: Step) -> Result<Vec<i64>> {
    let Cells::Fixed {
        values: Values::Time { ticks, unit },
        ..
    } = &dates.cells
    else {
        return Err(mismatch(format!(
            "{} holds {}, not dates.",
            dates.name,
            dates.holds()
        )));
    };
    rows.retain(|&row| dates.present(row as usize));
    rows.iter()
        .map(|&row| step.of(i128::from(ticks.value(row as usize)) * unit))
        .collect::<Option<_>>()
        .ok_or_else(|| mismatch(format!("{} holds a date outside the calendar.", dates.name)))
}

/// The start of each result row's step, from step `low`.
fn step_column(step: Step, low: i64, grid: &Grid) -> Result<ArrayRef> {
    let groups = grid.first_rows.len();
    let starts = (0..grid.length)
        .map(|cell| step.start(low + (cell / groups) as i64))
        .collect::<Option<Vec<i64>>>()
        .ok_or_else(|| mismatch("The result has a date outside the calendar."))?;
    Ok(match step {
        Step::Hour => Arc::new(TimestampMillisecondArray::from(starts).with_timezone("UTC")),
        // A calendar date is at most eight digits of days from 1970.
        _ => Arc::new(Date32Array::from_iter_values(
            starts.into_iter().map(|days| days as i32),
        )),
    })
}

/// Each row's group, numbered in the order groups first appear, and the row
/// each one first appears in.
fn groups_of(keys: &[Column], rows: &[u32]) -> (Vec<u32>, Vec<u32>) {
    let mut groups = vec![0; rows.len()];
    for key in keys {
        // A group so far and this key's value give the next group.
        let mut seen: HashMap<(u32, u32), u32> = HashMap::new();
        for (group, value) in groups.iter_mut().zip(value_ids(key, rows)) {
            let next = seen.len() as u32;
            *group = *seen.entry((*group, value)).or_insert(next);
        }
    }
    let mut first_rows = Vec::new();
    for (&group, &row) in groups.iter().zip(rows) {
        if group as usize == first_rows.len() {
            first_rows.push(row);
        }
    }
    (groups, first_rows)
}

/// A number for each row's value in `key`, equal where the values are. A null
/// is a value of its own; -0 is 0; every NaN is one value.
fn value_ids(key: &Column, rows: &[u32]) -> Vec<u32> {
    fn ids<T: Hash + Eq>(rows: &[u32], value: impl Fn(usize) -> Option<T>) -> Vec<u32> {
        let mut seen: HashMap<Option<T>, u32> = HashMap::new();
        rows.iter()
            .map(|&row| {
                let next = seen.len() as u32;
                *seen.entry(value(row as usize)).or_insert(next)
            })
            .collect()
    }
    let (array, values) = match &key.cells {
        Cells::Fixed { array, values } => (array, values),
        Cells::Text { ranks: Some(_), .. } => {
            return ids(rows, |row| key.present(row).then(|| key.rank(row)))
        }
        Cells::Text { .. } => return ids(rows, |row| key.text(row)),
    };
    ids(rows, |row| {
        array.is_valid(row).then(|| match values {
            Values::Float(cells) => match cells.value(row) {
                value if value.is_nan() => f64::NAN.to_bits(),
                // -0 + 0 is 0.
                value => (value + 0.0).to_bits(),
            },
            Values::Time { ticks, .. } => ticks.value(row) as u64,
            // One column's integers are all signed or all unsigned, so equal
            // bits are equal values.
            _ => values.integer(row) as u64,
        })
    })
}

struct TextBudget {
    left: u64,
    limit: u32,
}

impl TextBudget {
    fn new(limits: Limits) -> Self {
        // One Utf8 array holds no more.
        let limit = limits.text_bytes.min(i32::MAX as u32);
        Self {
            left: limit.into(),
            limit,
        }
    }

    /// The bytes in `cells`, or a refusal once the columns so far pass the
    /// limit.
    fn spend<'a>(
        &mut self,
        name: &str,
        cells: impl Iterator<Item = Option<&'a str>>,
    ) -> Result<usize> {
        let bytes: u64 = cells.flatten().map(|text| text.len() as u64).sum();
        self.left = self.left.checked_sub(bytes).ok_or_else(|| {
            fail(
                ErrorCode::ResultTooLarge,
                format!(
                    "With {name}, the result holds over {} bytes of text.",
                    self.limit
                ),
            )
        })?;
        Ok(bytes as usize)
    }
}

/// `column`'s own cells at `rows`; `None` gives a null.
fn picked(column: &Column, rows: Vec<Option<u32>>, budget: &mut TextBudget) -> Result<ArrayRef> {
    if let Cells::Fixed { array, .. } = &column.cells {
        return Ok(take(array, &UInt32Array::from(rows), None)?);
    }
    let cells = || {
        rows.iter()
            .map(|row| row.and_then(|row| column.text(row as usize)))
    };
    let bytes = budget.spend(&column.name, cells())?;
    let mut text = StringBuilder::with_capacity(rows.len(), bytes);
    text.extend(cells());
    Ok(Arc::new(text.finish()))
}

/// One aggregate over each cell of `grid`. A cell with no rows is null,
/// except that a count over the whole table is 0.
fn aggregated(
    function: Function,
    column: Option<&Column>,
    rows: &[u32],
    grid: &Grid,
    text: &mut TextBudget,
) -> Result<ArrayRef> {
    let each = || {
        let cells = grid.cell_of.iter().map(|&cell| cell as usize);
        cells.zip(rows.iter().map(|&row| row as usize))
    };
    if function == Function::Count {
        let mut counts = vec![grid.whole.then_some(0); grid.length];
        for (cell, row) in each() {
            let counted = column.is_none_or(|column| column.present(row));
            *counts[cell].get_or_insert(0) += i32::from(counted);
        }
        return Ok(Arc::new(Int32Array::from(counts)));
    }
    let Some(column) = column else {
        return Err(invalid(format!("{} needs a column", function.name())));
    };
    let used = || each().filter(|&(_, row)| column.usable(row));
    if matches!(function, Function::Min | Function::Max) {
        let better = match function {
            Function::Min => Ordering::Less,
            _ => Ordering::Greater,
        };
        let mut best: Vec<Option<u32>> = vec![None; grid.length];
        for (cell, row) in used() {
            if best[cell].is_none_or(|held| column.order(row, held as usize) == better) {
                best[cell] = Some(row as u32);
            }
        }
        return picked(column, best, text);
    }
    let values = match &column.cells {
        Cells::Fixed { values, .. } if !matches!(values, Values::Time { .. }) => values,
        _ => {
            return Err(mismatch(format!(
                "{} holds {}, so it has no {}.",
                column.name,
                column.holds(),
                function.name()
            )))
        }
    };
    let mut counts = vec![0u32; grid.length];
    for (cell, _) in used() {
        counts[cell] += 1;
    }
    if function == Function::Median {
        let numbers = used().map(|(cell, row)| (cell, values.number(row)));
        return Ok(Arc::new(medians(&counts, numbers)));
    }
    let floats = |sums: Vec<f64>| -> ArrayRef {
        let cells = sums.into_iter().zip(&counts);
        Arc::new(Float64Array::from_iter(cells.map(|(sum, &count)| {
            (count > 0).then(|| match function {
                Function::Mean => sum / f64::from(count),
                _ => sum,
            })
        })))
    };
    if matches!(values, Values::Float(_)) {
        let mut sums = vec![0f64; grid.length];
        for (cell, row) in used() {
            sums[cell] += values.number(row);
        }
        return Ok(floats(sums));
    }
    let mut sums = vec![0i128; grid.length];
    for (cell, row) in used() {
        sums[cell] += values.integer(row);
    }
    if function == Function::Mean {
        return Ok(floats(sums.into_iter().map(|sum| sum as f64).collect()));
    }
    let sums = sums
        .into_iter()
        .map(i64::try_from)
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(|_| {
            fail(
                ErrorCode::ResultTooLarge,
                format!("A sum of {} doesn't fit in a 64-bit integer.", column.name),
            )
        })?;
    let cells = sums.into_iter().zip(&counts);
    Ok(Arc::new(Int64Array::from_iter(
        cells.map(|(sum, &count)| (count > 0).then_some(sum)),
    )))
}

/// Each cell's median, given how many values each cell holds.
fn medians(counts: &[u32], values: impl Iterator<Item = (usize, f64)>) -> Float64Array {
    let mut next: Vec<usize> = Vec::with_capacity(counts.len());
    let mut total = 0;
    for &count in counts {
        next.push(total);
        total += count as usize;
    }
    let mut all = vec![0f64; total];
    for (cell, value) in values {
        all[next[cell]] = value;
        next[cell] += 1;
    }
    let mut rest = all.as_mut_slice();
    counts
        .iter()
        .map(|&count| {
            let (own, after) = std::mem::take(&mut rest).split_at_mut(count as usize);
            rest = after;
            own.sort_unstable_by(f64::total_cmp);
            let middle = own.len() / 2;
            match own.len() {
                0 => None,
                odd if odd % 2 == 1 => Some(own[middle]),
                _ => Some(f64::midpoint(own[middle - 1], own[middle])),
            }
        })
        .collect()
}

#[cfg(test)]
mod tests;
