//! In-memory file store and virtual POSIX path/glob/sandbox resolution for `DataFusionEngine`
//! (M5-01).
//!
//! Used by default on `wasm32` and available on native via [`crate::DataFusionEngine::new_in_memory`]
//! so virtual path normalization, globs, nearby-file suggestions, sandbox checks, and post-check
//! removal are covered by normal native unit tests as well as headless Chrome tests.

use std::collections::BTreeSet;
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use datafusion::datasource::listing::ListingTableUrl;
use datafusion::object_store::memory::InMemory;
use datafusion::object_store::path::Path as ObjectPath;
use datafusion::object_store::{ObjectStore, ObjectStoreExt, PutPayload};
use datascript_compiler::{ReadProblem, SourceError};
use datascript_engine::ExecContext;
use futures::FutureExt;

use crate::sources::GLOB_OPTIONS;

/// Why [`crate::DataFusionEngine::register_file`] rejected a file registration.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RegisterFileError {
    /// The engine is in filesystem mode; only in-memory engines accept registered files.
    NotInMemory,
    /// The path is empty, names a directory, contains a NUL byte, or escapes the virtual root.
    InvalidPath {
        /// The path passed by the caller.
        path: String,
        /// Plain-language explanation of why the path is not valid.
        reason: String,
    },
}

impl fmt::Display for RegisterFileError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            RegisterFileError::NotInMemory => {
                f.write_str("cannot register in-memory files on a filesystem-mode engine")
            }
            RegisterFileError::InvalidPath { path, reason } => {
                write!(f, "invalid virtual file path `{path}`: {reason}")
            }
        }
    }
}

impl std::error::Error for RegisterFileError {}

/// Synchronized in-memory [`ObjectStore`] plus sorted key index.
///
/// `object_store::memory::InMemory`'s trait methods are `async` even though they complete
/// synchronously on the first poll, so mutations poll them immediately via `now_or_never` while
/// holding the key-index lock.
#[derive(Debug)]
pub(crate) struct InMemoryFiles {
    store: Arc<InMemory>,
    keys: Mutex<BTreeSet<String>>,
}

impl InMemoryFiles {
    pub(crate) fn new() -> Self {
        InMemoryFiles {
            store: Arc::new(InMemory::new()),
            keys: Mutex::new(BTreeSet::new()),
        }
    }

    pub(crate) fn object_store(&self) -> Arc<dyn ObjectStore> {
        Arc::clone(&self.store) as Arc<dyn ObjectStore>
    }

    /// Registers or replaces the file at `path` with `bytes`.
    pub(crate) fn register(&self, path: &str, bytes: Bytes) -> Result<(), RegisterFileError> {
        let key = normalize_registration_path(path)?;
        let obj_path = object_path_for_key(&key);
        let mut keys = self.lock_keys();
        self.store
            .put(&obj_path, PutPayload::from(bytes))
            .now_or_never()
            .expect("InMemory::put completes synchronously")
            .map_err(|e| RegisterFileError::InvalidPath {
                path: path.to_string(),
                reason: e.to_string(),
            })?;
        keys.insert(key);
        Ok(())
    }

    /// Removes the file at `path`, returning `true` if a file was present.
    pub(crate) fn remove(&self, path: &str) -> bool {
        let Ok(key) = normalize_registration_path(path) else {
            return false;
        };
        let mut keys = self.lock_keys();
        if !keys.remove(&key) {
            return false;
        }
        let obj_path = object_path_for_key(&key);
        let _ = self
            .store
            .delete(&obj_path)
            .now_or_never()
            .expect("InMemory::delete completes synchronously");
        true
    }

    /// Sorted normalized virtual keys of every registered file.
    pub(crate) fn list(&self) -> Vec<String> {
        self.lock_keys().iter().cloned().collect()
    }

    /// Whether an exact normalized virtual key is currently registered.
    pub(crate) fn contains(&self, key: &str) -> bool {
        self.lock_keys().contains(key)
    }

    /// Whether `key` is the virtual root or a non-empty virtual directory prefix of any registered
    /// file.
    pub(crate) fn is_virtual_dir(&self, key: &str) -> bool {
        if key.is_empty() {
            return true;
        }
        let prefix = format!("{key}/");
        let keys = self.lock_keys();
        keys.range(prefix.clone()..)
            .next()
            .is_some_and(|k| k.starts_with(&prefix))
    }

    /// Sorted file names directly inside `parent_dir` (empty string for the virtual root).
    pub(crate) fn nearby_files(&self, parent_dir: &str) -> Vec<String> {
        let keys = self.lock_keys();
        if parent_dir.is_empty() {
            keys.iter().filter(|k| !k.contains('/')).cloned().collect()
        } else {
            let prefix = format!("{parent_dir}/");
            keys.range(prefix.clone()..)
                .take_while(|k| k.starts_with(&prefix))
                .filter_map(|k| {
                    let rest = &k[prefix.len()..];
                    (!rest.contains('/')).then(|| rest.to_string())
                })
                .collect()
        }
    }

    fn lock_keys(&self) -> std::sync::MutexGuard<'_, BTreeSet<String>> {
        self.keys.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// Validates and normalizes a virtual file key for `register_file` / `remove_file`.
pub(crate) fn normalize_registration_path(path: &str) -> Result<String, RegisterFileError> {
    let invalid = |reason: &str| RegisterFileError::InvalidPath {
        path: path.to_string(),
        reason: reason.to_string(),
    };
    if path.is_empty() {
        return Err(invalid("path is empty"));
    }
    if path.contains('\0') {
        return Err(invalid("path contains a NUL byte"));
    }
    let normalized = path.replace('\\', "/");
    if normalized.ends_with('/') {
        return Err(invalid("path must name a file, not a directory"));
    }
    let raw_parts: Vec<&str> = normalized.split('/').collect();
    if matches!(raw_parts.last(), Some(&"." | &".." | &"")) {
        return Err(invalid("path must name a file, not a directory"));
    }
    let mut segs: Vec<&str> = Vec::new();
    for seg in raw_parts {
        match seg {
            "" | "." => {}
            ".." => {
                if segs.pop().is_none() {
                    return Err(invalid("path escapes the virtual root"));
                }
            }
            other => segs.push(other),
        }
    }
    if segs.is_empty() {
        return Err(invalid("path resolves to the virtual root"));
    }
    Ok(segs.join("/"))
}

/// Builds the `object_store` [`ObjectPath`] matching a normalized virtual key.
pub(crate) fn object_path_for_key(key: &str) -> ObjectPath {
    ObjectPath::from_iter(key.split('/'))
}

/// Builds a concrete `memory:///` [`ListingTableUrl`] with no glob pattern so literal `[`, `?`,
/// `*`, space, or `%` characters in a virtual key are never interpreted as a glob.
pub(crate) fn memory_url_for_key(key: &str, shown: &str) -> Result<ListingTableUrl, SourceError> {
    use std::fmt::Write as _;
    let obj_path = object_path_for_key(key);
    let mut uri = String::from("memory:///");
    for &b in obj_path.as_ref().as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~' | b'/') {
            uri.push(char::from(b));
        } else {
            let _ = write!(uri, "%{b:02X}");
        }
    }
    ListingTableUrl::parse(&uri).map_err(|e| SourceError::Unreadable {
        file: shown.to_string(),
        problem: ReadProblem::Io(e.strip_backtrace()),
    })
}

/// Normalizes a virtual directory path (such as `ExecContext::base_dir` or `sandbox`) into POSIX
/// segments relative to the virtual root, without touching the host filesystem or cwd.
pub(crate) fn normalize_virtual_dir(path: &Path) -> Result<Vec<String>, ()> {
    let text = path.to_string_lossy().replace('\\', "/");
    let mut segs = Vec::new();
    for seg in text.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                if segs.pop().is_none() {
                    return Err(());
                }
            }
            other => segs.push(other.to_string()),
        }
    }
    Ok(segs)
}

/// Resolves a virtual query path against `base_dir` into canonical segments relative to the
/// virtual root. Returns `Err(())` if `..` escapes above the virtual root (or if `base_dir`
/// itself escapes it).
pub(crate) fn resolve_virtual_segments(path: &str, base_dir: &Path) -> Result<Vec<String>, ()> {
    let text = path.replace('\\', "/");
    let mut segs = if text.starts_with('/') {
        Vec::new()
    } else {
        normalize_virtual_dir(base_dir)?
    };
    for seg in text.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                if segs.pop().is_none() {
                    return Err(());
                }
            }
            other => segs.push(other.to_string()),
        }
    }
    Ok(segs)
}

/// Pure lexical display string for a virtual sandbox root (never calls `std::fs::canonicalize`
/// or `std::env::current_dir`).
pub(crate) fn virtual_sandbox_display(root: &Path) -> String {
    match normalize_virtual_dir(root) {
        Ok(segs) if segs.is_empty() => "/".to_string(),
        Ok(segs) => format!("/{}", segs.join("/")),
        Err(()) => root.to_string_lossy().replace('\\', "/"),
    }
}

pub(crate) fn outside_sandbox_virtual(root: &Path) -> SourceError {
    SourceError::OutsideSandbox {
        root: virtual_sandbox_display(root),
    }
}

/// Enforces `ctx.sandbox` against a virtual query path (both virtual-root escapes and non-root
/// virtual subdirectories).
pub(crate) fn check_virtual_sandbox(path: &str, ctx: &ExecContext) -> Result<(), SourceError> {
    let Some(root) = &ctx.sandbox else {
        return Ok(());
    };
    let Ok(root_segs) = normalize_virtual_dir(root) else {
        return Err(outside_sandbox_virtual(root));
    };
    let Ok(resolved) = resolve_virtual_segments(path, &ctx.base_dir) else {
        return Err(outside_sandbox_virtual(root));
    };
    if resolved.starts_with(&root_segs) {
        Ok(())
    } else {
        Err(outside_sandbox_virtual(root))
    }
}

/// Enforces `ctx.sandbox` against an already-normalized virtual key (e.g. during `execute()`).
pub(crate) fn check_virtual_key_sandbox(key: &str, ctx: &ExecContext) -> Result<(), SourceError> {
    let Some(root) = &ctx.sandbox else {
        return Ok(());
    };
    let Ok(root_segs) = normalize_virtual_dir(root) else {
        return Err(outside_sandbox_virtual(root));
    };
    let key_segs: Vec<&str> = if key.is_empty() {
        Vec::new()
    } else {
        key.split('/').collect()
    };
    let inside = key_segs.len() >= root_segs.len()
        && key_segs
            .iter()
            .zip(root_segs.iter())
            .all(|(k, r)| *k == r.as_str());
    if inside {
        Ok(())
    } else {
        Err(outside_sandbox_virtual(root))
    }
}

fn is_glob_segment(seg: &str) -> bool {
    seg.contains(['*', '?', '['])
}

/// Splits a virtual glob pattern (after normalizing `\` -> `/`) into `(is_abs, prefix, rest)`
/// at the first segment containing `*`, `?`, or `[`.
fn split_virtual_glob(normalized: &str) -> (bool, Vec<&str>, Vec<&str>) {
    let is_abs = normalized.starts_with('/');
    let mut prefix = Vec::new();
    let mut rest = Vec::new();
    let mut in_wildcard = false;
    for seg in normalized.split('/') {
        if seg.is_empty() {
            continue;
        }
        if !in_wildcard && is_glob_segment(seg) {
            in_wildcard = true;
        }
        if in_wildcard {
            rest.push(seg);
        } else {
            prefix.push(seg);
        }
    }
    (is_abs, prefix, rest)
}

/// Resolves a glob's non-wildcard prefix against `base_dir` (or virtual root if `is_abs`).
fn resolve_glob_prefix(is_abs: bool, prefix: &[&str], base_dir: &Path) -> Result<Vec<String>, ()> {
    let mut segs = if is_abs {
        Vec::new()
    } else {
        normalize_virtual_dir(base_dir)?
    };
    for &seg in prefix {
        match seg {
            "" | "." => {}
            ".." => {
                if segs.pop().is_none() {
                    return Err(());
                }
            }
            other => segs.push(other.to_string()),
        }
    }
    Ok(segs)
}

/// Enforces `ctx.sandbox` against a virtual glob pattern before checking format or matching keys.
pub(crate) fn check_virtual_glob_sandbox(
    pattern: &str,
    ctx: &ExecContext,
) -> Result<(), SourceError> {
    let Some(root) = &ctx.sandbox else {
        return Ok(());
    };
    let Ok(root_segs) = normalize_virtual_dir(root) else {
        return Err(outside_sandbox_virtual(root));
    };
    let normalized = pattern.replace('\\', "/");
    let (is_abs, prefix, rest) = split_virtual_glob(&normalized);
    let Ok(resolved_prefix) = resolve_glob_prefix(is_abs, &prefix, &ctx.base_dir) else {
        return Err(outside_sandbox_virtual(root));
    };
    if !resolved_prefix.starts_with(&root_segs) {
        return Err(outside_sandbox_virtual(root));
    }
    let mut min_depth = resolved_prefix.len() - root_segs.len();
    for seg in rest {
        match seg {
            "" | "." | "**" => {}
            ".." => {
                if min_depth == 0 {
                    return Err(outside_sandbox_virtual(root));
                }
                min_depth -= 1;
            }
            other => {
                if other.starts_with('.')
                    && let Ok(pat) = glob::Pattern::new(other)
                {
                    if pat.matches_with("..", GLOB_OPTIONS) {
                        if min_depth == 0 {
                            return Err(outside_sandbox_virtual(root));
                        }
                        min_depth -= 1;
                    } else if !pat.matches_with(".", GLOB_OPTIONS) {
                        min_depth += 1;
                    }
                } else {
                    min_depth += 1;
                }
            }
        }
    }
    Ok(())
}

fn nearby_if_allowed(parent: &str, files: &InMemoryFiles, ctx: &ExecContext) -> Vec<String> {
    if check_virtual_key_sandbox(parent, ctx).is_ok() {
        files.nearby_files(parent)
    } else {
        Vec::new()
    }
}

/// Resolves a single virtual file against `files` and `ctx`.
pub(crate) fn single_file_in_memory(
    path: &str,
    files: &InMemoryFiles,
    ctx: &ExecContext,
) -> Result<(PathBuf, String), SourceError> {
    check_virtual_sandbox(path, ctx)?;
    let shown = path.to_string();
    let Ok(segs) = resolve_virtual_segments(path, &ctx.base_dir) else {
        return Err(SourceError::NotFound { nearby: Vec::new() });
    };
    let key = segs.join("/");
    let normalized = path.replace('\\', "/");
    let dir_like =
        normalized.ends_with('/') || matches!(normalized.split('/').next_back(), Some("." | ".."));
    if key.is_empty() || dir_like {
        if files.is_virtual_dir(&key) {
            return Err(SourceError::Unreadable {
                file: shown,
                problem: ReadProblem::IsDirectory,
            });
        }
        let parent = key.rsplit_once('/').map_or("", |(p, _)| p);
        return Err(SourceError::NotFound {
            nearby: nearby_if_allowed(parent, files, ctx),
        });
    }
    if files.contains(&key) {
        Ok((PathBuf::from(key), shown))
    } else if files.is_virtual_dir(&key) {
        Err(SourceError::Unreadable {
            file: shown,
            problem: ReadProblem::IsDirectory,
        })
    } else {
        let parent = key.rsplit_once('/').map_or("", |(p, _)| p);
        Err(SourceError::NotFound {
            nearby: nearby_if_allowed(parent, files, ctx),
        })
    }
}

/// Matches a glob `pattern` against sorted keys in `files`.
pub(crate) fn glob_files_in_memory(
    pattern: &str,
    files: &InMemoryFiles,
    ctx: &ExecContext,
) -> Result<Vec<(PathBuf, String)>, SourceError> {
    check_virtual_glob_sandbox(pattern, ctx)?;
    // Validate the pattern as written so `position` refers to the user's text.
    if let Err(e) = glob::Pattern::new(pattern) {
        return Err(SourceError::BadPattern {
            reason: e.msg.to_string(),
            position: e.pos,
        });
    }
    let normalized = pattern.replace('\\', "/");
    if normalized.ends_with('/') || matches!(normalized.split('/').next_back(), Some("." | "..")) {
        return Err(SourceError::NoMatches);
    }
    let (is_abs, prefix, rest) = split_virtual_glob(&normalized);
    let Ok(resolved_prefix) = resolve_glob_prefix(is_abs, &prefix, &ctx.base_dir) else {
        return Err(SourceError::NoMatches);
    };

    // Build a `/`-prefixed pattern so `/**/*.csv` matches top-level `/a.csv` just like
    // `glob::glob_with` on a filesystem directory, while `/*.csv` stays single-level under
    // `require_literal_separator: true`.
    let mut parts: Vec<String> = resolved_prefix
        .iter()
        .map(|seg| glob::Pattern::escape(seg))
        .collect();
    for seg in rest {
        if seg != "." && !seg.is_empty() {
            parts.push(seg.to_string());
        }
    }
    let full_pattern = format!("/{}", parts.join("/"));
    let compiled = glob::Pattern::new(&full_pattern).map_err(|e| SourceError::BadPattern {
        reason: e.msg.to_string(),
        position: e.pos,
    })?;

    let base_prefix = if is_abs {
        None
    } else {
        normalize_virtual_dir(&ctx.base_dir).ok().map(|segs| {
            if segs.is_empty() {
                String::new()
            } else {
                format!("{}/", segs.join("/"))
            }
        })
    };

    let mut matched = Vec::new();
    for key in files.list() {
        let candidate = format!("/{key}");
        if !compiled.matches_with(&candidate, GLOB_OPTIONS) {
            continue;
        }
        if check_virtual_key_sandbox(&key, ctx).is_err() {
            continue;
        }
        let shown = if is_abs {
            candidate
        } else if let Some(ref bp) = base_prefix {
            if bp.is_empty() {
                key.clone()
            } else if let Some(rel) = key.strip_prefix(bp.as_str()) {
                rel.to_string()
            } else {
                key.clone()
            }
        } else {
            key.clone()
        };
        matched.push((PathBuf::from(key), shown));
    }

    if matched.is_empty() {
        return Err(SourceError::NoMatches);
    }
    matched.sort_by(|a, b| a.1.cmp(&b.1));
    Ok(matched)
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::sync::Arc;

    use arrow_schema::DataType;
    use datascript_compiler::{ReadProblem, SourceError, SourceRef};
    use datascript_diagnostics::codes::{DS3001, DS3007, DS3008};
    use datascript_diagnostics::{FileId, SourceFile};
    use datascript_engine::{Engine, ExecContext, FixedClock, Session};

    use super::*;
    use crate::{DataFusionConfig, DataFusionEngine};

    fn block_on<F: std::future::Future>(f: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap()
            .block_on(f)
    }

    fn vctx(base_dir: &str, sandbox: Option<&str>) -> ExecContext {
        ExecContext {
            now_micros: 0,
            base_dir: PathBuf::from(base_dir),
            sandbox: sandbox.map(PathBuf::from),
            row_limit: None,
        }
    }

    #[test]
    fn register_remove_and_list_files_normalize_and_validate() {
        let engine = DataFusionEngine::new_in_memory(DataFusionConfig::default());

        for bad in [
            "",
            "/",
            "///",
            ".",
            "./",
            "a/.",
            "a/",
            "..",
            "../orders.csv",
            "a/../../orders.csv",
            "a/..",
            "bad\0name.csv",
        ] {
            assert!(
                matches!(
                    engine.register_file(bad, "a\n1\n"),
                    Err(RegisterFileError::InvalidPath { .. })
                ),
                "expected invalid path error for {bad:?}"
            );
        }

        engine.register_file("/b.csv", "n\n2\n").unwrap();
        engine
            .register_file("./data//sub/../a.csv", "n\n1\n")
            .unwrap();
        engine.register_file("a.csv", "n\n0\n").unwrap();
        assert_eq!(
            engine.registered_files(),
            vec!["a.csv", "b.csv", "data/a.csv"]
        );

        // Replacing an existing file overwrites its bytes without duplicating keys.
        engine.register_file("a.csv", "n,extra\n0,hi\n").unwrap();
        assert_eq!(
            engine.registered_files(),
            vec!["a.csv", "b.csv", "data/a.csv"]
        );

        assert!(engine.remove_file("./data/a.csv"));
        assert!(!engine.remove_file("data/a.csv"));
        assert!(!engine.remove_file("../escape.csv"));
        assert_eq!(engine.registered_files(), vec!["a.csv", "b.csv"]);

        // Filesystem-mode engine rejects register_file cleanly instead of panicking.
        let fs_engine = DataFusionEngine::default();
        assert_eq!(
            fs_engine.register_file("a.csv", "n\n1\n"),
            Err(RegisterFileError::NotInMemory)
        );
        assert!(!fs_engine.remove_file("a.csv"));
        assert!(fs_engine.registered_files().is_empty());
    }

    #[test]
    fn memory_url_round_trips_special_characters() {
        let engine = Arc::new(DataFusionEngine::new_in_memory(DataFusionConfig::default()));
        for key in [
            "data/orders.csv",
            "my dir/file 100%.csv",
            "my dir/file [1] 100%?.csv",
            "café/日本語.csv",
        ] {
            let url = memory_url_for_key(key, key).unwrap();
            assert_eq!(url.prefix(), &object_path_for_key(key), "key={key}");
            engine.register_file(key, "x\n42\n").unwrap();
        }
        // Host table with literal `[1]` / `?` exercises `SourceRef::Path` -> `ListingTableUrl`
        // without the binder treating the path as a glob.
        engine.register_table("weird", SourceRef::Path("my dir/file [1] 100%?.csv".into()));
        let session = Session::new(engine, Arc::new(FixedClock(0)));
        let ctx = vctx("", None);
        for query in [
            "from 'my dir/file 100%.csv'",
            "from 'café/日本語.csv'",
            "from weird",
        ] {
            let src = SourceFile::new("query.ds", query);
            let out = block_on(session.run(&src, FileId(0), &ctx));
            assert!(out.diagnostics.is_empty(), "{query}: {:?}", out.diagnostics);
            assert_eq!(out.results.len(), 1);
            assert_eq!(out.results[0].batches[0].num_rows(), 1);
        }
    }

    #[test]
    fn virtual_paths_base_dir_parent_and_nearby_files() {
        let engine = DataFusionEngine::new_in_memory(DataFusionConfig::default());
        engine
            .register_file("data/orders.csv", "id,amount\n1,10.5\n")
            .unwrap();
        engine
            .register_file("data/customers.csv", "id\n1\n")
            .unwrap();
        engine.register_file("top.csv", "x\n1\n").unwrap();

        // Relative `../data/orders.csv` from `notebooks` resolves to `data/orders.csv`.
        let ctx = vctx("notebooks", None);
        let schema =
            block_on(engine.schema_of(&SourceRef::Path("../data/orders.csv".into()), &ctx))
                .unwrap();
        assert_eq!(schema.fields().len(), 2);

        // Leading `/` resolves from virtual root regardless of `base_dir`.
        assert!(block_on(engine.schema_of(&SourceRef::Path("/top.csv".into()), &ctx)).is_ok());

        // Escaping above virtual root when unsandboxed returns `NotFound`.
        assert_eq!(
            block_on(engine.schema_of(&SourceRef::Path("../../orders.csv".into()), &ctx)),
            Err(SourceError::NotFound { nearby: Vec::new() })
        );

        // Missing file lists sorted sibling files in its virtual directory.
        assert_eq!(
            block_on(engine.schema_of(&SourceRef::Path("../data/order.csv".into()), &ctx)),
            Err(SourceError::NotFound {
                nearby: vec!["customers.csv".into(), "orders.csv".into()],
            })
        );

        // Naming a virtual directory reports `IsDirectory`.
        assert_eq!(
            block_on(engine.schema_of(
                &SourceRef::Reader(datascript_compiler::ReaderCall {
                    function: "read_csv".into(),
                    path: "../data".into(),
                    options: Vec::new(),
                }),
                &ctx
            )),
            Err(SourceError::Unreadable {
                file: "../data".into(),
                problem: ReadProblem::IsDirectory,
            })
        );

        // Trailing `/.` on an existing regular file must not match the file.
        assert_eq!(
            block_on(engine.schema_of(
                &SourceRef::Reader(datascript_compiler::ReaderCall {
                    function: "read_csv".into(),
                    path: "../data/orders.csv/.".into(),
                    options: Vec::new(),
                }),
                &ctx
            )),
            Err(SourceError::NotFound {
                nearby: vec!["customers.csv".into(), "orders.csv".into()],
            })
        );
    }

    #[test]
    fn sandbox_root_not_found_does_not_leak_parent_nearby_files() {
        let engine = DataFusionEngine::new_in_memory(DataFusionConfig::default());
        engine.register_file("secret.csv", "a\n1\n").unwrap();

        let ctx = vctx("notebooks", Some("notebooks"));
        for query_path in [".", "/notebooks", "/notebooks/"] {
            let err = block_on(engine.schema_of(
                &SourceRef::Reader(datascript_compiler::ReaderCall {
                    function: "read_csv".into(),
                    path: query_path.into(),
                    options: Vec::new(),
                }),
                &ctx,
            ));
            assert_eq!(
                err,
                Err(SourceError::NotFound { nearby: Vec::new() }),
                "path={query_path}"
            );
        }
    }

    #[test]
    fn trailing_slash_and_dot_virtual_globs_return_no_matches() {
        let engine = DataFusionEngine::new_in_memory(DataFusionConfig::default());
        engine.register_file("data/orders.csv", "a\n1\n").unwrap();

        let ctx = vctx("", None);
        for pattern in ["data/*/", "data/*/.", "data/*/.."] {
            assert_eq!(
                block_on(engine.schema_of(
                    &SourceRef::Reader(datascript_compiler::ReaderCall {
                        function: "read_csv".into(),
                        path: pattern.into(),
                        options: Vec::new(),
                    }),
                    &ctx
                )),
                Err(SourceError::NoMatches),
                "pattern={pattern}"
            );
        }
    }

    #[test]
    fn virtual_sandbox_enforces_root_and_subdir_without_host_cwd_leak() {
        let engine = DataFusionEngine::new_in_memory(DataFusionConfig::default());
        engine
            .register_file("notebooks/local.csv", "a\n1\n")
            .unwrap();
        engine.register_file("secret/data.csv", "a\n2\n").unwrap();

        let host_cwd = std::env::current_dir()
            .unwrap()
            .to_string_lossy()
            .into_owned();

        // 1. Subdirectory sandbox (`notebooks`).
        let sub_ctx = vctx("notebooks", Some("notebooks"));
        assert!(block_on(engine.schema_of(&SourceRef::Path("local.csv".into()), &sub_ctx)).is_ok());
        for escaping in [
            SourceRef::Path("../secret/data.csv".into()),
            SourceRef::Path("/secret/data.csv".into()),
            SourceRef::Path("/etc/passwd".into()), // unknown extension still yields DS3007
            SourceRef::Path("../../outside.csv".into()),
            SourceRef::Glob("../*.csv".into()),
            SourceRef::Glob("../secret/*.csv".into()),
            SourceRef::Glob("**/../*.csv".into()),
            SourceRef::Glob("*/../../*.csv".into()),
            SourceRef::Glob(".?/*.csv".into()),
            SourceRef::Glob("/etc/*".into()),
        ] {
            let err = block_on(engine.schema_of(&escaping, &sub_ctx));
            match err {
                Err(SourceError::OutsideSandbox { root }) => {
                    assert_eq!(root, "/notebooks", "source={escaping}");
                    assert!(
                        !root.contains(&host_cwd),
                        "sandbox display leaked host cwd: {root}"
                    );
                }
                other => panic!("expected OutsideSandbox for {escaping}, got {other:?}"),
            }
        }

        // 2. Virtual root sandbox (`/`).
        let root_ctx = vctx("notebooks", Some("/"));
        assert!(
            block_on(engine.schema_of(&SourceRef::Path("../secret/data.csv".into()), &root_ctx))
                .is_ok()
        );
        for escaping in [
            SourceRef::Path("../../escape.csv".into()),
            SourceRef::Path("../../etc/passwd".into()),
            SourceRef::Glob("../../*.csv".into()),
        ] {
            let err = block_on(engine.schema_of(&escaping, &root_ctx));
            assert_eq!(
                err,
                Err(SourceError::OutsideSandbox { root: "/".into() }),
                "source={escaping}"
            );
        }
    }

    #[test]
    fn virtual_globs_respect_literal_separator_and_escape_prefix() {
        let engine = DataFusionEngine::new_in_memory(DataFusionConfig::default());
        engine.register_file("a.csv", "n\n1\n").unwrap();
        engine.register_file("b.csv", "n\n2\n").unwrap();
        engine
            .register_file("sub/deep/c.csv", "n,m\n3,x\n")
            .unwrap();
        engine.register_file("my [dir]/item.csv", "k\n9\n").unwrap();

        let root_ctx = vctx("", None);
        // `*.csv` must NOT cross `/` (`require_literal_separator: true`).
        let flat = block_on(engine.schema_of(&SourceRef::Glob("*.csv".into()), &root_ctx)).unwrap();
        assert_eq!(flat.fields().len(), 1);

        // `**/*.csv` matches both root-level (`n`) and nested files (`n, m` and `k`).
        let deep =
            block_on(engine.schema_of(&SourceRef::Glob("**/*.csv".into()), &root_ctx)).unwrap();
        assert_eq!(deep.fields().len(), 3);

        // `base_dir` containing glob metacharacters is escaped literally.
        let bracket_ctx = vctx("my [dir]", None);
        let escaped =
            block_on(engine.schema_of(&SourceRef::Glob("*.csv".into()), &bracket_ctx)).unwrap();
        assert_eq!(escaped.fields()[0].name(), "k");

        // Relative `../` prefix before wildcard.
        let sub_ctx = vctx("sub", None);
        let up = block_on(engine.schema_of(&SourceRef::Glob("../*.csv".into()), &sub_ctx)).unwrap();
        assert_eq!(up.fields().len(), 1);

        // Invalid glob syntax and no matches.
        assert!(matches!(
            block_on(engine.schema_of(&SourceRef::Glob("[unclosed.csv".into()), &root_ctx)),
            Err(SourceError::BadPattern { .. })
        ));
        assert_eq!(
            block_on(engine.schema_of(&SourceRef::Glob("none/*.csv".into()), &root_ctx)),
            Err(SourceError::NoMatches)
        );
    }

    #[test]
    fn host_tables_and_cache_invalidation_work_via_shared_ref() {
        let engine = DataFusionEngine::new_in_memory(DataFusionConfig::default());
        engine.register_file("v1.csv", "a\n1\n").unwrap();
        engine.register_file("v2.csv", "a,b\n1,hi\n").unwrap();

        engine.register_table("t", SourceRef::Path("v1.csv".into()));
        assert_eq!(
            engine.tables(),
            vec![("t".into(), SourceRef::Path("v1.csv".into()))]
        );
        let ctx = vctx("", None);
        let s1 = block_on(engine.schema_of(&SourceRef::Table("t".into()), &ctx)).unwrap();
        assert_eq!(s1.fields().len(), 1);

        // Re-registering the table clears `resolved` so the new file is seen immediately.
        engine.register_table("t", SourceRef::Path("v2.csv".into()));
        let s2 = block_on(engine.schema_of(&SourceRef::Table("t".into()), &ctx)).unwrap();
        assert_eq!(s2.fields().len(), 2);

        // Replacing the file contents clears `resolved` too.
        engine
            .register_file("v2.csv", "a,b,c\n1,hi,true\n")
            .unwrap();
        let s3 = block_on(engine.schema_of(&SourceRef::Table("t".into()), &ctx)).unwrap();
        assert_eq!(s3.fields().len(), 3);
        assert_eq!(s3.fields()[2].data_type(), &DataType::Boolean);

        assert!(engine.remove_table("t"));
        assert!(!engine.remove_table("t"));
        assert!(engine.tables().is_empty());
        assert_eq!(
            block_on(engine.schema_of(&SourceRef::Table("t".into()), &ctx)),
            Err(SourceError::NotFound { nearby: Vec::new() })
        );
    }

    #[test]
    fn execute_reports_ds3008_when_in_memory_file_is_removed_after_check() {
        let engine = Arc::new(DataFusionEngine::new_in_memory(DataFusionConfig::default()));
        engine
            .register_file("orders.csv", "id,amount\n1,10\n2,20\n")
            .unwrap();
        let session = Session::new(engine.clone(), Arc::new(FixedClock(0)));
        let ctx = vctx("", None);
        let src = SourceFile::new(
            "query.ds",
            "from 'orders.csv' | summarize total = sum(amount)",
        );

        // Happy run first.
        let out = block_on(session.run(&src, FileId(0), &ctx));
        assert!(out.diagnostics.is_empty(), "{:?}", out.diagnostics);
        assert_eq!(out.results.len(), 1);

        // Start a run (checks and plans against cached schema), remove the file WITHOUT
        // invalidating `Session`'s schema cache, then advance `next_query()` -> DS3008.
        let mut stream = block_on(session.start(&src, FileId(0), &ctx));
        assert!(!stream.has_errors(), "{:?}", stream.diagnostics);
        assert!(engine.remove_file("orders.csv"));
        let err = block_on(stream.next_query())
            .expect("query present")
            .expect_err("expected DS3008 after file removal");
        assert_eq!(err.code, DS3008);

        // After invalidating `Session`'s schema cache, a fresh check reports DS3001.
        session.invalidate_schemas();
        let after = block_on(session.run(&src, FileId(0), &ctx));
        assert_eq!(after.diagnostics.len(), 1);
        assert_eq!(after.diagnostics[0].code, DS3001);
    }

    #[test]
    fn in_memory_context_uses_single_partition_and_disabled_disk_manager() {
        let engine = DataFusionEngine::new_in_memory(DataFusionConfig {
            target_partitions: 8,
            batch_size: 1024,
        });
        let session = engine.context(&vctx("", None));
        let state = session.state();
        assert_eq!(state.config().target_partitions(), 1);
        assert!(!state.runtime_env().disk_manager.tmp_files_enabled());
    }

    #[test]
    fn sandboxed_in_memory_run_reports_ds3007() {
        let engine = Arc::new(DataFusionEngine::new_in_memory(DataFusionConfig::default()));
        engine.register_file("secret.csv", "a\n1\n").unwrap();
        let session = Session::new(engine, Arc::new(FixedClock(0)));
        let ctx = vctx("notebooks", Some("notebooks"));
        let src = SourceFile::new("query.ds", "from '../secret.csv'");
        let out = block_on(session.run(&src, FileId(0), &ctx));
        assert_eq!(out.diagnostics.len(), 1);
        assert_eq!(out.diagnostics[0].code, DS3007);
    }

    #[test]
    fn in_memory_parquet_nested_dynamic_and_u64_overflow_ds4003() {
        use arrow_array::{
            ArrayRef, Int64Array, RecordBatch, StringArray, StructArray, UInt64Array,
        };
        use arrow_schema::{Field, Fields, Schema};
        use datascript_diagnostics::codes::DS4003;
        use datascript_engine::table::format_table;
        use parquet::arrow::ArrowWriter;

        // 1. Parquet with a nested Struct column -> read as `dynamic` through `InMemoryFiles`.
        let nested_fields = Fields::from(vec![
            Field::new("k", DataType::Utf8, true),
            Field::new("v", DataType::Int64, true),
        ]);
        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("meta", DataType::Struct(nested_fields.clone()), true),
        ]));
        let meta_arr = StructArray::new(
            nested_fields,
            vec![
                Arc::new(StringArray::from(vec![Some("alpha"), Some("beta")])) as ArrayRef,
                Arc::new(Int64Array::from(vec![Some(10), Some(20)])) as ArrayRef,
            ],
            None,
        );
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![Arc::new(Int64Array::from(vec![1, 2])), Arc::new(meta_arr)],
        )
        .unwrap();
        let mut parquet_bytes = Vec::new();
        {
            let mut writer = ArrowWriter::try_new(&mut parquet_bytes, schema, None).unwrap();
            writer.write(&batch).unwrap();
            writer.close().unwrap();
        }

        // 2. Parquet with a `UInt64` value exceeding `i64::MAX` -> runtime `DS4003`.
        let u64_schema = Arc::new(Schema::new(vec![Field::new("u", DataType::UInt64, false)]));
        let u64_batch = RecordBatch::try_new(
            u64_schema.clone(),
            vec![Arc::new(UInt64Array::from(vec![42u64, u64::MAX]))],
        )
        .unwrap();
        let mut u64_bytes = Vec::new();
        {
            let mut writer = ArrowWriter::try_new(&mut u64_bytes, u64_schema, None).unwrap();
            writer.write(&u64_batch).unwrap();
            writer.close().unwrap();
        }

        let engine = Arc::new(DataFusionEngine::new_in_memory(DataFusionConfig::default()));
        engine
            .register_file("nested.parquet", parquet_bytes)
            .unwrap();
        engine.register_file("u64.parquet", u64_bytes).unwrap();
        let session = Session::new(engine, Arc::new(FixedClock(0)));
        let ctx = vctx("", None);

        let out = block_on(session.run(
            &SourceFile::new(
                "query.ds",
                "from 'nested.parquet' | extend label = to_string(meta.k), val = to_long(meta.v) | project id, label, val | sort by id asc",
            ),
            FileId(0),
            &ctx,
        ));
        assert!(out.diagnostics.is_empty(), "{:#?}", out.diagnostics);
        assert_eq!(
            format_table(&out.results[0].schema, &out.results[0].batches),
            concat!(
                "id   | label  | val\n",
                "long | string | long\n",
                "-----+--------+-----\n",
                "   1 | alpha  |   10\n",
                "   2 | beta   |   20\n",
            )
        );

        let overflow = block_on(session.run(
            &SourceFile::new("query.ds", "from 'u64.parquet'"),
            FileId(0),
            &ctx,
        ));
        assert_eq!(overflow.diagnostics.len(), 1, "{:#?}", overflow.diagnostics);
        assert_eq!(overflow.diagnostics[0].code, DS4003);
        assert!(overflow.results.is_empty());
    }

    #[test]
    fn in_memory_ndjson_and_json_array_bom_stream_and_late_ds3008() {
        use datascript_engine::table::format_table;

        let engine = Arc::new(DataFusionEngine::new_in_memory(DataFusionConfig::default()));

        // UTF-8 BOM + NDJSON and UTF-8 BOM + JSON array both go through `GetResultPayload::Stream`.
        let mut bom_ndjson = b"\xEF\xBB\xBF".to_vec();
        bom_ndjson
            .extend_from_slice(b"{\"id\": 1, \"name\": \"a\"}\n{\"id\": 2, \"name\": \"b\"}\n");
        let mut bom_array = b"\xEF\xBB\xBF".to_vec();
        bom_array
            .extend_from_slice(b"[{\"id\": 3, \"name\": \"c\"}, {\"id\": 4, \"name\": \"d\"}]\n");

        engine.register_file("bom.ndjson", bom_ndjson).unwrap();
        engine.register_file("bom.json", bom_array).unwrap();
        // Late type mismatch past `infer_rows = 2` -> runtime `DS3008`.
        engine
            .register_file("late.ndjson", "{\"n\": 1}\n{\"n\": 2}\n{\"n\": \"oops\"}\n")
            .unwrap();
        engine
            .register_file(
                "late_arr.json",
                "[{\"n\": 1}, {\"n\": 2}, {\"n\": \"oops\"}]\n",
            )
            .unwrap();

        let session = Session::new(engine, Arc::new(FixedClock(0)));
        let ctx = vctx("", None);

        let nd_out = block_on(session.run(
            &SourceFile::new("query.ds", "from 'bom.ndjson' | sort by id asc"),
            FileId(0),
            &ctx,
        ));
        assert!(nd_out.diagnostics.is_empty(), "{:#?}", nd_out.diagnostics);
        assert_eq!(
            format_table(&nd_out.results[0].schema, &nd_out.results[0].batches),
            concat!(
                "id   | name\n",
                "long | string\n",
                "-----+-------\n",
                "   1 | a\n",
                "   2 | b\n",
            )
        );

        let arr_out = block_on(session.run(
            &SourceFile::new("query.ds", "from 'bom.json' | sort by id asc"),
            FileId(0),
            &ctx,
        ));
        assert!(arr_out.diagnostics.is_empty(), "{:#?}", arr_out.diagnostics);
        assert_eq!(
            format_table(&arr_out.results[0].schema, &arr_out.results[0].batches),
            concat!(
                "id   | name\n",
                "long | string\n",
                "-----+-------\n",
                "   3 | c\n",
                "   4 | d\n",
            )
        );

        for file in ["late.ndjson", "late_arr.json"] {
            let query = format!("from read_json('{file}', infer_rows = 2)");
            let out = block_on(session.run(&SourceFile::new("query.ds", &query), FileId(0), &ctx));
            assert_eq!(out.diagnostics.len(), 1, "{file}: {:#?}", out.diagnostics);
            assert_eq!(out.diagnostics[0].code, DS3008, "{file}");
            assert!(out.results.is_empty());
        }
    }

    #[cfg(feature = "compression")]
    #[test]
    fn in_memory_compressed_csv_ndjson_and_tsv() {
        use datascript_engine::table::format_table;
        use flate2::Compression;
        use flate2::write::GzEncoder;
        use std::io::Write;

        let gzip = |data: &[u8]| {
            let mut enc = GzEncoder::new(Vec::new(), Compression::default());
            enc.write_all(data).unwrap();
            enc.finish().unwrap()
        };

        let engine = Arc::new(DataFusionEngine::new_in_memory(DataFusionConfig::default()));
        engine
            .register_file("data.csv.gz", gzip(b"id,v\n1,10\n2,20\n"))
            .unwrap();
        engine
            .register_file(
                "events.ndjson.gz",
                gzip(b"{\"id\": 1, \"name\": \"ant\"}\n{\"id\": 2, \"name\": \"bee\"}\n"),
            )
            .unwrap();
        engine
            .register_file(
                "items.tsv.zst",
                zstd::encode_all(&b"id\tname\n1\tx\n2\ty\n"[..], 1).unwrap(),
            )
            .unwrap();

        let session = Session::new(engine, Arc::new(FixedClock(0)));
        let ctx = vctx("", None);

        for (query, expected) in [
            (
                "from 'data.csv.gz' | sort by id asc",
                "id   | v\nlong | long\n-----+-----\n   1 |   10\n   2 |   20\n",
            ),
            (
                "from 'events.ndjson.gz' | sort by id asc",
                "id   | name\nlong | string\n-----+-------\n   1 | ant\n   2 | bee\n",
            ),
            (
                "from 'items.tsv.zst' | sort by id asc",
                "id   | name\nlong | string\n-----+-------\n   1 | x\n   2 | y\n",
            ),
        ] {
            let out = block_on(session.run(&SourceFile::new("query.ds", query), FileId(0), &ctx));
            assert!(
                out.diagnostics.is_empty(),
                "{query}: {:#?}",
                out.diagnostics
            );
            assert_eq!(
                format_table(&out.results[0].schema, &out.results[0].batches),
                expected,
                "{query}"
            );
        }
    }

    #[test]
    fn in_memory_multi_file_glob_widening_reordered_columns_and_conflicts() {
        use datascript_diagnostics::codes::DS3005;
        use datascript_engine::table::format_table;

        let engine = Arc::new(DataFusionEngine::new_in_memory(DataFusionConfig::default()));
        // Reordered columns + numeric widening (`long` + `real` -> `real`) + missing column -> null.
        engine
            .register_file("merge/a.csv", "id,amount\n1,10\n")
            .unwrap();
        engine
            .register_file("merge/b.csv", "amount,id,extra\n2.5,2,hi\n")
            .unwrap();
        // Conflicting types (`long` vs `bool`) -> `DS3005`.
        engine.register_file("conflict/a.csv", "x\n1\n").unwrap();
        engine.register_file("conflict/b.csv", "x\ntrue\n").unwrap();

        let session = Session::new(engine, Arc::new(FixedClock(0)));
        let ctx = vctx("", None);

        let merged = block_on(session.run(
            &SourceFile::new("query.ds", "from 'merge/*.csv' | sort by id asc"),
            FileId(0),
            &ctx,
        ));
        assert!(merged.diagnostics.is_empty(), "{:#?}", merged.diagnostics);
        assert_eq!(
            format_table(&merged.results[0].schema, &merged.results[0].batches),
            concat!(
                "id   | amount | extra\n",
                "long | real   | string\n",
                "-----+--------+-------\n",
                "   1 |   10.0 | null\n",
                "   2 |    2.5 | hi\n",
            )
        );

        let conflict = block_on(session.run(
            &SourceFile::new("query.ds", "from 'conflict/*.csv'"),
            FileId(0),
            &ctx,
        ));
        assert_eq!(conflict.diagnostics.len(), 1, "{:#?}", conflict.diagnostics);
        assert_eq!(conflict.diagnostics[0].code, DS3005);
        assert!(conflict.results.is_empty());
    }
}
