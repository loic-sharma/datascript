//! `Session` over the real `DataFusionEngine` (M2-29): schema-cache invalidation, streaming and
//! row limits, cancellation and rollback, multi-partition parity, and reader edge cases on files
//! generated in a temporary directory.
//!
//! The in-crate tests of `datascript-engine` cover the same session logic against an in-memory
//! engine; these check that the real engine keeps the contract.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use datascript_compiler::SourceRef;
use datascript_datafusion::{DataFusionConfig, DataFusionEngine};
use datascript_diagnostics::codes::{DS3001, DS3002, DS3004, DS3007, DS3008, DS4003};
use datascript_diagnostics::{Code, Diagnostic, FileId, Renderer, SourceFile, SourceMap};
use datascript_engine::table::format_table;
use datascript_engine::{Engine, ExecContext, FixedClock, QueryResult, RunOutput, Session};
use futures::StreamExt;
use tempfile::TempDir;

// ---- helpers ----

fn block_on<F: std::future::Future>(f: F) -> F::Output {
    tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap()
        .block_on(f)
}

fn session_with(config: DataFusionConfig) -> Session {
    Session::new(
        Arc::new(DataFusionEngine::new(config)),
        Arc::new(FixedClock(0)),
    )
}

fn session() -> Session {
    session_with(DataFusionConfig::default())
}

/// A config whose batches hold two rows, so small files come back in several batches.
fn small_batches() -> DataFusionConfig {
    DataFusionConfig {
        batch_size: 2,
        ..DataFusionConfig::default()
    }
}

fn ctx(base_dir: &Path) -> ExecContext {
    ExecContext {
        now_micros: 0,
        base_dir: base_dir.to_path_buf(),
        sandbox: None,
        row_limit: None,
    }
}

fn limited(base_dir: &Path, row_limit: usize) -> ExecContext {
    ExecContext {
        row_limit: Some(row_limit),
        ..ctx(base_dir)
    }
}

/// The repository's shared fixtures.
fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/data")
}

fn write(dir: &TempDir, name: &str, contents: &str) {
    std::fs::write(dir.path().join(name), contents).unwrap();
}

fn src(text: &str) -> SourceFile {
    SourceFile::new("query", text)
}

fn run(session: &Session, text: &str, ctx: &ExecContext) -> RunOutput {
    block_on(session.run(&src(text), FileId(0), ctx))
}

fn codes(diagnostics: &[Diagnostic]) -> Vec<Code> {
    diagnostics.iter().map(|d| d.code).collect()
}

/// The table of each result, as the golden tests print it.
fn tables(results: &[QueryResult]) -> Vec<String> {
    results
        .iter()
        .map(|r| format_table(&r.schema, &r.batches))
        .collect()
}

/// Runs `text` and returns its tables, failing on any diagnostic.
fn run_ok(session: &Session, text: &str, ctx: &ExecContext) -> Vec<String> {
    let output = run(session, text, ctx);
    assert!(output.diagnostics.is_empty(), "{:#?}", output.diagnostics);
    tables(&output.results)
}

fn rows(result: &QueryResult) -> usize {
    result.batches.iter().map(|b| b.num_rows()).sum()
}

/// A run that failed with exactly one error, `code`, and kept no results.
fn assert_fails_with(output: &RunOutput, code: Code) {
    assert_eq!(
        codes(&output.diagnostics),
        [code],
        "{:#?}",
        output.diagnostics
    );
    assert!(output.results.is_empty());
}

/// Everything a diagnostic says, for `contains` checks.
fn said(d: &Diagnostic) -> String {
    format!("{d:?}")
}

/// `n.csv`: one `long` column `n` holding 1..=7.
fn numbers(dir: &TempDir) {
    let body: String = (1..=7).map(|n| format!("{n}\n")).collect();
    write(dir, "n.csv", &format!("n\n{body}"));
}

// ---- schema cache invalidation ----

#[test]
fn invalidating_a_source_picks_up_its_new_schema_and_data() {
    let dir = TempDir::new().unwrap();
    let session = session();
    let ctx = ctx(dir.path());
    let query = "from 'data.csv'";
    write(&dir, "data.csv", "a\n1\n2\n");
    assert_eq!(
        run_ok(&session, query, &ctx),
        ["a\nlong\n----\n   1\n   2\n"]
    );

    write(&dir, "data.csv", "a,b\n3,x\n");
    session.invalidate_source(&SourceRef::Path("data.csv".into()));
    assert_eq!(
        run_ok(&session, query, &ctx),
        ["a    | b\nlong | string\n-----+-------\n   3 | x\n"]
    );

    // `invalidate_schemas` forgets everything, so a change of type is seen too.
    write(&dir, "data.csv", "a,b\n4.5,y\n5.25,z\n");
    session.invalidate_schemas();
    assert_eq!(
        run_ok(&session, query, &ctx),
        ["a    | b\nreal | string\n-----+-------\n4.5  | y\n5.25 | z\n"]
    );
}

#[test]
fn a_cached_missing_file_clears_once_it_exists_and_is_invalidated() {
    let dir = TempDir::new().unwrap();
    let session = session();
    let ctx = ctx(dir.path());
    let query = "from 'later.csv'";
    assert_fails_with(&run(&session, query, &ctx), DS3001);

    // The failure is cached: creating the file is not enough.
    write(&dir, "later.csv", "a\n1\n");
    assert_fails_with(&run(&session, query, &ctx), DS3001);

    session.invalidate_source(&SourceRef::Path("later.csv".into()));
    assert_eq!(run_ok(&session, query, &ctx), ["a\nlong\n----\n   1\n"]);
}

#[test]
fn a_file_deleted_between_check_and_run_is_a_diagnostic() {
    let dir = TempDir::new().unwrap();
    let session = session();
    let ctx = ctx(dir.path());
    write(&dir, "data.csv", "a\n1\n");
    let analysis = block_on(session.check(&src("from 'data.csv'"), FileId(0), &ctx));
    assert!(
        analysis.diagnostics.is_empty(),
        "{:?}",
        analysis.diagnostics
    );

    std::fs::remove_file(dir.path().join("data.csv")).unwrap();
    // The run uses the checked schema, but finds the file gone rather than printing no rows.
    let output = run(&session, "from 'data.csv'", &ctx);
    assert_fails_with(&output, DS3008);
    let d = &output.diagnostics[0];
    assert_eq!(d.message, "cannot read `data.csv`");
    assert!(said(d).contains("moved or deleted"), "{d:#?}");
    assert!(d.primary.is_some(), "{d:#?}");
}

#[test]
fn a_file_deleted_before_another_engine_runs_the_plan_is_not_an_internal_error() {
    // An engine that never read the source reads it again to run the plan, and finds it gone.
    let dir = TempDir::new().unwrap();
    let session = session();
    let ctx = ctx(dir.path());
    write(&dir, "data.csv", "a\n1\n");
    let program = block_on(session.compile(&src("from 'data.csv'"), FileId(0), &ctx)).unwrap();
    std::fs::remove_file(dir.path().join("data.csv")).unwrap();
    let Err(d) = block_on(DataFusionEngine::default().execute(&program.queries[0], &ctx)) else {
        panic!("expected an error");
    };
    assert_eq!(d.code, DS3008, "{d:#?}");
    assert_eq!(d.message, "cannot read `data.csv`");
    assert!(said(&d).contains("moved or deleted"), "{d:#?}");
}

/// Restores a directory's permissions when dropped, so the `TempDir` can be removed.
#[cfg(unix)]
struct Unlock(PathBuf);

#[cfg(unix)]
impl Drop for Unlock {
    fn drop(&mut self) {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(0o755));
    }
}

#[cfg(unix)]
#[test]
fn a_file_locked_away_between_check_and_run_is_not_reported_as_deleted() {
    use std::os::unix::fs::PermissionsExt;
    let dir = TempDir::new().unwrap();
    let sub = dir.path().join("sub");
    std::fs::create_dir(&sub).unwrap();
    std::fs::write(sub.join("data.csv"), "a\n1\n").unwrap();
    let session = session();
    let ctx = ctx(dir.path());
    let query = "from 'sub/data.csv'";
    let analysis = block_on(session.check(&src(query), FileId(0), &ctx));
    assert!(
        analysis.diagnostics.is_empty(),
        "{:?}",
        analysis.diagnostics
    );

    std::fs::set_permissions(&sub, std::fs::Permissions::from_mode(0o000)).unwrap();
    let _unlock = Unlock(sub.clone());
    // Root can read anything; the check means nothing then.
    if std::fs::metadata(sub.join("data.csv")).is_ok() {
        return;
    }
    let output = run(&session, query, &ctx);
    assert_fails_with(&output, DS3008);
    let d = &output.diagnostics[0];
    assert_eq!(d.message, "cannot read `sub/data.csv`");
    assert!(said(d).contains("permission denied"), "{d:#?}");
    assert!(!said(d).contains("moved or deleted"), "{d:#?}");
}

#[test]
fn a_file_changed_between_check_and_run_is_a_diagnostic() {
    for changed in [
        // A value that no longer parses as the checked type.
        "a\nnot a number\n",
        // A column more than the checked schema has.
        "a,b\n1,2\n",
    ] {
        let dir = TempDir::new().unwrap();
        let session = session();
        let ctx = ctx(dir.path());
        write(&dir, "data.csv", "a\n1\n");
        let analysis = block_on(session.check(&src("from 'data.csv'"), FileId(0), &ctx));
        assert!(
            analysis.diagnostics.is_empty(),
            "{:?}",
            analysis.diagnostics
        );

        write(&dir, "data.csv", changed);
        let output = run(&session, "from 'data.csv'", &ctx);
        assert_fails_with(&output, DS3008);
        assert_eq!(output.diagnostics[0].message, "cannot read `data.csv`");
    }

    // A file emptied since the check reads as no rows: that is what it holds now.
    let dir = TempDir::new().unwrap();
    let session = session();
    let ctx = ctx(dir.path());
    write(&dir, "data.csv", "a\n1\n");
    block_on(session.check(&src("from 'data.csv'"), FileId(0), &ctx));
    write(&dir, "data.csv", "");
    assert_eq!(
        run_ok(&session, "from 'data.csv'", &ctx),
        ["a\nlong\n----\n"]
    );
}

// ---- streaming and limits ----

const TWO_QUERIES: &str =
    "from 'n.csv' | sort by n asc; from 'n.csv' | where n % 2 == 0 | sort by n desc";

#[test]
fn start_streams_the_same_results_as_run_in_several_batches() {
    let dir = TempDir::new().unwrap();
    numbers(&dir);
    let session = session_with(small_batches());
    let ctx = ctx(dir.path());
    let ran = run_ok(&session, TWO_QUERIES, &ctx);
    assert_eq!(ran.len(), 2);

    let mut stream = block_on(session.start(&src(TWO_QUERIES), FileId(0), &ctx));
    assert!(stream.diagnostics.is_empty(), "{:?}", stream.diagnostics);
    let mut streamed = Vec::new();
    let mut batch_counts = Vec::new();
    while let Some(query) = block_on(stream.next_query()) {
        let mut query = query.unwrap();
        let mut batches = Vec::new();
        while let Some(batch) = block_on(query.batches.next()) {
            batches.push(batch.unwrap());
        }
        batch_counts.push(batches.len());
        streamed.push(format_table(&query.schema, &batches));
    }
    assert_eq!(streamed, ran);
    // 7 rows and 3 rows in batches of 2.
    assert!(
        batch_counts[0] >= 4 && batch_counts[1] >= 2,
        "{batch_counts:?}"
    );
}

#[test]
fn row_limit_zero_keeps_no_rows() {
    let dir = TempDir::new().unwrap();
    numbers(&dir);
    let session = session_with(small_batches());
    let text = "from 'n.csv'; from 'n.csv' | where n > 100";
    let output = run(&session, text, &limited(dir.path(), 0));
    assert!(output.diagnostics.is_empty(), "{:?}", output.diagnostics);
    let found: Vec<(usize, bool)> = output
        .results
        .iter()
        .map(|r| (rows(r), r.truncated))
        .collect();
    // Rows were left out of the first result only: the second has none to leave out.
    assert_eq!(found, [(0, true), (0, false)]);
    // The schema is still there.
    assert_eq!(output.results[0].schema.field(0).name(), "n");
}

#[test]
fn row_limit_exact_match_and_mid_batch_cut() {
    let dir = TempDir::new().unwrap();
    numbers(&dir);
    let session = session_with(small_batches());
    let text = "from 'n.csv' | sort by n asc";

    let exact = run(&session, text, &limited(dir.path(), 7));
    assert_eq!(
        (rows(&exact.results[0]), exact.results[0].truncated),
        (7, false)
    );

    // Batches of 2: the third row is the first of the second batch.
    let cut = run(&session, text, &limited(dir.path(), 3));
    assert_eq!((rows(&cut.results[0]), cut.results[0].truncated), (3, true));
    assert_eq!(tables(&cut.results), ["n\nlong\n----\n   1\n   2\n   3\n"]);
}

#[test]
fn row_limit_applies_to_each_query_on_its_own() {
    let dir = TempDir::new().unwrap();
    numbers(&dir);
    let session = session_with(small_batches());
    // 7 rows, then 3 rows, then 2 rows, with a limit of 3.
    let text = "from 'n.csv'; from 'n.csv' | where n % 2 == 0; from 'n.csv' | take 2";
    let ctx = limited(dir.path(), 3);
    let output = run(&session, text, &ctx);
    assert!(output.diagnostics.is_empty(), "{:?}", output.diagnostics);
    let found: Vec<(usize, bool)> = output
        .results
        .iter()
        .map(|r| (rows(r), r.truncated))
        .collect();
    assert_eq!(found, [(3, true), (3, false), (2, false)]);

    // Streaming with the same limit gives the same results.
    let mut stream = block_on(session.start(&src(text), FileId(0), &ctx));
    let mut streamed = Vec::new();
    while let Some(query) = block_on(stream.next_query()) {
        let result = block_on(query.unwrap().collect(ctx.row_limit)).unwrap();
        streamed.push((rows(&result), result.truncated));
    }
    assert_eq!(streamed, found);
}

// ---- cancellation and rollback ----

#[test]
fn dropping_a_query_stream_mid_stream_stops_it_cleanly() {
    let dir = TempDir::new().unwrap();
    numbers(&dir);
    let session = session_with(small_batches());
    let ctx = ctx(dir.path());
    let mut stream = block_on(session.start(&src(TWO_QUERIES), FileId(0), &ctx));
    let mut first = block_on(stream.next_query()).unwrap().unwrap();
    let batch = block_on(first.batches.next()).unwrap().unwrap();
    assert_eq!(batch.num_rows(), 2);
    drop(first);

    // The next query still runs, from the start.
    let second = block_on(stream.next_query()).unwrap().unwrap();
    let result = block_on(second.collect(None)).unwrap();
    assert_eq!(tables(&[result]), ["n\nlong\n----\n   6\n   4\n   2\n"]);
    assert!(block_on(stream.next_query()).is_none());
}

#[test]
fn dropping_a_run_stream_between_queries_stops_cleanly() {
    let dir = TempDir::new().unwrap();
    numbers(&dir);
    let session = session_with(small_batches());
    let ctx = ctx(dir.path());
    let mut stream = block_on(session.start(&src(TWO_QUERIES), FileId(0), &ctx));
    let first = block_on(stream.next_query()).unwrap().unwrap();
    assert_eq!(rows(&block_on(first.collect(None)).unwrap()), 7);
    drop(stream);

    // The session is unaffected and runs the whole program again.
    assert_eq!(run_ok(&session, TWO_QUERIES, &ctx).len(), 2);
}

#[test]
fn a_failing_second_query_clears_the_first_result() {
    let dir = TempDir::new().unwrap();
    numbers(&dir);
    let session = session_with(small_batches());
    let ctx = ctx(dir.path());
    // `n - n` is 0 in every row, so the division fails while the query runs, not while it is
    // planned.
    let text = "from 'n.csv'; from 'n.csv' | extend x = n / (n - n)";
    assert_fails_with(&run(&session, text, &ctx), DS4003);

    // Streaming, the first query's result did arrive before the second failed.
    let mut stream = block_on(session.start(&src(text), FileId(0), &ctx));
    let first = block_on(stream.next_query()).unwrap().unwrap();
    assert_eq!(rows(&block_on(first.collect(None)).unwrap()), 7);
    let second = block_on(stream.next_query()).unwrap().unwrap();
    assert_eq!(block_on(second.collect(None)).unwrap_err().code, DS4003);
}

// ---- multi-partition parity ----

#[test]
fn several_partitions_give_the_same_results_as_one() {
    let text = "\
        from 'orders.csv' | join kind = leftouter 'customers.csv' on customer_id \
            | project order_id, customer_id, name, amount | sort by order_id asc;\n\
        from 'orders.csv' | summarize revenue = sum(amount), orders = count(), first = min(timestamp) by customer_id \
            | sort by customer_id asc;\n\
        from 'orders.csv' | sort by amount desc, order_id asc | project order_id, amount;\n\
        from 'orders.csv' | join kind = leftanti 'customers.csv' on customer_id | sort by order_id asc;\n\
        from 'orders.csv' \
            | extend cents = to_long(round(amount * 100.0)), age = timestamp - datetime(2024-01-01) \
            | summarize \
                sum_long = sum(cents), \
                sum_if_ts = sum_if(age, amount >= 50.0), \
                p50_long = percentile(cents, 50), \
                p90_real = percentile(amount, 90), \
                p50_dt = percentile(timestamp, 50), \
                p50_ts = percentile(age, 50), \
                dc = count_distinct(order_id), \
                avg_ts = avg(age), \
                sd = stdev(amount), \
                vr = variance(amount), \
                any_order = take_any(order_id) \
              by customer_id \
            | extend sd = round(sd, 6), vr = round(vr, 6) \
            | sort by customer_id asc;\n\
        from 'orders.csv' \
            | extend cents = to_long(round(amount * 100.0)), age = timestamp - datetime(2024-01-01) \
            | summarize \
                sum_long = sum(cents), \
                sum_if_ts = sum_if(age, amount >= 50.0), \
                p50_long = percentile(cents, 50), \
                p90_real = percentile(amount, 90), \
                dc = count_distinct(customer_id), \
                avg_ts = avg(age), \
                sd = stdev(amount), \
                vr = variance(amount), \
                any_order = take_any(order_id) \
            | extend sd = round(sd, 6), vr = round(vr, 6)";
    let ctx = ctx(&fixtures());
    let results = |target_partitions: usize| {
        let session = session_with(DataFusionConfig {
            target_partitions,
            batch_size: 4,
        });
        run_ok(&session, text, &ctx)
    };
    let one = results(1);
    assert_eq!(one.len(), 6);
    assert_eq!(results(4), one);
}

// ---- reader edge cases ----

/// A file whose first `DEFAULT_INFER_ROWS` (1000) values are numbers, then text.
fn late_text(rows: usize, line: impl Fn(usize) -> String, last: &str) -> String {
    let mut text: String = (0..rows).map(line).collect();
    text.push_str(last);
    text
}

#[test]
fn a_csv_value_past_the_inferred_rows_is_ds3008_at_runtime() {
    let dir = TempDir::new().unwrap();
    let body = late_text(1200, |i| format!("{i}\n"), "oops\n");
    write(&dir, "late.csv", &format!("n\n{body}"));
    let session = session();
    let output = run(
        &session,
        "from 'late.csv' | summarize total = sum(n)",
        &ctx(dir.path()),
    );
    assert_fails_with(&output, DS3008);
    let d = &output.diagnostics[0];
    assert_eq!(d.message, "cannot read `late.csv`");
    assert!(d.primary.is_some(), "{d:#?}");
    assert!(said(d).contains("infer_rows"), "{d:#?}");
}

#[test]
fn an_ndjson_value_past_the_inferred_rows_is_ds3008_at_runtime() {
    let dir = TempDir::new().unwrap();
    let body = late_text(1200, |i| format!("{{\"n\": {i}}}\n"), "{\"n\": \"oops\"}\n");
    write(&dir, "late.ndjson", &body);
    let session = session();
    let output = run(
        &session,
        "from 'late.ndjson' | summarize total = sum(n)",
        &ctx(dir.path()),
    );
    assert_fails_with(&output, DS3008);
    let d = &output.diagnostics[0];
    assert_eq!(d.message, "cannot read `late.ndjson`");
    assert!(d.primary.is_some(), "{d:#?}");
    assert!(said(d).contains("read_json(..., infer_rows = n)"), "{d:#?}");
}

#[test]
fn runtime_json_syntax_and_non_object_errors_are_ds3008_without_infer_rows_help() {
    let dir = TempDir::new().unwrap();
    write(
        &dir,
        "bad_syntax.ndjson",
        "{\"id\": 1}\n{\"id\": 2}\n{\"id\": \n",
    );
    write(&dir, "non_object.ndjson", "{\"id\": 1}\n{\"id\": 2}\n42\n");
    let session = session();
    for file in ["bad_syntax.ndjson", "non_object.ndjson"] {
        let query = format!("from read_json('{file}', infer_rows = 2)");
        let output = run(&session, &query, &ctx(dir.path()));
        assert_fails_with(&output, DS3008);
        let d = &output.diagnostics[0];
        assert_eq!(d.message, format!("cannot read `{file}`"));
        assert!(said(d).contains("not valid JSON"), "{d:#?}");
        assert!(
            d.help.is_empty(),
            "syntax/non-object errors must not suggest infer_rows: {d:#?}"
        );
    }
}

#[test]
fn multi_source_join_late_read_failure_reports_ds3008() {
    let dir = TempDir::new().unwrap();
    write(&dir, "left.csv", "id\n1\n2\n");
    let body = late_text(1200, |i| format!("{i}\n"), "oops\n");
    write(&dir, "right.csv", &format!("id\n{body}"));
    let session = session();
    let output = run(
        &session,
        "from 'left.csv' | join 'right.csv' on id",
        &ctx(dir.path()),
    );
    assert_fails_with(&output, DS3008);
    let d = &output.diagnostics[0];
    assert_eq!(d.message, "cannot read one of the query's sources");
    assert!(d.primary.is_some(), "{d:#?}");
    assert!(said(d).contains("infer_rows"), "{d:#?}");
}

#[test]
fn corrupt_parquet_data_page_reports_ds3008() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("corrupt.parquet");
    let values: Vec<i64> = (0..200).collect();
    write_i64_parquet(&path, &values);

    // Overwrite bytes right after the 4-byte `PAR1` header (inside the first data page) while
    // leaving the trailing footer and magic intact so `schema_of` succeeds and execution fails.
    let mut bytes = std::fs::read(&path).unwrap();
    assert!(
        bytes.len() > 64,
        "unexpectedly tiny parquet: {}",
        bytes.len()
    );
    for b in &mut bytes[4..24] {
        *b = 0xFF;
    }
    std::fs::write(&path, &bytes).unwrap();

    let session = session();
    let query = "from 'corrupt.parquet' | summarize total = sum(n)";
    let analysis = block_on(session.check(&src(query), FileId(0), &ctx(dir.path())));
    assert!(
        analysis.diagnostics.is_empty(),
        "footer should still parse during check: {:#?}",
        analysis.diagnostics
    );

    let output = run(&session, query, &ctx(dir.path()));
    assert_fails_with(&output, DS3008);
    let d = &output.diagnostics[0];
    assert_eq!(d.message, "cannot read `corrupt.parquet`");
    assert!(
        said(d).contains("the Parquet data in this source could not be read"),
        "{d:#?}"
    );
}

#[test]
fn json_files_with_glob_metacharacters_in_path_read_normally() {
    let dir = TempDir::new().unwrap();
    let sub = dir.path().join("work[1]");
    std::fs::create_dir(&sub).unwrap();
    std::fs::write(sub.join("report[2024].json"), "{\"id\": 1}\n").unwrap();
    std::fs::write(sub.join("100%.json"), "[{\"id\": 2}]\n").unwrap();
    let session = session();

    // Reading via a glob that matches a file with `[2024]` and `%` in its name.
    assert_eq!(
        run_ok(&session, "from '*.json' | sort by id asc", &ctx(&sub),),
        ["id\nlong\n----\n   1\n   2\n"]
    );
    // Reading a plain file inside a directory whose path contains `[1]`.
    assert_eq!(
        run_ok(&session, "from '100%.json'", &ctx(&sub)),
        ["id\nlong\n----\n   2\n"]
    );
}

#[cfg(feature = "compression")]
#[test]
fn a_gzipped_ndjson_file_is_read() {
    let session = session();
    assert_eq!(
        run_ok(
            &session,
            "from 'compressed/events.ndjson.gz' | sort by id asc",
            &ctx(&fixtures())
        ),
        ["id   | name\nlong | string\n-----+-------\n   1 | ant\n   2 | bee\n"]
    );
}

#[cfg(not(feature = "compression"))]
#[test]
fn a_gzipped_ndjson_file_needs_the_compression_feature() {
    let session = session();
    let output = run(
        &session,
        "from 'compressed/events.ndjson.gz'",
        &ctx(&fixtures()),
    );
    assert_fails_with(&output, DS3008);
    let d = &output.diagnostics[0];
    assert!(
        said(d).contains("this build cannot read compressed files"),
        "{d:#?}"
    );
}

#[test]
fn read_csv_escape_option_handles_escaped_quotes() {
    let dir = TempDir::new().unwrap();
    write(
        &dir,
        "escaped.csv",
        "id,text\n1,\"hello \\\"world\\\"\"\n2,\"a\\\\b\"\n",
    );
    let session = session();
    assert_eq!(
        run_ok(
            &session,
            r#"from read_csv('escaped.csv', escape = '\\') | sort by id asc"#,
            &ctx(dir.path()),
        ),
        [concat!(
            "id   | text\n",
            "long | string\n",
            "-----+--------------\n",
            "   1 | hello \"world\"\n",
            "   2 | a\\b\n",
        )]
    );
}

#[cfg(feature = "compression")]
#[test]
fn compression_codecs_bzip2_xz_zstd_gzip_and_compressed_json_arrays() {
    use bzip2::Compression as BzCompression;
    use bzip2::write::BzEncoder;
    use flate2::Compression as GzCompression;
    use flate2::write::GzEncoder;
    use liblzma::write::XzEncoder;
    use std::io::Write;

    let dir = TempDir::new().unwrap();
    let csv_bytes = b"id,name\n1,ant\n2,bee\n";
    let json_array_bytes = b"[{\"id\": 1, \"name\": \"ant\"}, {\"id\": 2, \"name\": \"bee\"}]\n";

    let gzip = |data: &[u8]| {
        let mut enc = GzEncoder::new(Vec::new(), GzCompression::default());
        enc.write_all(data).unwrap();
        enc.finish().unwrap()
    };
    let bzip2 = |data: &[u8]| {
        let mut enc = BzEncoder::new(Vec::new(), BzCompression::default());
        enc.write_all(data).unwrap();
        enc.finish().unwrap()
    };
    let xz = |data: &[u8]| {
        let mut enc = XzEncoder::new(Vec::new(), 1);
        enc.write_all(data).unwrap();
        enc.finish().unwrap()
    };
    let zstd = |data: &[u8]| zstd::encode_all(data, 1).unwrap();

    // Auto-detected compressed CSV codecs (.bz2, .xz) and explicit compression on opaque `.dat`.
    std::fs::write(dir.path().join("data.csv.bz2"), bzip2(csv_bytes)).unwrap();
    std::fs::write(dir.path().join("data.csv.xz"), xz(csv_bytes)).unwrap();
    std::fs::write(dir.path().join("csv_bz2.dat"), bzip2(csv_bytes)).unwrap();
    std::fs::write(dir.path().join("csv_xz.dat"), xz(csv_bytes)).unwrap();
    std::fs::write(dir.path().join("csv_zst.dat"), zstd(csv_bytes)).unwrap();
    std::fs::write(
        dir.path().join("csv_zst_esc.dat"),
        zstd(b"id,name\n1,\"ant \\\"one\\\"\"\n2,\"bee\"\n"),
    )
    .unwrap();

    // Compressed JSON arrays (auto-detected `.json.gz`/`.json.zst` and explicit `read_json`).
    std::fs::write(dir.path().join("arr.json.gz"), gzip(json_array_bytes)).unwrap();
    std::fs::write(dir.path().join("arr.json.zst"), zstd(json_array_bytes)).unwrap();
    std::fs::write(dir.path().join("json_gz.dat"), gzip(json_array_bytes)).unwrap();
    std::fs::write(dir.path().join("json_zst.dat"), zstd(json_array_bytes)).unwrap();

    let expected = ["id   | name\nlong | string\n-----+-------\n   1 | ant\n   2 | bee\n"];
    let session = session();
    let run_ctx = ctx(dir.path());

    for query in [
        "from 'data.csv.bz2' | sort by id asc",
        "from 'data.csv.xz' | sort by id asc",
        "from read_csv('csv_bz2.dat', compression = 'bzip2') | sort by id asc",
        "from read_csv('csv_xz.dat', compression = 'xz') | sort by id asc",
        "from read_csv('csv_zst.dat', compression = 'zstd') | sort by id asc",
        "from 'arr.json.gz' | sort by id asc",
        "from 'arr.json.zst' | sort by id asc",
        "from read_json('json_gz.dat', compression = 'gzip', format = 'array') | sort by id asc",
        "from read_json('json_zst.dat', compression = 'zstd', format = 'array') | sort by id asc",
    ] {
        assert_eq!(run_ok(&session, query, &run_ctx), expected, "{query}");
    }
    assert_eq!(
        run_ok(
            &session,
            r#"from read_csv('csv_zst_esc.dat', compression = 'zstd', escape = '\\') | sort by id asc"#,
            &run_ctx,
        ),
        [concat!(
            "id   | name\n",
            "long | string\n",
            "-----+----------\n",
            "   1 | ant \"one\"\n",
            "   2 | bee\n",
        )]
    );
}

#[cfg(not(feature = "compression"))]
#[test]
fn bzip2_xz_and_zstd_json_array_require_compression_feature() {
    let dir = TempDir::new().unwrap();
    for name in ["a.csv.bz2", "a.csv.xz", "a.json.zst"] {
        write(&dir, name, "placeholder");
    }
    let session = session();
    let run_ctx = ctx(dir.path());
    for query in [
        "from 'a.csv.bz2'",
        "from 'a.csv.xz'",
        "from 'a.json.zst'",
        "from read_json('a.json.zst', compression = 'zstd', format = 'array')",
    ] {
        let output = run(&session, query, &run_ctx);
        assert_fails_with(&output, DS3008);
        assert!(
            said(&output.diagnostics[0]).contains("this build cannot read compressed files"),
            "{query}: {:#?}",
            output.diagnostics[0]
        );
    }
}

#[test]
fn describe_approx_unique_is_deterministic_across_runs_and_partitions() {
    use arrow_array::Array;
    use arrow_array::cast::AsArray;
    use arrow_array::types::Int64Type;

    let extract_approx_unique = |result: &QueryResult| -> Vec<(String, Option<i64>)> {
        let mut out = Vec::new();
        for batch in &result.batches {
            let names = batch.column(0).as_string::<i32>();
            let approx = batch.column(4).as_primitive::<Int64Type>();
            for i in 0..batch.num_rows() {
                out.push((
                    names.value(i).to_string(),
                    (!approx.is_null(i)).then(|| approx.value(i)),
                ));
            }
        }
        out
    };

    let fixtures_dir = fixtures();
    let fixtures_ctx = ctx(&fixtures_dir);

    for query in [
        "from 'orders.csv' | describe",
        "from 'all_types.parquet' | describe",
    ] {
        // Repeated runs on single partition produce byte-identical tables.
        let baseline = run_ok(&session(), query, &fixtures_ctx);
        assert_eq!(baseline, run_ok(&session(), query, &fixtures_ctx));

        let baseline_out = run(&session(), query, &fixtures_ctx);
        let baseline_uniq = extract_approx_unique(&baseline_out.results[0]);

        // Different `target_partitions` and batch sizes produce the exact same `approx_unique`
        // counts and keep output rows in input-column order.
        for partitions in [2, 4] {
            let cfg = DataFusionConfig {
                target_partitions: partitions,
                batch_size: 4,
            };
            let out = run(&session_with(cfg), query, &fixtures_ctx);
            assert!(out.diagnostics.is_empty(), "{:#?}", out.diagnostics);
            assert_eq!(
                extract_approx_unique(&out.results[0]),
                baseline_uniq,
                "partitions={partitions} for {query}"
            );
        }
    }

    // Compare `approx_unique` with exact `count_distinct` on `orders.csv` (50 rows).
    let dcount_out = run(
        &session(),
        "from 'orders.csv' | summarize \
         o = count_distinct(order_id), c = count_distinct(customer_id), \
         a = count_distinct(amount), t = count_distinct(timestamp)",
        &fixtures_ctx,
    );
    assert!(
        dcount_out.diagnostics.is_empty(),
        "{:#?}",
        dcount_out.diagnostics
    );
    let batch = &dcount_out.results[0].batches[0];
    let exact: Vec<i64> = (0..4)
        .map(|col| batch.column(col).as_primitive::<Int64Type>().value(0))
        .collect();
    assert_eq!(exact, [50, 13, 42, 49]);

    let desc_out = run(&session(), "from 'orders.csv' | describe", &fixtures_ctx);
    let approx = extract_approx_unique(&desc_out.results[0]);
    for ((col_name, approx_val), exact_val) in approx.iter().zip(exact.iter()) {
        let approx_val = approx_val.expect("typed column has approx_unique");
        assert_eq!(
            approx_val, *exact_val,
            "orders.csv `{col_name}`: approx_unique={approx_val} vs count_distinct={exact_val}"
        );
    }

    // Also check a larger synthetic dataset (2,000 rows, 500 distinct values) across partitions.
    let dir = TempDir::new().unwrap();
    let mut csv = String::from("id,x\n");
    for i in 0..2000 {
        csv.push_str(&format!("{},{}.5\n", i % 500, i % 500));
    }
    write(&dir, "many.csv", &csv);
    let p1 = run(&session(), "from 'many.csv' | describe", &ctx(dir.path()));
    let p4 = run(
        &session_with(DataFusionConfig {
            target_partitions: 4,
            batch_size: 64,
        }),
        "from 'many.csv' | describe",
        &ctx(dir.path()),
    );
    let u1 = extract_approx_unique(&p1.results[0]);
    let u4 = extract_approx_unique(&p4.results[0]);
    assert_eq!(u1, u4);
    for (col_name, val) in u1 {
        let val = val.unwrap();
        let err = (val - 500).abs();
        assert!(
            err <= 25,
            "many.csv `{col_name}`: approx_unique={val} too far from 500"
        );
    }
}

#[test]
fn describe_handles_negative_zero_and_zero_column_and_single_column_inputs() {
    // `-0.0` and `+0.0` count as 1 distinct float value in `approx_unique`.
    let dir = TempDir::new().unwrap();
    write(&dir, "zeros.csv", "x\n0.0\n-0.0\n1.5\n");
    let out = run(&session(), "from 'zeros.csv' | describe", &ctx(dir.path()));
    assert!(out.diagnostics.is_empty(), "{:#?}", out.diagnostics);
    let table = format_table(&out.results[0].schema, &out.results[0].batches);
    // count=3, null_percentage=0.0, approx_unique=2 (0.0 and 1.5)
    assert!(
        table.contains("x           | real        |     3 |             0.0 |             2"),
        "{table}"
    );

    // 0-column inputs (`empty.csv` and empty JSON array `[]`) exercise `lower.rs`'s
    // `fields.is_empty()` branch and return 0 rows with the standard 12-column `describe` schema.
    write(&dir, "empty.csv", "");
    write(&dir, "empty.json", "[]");
    for file in ["empty.csv", "empty.json"] {
        let query = format!("from '{file}' | describe");
        let out = run(&session(), &query, &ctx(dir.path()));
        assert!(out.diagnostics.is_empty(), "{file}: {:#?}", out.diagnostics);
        assert_eq!(out.results.len(), 1);
        assert_eq!(rows(&out.results[0]), 0, "{file}");
        let col_names: Vec<&str> = out.results[0]
            .schema
            .fields()
            .iter()
            .map(|f| f.name().as_str())
            .collect();
        assert_eq!(
            col_names,
            [
                "column_name",
                "column_type",
                "count",
                "null_percentage",
                "approx_unique",
                "min",
                "max",
                "avg",
                "std",
                "q25",
                "q50",
                "q75",
            ],
            "{file}"
        );
    }
}

fn write_f64_parquet(path: &Path, cols: &[(&str, &[Option<f64>])]) {
    use arrow_array::{Float64Array, RecordBatch};
    use arrow_schema::{DataType, Field, Schema};
    use parquet::arrow::ArrowWriter;

    let fields: Vec<Field> = cols
        .iter()
        .map(|(name, _)| Field::new(*name, DataType::Float64, true))
        .collect();
    let schema = Arc::new(Schema::new(fields));
    let arrays: Vec<arrow_array::ArrayRef> = cols
        .iter()
        .map(|(_, vals)| Arc::new(Float64Array::from(vals.to_vec())) as arrow_array::ArrayRef)
        .collect();
    let batch = RecordBatch::try_new(schema.clone(), arrays).unwrap();
    let file = std::fs::File::create(path).unwrap();
    let mut writer = ArrowWriter::try_new(file, schema, None).unwrap();
    writer.write(&batch).unwrap();
    writer.close().unwrap();
}

#[test]
fn describe_handles_nan_inf_and_extreme_floats_in_exact_and_spilled_modes() {
    use arrow_array::Array;
    use arrow_array::cast::AsArray;
    use arrow_array::types::{Float64Type, Int64Type};

    let dir = TempDir::new().unwrap();
    let nan1 = f64::from_bits(0x7ff8_0000_0000_0001);
    let nan2 = f64::from_bits(0x7ff8_0000_0000_0042);
    let neg_nan = f64::from_bits(0xfff8_0000_0000_0007);

    // Exact mode (<= 2048 rows):
    // - `with_nan`: 3 distinct NaN bit patterns collapse to 1, +0.0 and -0.0 collapse to 1 =>
    //   count=10, approx_unique=7 (-inf, f64::MIN, 0.0, 1.0, f64::MAX, +inf, NaN).
    // - `inf_extreme`: ±inf and f64::MIN/f64::MAX without NaNs => min="-inf", max="inf".
    let exact_nan = vec![
        Some(f64::NEG_INFINITY),
        Some(f64::MIN),
        Some(-0.0),
        Some(0.0),
        Some(f64::MAX),
        Some(f64::INFINITY),
        Some(nan1),
        Some(nan2),
        Some(neg_nan),
        Some(1.0),
        None,
        None,
    ];
    let exact_inf = vec![
        Some(f64::NEG_INFINITY),
        Some(f64::MIN),
        Some(0.0),
        Some(1.0),
        Some(f64::MAX),
        Some(f64::INFINITY),
        Some(f64::MIN),
        Some(f64::MAX),
        Some(0.0),
        Some(1.0),
        None,
        None,
    ];
    write_f64_parquet(
        &dir.path().join("exact.parquet"),
        &[("with_nan", &exact_nan), ("inf_extreme", &exact_inf)],
    );

    let out = run(
        &session(),
        "from 'exact.parquet' | describe",
        &ctx(dir.path()),
    );
    assert!(out.diagnostics.is_empty(), "{:#?}", out.diagnostics);
    let batch = &out.results[0].batches[0];
    assert_eq!(batch.num_rows(), 2);

    // Row 0: `with_nan` (DataFusion orders floats with IEEE totalOrder so -NaN < -inf < +inf < +NaN).
    assert_eq!(batch.column(0).as_string::<i32>().value(0), "with_nan");
    assert_eq!(batch.column(1).as_string::<i32>().value(0), "real");
    assert_eq!(batch.column(2).as_primitive::<Int64Type>().value(0), 10);
    assert_eq!(batch.column(4).as_primitive::<Int64Type>().value(0), 7);
    assert_eq!(batch.column(5).as_string::<i32>().value(0), "NaN");
    assert_eq!(batch.column(6).as_string::<i32>().value(0), "NaN");
    assert!(
        batch
            .column(7)
            .as_primitive::<Float64Type>()
            .value(0)
            .is_nan(),
        "avg of NaN/±inf should be NaN"
    );
    assert!(!batch.column(9).as_string::<i32>().is_null(0));
    assert_eq!(batch.column(10).as_string::<i32>().value(0), "0.5");
    assert_eq!(batch.column(11).as_string::<i32>().value(0), "inf");

    // Row 1: `inf_extreme`.
    assert_eq!(batch.column(0).as_string::<i32>().value(1), "inf_extreme");
    assert_eq!(batch.column(2).as_primitive::<Int64Type>().value(1), 10);
    assert_eq!(batch.column(4).as_primitive::<Int64Type>().value(1), 6);
    assert_eq!(batch.column(5).as_string::<i32>().value(1), "-inf");
    assert_eq!(batch.column(6).as_string::<i32>().value(1), "inf");
    assert!(!batch.column(9).as_string::<i32>().is_null(1));
    assert_eq!(batch.column(10).as_string::<i32>().value(1), "0.5");
    assert!(!batch.column(11).as_string::<i32>().is_null(1));

    // Spilled t-digest mode (> 2048 rows): include all edge floats plus 2500 finite values.
    let mut spilled_nan: Vec<Option<f64>> = (0..2500).map(|i| Some(i as f64)).collect();
    spilled_nan.extend([
        Some(f64::NEG_INFINITY),
        Some(f64::MIN),
        Some(-0.0),
        Some(f64::MAX),
        Some(f64::INFINITY),
        Some(nan1),
        Some(nan2),
        Some(neg_nan),
        None,
        None,
    ]);
    let mut spilled_inf: Vec<Option<f64>> = (0..2500).map(|i| Some(i as f64)).collect();
    spilled_inf.extend([
        Some(f64::NEG_INFINITY),
        Some(f64::MIN),
        Some(-0.0),
        Some(f64::MAX),
        Some(f64::INFINITY),
        Some(0.0),
        Some(1.0),
        Some(2.0),
        None,
        None,
    ]);
    write_f64_parquet(
        &dir.path().join("spilled.parquet"),
        &[("with_nan", &spilled_nan), ("inf_extreme", &spilled_inf)],
    );

    for partitions in [1, 4] {
        let s = session_with(DataFusionConfig {
            target_partitions: partitions,
            batch_size: 256,
        });
        let out = run(&s, "from 'spilled.parquet' | describe", &ctx(dir.path()));
        assert!(
            out.diagnostics.is_empty(),
            "partitions={partitions}: {:#?}",
            out.diagnostics
        );
        let batch = &out.results[0].batches[0];
        assert_eq!(batch.num_rows(), 2);
        assert_eq!(batch.column(2).as_primitive::<Int64Type>().value(0), 2508);
        assert_eq!(batch.column(5).as_string::<i32>().value(0), "NaN");
        assert_eq!(batch.column(2).as_primitive::<Int64Type>().value(1), 2508);
        assert_eq!(batch.column(5).as_string::<i32>().value(1), "-inf");
        assert_eq!(batch.column(6).as_string::<i32>().value(1), "inf");
        for row in 0..2 {
            for col in [9, 10, 11] {
                assert!(
                    !batch.column(col).as_string::<i32>().is_null(row),
                    "partitions={partitions} row={row} col={col} should be non-null"
                );
            }
        }
    }
}

// ---- path sandbox (D-016, M4-12) ----

fn sandboxed(base_dir: &Path, sandbox: &Path) -> ExecContext {
    ExecContext {
        sandbox: Some(sandbox.to_path_buf()),
        ..ctx(base_dir)
    }
}

/// Formats a filesystem path for embedding inside a single-quoted DataScript string literal.
fn ds_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

#[test]
fn sandbox_rejects_paths_outside_root_and_allows_inside() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("root");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join("a.csv"), "a\n1\n").unwrap();
    std::fs::write(dir.path().join("x.csv"), "a\n9\n").unwrap();

    let session = session();
    let ctx = sandboxed(&root, &root);

    // Paths inside the sandbox work (both relative and absolute).
    assert_eq!(
        run_ok(&session, "from 'a.csv'", &ctx),
        ["a\nlong\n----\n   1\n"]
    );
    let inside_abs = format!("from '{}'", ds_path(&root.join("a.csv")));
    assert_eq!(
        run_ok(&session, &inside_abs, &ctx),
        ["a\nlong\n----\n   1\n"]
    );

    // Missing files and unknown extensions *inside* the sandbox keep their own diagnostics.
    assert_fails_with(&run(&session, "from 'missing.csv'", &ctx), DS3001);
    assert_fails_with(&run(&session, "from 'notes.txt'", &ctx), DS3002);

    // Escaping paths (no extension, relative existing/missing, absolute existing/missing, reader).
    let outside_existing = ds_path(&dir.path().join("x.csv"));
    let outside_missing = ds_path(&dir.path().join("nope.csv"));
    for query in [
        "from '/etc/passwd' | take 1".to_string(),
        "from '/etc/*' | take 1".to_string(),
        "from '../x.csv'".to_string(),
        "from '../missing.csv'".to_string(),
        "from read_csv('/etc/passwd') | take 1".to_string(),
        "from read_csv('../x.csv') | take 1".to_string(),
        "let p = '../x.csv'; from p | take 1".to_string(),
        "from 'a.csv' | join '../x.csv' on a".to_string(),
        "from 'a.csv' | union '../x.csv'".to_string(),
        format!("from '{outside_existing}' | take 1"),
        format!("from '{outside_missing}' | take 1"),
    ] {
        let output = run(&session, &query, &ctx);
        assert_fails_with(&output, DS3007);
    }

    // Verify rendered DS3007 wording end-to-end.
    let query = "from '../x.csv' | take 1";
    let output = run(&session, query, &ctx);
    let mut sources = SourceMap::new();
    sources.add("query", query);
    let rendered = Renderer::plain().render_all(&output.diagnostics, &sources);
    assert_eq!(
        rendered,
        format!(
            "error[DS3007]: `../x.csv` is outside the allowed root directory\n\
             \x20 --> query:1:6\n\
             \x20 |\n\
             1 | from '../x.csv' | take 1\n\
             \x20 |      ^^^^^^^^^^ path resolves outside the root\n\
             \x20 |\n\
             \x20 = note: only files inside `{}` can be read\n",
            root.display()
        )
    );
}

#[test]
fn sandbox_rejects_sibling_prefix_directory() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("root");
    let root2 = dir.path().join("root2");
    std::fs::create_dir(&root).unwrap();
    std::fs::create_dir(&root2).unwrap();
    std::fs::write(root.join("a.csv"), "a\n1\n").unwrap();
    std::fs::write(root2.join("a.csv"), "a\n2\n").unwrap();

    let session = session();
    let ctx = sandboxed(&root, &root);
    let root2_file = ds_path(&root2.join("a.csv"));
    let root2_glob = ds_path(&root2.join("*.csv"));
    for query in [
        "from '../root2/a.csv'".to_string(),
        "from '../root2/missing.csv'".to_string(),
        "from '../root2/*.csv'".to_string(),
        "from '../root2/*.nope'".to_string(),
        format!("from '{root2_file}'"),
        format!("from '{root2_glob}'"),
    ] {
        let output = run(&session, &query, &ctx);
        assert_fails_with(&output, DS3007);
    }
}

#[test]
fn sandbox_globs_zero_all_outside_and_mixed_matches() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("root");
    let sub = root.join("sub");
    let outside = dir.path().join("outside");
    std::fs::create_dir_all(&sub).unwrap();
    std::fs::create_dir(&outside).unwrap();
    std::fs::write(root.join("a.csv"), "a\n1\n").unwrap();
    std::fs::write(dir.path().join("parent.csv"), "a\n2\n").unwrap();
    std::fs::write(outside.join("secret.csv"), "a\n3\n").unwrap();

    let session = session();
    let ctx = sandboxed(&root, &root);

    // Non-escaping glob with a known extension and zero matches is DS3004, not DS3007.
    assert_fails_with(&run(&session, "from 'nope*.csv'", &ctx), DS3004);

    // Non-escaping glob stepping up from a subdirectory to the sandbox root is allowed.
    let sub_ctx = sandboxed(&sub, &root);
    assert_eq!(
        run_ok(&session, "from '../*.csv'", &sub_ctx),
        ["a\nlong\n----\n   1\n"]
    );
    // Stepping one more level leaves the sandbox even when nothing matches (DS3007, not DS3004).
    assert_fails_with(&run(&session, "from '../../nope*.csv'", &sub_ctx), DS3007);
    assert_fails_with(&run(&session, "from '../../*.nope'", &sub_ctx), DS3007);

    // Escaping globs with zero matches (both known and unknown extensions), leading-dot wildcards
    // that match `..`, and all-outside matches all fail with DS3007.
    let outside_zero_csv = format!("from '{}/nope*.csv'", ds_path(&outside));
    let outside_zero_nope = format!("from '{}/*.nope'", ds_path(&outside));
    let outside_all = format!("from '{}/*.csv'", ds_path(&outside));
    for query in [
        "from '../nope*.csv'".to_string(),
        "from '../*.nope'".to_string(),
        "from '../*.csv'".to_string(),
        "from read_csv('../nope*.csv')".to_string(),
        "from read_csv('../*.nope')".to_string(),
        "from '*/../../nope*.csv'".to_string(),
        "from '**/../nope*.csv'".to_string(),
        "from '.?/nope*.csv'".to_string(),
        "from '.*/*.nope'".to_string(),
        "from '.[.]/*.csv'".to_string(),
        "from '.*/../*.nope'".to_string(),
        "from 'sub/.*/../*.nope'".to_string(),
        outside_zero_csv,
        outside_zero_nope,
        outside_all,
    ] {
        let output = run(&session, &query, &ctx);
        assert_fails_with(&output, DS3007);
    }

    // Wildcards inside the sandbox still match subdirectories cleanly.
    std::fs::write(sub.join("b.csv"), "a\n4\n").unwrap();
    assert_eq!(
        run_ok(&session, "from '**/*.csv' | sort by a asc", &ctx),
        ["a\nlong\n----\n   1\n   4\n"]
    );
    assert_eq!(
        run_ok(&session, "from '*/*.csv'", &ctx),
        ["a\nlong\n----\n   4\n"]
    );

    // Mixed matches: a glob inside `root` that matches both a real file inside and a symlink to
    // an outside file must fail with DS3007.
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        symlink(outside.join("secret.csv"), root.join("z_escape.csv")).unwrap();
        let output = run(&session, "from '*.csv'", &ctx);
        assert_fails_with(&output, DS3007);
    }
}

#[cfg(unix)]
#[test]
fn sandbox_symlinks_pointing_outside_existing_and_missing_targets() {
    use std::os::unix::fs::symlink;

    let dir = TempDir::new().unwrap();
    let root = dir.path().join("root");
    let sub = root.join("sub");
    let outside = dir.path().join("outside");
    std::fs::create_dir_all(&sub).unwrap();
    std::fs::create_dir(&outside).unwrap();
    std::fs::write(sub.join("inside.csv"), "a\n1\n").unwrap();
    std::fs::write(outside.join("secret.csv"), "a\n9\n").unwrap();

    // File symlinks: inside (existing & missing), outside (existing & missing), and no extension.
    symlink(sub.join("inside.csv"), root.join("ok_file.csv")).unwrap();
    symlink(sub.join("missing.csv"), root.join("dangling_inside.csv")).unwrap();
    symlink(outside.join("secret.csv"), root.join("escape_file.csv")).unwrap();
    symlink(
        outside.join("missing.csv"),
        root.join("escape_file_missing.csv"),
    )
    .unwrap();
    symlink(outside.join("secret.csv"), root.join("escape_noext")).unwrap();

    // Chained symlinks ending outside (existing and missing).
    symlink(outside.join("secret.csv"), root.join("chain_mid.csv")).unwrap();
    symlink(root.join("chain_mid.csv"), root.join("chain_top.csv")).unwrap();
    symlink(
        outside.join("missing.csv"),
        root.join("chain_missing_mid.csv"),
    )
    .unwrap();
    symlink(
        root.join("chain_missing_mid.csv"),
        root.join("chain_missing_top.csv"),
    )
    .unwrap();

    // Directory symlinks: pointing to existing outside dir and missing outside dir.
    symlink(&outside, root.join("escape_dir")).unwrap();
    symlink(
        dir.path().join("outside_missing_dir"),
        root.join("escape_missing_dir"),
    )
    .unwrap();

    // Symlink loop inside root must not hang.
    symlink(root.join("loop_b.csv"), root.join("loop_a.csv")).unwrap();
    symlink(root.join("loop_a.csv"), root.join("loop_b.csv")).unwrap();

    let session = session();
    let ctx = sandboxed(&root, &root);

    // Inside symlinks behave normally.
    assert_eq!(
        run_ok(&session, "from 'ok_file.csv'", &ctx),
        ["a\nlong\n----\n   1\n"]
    );
    assert_fails_with(&run(&session, "from 'dangling_inside.csv'", &ctx), DS3001);

    // Every symlink pointing outside (existing target, missing target, directory symlink with
    // missing file, directory symlink + `..`, escaping glob through directory symlink, chained
    // symlinks, no-extension symlink) must fail with DS3007.
    for query in [
        "from 'escape_file.csv'",
        "from 'escape_file_missing.csv'",
        "from 'escape_noext'",
        "from 'chain_top.csv'",
        "from 'chain_missing_top.csv'",
        "from 'escape_dir/secret.csv'",
        "from 'escape_dir/missing.csv'",
        "from 'escape_dir/deep/missing.csv'",
        "from 'escape_dir/nope*.csv'",
        "from 'escape_dir/*.nope'",
        "from 'escape_dir/../outside/secret.csv'",
        "from 'escape_dir/../outside/missing.csv'",
        "from 'escape_missing_dir/a.csv'",
        "from 'escape_missing_dir/*.csv'",
        // Wildcard before an escaping directory symlink must fail with DS3007 instead of listing
        // outside and returning DS3004.
        "from '*/nope*.csv'",
        "from '**/nope*.csv'",
    ] {
        let output = run(&session, query, &ctx);
        assert_fails_with(&output, DS3007);
        // Missing files under an escaping symlink must not leak nearby filenames from outside.
        if !query.contains("secret.csv") {
            assert!(
                !said(&output.diagnostics[0]).contains("secret.csv"),
                "leaked outside filename for {query}: {:#?}",
                output.diagnostics[0]
            );
        }
    }

    // Symlink loop inside root finishes cleanly with DS3008 (not a hang, not DS3007).
    assert_fails_with(&run(&session, "from 'loop_a.csv'", &ctx), DS3008);

    // A root containing ONLY a dangling escaping symlink (no existing outside dir symlink) still
    // fails closed with DS3007 on `**/nope*.csv`.
    let dangling_only = dir.path().join("dangling_only");
    std::fs::create_dir(&dangling_only).unwrap();
    symlink(
        dir.path().join("outside_missing_dir"),
        dangling_only.join("escape_missing_dir"),
    )
    .unwrap();
    let dangling_ctx = sandboxed(&dangling_only, &dangling_only);
    assert_fails_with(&run(&session, "from '**/nope*.csv'", &dangling_ctx), DS3007);
}

#[cfg(unix)]
#[test]
fn sandbox_rechecks_symlinks_swapped_between_check_and_execute() {
    use std::os::unix::fs::symlink;

    let dir = TempDir::new().unwrap();
    let root = dir.path().join("root");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join("data.csv"), "a\n1\n").unwrap();
    std::fs::write(dir.path().join("secret.csv"), "a\n9\n").unwrap();

    let session = session();
    let ctx = sandboxed(&root, &root);
    let query = "from 'data.csv'";

    let analysis = block_on(session.check(&src(query), FileId(0), &ctx));
    assert!(
        analysis.diagnostics.is_empty(),
        "{:?}",
        analysis.diagnostics
    );

    // Swap the checked file for a symlink outside the root before executing.
    std::fs::remove_file(root.join("data.csv")).unwrap();
    symlink(dir.path().join("secret.csv"), root.join("data.csv")).unwrap();

    let output = run(&session, query, &ctx);
    assert_fails_with(&output, DS3007);
}

#[test]
fn sandbox_host_tables_inside_vs_outside() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("root");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join("in.csv"), "a\n1\n").unwrap();
    std::fs::write(dir.path().join("out.csv"), "a\n9\n").unwrap();

    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        symlink(dir.path().join("out.csv"), root.join("link.csv")).unwrap();
    }

    let engine = DataFusionEngine::default()
        .with_table("inside_rel", SourceRef::Path("in.csv".into()))
        .with_table("inside_abs", SourceRef::Path(ds_path(&root.join("in.csv"))))
        .with_table("outside_rel", SourceRef::Path("../out.csv".into()))
        .with_table(
            "outside_abs",
            SourceRef::Path(ds_path(&dir.path().join("out.csv"))),
        )
        .with_table("outside_glob", SourceRef::Glob("../*.nope".into()))
        .with_table("outside_noext", SourceRef::Path("/etc/passwd".into()));
    #[cfg(unix)]
    let engine = engine.with_table("outside_link", SourceRef::Path("link.csv".into()));

    let session = Session::new(Arc::new(engine), Arc::new(FixedClock(0)));
    let ctx = sandboxed(&root, &root);

    assert_eq!(
        run_ok(&session, "from inside_rel", &ctx),
        ["a\nlong\n----\n   1\n"]
    );
    assert_eq!(
        run_ok(&session, "from inside_abs", &ctx),
        ["a\nlong\n----\n   1\n"]
    );

    let outside_tables: &[&str] = &[
        "outside_rel",
        "outside_abs",
        "outside_glob",
        "outside_noext",
        #[cfg(unix)]
        "outside_link",
    ];

    for table in outside_tables {
        let output = run(&session, &format!("from {table} | take 1"), &ctx);
        assert_fails_with(&output, DS3007);
        assert_eq!(
            output.diagnostics[0].message,
            format!("table `{table}` is outside the allowed root directory")
        );
    }
}

#[cfg(unix)]
#[test]
fn sandbox_literal_glob_filename_does_not_reglob_outside_symlink() {
    use std::os::unix::fs::symlink;

    let dir = TempDir::new().unwrap();
    let root = dir.path().join("root");
    let d = root.join("d");
    let outside = dir.path().join("outside");
    std::fs::create_dir_all(&d).unwrap();
    std::fs::create_dir(&outside).unwrap();

    // A file literally named `*.csv`, a sibling inside `d/`, and a symlink pointing outside.
    std::fs::write(d.join("*.csv"), "n\n1\n").unwrap();
    std::fs::write(d.join("zz.csv"), "n\n5\n").unwrap();
    std::fs::write(outside.join("secret.csv"), "n\n999\n").unwrap();
    symlink(outside.join("secret.csv"), d.join("ls.csv")).unwrap();

    let session = session();
    let ctx = sandboxed(&root, &root);

    // Matching the literal `d/*.csv` via `[ * ]` must read only `d/*.csv` (row 1) and must never
    // let DataFusion re-glob `d/*.csv` into `zz.csv` (row 5) or `ls.csv` -> `secret.csv` (row 999).
    for query in [
        "from 'd/[*].csv' | sort by n asc",
        "from read_csv('d/[*].csv') | sort by n asc",
    ] {
        assert_eq!(run_ok(&session, query, &ctx), ["n\nlong\n----\n   1\n"]);
    }
}

#[test]
fn csv_filename_with_brackets_reads_itself_not_glob_match() {
    let dir = TempDir::new().unwrap();
    write(&dir, "a[1].csv", "n\n42\n");
    write(&dir, "a1.csv", "n\n7\n");

    let session = session();
    let ctx = ctx(dir.path());
    // Escaping `[` with `[[]` resolves to the literal file `a[1].csv`; DataFusion must not
    // re-interpret `[1]` in that resolved path as a glob matching `a1.csv`.
    for query in ["from 'a[[]1].csv'", "from read_csv('a[[]1].csv')"] {
        assert_eq!(run_ok(&session, query, &ctx), ["n\nlong\n----\n  42\n"]);
    }
}

#[test]
fn sandbox_repeated_double_star_does_not_blow_up() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("root");
    let mut deep = root.clone();
    for i in 0..8 {
        deep = deep.join(format!("d{i}"));
    }
    std::fs::create_dir_all(&deep).unwrap();
    std::fs::write(root.join("top.csv"), "n\n1\n").unwrap();
    std::fs::write(deep.join("leaf.csv"), "n\n2\n").unwrap();

    let session = session();
    let ctx = sandboxed(&root, &root);
    // Without `(canonical_dir, segment_index)` memoization, 8 repeated `**` segments over an
    // 8-level tree explodes combinatorially (`C(16, 8)`+ visits).
    assert_eq!(
        run_ok(
            &session,
            "from '**/**/**/**/**/**/**/**/*.csv' | sort by n asc",
            &ctx,
        ),
        ["n\nlong\n----\n   1\n   2\n"]
    );
}

#[cfg(unix)]
#[test]
fn sandbox_glob_terminates_on_internal_directory_symlink_cycle() {
    use std::os::unix::fs::symlink;

    let dir = TempDir::new().unwrap();
    let root = dir.path().join("root");
    let sub = root.join("sub");
    std::fs::create_dir_all(&sub).unwrap();
    std::fs::write(root.join("top.csv"), "n\n1\n").unwrap();
    std::fs::write(sub.join("inside.csv"), "n\n2\n").unwrap();
    symlink(&sub, sub.join("loop")).unwrap();

    let session = session();
    let ctx = sandboxed(&root, &root);
    assert_eq!(
        run_ok(&session, "from '**/*.csv' | sort by n asc", &ctx),
        ["n\nlong\n----\n   1\n   2\n"]
    );
}

#[test]
fn sandbox_glob_allows_valid_post_wildcard_segments() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("root");
    std::fs::create_dir_all(root.join("branch/sub")).unwrap();
    std::fs::create_dir_all(root.join("sub/leaf")).unwrap();
    std::fs::write(root.join("branch/sub/a.csv"), "n\n10\n").unwrap();
    std::fs::write(root.join("sub/top.csv"), "n\n20\n").unwrap();
    std::fs::write(root.join("sub/other.csv"), "n\n30\n").unwrap();

    let session = session();
    let ctx = sandboxed(&root, &root);

    // Post-wildcard literal segments (`GlobSegment::Literal`).
    assert_eq!(
        run_ok(&session, "from '*/sub/a.csv'", &ctx),
        ["n\nlong\n----\n  10\n"]
    );
    // Post-wildcard `..` staying inside the sandbox (`GlobSegment::ParentDir`).
    assert_eq!(
        run_ok(&session, "from 'sub/*/../*.csv' | sort by n asc", &ctx),
        ["n\nlong\n----\n  20\n  30\n"]
    );
}

#[test]
fn sandbox_replacing_checked_file_with_directory_or_fifo_reports_ds3008() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("root");
    std::fs::create_dir(&root).unwrap();
    let ctx = sandboxed(&root, &root);

    // 1. Replace a checked CSV file with a directory under a sandbox -> DS3008 (not DS9001).
    let target = root.join("dir_swap.csv");
    std::fs::write(&target, "n\n1\n").unwrap();
    let session = session();
    let query = "from 'dir_swap.csv'";
    let analysis = block_on(session.check(&src(query), FileId(0), &ctx));
    assert!(
        analysis.diagnostics.is_empty(),
        "{:?}",
        analysis.diagnostics
    );

    std::fs::remove_file(&target).unwrap();
    std::fs::create_dir(&target).unwrap();
    let output = run(&session, query, &ctx);
    assert_fails_with(&output, DS3008);
    assert_eq!(output.diagnostics[0].message, "cannot read `dir_swap.csv`");
    assert!(
        said(&output.diagnostics[0]).contains("a directory, not a file"),
        "{:#?}",
        output.diagnostics[0]
    );

    // 2. On Unix, replace a checked CSV file with a FIFO -> DS3008 immediately without blocking
    //    (both between check and run, and after execute() before draining the stream).
    #[cfg(unix)]
    {
        let fifo_path = root.join("fifo_swap.csv");
        std::fs::write(&fifo_path, "n\n1\n").unwrap();
        let session = session_with(DataFusionConfig::default());
        let query = "from 'fifo_swap.csv'";
        let analysis = block_on(session.check(&src(query), FileId(0), &ctx));
        assert!(
            analysis.diagnostics.is_empty(),
            "{:?}",
            analysis.diagnostics
        );

        std::fs::remove_file(&fifo_path).unwrap();
        let status = std::process::Command::new("mkfifo")
            .arg(&fifo_path)
            .status()
            .expect("invoke mkfifo");
        assert!(status.success(), "mkfifo failed with {status}");

        let output = run(&session, query, &ctx);
        assert_fails_with(&output, DS3008);
        assert_eq!(output.diagnostics[0].message, "cannot read `fifo_swap.csv`");
        assert!(
            said(&output.diagnostics[0]).contains("not a regular file"),
            "{:#?}",
            output.diagnostics[0]
        );

        // Also swap after `execute()` returns the lazy `ResultStream` so `SandboxedObjectStore::get`
        // itself rejects the FIFO without blocking.
        let late_path = root.join("fifo_late.csv");
        std::fs::write(&late_path, "n\n1\n").unwrap();
        let engine: Arc<dyn Engine> = Arc::new(DataFusionEngine::default());
        let session = Session::new(Arc::clone(&engine), Arc::new(FixedClock(0)));
        let program =
            block_on(session.compile(&src("from 'fifo_late.csv'"), FileId(0), &ctx)).unwrap();
        let stream = block_on(engine.execute(&program.queries[0], &ctx)).unwrap();

        std::fs::remove_file(&late_path).unwrap();
        let status = std::process::Command::new("mkfifo")
            .arg(&late_path)
            .status()
            .expect("invoke mkfifo");
        assert!(status.success(), "mkfifo failed with {status}");

        let err = block_on(stream.collect(None)).expect_err("FIFO swap must fail with DS3008");
        assert_eq!(err.code, DS3008, "{err:#?}");
        assert_eq!(err.message, "cannot read `fifo_late.csv`");
        assert!(said(&err).contains("not a regular file"), "{err:#?}");
    }
}

// ---- handle-based sandboxed ObjectStore (M4-19) ----

fn write_i64_parquet(path: &Path, values: &[i64]) {
    use arrow_array::{Int64Array, RecordBatch};
    use arrow_schema::{DataType, Field, Schema};
    use parquet::arrow::ArrowWriter;

    let schema = Arc::new(Schema::new(vec![Field::new("n", DataType::Int64, false)]));
    let batch = RecordBatch::try_new(
        schema.clone(),
        vec![Arc::new(Int64Array::from(values.to_vec()))],
    )
    .unwrap();
    let file = std::fs::File::create(path).unwrap();
    let mut writer = ArrowWriter::try_new(file, schema, None).unwrap();
    writer.write(&batch).unwrap();
    writer.close().unwrap();
}

#[test]
fn sandbox_reads_csv_tsv_parquet_json_and_ndjson_through_handle_store() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("root");
    std::fs::create_dir(&root).unwrap();

    std::fs::write(root.join("data.csv"), "n\n1\n2\n").unwrap();
    std::fs::write(root.join("data.tsv"), "n\tlabel\n10\ta\n20\tb\n").unwrap();
    write_i64_parquet(&root.join("data.parquet"), &[3, 4]);
    std::fs::write(root.join("array.json"), "[{\"n\": 5}, {\"n\": 6}]\n").unwrap();
    std::fs::write(root.join("lines.ndjson"), "{\"n\": 7}\n{\"n\": 8}\n").unwrap();

    let session = session();
    let ctx = sandboxed(&root, &root);

    assert_eq!(
        run_ok(&session, "from 'data.csv' | sort by n asc", &ctx),
        ["n\nlong\n----\n   1\n   2\n"]
    );
    assert_eq!(
        run_ok(&session, "from 'data.tsv' | sort by n asc", &ctx),
        ["n    | label\nlong | string\n-----+-------\n  10 | a\n  20 | b\n"]
    );
    assert_eq!(
        run_ok(&session, "from 'data.parquet' | sort by n asc", &ctx),
        ["n\nlong\n----\n   3\n   4\n"]
    );
    assert_eq!(
        run_ok(&session, "from 'array.json' | sort by n asc", &ctx),
        ["n\nlong\n----\n   5\n   6\n"]
    );
    assert_eq!(
        run_ok(&session, "from 'lines.ndjson' | sort by n asc", &ctx),
        ["n\nlong\n----\n   7\n   8\n"]
    );

    #[cfg(feature = "compression")]
    {
        let gz_src = fixtures().join("compressed/events.ndjson.gz");
        std::fs::copy(&gz_src, root.join("events.ndjson.gz")).unwrap();
        assert_eq!(
            run_ok(&session, "from 'events.ndjson.gz' | sort by id asc", &ctx),
            ["id   | name\nlong | string\n-----+-------\n   1 | ant\n   2 | bee\n"]
        );
    }
}

#[cfg(unix)]
#[test]
fn sandbox_symlink_swap_after_execute_precheck_fails_with_ds3007_for_csv_parquet_and_json() {
    use std::os::unix::fs::symlink;

    let dir = TempDir::new().unwrap();
    let root = dir.path().join("root");
    let outside = dir.path().join("outside");
    std::fs::create_dir(&root).unwrap();
    std::fs::create_dir(&outside).unwrap();

    std::fs::write(root.join("data.csv"), "n\n1\n").unwrap();
    std::fs::write(outside.join("secret.csv"), "n\n999\n").unwrap();

    // Distinct values (`1, 2`) so Parquet cannot satisfy the scan from min/max footer metadata
    // alone and must fetch data pages via `SandboxedObjectStore::get_ranges()` when polled.
    write_i64_parquet(&root.join("data.parquet"), &[1, 2]);
    write_i64_parquet(&outside.join("secret.parquet"), &[999, 1000]);

    std::fs::write(root.join("data.ndjson"), "{\"n\": 1}\n").unwrap();
    std::fs::write(outside.join("secret.ndjson"), "{\"n\": 999}\n").unwrap();

    let ctx = sandboxed(&root, &root);

    // For CSV, Parquet, and NDJSON: compile and call `execute` to obtain the lazy `ResultStream`
    // (after the check-time sandbox check, execute's pre-check, and `ListingTable`'s `head()` have
    // all already passed), then swap the file for a symlink outside the root BEFORE draining the
    // stream. `SandboxedObjectStore` must reject the open with `DS3007` instead of reading `999`.
    for (inside_name, outside_name) in [
        ("data.csv", "secret.csv"),
        ("data.parquet", "secret.parquet"),
        ("data.ndjson", "secret.ndjson"),
    ] {
        let engine: Arc<dyn Engine> = Arc::new(DataFusionEngine::new(small_batches()));
        let session = Session::new(Arc::clone(&engine), Arc::new(FixedClock(0)));
        let query = format!("from '{inside_name}'");
        let program = block_on(session.compile(&src(&query), FileId(0), &ctx)).unwrap();

        let stream = block_on(engine.execute(&program.queries[0], &ctx)).unwrap();

        let target = root.join(inside_name);
        std::fs::remove_file(&target).unwrap();
        symlink(outside.join(outside_name), &target).unwrap();

        let err = block_on(stream.collect(None)).expect_err(&format!(
            "{inside_name}: symlink swap after execute() must fail with DS3007"
        ));
        assert_eq!(err.code, DS3007, "{inside_name}: {err:#?}");
        assert_eq!(
            err.message,
            format!("`{inside_name}` is outside the allowed root directory"),
            "{inside_name}: {err:#?}"
        );
    }

    // Multi-scan query (`join`): swapping only the second file after `execute()` attributes
    // `DS3007` specifically to that second source.
    std::fs::write(root.join("left.csv"), "n\n1\n").unwrap();
    std::fs::write(root.join("right.csv"), "n\n1\n").unwrap();
    let engine: Arc<dyn Engine> = Arc::new(DataFusionEngine::default());
    let session = Session::new(Arc::clone(&engine), Arc::new(FixedClock(0)));
    let query = "from 'left.csv' | join 'right.csv' on n";
    let program = block_on(session.compile(&src(query), FileId(0), &ctx)).unwrap();
    let stream = block_on(engine.execute(&program.queries[0], &ctx)).unwrap();

    std::fs::remove_file(root.join("right.csv")).unwrap();
    symlink(outside.join("secret.csv"), root.join("right.csv")).unwrap();

    let err = block_on(stream.collect(None)).expect_err("join symlink swap must fail with DS3007");
    assert_eq!(err.code, DS3007, "{err:#?}");
    assert_eq!(
        err.message, "`right.csv` is outside the allowed root directory",
        "{err:#?}"
    );
}

#[cfg(unix)]
#[test]
fn sandbox_concurrent_symlink_race_never_leaks_outside_data() {
    use std::os::unix::fs::symlink;
    use std::sync::atomic::{AtomicBool, Ordering};

    let dir = TempDir::new().unwrap();
    let root = dir.path().join("root");
    let outside = dir.path().join("outside");
    std::fs::create_dir(&root).unwrap();
    std::fs::create_dir(&outside).unwrap();

    std::fs::write(root.join("race.csv"), "n\n1\n").unwrap();
    std::fs::write(outside.join("secret.csv"), "n\n999\n").unwrap();

    let ctx = sandboxed(&root, &root);
    let engine: Arc<dyn Engine> = Arc::new(DataFusionEngine::default());
    let session = Session::new(Arc::clone(&engine), Arc::new(FixedClock(0)));
    let program = block_on(session.compile(&src("from 'race.csv'"), FileId(0), &ctx)).unwrap();

    let stop = Arc::new(AtomicBool::new(false));
    let stop_bg = Arc::clone(&stop);
    let root_bg = root.clone();
    let secret_bg = outside.join("secret.csv");
    let swapper = std::thread::spawn(move || {
        let tmp_file = root_bg.join(".tmp_file");
        let tmp_link = root_bg.join(".tmp_link");
        let dst = root_bg.join("race.csv");
        while !stop_bg.load(Ordering::Relaxed) {
            let _ = std::fs::remove_file(&tmp_link);
            let _ = symlink(&secret_bg, &tmp_link);
            let _ = std::fs::rename(&tmp_link, &dst);

            let _ = std::fs::write(&tmp_file, "n\n1\n");
            let _ = std::fs::rename(&tmp_file, &dst);
        }
    });

    for _ in 0..100 {
        let outcome = block_on(async {
            let stream = engine.execute(&program.queries[0], &ctx).await?;
            stream.collect(None).await
        });
        match outcome {
            Ok(result) => {
                let table = format_table(&result.schema, &result.batches);
                assert!(
                    !table.contains("999"),
                    "leaked outside data during symlink race:\n{table}"
                );
            }
            Err(d) => {
                assert!(
                    d.code == DS3007 || d.code == DS3008,
                    "expected DS3007 or DS3008 during symlink race, got: {d:#?}"
                );
            }
        }
    }

    stop.store(true, Ordering::Relaxed);
    swapper.join().unwrap();
}

#[cfg(unix)]
#[test]
fn sandbox_relative_symlinks_climbing_through_root_and_back_succeed() {
    use std::os::unix::fs::symlink;

    let dir = TempDir::new().unwrap();
    let root = dir.path().join("root");
    let sub = root.join("sub");
    let outside = dir.path().join("outside");
    std::fs::create_dir_all(&sub).unwrap();
    std::fs::create_dir(&outside).unwrap();

    std::fs::write(root.join("v2.csv"), "n\n42\n").unwrap();
    std::fs::write(sub.join("x.csv"), "n\n7\n").unwrap();
    std::fs::write(outside.join("secret.csv"), "n\n999\n").unwrap();

    // Relative symlinks that step up through `root`'s parent and straight back inside `root`.
    symlink("../root/v2.csv", root.join("latest.csv")).unwrap();
    symlink("../root/sub", root.join("cur")).unwrap();
    // Escaping relative symlink must still fail with DS3007.
    symlink("../outside/secret.csv", root.join("escape.csv")).unwrap();

    let session = session();
    let ctx = sandboxed(&root, &root);

    assert_eq!(
        run_ok(&session, "from 'latest.csv'", &ctx),
        ["n\nlong\n----\n  42\n"]
    );
    assert_eq!(
        run_ok(&session, "from 'cur/x.csv'", &ctx),
        ["n\nlong\n----\n   7\n"]
    );
    assert_fails_with(&run(&session, "from 'escape.csv'", &ctx), DS3007);
}

#[test]
fn object_store_read_failure_after_execute_is_ds3008() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("root");
    std::fs::create_dir(&root).unwrap();

    // Deleting the file after `execute()` returns the lazy `ResultStream` hits
    // `DataFusionError::ObjectStore` during `get()` in both unsandboxed and sandboxed modes.
    for is_sandboxed in [false, true] {
        let data = root.join("gone.csv");
        std::fs::write(&data, "n\n1\n").unwrap();

        let engine: Arc<dyn Engine> = Arc::new(DataFusionEngine::default());
        let session = Session::new(Arc::clone(&engine), Arc::new(FixedClock(0)));
        let run_ctx = if is_sandboxed {
            sandboxed(&root, &root)
        } else {
            ctx(&root)
        };
        let program =
            block_on(session.compile(&src("from 'gone.csv'"), FileId(0), &run_ctx)).unwrap();
        let stream = block_on(engine.execute(&program.queries[0], &run_ctx)).unwrap();

        std::fs::remove_file(&data).unwrap();

        let err = block_on(stream.collect(None)).expect_err("deleted file must fail");
        assert_eq!(err.code, DS3008, "sandboxed={is_sandboxed}: {err:#?}");
        assert_eq!(err.message, "cannot read `gone.csv`");
        assert!(
            said(&err).contains("this source could not be read"),
            "sandboxed={is_sandboxed}: {err:#?}"
        );
    }
}

// ---- Windows handle-verified sandboxed opens (M4-34) ----

#[cfg(windows)]
fn create_junction(link: &Path, target: &Path) -> std::io::Result<()> {
    let output = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(link)
        .arg(target)
        .output()?;
    if output.status.success() {
        Ok(())
    } else {
        Err(std::io::Error::other(format!(
            "mklink /J {} -> {} failed: stdout={} stderr={}",
            link.display(),
            target.display(),
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr),
        )))
    }
}

#[cfg(windows)]
#[test]
fn sandbox_windows_junctions_escaping_and_inside() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("root");
    let sub = root.join("sub");
    let outside = dir.path().join("outside");
    std::fs::create_dir_all(&sub).unwrap();
    std::fs::create_dir(&outside).unwrap();
    std::fs::write(sub.join("inside.csv"), "a\n1\n").unwrap();
    std::fs::write(outside.join("secret.csv"), "a\n9\n").unwrap();

    create_junction(&root.join("ok_junc"), &sub).unwrap();
    create_junction(&root.join("dangling_in_junc"), &root.join("missing_sub")).unwrap();
    create_junction(&root.join("escape_junc"), &outside).unwrap();
    create_junction(
        &root.join("escape_missing_junc"),
        &dir.path().join("outside_missing_dir"),
    )
    .unwrap();

    let session = session();
    let ctx = sandboxed(&root, &root);

    // Valid inside junction reads cleanly; dangling inside junction is DS3001.
    assert_eq!(
        run_ok(&session, "from 'ok_junc/inside.csv'", &ctx),
        ["a\nlong\n----\n   1\n"]
    );
    assert_fails_with(
        &run(&session, "from 'dangling_in_junc/a.csv'", &ctx),
        DS3001,
    );

    // Every escaping junction path (existing, missing, glob, parent traversal, dangling, wildcard
    // before junction) fails with DS3007 without leaking outside filenames.
    for query in [
        "from 'escape_junc/secret.csv'",
        "from 'escape_junc/missing.csv'",
        "from 'escape_junc/deep/missing.csv'",
        "from 'escape_junc/nope*.csv'",
        "from 'escape_junc/*.nope'",
        "from 'escape_junc/../outside/secret.csv'",
        "from 'escape_junc/../outside/missing.csv'",
        "from 'escape_missing_junc/a.csv'",
        "from 'escape_missing_junc/*.csv'",
        "from '*/nope*.csv'",
        "from '**/nope*.csv'",
    ] {
        let output = run(&session, query, &ctx);
        assert_fails_with(&output, DS3007);
        if !query.contains("secret.csv") {
            assert!(
                !said(&output.diagnostics[0]).contains("secret.csv"),
                "leaked outside filename for {query}: {:#?}",
                output.diagnostics[0]
            );
        }
    }

    // A root containing ONLY a dangling escaping junction (no existing outside junction) still
    // fails closed with DS3007 on `**/nope*.csv`.
    let dangling_only = dir.path().join("dangling_only");
    std::fs::create_dir(&dangling_only).unwrap();
    create_junction(
        &dangling_only.join("escape_missing_junc"),
        &dir.path().join("outside_missing_dir"),
    )
    .unwrap();
    let dangling_ctx = sandboxed(&dangling_only, &dangling_only);
    assert_fails_with(&run(&session, "from '**/nope*.csv'", &dangling_ctx), DS3007);
}

#[cfg(windows)]
#[test]
fn sandbox_windows_junction_swap_after_execute_precheck_fails_with_ds3007() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("root");
    let sub = root.join("sub");
    let sub_bak = root.join("sub_bak");
    let outside = dir.path().join("outside");
    std::fs::create_dir_all(&sub).unwrap();
    std::fs::create_dir(&outside).unwrap();

    std::fs::write(sub.join("data.csv"), "n\n1\n").unwrap();
    std::fs::write(outside.join("data.csv"), "n\n999\n").unwrap();

    write_i64_parquet(&sub.join("data.parquet"), &[1, 2]);
    write_i64_parquet(&outside.join("data.parquet"), &[999, 1000]);

    std::fs::write(sub.join("data.ndjson"), "{\"n\": 1}\n").unwrap();
    std::fs::write(outside.join("data.ndjson"), "{\"n\": 999}\n").unwrap();

    let ctx = sandboxed(&root, &root);

    // Swap intermediate directory `sub` for a junction to `outside` AFTER `execute()` returns the
    // lazy `ResultStream` (after check-time sandbox checks, execute pre-checks, and `head()`).
    for name in ["data.csv", "data.parquet", "data.ndjson"] {
        let engine: Arc<dyn Engine> = Arc::new(DataFusionEngine::new(small_batches()));
        let session = Session::new(Arc::clone(&engine), Arc::new(FixedClock(0)));
        let rel = format!("sub/{name}");
        let query = format!("from '{rel}'");
        let program = block_on(session.compile(&src(&query), FileId(0), &ctx)).unwrap();
        let stream = block_on(engine.execute(&program.queries[0], &ctx)).unwrap();

        std::fs::rename(&sub, &sub_bak).unwrap();
        create_junction(&sub, &outside).unwrap();

        let err = block_on(stream.collect(None)).expect_err(&format!(
            "{rel}: junction swap after execute() must fail with DS3007"
        ));

        std::fs::remove_dir(&sub).unwrap();
        std::fs::rename(&sub_bak, &sub).unwrap();

        assert_eq!(err.code, DS3007, "{rel}: {err:#?}");
        assert_eq!(
            err.message,
            format!("`{rel}` is outside the allowed root directory"),
            "{rel}: {err:#?}"
        );
    }

    // Multi-scan query (`join`): swapping only the right source's directory attributes DS3007 to
    // the right source.
    let right_dir = root.join("right_dir");
    let right_bak = root.join("right_bak");
    std::fs::create_dir(&right_dir).unwrap();
    std::fs::write(root.join("left.csv"), "n\n1\n").unwrap();
    std::fs::write(right_dir.join("data.csv"), "n\n1\n").unwrap();

    let engine: Arc<dyn Engine> = Arc::new(DataFusionEngine::default());
    let session = Session::new(Arc::clone(&engine), Arc::new(FixedClock(0)));
    let query = "from 'left.csv' | join 'right_dir/data.csv' on n";
    let program = block_on(session.compile(&src(query), FileId(0), &ctx)).unwrap();
    let stream = block_on(engine.execute(&program.queries[0], &ctx)).unwrap();

    std::fs::rename(&right_dir, &right_bak).unwrap();
    create_junction(&right_dir, &outside).unwrap();

    let err = block_on(stream.collect(None)).expect_err("join junction swap must fail with DS3007");

    std::fs::remove_dir(&right_dir).unwrap();
    std::fs::rename(&right_bak, &right_dir).unwrap();

    assert_eq!(err.code, DS3007, "{err:#?}");
    assert_eq!(
        err.message, "`right_dir/data.csv` is outside the allowed root directory",
        "{err:#?}"
    );
}

#[cfg(windows)]
#[test]
fn sandbox_windows_wof_compressed_reparse_point_reads_cleanly() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("root");
    std::fs::create_dir(&root).unwrap();
    let file = root.join("compressed.csv");

    let mut body = String::from("n,label\n");
    for i in 0..800 {
        body.push_str(&format!("{i},aaaaaaaaaaaaaaaaaaaaaaaa\n"));
    }
    std::fs::write(&file, &body).unwrap();

    // Attach a real NTFS WOF (`IO_REPARSE_TAG_WOF`) reparse point when supported by the test
    // volume; reading cleanly through `Session` verifies that opening without
    // `FILE_FLAG_OPEN_REPARSE_POINT` decompresses WOF files instead of failing or reading 0 bytes.
    let _ = std::process::Command::new("compact")
        .args(["/c", "/exe:xpress4k", "/f"])
        .arg(&file)
        .output();

    let session = session();
    let ctx = sandboxed(&root, &root);
    assert_eq!(
        run_ok(
            &session,
            "from 'compressed.csv' | summarize rows = count()",
            &ctx
        ),
        ["rows\nlong\n----\n 800\n"]
    );
}
