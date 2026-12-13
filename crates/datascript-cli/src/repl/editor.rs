//! The interactive REPL on a terminal: reedline with the submit rule, highlighting from the
//! lexer, Tab completion and persistent history.

use std::borrow::Cow;
use std::io::IsTerminal;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use datascript_compiler::ide::{CompletionKind, FileCompletion};
use datascript_compiler::source::format_of_path;
use datascript_diagnostics::FileId;
use datascript_syntax::{OPERATOR_NAMES, SyntaxKind, lex};
use nu_ansi_term::{Color, Style};
use reedline::{
    ColumnarMenu, Completer, Emacs, FileBackedHistory, Highlighter, InputMode, KeyCode,
    KeyModifiers, MenuBuilder, Prompt, PromptEditMode, PromptHistorySearch, Reedline,
    ReedlineEvent, ReedlineMenu, Signal, StyledText, Suggestion, ValidationResult, Validator,
    default_emacs_keybindings,
};

use super::session::{COMMANDS, CompletionContext, MetaAction};
use super::{Printer, ReplSession, Step, input};
use crate::args::ColorChoice;

/// History entries kept.
const HISTORY_SIZE: usize = 1000;

/// Runs the interactive loop until `.quit`, `.exit` or Ctrl-D. Returns the exit code.
pub fn run(
    mut repl: ReplSession,
    printer: Printer,
    runtime: &tokio::runtime::Runtime,
    color: ColorChoice,
) -> u8 {
    let completion = Arc::new(Mutex::new(repl.completion_context()));
    // The buffer as last drawn: reedline clears it before reporting Ctrl-C, so this is how the
    // loop knows whether the prompt was empty.
    let last_buffer = Arc::new(Mutex::new(String::new()));
    let mut editor = editor(
        color,
        completion.clone(),
        runtime.handle().clone(),
        last_buffer.clone(),
    );
    let prompt = ReplPrompt;
    println!(
        "DataScript {} — type .help for help",
        env!("CARGO_PKG_VERSION")
    );
    loop {
        match editor.read_line(&prompt) {
            Ok(Signal::Success(text)) => {
                if text.trim().is_empty() {
                    continue;
                }
                let step = runtime.block_on(submit(&mut repl, &printer, &text));
                *lock(&completion) = repl.completion_context();
                if let Step::Quit = step {
                    return 0;
                }
            }
            Ok(Signal::CtrlC) => {
                if lock(&last_buffer).trim().is_empty() {
                    eprintln!("press Ctrl-D or type .quit to exit");
                }
            }
            Ok(Signal::CtrlD) => return 0,
            // reedline 0.49 has no other signals; any later one is treated as Ctrl-D.
            #[allow(unreachable_patterns)]
            Ok(_) => return 0,
            Err(e) => {
                eprintln!("error: cannot read from the terminal: {e}");
                return crate::EXIT_USAGE;
            }
        }
    }
}

/// Submits one input. Checking and running happen on a worker thread, so the main thread
/// notices Ctrl-C even while a query computes. Ctrl-C drops the work, which cancels any running
/// query, and returns to the prompt; saved lets are kept (D-048).
async fn submit(repl: &mut ReplSession, printer: &Printer, text: &str) -> Step {
    let prepared = if input::is_meta(text) {
        let action = tokio::select! {
            action = repl.meta(text) => action,
            _ = tokio::signal::ctrl_c() => return cancelled(),
        };
        match action {
            MetaAction::Run(prepared) => prepared,
            MetaAction::Done(outcome) => return printer.meta(repl, outcome),
        }
    } else {
        repl.prepare(text)
    };
    let Some(analysis) = interruptible(repl.check_task(&prepared)).await else {
        return cancelled();
    };
    let checked = repl.commit(prepared, analysis);
    if printer.checked(repl, &checked) {
        return Step::Continue { failed: false };
    }
    let Some(task) = repl.run_task(&checked, Box::new(std::io::stdout())) else {
        return Step::Continue { failed: false };
    };
    let Some(report) = interruptible(task).await else {
        return cancelled();
    };
    let ran = repl.finish_run(&checked, report);
    printer.ran(repl, &ran);
    Step::Continue { failed: false }
}

/// Runs `work` on a worker thread until it finishes (`Some`) or Ctrl-C is pressed (`None`, and
/// the work is aborted, which drops and so cancels it).
async fn interruptible<T: Send + 'static>(
    work: impl Future<Output = T> + Send + 'static,
) -> Option<T> {
    interruptible_with(work, async {
        let _ = tokio::signal::ctrl_c().await;
    })
    .await
}

/// Testable core of [`interruptible`]: races a spawned `work` future against `cancel`.
async fn interruptible_with<T: Send + 'static>(
    work: impl Future<Output = T> + Send + 'static,
    cancel: impl Future<Output = ()>,
) -> Option<T> {
    let mut handle = tokio::spawn(work);
    tokio::select! {
        joined = &mut handle => match joined {
            Ok(value) => Some(value),
            Err(e) if e.is_panic() => std::panic::resume_unwind(e.into_panic()),
            Err(_) => None,
        },
        _ = cancel => {
            handle.abort();
            None
        }
    }
}

fn cancelled() -> Step {
    eprintln!("query cancelled");
    Step::Continue { failed: false }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

fn editor(
    color: ColorChoice,
    context: Arc<Mutex<CompletionContext>>,
    runtime: tokio::runtime::Handle,
    last_buffer: Arc<Mutex<String>>,
) -> Reedline {
    let mut keybindings = default_emacs_keybindings();
    keybindings.add_binding(
        KeyModifiers::NONE,
        KeyCode::Tab,
        ReedlineEvent::UntilFound(vec![
            ReedlineEvent::Menu("completion_menu".to_string()),
            ReedlineEvent::MenuNext,
        ]),
    );
    let menu = completion_menu();
    Reedline::create()
        .with_history(history())
        .with_validator(Box::new(SubmitRule))
        .with_highlighter(Box::new(DsHighlighter {
            color: color_on(color),
            last_buffer,
        }))
        .with_completer(Box::new(DsCompleter { context, runtime }))
        .with_menu(ReedlineMenu::EngineCompleter(Box::new(menu)))
        .with_edit_mode(Box::new(Emacs::new(keybindings)))
}

/// The completion menu, configured with `InputMode::FullBuffer` so `DsCompleter` sees the whole
/// buffer on mid-line and mid-word Tab completion instead of only the prefix up to the cursor.
fn completion_menu() -> ColumnarMenu {
    ColumnarMenu::default()
        .with_name("completion_menu")
        .with_input_mode(InputMode::FullBuffer)
}

/// Whether to highlight: the same rule as diagnostics, for standard output.
fn color_on(color: ColorChoice) -> bool {
    let no_color = std::env::var_os("NO_COLOR").is_some_and(|v| !v.is_empty());
    color_on_with(color, no_color, std::io::stdout().is_terminal())
}

/// Pure decision helper for [`color_on`].
fn color_on_with(color: ColorChoice, no_color: bool, is_terminal: bool) -> bool {
    match color {
        ColorChoice::Always => true,
        ColorChoice::Never => false,
        ColorChoice::Auto => !no_color && is_terminal,
    }
}

/// History in `<data dir>/datascript/history`, or in memory if that file cannot be used.
fn history() -> Box<FileBackedHistory> {
    let (history, warning) = open_history(history_path());
    if let Some(reason) = warning {
        eprintln!("warning: history will not be saved ({reason})");
    }
    history
}

/// Opens a file-backed history at `path`, falling back to an in-memory history and returning a
/// warning reason if the directory or file cannot be opened.
fn open_history(path: Option<PathBuf>) -> (Box<FileBackedHistory>, Option<String>) {
    let file = path.ok_or_else(|| "there is no data directory".to_string());
    let opened = file.and_then(|path| {
        if let Some(dir) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        }
        FileBackedHistory::with_file(HISTORY_SIZE, path.clone())
            .map_err(|e| format!("{}: {e}", path.display()))
    });
    match opened {
        Ok(history) => (Box::new(history), None),
        Err(reason) => (
            Box::new(
                FileBackedHistory::new(HISTORY_SIZE)
                    .expect("an in-memory history with a nonzero size"),
            ),
            Some(reason),
        ),
    }
}

fn history_path() -> Option<PathBuf> {
    Some(dirs::data_dir()?.join("datascript").join("history"))
}

/// Enter submits by the REPL's rule (D-048).
struct SubmitRule;

impl Validator for SubmitRule {
    fn validate(&self, line: &str) -> ValidationResult {
        if input::submits(line) {
            ValidationResult::Complete
        } else {
            ValidationResult::Incomplete
        }
    }
}

struct ReplPrompt;

impl Prompt for ReplPrompt {
    fn render_prompt_left(&self) -> Cow<'_, str> {
        Cow::Borrowed("ds> ")
    }

    fn render_prompt_right(&self) -> Cow<'_, str> {
        Cow::Borrowed("")
    }

    fn render_prompt_indicator(&self, _mode: PromptEditMode) -> Cow<'_, str> {
        Cow::Borrowed("")
    }

    fn render_prompt_multiline_indicator(&self) -> Cow<'_, str> {
        Cow::Borrowed("..> ")
    }

    fn render_prompt_history_search_indicator(&self, search: PromptHistorySearch) -> Cow<'_, str> {
        Cow::Owned(format!("(search: {}) ", search.term))
    }
}

/// Colors tokens by kind, and remembers the buffer for the Ctrl-C hint.
struct DsHighlighter {
    color: bool,
    last_buffer: Arc<Mutex<String>>,
}

impl Highlighter for DsHighlighter {
    fn highlight(&self, line: &str, _cursor: usize) -> StyledText {
        line.clone_into(&mut lock(&self.last_buffer));
        let mut styled = StyledText::new();
        if !self.color {
            styled.push((Style::new(), line.to_string()));
            return styled;
        }
        for token in lex(line, FileId(0)).tokens {
            let text = token.text(line);
            styled.push((style_of(token.kind, text), text.to_string()));
        }
        styled
    }
}

/// The style of a token: keywords and operator names, strings, numbers, comments, lexer errors.
fn style_of(kind: SyntaxKind, text: &str) -> Style {
    use SyntaxKind::*;
    match kind {
        LET_KW | TRUE_KW | FALSE_KW | NULL_KW | AND_KW | OR_KW | NOT_KW => Color::Magenta.bold(),
        IDENT if text == "from" || OPERATOR_NAMES.contains(&text) => Color::Blue.bold(),
        PIPE | NEGATED_OP | IN_TILDE => Color::Blue.bold(),
        STRING => Color::Green.normal(),
        LONG | REAL | TIMESPAN | DATETIME => Color::Cyan.normal(),
        LINE_COMMENT | BLOCK_COMMENT => Color::DarkGray.italic(),
        ERROR => Color::Red.underline(),
        _ => Style::new(),
    }
}

/// The most file names one completion lists (same cap as the language server).
const MAX_FILES: usize = 500;

/// Completes columns, operators, functions, saved lets, host tables, keywords, files and meta
/// commands. Language items and host tables come from
/// `datascript_compiler::ide::complete_with_host_tables` over the saved lets and the current
/// input (M3-07, M4-33); meta commands and file listings are added by the REPL.
struct DsCompleter {
    context: Arc<Mutex<CompletionContext>>,
    runtime: tokio::runtime::Handle,
}

impl Completer for DsCompleter {
    fn complete(&mut self, line: &str, pos: usize) -> Vec<Suggestion> {
        let pos = line.floor_char_boundary(pos.min(line.len()));
        let context = lock(&self.context).clone();
        let before = &line[..pos];
        let trimmed = before.trim_start();
        if trimmed.starts_with('.') {
            return complete_meta(&context, &self.runtime, line, pos, trimmed);
        }
        complete_query(&context, &self.runtime, line, pos)
    }
}

fn complete_meta(
    context: &CompletionContext,
    runtime: &tokio::runtime::Handle,
    line: &str,
    pos: usize,
    trimmed: &str,
) -> Vec<Suggestion> {
    let cmd_start = pos - trimmed.len();
    if !trimmed.contains(char::is_whitespace) {
        let end = line[cmd_start..]
            .find(char::is_whitespace)
            .map_or(line.len(), |i| cmd_start + i);
        let append_ws = !line[end..].starts_with(char::is_whitespace);
        return COMMANDS
            .iter()
            .filter(|c| c.starts_with(trimmed))
            .map(|c| suggestion((*c).to_string(), None, cmd_start, end, append_ws))
            .collect();
    }
    let cmd = trimmed
        .split_whitespace()
        .next()
        .expect("trimmed starts with '.'");
    let cmd_end = cmd_start + cmd.len();
    match cmd {
        ".schema" | ".describe" => {
            // Check `.schema <arg>` / `.describe <arg>` as `from <arg>`, matching `ReplSession`.
            let synthetic = format!("from{}", &line[cmd_end..]);
            let synth_pos = 4 + (pos - cmd_end);
            let mut items = complete_query(context, runtime, &synthetic, synth_pos);
            for item in &mut items {
                item.span = reedline::Span::new(
                    cmd_end + item.span.start.saturating_sub(4),
                    cmd_end + item.span.end.saturating_sub(4),
                );
            }
            items
        }
        ".format" => {
            let arg = line[cmd_end..pos].trim_start();
            if arg.contains(char::is_whitespace) {
                return Vec::new();
            }
            let start = pos - arg.len();
            let end = line[pos..]
                .find(char::is_whitespace)
                .map_or(line.len(), |i| pos + i);
            let append_ws = !line[end..].starts_with(char::is_whitespace);
            ["table", "csv", "json"]
                .into_iter()
                .filter(|f| f.starts_with(arg))
                .map(|f| suggestion(f.to_string(), None, start, end, append_ws))
                .collect()
        }
        _ => Vec::new(),
    }
}

fn complete_query(
    context: &CompletionContext,
    runtime: &tokio::runtime::Handle,
    line: &str,
    pos: usize,
) -> Vec<Suggestion> {
    let completions = runtime.block_on(context.complete(line, pos));
    let start = completions.start;
    let end = completions.end;
    let typed = &line[start..pos];
    let space_follows = line[end..].starts_with(char::is_whitespace);

    let mut out = Vec::new();
    for item in completions.items {
        // Reedline cannot expand LSP snippets (`$0`, `${1:name}`), so insert the plain label.
        let value = if item.snippet {
            item.label
        } else {
            item.insert
        };
        if !value.starts_with(typed) {
            continue;
        }
        let append_whitespace = item.kind != CompletionKind::Function && !space_follows;
        out.push(suggestion(
            value,
            item.detail,
            start,
            end,
            append_whitespace,
        ));
    }

    if let Some(files) = &completions.files {
        out.extend(file_suggestions(
            files,
            &context.base_dir().join(&files.dir),
            typed,
            start,
            end,
            space_follows,
        ));
    }

    out
}

/// Lists data files and directories in `dir` matching `typed`, matching the language server's
/// filtering and ordering (`datascript-lsp/src/ide.rs`).
fn file_suggestions(
    files: &FileCompletion,
    dir: &Path,
    typed: &str,
    start: usize,
    end: usize,
    space_follows: bool,
) -> Vec<Suggestion> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut found: Vec<(bool, String, String)> = entries
        .filter_map(Result::ok)
        .filter_map(|e| {
            let name = e.file_name().to_str()?.to_owned();
            if name.starts_with('.') {
                return None;
            }
            let is_dir = e.file_type().ok()?.is_dir();
            if !is_dir && format_of_path(&name).is_none() {
                return None;
            }
            let label = if is_dir {
                format!("{name}/")
            } else {
                name.clone()
            };
            let value = match (files.quote, is_dir) {
                (Some(_), _) => label,
                (None, true) => format!("'{}{label}", files.dir),
                (None, false) => format!("'{}{label}'", files.dir),
            };
            value.starts_with(typed).then_some((is_dir, name, value))
        })
        .collect();
    // Directories first, then files, each by name.
    found.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    found.truncate(MAX_FILES);
    found
        .into_iter()
        .map(|(is_dir, _, value)| {
            let append_whitespace = files.quote.is_none() && !is_dir && !space_follows;
            let detail = Some(if is_dir { "directory" } else { "file" }.to_string());
            suggestion(value, detail, start, end, append_whitespace)
        })
        .collect()
}

fn suggestion(
    value: String,
    description: Option<String>,
    start: usize,
    end: usize,
    append_whitespace: bool,
) -> Suggestion {
    Suggestion {
        value,
        description,
        style: None,
        extra: None,
        span: reedline::Span::new(start, end),
        append_whitespace,
        display_override: None,
        match_indices: None,
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use datascript_compiler::SourceRef;
    use datascript_datafusion::DataFusionEngine;
    use datascript_engine::{FixedClock, Session};

    use super::*;
    use crate::args::TableArg;

    fn workspace_root() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
    }

    fn runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
    }

    fn repl_with_tables(tables: &[(&str, &str)]) -> ReplSession {
        let mut engine = DataFusionEngine::default();
        let mut args = Vec::new();
        for &(name, path) in tables {
            let source = SourceRef::for_path(path);
            engine = engine.with_table(name, source);
            args.push(TableArg {
                name: name.to_string(),
                path: path.to_string(),
            });
        }
        let mut repl = ReplSession::new(
            Session::new(Arc::new(engine), Arc::new(FixedClock(0))),
            args,
        );
        repl.set_base_dir(workspace_root());
        repl
    }

    fn suggestions_at(
        repl: &ReplSession,
        rt: &tokio::runtime::Runtime,
        line: &str,
        pos: usize,
    ) -> Vec<Suggestion> {
        let mut completer = DsCompleter {
            context: Arc::new(Mutex::new(repl.completion_context())),
            runtime: rt.handle().clone(),
        };
        completer.complete(line, pos)
    }

    fn values(repl: &ReplSession, rt: &tokio::runtime::Runtime, line: &str) -> Vec<String> {
        suggestions_at(repl, rt, line, line.len())
            .into_iter()
            .map(|s| s.value)
            .collect()
    }

    #[test]
    fn completes_columns_from_a_file_source() {
        let rt = runtime();
        let repl = repl_with_tables(&[]);
        let line = "from 'tests/data/orders.csv' | where am";
        let items = suggestions_at(&repl, &rt, line, line.len());
        assert_eq!(
            items.iter().map(|s| s.value.as_str()).collect::<Vec<_>>(),
            ["amount"]
        );
        assert_eq!(items[0].description.as_deref(), Some("real"));
        assert_eq!(items[0].span, reedline::Span::new(37, 39));
        assert!(items[0].append_whitespace);

        // Columns reflect earlier pipeline stages in table order.
        let narrowed = values(
            &repl,
            &rt,
            "from 'tests/data/orders.csv' | project amount, order_id | where ",
        );
        assert_eq!(&narrowed[..2], ["amount", "order_id"]);
        assert!(!narrowed.contains(&"customer_id".to_string()));
        assert!(!narrowed.contains(&"timestamp".to_string()));

        // Mid-line completion replaces the word at the cursor without adding a second space.
        let mid = "from 'tests/data/orders.csv' | where am > 10";
        let items = suggestions_at(&repl, &rt, mid, 39);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].value, "amount");
        assert_eq!(items[0].span, reedline::Span::new(37, 39));
        assert!(!items[0].append_whitespace);
    }

    #[test]
    fn completes_columns_from_a_saved_let_table() {
        let rt = runtime();
        let mut repl = repl_with_tables(&[]);
        let checked = rt.block_on(
            repl.check_input("let big = from 'tests/data/orders.csv' | where amount > 100;"),
        );
        assert!(!checked.failed(), "{:?}", checked.diagnostics);

        let after_project = values(&repl, &rt, "from big | project ");
        assert_eq!(
            &after_project[..4],
            ["order_id", "customer_id", "amount", "timestamp"]
        );
        assert_eq!(values(&repl, &rt, "from big | where am"), ["amount"]);

        // Tabular lets appear after `from`, not in scalar expressions; scalar lets vice versa.
        let checked = rt.block_on(repl.check_input("let cutoff = 100;"));
        assert!(!checked.failed(), "{:?}", checked.diagnostics);
        assert!(values(&repl, &rt, "from b").contains(&"big".to_string()));
        assert!(!values(&repl, &rt, "from cut").contains(&"cutoff".to_string()));
        assert_eq!(
            values(&repl, &rt, "from big | where amount > cut"),
            ["cutoff"]
        );
        assert!(!values(&repl, &rt, "from big | where b").contains(&"big".to_string()));

        // Redefining a saved let in the current input uses the new definition's columns.
        assert_eq!(
            values(
                &repl,
                &rt,
                "let big = from 'tests/data/customers.csv'; from big | where na",
            ),
            ["name"]
        );
    }

    #[test]
    fn a_failing_source_gives_no_columns() {
        let rt = runtime();
        let repl = repl_with_tables(&[]);
        assert!(
            values(
                &repl,
                &rt,
                "from 'tests/data/does-not-exist.csv' | where am"
            )
            .is_empty()
        );
        assert!(
            values(
                &repl,
                &rt,
                "from 'tests/data/does-not-exist.csv' | project-away "
            )
            .is_empty()
        );
        let after_project = values(
            &repl,
            &rt,
            "from 'tests/data/does-not-exist.csv' | project ",
        );
        for col in ["order_id", "customer_id", "amount", "timestamp"] {
            assert!(!after_project.contains(&col.to_string()));
        }
        assert!(values(&repl, &rt, "from nope | where am").is_empty());
        assert!(values(&repl, &rt, "from 'tests/data/orders.xyz' | where am").is_empty());
    }

    #[test]
    fn completes_operators_functions_lets_tables_and_files() {
        let rt = runtime();
        let repl = repl_with_tables(&[("orders", "tests/data/orders.csv")]);

        // Operators after `|`, including hyphenated ones.
        assert_eq!(values(&repl, &rt, "from orders | whe"), ["where"]);
        let line = "from orders | project-a";
        let items = suggestions_at(&repl, &rt, line, line.len());
        assert_eq!(
            items.iter().map(|s| s.value.as_str()).collect::<Vec<_>>(),
            ["project-away"]
        );
        assert_eq!(items[0].span, reedline::Span::new(14, 23));
        assert_eq!(
            values(&repl, &rt, "from orders | project-"),
            ["project-away", "project-rename"]
        );

        // Functions insert plain names (no `$0` snippets) without trailing whitespace,
        // and aggregates only appear inside `summarize`.
        let line = "from orders | extend y = strl";
        let items = suggestions_at(&repl, &rt, line, line.len());
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].value, "strlen");
        assert!(!items[0].append_whitespace);
        assert!(!values(&repl, &rt, "from orders | where s").contains(&"sum".to_string()));
        assert!(values(&repl, &rt, "from orders | summarize s").contains(&"sum".to_string()));
        assert!(values(&repl, &rt, "from orders | count ").is_empty());

        // Host tables appear in table positions (`from`, `join`, `union`) and yield columns,
        // but do not appear inside `read_csv(`.
        assert_eq!(values(&repl, &rt, "from ord"), ["orders"]);
        assert_eq!(values(&repl, &rt, "from orders | where am"), ["amount"]);
        assert_eq!(
            values(&repl, &rt, "from 'tests/data/customers.csv' | join ord"),
            ["orders"]
        );
        assert_eq!(
            values(&repl, &rt, "from 'tests/data/customers.csv' | union ord"),
            ["orders"]
        );
        assert!(values(&repl, &rt, "from read_csv(ord").is_empty());

        // File completion inside a path string.
        let line = "from 'tests/data/ord";
        let items = suggestions_at(&repl, &rt, line, line.len());
        assert_eq!(
            items.iter().map(|s| s.value.as_str()).collect::<Vec<_>>(),
            ["orders.csv", "orders.parquet"]
        );
        assert_eq!(items[0].span, reedline::Span::new(17, 20));
        assert!(!items[0].append_whitespace);

        // Quoted directory completion appends `/` without trailing whitespace, and directories
        // sort before files.
        let line = "from 'tests/";
        let items = suggestions_at(&repl, &rt, line, line.len());
        let data_dir = items.iter().find(|s| s.value == "data/").unwrap();
        assert!(!data_dir.append_whitespace);
        let line = "from 'tests/data/";
        let items = suggestions_at(&repl, &rt, line, line.len());
        let first_file = items
            .iter()
            .position(|s| !s.value.ends_with('/'))
            .expect("at least one data file");
        let last_dir = items
            .iter()
            .rposition(|s| s.value.ends_with('/'))
            .expect("at least one subdirectory");
        assert!(last_dir < first_file, "directories should precede files");

        // Unquoted file completion quotes files (with trailing whitespace) and leaves
        // directories open without trailing whitespace.
        let mut data_repl = repl_with_tables(&[]);
        data_repl.set_base_dir(workspace_root().join("tests/data"));
        let items = suggestions_at(&data_repl, &rt, "from ", 5);
        let events = items.iter().find(|s| s.value == "'events/").unwrap();
        assert!(!events.append_whitespace);
        let orders_file = items.iter().find(|s| s.value == "'orders.csv'").unwrap();
        assert!(orders_file.append_whitespace);
        let events_idx = items.iter().position(|s| s.value == "'events/").unwrap();
        let orders_idx = items
            .iter()
            .position(|s| s.value == "'orders.csv'")
            .unwrap();
        assert!(events_idx < orders_idx);
    }

    #[test]
    fn host_table_shadowed_by_saved_let_is_not_duplicated_or_offered() {
        let rt = runtime();
        let mut repl = repl_with_tables(&[("orders", "tests/data/orders.csv")]);

        // A tabular let of the same name shadows the host table without duplicating it.
        let checked =
            rt.block_on(repl.check_input("let orders = from 'tests/data/customers.csv';"));
        assert!(!checked.failed(), "{:?}", checked.diagnostics);
        assert_eq!(values(&repl, &rt, "from ord"), ["orders"]);
        assert_eq!(values(&repl, &rt, "from orders | where na"), ["name"]);

        // A non-string scalar let also shadows the host table, so `from ord` offers nothing.
        let checked = rt.block_on(repl.check_input("let orders = 42;"));
        assert!(!checked.failed(), "{:?}", checked.diagnostics);
        assert!(values(&repl, &rt, "from ord").is_empty());
    }

    #[test]
    fn duplicate_host_tables_complete_once_with_last_path() {
        let rt = runtime();
        let repl = repl_with_tables(&[
            ("orders", "tests/data/orders.csv"),
            ("orders", "tests/data/customers.csv"),
        ]);

        let line = "from ord";
        let items = suggestions_at(&repl, &rt, line, line.len());
        assert_eq!(
            items.iter().map(|s| s.value.as_str()).collect::<Vec<_>>(),
            ["orders"]
        );
        assert_eq!(
            items[0].description.as_deref(),
            Some("host table (tests/data/customers.csv)")
        );
        assert_eq!(values(&repl, &rt, "from orders | where na"), ["name"]);
    }

    #[test]
    fn transitive_redefinition_drops_dependent_saved_lets() {
        let rt = runtime();
        let mut repl = repl_with_tables(&[]);
        let checked = rt.block_on(repl.check_input("let a = from 'tests/data/orders.csv';"));
        assert!(!checked.failed(), "{:?}", checked.diagnostics);
        let checked = rt.block_on(repl.check_input("let b = from a | project amount;"));
        assert!(!checked.failed(), "{:?}", checked.diagnostics);

        assert_eq!(values(&repl, &rt, "from b | where am"), ["amount"]);
        // Redefining `a` in the current input removes both `a` and `b` from the prefix.
        assert!(
            values(
                &repl,
                &rt,
                "let a = from 'tests/data/customers.csv'; from b | where am",
            )
            .is_empty()
        );
        assert_eq!(
            values(
                &repl,
                &rt,
                "let a = from 'tests/data/customers.csv'; from a | where na",
            ),
            ["name"]
        );
    }

    #[test]
    fn handles_multiline_and_multibyte_utf8_offsets() {
        let rt = runtime();
        let mut repl = repl_with_tables(&[]);
        let checked = rt.block_on(repl.check_input("let greeting = 'héllo 🚀';"));
        assert!(!checked.failed(), "{:?}", checked.diagnostics);

        // Multi-line buffer maps offsets cleanly across newlines and saved lets.
        let multi = "from 'tests/data/orders.csv'\n| where am";
        let items = suggestions_at(&repl, &rt, multi, multi.len());
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].value, "amount");
        assert_eq!(items[0].span, reedline::Span::new(37, 39));

        // Multi-byte UTF-8 before the cursor preserves byte spans.
        let utf8 = "from 'tests/data/orders.csv' | where customer_id == 'café' and am";
        let items = suggestions_at(&repl, &rt, utf8, utf8.len());
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].value, "amount");
        assert_eq!(&utf8[items[0].span.start..items[0].span.end], "am");

        // A cursor byte offset landing mid-codepoint does not panic.
        let mid_char = utf8.find('é').unwrap() + 1;
        let _ = suggestions_at(&repl, &rt, utf8, mid_char);
    }

    #[test]
    fn menu_passes_full_buffer_for_mid_line_and_mid_word_completion() {
        use reedline::{Editor, Menu, UndoBehavior};

        let rt = runtime();
        let repl = repl_with_tables(&[]);
        let mut completer = DsCompleter {
            context: Arc::new(Mutex::new(repl.completion_context())),
            runtime: rt.handle().clone(),
        };
        let mut menu = completion_menu();

        // Mid-line completion before ` > 10` sees the following space and avoids a double space.
        let mut editor = Editor::default();
        let mid = "from 'tests/data/orders.csv' | where am > 10";
        editor.edit_buffer(
            |buf| {
                buf.set_buffer(mid.to_string());
                buf.set_insertion_point(39);
            },
            UndoBehavior::CreateUndoPoint,
        );
        menu.update_values(&mut editor, &mut completer);
        menu.replace_in_buffer(&mut editor);
        assert_eq!(
            editor.get_buffer(),
            "from 'tests/data/orders.csv' | where amount > 10"
        );

        // Mid-word completion replaces the full word instead of leaving the suffix behind.
        let mut editor = Editor::default();
        let mid_word = "from 'tests/data/orders.csv' | where amou > 10";
        editor.edit_buffer(
            |buf| {
                buf.set_buffer(mid_word.to_string());
                buf.set_insertion_point(39);
            },
            UndoBehavior::CreateUndoPoint,
        );
        menu.update_values(&mut editor, &mut completer);
        menu.replace_in_buffer(&mut editor);
        assert_eq!(
            editor.get_buffer(),
            "from 'tests/data/orders.csv' | where amount > 10"
        );
    }

    #[test]
    fn completes_meta_commands_at_the_start_only() {
        let rt = runtime();
        let mut repl = repl_with_tables(&[("orders", "tests/data/orders.csv")]);
        let checked = rt.block_on(repl.check_input("let big = from orders;"));
        assert!(!checked.failed(), "{:?}", checked.diagnostics);

        assert_eq!(values(&repl, &rt, ".sc"), [".schema"]);
        assert_eq!(values(&repl, &rt, ".de"), [".describe"]);
        assert_eq!(values(&repl, &rt, ".").len(), COMMANDS.len());
        let line = ".schema ord";
        let items = suggestions_at(&repl, &rt, line, line.len());
        assert_eq!(
            items.iter().map(|s| s.value.as_str()).collect::<Vec<_>>(),
            ["orders"]
        );
        assert_eq!(items[0].span, reedline::Span::new(8, 11));
        assert_eq!(values(&repl, &rt, ".schema b"), ["big"]);
        assert_eq!(
            values(&repl, &rt, ".schema 'tests/data/ord"),
            ["orders.csv", "orders.parquet"]
        );
        let desc_line = ".describe ord";
        let desc_items = suggestions_at(&repl, &rt, desc_line, desc_line.len());
        assert_eq!(
            desc_items
                .iter()
                .map(|s| s.value.as_str())
                .collect::<Vec<_>>(),
            ["orders"]
        );
        assert_eq!(desc_items[0].span, reedline::Span::new(10, 13));
        assert_eq!(values(&repl, &rt, ".describe b"), ["big"]);
        assert_eq!(
            values(&repl, &rt, ".describe 'tests/data/ord"),
            ["orders.csv", "orders.parquet"]
        );
        assert_eq!(values(&repl, &rt, ".format c"), ["csv"]);
        assert!(values(&repl, &rt, ".help x").is_empty());
    }

    #[test]
    fn highlighting_is_plain_without_color() {
        let highlighter = DsHighlighter {
            color: false,
            last_buffer: Arc::new(Mutex::new(String::new())),
        };
        let styled = highlighter.highlight("from t | take 5", 0);
        assert_eq!(styled.buffer.len(), 1);
        assert_eq!(*lock(&highlighter.last_buffer), "from t | take 5");
        let highlighter = DsHighlighter {
            color: true,
            last_buffer: Arc::new(Mutex::new(String::new())),
        };
        let styled = highlighter.highlight("from t | take 5 // n", 0);
        let text: String = styled.buffer.iter().map(|(_, t)| t.as_str()).collect();
        assert_eq!(text, "from t | take 5 // n");
        assert_eq!(styled.buffer[0].0, Color::Blue.bold());
    }

    #[test]
    fn interruptible_returns_value_cancels_work_and_propagates_panics() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use tokio::sync::oneshot;

        let rt = runtime();

        // Normal completion.
        let value = rt.block_on(interruptible_with(
            async { 42usize },
            std::future::pending::<()>(),
        ));
        assert_eq!(value, Some(42));

        // Cancellation aborts and drops the spawned future.
        struct DropFlag(Arc<AtomicBool>);
        impl Drop for DropFlag {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }
        let dropped = Arc::new(AtomicBool::new(false));
        let (started_tx, started_rx) = oneshot::channel::<()>();
        let (cancel_tx, cancel_rx) = oneshot::channel::<()>();
        let dropped_in_task = dropped.clone();
        let outcome = rt.block_on(async {
            let work = async move {
                let _guard = DropFlag(dropped_in_task);
                let _ = started_tx.send(());
                std::future::pending::<usize>().await
            };
            let cancel = async move {
                let _ = started_rx.await;
                let _ = cancel_rx.await;
            };
            let trigger = tokio::spawn(async move {
                // Yield once so `work` starts and sends on `started_tx`.
                tokio::task::yield_now().await;
                let _ = cancel_tx.send(());
            });
            let res = interruptible_with(work, cancel).await;
            let _ = trigger.await;
            // Give the aborted task a tick to run its Drop impl.
            tokio::task::yield_now().await;
            res
        });
        assert_eq!(outcome, None);
        assert!(
            dropped.load(Ordering::SeqCst),
            "cancelled work must be dropped"
        );

        // Panics in the spawned future propagate via `resume_unwind`.
        let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            rt.block_on(interruptible_with(
                async {
                    panic!("boom from worker");
                },
                std::future::pending::<()>(),
            ))
        }));
        let err = panicked.expect_err("worker panic should unwind to caller");
        let msg = err
            .downcast_ref::<&str>()
            .copied()
            .or_else(|| err.downcast_ref::<String>().map(String::as_str))
            .unwrap_or("");
        assert!(msg.contains("boom from worker"), "unexpected panic: {msg}");
    }

    #[test]
    fn submit_rule_validator_matches_submit_semantics() {
        let rule = SubmitRule;
        assert!(matches!(
            rule.validate("from t | take 5;"),
            ValidationResult::Complete
        ));
        assert!(matches!(rule.validate(".help"), ValidationResult::Complete));
        assert!(matches!(rule.validate(""), ValidationResult::Complete));
        assert!(matches!(
            rule.validate("from t | where x in (1,\n"),
            ValidationResult::Complete
        ));
        assert!(matches!(
            rule.validate("from t | take 5"),
            ValidationResult::Incomplete
        ));
        assert!(matches!(
            rule.validate("from t | where x in (1;"),
            ValidationResult::Incomplete
        ));
    }

    #[test]
    fn color_on_respects_choice_no_color_and_terminal() {
        assert!(color_on_with(ColorChoice::Always, true, false));
        assert!(color_on_with(ColorChoice::Always, false, true));
        assert!(!color_on_with(ColorChoice::Never, false, true));
        assert!(!color_on_with(ColorChoice::Never, true, false));
        assert!(color_on_with(ColorChoice::Auto, false, true));
        assert!(!color_on_with(ColorChoice::Auto, true, true));
        assert!(!color_on_with(ColorChoice::Auto, false, false));
        assert!(!color_on_with(ColorChoice::Auto, true, false));
    }

    #[test]
    fn open_history_falls_back_to_memory_with_warning_on_unavailable_or_unwritable_path() {
        // Missing data dir.
        let (_hist, warn) = open_history(None);
        assert_eq!(warn.as_deref(), Some("there is no data directory"));

        // Writable temp directory succeeds with no warning and creates the file.
        let dir = tempfile::tempdir().unwrap();
        let ok_path = dir.path().join("datascript").join("history");
        let (_hist, warn) = open_history(Some(ok_path.clone()));
        assert_eq!(warn, None);
        assert!(ok_path.exists());

        // Parent path is an existing regular file -> `create_dir_all` fails.
        let blocker = dir.path().join("not-a-dir");
        std::fs::write(&blocker, "blocker").unwrap();
        let blocked_path = blocker.join("history");
        let (_hist, warn) = open_history(Some(blocked_path));
        let reason = warn.expect("expected fallback warning when parent is a file");
        assert!(
            reason.contains(&blocker.display().to_string()),
            "warning should name failing path: {reason}"
        );

        // History path itself is an existing directory -> `FileBackedHistory::with_file` fails.
        let as_dir = dir.path().join("dir-as-history");
        std::fs::create_dir(&as_dir).unwrap();
        let (_hist, warn) = open_history(Some(as_dir.clone()));
        let reason = warn.expect("expected fallback warning when path is a directory");
        assert!(
            reason.contains(&as_dir.display().to_string()),
            "warning should name failing path: {reason}"
        );
    }

    #[test]
    fn file_suggestions_excludes_dotfiles_handles_missing_dir_and_truncates_at_max_files() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(".hidden.csv"), "x\n1\n").unwrap();
        std::fs::write(dir.path().join("visible.csv"), "x\n1\n").unwrap();
        std::fs::write(dir.path().join("notes.txt"), "not a data file").unwrap();
        std::fs::create_dir(dir.path().join(".hidden_dir")).unwrap();
        std::fs::create_dir(dir.path().join("sub")).unwrap();

        let fc = FileCompletion {
            dir: String::new(),
            quote: Some('\''),
        };
        let items = file_suggestions(&fc, dir.path(), "", 0, 0, false);
        let values: Vec<&str> = items.iter().map(|s| s.value.as_str()).collect();
        assert_eq!(values, ["sub/", "visible.csv"]);

        // Missing directory returns empty without panicking.
        let missing = dir.path().join("does-not-exist");
        assert!(file_suggestions(&fc, &missing, "", 0, 0, false).is_empty());

        // More than MAX_FILES (500) entries are truncated deterministically after sorting.
        let big = tempfile::tempdir().unwrap();
        for i in 0..(MAX_FILES + 5) {
            std::fs::write(big.path().join(format!("f_{i:04}.csv")), "x\n1\n").unwrap();
        }
        let items = file_suggestions(&fc, big.path(), "", 0, 0, false);
        assert_eq!(items.len(), MAX_FILES);
        assert_eq!(items.first().unwrap().value, "f_0000.csv");
        assert_eq!(
            items.last().unwrap().value,
            format!("f_{:04}.csv", MAX_FILES - 1)
        );
    }

    #[test]
    fn complete_meta_ignores_extra_format_arguments() {
        let rt = runtime();
        let repl = repl_with_tables(&[]);
        assert!(values(&repl, &rt, ".format csv extra").is_empty());
        assert!(values(&repl, &rt, ".format csv ").is_empty());
    }

    #[test]
    fn style_of_covers_every_token_category() {
        use SyntaxKind::*;

        for kw in [LET_KW, TRUE_KW, FALSE_KW, NULL_KW, AND_KW, OR_KW, NOT_KW] {
            assert_eq!(style_of(kw, ""), Color::Magenta.bold(), "{kw:?}");
        }
        assert_eq!(style_of(IDENT, "from"), Color::Blue.bold());
        assert_eq!(style_of(IDENT, "where"), Color::Blue.bold());
        assert_eq!(style_of(IDENT, "summarize"), Color::Blue.bold());
        assert_eq!(style_of(IDENT, "amount"), Style::new());
        for op in [PIPE, NEGATED_OP, IN_TILDE] {
            assert_eq!(style_of(op, ""), Color::Blue.bold(), "{op:?}");
        }
        assert_eq!(style_of(STRING, "'hi'"), Color::Green.normal());
        for num in [LONG, REAL, TIMESPAN, DATETIME] {
            assert_eq!(style_of(num, ""), Color::Cyan.normal(), "{num:?}");
        }
        for comment in [LINE_COMMENT, BLOCK_COMMENT] {
            assert_eq!(
                style_of(comment, ""),
                Color::DarkGray.italic(),
                "{comment:?}"
            );
        }
        assert_eq!(style_of(ERROR, "@"), Color::Red.underline());
        assert_eq!(style_of(SEMICOLON, ";"), Style::new());
    }
}
