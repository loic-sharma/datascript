//! `datascript/run` prints exactly what `ds run` prints (M3-05, D-054).
//!
//! This lives with the CLI because it runs both through the `ds` binary: `ds lsp` over stdio,
//! and `ds run --color always` (the renderer `ds run` uses on a color terminal, as VS Code's
//! terminal is). `ds run` writes diagnostics to standard error and tables to standard output;
//! the server returns them in the order they are written.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, ChildStdout, Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tower_lsp_server::ls_types::Uri;

/// A warning, a chart, a table cut by `--max-rows`, and a runtime error at the end.
const PROGRAM: &str = "from 'orders.csv' | sort by order_id | take 1;\n\
                       from 'orders.csv' | project customer_id, amount | render barchart;\n\
                       from 'big.csv' | extend y = x * 1000000000000000\n";

const ORDERS: &str = "order_id,customer_id,amount\n1,c-1,10.5\n2,c-2,20\n3,c-3,7\n";

/// How long `ds lsp` may take to exit after `exit`.
const EXIT_TIMEOUT: Duration = Duration::from_secs(20);

struct Server {
    child: Child,
    input: Option<ChildStdin>,
    output: BufReader<ChildStdout>,
    /// Drains standard error continuously so a noisy server cannot fill the pipe and block.
    stderr: Option<std::thread::JoinHandle<String>>,
    next_id: i64,
}

impl Server {
    fn start(root: &Path) -> Server {
        let mut child = Command::new(env!("CARGO_BIN_EXE_ds"))
            .arg("lsp")
            .current_dir(root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let input = child.stdin.take().unwrap();
        let output = BufReader::new(child.stdout.take().unwrap());
        let mut stderr_pipe = child.stderr.take().unwrap();
        let stderr = std::thread::spawn(move || {
            let mut buf = String::new();
            stderr_pipe.read_to_string(&mut buf).unwrap();
            buf
        });
        let mut server = Server {
            child,
            input: Some(input),
            output,
            stderr: Some(stderr),
            next_id: 0,
        };
        let root = uri_of(root);
        server.request(
            "initialize",
            json!({
                "processId": null,
                "rootUri": root,
                "workspaceFolders": [{ "uri": root, "name": "w" }],
                "capabilities": {}
            }),
        );
        server.notify("initialized", json!({}));
        server
    }

    fn send(&mut self, message: Value) {
        let body = message.to_string();
        let input = self.input.as_mut().expect("stdin still open");
        write!(input, "Content-Length: {}\r\n\r\n{body}", body.len()).unwrap();
        input.flush().unwrap();
    }

    fn notify(&mut self, method: &str, params: Value) {
        self.send(json!({ "jsonrpc": "2.0", "method": method, "params": params }));
    }

    fn receive(&mut self) -> Value {
        let mut length = None;
        loop {
            let mut line = String::new();
            assert!(
                self.output.read_line(&mut line).unwrap() > 0,
                "server exited"
            );
            let line = line.trim_end();
            if line.is_empty() {
                break;
            }
            if let Some(n) = line.strip_prefix("Content-Length: ") {
                length = Some(n.parse::<usize>().unwrap());
            }
        }
        let mut body = vec![0; length.unwrap()];
        self.output.read_exact(&mut body).unwrap();
        serde_json::from_slice(&body).unwrap()
    }

    fn request(&mut self, method: &str, params: Value) -> Value {
        self.next_id += 1;
        let id = self.next_id;
        self.send(json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }));
        loop {
            let message = self.receive();
            if message["id"] == id && message.get("method").is_none() {
                assert!(message.get("error").is_none(), "{message}");
                return message["result"].clone();
            }
        }
    }

    /// Ends the session as an editor does, `shutdown` then `exit`, keeping standard input
    /// open, and waits for the process to exit on its own. Returns its exit status and
    /// everything it wrote to standard error.
    fn shut_down(mut self) -> (ExitStatus, String) {
        assert_eq!(self.request("shutdown", Value::Null), Value::Null);
        self.notify("exit", Value::Null);
        self.wait_exit("`exit`")
    }

    /// Closes standard input abruptly without sending `shutdown` or `exit` and waits for the
    /// server to exit cleanly on EOF.
    fn close_stdin_abruptly(mut self) -> (ExitStatus, String) {
        self.input.take();
        self.wait_exit("abrupt stdin EOF")
    }

    fn wait_exit(mut self, reason: &str) -> (ExitStatus, String) {
        let deadline = Instant::now() + EXIT_TIMEOUT;
        let status = loop {
            if let Some(status) = self.child.try_wait().unwrap() {
                break status;
            }
            assert!(
                Instant::now() < deadline,
                "`ds lsp` did not exit within {EXIT_TIMEOUT:?} of {reason}"
            );
            std::thread::sleep(Duration::from_millis(20));
        };
        let stderr = self.stderr.take().unwrap().join().unwrap();
        (status, stderr)
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Some(stderr) = self.stderr.take() {
            let _ = stderr.join();
        }
    }
}

/// The `file:` URI of `path`, as an editor sends it, on every platform.
fn uri_of(path: &Path) -> String {
    Uri::from_file_path(path)
        .unwrap_or_else(|| panic!("{} has no file URI", path.display()))
        .as_str()
        .to_owned()
}

/// `ds run --color always <args>` in `dir`: (stdout, stderr).
fn ds_run(dir: &Path, args: &[&str]) -> (String, String) {
    let output = Command::new(env!("CARGO_BIN_EXE_ds"))
        .current_dir(dir)
        .args(["--color", "always", "run"])
        .args(args)
        .output()
        .unwrap();
    (
        String::from_utf8(output.stdout).unwrap(),
        String::from_utf8(output.stderr).unwrap(),
    )
}

/// `lsp` is `stdout` written into `stderr` at one place.
fn assert_interleaved(lsp: &str, stdout: &str, stderr: &str) {
    assert!(!stdout.is_empty());
    let at = lsp
        .find(stdout)
        .unwrap_or_else(|| panic!("the tables differ:\n{lsp}\n---\n{stdout}"));
    let rest = format!("{}{}", &lsp[..at], &lsp[at + stdout.len()..]);
    assert_eq!(rest, stderr, "the diagnostics differ");
}

#[test]
fn run_output_equals_ds_run() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("orders.csv"), ORDERS).unwrap();
    std::fs::write(dir.path().join("big.csv"), "x\n1\n10000\n").unwrap();
    std::fs::write(dir.path().join("report.ds"), PROGRAM).unwrap();
    let mut server = Server::start(dir.path());
    let uri = uri_of(&dir.path().join("report.ds"));
    server.notify(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "datascript", "version": 1, "text": PROGRAM } }),
    );

    let cases: [(Value, Vec<&str>); 3] = [
        (json!({}), vec!["report.ds"]),
        (
            json!({ "maxRows": 1 }),
            vec!["report.ds", "--max-rows", "1"],
        ),
        (
            json!({ "statement": 2 }),
            vec!["report.ds", "--statement", "2"],
        ),
    ];
    for (extra, args) in cases {
        let mut params = json!({ "textDocument": { "uri": uri }, "color": true });
        params
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        let result = server.request("datascript/run", params);
        let (stdout, stderr) = ds_run(dir.path(), &args);
        let output = result["output"].as_str().unwrap();
        assert!(output.contains('\x1b'), "colored: {output:?}");
        assert_interleaved(output, &stdout, &stderr);
        // The program shows every kind of output it is meant to.
        assert!(stderr.contains("DS5001"), "{stderr}");
        if args.len() < 3 || args[1] == "--max-rows" {
            assert!(
                stderr.contains("DS2103") && stderr.contains("DS4003"),
                "{stderr}"
            );
        }
        if args.get(1) == Some(&"--max-rows") {
            assert!(stdout.contains("… 2 more rows"), "{stdout}");
        }
        // Only the third statement fails; `ds run` exits with 1 then.
        assert_eq!(result["failed"], stderr.contains("DS4003"), "{args:?}");
    }

    // The server wrote nothing outside the protocol, and exits cleanly on `exit` after
    // `shutdown` without waiting for its input to close.
    let (status, stderr) = server.shut_down();
    assert!(status.success(), "`ds lsp` exited with {status}");
    assert_eq!(stderr, "", "`ds lsp` wrote to standard error");
}

#[test]
fn abrupt_stdin_eof_exits_cleanly_with_empty_stderr() {
    let dir = tempfile::tempdir().unwrap();
    let server = Server::start(dir.path());
    let (status, stderr) = server.close_stdin_abruptly();
    assert!(status.success(), "`ds lsp` exited with {status}");
    assert_eq!(stderr, "", "`ds lsp` wrote to standard error");
}

fn decode_base64(input: &str) -> Vec<u8> {
    let val = |b: u8| -> u8 {
        match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            other => panic!("invalid base64 byte: {other}"),
        }
    };
    let bytes = input.as_bytes();
    let (chunks, rem) = bytes.as_chunks::<4>();
    assert!(rem.is_empty(), "base64 length must be a multiple of 4");
    let mut out = Vec::with_capacity(chunks.len() * 3);
    for chunk in chunks {
        let a = val(chunk[0]);
        let b = val(chunk[1]);
        out.push((a << 2) | (b >> 4));
        if chunk[2] != b'=' {
            let c = val(chunk[2]);
            out.push((b << 4) | (c >> 2));
            if chunk[3] != b'=' {
                let d = val(chunk[3]);
                out.push((c << 6) | d);
            }
        }
    }
    out
}

fn decode_arrow_stream(b64: &str) -> (arrow_schema::SchemaRef, Vec<arrow_array::RecordBatch>) {
    let bytes = decode_base64(b64);
    let reader = arrow_ipc::reader::StreamReader::try_new(std::io::Cursor::new(bytes), None)
        .expect("valid Arrow IPC stream from `datascript/run`");
    let schema = reader.schema();
    let batches = reader.map(|b| b.expect("valid Arrow batch")).collect();
    (schema, batches)
}

fn ds_run_arrow(
    dir: &Path,
    args: &[&str],
) -> (arrow_schema::SchemaRef, Vec<arrow_array::RecordBatch>) {
    let output = Command::new(env!("CARGO_BIN_EXE_ds"))
        .current_dir(dir)
        .args(["run", "--format", "arrow"])
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "`ds run --format arrow {args:?}` failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let reader = arrow_ipc::reader::FileReader::try_new(std::io::Cursor::new(output.stdout), None)
        .expect("valid Arrow IPC file from `ds run --format arrow`");
    let schema = reader.schema();
    let batches = reader.map(|b| b.expect("valid CLI Arrow batch")).collect();
    (schema, batches)
}

#[test]
fn run_arrow_over_stdio_matches_ds_run() {
    let dir = tempfile::tempdir().unwrap();
    let program = "from 'orders.csv' | sort by order_id asc;\n\
                   from 'orders.csv' | project customer_id, amount | sort by customer_id asc | render barchart with (title = \"Sales\")\n";
    std::fs::write(dir.path().join("orders.csv"), ORDERS).unwrap();
    std::fs::write(dir.path().join("report.ds"), program).unwrap();

    let mut server = Server::start(dir.path());
    let uri = uri_of(&dir.path().join("report.ds"));
    server.notify(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "datascript", "version": 1, "text": program } }),
    );

    let result = server.request(
        "datascript/run",
        json!({ "textDocument": { "uri": uri }, "format": "arrow" }),
    );
    assert_eq!(result["failed"], false, "{result}");
    assert_eq!(result["output"], "");
    assert_eq!(result["rowLimit"], 10_000);
    assert_eq!(result["diagnosticsVersion"], 1);
    assert!(
        result["diagnostics"]
            .as_array()
            .is_none_or(|d| !d.iter().any(|x| x["code"] == "DS5001")),
        "arrow format must not emit DS5001: {result}"
    );

    let results = result["results"].as_array().unwrap();
    assert_eq!(results.len(), 2, "{result}");

    for (idx, stmt_num) in [(0usize, "1"), (1usize, "2")] {
        assert_eq!(results[idx]["statementIndex"], idx);
        assert_eq!(results[idx]["rows"], 3);
        assert_eq!(results[idx]["truncated"], false);
        let (lsp_schema, lsp_batches) =
            decode_arrow_stream(results[idx]["arrowIpc"].as_str().unwrap());
        let (cli_schema, cli_batches) =
            ds_run_arrow(dir.path(), &["report.ds", "--statement", stmt_num]);
        assert_eq!(
            lsp_schema, cli_schema,
            "schema mismatch on statement {stmt_num}"
        );
        assert_eq!(lsp_batches.iter().map(|b| b.num_rows()).sum::<usize>(), 3);
        assert_eq!(
            datascript_engine::table::format_table(&lsp_schema, &lsp_batches),
            datascript_engine::table::format_table(&cli_schema, &cli_batches),
            "row data mismatch on statement {stmt_num}"
        );
    }
    assert_eq!(results[1]["render"]["kind"], "barchart");
    assert_eq!(results[1]["render"]["title"], "Sales");

    // `maxRows` truncates over stdio JSON-RPC and emits DS4060.
    let limited = server.request(
        "datascript/run",
        json!({ "textDocument": { "uri": uri }, "statement": 1, "format": "arrow", "maxRows": 2 }),
    );
    assert_eq!(limited["failed"], false, "{limited}");
    assert_eq!(limited["rowLimit"], 2);
    let limited_results = limited["results"].as_array().unwrap();
    assert_eq!(limited_results.len(), 1);
    assert_eq!(limited_results[0]["rows"], 2);
    assert_eq!(limited_results[0]["truncated"], true);
    assert_eq!(limited_results[0]["diagnostics"][0]["code"], "DS4060");
    let (_, limited_batches) =
        decode_arrow_stream(limited_results[0]["arrowIpc"].as_str().unwrap());
    assert_eq!(
        limited_batches.iter().map(|b| b.num_rows()).sum::<usize>(),
        2
    );

    let (status, stderr) = server.shut_down();
    assert!(status.success(), "`ds lsp` exited with {status}");
    assert_eq!(stderr, "", "`ds lsp` wrote to standard error");
}
