//! Loading scripts and reporting diagnostics against them.

use std::io::{IsTerminal, Read};
use std::path::{Path, PathBuf};

use datascript_compiler::StitchedProgram;
use datascript_compiler::notebook::{self, Notebook};
use datascript_diagnostics::codes::{DS3001, DS3008};
use datascript_diagnostics::{
    Diagnostic, FileId, Renderer, Severity, SourceFile, SourceMap, Span, did_you_mean,
};

use crate::EXIT_USAGE;
use crate::args::{ColorChoice, ScriptArgs};

/// A loaded script or `.dsnb` notebook: its file in [`Sources`] and the directory its relative
/// paths resolve against (LANGUAGE.md §3.1, §2.1).
#[derive(Debug, Clone)]
pub struct Script {
    pub file: FileId,
    pub base_dir: PathBuf,
    pub is_notebook: bool,
}

pub struct PreparedNotebook {
    notebook: Notebook,
    stitched: StitchedProgram,
    stitched_src: SourceFile,
}

/// A program ready for checking, explaining, or running. Plain `.ds` scripts run directly;
/// `.dsnb` notebooks are parsed (M4-13) and stitched top-to-bottom (M4-08), mapping spans and
/// diagnostics back to exact `.dsnb` lines and columns.
pub enum Prepared<'a> {
    Script {
        src: &'a SourceFile,
        file: FileId,
    },
    Notebook {
        raw: &'a SourceFile,
        file: FileId,
        inner: Box<PreparedNotebook>,
    },
}

impl<'a> Prepared<'a> {
    pub fn new(src: &'a SourceFile, script: &Script) -> Self {
        if script.is_notebook {
            let notebook = notebook::parse(src.text());
            let cells = notebook.to_cells();
            let stitched = StitchedProgram::whole_notebook(&cells);
            let stitched_src = stitched.source(src.name());
            Prepared::Notebook {
                raw: src,
                file: script.file,
                inner: Box::new(PreparedNotebook {
                    notebook,
                    stitched,
                    stitched_src,
                }),
            }
        } else {
            Prepared::Script {
                src,
                file: script.file,
            }
        }
    }

    /// The [`SourceFile`] and [`FileId`] to pass to [`Session`] methods.
    pub fn check_source(&self) -> (&SourceFile, FileId) {
        match self {
            Prepared::Script { src, file } => (src, *file),
            Prepared::Notebook { inner, .. } => (&inner.stitched_src, StitchedProgram::FILE_ID),
        }
    }

    /// Maps a span from checking/running back to the original file in [`Sources`].
    pub fn map_span(&self, span: Span) -> Span {
        match self {
            Prepared::Script { .. } => span,
            Prepared::Notebook { file, inner, .. } => {
                inner
                    .notebook
                    .map_stitched_span(&inner.stitched, span, *file)
            }
        }
    }

    /// Maps one diagnostic back to the original file in [`Sources`].
    pub fn map_diagnostic(&self, diagnostic: Diagnostic) -> Diagnostic {
        match self {
            Prepared::Script { .. } => diagnostic,
            Prepared::Notebook { file, inner, .. } => {
                inner
                    .notebook
                    .map_stitched_diagnostic(&inner.stitched, diagnostic, *file)
            }
        }
    }

    /// Maps every diagnostic back to the original file in [`Sources`].
    pub fn map_diagnostics(&self, diagnostics: Vec<Diagnostic>) -> Vec<Diagnostic> {
        match self {
            Prepared::Script { .. } => diagnostics,
            Prepared::Notebook { file, inner, .. } => {
                inner
                    .notebook
                    .map_stitched_diagnostics(&inner.stitched, diagnostics, *file)
            }
        }
    }

    /// 1-based line number of `span`'s start in the original file.
    pub fn line_of(&self, span: Span) -> u32 {
        let mapped = self.map_span(span);
        let raw = match self {
            Prepared::Script { src, .. } | Prepared::Notebook { raw: src, .. } => src,
        };
        raw.line_col(mapped.start).line
    }
}

/// Whether `path` has a `.dsnb` extension (case-insensitive).
pub fn is_notebook_path(path: &Path) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("dsnb"))
}

/// Every script of one command, for rendering diagnostics against.
#[derive(Debug, Default)]
pub struct Sources {
    map: SourceMap,
}

impl Sources {
    pub fn new() -> Self {
        Sources::default()
    }

    pub fn map(&self) -> &SourceMap {
        &self.map
    }

    pub fn file(&self, script: &Script) -> &SourceFile {
        self.map
            .get(script.file)
            .expect("a script's file is in the map it was loaded into")
    }

    /// Loads the program named by `ds run` / `ds explain` arguments.
    pub fn load(&mut self, args: &ScriptArgs) -> Result<Script, Diagnostic> {
        match (&args.expr, &args.file) {
            (Some(text), _) => Ok(self.add("<expr>", text.clone(), current_dir(), false)),
            (None, Some(path)) => self.load_path(path),
            // clap requires one of them.
            (None, None) => Ok(self.add("<expr>", String::new(), current_dir(), false)),
        }
    }

    /// Loads a script or `.dsnb` notebook file, or standard input for `-`.
    pub fn load_path(&mut self, path: &Path) -> Result<Script, Diagnostic> {
        if path.as_os_str() == "-" {
            let mut text = String::new();
            return match std::io::stdin().read_to_string(&mut text) {
                Ok(_) => Ok(self.add("<stdin>", text, current_dir(), false)),
                Err(e) => Err(Diagnostic::error(DS3008, "cannot read standard input")
                    .note(format!("the system said: {e}"))),
            };
        }
        let text = std::fs::read_to_string(path).map_err(|e| unreadable(path, &e))?;
        let base_dir = match path.parent() {
            Some(dir) if !dir.as_os_str().is_empty() => dir.to_path_buf(),
            _ => PathBuf::from("."),
        };
        Ok(self.add(
            &path.display().to_string(),
            text,
            base_dir,
            is_notebook_path(path),
        ))
    }

    /// Adds a snippet that is not a script file, such as a REPL input.
    pub fn add_snippet(&mut self, name: &str, text: &str) -> FileId {
        self.map.add(name, text)
    }

    fn add(&mut self, name: &str, text: String, base_dir: PathBuf, is_notebook: bool) -> Script {
        let file = self.map.add(name, text);
        Script {
            file,
            base_dir,
            is_notebook,
        }
    }
}

fn current_dir() -> PathBuf {
    PathBuf::from(".")
}

/// `DS3001` for a script that does not exist (with a did-you-mean over its directory), `DS3008`
/// for one that cannot be read.
fn unreadable(path: &Path, error: &std::io::Error) -> Diagnostic {
    let shown = path.display();
    if error.kind() != std::io::ErrorKind::NotFound {
        let mut d = Diagnostic::error(DS3008, format!("cannot read `{shown}`"));
        if path.is_dir() {
            d = d.help("this is a directory; give the path of a script inside it");
        } else if error.kind() == std::io::ErrorKind::InvalidData {
            d = d.note("the file is not UTF-8 text");
        } else {
            d = d.note(format!("the system said: {error}"));
        }
        return d;
    }
    let mut d = Diagnostic::error(DS3001, format!("file `{shown}` not found"));
    let dir = match path.parent() {
        Some(dir) if !dir.as_os_str().is_empty() => dir,
        _ => Path::new("."),
    };
    let file_name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let nearby: Vec<String> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|t| t.is_file()))
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect();
    let suggestions = did_you_mean(&file_name, nearby.iter().map(String::as_str));
    if let Some(best) = suggestions.single() {
        // Keep the directory part exactly as the user typed it, separators included, so the
        // suggestion can be pasted back (`Path::with_file_name` would add `\` on Windows).
        let typed = shown.to_string();
        let prefix = match typed.rfind(['/', '\\']) {
            Some(i) => &typed[..=i],
            None => "",
        };
        d = d.help(format!(
            "a file with a similar name exists: `{prefix}{best}`"
        ));
    } else if !dir.exists() {
        d = d.note(format!("the directory `{}` does not exist", dir.display()));
    }
    d
}

/// Prints diagnostics on standard error in the style `--color` asks for.
#[derive(Debug)]
pub struct Reporter {
    renderer: Renderer,
}

impl Reporter {
    pub fn new(color: ColorChoice) -> Self {
        let terminal = std::io::stderr().is_terminal();
        // https://no-color.org: set and not empty.
        let no_color = std::env::var_os("NO_COLOR").is_some_and(|v| !v.is_empty());
        let renderer = match color {
            ColorChoice::Always => Renderer::terminal(true),
            ColorChoice::Auto if terminal => Renderer::terminal(!no_color),
            ColorChoice::Never if terminal => Renderer::terminal(false),
            // Not a terminal: plain ASCII, so logs and CI output stay readable.
            ColorChoice::Auto | ColorChoice::Never => Renderer::plain(),
        };
        Reporter { renderer }
    }

    /// The plain ASCII renderer, whatever the terminal: the REPL's piped mode.
    pub fn plain() -> Self {
        Reporter {
            renderer: Renderer::plain(),
        }
    }

    pub fn report(&self, sources: &Sources, diagnostics: &[Diagnostic]) {
        if !diagnostics.is_empty() {
            eprint!("{}", self.renderer.render_all(diagnostics, sources.map()));
        }
    }

    /// Reports a diagnostic that stops the command before it starts, and returns exit code 2.
    pub fn fail_usage(&self, sources: &Sources, diagnostic: &Diagnostic) -> u8 {
        debug_assert_eq!(diagnostic.severity, Severity::Error);
        self.report(sources, std::slice::from_ref(diagnostic));
        EXIT_USAGE
    }
}

#[cfg(test)]
mod tests {
    use std::io::{Error, ErrorKind};

    use super::*;

    #[test]
    fn unreadable_adds_missing_parent_directory_note_and_classifies_io_errors() {
        let dir = tempfile::tempdir().unwrap();
        let missing_parent = dir.path().join("no_such_parent");
        let missing_script = missing_parent.join("report.ds");
        let d = unreadable(&missing_script, &Error::from(ErrorKind::NotFound));
        assert_eq!(d.code, DS3001);
        assert!(
            d.notes.iter().any(|n| n.contains("does not exist")
                && n.contains(&missing_parent.display().to_string())),
            "{:?}",
            d.notes
        );

        let non_utf8 = unreadable(
            Path::new("bad.ds"),
            &Error::new(ErrorKind::InvalidData, "invalid utf-8"),
        );
        assert_eq!(non_utf8.code, DS3008);
        assert!(
            non_utf8.notes.iter().any(|n| n.contains("not UTF-8 text")),
            "{:?}",
            non_utf8.notes
        );

        let perm = unreadable(
            Path::new("secret.ds"),
            &Error::new(ErrorKind::PermissionDenied, "denied"),
        );
        assert_eq!(perm.code, DS3008);
        assert!(
            perm.notes
                .iter()
                .any(|n| n.contains("the system said:") && n.contains("denied")),
            "{:?}",
            perm.notes
        );
    }
}
