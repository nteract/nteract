use super::*;
use arrow::array::{DictionaryArray, StringArray, TimestampMicrosecondArray};
use arrow::datatypes::Int32Type;
use arrow_select::concat::concat_batches;
use serde_json::{json, Value};

const LIMITS: Limits = Limits {
    rows: 250_000,
    cells: 1_000_000,
    text_bytes: 1 << 20,
};

fn table(columns: Vec<(&str, ArrayRef)>) -> RecordBatch {
    RecordBatch::try_from_iter_with_nullable(
        columns
            .into_iter()
            .map(|(name, column)| (name, column, true)),
    )
    .unwrap()
}

fn times(list: &[&str]) -> ArrayRef {
    let micros = list.iter().map(|at| (iso_nanos(at).unwrap() / 1000) as i64);
    Arc::new(TimestampMicrosecondArray::from_iter_values(micros).with_timezone("UTC"))
}

/// Invented runs: two models over four days, with nothing on 3 November.
fn runs() -> RecordBatch {
    table(vec![
        (
            "at",
            times(&[
                "2026-11-01T09:00:00Z",
                "2026-11-01T23:59:59Z",
                "2026-11-02T00:00:00Z",
                "2026-11-04T12:00:00Z",
                "2026-11-04T13:00:00Z",
            ]),
        ),
        (
            "model",
            Arc::new(StringArray::from(vec![
                Some("Sol"),
                Some("Luna"),
                Some("Sol"),
                Some("Sol"),
                None,
            ])),
        ),
        (
            "pass",
            Arc::new(BooleanArray::from(vec![true, false, false, true, true])),
        ),
        (
            "cost",
            Arc::new(Float64Array::from(vec![
                Some(1.5),
                Some(4.0),
                None,
                Some(f64::NAN),
                Some(2.5),
            ])),
        ),
        (
            "tokens",
            Arc::new(Int64Array::from(vec![10, 20, 30, 40, 50])),
        ),
    ])
}

fn try_over(input: &RecordBatch, definition: Value) -> Result<RecordBatch> {
    let definition = Definition::from_json(&definition.to_string())?;
    // One batch and several give the same result, copied out whole or in parts.
    let run = |parts: &[RecordBatch]| derive(&input.schema(), parts, &definition, LIMITS);
    let copied = |result: Derived, rows, bytes| {
        let parts = result.batches(rows, bytes).collect::<Result<Vec<_>>>()?;
        Ok(concat_batches(result.schema(), &parts)?)
    };
    let whole =
        run(std::slice::from_ref(input)).and_then(|result| copied(result, usize::MAX, usize::MAX));
    let middle = input.num_rows() / 2;
    let parts = [
        input.slice(0, middle),
        input.slice(middle, input.num_rows() - middle),
    ];
    let split = run(&parts).and_then(|result| copied(result, 3, 40));
    match (&whole, &split) {
        // NaN is never equal to itself, so compare what they print.
        (Ok(a), Ok(b)) => assert_eq!(format!("{a:?}"), format!("{b:?}")),
        (a, b) => assert_eq!(a.as_ref().err(), b.as_ref().err()),
    }
    whole
}

/// Each result row as JSON: dates as text, NaN as "NaN".
fn over(input: &RecordBatch, definition: Value) -> Vec<Value> {
    let result = try_over(input, definition).unwrap();
    (0..result.num_rows())
        .map(|row| {
            let cells = result.columns().iter().map(|column| cell(column, row));
            Value::Array(cells.collect())
        })
        .collect()
}

fn cell(array: &ArrayRef, row: usize) -> Value {
    if let Some(text) = str_at(array, row) {
        return json!(text);
    }
    if array.is_null(row) {
        return Value::Null;
    }
    let values = Values::of(array).unwrap().unwrap();
    match &values {
        Values::Bool(cells) => json!(cells.value(row)),
        Values::Float(cells) if cells.value(row).is_nan() => json!("NaN"),
        Values::Float(cells) => json!(cells.value(row)),
        Values::Time { ticks, unit } => {
            let ms = i128::from(ticks.value(row)) * unit / NS_PER_MS;
            let at = DateTime::from_timestamp_millis(ms as i64).unwrap();
            json!(match array.data_type() {
                DataType::Date32 => at.format("%Y-%m-%d").to_string(),
                _ => at.format("%Y-%m-%dT%H").to_string(),
            })
        }
        _ => json!(values.integer(row) as i64),
    }
}

fn tokens(definition: Value) -> Vec<i64> {
    let result = try_over(&runs(), definition).unwrap();
    let column = result.column_by_name("tokens").unwrap();
    column.as_primitive::<Int64Type>().values().to_vec()
}

fn error(input: &RecordBatch, definition: Value) -> (ErrorCode, String) {
    let error = try_over(input, definition).unwrap_err();
    (error.code, error.message)
}

#[test]
fn filters_compare_each_type_and_a_null_or_nan_passes_no_comparison() {
    for (filter, kept) in [
        (
            json!({"column": "model", "op": "eq", "value": "Sol"}),
            vec![10, 30, 40],
        ),
        (
            json!({"column": "model", "op": "ne", "value": "Sol"}),
            vec![20],
        ),
        (json!({"column": "model", "op": "null"}), vec![50]),
        (
            json!({"column": "model", "op": "in", "values": ["Luna", "Mars"]}),
            vec![20],
        ),
        (
            json!({"column": "pass", "op": "eq", "value": true}),
            vec![10, 40, 50],
        ),
        (
            json!({"column": "cost", "op": "gte", "value": 2.5}),
            vec![20, 50],
        ),
        (
            json!({"column": "cost", "op": "ne", "value": 4}),
            vec![10, 50],
        ),
        (
            json!({"column": "cost", "op": "not_null"}),
            vec![10, 20, 40, 50],
        ),
        (
            json!({"column": "tokens", "op": "gt", "value": 29.5}),
            vec![30, 40, 50],
        ),
        (
            json!({"column": "tokens", "op": "lte", "value": 1e300}),
            vec![10, 20, 30, 40, 50],
        ),
        (
            json!({"column": "tokens", "op": "lt", "value": -1e300}),
            vec![],
        ),
        (
            json!({"column": "at", "op": "lt", "value": "2026-11-02"}),
            vec![10, 20],
        ),
        (
            json!({"column": "at", "op": "gte", "value": "2026-11-04T14:30:00+02:00"}),
            vec![50],
        ),
        (
            json!({"column": "at", "op": "eq", "value": "2026-11-04T07:00-05:00"}),
            vec![40],
        ),
        (
            json!({"column": "at", "op": "gt", "value": "2026-11-04T12:00:00.001"}),
            vec![50],
        ),
    ] {
        assert_eq!(tokens(json!({"where": [filter]})), kept, "{filter}");
    }
    let both = json!({"where": [
        {"column": "model", "op": "eq", "value": "Sol"},
        {"column": "tokens", "op": "lt", "value": 40},
    ]});
    assert_eq!(tokens(both), [10, 30]);
}

#[test]
fn a_64_bit_integer_compares_to_a_float_without_rounding() {
    let past = 2f64.powi(53);
    let next = past as i128 + 1;
    assert_eq!(order_int_float(next, past), Ordering::Greater);
    assert_eq!(order_int_float(next - 1, past), Ordering::Equal);
    assert_eq!(order_int_float(2, 2.5), Ordering::Less);
    assert_eq!(order_int_float(-2, -2.5), Ordering::Greater);
    assert_eq!(order_int_float(0, -0.0), Ordering::Equal);
}

#[test]
fn sort_puts_missing_values_last_either_way_and_first_and_last_cut_one_end() {
    let cost = |order: &str| tokens(json!({"sort": [{"column": "cost", "order": order}]}));
    assert_eq!(cost("asc"), [10, 50, 20, 30, 40]);
    assert_eq!(cost("desc"), [20, 50, 10, 30, 40]);
    assert_eq!(tokens(json!({"last": 2})), [40, 50]);
    let top = json!({"sort": [{"column": "tokens", "order": "desc"}], "first": 2});
    assert_eq!(tokens(top), [50, 40]);
    assert_eq!(tokens(json!({"last": 99})), [10, 20, 30, 40, 50]);
    let two = json!({"sort": [{"column": "pass"}, {"column": "tokens", "order": "desc"}]});
    assert_eq!(tokens(two), [30, 20, 50, 40, 10]);
}

#[test]
fn kept_rows_keep_their_types_and_select_orders_the_columns() {
    let input = runs();
    let all = try_over(&input, json!({"last": 1})).unwrap();
    assert_eq!(all.schema(), input.schema());
    let picked = try_over(&input, json!({"select": ["tokens", "model"], "last": 2})).unwrap();
    let schema = picked.schema();
    let names: Vec<&str> = schema.fields().iter().map(|f| f.name().as_str()).collect();
    assert_eq!(names, ["tokens", "model"]);
    // Metadata about the input's file stays behind.
    let note = std::collections::HashMap::from([("pandas".to_string(), "{}".to_string())]);
    let field = Field::new("n", DataType::Int64, false).with_metadata(note.clone());
    let noted = Schema::new(vec![field]).with_metadata(note);
    let column: ArrayRef = Arc::new(Int64Array::from(vec![1]));
    let noted = RecordBatch::try_new(Arc::new(noted), vec![column]).unwrap();
    let plain = Schema::new(vec![Field::new("n", DataType::Int64, false)]);
    let kept = try_over(&noted, json!({})).unwrap();
    assert_eq!(kept.schema().as_ref(), &plain);
    // Two input columns of one name both come along.
    let twins = table(vec![
        ("n", Arc::new(Int64Array::from(vec![1]))),
        ("n", Arc::new(Int64Array::from(vec![2]))),
    ]);
    assert_eq!(over(&twins, json!({})), [json!([1, 2])]);
}

#[test]
fn a_step_with_no_rows_is_null_in_every_aggregate() {
    let daily = json!({
        "every": {"column": "at", "step": "day"},
        "aggregate": [
            {"fn": "count", "as": "count"},
            {"fn": "mean", "column": "pass", "as": "pass_rate"},
            {"fn": "sum", "column": "tokens", "as": "tokens"},
            {"fn": "max", "column": "cost", "as": "worst"},
            {"fn": "sum", "column": "cost", "as": "cost"},
            {"fn": "min", "column": "model", "as": "model"},
        ],
    });
    assert_eq!(
        over(&runs(), daily),
        [
            json!(["2026-11-01", 2, 0.5, 30, 4.0, 5.5, "Luna"]),
            json!(["2026-11-02", 1, 0.0, 30, null, null, "Sol"]),
            json!(["2026-11-03", null, null, null, null, null, null]),
            json!(["2026-11-04", 2, 1.0, 90, 2.5, 2.5, "Sol"]),
        ]
    );
}

#[test]
fn groups_come_in_step_order_then_first_seen_order() {
    let monthly = json!({
        "where": [{"column": "model", "op": "not_null"}],
        "every": {"column": "at", "step": "month"},
        "group_by": ["model"],
        "aggregate": [{"fn": "median", "column": "tokens", "as": "tokens"}],
    });
    assert_eq!(
        over(&runs(), monthly),
        [
            json!(["2026-11-01", "Sol", 30.0]),
            json!(["2026-11-01", "Luna", 20.0]),
        ]
    );
    let two = json!({
        "group_by": ["model", "pass"],
        "aggregate": [{"fn": "count", "as": "runs"}],
        "sort": [{"column": "runs", "order": "desc"}],
        "first": 2,
    });
    assert_eq!(
        over(&runs(), two),
        [json!(["Sol", true, 2]), json!(["Luna", false, 1])]
    );
}

#[test]
fn a_null_key_is_a_group_apart_from_any_text_and_equal_numbers_share_one() {
    let input = table(vec![
        (
            "k",
            Arc::new(StringArray::from(vec![
                Some("null"),
                None,
                Some(""),
                None,
                Some("null"),
            ])),
        ),
        (
            "x",
            Arc::new(Float64Array::from(vec![
                0.0,
                f64::NAN,
                -0.0,
                f64::from_bits(f64::NAN.to_bits() | 1),
                1.0,
            ])),
        ),
    ]);
    let count = |key: &str| {
        over(
            &input,
            json!({"group_by": [key], "aggregate": [{"fn": "count", "as": "n"}]}),
        )
    };
    assert_eq!(
        count("k"),
        [json!(["null", 2]), json!([null, 2]), json!(["", 1])]
    );
    assert_eq!(
        count("x"),
        [json!([0.0, 2]), json!(["NaN", 2]), json!([1.0, 1])]
    );
}

#[test]
fn every_last_keeps_the_latest_steps_in_every_group() {
    let latest = |last: u32, more: Value| {
        let mut definition = json!({
            "every": {"column": "at", "step": "day", "last": last},
            "group_by": ["model"],
            "aggregate": [{"fn": "count", "as": "runs"}],
        });
        for (key, value) in more.as_object().unwrap() {
            definition[key] = value.clone();
        }
        over(&runs(), definition)
    };
    // 3 November opens the window with no rows, and Luna has none in it.
    assert_eq!(
        latest(2, json!({})),
        [
            json!(["2026-11-03", "Sol", null]),
            json!(["2026-11-03", null, null]),
            json!(["2026-11-04", "Sol", 1]),
            json!(["2026-11-04", null, 1]),
        ]
    );
    assert_eq!(latest(4, json!({})).len(), 4 * 3);
    assert_eq!(latest(99, json!({})), latest(4, json!({})));
    assert_eq!(latest(u32::MAX, json!({})), latest(4, json!({})));
    let before = json!({"where": [{"column": "at", "op": "lt", "value": "2026-11-02"}]});
    assert_eq!(
        latest(1, before),
        [
            json!(["2026-11-01", "Sol", 1]),
            json!(["2026-11-01", "Luna", 1])
        ]
    );
    let ranked = json!({"sort": [{"column": "runs", "order": "desc"}], "first": 1});
    assert_eq!(latest(4, ranked), [json!(["2026-11-01", "Sol", 1])]);
}

#[test]
fn aggregate_alone_is_one_row_over_no_rows_too() {
    let overall = |value: &str| {
        over(
            &runs(),
            json!({
                "where": [{"column": "model", "op": "ne", "value": value}],
                "aggregate": [
                    {"fn": "count", "as": "runs"},
                    {"fn": "count", "column": "cost", "as": "priced"},
                    {"fn": "mean", "column": "pass", "as": "pass_rate"},
                    {"fn": "median", "column": "tokens", "as": "median"},
                    {"fn": "sum", "column": "tokens", "as": "tokens"},
                    {"fn": "max", "column": "model", "as": "model"},
                ],
            }),
        )
    };
    assert_eq!(overall("Mars"), [json!([4, 3, 0.5, 25.0, 100, "Sol"])]);
    let none = json!({
        "where": [{"column": "model", "op": "eq", "value": "Mars"}],
        "aggregate": [
            {"fn": "count", "as": "runs"},
            {"fn": "count", "column": "cost", "as": "priced"},
            {"fn": "mean", "column": "pass", "as": "pass_rate"},
            {"fn": "median", "column": "cost", "as": "median"},
            {"fn": "sum", "column": "tokens", "as": "tokens"},
            {"fn": "max", "column": "model", "as": "model"},
        ],
    });
    assert_eq!(over(&runs(), none), [json!([0, 0, null, null, null, null])]);
}

#[test]
fn no_kept_rows_is_an_empty_table_with_its_columns() {
    let none = json!([{"column": "model", "op": "eq", "value": "Mars"}]);
    let kept = try_over(&runs(), json!({"where": none, "select": ["model"]})).unwrap();
    assert_eq!((kept.num_rows(), kept.num_columns()), (0, 1));
    let daily = json!({
        "where": none,
        "every": {"column": "at", "step": "day", "last": 3},
        "group_by": ["model"],
        "aggregate": [{"fn": "count", "as": "count"}],
    });
    let daily = try_over(&runs(), daily).unwrap();
    assert_eq!((daily.num_rows(), daily.num_columns()), (0, 3));
    // A store with no batches at all.
    let schema = runs().schema();
    let count = Definition::from_json(r#"{"aggregate":[{"fn":"count","as":"n"}]}"#).unwrap();
    let empty = derive(&schema, &[], &count, LIMITS).unwrap();
    let empty = empty.batches(1, 1).next().unwrap().unwrap();
    assert_eq!(cell(empty.column(0), 0), json!(0));
}

#[test]
fn steps_start_in_utc_on_mondays_and_firsts_of_the_month_before_1970_too() {
    let starts = |step: &str, at: &[&str]| -> Vec<Value> {
        let input = table(vec![("at", times(at))]);
        let definition = json!({
            "every": {"column": "at", "step": step},
            "aggregate": [{"fn": "count", "as": "n"}],
            "where": [],
        });
        over(&input, definition)
            .into_iter()
            .map(|row| row[0].clone())
            .collect()
    };
    let old = ["1969-12-28T12:00:00Z", "1969-12-29T00:00:00Z"];
    assert_eq!(starts("week", &old), ["1969-12-22", "1969-12-29"]);
    let months = ["1969-12-31T23:59:59Z", "1970-02-01"];
    assert_eq!(
        starts("month", &months),
        ["1969-12-01", "1970-01-01", "1970-02-01"]
    );
    assert_eq!(starts("month", &["0001-02-03"]), ["0001-02-01"]);
    assert_eq!(
        starts("hour", &["1969-12-31T22:59:59Z", "1970-01-01"]),
        ["1969-12-31T22", "1969-12-31T23", "1970-01-01T00"]
    );
    // Every unit reads as the same day.
    let day = 20_758;
    for column in [
        Arc::new(Date32Array::from(vec![day])) as ArrayRef,
        Arc::new(arrow::array::Date64Array::from(vec![
            i64::from(day) * 86_400_000,
        ])),
        Arc::new(arrow::array::TimestampSecondArray::from(vec![
            i64::from(day) * 86_400,
        ])),
        Arc::new(arrow::array::TimestampNanosecondArray::from(vec![
            i64::from(day) * 86_400_000_000_000 + 1,
        ])),
    ] {
        let daily = json!({
            "every": {"column": "at", "step": "day"},
            "aggregate": [{"fn": "count", "as": "n"}],
        });
        assert_eq!(
            over(&table(vec![("at", column)]), daily),
            [json!(["2026-11-01", 1])]
        );
    }
}

#[test]
fn a_date_past_the_calendar_stops_the_result() {
    for ticks in [i64::MAX, i64::MIN] {
        for column in [
            Arc::new(TimestampMicrosecondArray::from(vec![ticks])) as ArrayRef,
            Arc::new(arrow::array::TimestampSecondArray::from(vec![ticks])),
            Arc::new(arrow::array::Date64Array::from(vec![ticks])),
        ] {
            for step in ["hour", "day", "week", "month"] {
                let definition = json!({
                    "every": {"column": "at", "step": step},
                    "aggregate": [{"fn": "count", "as": "n"}],
                });
                let (code, message) = error(&table(vec![("at", column.clone())]), definition);
                assert_eq!(code, ErrorCode::TypeMismatch);
                assert!(message.contains("outside the calendar"), "{message}");
            }
        }
    }
}

#[test]
fn integer_sums_are_exact_and_one_that_overflows_is_refused() {
    let sum = json!({"aggregate": [{"fn": "sum", "column": "n", "as": "n"}]});
    let input = |values: Vec<i64>| table(vec![("n", Arc::new(Int64Array::from(values)))]);
    let big = 1i64 << 62;
    assert_eq!(over(&input(vec![big, 1]), sum.clone()), [json!([big + 1])]);
    assert_eq!(
        error(&input(vec![big, big]), sum.clone()).0,
        ErrorCode::ResultTooLarge
    );
    // Past i64 on the way, and back inside it at the end.
    assert_eq!(
        over(&input(vec![i64::MAX, 1, -1]), sum.clone()),
        [json!([i64::MAX])]
    );
    let unsigned = table(vec![("n", Arc::new(UInt64Array::from(vec![u64::MAX])))]);
    assert_eq!(error(&unsigned, sum).0, ErrorCode::ResultTooLarge);
}

#[test]
fn a_median_between_huge_values_stays_finite() {
    let huge = table(vec![("n", Arc::new(Float64Array::from(vec![f64::MAX; 2])))]);
    let median = json!({"aggregate": [{"fn": "median", "column": "n", "as": "n"}]});
    assert_eq!(over(&huge, median), [json!([f64::MAX])]);
}

#[test]
fn every_text_layout_reads_the_same_and_comes_out_plain() {
    let words = [Some("naïve"), None, Some(""), Some("日本"), Some("naïve")];
    let plain = StringArray::from(words.to_vec());
    let dictionary: DictionaryArray<Int32Type> = words.into_iter().collect();
    let layouts: Vec<ArrayRef> = vec![
        Arc::new(plain.clone()),
        cast(&plain, &DataType::LargeUtf8).unwrap(),
        cast(&plain, &DataType::Utf8View).unwrap(),
        Arc::new(dictionary),
    ];
    for column in layouts {
        let input = table(vec![("w", column.clone())]);
        let grouped = json!({
            "group_by": ["w"],
            "aggregate": [{"fn": "count", "as": "n"}, {"fn": "max", "column": "w", "as": "max"}],
            "sort": [{"column": "w"}],
        });
        let result = try_over(&input, grouped.clone()).unwrap();
        assert_eq!(result.column(0).data_type(), &DataType::Utf8);
        assert_eq!(
            over(&input, grouped),
            [
                json!(["", 1, ""]),
                json!(["naïve", 2, "naïve"]),
                json!(["日本", 1, "日本"]),
                json!([null, 1, null]),
            ],
            "{:?}",
            column.data_type()
        );
        let kept = try_over(
            &input,
            json!({"where": [{"column": "w", "op": "not_null"}]}),
        )
        .unwrap();
        assert_eq!(kept.num_rows(), 4);
        assert_eq!(kept.column(0).data_type(), &DataType::Utf8);
        assert_eq!(cell(kept.column(0), 2), json!("日本"));
    }
}

#[test]
fn a_large_result_is_refused_before_it_is_built() {
    let input = table(vec![
        ("at", times(&["1900-01-01", "2026-11-01"])),
        (
            "k",
            Arc::new(StringArray::from(vec!["a".repeat(1000), "b".to_string()])),
        ),
    ]);
    let hourly = |every: Value| json!({"every": every, "aggregate": [{"fn": "count", "as": "n"}]});
    let (code, message) = error(&input, hourly(json!({"column": "at", "step": "hour"})));
    assert_eq!(code, ErrorCode::ResultTooLarge);
    assert!(message.contains("1000000 cells"), "{message}");
    // One old row can't push a short window over the limit.
    let day = hourly(json!({"column": "at", "step": "hour", "last": 24}));
    assert_eq!(over(&input, day).len(), 24);
    // A long key repeats in every step.
    let keyed = json!({
        "every": {"column": "at", "step": "week"},
        "group_by": ["k"],
        "aggregate": [{"fn": "count", "as": "n"}],
    });
    let (code, message) = error(&input, keyed);
    assert_eq!(code, ErrorCode::ResultTooLarge);
    assert!(message.contains("1048576 bytes of text"), "{message}");
}

#[test]
fn a_definition_the_input_cant_satisfy_names_the_column() {
    let price: ArrayRef = Arc::new(arrow::array::Decimal128Array::from(vec![1; 5]));
    let runs = runs();
    let schema = runs.schema();
    let names = schema.fields().iter().map(|f| f.name().as_str());
    let mut columns: Vec<_> = names.zip(runs.columns().iter().cloned()).collect();
    columns.push(("price", price));
    let input = table(columns);
    let mean = |column: &str| {
        json!({
            "every": {"column": "at", "step": "day"},
            "aggregate": [{"fn": "mean", "column": column, "as": "m"}],
        })
    };
    let count = json!([{"fn": "count", "as": "n"}]);
    use ErrorCode::*;
    for (definition, code, message) in [
        (
            json!({"select": ["rate"]}),
            MissingColumn,
            "no rate column. It has at, model, pass, cost, tokens, price.",
        ),
        (mean("rate"), MissingColumn, "no rate column"),
        (
            mean("model"),
            TypeMismatch,
            "model holds text, so it has no mean.",
        ),
        (
            mean("at"),
            TypeMismatch,
            "at holds dates, so it has no mean.",
        ),
        (
            mean("price"),
            TypeMismatch,
            "price is Decimal128(38, 10), which can't",
        ),
        (
            json!({"every": {"column": "model", "step": "day"}, "aggregate": count}),
            TypeMismatch,
            "model holds text, not dates.",
        ),
        (
            json!({"where": [{"column": "cost", "op": "eq", "value": "4"}]}),
            TypeMismatch,
            r#"cost holds numbers, not "4"."#,
        ),
        (
            json!({"where": [{"column": "at", "op": "gt", "value": "2026-02-30"}]}),
            TypeMismatch,
            "at holds dates. Compare it to an ISO date",
        ),
        (
            json!({"sql": "select 1"}),
            InvalidDefinition,
            "unknown field `sql`",
        ),
        (
            json!({"group_by": ["model"]}),
            InvalidDefinition,
            "need aggregate",
        ),
        (
            json!({"aggregate": count, "select": ["n"]}),
            InvalidDefinition,
            "select goes without aggregate",
        ),
        (
            json!({"aggregate": [{"fn": "sum", "as": "n"}]}),
            InvalidDefinition,
            "sum needs a column",
        ),
        (
            json!({"group_by": ["n"], "aggregate": count}),
            MissingColumn,
            "no n column",
        ),
        (
            json!({"group_by": ["model"], "aggregate": [{"fn": "count", "as": "model"}]}),
            InvalidDefinition,
            "two model columns",
        ),
        (
            json!({"where": [{"column": "cost", "op": "eq"}]}),
            InvalidDefinition,
            "needs a value",
        ),
        (
            json!({"where": [{"column": "cost", "op": "in"}]}),
            InvalidDefinition,
            "in needs values",
        ),
    ] {
        let (got, text) = error(&input, definition.clone());
        assert_eq!(got, code, "{definition}: {text}");
        assert!(text.contains(message), "{definition}: {text}");
    }
}

#[test]
fn dates_in_filters_are_whole_iso_text() {
    for (text, ms) in [
        ("1970-01-02", Some(86_400_000)),
        ("1970-01-01T01:00", Some(3_600_000)),
        ("1970-01-01T01:00Z", Some(3_600_000)),
        ("1970-01-01T01:00:00.25-01:30", Some(9_000_250)),
        ("1969-12-31T23:59:59.999", Some(-1)),
        ("0001-01-01", Some(-62_135_596_800_000)),
        ("2026-02-30", None),
        ("2026-2-3", None),
        ("1-2-26", None),
        ("2026-11-01 09:00", None),
        ("2026-11-01T", None),
        ("2026-11-01Tnoon", None),
        ("2026-11-01T09:00+2", None),
        ("2026-11-01T09:00é", None),
        ("yesterday", None),
        ("", None),
    ] {
        assert_eq!(
            iso_nanos(text).map(|ns| ns.div_euclid(NS_PER_MS)),
            ms,
            "{text}"
        );
    }
}

#[test]
fn a_result_is_copied_out_in_parts_that_hold_about_the_bytes_asked_for() {
    let texts = [5, 5, 5, 50, 0, 0, 0, 0].map(|length| "x".repeat(length));
    let input = table(vec![
        ("t", Arc::new(StringArray::from(texts.to_vec()))),
        ("n", Arc::new(Int64Array::from_iter_values(0..8))),
    ]);
    let schema = input.schema();
    let result = derive(&schema, &[input], &Definition::default(), LIMITS).unwrap();
    let sizes = |rows, bytes| -> Vec<usize> {
        let parts = result.batches(rows, bytes);
        parts.map(|part| part.unwrap().num_rows()).collect()
    };
    assert_eq!(sizes(100, 1 << 20), [8]);
    assert_eq!(sizes(3, 1 << 20), [3, 3, 2]);
    // Every row holds 8 bytes and its text.
    assert_eq!(sizes(100, 26), [2, 2, 4]);
    // Nothing is too small to make progress.
    assert_eq!(sizes(0, 0), [1; 8]);
}

#[test]
fn a_dictionary_is_spelled_out_within_the_text_limit_and_nested_ones_are_refused() {
    let long = "x".repeat(1000);
    let labels: DictionaryArray<Int32Type> = vec![long.as_str(); 2000].into_iter().collect();
    let input = table(vec![("w", Arc::new(labels))]);
    let (code, message) = error(&input, json!({}));
    assert_eq!(code, ErrorCode::ResultTooLarge);
    assert!(message.contains("1048576 bytes of text"), "{message}");
    assert_eq!(over(&input, json!({"first": 3})).len(), 3);

    let numbers: DictionaryArray<Int32Type> = DictionaryArray::new(
        Int32Array::from(vec![0, 1, 0]),
        Arc::new(Int64Array::from(vec![7, 8])),
    );
    let numbers: ArrayRef = Arc::new(numbers);
    let words: DictionaryArray<Int32Type> = vec!["a", "b", "a"].into_iter().collect();
    let nested = arrow::array::StructArray::from(vec![(
        Arc::new(Field::new("w", words.data_type().clone(), true)),
        Arc::new(words) as ArrayRef,
    )]);
    let input = table(vec![("n", numbers), ("s", Arc::new(nested))]);
    let kept = try_over(&input, json!({"select": ["n"], "last": 2})).unwrap();
    let plain = cast(kept.column(0), &DataType::Int64).unwrap();
    assert_eq!(plain.as_primitive::<Int64Type>().values(), &[8, 7]);
    let (code, message) = error(&input, json!({}));
    assert_eq!(code, ErrorCode::TypeMismatch);
    assert!(message.contains("can't be copied. Select"), "{message}");
}

#[test]
fn dictionaries_that_differ_between_batches_order_and_group_as_one_column() {
    let part = |words: &[Option<&str>]| {
        let labels: DictionaryArray<Int32Type> = words.iter().copied().collect();
        table(vec![("w", Arc::new(labels))])
    };
    let parts = [
        part(&[Some("b"), None, Some("c")]),
        part(&[Some("a"), Some("c"), Some("b")]),
    ];
    let texts = |definition: Value| -> Vec<Value> {
        let definition = Definition::from_json(&definition.to_string()).unwrap();
        let result = derive(&parts[0].schema(), &parts, &definition, LIMITS).unwrap();
        let batch = result.batches(100, 1 << 20).next().unwrap().unwrap();
        (0..batch.num_rows())
            .map(|row| cell(batch.column(0), row))
            .collect()
    };
    let sorted = json!({"sort": [{"column": "w", "order": "desc"}]});
    assert_eq!(
        texts(sorted),
        [
            json!("c"),
            json!("c"),
            json!("b"),
            json!("b"),
            json!("a"),
            json!(null)
        ]
    );
    let grouped = json!({"group_by": ["w"], "aggregate": [{"fn": "count", "as": "n"}]});
    assert_eq!(
        texts(grouped),
        [json!("b"), json!(null), json!("c"), json!("a")]
    );
    let least = json!({"aggregate": [{"fn": "min", "column": "w", "as": "least"}]});
    assert_eq!(texts(least), [json!("a")]);
}
