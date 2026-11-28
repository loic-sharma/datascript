//! Workspace path sandboxing, symlink rejection, and file-type classification (D-016, WEB_UI.md
//! §4.1, M4-20).
//!
//! Shared by `POST /api/check`, M4-20's `/api/files` and `/api/file` routes, and future M4-16
//! file/folder management routes (`POST /api/dir`, `PATCH /api/file`, `DELETE /api/file`).
//!
//! Every workspace path check:
//! - rejects NUL bytes, leading slashes, `..` traversal, and platform prefixes;
//! - walks every path component under the canonical workspace `root` via `symlink_metadata`,
//!   rejecting symlinks (including dangling symlinks and in-root symlinks) and verifying
//!   canonicalized directories stay inside `root`;
//! - opens the final target with `O_NOFOLLOW` on Unix so a symlink at the leaf can never be
//!   followed.

use std::fs::{File, Metadata, OpenOptions};
use std::io;
use std::path::{Component, Path, PathBuf};

use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use datascript_compiler::source::format_of_path;
use serde::{Deserialize, Serialize};

use crate::api::ApiError;

/// Kind of editable workspace file allowed through `/api/file` (WEB_UI.md §4.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WorkspaceFileKind {
    /// A `.dsnb` Markdown notebook.
    Notebook,
    /// A plain `.ds` DataScript script.
    Script,
}

/// Visual classification of an entry returned by `GET /api/files` (WEB_UI.md §4.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FileEntryKind {
    /// A workspace subdirectory.
    Directory,
    /// A `.dsnb` Markdown notebook.
    Notebook,
    /// A plain `.ds` DataScript script.
    Script,
    /// A supported data file (`.csv`, `.tsv`, `.parquet`, `.json`, `.jsonl`, `.ndjson`, `.xlsx`,
    /// including compressed variants).
    Data,
    /// Any other regular file.
    Other,
}

/// A validated workspace-relative path under canonical `root`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ResolvedPath {
    /// Normalized POSIX relative path (`""` for workspace root, `"notebooks/sales.dsnb"` for a
    /// nested file). Used as the canonical key for per-path locks, watcher tracking, and JSON
    /// responses.
    pub(crate) rel_posix: String,
    /// Normalized OS-relative path matching `rel_posix`.
    pub(crate) rel_path: PathBuf,
    /// Full filesystem path (`root.join(&rel_path)`).
    pub(crate) full_path: PathBuf,
}

/// A validated editable file (`.dsnb` or `.ds`) path under canonical `root`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ResolvedEditableFile {
    pub(crate) path: ResolvedPath,
    pub(crate) kind: WorkspaceFileKind,
}

/// Why a workspace path operation was rejected.
#[derive(Debug)]
pub(crate) enum PathError {
    /// Malformed request path (`400 Bad Request`): empty file path, NUL byte, trailing slash,
    /// non-directory parent, or directory where a regular file was expected.
    Invalid(String),
    /// Sandbox or safety policy refusal (`403 Forbidden`): absolute path, `..` traversal,
    /// symlink component, or disallowed file extension (non-`.dsnb`/`.ds`).
    Forbidden(String),
    /// Target file or parent directory does not exist (`404 Not Found`).
    NotFound(String),
    /// Target file already exists on `POST /api/file` (`409 Conflict`).
    AlreadyExists(String),
    /// Unexpected filesystem I/O error (`500 Internal Server Error`).
    Io(io::Error),
}

impl PathError {
    pub(crate) fn into_response(self) -> Response {
        match self {
            PathError::Invalid(msg) => {
                (StatusCode::BAD_REQUEST, Json(ApiError::new(msg))).into_response()
            }
            PathError::Forbidden(msg) => {
                (StatusCode::FORBIDDEN, Json(ApiError::new(msg))).into_response()
            }
            PathError::NotFound(msg) => {
                (StatusCode::NOT_FOUND, Json(ApiError::new(msg))).into_response()
            }
            PathError::AlreadyExists(msg) => {
                (StatusCode::CONFLICT, Json(ApiError::new(msg))).into_response()
            }
            PathError::Io(err) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ApiError::new(format!("filesystem error: {err}"))),
            )
                .into_response(),
        }
    }
}

/// Returns the editable file kind if `path` has a `.dsnb` or `.ds` extension (case-insensitive),
/// or `None` for any other extension (including data files such as `.csv` / `.parquet`, extensionless
/// files, and bare dotfiles like `".ds"`).
pub(crate) fn editable_file_kind(path: &Path) -> Option<WorkspaceFileKind> {
    let ext = path.extension()?.to_str()?;
    if ext.eq_ignore_ascii_case("dsnb") {
        Some(WorkspaceFileKind::Notebook)
    } else if ext.eq_ignore_ascii_case("ds") {
        Some(WorkspaceFileKind::Script)
    } else {
        None
    }
}

/// Classifies a directory entry for `GET /api/files` (WEB_UI.md §4.1).
pub(crate) fn classify_entry_kind(name: &str, is_dir: bool) -> FileEntryKind {
    if is_dir {
        return FileEntryKind::Directory;
    }
    let path = Path::new(name);
    if let Some(editable) = editable_file_kind(path) {
        return match editable {
            WorkspaceFileKind::Notebook => FileEntryKind::Notebook,
            WorkspaceFileKind::Script => FileEntryKind::Script,
        };
    }
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        if ext.eq_ignore_ascii_case("xlsx") {
            return FileEntryKind::Data;
        }
        // Require a non-empty basename before the format extension so bare dotfiles like `.csv` or
        // `.csv.gz` stay `Other` instead of `Data`.
        let trimmed = strip_compression_suffix(name);
        if Path::new(trimmed).extension().is_some() && format_of_path(name).is_some() {
            return FileEntryKind::Data;
        }
    }
    FileEntryKind::Other
}

fn strip_compression_suffix(name: &str) -> &str {
    let lower = name.to_ascii_lowercase();
    for suffix in datascript_compiler::source::COMPRESSION_SUFFIXES {
        if lower.ends_with(suffix) {
            return &name[..name.len() - suffix.len()];
        }
    }
    name
}

/// Returns whether a file or directory name is hidden or default workspace clutter (WEB_UI.md §4.1):
/// dotfiles (`.git`, `.DS_Store`, `._*`, …), `node_modules`, `target`, `Thumbs.db`, `desktop.ini`.
pub(crate) fn is_hidden_or_clutter(name: &str) -> bool {
    name.starts_with('.') || name == "node_modules" || name == "target" || is_os_clutter(name)
}

/// Returns whether a filename is OS-generated clutter allowed inside folders deleted or renamed by
/// M4-16 (WEB_UI.md §4.1): `.DS_Store`, `Thumbs.db`, `desktop.ini`, `._*`.
pub(crate) fn is_os_clutter(name: &str) -> bool {
    name.eq_ignore_ascii_case(".DS_Store")
        || name.starts_with("._")
        || name.eq_ignore_ascii_case("Thumbs.db")
        || name.eq_ignore_ascii_case("desktop.ini")
}

/// Parses and normalizes a workspace-relative path without touching the filesystem.
///
/// When `allow_empty` is `true` (directory listing), `""` and `"."` normalize to the workspace
/// root. When `allow_empty` is `false` (file operations), empty paths, trailing slashes, and
/// trailing `/.` segments are rejected with [`PathError::Invalid`].
pub(crate) fn parse_workspace_path(
    root: &Path,
    raw: &str,
    allow_empty: bool,
) -> Result<ResolvedPath, PathError> {
    if raw.contains('\0') {
        return Err(PathError::Invalid(
            "workspace path must not contain NUL bytes".into(),
        ));
    }
    if raw.starts_with('/') || raw.starts_with('\\') {
        return Err(PathError::Forbidden(
            "workspace path must be relative and stay inside the workspace root".into(),
        ));
    }
    if raw.contains('\\') {
        if raw.split(['/', '\\']).any(|seg| seg == "..") {
            return Err(PathError::Forbidden(
                "workspace path must be relative and stay inside the workspace root".into(),
            ));
        }
        return Err(PathError::Invalid(
            "workspace path must use `/` as the path separator".into(),
        ));
    }
    if !allow_empty && (raw.ends_with('/') || raw == "." || raw.ends_with("/.")) {
        return Err(PathError::Invalid(
            "workspace path must name a file, not a directory".into(),
        ));
    }

    let mut rel_path = PathBuf::new();
    let mut segments: Vec<String> = Vec::new();
    for component in Path::new(raw).components() {
        match component {
            Component::CurDir => {}
            Component::Normal(part) => {
                let s = part.to_str().ok_or_else(|| {
                    PathError::Invalid("workspace path must be valid UTF-8".into())
                })?;
                // Prevent Windows NTFS Alternate Data Stream writes such as
                // `data/orders.csv:evil.ds` targeting a protected data file.
                #[cfg(windows)]
                if s.contains(':') {
                    return Err(PathError::Forbidden(
                        "workspace path must not contain `:`".into(),
                    ));
                }
                rel_path.push(part);
                segments.push(s.to_owned());
            }
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(PathError::Forbidden(
                    "workspace path must be relative and stay inside the workspace root".into(),
                ));
            }
        }
    }

    if !allow_empty && segments.is_empty() {
        return Err(PathError::Invalid("workspace path must name a file".into()));
    }

    let rel_posix = segments.join("/");
    let full_path = if rel_path.as_os_str().is_empty() {
        root.to_path_buf()
    } else {
        root.join(&rel_path)
    };
    Ok(ResolvedPath {
        rel_posix,
        rel_path,
        full_path,
    })
}

/// Validates that `raw` names a workspace-relative `.dsnb` or `.ds` file (pure syntactic +
/// extension check; does not touch disk).
pub(crate) fn parse_editable_file_path(
    root: &Path,
    raw: &str,
) -> Result<ResolvedEditableFile, PathError> {
    let path = parse_workspace_path(root, raw, false)?;
    let kind = editable_file_kind(&path.rel_path).ok_or_else(|| {
        PathError::Forbidden(
            "only `.dsnb` and `.ds` files can be accessed through `/api/file`".into(),
        )
    })?;
    Ok(ResolvedEditableFile { path, kind })
}

/// Resolves the base directory for a workspace-relative notebook/script `path` inside canonical
/// `root` (used by `POST /api/check`). Allows non-existent trailing parent directories for
/// unsaved notebooks while rejecting symlinks on every existing parent component.
pub(crate) fn resolve_notebook_base_dir(
    root: &Path,
    path: Option<&str>,
) -> Result<PathBuf, PathError> {
    let Some(raw) = path.filter(|p| !p.is_empty()) else {
        return Ok(root.to_path_buf());
    };
    let parsed = parse_workspace_path(root, raw, false)?;
    let parent_rel = parsed.rel_path.parent().unwrap_or(Path::new(""));
    let mut cur = root.to_path_buf();
    for component in parent_rel.components() {
        let Component::Normal(part) = component else {
            return Err(PathError::Forbidden(
                "workspace path must be relative and stay inside the workspace root".into(),
            ));
        };
        cur.push(part);
        match std::fs::symlink_metadata(&cur) {
            Ok(meta) if is_symlink_or_reparse(&meta) => {
                return Err(PathError::Forbidden(
                    "workspace path must not traverse symlinks".into(),
                ));
            }
            Ok(meta) if !meta.is_dir() => {
                return Err(PathError::Invalid(
                    "workspace path parent is not a directory".into(),
                ));
            }
            Ok(_) => verify_canonical_under_root(root, &cur)?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                return Ok(root.join(parent_rel));
            }
            Err(_) => {
                return Err(PathError::Forbidden(
                    "workspace path could not be verified inside the root".into(),
                ));
            }
        }
    }

    // Check the leaf component too: unsaved notebooks (`NotFound`) are allowed, but symlinks and
    // directories are refused so every route that accepts a path enforces the symlink policy.
    match std::fs::symlink_metadata(&parsed.full_path) {
        Ok(meta) if is_symlink_or_reparse(&meta) => {
            return Err(PathError::Forbidden(
                "workspace path must not be or traverse a symlink".into(),
            ));
        }
        Ok(meta) if meta.is_dir() => {
            return Err(PathError::Invalid(
                "workspace path must name a file, not a directory".into(),
            ));
        }
        Ok(_) => verify_canonical_under_root(root, &parsed.full_path)?,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(_) => {
            return Err(PathError::Forbidden(
                "workspace path could not be verified inside the root".into(),
            ));
        }
    }

    Ok(cur)
}

/// Walks every directory component in `rel_dir` under canonical `root`, refusing symlinks,
/// non-directories, escapes, and missing directories. On Unix, also opens the final directory with
/// `O_NOFOLLOW | O_DIRECTORY` to guard the leaf against symlink races.
pub(crate) fn verify_existing_dir(root: &Path, resolved: &ResolvedPath) -> Result<(), PathError> {
    let mut cur = root.to_path_buf();
    for component in resolved.rel_path.components() {
        let Component::Normal(part) = component else {
            return Err(PathError::Forbidden(
                "workspace path must be relative and stay inside the workspace root".into(),
            ));
        };
        cur.push(part);
        let meta = match std::fs::symlink_metadata(&cur) {
            Ok(meta) => meta,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                return Err(PathError::NotFound(format!(
                    "directory `{}` does not exist",
                    resolved.rel_posix
                )));
            }
            Err(e) => return Err(PathError::Io(e)),
        };
        if is_symlink_or_reparse(&meta) {
            return Err(PathError::Forbidden(
                "workspace path must not traverse symlinks".into(),
            ));
        }
        if !meta.is_dir() {
            return Err(PathError::Invalid(format!(
                "`{}` is not a directory",
                resolved.rel_posix
            )));
        }
        verify_canonical_under_root(root, &cur)?;
    }

    // Leaf `O_NOFOLLOW | O_DIRECTORY` check on Unix when resolving a subdirectory under `root`.
    #[cfg(unix)]
    if !resolved.rel_path.as_os_str().is_empty() {
        use std::os::unix::fs::OpenOptionsExt;
        OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
            .open(&cur)
            .map_err(|e| map_nofollow_open_err(e, &resolved.rel_posix, true))?;
    }

    Ok(())
}

/// Verifies every parent directory component of `resolved` exists under `root` and contains no
/// symlinks.
pub(crate) fn verify_parent_dirs_exist(
    root: &Path,
    resolved: &ResolvedPath,
) -> Result<(), PathError> {
    let parent_rel = resolved.rel_path.parent().unwrap_or(Path::new(""));
    let mut cur = root.to_path_buf();
    for component in parent_rel.components() {
        let Component::Normal(part) = component else {
            return Err(PathError::Forbidden(
                "workspace path must be relative and stay inside the workspace root".into(),
            ));
        };
        cur.push(part);
        let meta = match std::fs::symlink_metadata(&cur) {
            Ok(meta) => meta,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                return Err(PathError::NotFound(format!(
                    "parent directory of `{}` does not exist",
                    resolved.rel_posix
                )));
            }
            Err(e) => return Err(PathError::Io(e)),
        };
        if is_symlink_or_reparse(&meta) {
            return Err(PathError::Forbidden(
                "workspace path must not traverse symlinks".into(),
            ));
        }
        if !meta.is_dir() {
            return Err(PathError::Invalid(
                "workspace path parent is not a directory".into(),
            ));
        }
        verify_canonical_under_root(root, &cur)?;
    }
    Ok(())
}

/// Verifies every component of `resolved` (no symlinks anywhere) and opens the existing regular
/// file for reading using `O_NOFOLLOW` on Unix (and `FILE_FLAG_OPEN_REPARSE_POINT` on Windows).
/// Returns the open [`File`], its [`Metadata`] read from the open descriptor, and the canonical
/// on-disk [`ResolvedPath`] (preserving on-disk filename casing on case-insensitive filesystems).
pub(crate) fn open_existing_file_nofollow(
    root: &Path,
    resolved: &ResolvedPath,
) -> Result<(File, Metadata, ResolvedPath), PathError> {
    verify_parent_dirs_exist(root, resolved)?;
    verify_leaf_is_regular_file(resolved)?;

    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        opts.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }

    let file = opts
        .open(&resolved.full_path)
        .map_err(|e| map_nofollow_open_err(e, &resolved.rel_posix, false))?;
    let meta = file.metadata().map_err(PathError::Io)?;
    if is_symlink_or_reparse(&meta) {
        return Err(PathError::Forbidden(
            "workspace path must not be or traverse a symlink".into(),
        ));
    }
    if meta.is_dir() {
        return Err(PathError::Invalid(format!(
            "`{}` is a directory, not a file",
            resolved.rel_posix
        )));
    }
    if !meta.is_file() {
        return Err(PathError::Invalid(format!(
            "`{}` is not a regular file",
            resolved.rel_posix
        )));
    }

    let canonical = resolve_canonical_existing_path(root, resolved)?;
    Ok((file, meta, canonical))
}

/// Canonicalizes an already-verified existing file under `root` so its on-disk casing is preserved
/// on case-insensitive filesystems (macOS APFS, Windows NTFS).
pub(crate) fn resolve_canonical_existing_path(
    root: &Path,
    resolved: &ResolvedPath,
) -> Result<ResolvedPath, PathError> {
    let canonical =
        crate::strip_verbatim(&std::fs::canonicalize(&resolved.full_path).map_err(|_| {
            PathError::Forbidden("workspace path could not be resolved inside the root".into())
        })?);
    let rel_path = canonical
        .strip_prefix(root)
        .map_err(|_| {
            PathError::Forbidden("workspace path resolves outside the workspace root".into())
        })?
        .to_path_buf();
    let mut segments = Vec::new();
    for component in rel_path.components() {
        match component {
            Component::Normal(part) => {
                let s = part.to_str().ok_or_else(|| {
                    PathError::Invalid("workspace path must be valid UTF-8".into())
                })?;
                segments.push(s.to_owned());
            }
            _ => {
                return Err(PathError::Forbidden(
                    "workspace path resolves outside the workspace root".into(),
                ));
            }
        }
    }
    Ok(ResolvedPath {
        rel_posix: segments.join("/"),
        rel_path,
        full_path: canonical,
    })
}

/// Verifies every parent component of `resolved` has no symlinks, verifies the leaf does not exist
/// (and is not a symlink — including dangling symlinks), and atomically creates the file with
/// `OpenOptions::create_new(true)` (`O_CREAT|O_EXCL`) + `O_NOFOLLOW` on Unix.
pub(crate) fn create_new_file_nofollow(
    root: &Path,
    resolved: &ResolvedPath,
) -> Result<File, PathError> {
    verify_parent_dirs_exist(root, resolved)?;

    match std::fs::symlink_metadata(&resolved.full_path) {
        Ok(meta) if is_symlink_or_reparse(&meta) => {
            return Err(PathError::Forbidden(
                "workspace path must not be or traverse a symlink".into(),
            ));
        }
        Ok(_) => {
            return Err(PathError::AlreadyExists(format!(
                "file `{}` already exists",
                resolved.rel_posix
            )));
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(PathError::Io(e)),
    }

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }

    match opts.open(&resolved.full_path) {
        Ok(file) => Ok(file),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
            // Re-check whether the racing entry is a symlink so symlink refusals stay 403.
            if std::fs::symlink_metadata(&resolved.full_path)
                .is_ok_and(|m| is_symlink_or_reparse(&m))
            {
                return Err(PathError::Forbidden(
                    "workspace path must not be or traverse a symlink".into(),
                ));
            }
            Err(PathError::AlreadyExists(format!(
                "file `{}` already exists",
                resolved.rel_posix
            )))
        }
        Err(e) => Err(map_nofollow_open_err(e, &resolved.rel_posix, false)),
    }
}

/// Checks via `symlink_metadata` that `resolved.full_path` is an existing regular file and not a
/// symlink or directory.
pub(crate) fn verify_leaf_is_regular_file(resolved: &ResolvedPath) -> Result<Metadata, PathError> {
    let meta = match std::fs::symlink_metadata(&resolved.full_path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            return Err(PathError::NotFound(format!(
                "file `{}` does not exist",
                resolved.rel_posix
            )));
        }
        Err(e) => return Err(PathError::Io(e)),
    };
    if is_symlink_or_reparse(&meta) {
        return Err(PathError::Forbidden(
            "workspace path must not be or traverse a symlink".into(),
        ));
    }
    if meta.is_dir() {
        return Err(PathError::Invalid(format!(
            "`{}` is a directory, not a file",
            resolved.rel_posix
        )));
    }
    if !meta.is_file() {
        return Err(PathError::Invalid(format!(
            "`{}` is not a regular file",
            resolved.rel_posix
        )));
    }
    Ok(meta)
}

/// Returns whether `meta` represents a symlink (or Windows NTFS reparse point / directory
/// junction).
pub(crate) fn is_symlink_or_reparse(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        meta.file_type().is_symlink()
            || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0)
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

fn verify_canonical_under_root(root: &Path, path: &Path) -> Result<(), PathError> {
    let canonical = crate::strip_verbatim(&std::fs::canonicalize(path).map_err(|_| {
        PathError::Forbidden("workspace path could not be resolved inside the root".into())
    })?);
    if !canonical.starts_with(root) {
        return Err(PathError::Forbidden(
            "workspace path resolves outside the workspace root".into(),
        ));
    }
    Ok(())
}

fn map_nofollow_open_err(err: io::Error, rel_posix: &str, expect_dir: bool) -> PathError {
    if is_symlink_open_error(&err) {
        return PathError::Forbidden("workspace path must not be or traverse a symlink".into());
    }
    if err.kind() == io::ErrorKind::NotFound {
        let noun = if expect_dir { "directory" } else { "file" };
        return PathError::NotFound(format!("{noun} `{rel_posix}` does not exist"));
    }
    #[cfg(unix)]
    if err.raw_os_error() == Some(libc::ENOTDIR) {
        return PathError::Invalid(format!("`{rel_posix}` is not a directory"));
    }
    #[cfg(unix)]
    if err.raw_os_error() == Some(libc::EISDIR) {
        return PathError::Invalid(format!("`{rel_posix}` is a directory, not a file"));
    }
    PathError::Io(err)
}

fn is_symlink_open_error(err: &io::Error) -> bool {
    #[cfg(unix)]
    {
        if err.raw_os_error() == Some(libc::ELOOP) {
            return true;
        }
        #[cfg(target_os = "freebsd")]
        if err.raw_os_error() == Some(libc::EMLINK) {
            return true;
        }
    }
    let _ = err;
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn editable_extension_checks_only_dsnb_and_ds() {
        assert_eq!(
            editable_file_kind(Path::new("notes.dsnb")),
            Some(WorkspaceFileKind::Notebook)
        );
        assert_eq!(
            editable_file_kind(Path::new("dir/query.ds")),
            Some(WorkspaceFileKind::Script)
        );
        assert_eq!(
            editable_file_kind(Path::new("NOTES.DSNB")),
            Some(WorkspaceFileKind::Notebook)
        );
        assert_eq!(
            editable_file_kind(Path::new("QUERY.DS")),
            Some(WorkspaceFileKind::Script)
        );
        for refused in [
            "data/orders.csv",
            "data/orders.parquet",
            "data/events.ndjson",
            "README.md",
            "notes.dsnb.bak",
            "notes",
            ".ds",
            ".dsnb",
        ] {
            assert_eq!(editable_file_kind(Path::new(refused)), None, "{refused}");
        }
    }

    #[test]
    fn classify_entry_distinguishes_all_workspace_kinds() {
        assert_eq!(classify_entry_kind("data", true), FileEntryKind::Directory);
        assert_eq!(
            classify_entry_kind("sales.dsnb", false),
            FileEntryKind::Notebook
        );
        assert_eq!(
            classify_entry_kind("adhoc.ds", false),
            FileEntryKind::Script
        );
        for data_name in [
            "orders.csv",
            "orders.tsv",
            "orders.parquet",
            "events.json",
            "events.jsonl",
            "events.ndjson",
            "orders.csv.gz",
            "book.xlsx",
        ] {
            assert_eq!(
                classify_entry_kind(data_name, false),
                FileEntryKind::Data,
                "{data_name}"
            );
        }
        for other_name in ["README.md", "notes.txt", ".csv", ".csv.gz", "Makefile"] {
            assert_eq!(
                classify_entry_kind(other_name, false),
                FileEntryKind::Other,
                "{other_name}"
            );
        }
    }

    #[test]
    fn hidden_and_clutter_detection() {
        for hidden in [
            ".git",
            ".DS_Store",
            "._sales.dsnb",
            ".env",
            "node_modules",
            "target",
            "Thumbs.db",
            "thumbs.db",
            "desktop.ini",
        ] {
            assert!(is_hidden_or_clutter(hidden), "{hidden}");
        }
        for visible in ["data", "notebooks", "sales.dsnb", "orders.csv"] {
            assert!(!is_hidden_or_clutter(visible), "{visible}");
        }
    }
}
