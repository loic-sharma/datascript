//! Unix PTY integration tests for the interactive TTY REPL and TTY Arrow refusal (M2-69).
//!
//! Uses `portable-pty` so the child `ds` process sees a real terminal without requiring `unsafe`
//! code in `datascript-cli`.

#![cfg(unix)]

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use portable_pty::{CommandBuilder, PtySize, native_pty_system};

const TIMEOUT: Duration = Duration::from_secs(30);

fn data_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/data")
}

/// Strips ANSI CSI (`ESC [ ... final`) and OSC (`ESC ] ... BEL/ST`) sequences and lone `\r`
/// characters so assertions can match human-visible terminal output reliably.
fn strip_ansi(bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes);
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            match chars.peek().copied() {
                Some('[') => {
                    chars.next();
                    // CSI parameters (0x30–0x3F), intermediates (0x20–0x2F), final (0x40–0x7E).
                    for ch in chars.by_ref() {
                        if ('@'..='~').contains(&ch) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    // OSC terminated by BEL (\x07) or ST (ESC \).
                    while let Some(ch) = chars.next() {
                        if ch == '\x07' {
                            break;
                        }
                        if ch == '\x1b' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                Some(_) => {
                    chars.next();
                }
                None => {}
            }
        } else if c != '\r' {
            out.push(c);
        }
    }
    out
}

/// Interactive `ds` child running inside a Unix PTY.
struct PtyProcess {
    child: Box<dyn portable_pty::Child + Send + Sync>,
    writer: Option<Arc<Mutex<Box<dyn Write + Send>>>>,
    output: Arc<(Mutex<Vec<u8>>, Condvar)>,
    reader_thread: Option<std::thread::JoinHandle<()>>,
    /// Keeps the master PTY handle alive for the lifetime of the test.
    master: Option<Box<dyn portable_pty::MasterPty + Send>>,
}

impl PtyProcess {
    fn spawn(cwd: &Path, home: &Path, args: &[&str]) -> Self {
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: 24,
                cols: 120,
                pixel_width: 0,
                pixel_height: 0,
            })
            .expect("open PTY pair");

        let mut cmd = CommandBuilder::new(env!("CARGO_BIN_EXE_ds"));
        cmd.cwd(cwd);
        cmd.env_remove("NO_COLOR");
        cmd.env("TERM", "xterm-256color");
        cmd.env("HOME", home);
        cmd.env("XDG_DATA_HOME", home);
        for arg in args {
            cmd.arg(arg);
        }

        let child = pair.slave.spawn_command(cmd).expect("spawn ds in PTY");
        // Drop slave immediately so reading the master sees EOF once the child exits.
        drop(pair.slave);

        let mut reader = pair.master.try_clone_reader().expect("clone PTY reader");
        let writer: Arc<Mutex<Box<dyn Write + Send>>> =
            Arc::new(Mutex::new(pair.master.take_writer().expect("PTY writer")));
        let output = Arc::new((Mutex::new(Vec::<u8>::new()), Condvar::new()));

        let reader_writer = writer.clone();
        let reader_output = output.clone();
        let reader_thread = std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            // Small rolling tail so a split `ESC[6n` cursor-position query is still caught.
            let mut dsr_tail = Vec::<u8>::new();
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                    Ok(n) => {
                        let chunk = &buf[..n];
                        dsr_tail.extend_from_slice(chunk);
                        // Respond to `ESC[6n` (Device Status Report) so crossterm/reedline never
                        // stalls waiting for cursor position.
                        let mut responded = 0usize;
                        let needle = b"\x1b[6n";
                        let mut search = 0usize;
                        while let Some(pos) = dsr_tail[search..]
                            .windows(needle.len())
                            .position(|w| w == needle)
                        {
                            responded += 1;
                            search += pos + needle.len();
                        }
                        if responded > 0 {
                            if let Ok(mut w) = reader_writer.lock() {
                                for _ in 0..responded {
                                    let _ = w.write_all(b"\x1b[1;1R");
                                }
                                let _ = w.flush();
                            }
                            dsr_tail.drain(..search);
                        } else if dsr_tail.len() > needle.len() {
                            let drop_to = dsr_tail.len() - (needle.len() - 1);
                            dsr_tail.drain(..drop_to);
                        }

                        let (lock, cv) = &*reader_output;
                        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
                        guard.extend_from_slice(chunk);
                        cv.notify_all();
                    }
                }
            }
            let (lock, cv) = &*reader_output;
            let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            cv.notify_all();
        });

        PtyProcess {
            child,
            writer: Some(writer),
            output,
            reader_thread: Some(reader_thread),
            master: Some(pair.master),
        }
    }

    fn send(&self, bytes: &[u8]) {
        let mut w = self
            .writer
            .as_ref()
            .expect("PTY writer still open")
            .lock()
            .unwrap();
        w.write_all(bytes).expect("write to PTY");
        w.flush().expect("flush PTY");
    }

    fn clean_output(&self) -> String {
        let (lock, _) = &*self.output;
        let raw = lock.lock().unwrap();
        strip_ansi(&raw)
    }

    /// Waits until `clean_output()[since..]` contains `needle`, returning the byte index in
    /// `clean_output()` right after the matched occurrence.
    fn wait_for_since(&self, since: usize, needle: &str) -> usize {
        let deadline = Instant::now() + TIMEOUT;
        let (lock, cv) = &*self.output;
        let mut raw = lock.lock().unwrap();
        loop {
            let clean = strip_ansi(&raw);
            if since <= clean.len()
                && let Some(pos) = clean[since..].find(needle)
            {
                return since + pos + needle.len();
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            assert!(
                !remaining.is_zero(),
                "timed out waiting for {needle:?} after offset {since}; output so far:\n{}",
                clean
            );
            let (guard, _) = cv.wait_timeout(raw, remaining).unwrap();
            raw = guard;
        }
    }

    /// Waits for the child process to exit and drains all remaining PTY output.
    fn wait_and_drain(mut self) -> (u32, String) {
        let status = self.child.wait().expect("wait for PTY child");
        // Drop writer & master before joining reader thread so macOS PTY master EOFs promptly.
        self.writer.take();
        self.master.take();
        if let Some(handle) = self.reader_thread.take() {
            let _ = handle.join();
        }
        let clean = {
            let (lock, _) = &*self.output;
            let raw = lock.lock().unwrap();
            strip_ansi(&raw)
        };
        (status.exit_code(), clean)
    }
}

impl Drop for PtyProcess {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        self.writer.take();
        self.master.take();
        if let Some(handle) = self.reader_thread.take() {
            let _ = handle.join();
        }
    }
}

#[test]
fn interactive_tty_repl_multiline_ctrl_c_cancel_hints_and_ctrl_d_exit() {
    use std::fs::OpenOptions;
    use std::sync::mpsc;

    let home = tempfile::tempdir().unwrap();
    let fifo_dir = tempfile::tempdir().unwrap();
    let fifo_path = fifo_dir.path().join("slow.csv");
    let mkfifo_status = std::process::Command::new("mkfifo")
        .arg(&fifo_path)
        .status()
        .expect("run mkfifo");
    assert!(mkfifo_status.success(), "mkfifo failed");

    let pty = PtyProcess::spawn(&data_dir(), home.path(), &[]);

    // 1. Startup banner and initial prompt.
    let mut cursor = pty.wait_for_since(0, "type .help for help");
    cursor = pty.wait_for_since(cursor, "ds> ");

    // 2. Ctrl-C on an empty prompt prints the exit hint.
    pty.send(b"\x03");
    cursor = pty.wait_for_since(cursor, "press Ctrl-D or type .quit to exit");
    cursor = pty.wait_for_since(cursor, "ds> ");

    // 3. Ctrl-C on a non-empty prompt clears the buffer WITHOUT printing the exit hint.
    let before_nonempty_ctrl_c = cursor;
    pty.send(b"from 'orders.csv'");
    cursor = pty.wait_for_since(cursor, "orders.csv");
    pty.send(b"\x03");
    // Wait for the fresh prompt after Ctrl-C before sending the next command.
    cursor = pty.wait_for_since(cursor, "ds> ");
    // Submit `.tables` to synchronize on the next prompt cycle and verify the hint was absent.
    pty.send(b".tables\r");
    cursor = pty.wait_for_since(cursor, "no host tables or saved lets yet");
    cursor = pty.wait_for_since(cursor, "ds> ");
    let between = &pty.clean_output()[before_nonempty_ctrl_c..cursor];
    assert!(
        !between.contains("press Ctrl-D or type .quit to exit"),
        "non-empty Ctrl-C must not print exit hint:\n{between}"
    );

    // 4. Multiline submit: semicolon-terminated `let` across two lines, then blank-line submit.
    pty.send(b"let big = from 'orders.csv'\r");
    cursor = pty.wait_for_since(cursor, "'orders.csv'\n");
    cursor = pty.wait_for_since(cursor, "..> ");
    pty.send(b"| where amount > 150;\r");
    cursor = pty.wait_for_since(cursor, "> 150;\n");
    cursor = pty.wait_for_since(cursor, "ds> ");

    pty.send(b"from big\r");
    cursor = pty.wait_for_since(cursor, "from big\n");
    cursor = pty.wait_for_since(cursor, "..> ");
    pty.send(b"| count\r");
    cursor = pty.wait_for_since(cursor, "| count\n");
    cursor = pty.wait_for_since(cursor, "..> ");
    pty.send(b"\r");
    cursor = pty.wait_for_since(cursor, "10\n");
    cursor = pty.wait_for_since(cursor, "ds> ");

    // Build a tiny chain of saved lets whose join produces trillions of rows (instant to check,
    // runs indefinitely until cancelled).
    for def in [
        "let j1 = from 'orders.csv' | project customer_id;",
        "let j2 = from j1 | join kind = inner j1 on customer_id | project customer_id;",
        "let j3 = from j2 | join kind = inner j2 on customer_id | project customer_id;",
        "let j4 = from j3 | join kind = inner j3 on customer_id | project customer_id;",
        "let j5 = from j4 | join kind = inner j4 on customer_id | project customer_id;",
    ] {
        pty.send(format!("{def}\r").as_bytes());
        cursor = pty.wait_for_since(cursor, "customer_id;\n");
        cursor = pty.wait_for_since(cursor, "ds> ");
    }

    // 5. Ctrl-C cancels a slow query and preserves saved `let big`.
    // Query 1 flushes immediately so we know `ds` has left reedline and entered execution.
    pty.send(b"from big | take 1 | project order_id; from j5 | count;\r");
    cursor = pty.wait_for_since(cursor, "== query 1");
    cursor = pty.wait_for_since(cursor, "o-");
    pty.send(b"\x03");
    cursor = pty.wait_for_since(cursor, "query cancelled");
    cursor = pty.wait_for_since(cursor, "ds> ");

    pty.send(b"from big | count;\r");
    cursor = pty.wait_for_since(cursor, "10\n");
    cursor = pty.wait_for_since(cursor, "ds> ");

    // 6. Ctrl-C cancels a slow `.describe` and preserves saved `let big`.
    pty.send(b".describe j5\r");
    // Wait for `.describe j5` echo followed by a newline indicating submission left reedline.
    cursor = pty.wait_for_since(cursor, ".describe j5\n");
    std::thread::sleep(Duration::from_millis(150));
    pty.send(b"\x03");
    cursor = pty.wait_for_since(cursor, "query cancelled");
    cursor = pty.wait_for_since(cursor, "ds> ");

    pty.send(b"from big | count;\r");
    cursor = pty.wait_for_since(cursor, "10\n");
    cursor = pty.wait_for_since(cursor, "ds> ");

    // 7. Ctrl-C cancels a blocking `.schema` (blocked reading a Unix FIFO) and preserves `let big`.
    //
    // `sources::single_file` opens the path once synchronously to check permissions, then closes it
    // before `CsvFormat::infer_schema` opens it a second time inside `spawn_blocking` (an `.await`
    // point in `repl.meta`). Opening and immediately closing the FIFO write end once lets the
    // synchronous check pass while guaranteeing the second `open(O_RDONLY)` inside `spawn_blocking`
    // blocks indefinitely until Ctrl-C cancels `repl.meta`.
    use std::sync::atomic::{AtomicBool, Ordering};
    let (opened_tx, opened_rx) = mpsc::channel::<()>();
    let opened_flag = Arc::new(AtomicBool::new(false));
    struct FifoGuard {
        opened: Arc<AtomicBool>,
        thread: Option<std::thread::JoinHandle<()>>,
    }
    impl Drop for FifoGuard {
        fn drop(&mut self) {
            if self.opened.load(Ordering::SeqCst)
                && let Some(t) = self.thread.take()
            {
                let _ = t.join();
            }
        }
    }
    let fifo_writer_path = fifo_path.clone();
    let opened_in_thread = opened_flag.clone();
    let fifo_guard = FifoGuard {
        opened: opened_flag,
        thread: Some(std::thread::spawn(move || {
            // Blocks on POSIX until `sources::single_file` opens the FIFO for reading, then closes
            // the write end immediately so DataFusion's `spawn_blocking` open blocks forever.
            if let Ok(writer) = OpenOptions::new().write(true).open(&fifo_writer_path) {
                drop(writer);
                opened_in_thread.store(true, Ordering::SeqCst);
                let _ = opened_tx.send(());
            }
        })),
    };

    let schema_cmd = format!(".schema '{}'\r", fifo_path.display());
    pty.send(schema_cmd.as_bytes());
    opened_rx
        .recv_timeout(TIMEOUT)
        .expect("timed out waiting for `.schema` to open FIFO");
    // Give `infer_schema` a moment to enter its `spawn_blocking` open before sending Ctrl-C.
    std::thread::sleep(Duration::from_millis(50));
    pty.send(b"\x03");
    cursor = pty.wait_for_since(cursor, "query cancelled");
    cursor = pty.wait_for_since(cursor, "ds> ");
    drop(fifo_guard);

    // Unblock any `spawn_blocking` `File::open` still waiting on the FIFO so `tokio::Runtime`
    // shuts down immediately on Ctrl-D (O_NONBLOCK never blocks if no reader is waiting).
    {
        use std::os::unix::fs::OpenOptionsExt;
        let _ = OpenOptions::new()
            .write(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(&fifo_path);
    }

    pty.send(b"from big | count;\r");
    cursor = pty.wait_for_since(cursor, "10\n");
    cursor = pty.wait_for_since(cursor, "ds> ");
    let _ = cursor;

    // 8. Ctrl-D on an empty prompt exits cleanly with code 0.
    pty.send(b"\x04");
    let (code, clean) = pty.wait_and_drain();
    assert_eq!(code, 0, "expected clean exit on Ctrl-D; output:\n{clean}");
}

#[test]
fn tty_refuses_binary_arrow_on_stdout_but_allows_output_file() {
    let home = tempfile::tempdir().unwrap();
    let out_dir = tempfile::tempdir().unwrap();
    let out_file = out_dir.path().join("result.arrow");

    // Attached to a PTY without `--output`: refuses binary Arrow IPC with exit code 2.
    let pty = PtyProcess::spawn(
        &data_dir(),
        home.path(),
        &[
            "run",
            "-e",
            "from 'orders.csv' | take 1",
            "--format",
            "arrow",
        ],
    );
    let (code, clean) = pty.wait_and_drain();
    assert_eq!(
        code, 2,
        "expected exit code 2 on TTY Arrow refusal:\n{clean}"
    );
    assert!(
        clean.contains("refusing to write binary Arrow data to the terminal"),
        "missing refusal message:\n{clean}"
    );
    assert!(clean.contains("--output"), "missing --output tip:\n{clean}");

    // Attached to a PTY with `--output <file>`: succeeds with exit code 0 and writes valid IPC.
    let pty = PtyProcess::spawn(
        &data_dir(),
        home.path(),
        &[
            "run",
            "-e",
            "from 'orders.csv' | take 1",
            "--format",
            "arrow",
            "--output",
            out_file.to_str().unwrap(),
        ],
    );
    let (code, clean) = pty.wait_and_drain();
    assert_eq!(code, 0, "expected exit code 0 with --output:\n{clean}");
    let file = std::fs::File::open(&out_file).expect("open written arrow file");
    let reader = arrow_ipc::reader::FileReader::try_new(file, None).expect("valid Arrow IPC");
    let rows: usize = reader.map(|b| b.unwrap().num_rows()).sum();
    assert_eq!(rows, 1);
}
