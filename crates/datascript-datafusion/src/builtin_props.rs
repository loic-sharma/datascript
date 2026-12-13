//! Property tests for the DataFusion built-ins that [`crate::lower::BUILTINS`] lowers to
//! (D-094). Each built-in runs in a real DataFusion query on random input and must agree with
//! the Rust standard library behaviour that our own kernels had, value for value (bit for bit
//! for reals, so `NaN` and `-0.0` count). `tests/cases/functions/builtins/` pins hand-picked
//! edge cases end to end; these cover inputs nobody thought of.

use std::sync::Arc;

use datafusion::arrow::array::{Array, ArrayRef, AsArray, Float64Array, RecordBatch, StringArray};
use datafusion::arrow::datatypes::{DataType, Float64Type, Int64Type};
use datafusion::functions::expr_fn::{
    ceil, character_length, contains, ends_with, exp, floor, lower, upper,
};
use datafusion::logical_expr::cast;
use datafusion::prelude::{Expr, SessionContext, col, lit};
use proptest::prelude::*;

/// Runs `exprs` over a one-batch table and returns one array per expression.
fn eval(batch: RecordBatch, exprs: Vec<Expr>) -> Vec<ArrayRef> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap();
    runtime.block_on(async {
        let ctx = SessionContext::new();
        let frame = ctx.read_batch(batch).unwrap().select(exprs).unwrap();
        let batches = frame.collect().await.unwrap();
        let batch =
            datafusion::arrow::compute::concat_batches(&batches[0].schema(), &batches).unwrap();
        batch.columns().to_vec()
    })
}

fn strings(values: &[Option<String>]) -> RecordBatch {
    let a: ArrayRef = Arc::new(StringArray::from(values.to_vec()));
    let b: ArrayRef = Arc::new(StringArray::from(
        values.iter().rev().cloned().collect::<Vec<_>>(),
    ));
    RecordBatch::try_from_iter([("a", a), ("b", b)]).unwrap()
}

fn text(array: &ArrayRef) -> Vec<Option<String>> {
    let array = datafusion::arrow::compute::cast(array, &DataType::Utf8).unwrap();
    array
        .as_string::<i32>()
        .iter()
        .map(|v| v.map(str::to_string))
        .collect()
}

fn bools(array: &ArrayRef) -> Vec<Option<bool>> {
    array.as_boolean().iter().collect()
}

/// Strings mixing ASCII, case-sensitive scripts (Greek final sigma, German ß, Turkish dotted
/// İ), combining marks, emoji and arbitrary characters, plus nulls and empty strings.
fn a_string() -> impl Strategy<Value = Option<String>> {
    let piece = prop_oneof![
        Just("Σ".to_string()),
        Just("ς".to_string()),
        Just("ß".to_string()),
        Just("İ".to_string()),
        Just("e\u{301}".to_string()),
        Just("😀".to_string()),
        Just(" ".to_string()),
        "[a-zA-Z]{1,3}",
        any::<char>().prop_map(String::from),
    ];
    prop_oneof![
        1 => Just(None),
        1 => Just(Some(String::new())),
        8 => prop::collection::vec(piece, 0..6).prop_map(|p| Some(p.concat())),
    ]
}

fn a_real() -> impl Strategy<Value = Option<f64>> {
    prop_oneof![
        1 => Just(None),
        1 => prop_oneof![
            Just(f64::NAN),
            Just(f64::INFINITY),
            Just(f64::NEG_INFINITY),
            Just(0.0),
            Just(-0.0),
            Just(f64::MIN_POSITIVE),
            Just(f64::MAX),
            Just(f64::MIN),
        ].prop_map(Some),
        6 => any::<f64>().prop_map(Some),
    ]
}

/// Bit patterns, with every `NaN` the same (DataFusion and `std` may pick different payloads).
fn bits(v: Option<f64>) -> Option<u64> {
    v.map(|x| {
        if x.is_nan() {
            f64::NAN.to_bits()
        } else {
            x.to_bits()
        }
    })
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(64))]

    #[test]
    fn string_builtins_match_std(values in prop::collection::vec(a_string(), 1..40)) {
        let batch = strings(&values);
        let a: Vec<Option<String>> = values.clone();
        let b: Vec<Option<String>> = values.iter().rev().cloned().collect();
        let out = eval(batch, vec![
            lower(col("a")),
            upper(col("a")),
            cast(character_length(col("a")), DataType::Int64),
            contains(col("a"), col("b")),
            ends_with(col("a"), col("b")),
            contains(lower(col("a")), lower(col("b"))),
            ends_with(lower(col("a")), lower(col("b"))),
        ]);
        let lowered: Vec<_> = a.iter().map(|s| s.as_deref().map(str::to_lowercase)).collect();
        let uppered: Vec<_> = a.iter().map(|s| s.as_deref().map(str::to_uppercase)).collect();
        prop_assert_eq!(text(&out[0]), lowered);
        prop_assert_eq!(text(&out[1]), uppered);
        let lengths: Vec<Option<i64>> = out[2].as_primitive::<Int64Type>().iter().collect();
        let expected: Vec<_> = a.iter().map(|s| s.as_deref().map(|s| s.chars().count() as i64)).collect();
        prop_assert_eq!(lengths, expected);
        let test = |f: fn(&str, &str) -> bool, fold: bool| -> Vec<Option<bool>> {
            a.iter().zip(&b).map(|(x, y)| match (x, y) {
                (Some(x), Some(y)) if fold => Some(f(&x.to_lowercase(), &y.to_lowercase())),
                (Some(x), Some(y)) => Some(f(x, y)),
                _ => None,
            }).collect()
        };
        prop_assert_eq!(bools(&out[3]), test(|x, y| x.contains(y), false));
        prop_assert_eq!(bools(&out[4]), test(|x, y| x.ends_with(y), false));
        prop_assert_eq!(bools(&out[5]), test(|x, y| x.contains(y), true));
        prop_assert_eq!(bools(&out[6]), test(|x, y| x.ends_with(y), true));
    }

    /// Against a literal, DataFusion may rewrite a call while planning (`simplify`): the
    /// results must still be the kernels'. Needles include `LIKE` and regex metacharacters.
    #[test]
    fn string_builtins_against_a_literal_match_std(
        values in prop::collection::vec(a_string(), 1..40),
        needle in prop_oneof![
            a_string().prop_map(|s| s.unwrap_or_default()),
            "[_%\\\\.*a-cA-C]{0,4}",
        ],
    ) {
        let batch = strings(&values);
        let out = eval(batch, vec![
            contains(col("a"), lit(needle.clone())),
            ends_with(col("a"), lit(needle.clone())),
            contains(lower(col("a")), lower(lit(needle.clone()))),
            ends_with(lower(col("a")), lower(lit(needle.clone()))),
        ]);
        let test = |f: fn(&str, &str) -> bool, fold: bool| -> Vec<Option<bool>> {
            values.iter().map(|x| x.as_deref().map(|x| if fold {
                f(&x.to_lowercase(), &needle.to_lowercase())
            } else {
                f(x, &needle)
            })).collect()
        };
        prop_assert_eq!(bools(&out[0]), test(|x, y| x.contains(y), false));
        prop_assert_eq!(bools(&out[1]), test(|x, y| x.ends_with(y), false));
        prop_assert_eq!(bools(&out[2]), test(|x, y| x.contains(y), true));
        prop_assert_eq!(bools(&out[3]), test(|x, y| x.ends_with(y), true));
    }

    #[test]
    fn real_builtins_match_std(values in prop::collection::vec(a_real(), 1..40)) {
        let x: ArrayRef = Arc::new(Float64Array::from(values.clone()));
        let batch = RecordBatch::try_from_iter([("x", x)]).unwrap();
        let out = eval(batch, vec![floor(col("x")), ceil(col("x")), exp(col("x"))]);
        let fns: [fn(f64) -> f64; 3] = [f64::floor, f64::ceil, f64::exp];
        for (array, f) in out.iter().zip(fns) {
            prop_assert_eq!(array.data_type(), &DataType::Float64);
            let got: Vec<Option<u64>> =
                array.as_primitive::<Float64Type>().iter().map(bits).collect();
            let want: Vec<Option<u64>> = values.iter().map(|v| bits(v.map(f))).collect();
            prop_assert_eq!(got, want);
        }
    }
}
