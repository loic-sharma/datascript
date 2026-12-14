#![cfg(target_arch = "wasm32")]

use std::cell::RefCell;
use std::io::Cursor;
use std::path::PathBuf;
use std::rc::Rc;

use arrow_array::{
    Array, BooleanArray, DurationMicrosecondArray, Float64Array, Int64Array, StringArray,
    TimestampMicrosecondArray,
};
use arrow_ipc::reader::StreamReader;
use arrow_schema::{DataType, SchemaRef};
use datascript_diagnostics::codes::DS3008;
use datascript_diagnostics::{FileId, JsonReport, Severity, SourceFile};
use datascript_engine::ExecContext;
use datascript_wasm_engine::{WasmEngine, set_panic_handler, simulate_panic_for_test};
use js_sys::{Error as JsError, Function};
use wasm_bindgen::closure::Closure;
use wasm_bindgen::{JsCast, JsValue};
use wasm_bindgen_test::*;

wasm_bindgen_test_configure!(run_in_browser);

const ORDERS_CSV: &[u8] = include_bytes!("../../../tests/data/orders.csv");
const ORDERS_PARQUET: &[u8] = include_bytes!("../../../tests/data/orders.parquet");
const CUSTOMERS_CSV: &[u8] = include_bytes!("../../../tests/data/customers.csv");
const ARRAY_JSON: &[u8] = include_bytes!("../../../tests/data/json/array.json");
const DYNAMIC_CASES_NDJSON: &[u8] = include_bytes!("../../../tests/data/json/dynamic_cases.ndjson");
const HEADER_ONLY_CSV: &[u8] = include_bytes!("../../../tests/data/edge/header_only.csv");
const NOT_PARQUET: &[u8] = include_bytes!("../../../tests/data/bad/not_parquet.parquet");
const EVENTS_01: &[u8] = include_bytes!("../../../tests/data/events/2024-01.ndjson");
const EVENTS_02: &[u8] = include_bytes!("../../../tests/data/events/2024-02.ndjson");
const EVENTS_03: &[u8] = include_bytes!("../../../tests/data/events/2024-03.ndjson");
const ORDERS_CSV_GZ: &[u8] = include_bytes!("../../../tests/data/compressed/orders.csv.gz");
const EVENTS_NDJSON_GZ: &[u8] = include_bytes!("../../../tests/data/compressed/events.ndjson.gz");
const ORDERS_TSV_ZST: &[u8] = include_bytes!("../../../tests/data/compressed/orders.tsv.zst");

// `"id,amount\n1,10.5\n2,20.25\n"` compressed with bzip2 and xz.
const SAMPLE_CSV_BZ2: &[u8] = &[
    66, 90, 104, 57, 49, 65, 89, 38, 83, 89, 248, 80, 87, 168, 0, 0, 9, 217, 128, 0, 16, 0, 5, 114,
    0, 36, 35, 134, 0, 32, 0, 49, 76, 0, 0, 212, 201, 166, 210, 105, 137, 100, 57, 236, 5, 219,
    148, 72, 12, 178, 211, 149, 121, 241, 119, 36, 83, 133, 9, 15, 133, 5, 122, 128,
];
const SAMPLE_CSV_XZ: &[u8] = &[
    253, 55, 122, 88, 90, 0, 0, 4, 230, 214, 180, 70, 2, 0, 33, 1, 22, 0, 0, 0, 116, 47, 229, 163,
    1, 0, 24, 105, 100, 44, 97, 109, 111, 117, 110, 116, 10, 49, 44, 49, 48, 46, 53, 10, 50, 44,
    50, 48, 46, 50, 53, 10, 0, 0, 0, 0, 127, 31, 72, 101, 193, 115, 190, 16, 0, 1, 49, 25, 89, 26,
    176, 130, 31, 182, 243, 125, 1, 0, 0, 0, 0, 4, 89, 90,
];

fn decode_ipc(bytes: &[u8]) -> (SchemaRef, Vec<arrow_array::RecordBatch>) {
    let reader = StreamReader::try_new(Cursor::new(bytes), None).expect("valid Arrow IPC stream");
    let schema = reader.schema();
    let batches = reader
        .collect::<Result<Vec<_>, _>>()
        .expect("readable Arrow IPC batches");
    (schema, batches)
}

fn decode_ipc_batches(bytes: &[u8]) -> Vec<arrow_array::RecordBatch> {
    decode_ipc(bytes).1
}

fn single_i64(bytes: &[u8], col: usize) -> i64 {
    let batches = decode_ipc_batches(bytes);
    assert_eq!(batches.len(), 1);
    batches[0]
        .column(col)
        .as_any()
        .downcast_ref::<Int64Array>()
        .expect("Int64Array")
        .value(0)
}

fn single_f64(bytes: &[u8], col: usize) -> f64 {
    let batches = decode_ipc_batches(bytes);
    assert_eq!(batches.len(), 1);
    batches[0]
        .column(col)
        .as_any()
        .downcast_ref::<Float64Array>()
        .expect("Float64Array")
        .value(0)
}

fn single_timestamp_us(bytes: &[u8], col: usize) -> i64 {
    let batches = decode_ipc_batches(bytes);
    assert_eq!(batches.len(), 1);
    batches[0]
        .column(col)
        .as_any()
        .downcast_ref::<TimestampMicrosecondArray>()
        .expect("TimestampMicrosecondArray")
        .value(0)
}

fn assert_js_error(val: JsValue, context: &str) {
    assert!(
        val.is_instance_of::<JsError>(),
        "expected js_sys::Error for {context}, got {val:?}"
    );
    let err: JsError = val.unchecked_into();
    assert!(
        !String::from(err.message()).is_empty(),
        "expected non-empty error message for {context}"
    );
}

#[wasm_bindgen_test]
async fn js_facing_results_and_ipc_getters_match_raw_bytes_and_decode() {
    let engine = WasmEngine::new();
    engine.register_file("data/orders.csv", ORDERS_CSV).unwrap();

    let out = engine
        .run(
            "from 'data/orders.csv' | summarize n = count(), total = sum(amount) | render card",
            0.0,
            None,
        )
        .await
        .expect("run succeeds");
    let report: JsonReport = serde_json::from_str(&out.diagnostics()).unwrap();
    assert_eq!(report.version, 1);
    assert!(report.diagnostics.is_empty(), "{:?}", report.diagnostics);

    // Call the JS-facing `#[wasm_bindgen(getter)]` methods `out.results()` and `res.ipc()`.
    let js_results = out.results();
    assert_eq!(js_results.len(), 1);
    assert_eq!(js_results.len(), out.query_results().len());

    let res = &js_results[0];
    let uint8 = res.ipc();
    let ipc_from_js = uint8.to_vec();
    assert_eq!(uint8.length() as usize, res.ipc_bytes().len());
    assert_eq!(ipc_from_js, res.ipc_bytes());
    assert!(!res.truncated());
    let render_json = res.render().expect("RenderSpec JSON");
    let render_val: serde_json::Value = serde_json::from_str(&render_json).unwrap();
    assert_eq!(render_val["kind"], "card");

    let (schema, batches) = decode_ipc(&ipc_from_js);
    assert_eq!(schema.fields().len(), 2);
    assert_eq!(schema.field(0).name(), "n");
    assert_eq!(schema.field(1).name(), "total");
    assert_eq!(batches.len(), 1);
    assert!(
        batches[0]
            .column(0)
            .as_any()
            .downcast_ref::<Int64Array>()
            .unwrap()
            .value(0)
            > 0
    );
}

#[wasm_bindgen_test]
async fn queries_over_csv_parquet_json_ndjson_and_globs() {
    let engine = WasmEngine::new();
    engine.register_file("data/orders.csv", ORDERS_CSV).unwrap();
    engine
        .register_file("data/orders.parquet", ORDERS_PARQUET)
        .unwrap();
    engine.register_file("json/array.json", ARRAY_JSON).unwrap();
    engine
        .register_file("events/2024-01.ndjson", EVENTS_01)
        .unwrap();
    engine
        .register_file("events/2024-02.ndjson", EVENTS_02)
        .unwrap();
    engine
        .register_file("events/2024-03.ndjson", EVENTS_03)
        .unwrap();

    assert_eq!(
        engine.list_files(),
        vec![
            "data/orders.csv",
            "data/orders.parquet",
            "events/2024-01.ndjson",
            "events/2024-02.ndjson",
            "events/2024-03.ndjson",
            "json/array.json",
        ]
    );

    // 1. CSV vs Parquet totals match, and relative `../data/...` resolves against `base_dir`.
    let csv_out = engine
        .run(
            "from '../data/orders.csv' | summarize n = count(), total = sum(amount)",
            0.0,
            Some("notebooks".into()),
        )
        .await
        .expect("csv run");
    let csv_report: JsonReport = serde_json::from_str(&csv_out.diagnostics()).unwrap();
    assert!(csv_report.diagnostics.is_empty(), "{:?}", csv_report);
    let csv_results = csv_out.results();
    assert_eq!(csv_results.len(), 1);
    let csv_res = &csv_results[0];
    assert!(!csv_res.truncated());
    assert_eq!(csv_res.render(), None);
    let csv_ipc = csv_res.ipc().to_vec();
    let csv_rows = single_i64(&csv_ipc, 0);
    let csv_total = single_f64(&csv_ipc, 1);
    assert!(csv_rows > 0);

    let pq_out = engine
        .run(
            "from 'data/orders.parquet' | summarize n = count(), total = sum(amount)",
            0.0,
            None,
        )
        .await
        .expect("parquet run");
    let pq_report: JsonReport = serde_json::from_str(&pq_out.diagnostics()).unwrap();
    assert!(pq_report.diagnostics.is_empty(), "{:?}", pq_report);
    let pq_ipc = pq_out.results()[0].ipc().to_vec();
    assert_eq!(single_i64(&pq_ipc, 0), csv_rows);
    assert!((single_f64(&pq_ipc, 1) - csv_total).abs() < 1e-6);

    // 2. JSON array.
    let json_out = engine
        .run("from 'json/array.json' | count", 0.0, None)
        .await
        .expect("json array run");
    let json_report: JsonReport = serde_json::from_str(&json_out.diagnostics()).unwrap();
    assert!(json_report.diagnostics.is_empty(), "{:?}", json_report);
    assert!(single_i64(&json_out.results()[0].ipc().to_vec(), 0) > 0);

    // 3. Single NDJSON + glob over all 3 NDJSON files.
    let one_ndjson = engine
        .run("from 'events/2024-01.ndjson' | count", 0.0, None)
        .await
        .expect("single ndjson");
    let one_count = single_i64(&one_ndjson.results()[0].ipc().to_vec(), 0);

    let glob_ndjson = engine
        .run("from 'events/*.ndjson' | count", 0.0, None)
        .await
        .expect("glob ndjson");
    let glob_report: JsonReport = serde_json::from_str(&glob_ndjson.diagnostics()).unwrap();
    assert!(glob_report.diagnostics.is_empty(), "{:?}", glob_report);
    let glob_count = single_i64(&glob_ndjson.results()[0].ipc().to_vec(), 0);
    assert!(glob_count > one_count);

    // 4. `render` produces camelCase RenderSpec JSON.
    let render_out = engine
        .run(
            "from 'data/orders.csv' | summarize rev = sum(amount) by customer_id | render columnchart",
            0.0,
            None,
        )
        .await
        .expect("render run");
    let render_json = render_out.results()[0]
        .render()
        .expect("expected RenderSpec JSON");
    let render_val: serde_json::Value = serde_json::from_str(&render_json).unwrap();
    assert_eq!(render_val["kind"], "columnchart");

    // 5. `now()` / `ago()` honor injected `now_micros` (2024-06-01T00:00:00Z = 1_717_200_000_000_000 µs).
    let now_us = 1_717_200_000_000_000.0_f64;
    let now_out = engine
        .run(
            "from 'data/orders.csv' | where timestamp <= now() and timestamp >= ago(365d) | count",
            now_us,
            None,
        )
        .await
        .expect("now() run");
    let now_rep: JsonReport = serde_json::from_str(&now_out.diagnostics()).unwrap();
    assert!(now_rep.diagnostics.is_empty(), "{:?}", now_rep);
    assert_eq!(
        single_i64(&now_out.results()[0].ipc().to_vec(), 0),
        csv_rows
    );
}

#[wasm_bindgen_test]
async fn runtime_errors_compile_errors_and_empty_input() {
    let engine = WasmEngine::new();
    engine
        .register_file("nums.csv", b"a,zero,big\n10,0,9223372036854775807\n")
        .unwrap();
    engine
        .register_file("bad_late.csv", b"n\n1\noops\n")
        .unwrap();
    engine
        .register_file("bad_shape.csv", b"a,b\n1,2\n\"unterminated")
        .unwrap();
    engine.register_file("bad.parquet", NOT_PARQUET).unwrap();
    engine
        .register_file("bad.csv.gz", b"not a valid gzip stream")
        .unwrap();

    // 1. DS4003: integer division by zero.
    let div0 = engine
        .run("from 'nums.csv' | extend bad = a / zero", 0.0, None)
        .await
        .expect("run resolves with diagnostic");
    let div0_rep: JsonReport = serde_json::from_str(&div0.diagnostics()).unwrap();
    assert_eq!(div0_rep.diagnostics.len(), 1, "{:?}", div0_rep);
    assert_eq!(div0_rep.diagnostics[0].code, "DS4003");
    assert!(div0_rep.diagnostics[0].primary.is_some());
    assert!(div0.results().is_empty());

    // 2. DS4003: checked integer overflow.
    let ovf = engine
        .run("from 'nums.csv' | extend bad = big + 1", 0.0, None)
        .await
        .expect("run resolves with diagnostic");
    let ovf_rep: JsonReport = serde_json::from_str(&ovf.diagnostics()).unwrap();
    assert_eq!(ovf_rep.diagnostics.len(), 1, "{:?}", ovf_rep);
    assert_eq!(ovf_rep.diagnostics[0].code, "DS4003");
    assert!(ovf_rep.diagnostics[0].primary.is_some());
    assert!(ovf.results().is_empty());

    // 3. DS3008: corrupt CSV (runtime type mismatch past infer_rows + malformed CSV quoting).
    for query in [
        "from read_csv('bad_late.csv', infer_rows = 1) | summarize s = sum(n)",
        "from 'bad_shape.csv'",
    ] {
        let out = engine.run(query, 0.0, None).await.expect("corrupt csv run");
        let rep: JsonReport = serde_json::from_str(&out.diagnostics()).unwrap();
        assert_eq!(rep.diagnostics.len(), 1, "query={query}: {rep:?}");
        assert_eq!(rep.diagnostics[0].code, "DS3008", "query={query}: {rep:?}");
        assert!(out.results().is_empty(), "query={query}");
    }

    // 4. DS3008: corrupt Parquet.
    let bad_pq = engine
        .run("from 'bad.parquet'", 0.0, None)
        .await
        .expect("corrupt parquet run");
    let bad_pq_rep: JsonReport = serde_json::from_str(&bad_pq.diagnostics()).unwrap();
    assert_eq!(bad_pq_rep.diagnostics.len(), 1, "{:?}", bad_pq_rep);
    assert_eq!(bad_pq_rep.diagnostics[0].code, "DS3008");
    assert!(bad_pq.results().is_empty());

    // 5. DS3008: corrupt gzip.
    let bad_gz = engine
        .run("from 'bad.csv.gz'", 0.0, None)
        .await
        .expect("corrupt gzip run");
    let bad_gz_rep: JsonReport = serde_json::from_str(&bad_gz.diagnostics()).unwrap();
    assert_eq!(bad_gz_rep.diagnostics.len(), 1, "{:?}", bad_gz_rep);
    assert_eq!(bad_gz_rep.diagnostics[0].code, "DS3008");
    assert!(bad_gz.results().is_empty());

    // 6. Compile errors (syntax and semantic) yield empty `results`.
    for (query, expected_code) in [
        ("from 'nums.csv' | where a = 1", "DS0110"),
        ("from 'nums.csv' | project missing_col", "DS1001"),
    ] {
        let out = engine
            .run(query, 0.0, None)
            .await
            .expect("compile error run");
        let rep: JsonReport = serde_json::from_str(&out.diagnostics()).unwrap();
        assert_eq!(rep.diagnostics.len(), 1, "query={query}: {rep:?}");
        assert_eq!(rep.diagnostics[0].code, expected_code);
        assert!(out.results().is_empty(), "query={query}");
    }

    // 7. Empty input and `let`-only input emit DS0004 warning and empty `results`.
    for input in ["", "   \n// just a comment\n", "let x = 42;"] {
        let out = engine.run(input, 0.0, None).await.expect("empty input run");
        let rep: JsonReport = serde_json::from_str(&out.diagnostics()).unwrap();
        assert_eq!(rep.diagnostics.len(), 1, "input={input:?}: {rep:?}");
        let d = &rep.diagnostics[0];
        assert_eq!(d.code, "DS0004");
        assert_eq!(d.severity, Severity::Warning);
        assert_eq!(d.primary, None);
        assert_eq!(d.file.as_deref(), Some("query.ds"));
        assert!(out.results().is_empty(), "input={input:?}");
    }
}

#[wasm_bindgen_test]
async fn overwriting_registered_file_invalidates_cached_schema() {
    let engine = WasmEngine::new();
    engine
        .register_file("evolving.csv", b"old_col\n10\n20\n")
        .unwrap();

    let first = engine
        .run(
            "from 'evolving.csv' | summarize total = sum(old_col)",
            0.0,
            None,
        )
        .await
        .expect("first schema run");
    let first_rep: JsonReport = serde_json::from_str(&first.diagnostics()).unwrap();
    assert!(first_rep.diagnostics.is_empty(), "{:?}", first_rep);
    assert_eq!(single_i64(&first.results()[0].ipc().to_vec(), 0), 30);

    // Overwrite with a completely different schema.
    engine
        .register_file("evolving.csv", b"label,score\nalpha,1.5\nbeta,2.5\n")
        .unwrap();
    assert_eq!(engine.list_files(), vec!["evolving.csv"]);

    // Querying the old column must fail with DS1001, proving `invalidate_schemas()` ran.
    let stale = engine
        .run(
            "from 'evolving.csv' | summarize total = sum(old_col)",
            0.0,
            None,
        )
        .await
        .expect("stale query run");
    let stale_rep: JsonReport = serde_json::from_str(&stale.diagnostics()).unwrap();
    assert_eq!(stale_rep.diagnostics.len(), 1, "{:?}", stale_rep);
    assert_eq!(stale_rep.diagnostics[0].code, "DS1001");
    assert!(stale.results().is_empty());

    // Querying the new columns succeeds and returns the new data.
    let updated = engine
        .run("from 'evolving.csv' | sort by label asc", 0.0, None)
        .await
        .expect("updated schema run");
    let updated_rep: JsonReport = serde_json::from_str(&updated.diagnostics()).unwrap();
    assert!(updated_rep.diagnostics.is_empty(), "{:?}", updated_rep);
    let (schema, batches) = decode_ipc(&updated.results()[0].ipc().to_vec());
    assert_eq!(schema.field(0).name(), "label");
    assert_eq!(schema.field(1).name(), "score");
    assert_eq!(batches.len(), 1);
    let labels = batches[0]
        .column(0)
        .as_any()
        .downcast_ref::<StringArray>()
        .unwrap();
    let scores = batches[0]
        .column(1)
        .as_any()
        .downcast_ref::<Float64Array>()
        .unwrap();
    assert_eq!(labels.len(), 2);
    assert_eq!(labels.value(0), "alpha");
    assert_eq!(labels.value(1), "beta");
    assert!((scores.value(0) - 1.5).abs() < 1e-9);
    assert!((scores.value(1) - 2.5).abs() < 1e-9);
}

#[wasm_bindgen_test]
async fn multi_query_partial_failure_and_zero_row_ipc() {
    let engine = WasmEngine::new();
    engine
        .register_file("items.csv", b"id,amount,zero\n1,10.5,0\n2,20.25,0\n")
        .unwrap();
    engine
        .register_file("header_only.csv", HEADER_ONLY_CSV)
        .unwrap();

    // 1. Multi-query happy path: `q1; q2` returns 2 independent `WasmQueryResult`s.
    let multi = engine
        .run(
            "from 'items.csv' | summarize n = count(); from 'items.csv' | summarize total = sum(amount)",
            0.0,
            None,
        )
        .await
        .expect("multi-query run");
    let multi_rep: JsonReport = serde_json::from_str(&multi.diagnostics()).unwrap();
    assert!(multi_rep.diagnostics.is_empty(), "{:?}", multi_rep);
    let results = multi.results();
    assert_eq!(results.len(), 2);
    assert_eq!(single_i64(&results[0].ipc().to_vec(), 0), 2);
    assert!((single_f64(&results[1].ipc().to_vec(), 0) - 30.75).abs() < 1e-9);

    // 2. Multi-query partial failure: q1 succeeds, q2 fails at runtime with DS4003; Session::run
    //    rolls back results so `results` is empty and diagnostics report DS4003.
    let partial = engine
        .run(
            "from 'items.csv' | count; from 'items.csv' | extend bad = id / zero",
            0.0,
            None,
        )
        .await
        .expect("partial failure run");
    let partial_rep: JsonReport = serde_json::from_str(&partial.diagnostics()).unwrap();
    assert_eq!(partial_rep.diagnostics.len(), 1, "{:?}", partial_rep);
    assert_eq!(partial_rep.diagnostics[0].code, "DS4003");
    assert!(partial.results().is_empty());

    // 3. 0-row filtered query produces a valid schema-only Arrow IPC stream.
    let zero_rows = engine
        .run(
            "from 'items.csv' | where id < 0 | project id, amount",
            0.0,
            None,
        )
        .await
        .expect("zero-row run");
    let zero_rep: JsonReport = serde_json::from_str(&zero_rows.diagnostics()).unwrap();
    assert!(zero_rep.diagnostics.is_empty(), "{:?}", zero_rep);
    let zero_results = zero_rows.results();
    assert_eq!(zero_results.len(), 1);
    let (schema, batches) = decode_ipc(&zero_results[0].ipc().to_vec());
    assert_eq!(schema.fields().len(), 2);
    assert_eq!(schema.field(0).name(), "id");
    assert_eq!(schema.field(0).data_type(), &DataType::Int64);
    assert_eq!(schema.field(1).name(), "amount");
    assert_eq!(schema.field(1).data_type(), &DataType::Float64);
    let total_rows: usize = batches.iter().map(|b| b.num_rows()).sum();
    assert_eq!(total_rows, 0);

    // 4. Header-only CSV also produces a valid schema-only Arrow IPC stream with 0 rows.
    let header_only = engine
        .run("from 'header_only.csv'", 0.0, None)
        .await
        .expect("header-only run");
    let header_rep: JsonReport = serde_json::from_str(&header_only.diagnostics()).unwrap();
    assert!(header_rep.diagnostics.is_empty(), "{:?}", header_rep);
    let (ho_schema, ho_batches) = decode_ipc(&header_only.results()[0].ipc().to_vec());
    assert!(!ho_schema.fields().is_empty());
    let ho_rows: usize = ho_batches.iter().map(|b| b.num_rows()).sum();
    assert_eq!(ho_rows, 0);
}

#[wasm_bindgen_test]
async fn path_validation_normalization_and_virtual_root_escapes() {
    let engine = WasmEngine::new();

    // 1. Rejected paths in `register_file` must return a `js_sys::Error`.
    for bad in [
        "",
        "dir/",
        ".",
        "..",
        "/",
        "../escape.csv",
        "a/../../b.csv",
        "a\0b.csv",
    ] {
        let err = engine
            .register_file(bad, b"a\n1\n")
            .expect_err(&format!("expected error for path {bad:?}"));
        assert_js_error(err, &format!("register_file({bad:?})"));
    }
    assert!(engine.list_files().is_empty());

    // 2. Normalized paths in `register_file` are canonicalized and queryable.
    engine.register_file("/abs.csv", b"n\n10\n").unwrap();
    engine.register_file("a\\b.csv", b"n\n20\n").unwrap();
    engine
        .register_file("./sub//inner/../c.csv", b"n\n30\n")
        .unwrap();
    assert_eq!(engine.list_files(), vec!["a/b.csv", "abs.csv", "sub/c.csv"]);

    for (query, expected) in [
        ("from 'abs.csv' | summarize s = sum(n)", 10),
        ("from '/abs.csv' | summarize s = sum(n)", 10),
        ("from 'a/b.csv' | summarize s = sum(n)", 20),
        ("from 'sub/c.csv' | summarize s = sum(n)", 30),
    ] {
        let out = engine
            .run(query, 0.0, None)
            .await
            .expect("normalized query");
        let rep: JsonReport = serde_json::from_str(&out.diagnostics()).unwrap();
        assert!(rep.diagnostics.is_empty(), "query={query}: {rep:?}");
        assert_eq!(single_i64(&out.results()[0].ipc().to_vec(), 0), expected);
    }

    // 3. `run` virtual-root escapes fail cleanly with DS3001 and empty results.
    for (query, base_dir) in [
        ("from '../secret.csv'", None),
        ("from 'abs.csv'", Some("../outside".to_string())),
        ("from '../../abs.csv'", Some("sub".to_string())),
    ] {
        let out = engine
            .run(query, 0.0, base_dir.clone())
            .await
            .expect("virtual escape run");
        let rep: JsonReport = serde_json::from_str(&out.diagnostics()).unwrap();
        assert_eq!(
            rep.diagnostics.len(),
            1,
            "query={query}, base_dir={base_dir:?}: {rep:?}"
        );
        assert_eq!(rep.diagnostics[0].code, "DS3001");
        assert!(out.results().is_empty());
    }
}

#[wasm_bindgen_test]
async fn core_semantics_parity_on_wasm32() {
    let engine = WasmEngine::new();
    engine.register_file("data/orders.csv", ORDERS_CSV).unwrap();
    engine
        .register_file("data/customers.csv", CUSTOMERS_CSV)
        .unwrap();
    engine
        .register_file("json/dynamic_cases.ndjson", DYNAMIC_CASES_NDJSON)
        .unwrap();
    engine
        .register_file("u1.csv", b"id,tag\n1,a\n2,b\n")
        .unwrap();
    engine
        .register_file("u2.csv", b"id,tag\n3,c\n4,d\n")
        .unwrap();

    // 1. Joins (inner and leftouter).
    let join_out = engine
        .run(
            "from 'data/orders.csv' \
             | join kind=inner (from 'data/customers.csv') on customer_id \
             | summarize matched = count(), total = sum(amount)",
            0.0,
            None,
        )
        .await
        .expect("inner join");
    let join_rep: JsonReport = serde_json::from_str(&join_out.diagnostics()).unwrap();
    assert!(join_rep.diagnostics.is_empty(), "{:?}", join_rep);
    let join_ipc = join_out.results()[0].ipc().to_vec();
    let matched = single_i64(&join_ipc, 0);
    assert!(matched > 0);
    assert!(single_f64(&join_ipc, 1) > 0.0);

    let left_out = engine
        .run(
            "from 'data/orders.csv' \
             | join kind=leftouter (from 'data/customers.csv') on customer_id \
             | count",
            0.0,
            None,
        )
        .await
        .expect("leftouter join");
    let left_rep: JsonReport = serde_json::from_str(&left_out.diagnostics()).unwrap();
    assert!(left_rep.diagnostics.is_empty(), "{:?}", left_rep);
    let all_orders = single_i64(&left_out.results()[0].ipc().to_vec(), 0);
    // `orders.csv` contains unmatched customer IDs (e.g. `c-999`), so leftouter > inner.
    assert!(all_orders > matched);

    // 2. `dynamic` / JSON nested access + `ARROW:extension:name` = `"arrow.json"` IPC round-trip.
    let dyn_out = engine
        .run(
            "from 'json/dynamic_cases.ndjson' \
             | sort by id asc \
             | project id, doc, \
                 name = to_string(doc.user.name), \
                 role0 = to_string(doc.user.roles[0]), \
                 order_id = to_long(doc['order id'])",
            0.0,
            None,
        )
        .await
        .expect("dynamic query");
    let dyn_rep: JsonReport = serde_json::from_str(&dyn_out.diagnostics()).unwrap();
    assert!(dyn_rep.diagnostics.is_empty(), "{:?}", dyn_rep);
    let (dyn_schema, dyn_batches) = decode_ipc(&dyn_out.results()[0].ipc().to_vec());
    let doc_field = dyn_schema.field_with_name("doc").expect("doc field");
    assert_eq!(
        doc_field
            .metadata()
            .get("ARROW:extension:name")
            .map(String::as_str),
        Some("arrow.json")
    );
    assert_eq!(dyn_batches.len(), 1);
    let b = &dyn_batches[0];
    assert_eq!(b.num_rows(), 4);
    let names = b.column(2).as_any().downcast_ref::<StringArray>().unwrap();
    let roles = b.column(3).as_any().downcast_ref::<StringArray>().unwrap();
    let order_ids = b.column(4).as_any().downcast_ref::<Int64Array>().unwrap();
    assert_eq!(names.value(0), "Ana");
    assert_eq!(names.value(1), "Ben");
    assert!(names.is_null(2));
    assert!(names.is_null(3));
    assert_eq!(roles.value(0), "admin");
    assert_eq!(roles.value(1), "viewer");
    assert!(roles.is_null(2));
    assert!(roles.is_null(3));
    assert_eq!(order_ids.value(0), 101);
    assert_eq!(order_ids.value(1), 202);
    assert!(order_ids.is_null(2));
    assert!(order_ids.is_null(3));

    // 3. `datetime` / `timespan` arithmetic.
    let dt_out = engine
        .run(
            "from 'u1.csv' | where id == 1 \
             | project \
                 diff = datetime(2024-06-01T12:00:00Z) - datetime(2024-06-01T10:30:00Z), \
                 shifted = datetime(2024-06-01T10:00:00Z) + 1d - 2h, \
                 yr = datetime_part('year', datetime(2024-06-01T10:00:00Z)), \
                 hrs = datetime_diff('hour', datetime(2024-06-01T12:00:00Z), datetime(2024-06-01T10:00:00Z))",
            0.0,
            None,
        )
        .await
        .expect("datetime/timespan query");
    let dt_rep: JsonReport = serde_json::from_str(&dt_out.diagnostics()).unwrap();
    assert!(dt_rep.diagnostics.is_empty(), "{:?}", dt_rep);
    let dt_batches = decode_ipc_batches(&dt_out.results()[0].ipc().to_vec());
    let diff = dt_batches[0]
        .column(0)
        .as_any()
        .downcast_ref::<DurationMicrosecondArray>()
        .unwrap()
        .value(0);
    // 90 minutes = 5,400,000,000 microseconds.
    assert_eq!(diff, 90 * 60 * 1_000_000);
    let shifted = dt_batches[0]
        .column(1)
        .as_any()
        .downcast_ref::<TimestampMicrosecondArray>()
        .unwrap()
        .value(0);
    // 2024-06-02T08:00:00Z = 2024-06-01T00:00:00Z (1_717_200_000s) + 32h.
    assert_eq!(shifted, (1_717_200_000 + 32 * 3600) * 1_000_000);
    assert_eq!(
        dt_batches[0]
            .column(2)
            .as_any()
            .downcast_ref::<Int64Array>()
            .unwrap()
            .value(0),
        2024
    );
    assert_eq!(
        dt_batches[0]
            .column(3)
            .as_any()
            .downcast_ref::<Int64Array>()
            .unwrap()
            .value(0),
        2
    );

    // 4. `union`.
    let union_out = engine
        .run(
            "from 'u1.csv' | union (from 'u2.csv') | sort by id asc",
            0.0,
            None,
        )
        .await
        .expect("union query");
    let union_rep: JsonReport = serde_json::from_str(&union_out.diagnostics()).unwrap();
    assert!(union_rep.diagnostics.is_empty(), "{:?}", union_rep);
    let union_batches = decode_ipc_batches(&union_out.results()[0].ipc().to_vec());
    let ids: Vec<i64> = union_batches
        .iter()
        .flat_map(|batch| {
            let col = batch
                .column(0)
                .as_any()
                .downcast_ref::<Int64Array>()
                .unwrap();
            (0..col.len()).map(|i| col.value(i)).collect::<Vec<_>>()
        })
        .collect();
    assert_eq!(ids, vec![1, 2, 3, 4]);

    // 5. `distinct`.
    let distinct_out = engine
        .run(
            "from 'data/orders.csv' | distinct customer_id | sort by customer_id asc",
            0.0,
            None,
        )
        .await
        .expect("distinct query");
    let distinct_rep: JsonReport = serde_json::from_str(&distinct_out.diagnostics()).unwrap();
    assert!(distinct_rep.diagnostics.is_empty(), "{:?}", distinct_rep);
    let distinct_batches = decode_ipc_batches(&distinct_out.results()[0].ipc().to_vec());
    let custs: Vec<String> = distinct_batches
        .iter()
        .flat_map(|batch| {
            let col = batch
                .column(0)
                .as_any()
                .downcast_ref::<StringArray>()
                .unwrap();
            (0..col.len())
                .map(|i| col.value(i).to_string())
                .collect::<Vec<_>>()
        })
        .collect();
    assert!(custs.len() > 1);
    assert!(custs.len() < all_orders as usize);
    for pair in custs.windows(2) {
        assert!(
            pair[0] < pair[1],
            "distinct output not strictly sorted: {pair:?}"
        );
    }

    // 6. `top`.
    let top_out = engine
        .run(
            "from 'data/orders.csv' | top 3 by amount desc | project order_id, amount",
            0.0,
            None,
        )
        .await
        .expect("top query");
    let top_rep: JsonReport = serde_json::from_str(&top_out.diagnostics()).unwrap();
    assert!(top_rep.diagnostics.is_empty(), "{:?}", top_rep);
    let top_batches = decode_ipc_batches(&top_out.results()[0].ipc().to_vec());
    let top_amounts: Vec<f64> = top_batches
        .iter()
        .flat_map(|batch| {
            let col = batch
                .column(1)
                .as_any()
                .downcast_ref::<Float64Array>()
                .unwrap();
            (0..col.len()).map(|i| col.value(i)).collect::<Vec<_>>()
        })
        .collect();
    assert_eq!(top_amounts.len(), 3);
    assert!(top_amounts[0] >= top_amounts[1] && top_amounts[1] >= top_amounts[2]);

    // 7. String and regex functions/operators.
    let str_out = engine
        .run(
            "from 'data/customers.csv' \
             | where name startswith 'Ana' and name matches regex @'^Ana\\s+S' \
             | project \
                 lo = to_lower(name), \
                 up = to_upper(country), \
                 len = length(name), \
                 sub = substring(name, 0, 3), \
                 rep = replace_string(name, 'Silva', 'Souza'), \
                 ext = extract(@'(\\w+)$', 1, name), \
                 has_silva = name contains 'Silva'",
            0.0,
            None,
        )
        .await
        .expect("string/regex query");
    let str_rep: JsonReport = serde_json::from_str(&str_out.diagnostics()).unwrap();
    assert!(str_rep.diagnostics.is_empty(), "{:?}", str_rep);
    let sb = &decode_ipc_batches(&str_out.results()[0].ipc().to_vec())[0];
    assert_eq!(sb.num_rows(), 1);
    assert_eq!(
        sb.column(0)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap()
            .value(0),
        "ana silva"
    );
    assert_eq!(
        sb.column(1)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap()
            .value(0),
        "BR"
    );
    assert_eq!(
        sb.column(2)
            .as_any()
            .downcast_ref::<Int64Array>()
            .unwrap()
            .value(0),
        9
    );
    assert_eq!(
        sb.column(3)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap()
            .value(0),
        "Ana"
    );
    assert_eq!(
        sb.column(4)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap()
            .value(0),
        "Ana Souza"
    );
    assert_eq!(
        sb.column(5)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap()
            .value(0),
        "Silva"
    );
    assert!(
        sb.column(6)
            .as_any()
            .downcast_ref::<BooleanArray>()
            .unwrap()
            .value(0)
    );
}

#[wasm_bindgen_test]
async fn post_removal_ds3001_and_mid_run_ds3008() {
    let engine = WasmEngine::new();
    let err = engine
        .register_file("../escape.csv", b"a\n1\n")
        .expect_err("escape path must fail");
    assert_js_error(err, "../escape.csv");

    engine.register_file("items.csv", b"id\n1\n2\n").unwrap();
    let ok = engine
        .run("from 'items.csv' | count", 0.0, None)
        .await
        .unwrap();
    assert_eq!(single_i64(&ok.results()[0].ipc().to_vec(), 0), 2);

    // Post-removal DS3001 via `WasmEngine::remove_file` + `run`.
    assert!(engine.remove_file("items.csv"));
    let missing = engine
        .run("from 'items.csv' | count", 0.0, None)
        .await
        .unwrap();
    let report: JsonReport = serde_json::from_str(&missing.diagnostics()).unwrap();
    assert_eq!(report.diagnostics.len(), 1);
    assert_eq!(report.diagnostics[0].code, "DS3001");
    assert!(missing.results().is_empty());

    // Mid-run removed-file DS3008 via `Session::start` + `engine.remove_file` WITHOUT invalidating
    // `Session`'s schema cache + `next_query()`.
    engine.register_file("live.csv", b"id\n10\n20\n").unwrap();
    let ctx = ExecContext {
        now_micros: 0,
        base_dir: PathBuf::new(),
        sandbox: None,
        row_limit: None,
    };
    let src = SourceFile::new("query.ds", "from 'live.csv' | count");
    let mut stream = engine.session().start(&src, FileId(0), &ctx).await;
    assert!(!stream.has_errors(), "{:?}", stream.diagnostics);
    assert!(engine.inner_engine().remove_file("live.csv"));
    let err = stream
        .next_query()
        .await
        .expect("expected query item")
        .expect_err("expected DS3008 after mid-run removal");
    assert_eq!(err.code, DS3008);
}

#[wasm_bindgen_test]
async fn compressed_text_files_decode_on_wasm32() {
    let engine = WasmEngine::new();
    engine
        .register_file("orders.csv.gz", ORDERS_CSV_GZ)
        .unwrap();
    engine
        .register_file("events.ndjson.gz", EVENTS_NDJSON_GZ)
        .unwrap();
    engine
        .register_file("sample.csv.bz2", SAMPLE_CSV_BZ2)
        .unwrap();
    engine
        .register_file("sample.csv.xz", SAMPLE_CSV_XZ)
        .unwrap();
    engine
        .register_file("orders.tsv.zst", ORDERS_TSV_ZST)
        .unwrap();

    // `.csv.gz`
    let gz_csv = engine
        .run("from 'orders.csv.gz' | count", 0.0, None)
        .await
        .unwrap();
    let gz_csv_rep: JsonReport = serde_json::from_str(&gz_csv.diagnostics()).unwrap();
    assert!(gz_csv_rep.diagnostics.is_empty(), "{:?}", gz_csv_rep);
    assert!(single_i64(&gz_csv.results()[0].ipc().to_vec(), 0) > 0);

    // `.ndjson.gz`
    let gz_ndjson = engine
        .run("from 'events.ndjson.gz' | sort by id asc", 0.0, None)
        .await
        .unwrap();
    let gz_nd_rep: JsonReport = serde_json::from_str(&gz_ndjson.diagnostics()).unwrap();
    assert!(gz_nd_rep.diagnostics.is_empty(), "{:?}", gz_nd_rep);
    let batches = decode_ipc_batches(&gz_ndjson.results()[0].ipc().to_vec());
    let names = batches[0]
        .column(1)
        .as_any()
        .downcast_ref::<StringArray>()
        .unwrap();
    assert_eq!(names.len(), 2);
    assert_eq!(names.value(0), "ant");
    assert_eq!(names.value(1), "bee");

    // `.csv.bz2`
    let bz2 = engine
        .run(
            "from 'sample.csv.bz2' | summarize n = count(), total = sum(amount)",
            0.0,
            None,
        )
        .await
        .unwrap();
    let bz2_rep: JsonReport = serde_json::from_str(&bz2.diagnostics()).unwrap();
    assert!(bz2_rep.diagnostics.is_empty(), "{:?}", bz2_rep);
    let bz2_ipc = bz2.results()[0].ipc().to_vec();
    assert_eq!(single_i64(&bz2_ipc, 0), 2);
    assert!((single_f64(&bz2_ipc, 1) - 30.75).abs() < 1e-9);

    // `.csv.xz`
    let xz = engine
        .run(
            "from 'sample.csv.xz' | summarize n = count(), total = sum(amount)",
            0.0,
            None,
        )
        .await
        .unwrap();
    let xz_rep: JsonReport = serde_json::from_str(&xz.diagnostics()).unwrap();
    assert!(xz_rep.diagnostics.is_empty(), "{:?}", xz_rep);
    let xz_ipc = xz.results()[0].ipc().to_vec();
    assert_eq!(single_i64(&xz_ipc, 0), 2);
    assert!((single_f64(&xz_ipc, 1) - 30.75).abs() < 1e-9);

    // `.tsv.zst`
    let zst = engine
        .run("from 'orders.tsv.zst' | count", 0.0, None)
        .await
        .unwrap();
    let zst_rep: JsonReport = serde_json::from_str(&zst.diagnostics()).unwrap();
    assert!(zst_rep.diagnostics.is_empty(), "{:?}", zst_rep);
    assert!(single_i64(&zst.results()[0].ipc().to_vec(), 0) > 0);
}

/// RAII guard that clears the global panic handler on drop so an unexpected panic cannot leak
/// a test callback into later tests.
struct PanicHandlerReset;

impl Drop for PanicHandlerReset {
    fn drop(&mut self) {
        set_panic_handler(None);
    }
}

#[wasm_bindgen_test]
fn engine_panic_handler_delivers_ds9001() {
    let _reset = PanicHandlerReset;
    let captured: Rc<RefCell<Vec<String>>> = Rc::new(RefCell::new(Vec::new()));
    let captured_cb = Rc::clone(&captured);
    let closure = Closure::<dyn FnMut(String)>::new(move |json: String| {
        captured_cb.borrow_mut().push(json);
    });
    set_panic_handler(Some(closure.as_ref().unchecked_ref::<Function>().clone()));

    simulate_panic_for_test(Some("running the program"), Some("engine boom"));

    set_panic_handler(None);
    drop(closure);

    let reports = captured.borrow();
    assert_eq!(reports.len(), 1);
    let report: JsonReport = serde_json::from_str(&reports[0]).expect("valid DS9001 JsonReport");
    assert_eq!(report.version, 1);
    assert_eq!(report.diagnostics[0].code, "DS9001");
    assert_eq!(report.diagnostics[0].file, None);
    assert_eq!(
        report.diagnostics[0].message,
        "internal error: DataScript crashed while running the program"
    );

    // A throwing JS callback must not double-panic.
    let throwing = Function::new_no_args("throw new Error('engine callback boom')");
    set_panic_handler(Some(throwing));
    simulate_panic_for_test(Some("running the program"), Some("inner crash"));

    // A callback that re-entrantly clears the panic handler must not trigger BorrowMutError.
    let reentrant = Closure::<dyn FnMut(String)>::new(|_json: String| {
        set_panic_handler(None);
    });
    set_panic_handler(Some(reentrant.as_ref().unchecked_ref::<Function>().clone()));
    simulate_panic_for_test(Some("running the program"), Some("reentrant crash"));
    set_panic_handler(None);
    drop(reentrant);
}

#[wasm_bindgen_test]
async fn run_now_micros_f64_boundaries() {
    let engine = WasmEngine::new();
    engine.register_file("one.csv", b"id\n1\n").unwrap();

    // Exact out-of-range and non-finite boundaries must fail with `js_sys::Error`.
    let just_below_min = (i64::MIN as f64).next_down();
    let exact_two_pow_63 = 9_223_372_036_854_775_808.0_f64;
    for bad in [
        f64::NAN,
        f64::INFINITY,
        f64::NEG_INFINITY,
        1e20,
        -1e20,
        just_below_min,
        exact_two_pow_63,
    ] {
        let err = engine
            .run("let x = 1", bad, None)
            .await
            .expect_err(&format!("expected error for now_micros={bad}"));
        assert_js_error(err, &format!("now_micros={bad}"));
    }

    // Exact accepted boundaries, negative pre-1970, and fractional truncation toward zero.
    let max_valid_f64 = exact_two_pow_63.next_down(); // 9_223_372_036_854_774_784.0
    for (input, expected_i64) in [
        (i64::MIN as f64, i64::MIN),
        (max_valid_f64, 9_223_372_036_854_774_784_i64),
        (-86_400_000_000.0, -86_400_000_000_i64), // 1969-12-31T00:00:00Z
        (1_000_000.75, 1_000_000_i64),
        (-1_000_000.75, -1_000_000_i64),
    ] {
        let out = engine
            .run("from 'one.csv' | project ts = now()", input, None)
            .await
            .unwrap_or_else(|err| panic!("expected Ok for now_micros={input}: {err:?}"));
        let rep: JsonReport = serde_json::from_str(&out.diagnostics()).unwrap();
        assert!(
            rep.diagnostics.is_empty(),
            "now_micros={input}: {:?}",
            rep.diagnostics
        );
        let actual = single_timestamp_us(&out.results()[0].ipc().to_vec(), 0);
        assert_eq!(actual, expected_i64, "now_micros={input}");
    }
}
