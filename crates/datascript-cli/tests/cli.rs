//! `ds` end to end: exit codes, formats, stdin, `--table`, colors and help.
//!
//! Queries read the shared fixtures in `tests/data` (TESTING.md). Tests that use `-e` or stdin
//! run in that directory, because those programs resolve paths against the current directory.

use std::path::{Path, PathBuf};

use assert_cmd::Command;
use predicates::prelude::*;
use predicates::str::contains;

fn data_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/data")
}

/// The absolute path of `tests/data/orders.csv`, for scripts written outside `tests/data`.
fn orders_path() -> String {
    data_dir()
        .join("orders.csv")
        .canonicalize()
        .unwrap()
        .display()
        .to_string()
        // On Windows, drop the verbatim `\\?\` prefix `canonicalize` adds, and use forward
        // slashes: backslashes would be read as escapes inside a DataScript string literal.
        .trim_start_matches(r"\\?\")
        .replace('\\', "/")
}

fn repo_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

/// `ds` running in `tests/data`, with `NO_COLOR` unset so the environment cannot leak in.
fn ds_process() -> std::process::Command {
    let mut cmd = std::process::Command::new(env!("CARGO_BIN_EXE_ds"));
    cmd.current_dir(data_dir()).env_remove("NO_COLOR");
    cmd
}

/// `ds` as an [`assert_cmd::Command`], built from [`ds_process`].
fn ds() -> Command {
    Command::from_std(ds_process())
}

/// Kills and reaps a spawned child process on drop so an early assertion failure cannot leak it.
struct ChildGuard(std::process::Child);

impl ChildGuard {
    fn new(child: std::process::Child) -> Self {
        ChildGuard(child)
    }

    fn as_mut(&mut self) -> &mut std::process::Child {
        &mut self.0
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

const TWO_ROWS: &str = "from 'orders.csv' | take 2 | project order_id, amount";

const TWO_QUERIES: &str = "let o = 'orders.csv';
from o | take 2 | project order_id;

from o | summarize n = count()";

// ---- help ----

#[test]
fn help_has_examples() {
    for args in [
        &["--help"][..],
        &["check", "--help"],
        &["run", "--help"],
        &["explain", "--help"],
        &["ui", "--help"],
    ] {
        ds().args(args)
            .assert()
            .success()
            .stdout(contains("Examples:\n  ds "));
    }
}

#[test]
fn ui_missing_or_file_dir_exits_2_with_helpful_message() {
    ds().args(["ui", "no-such-workspace-dir", "--no-open"])
        .assert()
        .code(2)
        .stderr(
            contains("workspace directory `no-such-workspace-dir` does not exist")
                .and(contains("= help:")),
        );

    ds().args(["ui", "orders.csv", "--no-open"])
        .assert()
        .code(2)
        .stderr(contains("`orders.csv` is not a directory").and(contains("= help:")));
}

#[test]
fn ui_prints_launch_url_and_serves_requests() {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpStream;
    use std::process::Stdio;
    use std::time::Duration;

    let mut child = ChildGuard::new(
        ds_process()
            .args(["ui", ".", "--no-open"])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap(),
    );

    let mut stdout = BufReader::new(child.as_mut().stdout.take().unwrap());
    let mut line = String::new();
    stdout.read_line(&mut line).unwrap();

    let url = line
        .trim()
        .strip_prefix("DataScript UI: ")
        .expect("expected launch URL line")
        .to_string();
    let rest = url
        .strip_prefix("http://127.0.0.1:")
        .unwrap_or_else(|| panic!("unexpected launch URL: {url}"));
    let (port_str, path_and_query) = rest
        .split_once('/')
        .unwrap_or_else(|| panic!("missing path in launch URL: {url}"));
    let port: u16 = port_str.parse().expect("valid port");
    assert!(
        path_and_query.starts_with("?token="),
        "unexpected launch URL: {url}"
    );

    // Send a real HTTP sign-in request to verify the bound server answers with 302 + cookie.
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    write!(
        stream,
        "GET /{path_and_query} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    )
    .unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    assert!(
        response.starts_with("HTTP/1.1 302 Found"),
        "expected 302 Found, got: {response}"
    );
    let lower = response.to_ascii_lowercase();
    assert!(
        lower.contains(&format!("set-cookie: ds_session_{port}=")),
        "expected port-scoped Set-Cookie, got: {response}"
    );
}

#[test]
fn no_subcommand_starts_the_repl() {
    // With empty piped input the REPL has nothing to do (tests/repl.rs covers it).
    ds().write_stdin("").assert().success().stdout("");
}

#[test]
fn repl_flags_conflict_with_subcommands() {
    ds().args(["--max-rows", "5", "run", "-e", "from 'orders.csv'"])
        .assert()
        .code(2)
        .stderr(contains("put them after the command"));
    ds().args(["--table", "o=orders.csv", "check", "-"])
        .write_stdin("from o")
        .assert()
        .code(2);
}

// ---- run: formats ----

#[test]
fn run_prints_a_table() {
    ds().args(["run", "-e", TWO_ROWS])
        .assert()
        .success()
        .stdout(
            "order_id | amount\n\
         string   | real\n\
         ---------+-------\n\
         o-0001   |  183.5\n\
         o-0002   |   88.5\n",
        );
}

#[test]
fn run_a_script_file_resolves_paths_against_its_directory() {
    ds().current_dir(std::env::temp_dir())
        .arg("run")
        .arg(repo_dir().join("examples/orders.ds"))
        .assert()
        .success()
        .stdout(contains("order_id | amount\n").and(contains("o-0010   | 107.5")));
}

#[test]
fn run_the_readme_example() {
    ds().arg("run")
        .arg(repo_dir().join("examples/top_customers.ds"))
        .assert()
        .success()
        .stdout(
            contains("customer_id | month                | revenue\n")
                .and(contains("string      | datetime             | real\n")),
        )
        .stderr(
            contains("info[DS5001]: charts are not drawn on the command line")
                .and(contains("this `timechart` is printed as a table"))
                // `on customer_id` merges the key into one column (D-019).
                .and(contains("DS1007").not()),
        );
}

// ---- run: charts (DS5001) ----

const TWO_CHARTS: &str = "from 'orders.csv' | count | render card;
from 'orders.csv' | count | render table;
from 'orders.csv' | summarize n = count() by customer_id | top 2 by n | render barchart";

#[test]
fn two_charts_give_one_ds5001_for_any_format() {
    for format in ["table", "json", "csv"] {
        let mut cmd = ds();
        cmd.args(["run", "-e", TWO_CHARTS, "--format", format]);
        if format == "csv" {
            cmd.args(["--statement", "3"]);
        }
        let output = cmd.output().unwrap();
        assert!(output.status.success(), "{format}");
        let stderr = String::from_utf8(output.stderr).unwrap();
        assert_eq!(stderr.matches("DS5001").count(), 1, "{format}: {stderr}");
        if format == "csv" {
            assert!(
                stderr.contains("this `barchart` is printed as a table"),
                "{stderr}"
            );
            assert!(!stderr.contains("other chart"), "{stderr}");
        } else {
            assert!(
                stderr.contains("this `card` is printed as a table"),
                "{stderr}"
            );
            assert!(
                stderr.contains("= note: 1 other chart is not drawn either"),
                "{stderr}"
            );
        }
        assert!(!String::from_utf8(output.stdout).unwrap().contains("DS5001"));
    }
}

#[test]
fn render_table_gives_no_ds5001() {
    ds().args(["run", "-e", "from 'orders.csv' | count | render table"])
        .assert()
        .success()
        .stdout(contains("count\nlong"))
        .stderr("");
}

#[test]
fn run_reads_stdin() {
    ds().args(["run", "-"])
        .write_stdin(TWO_ROWS)
        .assert()
        .success()
        .stdout(contains("o-0002   |   88.5"));
}

#[test]
fn run_csv() {
    ds().args(["run", "-e", TWO_ROWS, "--format", "csv"])
        .assert()
        .success()
        .stdout("order_id,amount\no-0001,183.5\no-0002,88.5\n");
}

#[test]
fn run_ndjson() {
    ds().args(["run", "-e", TWO_ROWS, "--format", "ndjson"])
        .assert()
        .success()
        .stdout(
            "{\"order_id\":\"o-0001\",\"amount\":183.5}\n{\"order_id\":\"o-0002\",\"amount\":88.5}\n",
        );
}

#[test]
fn run_json_has_one_object_per_query_statement() {
    let output = ds()
        .args(["run", "-e", TWO_QUERIES, "--format", "json"])
        .output()
        .unwrap();
    assert!(output.status.success());
    let value: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(
        value,
        serde_json::json!([
            {
                "statement": 2,
                "columns": [{"name": "order_id", "type": "string"}],
                "rows": [{"order_id": "o-0001"}, {"order_id": "o-0002"}],
            },
            {
                "statement": 4,
                "columns": [{"name": "n", "type": "long"}],
                "rows": [{"n": 50}],
            },
        ])
    );
}

#[test]
fn run_arrow_writes_an_ipc_file() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("out.arrow");
    ds().args(["run", "-e", TWO_ROWS, "--format", "arrow", "--output"])
        .arg(&path)
        .assert()
        .success()
        .stdout("");
    let file = std::fs::File::open(&path).unwrap();
    let reader = arrow_ipc::reader::FileReader::try_new(file, None).unwrap();
    assert_eq!(reader.schema().field(0).name(), "order_id");
    let rows: usize = reader.map(|b| b.unwrap().num_rows()).sum();
    assert_eq!(rows, 2);
}

#[test]
fn run_arrow_to_a_pipe() {
    let output = ds()
        .args(["run", "-e", TWO_ROWS, "--format", "arrow"])
        .output()
        .unwrap();
    assert!(output.status.success());
    assert!(output.stdout.starts_with(b"ARROW1"));
}

#[test]
fn run_output_writes_a_file() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("out.csv");
    ds().args(["run", "-e", TWO_ROWS, "--format", "csv", "-o"])
        .arg(&path)
        .assert()
        .success()
        .stdout("");
    assert_eq!(
        std::fs::read_to_string(&path).unwrap(),
        "order_id,amount\no-0001,183.5\no-0002,88.5\n"
    );
}

#[test]
fn run_output_writes_table_json_and_ndjson() {
    let dir = tempfile::tempdir().unwrap();

    let table_path = dir.path().join("out.txt");
    ds().args(["run", "-e", TWO_ROWS, "--format", "table", "--output"])
        .arg(&table_path)
        .assert()
        .success()
        .stdout("");
    assert_eq!(
        std::fs::read_to_string(&table_path).unwrap(),
        "order_id | amount\n\
         string   | real\n\
         ---------+-------\n\
         o-0001   |  183.5\n\
         o-0002   |   88.5\n"
    );

    let json_path = dir.path().join("out.json");
    ds().args(["run", "-e", TWO_ROWS, "--format", "json", "--output"])
        .arg(&json_path)
        .assert()
        .success()
        .stdout("");
    let json: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&json_path).unwrap()).unwrap();
    assert_eq!(
        json,
        serde_json::json!([
            {
                "statement": 1,
                "columns": [
                    {"name": "order_id", "type": "string"},
                    {"name": "amount", "type": "real"},
                ],
                "rows": [
                    {"order_id": "o-0001", "amount": 183.5},
                    {"order_id": "o-0002", "amount": 88.5},
                ],
            }
        ])
    );

    let ndjson_path = dir.path().join("out.ndjson");
    ds().args(["run", "-e", TWO_ROWS, "--format", "ndjson", "--output"])
        .arg(&ndjson_path)
        .assert()
        .success()
        .stdout("");
    assert_eq!(
        std::fs::read_to_string(&ndjson_path).unwrap(),
        "{\"order_id\":\"o-0001\",\"amount\":183.5}\n{\"order_id\":\"o-0002\",\"amount\":88.5}\n"
    );
}

#[test]
fn run_output_to_a_missing_directory_is_a_usage_error() {
    ds().args(["run", "-e", TWO_ROWS, "-o", "no/such/dir/out.csv"])
        .assert()
        .code(2)
        .stderr(contains("cannot write to `no/such/dir/out.csv`"));
}

// ---- run: several queries ----

#[test]
fn run_table_prints_each_query_with_its_line() {
    ds().args(["run", "-e", TWO_QUERIES])
        .assert()
        .success()
        .stdout(
            "== query 1 (line 2) ==\n\
         order_id\n\
         string\n\
         --------\n\
         o-0001\n\
         o-0002\n\
         \n\
         == query 2 (line 4) ==\n\
         n\n\
         long\n\
         ----\n\
         \x20 50\n",
        );
}

#[test]
fn single_result_formats_need_one_query() {
    let dir = tempfile::tempdir().unwrap();
    for format in ["csv", "ndjson", "arrow"] {
        let out = dir.path().join(format!("out.{format}"));
        ds().args(["run", "-e", TWO_QUERIES, "--format", format, "-o"])
            .arg(&out)
            .assert()
            .code(2)
            .stdout("")
            .stderr(
                contains(format!(
                    "`--format {format}` prints one result, but the program has 2 query statements"
                ))
                .and(contains("--statement <n>`: 1 (line 2), 2 (line 4)")),
            );
        assert!(!out.exists(), "{format} should not create an output file");
    }
}

#[test]
fn statement_picks_one_query() {
    ds().args([
        "run",
        "-e",
        TWO_QUERIES,
        "--format",
        "csv",
        "--statement",
        "2",
    ])
    .assert()
    .success()
    .stdout("n\n50\n");
    // A table with one result has no header.
    ds().args(["run", "-e", TWO_QUERIES, "--statement", "1"])
        .assert()
        .success()
        .stdout(predicate::str::starts_with("order_id\n"));
}

#[test]
fn statement_out_of_range() {
    ds().args(["run", "-e", TWO_QUERIES, "--statement", "3"])
        .assert()
        .code(2)
        .stderr(contains(
            "`--statement 3` is out of range: the program has 2 query statements",
        ));
    ds().args(["run", "-e", TWO_QUERIES, "--statement", "0"])
        .assert()
        .code(2)
        .stderr(contains("invalid value '0'"));
}

#[test]
fn statement_on_a_program_with_no_query() {
    ds().args(["run", "-e", "let x = 1;", "--statement", "1"])
        .assert()
        .code(2)
        .stdout("")
        .stderr(
            contains("`--statement 1` is out of range: the program has 0 query statements")
                .and(contains("the program has no query to pick")),
        );
}

// ---- run: row limits ----

#[test]
fn max_rows_cuts_tables_with_a_footer() {
    ds().args([
        "run",
        "-e",
        "from 'orders.csv' | project order_id",
        "--max-rows",
        "2",
    ])
    .assert()
    .success()
    .stdout(
        "order_id\n\
             string\n\
             --------\n\
             o-0001\n\
             o-0002\n\
             … 48 more rows (show them with --max-rows 50)\n",
    );
}

#[test]
fn max_rows_defaults_to_100_and_0_shows_everything() {
    let program = "from 'orders.csv' | join kind = inner (from 'orders.csv' | project customer_id) on customer_id | project order_id";
    let default = ds().args(["run", "-e", program]).output().unwrap();
    let text = String::from_utf8(default.stdout).unwrap();
    assert_eq!(text.lines().count(), 3 + 100 + 1, "{text}");
    let footer = text.lines().last().unwrap();
    assert!(
        footer.starts_with("… ") && footer.contains("more rows"),
        "{text}"
    );

    let all = ds()
        .args(["run", "-e", program, "--max-rows", "0"])
        .output()
        .unwrap();
    let text = String::from_utf8(all.stdout).unwrap();
    assert!(!text.contains("more rows"), "{text}");
    assert!(text.lines().count() > 103);
}

#[test]
fn max_rows_does_not_cut_csv() {
    let output = ds()
        .args([
            "run",
            "-e",
            "from 'orders.csv'",
            "--format",
            "csv",
            "--max-rows",
            "2",
        ])
        .output()
        .unwrap();
    assert_eq!(
        String::from_utf8(output.stdout).unwrap().lines().count(),
        51
    );
}

// ---- run: streaming (M2-11) ----

/// A CSV of `rows` rows with one column `x`: 1 everywhere except the last row, which is 10000.
/// `x * 1000000000000000` overflows `long` (DS4003) on that row only, so a query that fails
/// shows how far the engine read. The engine reads 8192 rows per batch.
fn big_csv(dir: &Path, rows: usize) -> String {
    let mut text = String::from("x\n");
    text.push_str(&"1\n".repeat(rows - 1));
    text.push_str("10000\n");
    std::fs::write(dir.join("big.csv"), text).unwrap();
    "from 'big.csv' | extend y = x * 1000000000000000".to_string()
}

/// Like [`big_csv`], without the overflowing last row, for multi-batch success tests.
fn valid_big_csv(dir: &Path, rows: usize) -> String {
    let mut text = String::from("x\n");
    text.push_str(&"1\n".repeat(rows));
    std::fs::write(dir.join("big.csv"), text).unwrap();
    "from 'big.csv' | extend y = x * 1000000000000000".to_string()
}

#[test]
fn closed_stdout_pipe_exits_0_and_stops_reading() {
    use std::io::{BufRead, BufReader};
    use std::process::Stdio;

    // 60,000 rows of `1,1000000000000000\n` (~1.14 MB) exceeds any OS pipe buffer, so `ds`
    // hits BrokenPipe long before reaching the overflowing last row.
    let dir = tempfile::tempdir().unwrap();
    let program = big_csv(dir.path(), 60_000);
    let mut child = ds_process()
        .current_dir(dir.path())
        .args(["run", "-e", &program, "--format", "csv"])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let mut header = String::new();
    stdout.read_line(&mut header).unwrap();
    assert_eq!(header, "x,y\n");
    // Close the read end, as `| head -1` does.
    drop(stdout);
    let output = child.wait_with_output().unwrap();
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert_eq!(output.status.code(), Some(0), "{stderr}");
    assert!(stderr.is_empty(), "{stderr}");
}

#[test]
fn ndjson_streams_batch_by_batch_and_stops_on_mid_stream_failure() {
    let dir = tempfile::tempdir().unwrap();
    let ok_program = valid_big_csv(dir.path(), 10_000);
    let ok = ds()
        .current_dir(dir.path())
        .args(["run", "-e", &ok_program, "--format", "ndjson"])
        .output()
        .unwrap();
    assert!(
        ok.status.success(),
        "{}",
        String::from_utf8_lossy(&ok.stderr)
    );
    let stdout = String::from_utf8(ok.stdout).unwrap();
    assert_eq!(stdout.lines().count(), 10_000);
    assert_eq!(
        stdout.lines().next().unwrap(),
        r#"{"x":1,"y":1000000000000000}"#
    );

    let program = big_csv(dir.path(), 20_000);
    let output = ds()
        .current_dir(dir.path())
        .args(["run", "-e", &program, "--format", "ndjson"])
        .output()
        .unwrap();
    let stdout = String::from_utf8(output.stdout).unwrap();
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert_eq!(output.status.code(), Some(1), "{stderr}");
    assert!(stderr.contains("DS4003"), "{stderr}");
    assert!(
        stdout.starts_with("{\"x\":1,\"y\":1000000000000000}\n"),
        "{stdout:.100}"
    );
    let lines = stdout.lines().count();
    assert!((8_192..20_000).contains(&lines), "{lines} lines");
    let last: serde_json::Value = serde_json::from_str(stdout.lines().last().unwrap()).unwrap();
    assert_eq!(
        last,
        serde_json::json!({"x": 1, "y": 1_000_000_000_000_000_i64})
    );
}

#[test]
fn json_streams_batch_by_batch_and_leaves_array_unclosed_on_failure() {
    let dir = tempfile::tempdir().unwrap();
    let ok_program = valid_big_csv(dir.path(), 10_000);
    let ok = ds()
        .current_dir(dir.path())
        .args(["run", "-e", &ok_program, "--format", "json"])
        .output()
        .unwrap();
    assert!(
        ok.status.success(),
        "{}",
        String::from_utf8_lossy(&ok.stderr)
    );
    let value: serde_json::Value = serde_json::from_slice(&ok.stdout).unwrap();
    assert_eq!(value[0]["rows"].as_array().unwrap().len(), 10_000);

    // Mid-stream failure across batches in a single query: earlier batches are written and the
    // JSON array is left unclosed so consumers do not mistake a failed run for valid JSON.
    let program = big_csv(dir.path(), 20_000);
    let output = ds()
        .current_dir(dir.path())
        .args(["run", "-e", &program, "--format", "json"])
        .output()
        .unwrap();
    let stdout = String::from_utf8(output.stdout).unwrap();
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert_eq!(output.status.code(), Some(1), "{stderr}");
    assert!(stderr.contains("DS4003"), "{stderr}");
    assert!(
        stdout.starts_with(
            r#"[{"statement":1,"columns":[{"name":"x","type":"long"},{"name":"y","type":"long"}],"rows":[{"x":1,"y":1000000000000000}"#
        ),
        "{stdout:.160}"
    );
    let rows = stdout.matches(r#"{"x":1,"y":1000000000000000}"#).count();
    assert!((8_192..20_000).contains(&rows), "{rows} rows");
    assert!(!stdout.ends_with("]\n"));
    assert!(serde_json::from_str::<serde_json::Value>(&stdout).is_err());

    // Failure on a later query: the earlier query's object stays written, and the outer array is
    // still left unclosed (no trailing `]\n`).
    let failing = big_csv(dir.path(), 10);
    let two_queries = format!("from 'big.csv' | count;\n{failing}");
    let output = ds()
        .current_dir(dir.path())
        .args(["run", "-e", &two_queries, "--format", "json"])
        .output()
        .unwrap();
    let stdout = String::from_utf8(output.stdout).unwrap();
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert_eq!(output.status.code(), Some(1), "{stderr}");
    assert!(stderr.contains("DS4003"), "{stderr}");
    assert_eq!(
        stdout,
        r#"[{"statement":1,"columns":[{"name":"count","type":"long"}],"rows":[{"count":10}]}"#
    );
    assert!(serde_json::from_str::<serde_json::Value>(&stdout).is_err());
}

#[test]
fn arrow_streams_batch_by_batch_and_stops_on_mid_stream_failure() {
    let dir = tempfile::tempdir().unwrap();
    let ok_program = valid_big_csv(dir.path(), 10_000);
    let out_path = dir.path().join("multi.arrow");
    ds().current_dir(dir.path())
        .args(["run", "-e", &ok_program, "--format", "arrow", "--output"])
        .arg(&out_path)
        .assert()
        .success()
        .stdout("");
    let file = std::fs::File::open(&out_path).unwrap();
    let reader = arrow_ipc::reader::FileReader::try_new(file, None).unwrap();
    let batches: Vec<_> = reader.map(|b| b.unwrap()).collect();
    assert!(batches.len() >= 2, "{} batches", batches.len());
    let rows: usize = batches.iter().map(|b| b.num_rows()).sum();
    assert_eq!(rows, 10_000);

    // Mid-stream failure: earlier batches are flushed to the Arrow IPC stream, the footer is not
    // finished, and the process exits 1 with DS4003.
    let program = big_csv(dir.path(), 20_000);
    let output = ds()
        .current_dir(dir.path())
        .args(["run", "-e", &program, "--format", "arrow"])
        .output()
        .unwrap();
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert_eq!(output.status.code(), Some(1), "{stderr}");
    assert!(stderr.contains("DS4003"), "{stderr}");
    assert!(output.stdout.starts_with(b"ARROW1"));
    // At least one 8192-row batch of two i64 columns (> 128 KiB) was written before the failure.
    assert!(
        output.stdout.len() > 100_000,
        "only {} bytes written",
        output.stdout.len()
    );
    assert!(
        arrow_ipc::reader::FileReader::try_new(std::io::Cursor::new(&output.stdout), None).is_err(),
        "an unfinished Arrow IPC file should not have a valid footer"
    );
}

#[test]
fn csv_is_written_batch_by_batch_before_the_query_finishes() {
    let dir = tempfile::tempdir().unwrap();
    let program = big_csv(dir.path(), 20_000);
    let output = ds()
        .current_dir(dir.path())
        .args(["run", "-e", &program, "--format", "csv"])
        .output()
        .unwrap();
    let stdout = String::from_utf8(output.stdout).unwrap();
    let stderr = String::from_utf8(output.stderr).unwrap();
    // The last batch fails, but the batches before it were already written.
    assert_eq!(output.status.code(), Some(1), "{stderr}");
    assert!(stderr.contains("DS4003"), "{stderr}");
    assert!(
        stdout.starts_with("x,y\n1,1000000000000000\n"),
        "{stdout:.100}"
    );
    let lines = stdout.lines().count();
    assert!((8_193..20_000).contains(&lines), "{lines} lines");
}

#[test]
fn a_cut_table_stops_reading_and_says_at_least() {
    let dir = tempfile::tempdir().unwrap();
    let program = big_csv(dir.path(), 30_000);
    // Read in full, the query fails on its last row.
    ds().current_dir(dir.path())
        .args(["run", "-e", &program, "--max-rows", "0"])
        .assert()
        .code(1)
        .stderr(contains("DS4003"));
    // Cut at 3 rows, it stops reading before that row: counting gives up after a few thousand
    // rows, and dropping the stream cancels the rest.
    let output = ds()
        .current_dir(dir.path())
        .args(["run", "-e", &program, "--max-rows", "3"])
        .output()
        .unwrap();
    let stdout = String::from_utf8(output.stdout).unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(stdout.starts_with("x    | y\n"), "{stdout}");
    assert_eq!(stdout.lines().count(), 3 + 3 + 1, "{stdout}");
    let footer = stdout.lines().last().unwrap();
    assert!(
        footer.starts_with("… at least ")
            && footer.ends_with(" more rows (show them all with --max-rows 0)"),
        "{footer}"
    );
}

#[test]
fn a_runtime_error_keeps_the_results_already_printed() {
    let dir = tempfile::tempdir().unwrap();
    let failing = big_csv(dir.path(), 10);
    let program = format!("from 'big.csv' | count;\n{failing}");
    let output = ds()
        .current_dir(dir.path())
        .args(["run", "-e", &program])
        .output()
        .unwrap();
    let stdout = String::from_utf8(output.stdout).unwrap();
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert_eq!(output.status.code(), Some(1), "{stderr}");
    assert!(stderr.contains("DS4003"), "{stderr}");
    // The second query fails on its first batch, so nothing of it is printed.
    assert_eq!(
        stdout,
        "== query 1 (line 1) ==\n\
         count\n\
         long\n\
         -----\n\
         \x20  10\n"
    );
}

#[test]
fn a_failed_run_creates_no_output_file() {
    let dir = tempfile::tempdir().unwrap();
    let program = big_csv(dir.path(), 10);
    let out = dir.path().join("out.csv");
    ds().current_dir(dir.path())
        .args(["run", "-e", &program, "--format", "csv", "--output"])
        .arg(&out)
        .assert()
        .code(1);
    assert!(!out.exists());
}

// ---- run: errors ----

#[test]
fn program_errors_exit_1() {
    ds().args(["run", "-e", "from 'orders.csv' | project nope"])
        .assert()
        .code(1)
        .stdout("")
        .stderr(contains("error[DS1001]: unknown column `nope`"));
}

#[test]
fn a_missing_script_is_a_usage_error_with_did_you_mean() {
    ds().args(["run", "../../examples/top_customer.ds"])
        .assert()
        .code(2)
        .stderr(
            contains("error[DS3001]: file `../../examples/top_customer.ds` not found").and(
                contains("a file with a similar name exists: `../../examples/top_customers.ds`"),
            ),
        );
}

#[test]
fn a_directory_is_not_a_script() {
    ds().args(["run", "."])
        .assert()
        .code(2)
        .stderr(contains("error[DS3008]: cannot read `.`").and(contains("this is a directory")));
}

#[test]
fn an_empty_program_warns_and_succeeds() {
    ds().args(["run", "-e", ""])
        .assert()
        .success()
        .stdout("")
        .stderr(contains("warning[DS0004]: program has no query to run"));
    ds().args(["run", "-"])
        .write_stdin("// nothing here\n")
        .assert()
        .success()
        .stderr(contains("--> <stdin>"));
}

#[test]
fn file_and_expr_together_are_a_usage_error() {
    ds().args(["run", "x.ds", "-e", "from 'orders.csv'"])
        .assert()
        .code(2);
    ds().args(["run"]).assert().code(2);
}

// ---- --table ----

#[test]
fn table_registers_a_host_table() {
    ds().args([
        "run",
        "-e",
        "from o | take 1 | project order_id",
        "--table",
        "o=orders.csv",
    ])
    .assert()
    .success()
    .stdout("order_id\nstring\n--------\no-0001\n");
}

#[test]
fn table_paths_resolve_against_the_current_directory() {
    let dir = tempfile::tempdir().unwrap();
    let script = dir.path().join("q.ds");
    std::fs::write(&script, "from o | take 1 | project order_id").unwrap();
    ds().arg("run")
        .arg(&script)
        .args(["--table", "o=orders.csv", "--format", "csv"])
        .assert()
        .success()
        .stdout("order_id\no-0001\n");
}

#[test]
fn table_with_an_unknown_format() {
    ds().args(["run", "-e", "from o", "--table", "o=orders.txt"])
        .assert()
        .code(2)
        .stderr(
            contains("error[DS3002]: cannot tell the format of `orders.txt`")
                .and(contains("such as `orders.csv`")),
        );
}

#[test]
fn table_without_equals_is_a_usage_error() {
    ds().args(["run", "-e", "from o", "--table", "orders.csv"])
        .assert()
        .code(2)
        .stderr(contains("expected NAME=PATH"));
}

#[test]
fn table_works_for_check_and_explain() {
    ds().args(["check", "-", "--table", "o=orders.csv"])
        .write_stdin("from o | take 1")
        .assert()
        .success();
    ds().args([
        "explain",
        "-e",
        "from o | take 1",
        "--table",
        "o=orders.csv",
    ])
    .assert()
    .success()
    .stdout(contains("Limit: 1"));
}

#[test]
fn several_table_flags_and_a_glob_table() {
    ds().args([
        "run",
        "-e",
        "from o | join c on customer_id | sort by order_id asc | take 2 | project order_id, name",
        "--table",
        "o=orders.csv",
        "--table",
        "c=customers.csv",
        "--format",
        "csv",
    ])
    .assert()
    .success()
    .stdout(contains("order_id,name\no-0001,").and(contains("\no-0002,")));

    // A `--table` whose path is a glob reads every matching file, resolved against the current
    // directory even when the script sits elsewhere.
    let dir = tempfile::tempdir().unwrap();
    let script = dir.path().join("q.ds");
    std::fs::write(&script, "from ev | count").unwrap();
    ds().arg("run")
        .arg(&script)
        .args(["--table", "ev=events/*.ndjson", "--format", "csv"])
        .assert()
        .success()
        .stdout("count\n24\n");
}

// ---- check ----

#[test]
fn check_a_clean_script_prints_nothing() {
    ds().args(["check", "../../examples/orders.ds"])
        .assert()
        .success()
        .stdout("")
        .stderr("");
}

#[test]
fn check_several_files() {
    let dir = tempfile::tempdir().unwrap();
    let good = dir.path().join("good.ds");
    let bad = dir.path().join("bad.ds");
    std::fs::write(&good, format!("from '{}' | take 1", orders_path())).unwrap();
    // `orders.csv` is not next to the script.
    std::fs::write(&bad, "from 'orders.csv'").unwrap();
    ds().arg("check")
        .arg(&good)
        .arg(&bad)
        .assert()
        .code(1)
        .stderr(contains("bad.ds:1:6").and(contains("good.ds").not()));
}

#[test]
fn check_a_missing_file_exits_2_but_still_checks_the_others() {
    let dir = tempfile::tempdir().unwrap();
    let bad = dir.path().join("bad.ds");
    std::fs::write(&bad, "from 'orders.csv'").unwrap();
    ds().args(["check", "missing.ds"])
        .arg(&bad)
        .assert()
        .code(2)
        .stderr(contains("file `missing.ds` not found").and(contains("bad.ds:1:6")));
}

#[test]
fn check_json() {
    let output = ds()
        .args(["check", "-", "--format", "json"])
        .write_stdin("from 'orders.csv' | project nope")
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(1));
    assert!(output.stderr.is_empty());
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    let diagnostics = report["diagnostics"].as_array().unwrap();
    assert_eq!(diagnostics.len(), 1);
    assert_eq!(diagnostics[0]["code"], "DS1001");
}

#[test]
fn check_json_of_a_clean_script() {
    let output = ds()
        .args(["check", "-", "--format", "json"])
        .write_stdin("from 'orders.csv' | take 1")
        .output()
        .unwrap();
    assert!(output.status.success());
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["diagnostics"], serde_json::json!([]));
}

#[test]
fn check_an_empty_program_is_clean() {
    ds().args(["check", "-"])
        .write_stdin("")
        .assert()
        .success()
        .stderr("");
}

#[test]
fn check_deny_warnings_fails_on_warnings_but_not_info() {
    let warning_query = "from 'orders.csv' | sort by amount";
    ds().args(["check", "-"])
        .write_stdin(warning_query)
        .assert()
        .success()
        .stderr(contains("warning[DS2103]"));
    ds().args(["check", "-", "--deny-warnings"])
        .write_stdin(warning_query)
        .assert()
        .code(1)
        .stderr(contains("warning[DS2103]"));

    // Only an info diagnostic (`DS1007`, renamed join column): `--deny-warnings` still exits 0.
    let info_query =
        "from 'orders.csv' | join (from 'orders.csv' | project customer_id, amount) on customer_id";
    ds().args(["check", "-", "--deny-warnings"])
        .write_stdin(info_query)
        .assert()
        .success()
        .stderr(contains("info[DS1007]"));
}

#[test]
fn check_json_with_several_files_and_warnings() {
    let dir = tempfile::tempdir().unwrap();
    let orders = orders_path();
    let good = dir.path().join("good.ds");
    let warn = dir.path().join("warn.ds");
    let bad = dir.path().join("bad.ds");
    std::fs::write(&good, format!("from '{orders}' | take 1")).unwrap();
    std::fs::write(&warn, format!("from '{orders}' | sort by amount")).unwrap();
    std::fs::write(&bad, format!("from '{orders}' | project nope")).unwrap();

    // Warnings only: exit 0 without `--deny-warnings`, exit 1 with it.
    let output = ds()
        .args(["check", "--format", "json"])
        .arg(&good)
        .arg(&warn)
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(0));
    assert!(output.stderr.is_empty());
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["version"], 1);
    let diagnostics = report["diagnostics"].as_array().unwrap();
    assert_eq!(diagnostics.len(), 1);
    assert_eq!(diagnostics[0]["code"], "DS2103");
    assert_eq!(diagnostics[0]["severity"], "warning");
    assert!(
        diagnostics[0]["file"]
            .as_str()
            .unwrap()
            .ends_with("warn.ds")
    );

    let denied = ds()
        .args(["check", "--format", "json", "--deny-warnings"])
        .arg(&good)
        .arg(&warn)
        .output()
        .unwrap();
    assert_eq!(denied.status.code(), Some(1));
    assert!(denied.stderr.is_empty());
    let denied_report: serde_json::Value = serde_json::from_slice(&denied.stdout).unwrap();
    assert_eq!(denied_report["diagnostics"][0]["code"], "DS2103");

    // Several files with both warnings and errors.
    let output = ds()
        .args(["check", "--format", "json"])
        .arg(&good)
        .arg(&warn)
        .arg(&bad)
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(1));
    assert!(output.stderr.is_empty());
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    let diagnostics = report["diagnostics"].as_array().unwrap();
    assert_eq!(diagnostics.len(), 2);
    assert_eq!(diagnostics[0]["code"], "DS2103");
    assert_eq!(diagnostics[0]["severity"], "warning");
    assert!(
        diagnostics[0]["file"]
            .as_str()
            .unwrap()
            .ends_with("warn.ds")
    );
    assert_eq!(diagnostics[1]["code"], "DS1001");
    assert_eq!(diagnostics[1]["severity"], "error");
    assert!(diagnostics[1]["file"].as_str().unwrap().ends_with("bad.ds"));
}

#[test]
fn check_json_with_a_missing_file_exits_2() {
    let dir = tempfile::tempdir().unwrap();
    let bad = dir.path().join("bad.ds");
    std::fs::write(&bad, format!("from '{}' | project nope", orders_path())).unwrap();

    let output = ds()
        .args(["check", "missing.ds", "--format", "json"])
        .arg(&bad)
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(2));
    assert!(output.stderr.is_empty());
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["version"], 1);
    let diagnostics = report["diagnostics"].as_array().unwrap();
    assert_eq!(diagnostics.len(), 2);
    assert_eq!(diagnostics[0]["code"], "DS3001");
    assert_eq!(diagnostics[0]["severity"], "error");
    assert!(diagnostics[0]["file"].is_null());
    assert!(diagnostics[0]["primary"].is_null());
    assert!(
        diagnostics[0]["message"]
            .as_str()
            .unwrap()
            .contains("missing.ds")
    );
    assert_eq!(diagnostics[1]["code"], "DS1001");
    assert!(diagnostics[1]["file"].as_str().unwrap().ends_with("bad.ds"));
}

// ---- explain ----

#[test]
fn explain_prints_the_plan() {
    ds().args([
        "explain",
        "-e",
        "from 'orders.csv' | take 1 | project order_id",
    ])
    .assert()
    .success()
    .stdout(contains("Project").and(contains("Limit: 1")));
}

#[test]
fn explain_a_script_file_and_stdin() {
    ds().current_dir(std::env::temp_dir())
        .arg("explain")
        .arg(repo_dir().join("examples/orders.ds"))
        .assert()
        .success()
        .stdout(
            contains("Scan:")
                .and(contains("Filter:"))
                .and(contains("Project:")),
        )
        .stderr("");

    ds().args(["explain", "-"])
        .write_stdin("from 'orders.csv' | where amount > 100 | take 5")
        .assert()
        .success()
        .stdout(
            contains("Limit: 5")
                .and(contains("Filter:"))
                .and(contains("Scan: 'orders.csv'")),
        )
        .stderr("");
}

#[test]
fn explain_several_queries_and_render() {
    let output = ds().args(["explain", "-e", TWO_QUERIES]).output().unwrap();
    assert!(output.status.success());
    assert!(output.stderr.is_empty());
    let stdout = String::from_utf8(output.stdout).unwrap();
    let sections: Vec<&str> = stdout.trim().split("\n\n").collect();
    assert_eq!(sections.len(), 2, "{stdout}");
    assert!(sections[0].contains("Limit: 2"), "{}", sections[0]);
    assert!(sections[1].contains("Aggregate:"), "{}", sections[1]);

    ds().args([
        "explain",
        "-e",
        "from 'orders.csv' | summarize revenue = sum(amount) by customer_id | render barchart with (title = 'Rev')",
    ])
    .assert()
    .success()
    .stdout(
        contains("Aggregate:")
            .and(contains("render: barchart x=customer_id y=[revenue] title=\"Rev\"\n")),
    )
    .stderr("");
}

#[test]
fn explain_errors_exit_1() {
    ds().args(["explain", "-e", "from 'nope.csv'"])
        .assert()
        .code(1)
        .stderr(contains("error[DS3001]"));
}

// ---- colors ----

const ESC: &str = "\u{1b}[";

#[test]
fn diagnostics_are_plain_ascii_when_not_on_a_terminal() {
    ds().args(["run", "-e", "from 'orders.csv' | project nope"])
        .assert()
        .stderr(contains("--> <expr>:1:29").and(contains(ESC).not()));
}

#[test]
fn color_always_uses_the_terminal_renderer() {
    ds().args([
        "--color",
        "always",
        "run",
        "-e",
        "from 'orders.csv' | project nope",
    ])
    .assert()
    .stderr(contains(ESC).and(contains("┌─")));
    // `--color` works after the subcommand too, and beats NO_COLOR.
    ds().args([
        "run",
        "-e",
        "from 'orders.csv' | project nope",
        "--color",
        "always",
    ])
    .env("NO_COLOR", "1")
    .assert()
    .stderr(contains(ESC));
}

#[test]
fn color_never_is_plain() {
    ds().args([
        "run",
        "-e",
        "from 'orders.csv' | project nope",
        "--color",
        "never",
    ])
    .assert()
    .stderr(contains(ESC).not().and(contains("-->")));
}

// ---- Ctrl-C ----

/// Rewinds a temporary file capturing child stderr and returns its contents.
fn read_temp_file(file: &mut std::fs::File) -> String {
    use std::io::{Read, Seek, SeekFrom};

    file.seek(SeekFrom::Start(0)).unwrap();
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).unwrap();
    String::from_utf8_lossy(&bytes).into_owned()
}

#[cfg(unix)]
#[test]
fn ctrl_c_stops_a_running_query() {
    use std::io::{BufRead, BufReader};
    use std::os::unix::process::ExitStatusExt;
    use std::process::Stdio;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    // Query 1 flushes a row immediately, proving `ds` has started and installed its SIGINT
    // handler; query 2 then runs a 14-way self-join that would outlast the test.
    let join = "join kind = inner (from 'orders.csv' | project customer_id) on customer_id";
    let program = format!(
        "from 'orders.csv' | take 1 | project order_id;\n\
         from 'orders.csv' | project customer_id | {} | summarize n = count()",
        vec![join; 14].join(" | ")
    );
    let mut stderr_file = tempfile::tempfile().unwrap();
    let mut guard = ChildGuard::new(
        ds_process()
            .args(["run", "-e", &program])
            .stdout(Stdio::piped())
            .stderr(Stdio::from(stderr_file.try_clone().unwrap()))
            .spawn()
            .unwrap(),
    );
    let (tx, rx) = mpsc::channel();
    let stdout = guard.as_mut().stdout.take().unwrap();
    let reader = std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        loop {
            let mut line = String::new();
            match reader.read_line(&mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    if tx.send(line).is_err() {
                        break;
                    }
                }
            }
        }
    });
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        match rx.recv_timeout(remaining) {
            Ok(line) if line == "o-0001\n" => break,
            Ok(_) => continue,
            Err(reason) => {
                let _ = guard.as_mut().kill();
                let status = guard.as_mut().wait().unwrap();
                let _ = reader.join();
                let stderr = read_temp_file(&mut stderr_file);
                panic!(
                    "did not see first row on stdout ({reason}); status={status:?}, stderr={stderr}"
                );
            }
        }
    }
    let sent = Instant::now();
    let kill = std::process::Command::new("kill")
        .args(["-INT", &guard.as_mut().id().to_string()])
        .status()
        .unwrap();
    assert!(kill.success());
    let exit_deadline = sent + Duration::from_secs(15);
    let status = loop {
        if let Some(status) = guard.as_mut().try_wait().unwrap() {
            break status;
        }
        assert!(
            Instant::now() < exit_deadline,
            "`ds run` did not exit within 15s of SIGINT; stderr: {}",
            read_temp_file(&mut stderr_file)
        );
        std::thread::sleep(Duration::from_millis(20));
    };
    let elapsed = sent.elapsed();
    drop(rx);
    reader.join().unwrap();
    let stderr = read_temp_file(&mut stderr_file);
    assert!(
        elapsed < Duration::from_secs(5),
        "SIGINT cancellation took {elapsed:?}; stderr: {stderr}"
    );
    assert_eq!(
        status.code(),
        Some(130),
        "signal {:?}, stderr {stderr}",
        status.signal(),
    );
    assert!(stderr.contains("interrupted"), "{stderr}");
}

/// Writes one framed JSON-RPC message, as the LSP sends them over stdio.
fn lsp_send(stdin: &mut impl std::io::Write, body: &str) {
    write!(stdin, "Content-Length: {}\r\n\r\n{body}", body.len()).unwrap();
    stdin.flush().unwrap();
}

/// Reads one framed JSON-RPC message.
fn lsp_receive(stdout: &mut impl std::io::BufRead) -> String {
    let mut length = 0;
    loop {
        let mut line = String::new();
        assert_ne!(
            stdout.read_line(&mut line).unwrap(),
            0,
            "the server closed stdout"
        );
        let line = line.trim_end();
        if line.is_empty() {
            break;
        }
        if let Some(value) = line.strip_prefix("Content-Length: ") {
            length = value.parse().unwrap();
        }
    }
    let mut body = vec![0; length];
    stdout.read_exact(&mut body).unwrap();
    String::from_utf8(body).unwrap()
}

/// Reads framed JSON-RPC messages until a response arrives, skipping any
/// interleaved server notifications (such as a follow-up
/// `textDocument/publishDiagnostics` after `syntax_grace` expires), and asserts
/// that the response matches `id`.
fn lsp_receive_response(stdout: &mut impl std::io::BufRead, id: i64) -> serde_json::Value {
    loop {
        let raw = lsp_receive(stdout);
        let msg: serde_json::Value =
            serde_json::from_str(&raw).unwrap_or_else(|e| panic!("invalid JSON-RPC ({e}): {raw}"));
        if msg.get("method").is_some() && msg.get("id").is_none() {
            continue;
        }
        assert!(
            msg.get("method").is_none(),
            "expected JSON-RPC response for id {id}, got server request: {raw}"
        );
        assert_eq!(msg["id"], id, "unexpected JSON-RPC response id: {raw}");
        return msg;
    }
}

/// Reads framed JSON-RPC messages until a server notification for `method`
/// arrives, skipping any unrelated server notifications.
fn lsp_receive_notification(stdout: &mut impl std::io::BufRead, method: &str) -> serde_json::Value {
    loop {
        let raw = lsp_receive(stdout);
        let msg: serde_json::Value =
            serde_json::from_str(&raw).unwrap_or_else(|e| panic!("invalid JSON-RPC ({e}): {raw}"));
        if msg.get("id").is_none() && msg["method"] == method {
            return msg;
        }
        assert!(
            msg.get("method").is_some() && msg.get("id").is_none(),
            "expected `{method}` notification, got non-notification: {raw}"
        );
    }
}

#[test]
fn lsp_speaks_the_protocol_on_stdio() {
    use std::io::BufReader;
    use std::process::Stdio;

    let mut child = ds_process()
        .args(["lsp", "--stdio"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    lsp_send(
        &mut stdin,
        r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"processId":null,"rootUri":null,"capabilities":{}}}"#,
    );
    let reply = lsp_receive_response(&mut stdout, 1);
    assert_eq!(reply["result"]["serverInfo"]["name"], "ds", "{reply}");
    lsp_send(
        &mut stdin,
        r#"{"jsonrpc":"2.0","method":"initialized","params":{}}"#,
    );
    lsp_send(
        &mut stdin,
        r#"{"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{"uri":"untitled:q","languageId":"datascript","version":1,"text":"from 'orders.csv' | where amount = 1"}}}"#,
    );
    let published = lsp_receive_notification(&mut stdout, "textDocument/publishDiagnostics");
    assert!(
        published["params"]["diagnostics"]
            .as_array()
            .is_some_and(|diags| diags.iter().any(|d| d["code"] == "DS0110")),
        "{published}"
    );
    lsp_send(
        &mut stdin,
        r#"{"jsonrpc":"2.0","id":2,"method":"shutdown"}"#,
    );
    let shutdown = lsp_receive_response(&mut stdout, 2);
    assert!(shutdown.get("error").is_none(), "{shutdown}");
    lsp_send(&mut stdin, r#"{"jsonrpc":"2.0","method":"exit"}"#);
    assert!(child.wait().unwrap().success());
}

// ---- M2-31: CLI plumbing and bug-fix regressions ----

#[test]
fn zero_row_results_are_valid_in_every_format() {
    let query = "from 'orders.csv' | take 0 | project order_id, amount";

    ds().args(["run", "-e", query, "--format", "table"])
        .assert()
        .success()
        .stdout(
            "order_id | amount\n\
             string   | real\n\
             ---------+-------\n",
        )
        .stderr("");

    ds().args(["run", "-e", query, "--format", "csv"])
        .assert()
        .success()
        .stdout("order_id,amount\n")
        .stderr("");

    let json_out = ds()
        .args(["run", "-e", query, "--format", "json"])
        .output()
        .unwrap();
    assert!(json_out.status.success());
    assert!(json_out.stderr.is_empty());
    let json: serde_json::Value = serde_json::from_slice(&json_out.stdout).unwrap();
    assert_eq!(
        json,
        serde_json::json!([
            {
                "statement": 1,
                "columns": [
                    {"name": "order_id", "type": "string"},
                    {"name": "amount", "type": "real"},
                ],
                "rows": [],
            }
        ])
    );

    ds().args(["run", "-e", query, "--format", "ndjson"])
        .assert()
        .success()
        .stdout("")
        .stderr("");

    let arrow_out = ds()
        .args(["run", "-e", query, "--format", "arrow"])
        .output()
        .unwrap();
    assert!(arrow_out.status.success());
    assert!(arrow_out.stderr.is_empty());
    let reader =
        arrow_ipc::reader::FileReader::try_new(std::io::Cursor::new(&arrow_out.stdout), None)
            .unwrap();
    assert_eq!(reader.schema().fields().len(), 2);
    assert_eq!(reader.schema().field(0).name(), "order_id");
    assert_eq!(reader.schema().field(1).name(), "amount");
    let rows: usize = reader.map(|b| b.unwrap().num_rows()).sum();
    assert_eq!(rows, 0);
}

#[test]
fn let_only_program_writes_nothing_and_creates_no_output_file() {
    let dir = tempfile::tempdir().unwrap();
    for format in ["table", "csv", "json", "ndjson", "arrow"] {
        let out = dir.path().join(format!("let_only.{format}"));
        ds().args(["run", "-e", "let x = 1;", "--format", format, "--output"])
            .arg(&out)
            .assert()
            .success()
            .stdout("")
            .stderr(contains("warning[DS0004]"));
        assert!(!out.exists(), "{format} should not create an output file");
    }
}

#[test]
fn warnings_go_to_stderr_and_leave_stdout_parseable() {
    // `sort by order_id` without `asc`/`desc` emits `warning[DS2103]`.
    let query = "from 'orders.csv' | sort by order_id | take 2 | project order_id, amount";

    let csv_out = ds()
        .args(["run", "-e", query, "--format", "csv"])
        .output()
        .unwrap();
    assert!(csv_out.status.success());
    assert!(String::from_utf8_lossy(&csv_out.stderr).contains("warning[DS2103]"));
    assert_eq!(
        String::from_utf8(csv_out.stdout).unwrap(),
        "order_id,amount\no-0001,183.5\no-0002,88.5\n"
    );

    let json_out = ds()
        .args(["run", "-e", query, "--format", "json"])
        .output()
        .unwrap();
    assert!(json_out.status.success());
    assert!(String::from_utf8_lossy(&json_out.stderr).contains("warning[DS2103]"));
    let json: serde_json::Value = serde_json::from_slice(&json_out.stdout).unwrap();
    assert_eq!(json[0]["rows"].as_array().unwrap().len(), 2);

    let ndjson_out = ds()
        .args(["run", "-e", query, "--format", "ndjson"])
        .output()
        .unwrap();
    assert!(ndjson_out.status.success());
    assert!(String::from_utf8_lossy(&ndjson_out.stderr).contains("warning[DS2103]"));
    let ndjson_text = String::from_utf8(ndjson_out.stdout).unwrap();
    let lines: Vec<&str> = ndjson_text.lines().collect();
    assert_eq!(lines.len(), 2);
    for line in lines {
        let row: serde_json::Value = serde_json::from_str(line).unwrap();
        assert!(row.is_object());
    }

    let arrow_out = ds()
        .args(["run", "-e", query, "--format", "arrow"])
        .output()
        .unwrap();
    assert!(arrow_out.status.success());
    assert!(String::from_utf8_lossy(&arrow_out.stderr).contains("warning[DS2103]"));
    let reader =
        arrow_ipc::reader::FileReader::try_new(std::io::Cursor::new(&arrow_out.stdout), None)
            .unwrap();
    let rows: usize = reader.map(|b| b.unwrap().num_rows()).sum();
    assert_eq!(rows, 2);
}

#[test]
fn statement_with_json_keeps_line_number_and_skips_failing_sibling() {
    // Statement 2 in `TWO_QUERIES` starts on line 4.
    let output = ds()
        .args([
            "run",
            "-e",
            TWO_QUERIES,
            "--statement",
            "2",
            "--format",
            "json",
        ])
        .output()
        .unwrap();
    assert!(output.status.success());
    assert!(output.stderr.is_empty());
    let json: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(
        json,
        serde_json::json!([
            {
                "statement": 4,
                "columns": [{"name": "n", "type": "long"}],
                "rows": [{"n": 50}],
            }
        ])
    );

    // Selecting statement 2 succeeds even when statement 1 fails at runtime.
    let mixed = "from 'orders.csv' | take 1 | extend z = 1 / (to_long(amount) - to_long(amount));\n\
                 from 'orders.csv' | take 1 | project order_id";
    ds().args(["run", "-e", mixed, "--statement", "2", "--format", "csv"])
        .assert()
        .success()
        .stdout("order_id\no-0001\n")
        .stderr("");
    ds().args(["run", "-e", mixed, "--statement", "1"])
        .assert()
        .code(1)
        .stderr(contains("DS4003"));
}

#[test]
fn runtime_failure_during_count_rest_leaves_partial_table_without_footer() {
    // Batch 1 has 8,192 valid rows; with `--max-rows 2`, 8,190 extra rows remain (< COUNT_BUDGET
    // of 10,000), so `count_rest` reads batch 2 and hits the overflowing row 9,000.
    let dir = tempfile::tempdir().unwrap();
    let program = big_csv(dir.path(), 9_000);
    let output = ds()
        .current_dir(dir.path())
        .args(["run", "-e", &program, "--max-rows", "2"])
        .output()
        .unwrap();
    let stdout = String::from_utf8(output.stdout).unwrap();
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert_eq!(output.status.code(), Some(1), "{stderr}");
    assert!(stderr.contains("DS4003"), "{stderr}");
    assert_eq!(
        stdout,
        "x    | y\n\
         long | long\n\
         -----+-----------------\n\
         \x20  1 | 1000000000000000\n\
         \x20  1 | 1000000000000000\n"
    );
    assert!(!stdout.contains("more row"), "{stdout}");
}

#[test]
fn mid_stream_failure_while_writing_to_output_file() {
    let dir = tempfile::tempdir().unwrap();
    let program = big_csv(dir.path(), 20_000);
    let out = dir.path().join("partial.csv");
    ds().current_dir(dir.path())
        .args(["run", "-e", &program, "--format", "csv", "--output"])
        .arg(&out)
        .assert()
        .code(1)
        .stdout("")
        .stderr(contains("DS4003"));
    let written = std::fs::read_to_string(&out).unwrap();
    assert!(
        written.starts_with("x,y\n1,1000000000000000\n"),
        "{written:.100}"
    );
    let lines = written.lines().count();
    assert!((8_193..20_000).contains(&lines), "{lines} lines");
}

/// Spawns `cmd`, reads `prefix_bytes` from stdout, closes the pipe, and asserts exit 0 with
/// clean stderr.
fn assert_broken_pipe_exits_0(cmd: &mut std::process::Command, prefix_bytes: usize) {
    use std::io::Read;
    use std::process::Stdio;

    let mut stderr_file = tempfile::tempfile().unwrap();
    let mut child = cmd
        .stdout(Stdio::piped())
        .stderr(Stdio::from(stderr_file.try_clone().unwrap()))
        .spawn()
        .unwrap();
    let mut stdout = child.stdout.take().unwrap();
    let mut buf = vec![0u8; prefix_bytes];
    if let Err(err) = stdout.read_exact(&mut buf) {
        drop(stdout);
        let status = child.wait().unwrap();
        let stderr = read_temp_file(&mut stderr_file);
        panic!(
            "failed to read {prefix_bytes} byte(s) from stdout ({err}); \
             status={status:?}, stderr={stderr}"
        );
    }
    drop(stdout);
    let status = child.wait().unwrap();
    let stderr = read_temp_file(&mut stderr_file);
    assert_eq!(status.code(), Some(0), "{stderr}");
    assert!(stderr.is_empty(), "{stderr}");
}

#[test]
fn broken_pipe_exits_0_for_all_formats_check_json_and_explain() {
    let dir = tempfile::tempdir().unwrap();

    // `table` buffers up to `--max-rows` before writing; use valid rows so it reaches the write.
    let valid = valid_big_csv(dir.path(), 60_000);
    assert_broken_pipe_exits_0(
        ds_process().current_dir(dir.path()).args([
            "run",
            "-e",
            &valid,
            "--format",
            "table",
            "--max-rows",
            "0",
        ]),
        1,
    );

    // `json`, `ndjson` and `arrow` stream batch by batch; 100,000 rows exceed any OS pipe buffer
    // (~1.6 MB even for binary Arrow IPC), so `ds` hits BrokenPipe before the overflowing row.
    let failing = big_csv(dir.path(), 100_000);
    for (format, prefix) in [("json", 1), ("ndjson", 1), ("arrow", 6)] {
        assert_broken_pipe_exits_0(
            ds_process()
                .current_dir(dir.path())
                .args(["run", "-e", &failing, "--format", format]),
            prefix,
        );
    }

    // `ds check --format json` with a >1 MiB diagnostic report (30 copies of a 50-error script).
    let bad_script = dir.path().join("many_errors.ds");
    std::fs::write(&bad_script, "from 'a.csv' | where x = 1;\n".repeat(50)).unwrap();
    let mut check_cmd = ds_process();
    check_cmd.args(["check", "--format", "json"]);
    for _ in 0..30 {
        check_cmd.arg(&bad_script);
    }
    assert_broken_pipe_exits_0(&mut check_cmd, 1);

    // `ds explain` with a >1 MiB logical plan dump.
    let explain_script = dir.path().join("many_queries.ds");
    let one_query = format!(
        "from '{}' | where amount > 0 | extend a = amount + 1, b = amount + 2, \
         c = amount + 3, d = amount + 4 | project order_id, customer_id, amount, a, b, c, d;\n",
        orders_path()
    );
    std::fs::write(&explain_script, one_query.repeat(3_000)).unwrap();
    assert_broken_pipe_exits_0(ds_process().arg("explain").arg(&explain_script), 1);
}

#[test]
fn check_json_with_bad_table_emits_json_ds3002_and_exits_2() {
    let output = ds()
        .args(["check", "-", "--format", "json", "--table", "o=orders.txt"])
        .write_stdin("from o")
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(2));
    assert!(
        output.stderr.is_empty(),
        "unexpected stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["version"], 1);
    let diagnostics = report["diagnostics"].as_array().unwrap();
    assert_eq!(diagnostics.len(), 1);
    assert_eq!(diagnostics[0]["code"], "DS3002");
    assert_eq!(diagnostics[0]["severity"], "error");
    assert!(diagnostics[0]["file"].is_null());
    assert!(diagnostics[0]["primary"].is_null());
    assert!(
        diagnostics[0]["message"]
            .as_str()
            .unwrap()
            .contains("orders.txt")
    );
}

#[test]
fn duplicate_table_flags_last_wins_in_run_check_and_explain() {
    let tables = ["--table", "t=orders.csv", "--table", "t=customers.csv"];

    ds().args([
        "run",
        "-e",
        "from t | take 1 | project name",
        "--format",
        "csv",
    ])
    .args(tables)
    .assert()
    .success()
    .stdout("name\nAna Silva\n")
    .stderr("");

    ds().args(["check", "-"])
        .args(tables)
        .write_stdin("from t | project name")
        .assert()
        .success()
        .stderr("");

    ds().args(["explain", "-e", "from t | project name"])
        .args(tables)
        .assert()
        .success()
        .stdout(
            contains("Scan: table `t`")
                .and(contains("name: string"))
                .and(contains("order_id").not()),
        )
        .stderr("");
}

#[test]
fn missing_table_file_unused_exits_0_and_referenced_exits_1_with_ds3008() {
    let missing = ["--table", "ghost=does_not_exist.csv"];

    ds().args([
        "run",
        "-e",
        "from 'orders.csv' | take 1 | project order_id",
        "--format",
        "csv",
    ])
    .args(missing)
    .assert()
    .success()
    .stdout("order_id\no-0001\n")
    .stderr("");

    ds().args(["check", "-"])
        .args(missing)
        .write_stdin("from 'orders.csv' | take 1")
        .assert()
        .success()
        .stderr("");

    // A missing host table file surfaces as DS3008 ("the file registered for this table does not
    // exist") rather than DS3001, because `SourceError::NotFound` on `SourceRef::Table` means an
    // unregistered table name (DS1002).
    ds().args(["run", "-e", "from ghost"])
        .args(missing)
        .assert()
        .code(1)
        .stdout("")
        .stderr(contains("error[DS3008]").and(contains(
            "the file registered for this table does not exist",
        )));
}

#[test]
fn non_utf8_script_file_gives_ds3008_with_exit_2() {
    let dir = tempfile::tempdir().unwrap();
    let bad = dir.path().join("bad.ds");
    std::fs::write(&bad, [0xff, 0xfe, 0x00]).unwrap();

    ds().arg("run")
        .arg(&bad)
        .assert()
        .code(2)
        .stdout("")
        .stderr(contains("error[DS3008]").and(contains("not UTF-8 text")));

    ds().arg("check")
        .arg(&bad)
        .assert()
        .code(2)
        .stdout("")
        .stderr(contains("error[DS3008]").and(contains("not UTF-8 text")));
}

#[test]
fn dynamic_columns_print_in_table_json_ndjson_and_csv() {
    let query = "from 'json/dynamic_cases.ndjson' | project id, val, big, doc";

    // Table format shows `dynamic` in the type row and compact JSON cells.
    ds().args(["run", "-e", query, "--format", "table"])
        .assert()
        .success()
        .stdout(
            contains("id   | val     | big                  | doc")
                .and(contains("long | dynamic | dynamic              | dynamic"))
                .and(contains("1e400"))
                .and(contains("18446744073709551615")),
        );

    // NDJSON emits `dynamic` values as raw JSON (preserving `1e400` and big integers unquoted).
    let ndjson_out = ds()
        .args(["run", "-e", query, "--format", "ndjson"])
        .output()
        .unwrap();
    assert!(ndjson_out.status.success());
    let ndjson = String::from_utf8(ndjson_out.stdout).unwrap();
    assert!(ndjson.contains(r#""big":18446744073709551615"#), "{ndjson}");
    assert!(ndjson.contains(r#""big":1e400"#), "{ndjson}");
    assert!(ndjson.contains(r#""doc":null"#), "{ndjson}");
    assert!(ndjson.contains(r#""doc":[10,20,30]"#), "{ndjson}");

    // JSON format wraps the same raw JSON rows.
    let json_out = ds()
        .args(["run", "-e", query, "--format", "json"])
        .output()
        .unwrap();
    assert!(json_out.status.success());
    let json_text = String::from_utf8(json_out.stdout).unwrap();
    assert!(
        json_text.contains(r#"{"name":"big","type":"dynamic"}"#),
        "{json_text}"
    );
    assert!(json_text.contains(r#""big":1e400"#), "{json_text}");
    assert!(
        json_text.contains(r#""big":18446744073709551615"#),
        "{json_text}"
    );

    // CSV prints `dynamic` as compact JSON text (RFC 4180 quoted when needed).
    ds().args(["run", "-e", query, "--format", "csv"])
        .assert()
        .success()
        .stdout(
            contains("id,val,big,doc\n")
                .and(contains("4,-0.0,1e400,\n"))
                .and(contains(
                    "3,\"\"\"1\"\"\",18446744073709551615,\"[10,20,30]\"\n",
                )),
        );
}

// ---- M2-69: ds ui flags/env/shutdown, non-UTF-8 stdin, ds explain error paths, ds lsp --help ----

#[test]
fn lsp_help_mentions_stdio_and_language_server() {
    ds().args(["lsp", "--help"])
        .assert()
        .success()
        .stdout(contains("--stdio").and(contains("language server")));
}

#[test]
fn non_utf8_stdin_exits_2_for_run_check_and_explain() {
    let invalid = vec![0xffu8, 0xfe];

    for args in [&["run", "-"][..], &["check", "-"], &["explain", "-"]] {
        ds().args(args)
            .write_stdin(invalid.clone())
            .assert()
            .code(2)
            .stdout("")
            .stderr(contains("error[DS3008]").and(contains("cannot read standard input")));
    }

    // `ds check - --format json` also surfaces DS3008 in JSON and exits 2.
    let output = ds()
        .args(["check", "-", "--format", "json"])
        .write_stdin(invalid)
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(2));
    assert!(output.stderr.is_empty());
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["diagnostics"][0]["code"], "DS3008");
}

#[test]
fn explain_error_usage_and_empty_program_paths() {
    // Missing file with did-you-mean.
    ds().args(["explain", "../../examples/top_customer.ds"])
        .assert()
        .code(2)
        .stdout("")
        .stderr(
            contains("error[DS3001]: file `../../examples/top_customer.ds` not found").and(
                contains("a file with a similar name exists: `../../examples/top_customers.ds`"),
            ),
        );

    // Missing file under a missing parent directory includes the missing-directory note.
    ds().args(["explain", "no_such_dir/report.ds"])
        .assert()
        .code(2)
        .stdout("")
        .stderr(
            contains("error[DS3001]").and(contains("the directory `no_such_dir` does not exist")),
        );

    // Directory path.
    ds().args(["explain", "."])
        .assert()
        .code(2)
        .stdout("")
        .stderr(contains("error[DS3008]: cannot read `.`").and(contains("this is a directory")));

    // Invalid `--table` format.
    ds().args(["explain", "-e", "from o", "--table", "o=orders.txt"])
        .assert()
        .code(2)
        .stdout("")
        .stderr(contains(
            "error[DS3002]: cannot tell the format of `orders.txt`",
        ));

    // Empty and `let`-only programs succeed with empty stdout and stderr.
    ds().args(["explain", "-e", ""])
        .assert()
        .success()
        .stdout("")
        .stderr("");
    ds().args(["explain", "-e", "let x = 1;"])
        .assert()
        .success()
        .stdout("")
        .stderr("");
}

/// Sends a single HTTP/1.1 request over `127.0.0.1:<port>` and returns `(status_code, headers, body)`.
fn http_request(
    port: u16,
    method: &str,
    path: &str,
    extra_headers: &[(&str, &str)],
    body: &[u8],
) -> (u16, String, Vec<u8>) {
    use std::io::{Read, Write};
    use std::net::TcpStream;
    use std::time::Duration;

    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    let mut head =
        format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n");
    for (k, v) in extra_headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    if !body.is_empty() {
        head.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes()).unwrap();
    if !body.is_empty() {
        stream.write_all(body).unwrap();
    }
    stream.flush().unwrap();

    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).unwrap();
    let split = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .unwrap_or_else(|| {
            panic!(
                "malformed HTTP response: {:?}",
                String::from_utf8_lossy(&raw)
            )
        });
    let headers_text = String::from_utf8_lossy(&raw[..split]).into_owned();
    let body_bytes = raw[split + 4..].to_vec();
    let status_line = headers_text.lines().next().unwrap_or("");
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .unwrap_or("0")
        .parse()
        .unwrap_or(0);
    (status, headers_text, body_bytes)
}

/// Extracts `ds_session_<port>=...` from a `Set-Cookie` header.
fn extract_session_cookie(headers: &str, port: u16) -> String {
    let prefix = format!("ds_session_{port}=");
    for line in headers.lines() {
        let lower = line.to_ascii_lowercase();
        if lower.starts_with("set-cookie:")
            && let Some(start) = line.find(&prefix)
        {
            let rest = &line[start..];
            return rest.split(';').next().unwrap().to_string();
        }
    }
    panic!("missing {prefix} Set-Cookie header in:\n{headers}");
}

#[test]
fn ui_port_collision_bad_table_and_nested_file_parent_tip() {
    use std::net::TcpListener;

    // Occupied port -> AddrInUse -> exit 2 with `--port` help.
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = listener.local_addr().unwrap().port();
    ds().args(["ui", ".", "--no-open", "--port", &port.to_string()])
        .assert()
        .code(2)
        .stderr(
            contains(format!("port {port} on 127.0.0.1 is already in use"))
                .and(contains("--port <port>")),
        );
    drop(listener);

    // Unknown `--table` format -> DS3002 -> exit 2.
    ds().args(["ui", ".", "--no-open", "--table", "o=orders.txt"])
        .assert()
        .code(2)
        .stderr(contains("error[DS3002]").and(contains("orders.txt")));

    // Nested file path gives parent-folder tip (`ds ui subdir`).
    let dir = tempfile::tempdir().unwrap();
    let sub = dir.path().join("subdir");
    std::fs::create_dir(&sub).unwrap();
    std::fs::write(sub.join("notes.csv"), "a\n1\n").unwrap();
    let nested = std::path::Path::new("subdir").join("notes.csv");
    ds().current_dir(dir.path())
        .args(["ui", nested.to_str().unwrap(), "--no-open"])
        .assert()
        .code(2)
        .stderr(
            contains(format!("`{}` is not a directory", nested.display()))
                .and(contains("pass its parent folder instead: `ds ui subdir`")),
        );
}

#[test]
fn ui_default_dir_table_wiring_and_config_cache_env_forwarding() {
    use std::io::{BufRead, BufReader};
    use std::process::Stdio;

    let workspace = tempfile::tempdir().unwrap();
    let config_dir = tempfile::tempdir().unwrap();
    let cache_dir = tempfile::tempdir().unwrap();
    let workspace_orders = workspace.path().join("orders.csv");
    std::fs::copy(data_dir().join("orders.csv"), &workspace_orders).unwrap();

    // Omit positional `DIR` so `ds ui` defaults to `.` (`workspace`), pass `--table`, and
    // forward `DATASCRIPT_CONFIG_DIR` and `DATASCRIPT_CACHE_DIR`.
    let mut stderr_file = tempfile::tempfile().unwrap();
    let mut child = ChildGuard::new(
        ds_process()
            .current_dir(workspace.path())
            .env("DATASCRIPT_CONFIG_DIR", config_dir.path())
            .env("DATASCRIPT_CACHE_DIR", cache_dir.path())
            .args(["ui", "--no-open", "--table", "o=orders.csv"])
            .stdout(Stdio::piped())
            .stderr(Stdio::from(stderr_file.try_clone().unwrap()))
            .spawn()
            .unwrap(),
    );

    let mut stdout = BufReader::new(child.as_mut().stdout.take().unwrap());
    let mut url_line = String::new();
    assert!(
        stdout.read_line(&mut url_line).unwrap() > 0,
        "empty stdout; stderr: {}",
        read_temp_file(&mut stderr_file)
    );
    let mut root_line = String::new();
    stdout.read_line(&mut root_line).unwrap();

    // Verify default `.` resolved to the current workspace directory.
    let printed_root = root_line
        .trim()
        .strip_prefix("Workspace root: ")
        .unwrap_or_else(|| panic!("unexpected root line: {root_line}"));
    assert_eq!(
        Path::new(printed_root).canonicalize().unwrap(),
        workspace.path().canonicalize().unwrap()
    );

    let url = url_line
        .trim()
        .strip_prefix("DataScript UI: ")
        .unwrap_or_else(|| panic!("unexpected launch URL line: {url_line}"));
    let rest = url.strip_prefix("http://127.0.0.1:").unwrap();
    let (port_str, path_and_query) = rest.split_once('/').unwrap();
    let port: u16 = port_str.parse().unwrap();

    // Sign in and obtain the session cookie.
    let (status, headers, _) = http_request(port, "GET", &format!("/{path_and_query}"), &[], &[]);
    assert_eq!(status, 302, "{headers}");
    let cookie = extract_session_cookie(&headers, port);
    let origin = format!("http://127.0.0.1:{port}");

    // `GET /api/info` exposes the registered host table `o`.
    let (status, _, body) = http_request(port, "GET", "/api/info", &[("Cookie", &cookie)], &[]);
    assert_eq!(status, 200);
    let info: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(info["hostTables"], serde_json::json!(["o"]));
    assert_eq!(info["capabilities"]["outputCache"], true);

    // `GET /api/schema?source=o` reads the registered `--table` file.
    let (status, _, body) = http_request(
        port,
        "GET",
        "/api/schema?source=o",
        &[("Cookie", &cookie)],
        &[],
    );
    assert_eq!(status, 200, "{}", String::from_utf8_lossy(&body));
    let schema: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let col_names: Vec<&str> = schema["columns"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        col_names,
        ["order_id", "customer_id", "amount", "timestamp"]
    );

    // `PATCH /api/prefs` writes into `DATASCRIPT_CONFIG_DIR/ui-prefs.json`.
    let prefs_body = br#"{"rowLimit":250}"#;
    let (status, _, body) = http_request(
        port,
        "PATCH",
        "/api/prefs",
        &[
            ("Cookie", &cookie),
            ("Origin", &origin),
            ("Content-Type", "application/json"),
        ],
        prefs_body,
    );
    assert_eq!(status, 200, "{}", String::from_utf8_lossy(&body));
    let prefs_file = config_dir.path().join("ui-prefs.json");
    let saved_prefs = std::fs::read_to_string(&prefs_file)
        .unwrap_or_else(|e| panic!("expected {} to be written: {e}", prefs_file.display()));
    assert!(saved_prefs.contains("250"), "{saved_prefs}");

    // `PUT /api/output-cache` writes into `DATASCRIPT_CACHE_DIR/v1/`.
    let meta = datascript_server::CachedCellMeta {
        version: datascript_server::OUTPUT_CACHE_SCHEMA_VERSION,
        path: "notes.ds".to_string(),
        fingerprint_hash: "a".repeat(64),
        cell_index: 0,
        active_cell_indices: None,
        cached_at_ms: 1_700_000_000_000,
        mode: datascript_server::RunMode::Bindings,
        statement_index: None,
        now_micros: Some(0),
        row_limit: 100,
        duration_ms: Some(1),
        bindings_count: 1,
        diagnostics: Vec::new(),
        results: Vec::new(),
    };
    let frame = datascript_server::encode_cached_cell_frame(&meta, &[]).unwrap();
    let (status, _, body) = http_request(
        port,
        "PUT",
        "/api/output-cache",
        &[
            ("Cookie", &cookie),
            ("Origin", &origin),
            ("Content-Type", "application/octet-stream"),
        ],
        &frame,
    );
    assert_eq!(status, 200, "{}", String::from_utf8_lossy(&body));
    let cache_index = cache_dir.path().join("v1").join("index.json");
    assert!(
        cache_index.exists(),
        "expected {} to be written under DATASCRIPT_CACHE_DIR",
        cache_index.display()
    );
}

#[cfg(unix)]
#[test]
fn ui_sigint_shuts_down_gracefully_with_exit_0() {
    use std::io::{BufRead, BufReader};
    use std::process::Stdio;
    use std::time::{Duration, Instant};

    let workspace = tempfile::tempdir().unwrap();
    let mut stderr_file = tempfile::tempfile().unwrap();
    let mut guard = ChildGuard::new(
        ds_process()
            .current_dir(workspace.path())
            .args(["ui", ".", "--no-open"])
            .stdout(Stdio::piped())
            .stderr(Stdio::from(stderr_file.try_clone().unwrap()))
            .spawn()
            .unwrap(),
    );

    let mut stdout = BufReader::new(guard.as_mut().stdout.take().unwrap());
    let mut url_line = String::new();
    assert!(
        stdout.read_line(&mut url_line).unwrap() > 0,
        "empty stdout; stderr: {}",
        read_temp_file(&mut stderr_file)
    );
    for _ in 0..2 {
        let mut line = String::new();
        assert!(stdout.read_line(&mut line).unwrap() > 0);
    }

    let url = url_line
        .trim()
        .strip_prefix("DataScript UI: ")
        .unwrap_or_else(|| panic!("unexpected launch URL line: {url_line}"));
    let rest = url.strip_prefix("http://127.0.0.1:").unwrap();
    let (port_str, _) = rest.split_once('/').unwrap();
    let port: u16 = port_str.parse().unwrap();

    // Wait for `axum::serve(...).with_graceful_shutdown(...)` to actively handle a request
    // before sending SIGINT so the server and shutdown listener are guaranteed to be polling.
    let (status, _, _) = http_request(port, "GET", "/api/info", &[], &[]);
    assert_eq!(status, 401);

    let pid = guard.as_mut().id().to_string();
    let sent = Instant::now();
    let kill = std::process::Command::new("kill")
        .args(["-INT", &pid])
        .status()
        .unwrap();
    assert!(kill.success());

    let deadline = sent + Duration::from_secs(20);
    let status = loop {
        if let Some(status) = guard.as_mut().try_wait().unwrap() {
            break status;
        }
        assert!(
            Instant::now() < deadline,
            "`ds ui` did not shut down within 20s of SIGINT; stderr: {}",
            read_temp_file(&mut stderr_file)
        );
        std::thread::sleep(Duration::from_millis(20));
    };
    let stderr = read_temp_file(&mut stderr_file);
    assert_eq!(status.code(), Some(0), "stderr: {stderr}");
    assert!(stderr.is_empty(), "unexpected stderr: {stderr}");
}
