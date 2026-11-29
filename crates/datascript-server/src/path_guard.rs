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
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};

use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use datascript_compiler::source::format_of_path;
use serde::{Deserialize, Serialize};

use crate::api::ApiError;

/// Number of leading bytes inspected by `GET /api/files` to distinguish text files from binary
/// files without reading whole files (D-071).
pub(crate) const TEXT_CHECK_PREFIX_BYTES: usize = 8 * 1024;

/// Kind of workspace file accessible through `/api/file` (WEB_UI.md §4.1, D-071).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WorkspaceFileKind {
    /// A `.dsnb` Markdown notebook.
    Notebook,
    /// A plain `.ds` DataScript script.
    Script,
    /// A plain UTF-8 text file (non-data, non-`.dsnb`/`.ds`, non-`.md` passing the text check).
    Text,
    /// A UTF-8 Markdown file (`.md` extension passing the text check).
    Markdown,
}

/// Visual classification of an entry returned by `GET /api/files` (WEB_UI.md §4.1, D-071).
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
    /// A plain UTF-8 text file (non-data, non-`.dsnb`/`.ds`, non-`.md` passing the text check).
    Text,
    /// A UTF-8 Markdown file (`.md` extension passing the text check).
    Markdown,
    /// Any other regular file (binary, invalid UTF-8, or contains a NUL byte).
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

/// Kind of DataScript source file (`.dsnb` or `.ds`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum DataScriptFileKind {
    /// A `.dsnb` Markdown notebook.
    Notebook,
    /// A plain `.ds` DataScript script.
    Script,
}

/// A validated `.dsnb` or `.ds` file path under canonical `root` (for `POST /api/file` creation
/// and M4-16 file management).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ResolvedEditableFile {
    pub(crate) path: ResolvedPath,
    pub(crate) kind: DataScriptFileKind,
}

/// Why a text or Markdown file is read-only through `/api/file` (D-071).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ReadOnlyReason {
    /// At least one path segment is hidden or default workspace clutter (dotfiles, `node_modules`,
    /// `target`, or OS clutter).
    HiddenOrClutterPath,
    /// On Unix, the file has an executable permission bit set (`mode & 0o111 != 0`).
    #[cfg_attr(not(unix), allow(dead_code))]
    Executable,
}

/// Leading bytes read from a file for [`TEXT_CHECK_PREFIX_BYTES`]-bounded text detection without
/// discarding the overflow byte used to detect truncation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TextCheckPrefix {
    /// Up to `TEXT_CHECK_PREFIX_BYTES + 1` bytes read from the start of the file.
    pub(crate) bytes: Vec<u8>,
    /// `true` iff the file had at least one byte beyond [`TEXT_CHECK_PREFIX_BYTES`].
    pub(crate) truncated: bool,
}

impl TextCheckPrefix {
    /// Returns the leading prefix slice (at most [`TEXT_CHECK_PREFIX_BYTES`] bytes).
    pub(crate) fn prefix(&self) -> &[u8] {
        &self.bytes[..self.bytes.len().min(TEXT_CHECK_PREFIX_BYTES)]
    }

    /// Returns whether the leading prefix passes [`is_text_bytes`].
    pub(crate) fn is_text(&self) -> bool {
        is_text_bytes(self.prefix(), self.truncated)
    }
}

/// File category determined from a workspace path's extension before inspecting file bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AccessibleFileCategory {
    /// `.dsnb` Markdown notebook.
    Notebook,
    /// `.ds` DataScript script.
    Script,
    /// `.md` file; becomes [`WorkspaceFileKind::Markdown`] if its bytes pass the text check.
    MarkdownCandidate,
    /// Any other non-data file; becomes [`WorkspaceFileKind::Text`] if its bytes pass the text
    /// check.
    TextCandidate,
}

impl AccessibleFileCategory {
    /// Returns the [`WorkspaceFileKind`] this path resolves to once its bytes pass validation.
    pub(crate) fn workspace_kind(self) -> WorkspaceFileKind {
        match self {
            AccessibleFileCategory::Notebook => WorkspaceFileKind::Notebook,
            AccessibleFileCategory::Script => WorkspaceFileKind::Script,
            AccessibleFileCategory::MarkdownCandidate => WorkspaceFileKind::Markdown,
            AccessibleFileCategory::TextCandidate => WorkspaceFileKind::Text,
        }
    }
}

/// A validated existing-file target for `GET`/`PUT /api/file` (non-data path under canonical
/// `root`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ResolvedAccessibleFile {
    pub(crate) path: ResolvedPath,
    pub(crate) category: AccessibleFileCategory,
}

/// Why a workspace path operation was rejected.
#[derive(Debug)]
pub(crate) enum PathError {
    /// Malformed request path (`400 Bad Request`): empty file path, NUL byte, trailing slash,
    /// non-directory parent, or directory where a regular file was expected.
    Invalid(String),
    /// Sandbox or safety policy refusal (`403 Forbidden`): absolute path, `..` traversal,
    /// symlink component, disallowed file type (such as data files on `/api/file` or non-`.dsnb`/
    /// `.ds` paths on `POST /api/file`), or a read-only text/Markdown file on `PUT /api/file`.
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

/// Returns the DataScript file kind if `path` has a `.dsnb` or `.ds` extension (case-insensitive),
/// or `None` for any other extension (including data files such as `.csv` / `.parquet`, extensionless
/// files, and bare dotfiles like `".ds"`).
pub(crate) fn editable_file_kind(path: &Path) -> Option<DataScriptFileKind> {
    let ext = path.extension()?.to_str()?;
    if ext.eq_ignore_ascii_case("dsnb") {
        Some(DataScriptFileKind::Notebook)
    } else if ext.eq_ignore_ascii_case("ds") {
        Some(DataScriptFileKind::Script)
    } else {
        None
    }
}

/// Returns whether `path` is a supported data file (`.csv`, `.tsv`, `.parquet`, `.json`,
/// `.jsonl`, `.ndjson`, `.xlsx`, including compressed variants).
///
/// Bare dotfiles such as `.csv` or `.csv.gz` return `false`.
pub(crate) fn is_data_file_path(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
        return false;
    };
    if ext.eq_ignore_ascii_case("xlsx") {
        return true;
    }
    // Require a non-empty basename before the format extension so bare dotfiles like `.csv` or
    // `.csv.gz` are not treated as data files.
    let trimmed = strip_compression_suffix(name);
    Path::new(trimmed).extension().is_some() && format_of_path(name).is_some()
}

/// Returns whether `path` has a `.md` extension (case-insensitive, with a non-empty basename).
pub(crate) fn is_markdown_path(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
}

/// Returns whether `bytes` pass the text check (D-071): valid UTF-8 with no NUL (`0x00`) byte.
///
/// An empty slice is text. When `truncated` is `true` (meaning `bytes` is a leading prefix read
/// from a larger file, such as `GET /api/files`'s 8 KiB probe), a valid multi-byte UTF-8 sequence
/// cut off at the end of `bytes` is still accepted as text; when `truncated` is `false`, any
/// trailing incomplete sequence is rejected as invalid UTF-8.
pub(crate) fn is_text_bytes(bytes: &[u8], truncated: bool) -> bool {
    if bytes.contains(&0) {
        return false;
    }
    match std::str::from_utf8(bytes) {
        Ok(_) => true,
        Err(err) => truncated && err.error_len().is_none(),
    }
}

/// Reads up to `TEXT_CHECK_PREFIX_BYTES + 1` leading bytes from `file` without reading the whole
/// file, returning a [`TextCheckPrefix`] that records whether the file extends past
/// [`TEXT_CHECK_PREFIX_BYTES`] while keeping the overflow byte so callers (such as `watcher.rs`)
/// can continue reading the remainder of `file` without losing a byte.
pub(crate) fn read_text_check_prefix(mut file: &File) -> io::Result<TextCheckPrefix> {
    let mut bytes = Vec::with_capacity(TEXT_CHECK_PREFIX_BYTES + 1);
    file.by_ref()
        .take((TEXT_CHECK_PREFIX_BYTES + 1) as u64)
        .read_to_end(&mut bytes)?;
    let truncated = bytes.len() > TEXT_CHECK_PREFIX_BYTES;
    Ok(TextCheckPrefix { bytes, truncated })
}

/// Classifies an entry when its kind is decided purely by directory status or extension
/// (directories, `.dsnb`, `.ds`, and supported data files), returning `None` when the file's bytes
/// must be inspected to distinguish `text`/`markdown` from `other` (D-071).
pub(crate) fn classify_entry_kind_by_name(name: &str, is_dir: bool) -> Option<FileEntryKind> {
    if is_dir {
        return Some(FileEntryKind::Directory);
    }
    let path = Path::new(name);
    if let Some(editable) = editable_file_kind(path) {
        return Some(match editable {
            DataScriptFileKind::Notebook => FileEntryKind::Notebook,
            DataScriptFileKind::Script => FileEntryKind::Script,
        });
    }
    if is_data_file_path(path) {
        return Some(FileEntryKind::Data);
    }
    None
}

/// Classifies a directory entry for `GET /api/files` (WEB_UI.md §4.1, D-071).
///
/// 1. Directories, `.dsnb`, `.ds`, and data files are decided by extension (data files take
///    precedence over text, so `.csv` and `.json` stay `Data`).
/// 2. Every other regular file is classified using `prefix` (`Some((bytes, truncated))` read from
///    an already opened file without following symlinks): `Markdown` for `.md` passing the text
///    check, `Text` for any other file passing the text check, and `Other` if the text check fails
///    or `prefix` is `None`.
pub(crate) fn classify_entry_kind(
    name: &str,
    is_dir: bool,
    prefix: Option<(&[u8], bool)>,
) -> FileEntryKind {
    if let Some(kind) = classify_entry_kind_by_name(name, is_dir) {
        return kind;
    }
    let Some((bytes, truncated)) = prefix else {
        return FileEntryKind::Other;
    };
    if !is_text_bytes(bytes, truncated) {
        return FileEntryKind::Other;
    }
    if is_markdown_path(Path::new(name)) {
        FileEntryKind::Markdown
    } else {
        FileEntryKind::Text
    }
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

/// Returns whether any segment of `rel_path` is hidden or default workspace clutter
/// (dotfiles such as `.env`, `.git/hooks/pre-commit`, `.hidden/notes.txt`, plus `node_modules`,
/// `target`, and OS clutter).
pub(crate) fn is_hidden_or_clutter_path(rel_path: &Path) -> bool {
    rel_path.components().any(|c| match c {
        Component::Normal(part) => part.to_str().is_some_and(is_hidden_or_clutter),
        _ => false,
    })
}

/// macOS `<sys/stat.h>` `SF_DATALESS` file flag: marks an evicted cloud-backed (e.g. iCloud
/// "Optimize Storage" / FileProvider) placeholder whose bytes are not materialized locally.
/// Opening such a file forces macOS to download it.
#[cfg(target_os = "macos")]
pub(crate) const SF_DATALESS: u32 = 0x4000_0000;

/// Returns whether macOS `st_flags` indicates a dataless cloud-backed file (`SF_DATALESS`).
#[cfg(target_os = "macos")]
pub(crate) fn is_dataless_st_flags(st_flags: u32) -> bool {
    st_flags & SF_DATALESS != 0
}

/// Returns whether `meta` represents a dataless cloud-backed file whose bytes are not materialized
/// locally (macOS `SF_DATALESS`, e.g. iCloud "Optimize Storage").
///
/// Opening a dataless file forces macOS to download its contents, so directory listing and the
/// file watcher inspect metadata via `lstat` before opening unclassified files.
pub(crate) fn is_dataless_file(meta: &Metadata) -> bool {
    #[cfg(target_os = "macos")]
    {
        use std::os::macos::fs::MetadataExt;
        is_dataless_st_flags(meta.st_flags())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = meta;
        false
    }
}

/// Returns whether `meta` has any Unix executable permission bit set (`mode & 0o111 != 0`).
pub(crate) fn is_executable_file(meta: &Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        false
    }
}

/// Path-only read-only check before opening disk (D-071): text and Markdown files under any hidden
/// or clutter path segment (dotfiles, `node_modules`, `target`, OS clutter) are read-only; `.dsnb`
/// notebooks and `.ds` scripts remain writable.
pub(crate) fn read_only_path_reason(
    kind: WorkspaceFileKind,
    rel_path: &Path,
) -> Option<ReadOnlyReason> {
    if matches!(kind, WorkspaceFileKind::Text | WorkspaceFileKind::Markdown)
        && is_hidden_or_clutter_path(rel_path)
    {
        Some(ReadOnlyReason::HiddenOrClutterPath)
    } else {
        None
    }
}

/// Full read-only check for an opened file (D-071): text and Markdown files are read-only when any
/// path segment is hidden/clutter or (on Unix) any executable bit is set (`mode & 0o111 != 0`).
/// `.dsnb` notebooks and `.ds` scripts remain writable.
pub(crate) fn read_only_file_reason(
    kind: WorkspaceFileKind,
    rel_path: &Path,
    meta: &Metadata,
) -> Option<ReadOnlyReason> {
    if !matches!(kind, WorkspaceFileKind::Text | WorkspaceFileKind::Markdown) {
        return None;
    }
    if is_hidden_or_clutter_path(rel_path) {
        return Some(ReadOnlyReason::HiddenOrClutterPath);
    }
    if is_executable_file(meta) {
        return Some(ReadOnlyReason::Executable);
    }
    None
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

/// Validates that `raw` names a workspace-relative `.dsnb` or `.ds` file for creation
/// (`POST /api/file`, pure syntactic + extension check; does not touch disk).
pub(crate) fn parse_creatable_file_path(
    root: &Path,
    raw: &str,
) -> Result<ResolvedEditableFile, PathError> {
    let path = parse_workspace_path(root, raw, false)?;
    let kind = editable_file_kind(&path.rel_path).ok_or_else(|| {
        PathError::Forbidden(
            "only `.dsnb` and `.ds` files can be created through `/api/file`".into(),
        )
    })?;
    Ok(ResolvedEditableFile { path, kind })
}

/// Validates that `raw` names a workspace-relative file accessible through `GET`/`PUT /api/file`
/// (`.dsnb`, `.ds`, or any non-data file whose bytes will be checked as UTF-8 text; data files
/// such as `.csv`, `.parquet`, `.json`, and `.xlsx` are refused with `403 Forbidden`, D-071).
pub(crate) fn parse_accessible_file_path(
    root: &Path,
    raw: &str,
) -> Result<ResolvedAccessibleFile, PathError> {
    let path = parse_workspace_path(root, raw, false)?;
    if let Some(kind) = editable_file_kind(&path.rel_path) {
        let category = match kind {
            DataScriptFileKind::Notebook => AccessibleFileCategory::Notebook,
            DataScriptFileKind::Script => AccessibleFileCategory::Script,
        };
        return Ok(ResolvedAccessibleFile { path, category });
    }
    if is_data_file_path(&path.rel_path) {
        return Err(PathError::Forbidden(
            "data files cannot be opened or saved through `/api/file`".into(),
        ));
    }
    let category = if is_markdown_path(&path.rel_path) {
        AccessibleFileCategory::MarkdownCandidate
    } else {
        AccessibleFileCategory::TextCandidate
    };
    Ok(ResolvedAccessibleFile { path, category })
}

/// Opens a directory-listing entry for read-only prefix probing without following symlinks
/// (`O_NOFOLLOW | O_NONBLOCK` on Unix, `FILE_FLAG_OPEN_REPARSE_POINT` on Windows).
pub(crate) fn open_entry_file_nofollow(path: &Path) -> io::Result<(File, Metadata)> {
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        opts.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = opts.open(path)?;
    let meta = file.metadata()?;
    Ok((file, meta))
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

pub(crate) fn is_symlink_open_error(err: &io::Error) -> bool {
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
            Some(DataScriptFileKind::Notebook)
        );
        assert_eq!(
            editable_file_kind(Path::new("dir/query.ds")),
            Some(DataScriptFileKind::Script)
        );
        assert_eq!(
            editable_file_kind(Path::new("NOTES.DSNB")),
            Some(DataScriptFileKind::Notebook)
        );
        assert_eq!(
            editable_file_kind(Path::new("QUERY.DS")),
            Some(DataScriptFileKind::Script)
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
    fn text_check_covers_ascii_utf8_boundary_invalid_nul_empty_and_boms() {
        // ASCII
        assert!(is_text_bytes(b"hello world\nline 2\r\n", false));
        assert!(is_text_bytes(b"hello world\nline 2\r\n", true));

        // Multi-byte UTF-8 (2-, 3-, and 4-byte characters)
        let utf8 = "café 日本語 🦀\n".as_bytes();
        assert!(is_text_bytes(utf8, false));
        assert!(is_text_bytes(utf8, true));

        // Empty file is text
        assert!(is_text_bytes(b"", false));
        assert!(is_text_bytes(b"", true));

        // UTF-8 BOM is text (both alone and with content)
        assert!(is_text_bytes(b"\xEF\xBB\xBF", false));
        assert!(is_text_bytes(b"\xEF\xBB\xBFhello\n", false));

        // UTF-16 with BOM is binary (LE and BE, with and without content)
        assert!(!is_text_bytes(b"\xFF\xFEH\x00i\x00", false));
        assert!(!is_text_bytes(b"\xFE\xFF\x00H\x00i", false));
        assert!(!is_text_bytes(b"\xFF\xFE", false));
        assert!(!is_text_bytes(b"\xFE\xFF", false));

        // Invalid UTF-8 bytes
        assert!(!is_text_bytes(b"hello\xFFworld", false));
        assert!(!is_text_bytes(b"hello\xFFworld", true));
        assert!(!is_text_bytes(b"\xC0\xAF", false));
        assert!(!is_text_bytes(b"\xE2\x28\xA1", false));

        // Valid UTF-8 containing a NUL byte is binary
        assert!(!is_text_bytes(b"hello\0world", false));
        assert!(!is_text_bytes(b"\0", false));
        assert!(!is_text_bytes(b"hello\0world", true));

        // Multi-byte character cut off at the 8 KiB prefix boundary:
        // still text when truncated (8 KiB prefix of a larger file),
        // binary when NOT truncated (whole file ends mid-sequence).
        let mut cut_4byte = vec![b'a'; TEXT_CHECK_PREFIX_BYTES - 2];
        cut_4byte.extend_from_slice(&"🦀".as_bytes()[..2]); // F0 9F of F0 9F A6 80
        assert_eq!(cut_4byte.len(), TEXT_CHECK_PREFIX_BYTES);
        assert!(is_text_bytes(&cut_4byte, true));
        assert!(!is_text_bytes(&cut_4byte, false));

        // 3-byte char cut off after 1 byte at 8 KiB boundary
        let mut cut_3byte = vec![b'a'; TEXT_CHECK_PREFIX_BYTES - 1];
        cut_3byte.push("日".as_bytes()[0]); // E6 of E6 97 A5
        assert_eq!(cut_3byte.len(), TEXT_CHECK_PREFIX_BYTES);
        assert!(is_text_bytes(&cut_3byte, true));
        assert!(!is_text_bytes(&cut_3byte, false));

        // Invalid lead byte at the end of a truncated prefix is still binary
        let mut bad_end = vec![b'a'; TEXT_CHECK_PREFIX_BYTES - 1];
        bad_end.push(0xFF);
        assert!(!is_text_bytes(&bad_end, true));
    }

    #[test]
    fn read_text_check_prefix_reads_only_8kib_and_detects_truncation() {
        let dir = tempfile::tempdir().unwrap();

        // File with a 4-byte emoji straddling the 8 KiB boundary.
        let boundary_path = dir.path().join("boundary.txt");
        let mut bytes = vec![b'a'; TEXT_CHECK_PREFIX_BYTES - 2];
        bytes.extend_from_slice("🦀more".as_bytes());
        std::fs::write(&boundary_path, &bytes).unwrap();
        let file = File::open(&boundary_path).unwrap();
        let probe = read_text_check_prefix(&file).unwrap();
        assert_eq!(probe.prefix().len(), TEXT_CHECK_PREFIX_BYTES);
        assert_eq!(probe.bytes.len(), TEXT_CHECK_PREFIX_BYTES + 1);
        assert!(probe.truncated);
        assert!(probe.is_text());

        // File with valid UTF-8 for the first 8 KiB and a NUL byte right after.
        let late_nul_path = dir.path().join("late_nul.txt");
        let mut late_nul = vec![b'x'; TEXT_CHECK_PREFIX_BYTES];
        late_nul.push(0);
        std::fs::write(&late_nul_path, &late_nul).unwrap();
        let file = File::open(&late_nul_path).unwrap();
        let probe = read_text_check_prefix(&file).unwrap();
        assert_eq!(probe.prefix().len(), TEXT_CHECK_PREFIX_BYTES);
        assert_eq!(probe.bytes.len(), TEXT_CHECK_PREFIX_BYTES + 1);
        assert!(probe.truncated);
        assert!(probe.is_text());

        // Exact 8 KiB file ending in a cut-off UTF-8 sequence is NOT truncated -> binary.
        let exact_bad_path = dir.path().join("exact_bad.txt");
        let mut exact_bad = vec![b'a'; TEXT_CHECK_PREFIX_BYTES - 2];
        exact_bad.extend_from_slice(&"🦀".as_bytes()[..2]);
        std::fs::write(&exact_bad_path, &exact_bad).unwrap();
        let file = File::open(&exact_bad_path).unwrap();
        let probe = read_text_check_prefix(&file).unwrap();
        assert_eq!(probe.prefix().len(), TEXT_CHECK_PREFIX_BYTES);
        assert_eq!(probe.bytes.len(), TEXT_CHECK_PREFIX_BYTES);
        assert!(!probe.truncated);
        assert!(!probe.is_text());
    }

    #[test]
    fn classify_entry_distinguishes_all_workspace_kinds() {
        assert_eq!(
            classify_entry_kind("data", true, None),
            FileEntryKind::Directory
        );
        assert_eq!(
            classify_entry_kind("sales.dsnb", false, None),
            FileEntryKind::Notebook
        );
        assert_eq!(
            classify_entry_kind("adhoc.ds", false, None),
            FileEntryKind::Script
        );
        // Data files take precedence over text even when their bytes are valid UTF-8.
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
                classify_entry_kind(data_name, false, Some((b"a,b\n1,2\n", false))),
                FileEntryKind::Data,
                "{data_name}"
            );
        }
        // Markdown: `.md` (case-insensitive) + passing text check; failing text check -> Other.
        assert_eq!(
            classify_entry_kind("README.md", false, Some((b"# Title\n", false))),
            FileEntryKind::Markdown
        );
        assert_eq!(
            classify_entry_kind("NOTES.MD", false, Some((b"", false))),
            FileEntryKind::Markdown
        );
        assert_eq!(
            classify_entry_kind("README.md", false, Some((b"bad\0md", false))),
            FileEntryKind::Other
        );
        assert_eq!(
            classify_entry_kind("README.md", false, Some((b"\xFF\xFE", false))),
            FileEntryKind::Other
        );
        // Plain text files (including empty files, extensionless files, and bare dotfiles).
        for text_name in [
            "notes.txt",
            "config.yaml",
            "Makefile",
            ".env",
            ".csv",
            ".csv.gz",
        ] {
            assert_eq!(
                classify_entry_kind(text_name, false, Some((b"hello\n", false))),
                FileEntryKind::Text,
                "{text_name}"
            );
            assert_eq!(
                classify_entry_kind(text_name, false, Some((b"", false))),
                FileEntryKind::Text,
                "{text_name} empty"
            );
        }
        // Binary / invalid UTF-8 / missing prefix -> Other.
        for binary_bytes in [
            b"\x89PNG\r\n\x1a\n\0".as_slice(),
            b"\xFF\xFEa\0",
            b"ok\0bad",
        ] {
            assert_eq!(
                classify_entry_kind("blob.bin", false, Some((binary_bytes, false))),
                FileEntryKind::Other
            );
            assert_eq!(
                classify_entry_kind("notes.txt", false, Some((binary_bytes, false))),
                FileEntryKind::Other
            );
        }
        assert_eq!(
            classify_entry_kind("unreadable.txt", false, None),
            FileEntryKind::Other
        );
    }

    #[test]
    fn hidden_clutter_and_read_only_rules() {
        for protected in [
            ".env",
            ".git/config",
            ".git/hooks/pre-commit",
            ".hidden/notes.txt",
            "sub/.vscode/settings.json",
            "a/b/.secret.md",
            "node_modules/pkg/index.js",
            "web/node_modules/pkg/README.md",
            "target/debug/out.txt",
            "sub/target/notes.md",
            "Thumbs.db",
            "desktop.ini",
        ] {
            let p = Path::new(protected);
            assert!(is_hidden_or_clutter_path(p), "{protected}");
            assert_eq!(
                read_only_path_reason(WorkspaceFileKind::Text, p),
                Some(ReadOnlyReason::HiddenOrClutterPath),
                "{protected}"
            );
            assert_eq!(
                read_only_path_reason(WorkspaceFileKind::Markdown, p),
                Some(ReadOnlyReason::HiddenOrClutterPath),
                "{protected}"
            );
            // `.ds` and `.dsnb` under hidden/clutter folders stay writable.
            assert_eq!(
                read_only_path_reason(WorkspaceFileKind::Script, p),
                None,
                "{protected}"
            );
            assert_eq!(
                read_only_path_reason(WorkspaceFileKind::Notebook, p),
                None,
                "{protected}"
            );
        }
        for visible in ["notes.txt", "README.md", "docs/guide.md", "src/main.rs"] {
            let p = Path::new(visible);
            assert!(!is_hidden_or_clutter_path(p), "{visible}");
            assert_eq!(
                read_only_path_reason(WorkspaceFileKind::Text, p),
                None,
                "{visible}"
            );
            assert_eq!(
                read_only_path_reason(WorkspaceFileKind::Markdown, p),
                None,
                "{visible}"
            );
        }

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir = tempfile::tempdir().unwrap();
            let exec_path = dir.path().join("deploy.sh");
            std::fs::write(&exec_path, "#!/bin/sh\necho hi\n").unwrap();
            std::fs::set_permissions(&exec_path, std::fs::Permissions::from_mode(0o755)).unwrap();
            let exec_meta = std::fs::metadata(&exec_path).unwrap();
            assert!(is_executable_file(&exec_meta));
            assert_eq!(
                read_only_file_reason(WorkspaceFileKind::Text, Path::new("deploy.sh"), &exec_meta),
                Some(ReadOnlyReason::Executable)
            );
            assert_eq!(
                read_only_file_reason(WorkspaceFileKind::Script, Path::new("query.ds"), &exec_meta),
                None
            );

            let plain_path = dir.path().join("notes.txt");
            std::fs::write(&plain_path, "hello\n").unwrap();
            std::fs::set_permissions(&plain_path, std::fs::Permissions::from_mode(0o644)).unwrap();
            let plain_meta = std::fs::metadata(&plain_path).unwrap();
            assert!(!is_executable_file(&plain_meta));
            assert_eq!(
                read_only_file_reason(WorkspaceFileKind::Text, Path::new("notes.txt"), &plain_meta),
                None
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

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_dataless_flag_detection() {
        assert!(!is_dataless_st_flags(0));
        assert!(is_dataless_st_flags(SF_DATALESS));
        // Combined with another flag (e.g. UF_HIDDEN = 0x8000).
        assert!(is_dataless_st_flags(SF_DATALESS | 0x8000));
        assert!(!is_dataless_st_flags(0x8000));

        // A freshly created local file is materialized (not dataless).
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("local.txt");
        std::fs::write(&path, "hello\n").unwrap();
        let meta = std::fs::symlink_metadata(&path).unwrap();
        assert!(!is_dataless_file(&meta));
    }
}
