//! The `ds` command-line tool: `ds check`, `ds run`, `ds explain`, and the REPL when there is
//! no command (ARCHITECTURE.md § Frontends).
//!
//! - [`repl`]: the interactive REPL, or the same loop over piped standard input.
//! - [`args`]: the command line, with examples in every `--help`.
//! - [`script`]: loading a script from a file, `-e` or stdin, and reporting diagnostics.
//! - [`output`]: printing results as a table, CSV, JSON, NDJSON or Arrow IPC.
//!
//! Exit codes: 0 success, 1 the program has errors (or warnings with `--deny-warnings`), 2 usage
//! or internal error, 130 interrupted by Ctrl-C.

mod args;
mod output;
mod repl;
mod script;

use std::io::Write;
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;

use clap::Parser;
use datascript_compiler::SourceRef;
use datascript_compiler::source::format_of_path;
use datascript_datafusion::DataFusionEngine;
use datascript_diagnostics::codes::DS3002;
use datascript_diagnostics::{Diagnostic, JsonReport, Severity, Span};
use datascript_engine::{Session, SystemClock};

use crate::args::{
    CheckArgs, CheckFormat, Cli, ColorChoice, Command, ExplainArgs, RunArgs, TableArg, UiArgs,
};
use crate::output::{Destination, OutputError};
use crate::script::{Prepared, Reporter, Sources};

/// The program has errors.
const EXIT_ERRORS: u8 = 1;
/// A usage error, an unreadable script or an internal error.
const EXIT_USAGE: u8 = 2;
/// Interrupted by Ctrl-C (128 + SIGINT, as shells report it).
const EXIT_INTERRUPTED: u8 = 130;

fn main() -> ExitCode {
    let cli = Cli::parse();
    let Some(command) = cli.command else {
        // The REPL handles Ctrl-C per submission instead of exiting (M1-12).
        return repl::main(cli);
    };
    if cli.repl.given() {
        args::usage_error(
            "`--table` and `--max-rows` before the command are settings of the REPL",
            "put them after the command, such as `ds run report.ds --table orders=orders.csv`",
        );
    }
    if let Command::Lsp(_) = command {
        return lsp();
    }
    if let Command::Ui(args) = command {
        return ui(args, cli.color);
    }
    // A worker thread runs the program, so the main thread stays free to notice Ctrl-C even
    // while a query is busy computing.
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(e) => {
            eprintln!("error: cannot start the async runtime: {e}");
            return ExitCode::from(EXIT_USAGE);
        }
    };
    runtime.block_on(async {
        let work = tokio::spawn(run(command, cli.color));
        tokio::select! {
            joined = work => joined.unwrap_or_else(|e| {
                eprintln!("error: internal error: {e}");
                eprintln!("  = note: this is a bug in DataScript; please report it");
                ExitCode::from(EXIT_USAGE)
            }),
            _ = tokio::signal::ctrl_c() => {
                eprintln!("\ninterrupted: stopped before the program finished");
                let _ = std::io::stderr().flush();
                // Exiting drops the running query, which cancels it.
                std::process::exit(i32::from(EXIT_INTERRUPTED));
            }
        }
    })
}

async fn run(command: Command, color: ColorChoice) -> ExitCode {
    let reporter = Reporter::new(color);
    let code = match command {
        Command::Check(args) => check(args, &reporter).await,
        Command::Run(args) => run_script(args, &reporter).await,
        Command::Explain(args) => explain(args, &reporter).await,
        Command::Lsp(_) => unreachable!("`main` serves the LSP before this"),
        Command::Ui(_) => unreachable!("`main` serves the UI before this"),
    };
    ExitCode::from(code)
}

/// `ds lsp`: serves the LSP over stdio until the client exits. Ctrl-C is not caught here: the
/// editor owns the process, and stdout carries only the protocol.
fn lsp() -> ExitCode {
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(e) => {
            eprintln!("error: cannot start the async runtime: {e}");
            return ExitCode::from(EXIT_USAGE);
        }
    };
    let session = Session::new(Arc::new(DataFusionEngine::default()), Arc::new(SystemClock));
    runtime.block_on(datascript_lsp::serve_stdio(Arc::new(session)));
    ExitCode::SUCCESS
}

/// `ds ui [dir]`: starts the local axum server on 127.0.0.1, prints the launch URL with its
/// per-launch token, opens the browser unless `--no-open`, and serves until Ctrl-C.
fn ui(args: UiArgs, color: ColorChoice) -> ExitCode {
    let reporter = Reporter::new(color);
    let session = match session(&args.tables.tables) {
        Ok(session) => Arc::new(session),
        Err(d) => return ExitCode::from(reporter.fail_usage(&Sources::new(), &d)),
    };
    let root = args.dir.unwrap_or_else(|| PathBuf::from("."));
    let root_display = root.display().to_string();
    let requested_port = args.port;
    let host_tables = args.tables.tables.into_iter().map(|t| t.name).collect();
    let mut config = datascript_server::ServerConfig::new(root);
    config.port = requested_port;
    config.host_tables = host_tables;
    if let Some(dir) = std::env::var_os("DATASCRIPT_CONFIG_DIR").filter(|v| !v.is_empty()) {
        config.config_dir = Some(PathBuf::from(dir));
    }
    if let Some(dir) = std::env::var_os("DATASCRIPT_CACHE_DIR").filter(|v| !v.is_empty()) {
        config.cache_dir = Some(PathBuf::from(dir));
    }

    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(e) => {
            eprintln!("error: cannot start the async runtime: {e}");
            return ExitCode::from(EXIT_USAGE);
        }
    };

    runtime.block_on(async move {
        let server = match datascript_server::BoundServer::bind(session, config).await {
            Ok(server) => server,
            Err(e) => {
                report_ui_bind_error(&root_display, requested_port, &e);
                return ExitCode::from(EXIT_USAGE);
            }
        };
        // Register the signal listener before announcing "Press Ctrl-C to stop." so a SIGINT
        // delivered immediately after startup cannot race ahead of handler installation.
        let shutdown = install_shutdown_signal();

        let url = server.launch_url();
        println!("DataScript UI: {url}");
        println!("Workspace root: {}", server.root().display());
        println!("Press Ctrl-C to stop.");
        let _ = std::io::stdout().flush();

        if !args.no_open
            && let Err(e) = open::that_detached(&url)
        {
            eprintln!(
                "note: could not open the browser automatically ({e}); open the URL above manually"
            );
        }

        if let Err(e) = server.serve_with_shutdown(shutdown).await {
            eprintln!("error: UI server stopped with an error: {e}");
            return ExitCode::from(EXIT_USAGE);
        }
        ExitCode::SUCCESS
    })
}

/// Installs a Ctrl-C listener eagerly so signals arriving before the caller reaches its first
/// `.await` (or between sequential phases) are caught and buffered instead of dropped or
/// terminating the process.
#[cfg(unix)]
pub(crate) fn install_shutdown_signal()
-> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
    match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt()) {
        Ok(mut sig) => Box::pin(async move {
            let _ = sig.recv().await;
        }),
        Err(_) => Box::pin(async {
            let _ = tokio::signal::ctrl_c().await;
        }),
    }
}

#[cfg(not(unix))]
pub(crate) fn install_shutdown_signal()
-> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
    Box::pin(async {
        let _ = tokio::signal::ctrl_c().await;
    })
}

/// Prints a plain, actionable startup error for `ds ui`, naming the workspace path or port.
fn report_ui_bind_error(root: &str, port: u16, error: &std::io::Error) {
    eprint!("{}", format_ui_bind_error(root, port, error));
}

/// Formats a plain, actionable startup error for `ds ui`, naming the workspace path or port.
fn format_ui_bind_error(root: &str, port: u16, error: &std::io::Error) -> String {
    use std::io::ErrorKind;
    match error.kind() {
        ErrorKind::NotFound => format!(
            "error: workspace directory `{root}` does not exist\n\
             \x20 = help: check the path or create the directory before starting `ds ui`\n"
        ),
        ErrorKind::InvalidInput => {
            let help = std::path::Path::new(root)
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .map(|p| format!("pass its parent folder instead: `ds ui {}`", p.display()))
                .unwrap_or_else(|| "pass a folder path to `ds ui`, such as `ds ui .`".to_string());
            format!(
                "error: `{root}` is not a directory\n\
                 \x20 = help: {help}\n"
            )
        }
        ErrorKind::PermissionDenied => format!(
            "error: permission denied accessing `{root}`\n\
             \x20 = help: check that the directory can be read by the current user\n"
        ),
        ErrorKind::AddrInUse => format!(
            "error: port {port} on 127.0.0.1 is already in use\n\
             \x20 = help: choose another port with `--port <port>`, or omit `--port` to use a random free port\n"
        ),
        _ => format!("error: cannot start the UI server for `{root}`: {error}\n"),
    }
}

/// A session over the DataFusion engine with the `--table` host tables, or the diagnostic for a
/// table whose format cannot be told.
pub(crate) fn session(tables: &[TableArg]) -> Result<Session, Diagnostic> {
    let mut engine = DataFusionEngine::default();
    for table in tables {
        if format_of_path(&table.path).is_none() {
            return Err(unknown_table_format(table));
        }
        // The engine resolves a host table's relative path against the script's directory, but
        // on the command line the user means the current directory (D-044).
        let path = std::path::absolute(&table.path).unwrap_or_else(|_| PathBuf::from(&table.path));
        engine = engine.with_table(
            table.name.clone(),
            SourceRef::for_path(path.to_string_lossy()),
        );
    }
    Ok(Session::new(Arc::new(engine), Arc::new(SystemClock)))
}

/// `DS3002` for `--table name=path` whose path has no known extension.
fn unknown_table_format(table: &TableArg) -> Diagnostic {
    let stem = std::path::Path::new(&table.path)
        .file_stem()
        .map_or_else(|| "data".into(), |s| s.to_string_lossy());
    Diagnostic::error(
        DS3002,
        format!("cannot tell the format of `{}`", table.path),
    )
    .help(format!(
        "rename the file so its name ends in a known extension, such as `{stem}.csv`, and pass \
         `--table {}=<new path>`",
        table.name
    ))
    .note(
        "formats come from the extension: .csv, .tsv, .parquet, .json, .ndjson and .jsonl, and \
         CSV, TSV and JSON may end in .gz, .bz2, .xz or .zst",
    )
}

async fn check(args: CheckArgs, reporter: &Reporter) -> u8 {
    let session = match session(&args.tables.tables) {
        Ok(session) => session,
        Err(d) => {
            return match report_check(args.format, reporter, &Sources::new(), &[d]) {
                Ok(()) => EXIT_USAGE,
                Err(code) => code,
            };
        }
    };
    let mut sources = Sources::new();
    let mut all = Vec::new();
    let mut unreadable = false;
    for path in &args.files {
        let script = match sources.load_path(path) {
            Ok(script) => script,
            Err(d) => {
                unreadable = true;
                all.push(d);
                continue;
            }
        };
        let ctx = session.exec_context(&script.base_dir);
        let prepared = Prepared::new(sources.file(&script), &script);
        let (check_src, check_file) = prepared.check_source();
        let analysis = session.check(check_src, check_file, &ctx).await;
        all.extend(prepared.map_diagnostics(analysis.diagnostics));
    }
    if let Err(code) = report_check(args.format, reporter, &sources, &all) {
        return code;
    }
    check_exit_code(unreadable, &all, args.deny_warnings)
}

/// Prints `ds check` diagnostics in the chosen format, handling write errors (including
/// `BrokenPipe`) through [`output::write_stdout`].
fn report_check(
    format: CheckFormat,
    reporter: &Reporter,
    sources: &Sources,
    diagnostics: &[Diagnostic],
) -> Result<(), u8> {
    match format {
        CheckFormat::Human => {
            reporter.report(sources, diagnostics);
            Ok(())
        }
        CheckFormat::Json => {
            let mut json = JsonReport::new(diagnostics, sources.map()).to_json_pretty();
            json.push('\n');
            output::write_stdout(json.as_bytes()).map_err(OutputError::exit_code)
        }
    }
}

/// 2 if a script could not be read, 1 for errors (and warnings with `--deny-warnings`), else 0.
fn check_exit_code(unreadable: bool, diagnostics: &[Diagnostic], deny_warnings: bool) -> u8 {
    let fails = |d: &Diagnostic| d.is_error() || (deny_warnings && d.severity == Severity::Warning);
    if unreadable {
        EXIT_USAGE
    } else if diagnostics.iter().any(fails) {
        EXIT_ERRORS
    } else {
        0
    }
}

async fn explain(args: ExplainArgs, reporter: &Reporter) -> u8 {
    let mut sources = Sources::new();
    let script = match sources.load(&args.script) {
        Ok(script) => script,
        Err(d) => return reporter.fail_usage(&sources, &d),
    };
    let session = match session(&args.tables.tables) {
        Ok(session) => session,
        Err(d) => return reporter.fail_usage(&sources, &d),
    };
    let ctx = session.exec_context(&script.base_dir);
    let prepared = Prepared::new(sources.file(&script), &script);
    let (explain_src, explain_file) = prepared.check_source();
    match session.explain(explain_src, explain_file, &ctx).await {
        Ok(text) => match output::write_stdout(text.as_bytes()) {
            Ok(()) => 0,
            Err(e) => e.exit_code(),
        },
        Err(diagnostics) => {
            let mapped = prepared.map_diagnostics(diagnostics);
            reporter.report(&sources, &mapped);
            EXIT_ERRORS
        }
    }
}

async fn run_script(args: RunArgs, reporter: &Reporter) -> u8 {
    let mut sources = Sources::new();
    let script = match sources.load(&args.script) {
        Ok(script) => script,
        Err(d) => return reporter.fail_usage(&sources, &d),
    };
    let session = match session(&args.tables.tables) {
        Ok(session) => session,
        Err(d) => return reporter.fail_usage(&sources, &d),
    };
    let destination = Destination::new(args.output.as_deref());
    if args.format.is_binary() && destination.is_terminal() {
        args::usage_error(
            "refusing to write binary Arrow data to the terminal",
            "send it to a file with `--output result.arrow`, or pipe it to another program",
        );
    }
    let prepared = Prepared::new(sources.file(&script), &script);
    let (run_src, run_file) = prepared.check_source();
    let ctx = session.exec_context(&script.base_dir);

    // Checked once; then queries run one at a time, each streamed as it computes (M2-11).
    let mut run = session.start(run_src, run_file, &ctx).await;
    if run.has_errors() {
        let mapped = prepared.map_diagnostics(run.diagnostics);
        reporter.report(&sources, &mapped);
        return EXIT_ERRORS;
    }
    // Formats that hold one result, and `--statement`, need the number of queries first.
    if args.statement.is_some() || args.format.single_result() {
        let lines: Vec<u32> = run
            .queries()
            .iter()
            .map(|q| prepared.line_of(q.span))
            .collect();
        match args.statement {
            Some(n) if n.get() > lines.len() => args::usage_error(
                &format!(
                    "`--statement {n}` is out of range: the program has {}",
                    output::count(lines.len(), "query statement", "query statements")
                ),
                &statement_help(&lines),
            ),
            Some(n) => run.select(n.get() - 1),
            None if lines.len() > 1 => args::usage_error(
                &format!(
                    "`--format {}` prints one result, but the program has {} query statements",
                    args.format.name(),
                    lines.len()
                ),
                &format!(
                    "{}, or use `--format table` or `--format json`, which print them all",
                    statement_help(&lines)
                ),
            ),
            None => {}
        }
    }

    let mut diagnostics = std::mem::take(&mut run.diagnostics);
    diagnostics.extend(chart_not_drawn(charts_of(run.queries())));
    let diagnostics = prepared.map_diagnostics(diagnostics);
    reporter.report(&sources, &diagnostics);
    let layout = output::Layout {
        format: args.format.into(),
        max_rows: args.max_rows,
        frontend: output::Frontend::Run,
    };
    let mut sink = output::Sink::new(destination);
    let line_of = |span: Span| Some(prepared.line_of(span));
    let streamed = output::stream_results(&mut sink, layout, &mut run, &line_of).await;
    // Stop the program before reporting: a write error leaves the current query running.
    drop(run);
    let streamed = match streamed.and_then(|streamed| sink.finish().map(|()| streamed)) {
        Ok(streamed) => streamed,
        Err(e) => return e.exit_code(),
    };
    match streamed.error {
        Some(error) => {
            let error = prepared.map_diagnostic(error);
            reporter.report(&sources, &[error]);
            EXIT_ERRORS
        }
        None => 0,
    }
}

pub(crate) use datascript_engine::printer::{chart_not_drawn, charts_of};

/// "pick one with `--statement <n>`: 1 (line 3), 2 (line 8)".
fn statement_help(lines: &[u32]) -> String {
    let choices: Vec<String> = lines
        .iter()
        .enumerate()
        .map(|(i, line)| format!("{} (line {line})", i + 1))
        .collect();
    if choices.is_empty() {
        "the program has no query to pick".to_string()
    } else {
        format!("pick one with `--statement <n>`: {}", choices.join(", "))
    }
}

impl OutputError {
    /// Reports the error and returns the exit code. A closed pipe (`ds run … | head`) is not an
    /// error: the reader has what it wanted.
    fn exit_code(self) -> u8 {
        match self {
            OutputError::BrokenPipe => 0,
            OutputError::Io { target, error } => {
                eprintln!("error: cannot write to {target}: {error}");
                EXIT_USAGE
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::CommandFactory;

    #[test]
    fn cli_definition_is_valid() {
        Cli::command().debug_assert();
    }

    #[test]
    fn warnings_fail_check_only_when_denied() {
        use datascript_diagnostics::codes::{DS0004, DS1007, DS9001};
        let warning = [Diagnostic::warning(DS0004, "w")];
        let info = [Diagnostic::info(DS1007, "i")];
        let error = [Diagnostic::error(DS9001, "e")];
        assert_eq!(check_exit_code(false, &warning, false), 0);
        assert_eq!(check_exit_code(false, &warning, true), EXIT_ERRORS);
        assert_eq!(check_exit_code(false, &info, true), 0);
        assert_eq!(check_exit_code(false, &error, false), EXIT_ERRORS);
        assert_eq!(check_exit_code(true, &error, false), EXIT_USAGE);
        assert_eq!(check_exit_code(false, &[], true), 0);
    }

    #[test]
    fn statement_help_lists_each_query_with_its_line() {
        assert_eq!(
            statement_help(&[3, 8]),
            "pick one with `--statement <n>`: 1 (line 3), 2 (line 8)"
        );
    }

    #[test]
    fn format_ui_bind_error_covers_every_error_kind_and_nested_parent_tip() {
        use std::io::{Error, ErrorKind};

        let not_found = format_ui_bind_error("missing", 0, &Error::from(ErrorKind::NotFound));
        assert!(not_found.contains("workspace directory `missing` does not exist"));
        assert!(not_found.contains("= help:"));

        // Bare file path falls back to `ds ui .` tip.
        let bare_file =
            format_ui_bind_error("orders.csv", 0, &Error::from(ErrorKind::InvalidInput));
        assert!(bare_file.contains("`orders.csv` is not a directory"));
        assert!(bare_file.contains("such as `ds ui .`"));

        // Nested file path suggests its parent folder.
        let nested_file =
            format_ui_bind_error("data/orders.csv", 0, &Error::from(ErrorKind::InvalidInput));
        assert!(nested_file.contains("`data/orders.csv` is not a directory"));
        assert!(nested_file.contains("pass its parent folder instead: `ds ui data`"));

        let perm = format_ui_bind_error("locked", 0, &Error::from(ErrorKind::PermissionDenied));
        assert!(perm.contains("permission denied accessing `locked`"));
        assert!(perm.contains("can be read by the current user"));

        let in_use = format_ui_bind_error(".", 4567, &Error::from(ErrorKind::AddrInUse));
        assert!(in_use.contains("port 4567 on 127.0.0.1 is already in use"));
        assert!(in_use.contains("--port <port>"));

        let other = format_ui_bind_error(".", 0, &Error::other("unexpected socket failure"));
        assert!(other.contains("cannot start the UI server for `.`: unexpected socket failure"));
    }
}
