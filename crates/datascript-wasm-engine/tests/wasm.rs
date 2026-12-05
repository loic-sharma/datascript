#![cfg(target_arch = "wasm32")]

use std::cell::RefCell;
use std::io::Cursor;
use std::path::PathBuf;
use std::rc::Rc;

use arrow_array::{Array, Float64Array, Int64Array, StringArray};
use arrow_ipc::reader::StreamReader;
use datascript_diagnostics::codes::DS3008;
use datascript_diagnostics::{FileId, JsonReport, SourceFile};
use datascript_engine::ExecContext;
use datascript_wasm_engine::{WasmEngine, set_panic_handler, simulate_panic_for_test};
use js_sys::Function;
use wasm_bindgen::JsCast;
use wasm_bindgen::closure::Closure;
use wasm_bindgen_test::*;

wasm_bindgen_test_configure!(run_in_browser);

const ORDERS_CSV: &[u8] = include_bytes!("../../../tests/data/orders.csv");
const ORDERS_PARQUET: &[u8] = include_bytes!("../../../tests/data/orders.parquet");
const ARRAY_JSON: &[u8] = include_bytes!("../../../tests/data/json/array.json");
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

fn decode_ipc_batches(bytes: &[u8]) -> Vec<arrow_array::RecordBatch> {
    let reader = StreamReader::try_new(Cursor::new(bytes), None).expect("valid Arrow IPC stream");
    reader
        .collect::<Result<Vec<_>, _>>()
        .expect("readable Arrow IPC batches")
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
    assert_eq!(csv_out.query_results().len(), 1);
    let csv_res = &csv_out.query_results()[0];
    assert!(!csv_res.truncated());
    assert_eq!(csv_res.render(), None);
    let csv_rows = single_i64(csv_res.ipc_bytes(), 0);
    let csv_total = single_f64(csv_res.ipc_bytes(), 1);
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
    let pq_res = &pq_out.query_results()[0];
    assert_eq!(single_i64(pq_res.ipc_bytes(), 0), csv_rows);
    assert!((single_f64(pq_res.ipc_bytes(), 1) - csv_total).abs() < 1e-6);

    // 2. JSON array.
    let json_out = engine
        .run("from 'json/array.json' | count", 0.0, None)
        .await
        .expect("json array run");
    let json_report: JsonReport = serde_json::from_str(&json_out.diagnostics()).unwrap();
    assert!(json_report.diagnostics.is_empty(), "{:?}", json_report);
    assert!(single_i64(json_out.query_results()[0].ipc_bytes(), 0) > 0);

    // 3. Single NDJSON + glob over all 3 NDJSON files.
    let one_ndjson = engine
        .run("from 'events/2024-01.ndjson' | count", 0.0, None)
        .await
        .expect("single ndjson");
    let one_count = single_i64(one_ndjson.query_results()[0].ipc_bytes(), 0);

    let glob_ndjson = engine
        .run("from 'events/*.ndjson' | count", 0.0, None)
        .await
        .expect("glob ndjson");
    let glob_report: JsonReport = serde_json::from_str(&glob_ndjson.diagnostics()).unwrap();
    assert!(glob_report.diagnostics.is_empty(), "{:?}", glob_report);
    let glob_count = single_i64(glob_ndjson.query_results()[0].ipc_bytes(), 0);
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
    let render_json = render_out.query_results()[0]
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
        single_i64(now_out.query_results()[0].ipc_bytes(), 0),
        csv_rows
    );
}

#[wasm_bindgen_test]
async fn post_removal_ds3001_and_mid_run_ds3008() {
    let engine = WasmEngine::new();
    assert!(engine.register_file("../escape.csv", b"a\n1\n").is_err());

    engine.register_file("items.csv", b"id\n1\n2\n").unwrap();
    let ok = engine
        .run("from 'items.csv' | count", 0.0, None)
        .await
        .unwrap();
    assert_eq!(single_i64(ok.query_results()[0].ipc_bytes(), 0), 2);

    // Post-removal DS3001 via `WasmEngine::remove_file` + `run`.
    assert!(engine.remove_file("items.csv"));
    let missing = engine
        .run("from 'items.csv' | count", 0.0, None)
        .await
        .unwrap();
    let report: JsonReport = serde_json::from_str(&missing.diagnostics()).unwrap();
    assert_eq!(report.diagnostics.len(), 1);
    assert_eq!(report.diagnostics[0].code, "DS3001");
    assert!(missing.query_results().is_empty());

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
    assert!(single_i64(gz_csv.query_results()[0].ipc_bytes(), 0) > 0);

    // `.ndjson.gz`
    let gz_ndjson = engine
        .run("from 'events.ndjson.gz' | sort by id asc", 0.0, None)
        .await
        .unwrap();
    let gz_nd_rep: JsonReport = serde_json::from_str(&gz_ndjson.diagnostics()).unwrap();
    assert!(gz_nd_rep.diagnostics.is_empty(), "{:?}", gz_nd_rep);
    let batches = decode_ipc_batches(gz_ndjson.query_results()[0].ipc_bytes());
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
    assert_eq!(single_i64(bz2.query_results()[0].ipc_bytes(), 0), 2);
    assert!((single_f64(bz2.query_results()[0].ipc_bytes(), 1) - 30.75).abs() < 1e-9);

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
    assert_eq!(single_i64(xz.query_results()[0].ipc_bytes(), 0), 2);
    assert!((single_f64(xz.query_results()[0].ipc_bytes(), 1) - 30.75).abs() < 1e-9);

    // `.tsv.zst`
    let zst = engine
        .run("from 'orders.tsv.zst' | count", 0.0, None)
        .await
        .unwrap();
    let zst_rep: JsonReport = serde_json::from_str(&zst.diagnostics()).unwrap();
    assert!(zst_rep.diagnostics.is_empty(), "{:?}", zst_rep);
    assert!(single_i64(zst.query_results()[0].ipc_bytes(), 0) > 0);
}

#[wasm_bindgen_test]
fn engine_panic_handler_delivers_ds9001() {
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
async fn run_rejects_non_finite_and_out_of_range_now_micros() {
    let engine = WasmEngine::new();
    for bad in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, 1e20, -1e20] {
        assert!(
            engine.run("let x = 1", bad, None).await.is_err(),
            "expected error for now_micros={bad}"
        );
    }
}
