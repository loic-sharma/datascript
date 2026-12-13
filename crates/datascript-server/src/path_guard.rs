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
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ReadOnlyReason {
    /// At least one path segment is hidden or default workspace clutter (dotfiles, `node_modules`,
    /// `target`, or OS clutter).
    #[serde(rename = "hiddenPath")]
    HiddenOrClutterPath,
    /// On Unix, the file has an executable permission bit set (`mode & 0o111 != 0`).
    #[serde(rename = "executable")]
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
    /// Target file or folder already exists on create/rename (`409 Conflict`).
    AlreadyExists(String),
    /// Filesystem or platform cannot perform the requested operation safely (`422 Unprocessable
    /// Entity`), e.g. renaming a folder on a filesystem without atomic no-replace rename.
    Unsupported(String),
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
            PathError::Unsupported(msg) => {
                (StatusCode::UNPROCESSABLE_ENTITY, Json(ApiError::new(msg))).into_response()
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

/// A verified file inside a safe folder tree (`.dsnb`, `.ds`, or OS clutter).
#[derive(Debug, Clone)]
pub(crate) struct VerifiedFolderFile {
    pub(crate) rel_posix: String,
    pub(crate) full_path: PathBuf,
    /// `true` for `.dsnb`/`.ds` files; `false` for allowed OS clutter (`.DS_Store`, `._*`, etc.).
    pub(crate) is_editable: bool,
}

/// One directory step in post-order (bottom-up) order for safe folder verification and deletion.
#[derive(Debug, Clone)]
pub(crate) struct VerifiedDirStep {
    pub(crate) rel_posix: String,
    pub(crate) full_path: PathBuf,
    /// Direct verified regular files inside this directory, sorted deterministically.
    pub(crate) files: Vec<VerifiedFolderFile>,
}

/// Complete verification plan for a safe workspace folder (WEB_UI.md §4.1, M4-16).
#[derive(Debug, Clone)]
pub(crate) struct VerifiedFolderTree {
    /// Directories in bottom-up post-order (deepest subdirectories first, target folder last).
    pub(crate) dirs_bottom_up: Vec<VerifiedDirStep>,
}

impl VerifiedFolderTree {
    /// Returns every verified file and directory workspace-relative POSIX path in this tree.
    pub(crate) fn all_rel_paths(&self) -> Vec<String> {
        let mut out = Vec::new();
        for dir in &self.dirs_bottom_up {
            for f in &dir.files {
                out.push(f.rel_posix.clone());
            }
            out.push(dir.rel_posix.clone());
        }
        out
    }
}

/// Verifies every parent component of `resolved` has no symlinks, verifies the leaf does not exist
/// (and is not a symlink — including dangling symlinks), and creates the directory atomically with
/// `std::fs::create_dir` (M4-16 `POST /api/dir`).
pub(crate) fn create_new_dir_nofollow(
    root: &Path,
    resolved: &ResolvedPath,
) -> Result<(), PathError> {
    verify_parent_dirs_exist(root, resolved)?;

    match std::fs::symlink_metadata(&resolved.full_path) {
        Ok(meta) if is_symlink_or_reparse(&meta) => {
            return Err(PathError::Forbidden(
                "workspace path must not be or traverse a symlink".into(),
            ));
        }
        Ok(_) => {
            return Err(PathError::AlreadyExists(format!(
                "path `{}` already exists",
                resolved.rel_posix
            )));
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(PathError::Io(e)),
    }

    match std::fs::create_dir(&resolved.full_path) {
        Ok(()) => {
            verify_canonical_under_root(root, &resolved.full_path)?;
            Ok(())
        }
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
            if std::fs::symlink_metadata(&resolved.full_path)
                .is_ok_and(|m| is_symlink_or_reparse(&m))
            {
                return Err(PathError::Forbidden(
                    "workspace path must not be or traverse a symlink".into(),
                ));
            }
            Err(PathError::AlreadyExists(format!(
                "path `{}` already exists",
                resolved.rel_posix
            )))
        }
        Err(e) => Err(PathError::Io(e)),
    }
}

/// Maximum directory nesting depth walked by [`verify_safe_folder_tree`] so pathologically deep
/// directory trees cannot overflow the call stack.
const MAX_FOLDER_WALK_DEPTH: usize = 64;

/// Maximum total entries (files + subdirectories) walked by [`verify_safe_folder_tree`] so
/// pathological folders cannot allocate unbounded memory or per-path mutexes.
const MAX_FOLDER_WALK_ENTRIES: usize = 10_000;

/// Phase 1 of safe folder deletion and folder renaming (WEB_UI.md §4.1, M4-16):
/// recursively walks `folder` via `symlink_metadata` (never following symlinks) and refuses
/// before anything is mutated if it finds a symlink, non-regular file, or any file other than
/// `.dsnb`/`.ds` and OS clutter (`.DS_Store`, `Thumbs.db`, `desktop.ini`, `._*`).
///
/// Entries are sorted deterministically at each directory level so the first blocking path named
/// in the error is stable across filesystems.
pub(crate) fn verify_safe_folder_tree(
    root: &Path,
    folder: &ResolvedPath,
    action: &str,
) -> Result<VerifiedFolderTree, PathError> {
    verify_existing_dir(root, folder)?;
    let mut dirs_bottom_up = Vec::new();
    let mut visited_entries = 0usize;
    verify_safe_folder_recursive(
        root,
        &folder.rel_posix,
        &folder.rel_posix,
        &folder.full_path,
        action,
        0,
        &mut visited_entries,
        &mut dirs_bottom_up,
    )?;
    Ok(VerifiedFolderTree { dirs_bottom_up })
}

#[allow(clippy::too_many_arguments)]
fn verify_safe_folder_recursive(
    root: &Path,
    target_rel: &str,
    cur_rel: &str,
    cur_full: &Path,
    action: &str,
    depth: usize,
    visited_entries: &mut usize,
    dirs_bottom_up: &mut Vec<VerifiedDirStep>,
) -> Result<(), PathError> {
    if depth > MAX_FOLDER_WALK_DEPTH {
        return Err(PathError::Forbidden(format!(
            "cannot {action} folder `{target_rel}`: nesting exceeds maximum depth ({MAX_FOLDER_WALK_DEPTH}) at `{cur_rel}`"
        )));
    }
    let read_dir = std::fs::read_dir(cur_full).map_err(PathError::Io)?;
    let mut raw_entries: Vec<(String, PathBuf)> = Vec::new();
    for item in read_dir {
        let entry = item.map_err(PathError::Io)?;
        *visited_entries += 1;
        if *visited_entries > MAX_FOLDER_WALK_ENTRIES {
            return Err(PathError::Forbidden(format!(
                "cannot {action} folder `{target_rel}`: exceeds maximum entry count ({MAX_FOLDER_WALK_ENTRIES})"
            )));
        }
        let name = entry.file_name().into_string().map_err(|_| {
            PathError::Forbidden(format!(
                "cannot {action} folder `{target_rel}`: contains an entry with a non-UTF-8 name in `{cur_rel}`"
            ))
        })?;
        raw_entries.push((name, entry.path()));
    }
    raw_entries.sort_by(|(a, _), (b, _)| {
        a.to_ascii_lowercase()
            .cmp(&b.to_ascii_lowercase())
            .then_with(|| a.cmp(b))
    });

    let mut direct_files = Vec::new();
    let mut subdirs = Vec::new();

    for (name, full_path) in raw_entries {
        let child_rel = format!("{cur_rel}/{name}");
        // Match `GET /api/files` and `parse_workspace_path`: refuse names containing `\` (or `:` on
        // Windows) so hidden/unaddressable filenames are never silently deleted or broken on rename.
        if name.contains('\\') {
            return Err(PathError::Forbidden(format!(
                "cannot {action} folder `{target_rel}`: contains unsupported entry name `{child_rel}`"
            )));
        }
        #[cfg(windows)]
        if name.contains(':') {
            return Err(PathError::Forbidden(format!(
                "cannot {action} folder `{target_rel}`: contains unsupported entry name `{child_rel}`"
            )));
        }
        let meta = std::fs::symlink_metadata(&full_path).map_err(PathError::Io)?;
        if is_symlink_or_reparse(&meta) {
            return Err(PathError::Forbidden(format!(
                "cannot {action} folder `{target_rel}`: contains symlink `{child_rel}`"
            )));
        }
        if meta.is_dir() {
            verify_canonical_under_root(root, &full_path)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                OpenOptions::new()
                    .read(true)
                    .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
                    .open(&full_path)
                    .map_err(|e| map_nofollow_open_err(e, &child_rel, true))?;
            }
            subdirs.push((child_rel, full_path));
        } else if meta.is_file() {
            let is_editable = editable_file_kind(Path::new(&name)).is_some();
            if !is_editable && !is_os_clutter(&name) {
                return Err(PathError::Forbidden(format!(
                    "cannot {action} folder `{target_rel}`: contains `{child_rel}` (only `.dsnb`, `.ds`, and OS clutter files are allowed)"
                )));
            }
            direct_files.push(VerifiedFolderFile {
                rel_posix: child_rel,
                full_path,
                is_editable,
            });
        } else {
            return Err(PathError::Forbidden(format!(
                "cannot {action} folder `{target_rel}`: contains non-regular file `{child_rel}`"
            )));
        }
    }

    for (sub_rel, sub_full) in subdirs {
        verify_safe_folder_recursive(
            root,
            target_rel,
            &sub_rel,
            &sub_full,
            action,
            depth + 1,
            visited_entries,
            dirs_bottom_up,
        )?;
    }

    dirs_bottom_up.push(VerifiedDirStep {
        rel_posix: cur_rel.to_owned(),
        full_path: cur_full.to_path_buf(),
        files: direct_files,
    });
    Ok(())
}

/// Checks via `symlink_metadata` that `to` does not already exist and is not a symlink/reparse
/// point, returning `403` for symlinks and `409` for existing files or folders.
pub(crate) fn verify_dest_absent(to: &ResolvedPath) -> Result<(), PathError> {
    match std::fs::symlink_metadata(&to.full_path) {
        Ok(meta) if is_symlink_or_reparse(&meta) => Err(PathError::Forbidden(
            "workspace path must not be or traverse a symlink".into(),
        )),
        Ok(_) => Err(PathError::AlreadyExists(format!(
            "destination `{}` already exists",
            to.rel_posix
        ))),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(PathError::Io(e)),
    }
}

/// Checks via `symlink_metadata` that rename destination `to` does not already exist and is not a
/// symlink/reparse point. When `from` and `to` differ only in letter case and resolve to the same
/// on-disk entry on a case-insensitive filesystem (macOS APFS, Windows NTFS), returns a clearer
/// `409` message explaining the case-only limitation and suggesting an intermediate name.
pub(crate) fn verify_rename_dest_absent(
    from: &ResolvedPath,
    to: &ResolvedPath,
) -> Result<(), PathError> {
    match std::fs::symlink_metadata(&to.full_path) {
        Ok(meta) if is_symlink_or_reparse(&meta) => Err(PathError::Forbidden(
            "workspace path must not be or traverse a symlink".into(),
        )),
        Ok(_) => Err(existing_rename_dest_error(
            &from.full_path,
            &to.full_path,
            &from.rel_posix,
            &to.rel_posix,
        )),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(PathError::Io(e)),
    }
}

/// On-disk identity of a non-symlink filesystem entry (M4-37).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FileIdentity {
    /// Device ID (`st_dev` on Unix) or volume serial number (`dwVolumeSerialNumber` on Windows).
    volume: u64,
    /// Inode (`st_ino` on Unix) or 64-bit file index (`nFileIndexHigh`/`nFileIndexLow` on Windows).
    file_id: u64,
    /// `true` for directories or regular files with a single link (`nlink == 1`), so two distinct
    /// workspace paths resolving to this identity cannot be separate hard links and must be
    /// filesystem-equivalent spellings (case-folded names or macOS APFS NFC/NFD normalization).
    single_link_or_dir: bool,
}

fn is_case_only_same_identity(
    from_id: FileIdentity,
    to_id: FileIdentity,
    from_rel: &str,
    to_rel: &str,
) -> bool {
    if from_rel == to_rel {
        return false;
    }
    if from_id.volume != to_id.volume || from_id.file_id != to_id.file_id {
        return false;
    }
    if from_id.single_link_or_dir && to_id.single_link_or_dir {
        return true;
    }
    // Regular file with `nlink > 1`: require case-folding equality so two distinct hard links
    // (`a.dsnb` and `b.dsnb`) are not misclassified as a case-only rename while a case-only rename
    // of a file that happens to have another hard link elsewhere still gets the clearer error.
    from_rel.to_lowercase() == to_rel.to_lowercase()
}

#[cfg(unix)]
fn read_file_identities_nofollow(
    from_full: &Path,
    to_full: &Path,
) -> Option<(FileIdentity, FileIdentity)> {
    use std::os::unix::fs::MetadataExt;
    let from_meta = std::fs::symlink_metadata(from_full).ok()?;
    let to_meta = std::fs::symlink_metadata(to_full).ok()?;
    if is_symlink_or_reparse(&from_meta) || is_symlink_or_reparse(&to_meta) {
        return None;
    }
    Some((
        FileIdentity {
            volume: from_meta.dev(),
            file_id: from_meta.ino(),
            single_link_or_dir: from_meta.is_dir() || from_meta.nlink() == 1,
        },
        FileIdentity {
            volume: to_meta.dev(),
            file_id: to_meta.ino(),
            single_link_or_dir: to_meta.is_dir() || to_meta.nlink() == 1,
        },
    ))
}

#[cfg(windows)]
fn read_file_identities_nofollow(
    from_full: &Path,
    to_full: &Path,
) -> Option<(FileIdentity, FileIdentity)> {
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
        GetFileInformationByHandle,
    };

    let open_handle = |path: &Path| {
        OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
            .open(path)
            .ok()
    };
    // Keep both handles open concurrently so the OS cannot recycle a file index between queries.
    let from_file = open_handle(from_full)?;
    let to_file = open_handle(to_full)?;

    let query_info = |file: &File| -> Option<FileIdentity> {
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: `file.as_raw_handle()` is a valid open handle owned by `file` for the duration
        // of the `GetFileInformationByHandle` call, and `&raw mut info` points to a valid
        // `BY_HANDLE_FILE_INFORMATION` struct.
        #[expect(unsafe_code)]
        let ok = unsafe { GetFileInformationByHandle(file.as_raw_handle(), &raw mut info) };
        if ok == 0 || (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0) {
            return None;
        }
        let file_id = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
        if info.dwVolumeSerialNumber == 0 || file_id == 0 {
            return None;
        }
        let is_dir = info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0;
        Some(FileIdentity {
            volume: u64::from(info.dwVolumeSerialNumber),
            file_id,
            single_link_or_dir: is_dir || info.nNumberOfLinks == 1,
        })
    };

    let from_id = query_info(&from_file)?;
    let to_id = query_info(&to_file)?;
    drop((from_file, to_file));
    Some((from_id, to_id))
}

/// Returns whether `from` and `to` are different path spellings that resolve to the exact same
/// on-disk entry (by `(dev, ino)` on Unix or volume serial + file index on Windows), such as
/// case-only renames on macOS APFS, Windows NTFS, or Linux ext4 casefold (`+F`) directories, as
/// well as macOS APFS Unicode NFC/NFD normalization aliases, while returning `false` for two
/// distinct entries on case-sensitive volumes or distinct hard links (M4-35, M4-37).
pub(crate) fn is_case_only_same_entry(
    from_full: &Path,
    to_full: &Path,
    from_rel: &str,
    to_rel: &str,
) -> bool {
    if from_rel == to_rel {
        return false;
    }
    #[cfg(any(unix, windows))]
    {
        let Some((from_id, to_id)) = read_file_identities_nofollow(from_full, to_full) else {
            return false;
        };
        is_case_only_same_identity(from_id, to_id, from_rel, to_rel)
    }
    #[cfg(not(any(unix, windows)))]
    {
        if from_rel.to_lowercase() != to_rel.to_lowercase() {
            return false;
        }
        let Ok(from_canon) = std::fs::canonicalize(from_full) else {
            return false;
        };
        let Ok(to_canon) = std::fs::canonicalize(to_full) else {
            return false;
        };
        from_canon == to_canon
    }
}

/// Formats the user-facing error message when a case-only or Unicode-normalization-only rename
/// cannot run directly under atomic no-replace semantics on a case-insensitive or
/// normalization-insensitive filesystem.
pub(crate) fn format_case_only_rename_error(from_rel: &str, to_rel: &str) -> String {
    let from_path = Path::new(from_rel);
    let to_path = Path::new(to_rel);
    let from_parent = from_path.parent();
    let to_parent = to_path.parent();
    let from_leaf = from_path.file_name();
    let to_leaf = to_path.file_name();
    let is_pure_case_diff = from_rel.to_lowercase() == to_rel.to_lowercase();
    if !is_pure_case_diff {
        if from_parent != to_parent {
            if from_leaf == to_leaf {
                return format!(
                    "cannot rename `{from_rel}` to `{to_rel}` because both refer to the same path on this filesystem (a parent folder differs in letter case or Unicode normalization); rename the parent folder instead"
                );
            }
            return format!(
                "cannot rename `{from_rel}` to `{to_rel}` because both refer to the same path on this filesystem (a parent folder differs in letter case or Unicode normalization); rename the parent folder first, then rename the item via an intermediate name"
            );
        }
        return format!(
            "cannot rename `{from_rel}` to `{to_rel}` directly because both refer to the same path on this filesystem (only letter case or Unicode normalization differs); rename it to an intermediate name first, then rename to `{to_rel}`"
        );
    }
    if from_parent != to_parent {
        if from_leaf == to_leaf {
            return format!(
                "cannot rename `{from_rel}` to `{to_rel}` because both refer to the same path on a case-insensitive filesystem (only a parent folder's letter case differs); rename the parent folder instead"
            );
        }
        return format!(
            "cannot rename `{from_rel}` to `{to_rel}` because both refer to the same path on a case-insensitive filesystem (a parent folder's letter case differs); rename the parent folder first, then rename the item via an intermediate name"
        );
    }
    format!(
        "cannot change only the letter case of `{from_rel}` to `{to_rel}` directly on a case-insensitive filesystem; rename it to an intermediate name first, then rename to `{to_rel}`"
    )
}

fn existing_rename_dest_error(
    from_full: &Path,
    to_full: &Path,
    from_rel: &str,
    to_rel: &str,
) -> PathError {
    if is_case_only_same_entry(from_full, to_full, from_rel, to_rel) {
        return PathError::AlreadyExists(format_case_only_rename_error(from_rel, to_rel));
    }
    PathError::AlreadyExists(format!("destination `{to_rel}` already exists"))
}

/// Atomically renames `from` to `to` without ever overwriting an existing destination
/// (WEB_UI.md §4.1, M4-16):
/// - On Linux (`RENAME_NOREPLACE`) and macOS (`RENAME_EXCL`), uses `rustix::fs::renameat_with`
///   for both files and folders.
/// - On Windows, uses `MoveFileExW` without `MOVEFILE_REPLACE_EXISTING` for both files and
///   folders.
/// - Where the OS/filesystem reports that no-replace rename is unsupported (`EINVAL`/`ENOTSUP`/
///   `EOPNOTSUPP`/`ENOSYS`), **files** fall back to `hard_link` + `remove_file`; **folders** have
///   no safe fallback and return [`PathError::Unsupported`].
pub(crate) fn rename_no_replace(
    from: &ResolvedPath,
    to: &ResolvedPath,
    is_dir: bool,
) -> Result<(), PathError> {
    verify_rename_dest_absent(from, to)?;

    rename_no_replace_raw(
        &from.full_path,
        &to.full_path,
        is_dir,
        &from.rel_posix,
        &to.rel_posix,
    )
}

fn map_existing_dest_err(
    from_full: &Path,
    to_full: &Path,
    from_rel: &str,
    to_rel: &str,
) -> PathError {
    if std::fs::symlink_metadata(to_full).is_ok_and(|m| is_symlink_or_reparse(&m)) {
        return PathError::Forbidden("workspace path must not be or traverse a symlink".into());
    }
    existing_rename_dest_error(from_full, to_full, from_rel, to_rel)
}

fn rename_no_replace_raw(
    from_full: &Path,
    to_full: &Path,
    is_dir: bool,
    from_rel: &str,
    to_rel: &str,
) -> Result<(), PathError> {
    #[cfg(any(
        target_vendor = "apple",
        target_os = "linux",
        target_os = "android",
        target_os = "redox"
    ))]
    {
        use rustix::fs::{CWD, RenameFlags, renameat_with};
        use rustix::io::Errno;

        match renameat_with(CWD, from_full, CWD, to_full, RenameFlags::NOREPLACE) {
            Ok(()) => Ok(()),
            Err(Errno::EXIST) => Err(map_existing_dest_err(from_full, to_full, from_rel, to_rel)),
            Err(Errno::XDEV) => Err(PathError::Unsupported(format!(
                "cannot rename `{from_rel}` across different filesystems"
            ))),
            Err(errno) if is_noreplace_unsupported(errno) => {
                fallback_rename_no_replace(from_full, to_full, is_dir, from_rel, to_rel)
            }
            Err(errno) => Err(PathError::Io(io::Error::from(errno))),
        }
    }

    #[cfg(all(
        unix,
        not(any(
            target_vendor = "apple",
            target_os = "linux",
            target_os = "android",
            target_os = "redox"
        ))
    ))]
    {
        fallback_rename_no_replace(from_full, to_full, is_dir, from_rel, to_rel)
    }

    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::MoveFileExW;

        let _ = is_dir;
        let from_wide: Vec<u16> = from_full.as_os_str().encode_wide().chain(Some(0)).collect();
        let to_wide: Vec<u16> = to_full.as_os_str().encode_wide().chain(Some(0)).collect();

        // SAFETY: `MoveFileExW` reads two valid NUL-terminated UTF-16 pointers (`from_wide` and
        // `to_wide`) that stay alive for the duration of the call. Passing `dwFlags = 0` (without
        // `MOVEFILE_REPLACE_EXISTING`) guarantees atomic no-clobber semantics for both files and
        // folders on Windows (WEB_UI.md §4.1, AGENTS.md).
        #[expect(unsafe_code)]
        let ok = unsafe { MoveFileExW(from_wide.as_ptr(), to_wide.as_ptr(), 0) };
        if ok != 0 {
            return Ok(());
        }
        let err = io::Error::last_os_error();
        if err.kind() == io::ErrorKind::AlreadyExists {
            return Err(map_existing_dest_err(from_full, to_full, from_rel, to_rel));
        }
        // `ERROR_NOT_SAME_DEVICE` (17): cross-volume rename is unsupported, matching Unix `EXDEV`.
        if err.raw_os_error() == Some(17) {
            return Err(PathError::Unsupported(format!(
                "cannot rename `{from_rel}` across different filesystems"
            )));
        }
        Err(PathError::Io(err))
    }
}

#[cfg(any(
    target_vendor = "apple",
    target_os = "linux",
    target_os = "android",
    target_os = "redox"
))]
fn is_noreplace_unsupported(errno: rustix::io::Errno) -> bool {
    use rustix::io::Errno;
    errno == Errno::INVAL
        || errno == Errno::NOTSUP
        || errno == Errno::OPNOTSUPP
        || errno == Errno::NOSYS
}

/// Safe non-overwriting fallback for Unix filesystems that do not support `RENAME_NOREPLACE` /
/// `RENAME_EXCL` (`hard_link` + `remove_file` for files only; folders are refused because folders
/// cannot be hard-linked, WEB_UI.md §4.1).
#[cfg(unix)]
pub(crate) fn fallback_rename_no_replace(
    from_full: &Path,
    to_full: &Path,
    is_dir: bool,
    from_rel: &str,
    to_rel: &str,
) -> Result<(), PathError> {
    if is_dir {
        return Err(PathError::Unsupported(format!(
            "cannot rename folder `{from_rel}` safely: this filesystem does not support atomic no-replace rename"
        )));
    }
    match std::fs::hard_link(from_full, to_full) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
            return Err(map_existing_dest_err(from_full, to_full, from_rel, to_rel));
        }
        Err(e) if is_hard_link_unsupported_error(&e) => {
            return Err(PathError::Unsupported(format!(
                "cannot rename `{from_rel}` safely: this filesystem does not support atomic no-replace rename or hard links"
            )));
        }
        Err(e) => return Err(PathError::Io(e)),
    }
    std::fs::remove_file(from_full).map_err(PathError::Io)?;
    Ok(())
}

#[cfg(unix)]
fn is_hard_link_unsupported_error(err: &io::Error) -> bool {
    if err.kind() == io::ErrorKind::Unsupported {
        return true;
    }
    let Some(code) = err.raw_os_error() else {
        return false;
    };
    code == libc::ENOSYS
        || code == libc::EOPNOTSUPP
        || code == libc::ENOTSUP
        || code == libc::EXDEV
        || code == libc::EPERM
        || code == libc::EINVAL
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

    #[test]
    fn case_only_rename_error_explains_intermediate_name_and_distinguishes_distinct_files() {
        let msg = format_case_only_rename_error("sales.dsnb", "Sales.dsnb");
        assert!(msg.contains("letter case"), "{msg}");
        assert!(msg.contains("intermediate name"), "{msg}");
        assert!(msg.contains("`sales.dsnb`"), "{msg}");
        assert!(msg.contains("`Sales.dsnb`"), "{msg}");

        // When only a parent folder's letter case differs, advise renaming the parent folder
        // instead of suggesting an intermediate file name that would still land in the same dir.
        let parent_msg = format_case_only_rename_error("reports/sales.dsnb", "Reports/sales.dsnb");
        assert!(parent_msg.contains("parent folder"), "{parent_msg}");
        assert!(!parent_msg.contains("intermediate name"), "{parent_msg}");

        // When both a parent folder's letter case and the leaf name's letter case differ, still
        // advise renaming the parent folder first (an intermediate file name alone cannot change
        // the parent folder's case).
        let both_msg = format_case_only_rename_error("reports/q1.ds", "Reports/Q1.ds");
        assert!(both_msg.contains("parent folder"), "{both_msg}");
        assert!(both_msg.contains("`reports/q1.ds`"), "{both_msg}");
        assert!(both_msg.contains("`Reports/Q1.ds`"), "{both_msg}");

        let dir = tempfile::tempdir().unwrap();
        let root = crate::strip_verbatim(&std::fs::canonicalize(dir.path()).unwrap());

        std::fs::write(root.join("sales.dsnb"), "# sales\n").unwrap();
        std::fs::create_dir(root.join("reports")).unwrap();
        std::fs::write(root.join("reports/q1.ds"), "print 1\n").unwrap();
        let from = parse_workspace_path(&root, "sales.dsnb", false).unwrap();
        let to_case_only = parse_workspace_path(&root, "Sales.dsnb", false).unwrap();
        let from_nested = parse_workspace_path(&root, "reports/q1.ds", false).unwrap();
        let to_nested_both = parse_workspace_path(&root, "Reports/Q1.ds", false).unwrap();

        // Identical path string is never classified as a case-only rename.
        assert!(!is_case_only_same_entry(
            &from.full_path,
            &from.full_path,
            &from.rel_posix,
            &from.rel_posix
        ));

        // Detect whether this tempdir's filesystem is case-insensitive.
        let is_case_insensitive = std::fs::symlink_metadata(root.join("Sales.dsnb")).is_ok();
        if is_case_insensitive {
            assert!(is_case_only_same_entry(
                &from.full_path,
                &to_case_only.full_path,
                &from.rel_posix,
                &to_case_only.rel_posix,
            ));
            let err = verify_rename_dest_absent(&from, &to_case_only).unwrap_err();
            match err {
                PathError::AlreadyExists(text) => {
                    assert!(text.contains("intermediate name"), "{text}");
                    assert!(text.contains("case-insensitive"), "{text}");
                }
                other => panic!("expected AlreadyExists, got {other:?}"),
            }

            let nested_err = verify_rename_dest_absent(&from_nested, &to_nested_both).unwrap_err();
            match nested_err {
                PathError::AlreadyExists(text) => {
                    assert!(text.contains("parent folder"), "{text}");
                    assert!(text.contains("case-insensitive"), "{text}");
                }
                other => panic!("expected AlreadyExists, got {other:?}"),
            }
        } else {
            // Case-sensitive volume: `Sales.dsnb` does not exist yet -> absent is Ok.
            verify_rename_dest_absent(&from, &to_case_only).unwrap();
            // If a distinct `Sales.dsnb` file exists, it is NOT a case-only alias of `sales.dsnb`
            // and must still report the generic destination-already-exists conflict.
            std::fs::write(root.join("Sales.dsnb"), "# distinct\n").unwrap();
            assert!(!is_case_only_same_entry(
                &from.full_path,
                &to_case_only.full_path,
                &from.rel_posix,
                &to_case_only.rel_posix,
            ));
            let err = verify_rename_dest_absent(&from, &to_case_only).unwrap_err();
            match err {
                PathError::AlreadyExists(text) => {
                    assert_eq!(text, "destination `Sales.dsnb` already exists");
                }
                other => panic!("expected AlreadyExists, got {other:?}"),
            }
        }
    }

    #[test]
    fn file_identity_case_only_check_handles_hard_links_symlinks_dirs_and_unicode_normalization() {
        // 1. Pure file-identity rules (deterministic across all platforms/filesystems, including
        //    Linux ext4 casefold `+F` and macOS APFS NFC/NFD normalization).
        let single_a = FileIdentity {
            volume: 1,
            file_id: 100,
            single_link_or_dir: true,
        };
        let single_b = FileIdentity {
            volume: 1,
            file_id: 200,
            single_link_or_dir: true,
        };
        let other_vol = FileIdentity {
            volume: 2,
            file_id: 100,
            single_link_or_dir: true,
        };
        let hard_linked = FileIdentity {
            volume: 1,
            file_id: 100,
            single_link_or_dir: false,
        };

        // Same file identity, single link/dir: case-only and NFC/NFD aliases both match.
        assert!(is_case_only_same_identity(
            single_a,
            single_a,
            "sales.dsnb",
            "Sales.dsnb"
        ));
        assert!(is_case_only_same_identity(
            single_a,
            single_a,
            "caf\u{00e9}.dsnb",
            "cafe\u{0301}.dsnb"
        ));
        assert!(is_case_only_same_identity(
            single_a,
            single_a,
            "reports/caf\u{00e9}.dsnb",
            "Reports/cafe\u{0301}.dsnb"
        ));
        // Identical path string is never a case-only rename.
        assert!(!is_case_only_same_identity(
            single_a,
            single_a,
            "sales.dsnb",
            "sales.dsnb"
        ));
        // Distinct file IDs or volumes are never the same entry even when names differ only in case.
        assert!(!is_case_only_same_identity(
            single_a,
            single_b,
            "sales.dsnb",
            "Sales.dsnb"
        ));
        assert!(!is_case_only_same_identity(
            single_a,
            other_vol,
            "sales.dsnb",
            "Sales.dsnb"
        ));
        // Hard-linked regular files (`nlink > 1`): distinct names are NOT case-only aliases, while
        // a case-only rename of a file that happens to have another hard link elsewhere still is.
        assert!(!is_case_only_same_identity(
            hard_linked,
            hard_linked,
            "a.dsnb",
            "b.dsnb"
        ));
        // Even if a concurrent hard link appears between the two metadata queries (`from` had
        // `nlink == 1` and `to` saw `nlink == 2`), distinct names must still return `false`.
        assert!(!is_case_only_same_identity(
            single_a,
            hard_linked,
            "a.dsnb",
            "b.dsnb"
        ));
        assert!(is_case_only_same_identity(
            hard_linked,
            hard_linked,
            "sales.dsnb",
            "Sales.dsnb"
        ));

        // Unicode normalization formatting (NFC vs NFD) mentions Unicode normalization and an
        // intermediate name (or parent folder when a parent differs).
        let nfc_msg = format_case_only_rename_error("caf\u{00e9}.dsnb", "cafe\u{0301}.dsnb");
        assert!(nfc_msg.contains("Unicode normalization"), "{nfc_msg}");
        assert!(nfc_msg.contains("intermediate name"), "{nfc_msg}");
        let nfc_parent_msg =
            format_case_only_rename_error("caf\u{00e9}/q1.ds", "cafe\u{0301}/q1.ds");
        assert!(
            nfc_parent_msg.contains("Unicode normalization")
                && nfc_parent_msg.contains("parent folder")
                && !nfc_parent_msg.contains("intermediate name"),
            "{nfc_parent_msg}"
        );

        // 2. Real filesystem checks.
        let dir = tempfile::tempdir().unwrap();
        let root = crate::strip_verbatim(&std::fs::canonicalize(dir.path()).unwrap());

        // Two distinct hard links with different names must return `false` and the generic
        // destination-already-exists conflict.
        std::fs::write(root.join("alpha.dsnb"), "# alpha\n").unwrap();
        std::fs::hard_link(root.join("alpha.dsnb"), root.join("beta.dsnb")).unwrap();
        let alpha = parse_workspace_path(&root, "alpha.dsnb", false).unwrap();
        let beta = parse_workspace_path(&root, "beta.dsnb", false).unwrap();
        assert!(!is_case_only_same_entry(
            &alpha.full_path,
            &beta.full_path,
            &alpha.rel_posix,
            &beta.rel_posix,
        ));
        match verify_rename_dest_absent(&alpha, &beta).unwrap_err() {
            PathError::AlreadyExists(msg) => {
                assert_eq!(msg, "destination `beta.dsnb` already exists");
            }
            other => panic!("expected AlreadyExists, got {other:?}"),
        }

        // Case-insensitive filesystem checks for directories (`nlink >= 2`) and hard-linked files.
        let is_case_insensitive = std::fs::symlink_metadata(root.join("Alpha.dsnb")).is_ok();
        if is_case_insensitive {
            let alpha_upper = parse_workspace_path(&root, "Alpha.dsnb", false).unwrap();
            assert!(is_case_only_same_entry(
                &alpha.full_path,
                &alpha_upper.full_path,
                &alpha.rel_posix,
                &alpha_upper.rel_posix,
            ));

            std::fs::create_dir(root.join("reports")).unwrap();
            let reports_from = parse_workspace_path(&root, "reports", false).unwrap();
            let reports_to = parse_workspace_path(&root, "Reports", false).unwrap();
            assert!(is_case_only_same_entry(
                &reports_from.full_path,
                &reports_to.full_path,
                &reports_from.rel_posix,
                &reports_to.rel_posix,
            ));
        }

        // Symlinks are never treated as the same on-disk entry (`read_file_identities_nofollow`).
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.join("alpha.dsnb"), root.join("link.dsnb")).unwrap();
            let link = parse_workspace_path(&root, "link.dsnb", false).unwrap();
            assert!(!is_case_only_same_entry(
                &alpha.full_path,
                &link.full_path,
                &alpha.rel_posix,
                &link.rel_posix,
            ));
        }

        // Unicode NFC vs NFD normalization check (probed at runtime for macOS APFS vs Linux ext4).
        let nfc_name = "caf\u{00e9}.dsnb";
        let nfd_name = "cafe\u{0301}.dsnb";
        std::fs::write(root.join(nfc_name), "# cafe\n").unwrap();
        let nfc = parse_workspace_path(&root, nfc_name, false).unwrap();
        let nfd = parse_workspace_path(&root, nfd_name, false).unwrap();
        let is_norm_insensitive = std::fs::symlink_metadata(&nfd.full_path).is_ok();
        if is_norm_insensitive {
            assert!(is_case_only_same_entry(
                &nfc.full_path,
                &nfd.full_path,
                &nfc.rel_posix,
                &nfd.rel_posix,
            ));
            match verify_rename_dest_absent(&nfc, &nfd).unwrap_err() {
                PathError::AlreadyExists(msg) => {
                    assert!(msg.contains("intermediate name"), "{msg}");
                }
                other => panic!("expected AlreadyExists, got {other:?}"),
            }
        } else {
            // Normalization-sensitive volume: distinct NFC and NFD files are distinct entries.
            std::fs::write(&nfd.full_path, "# cafe nfd\n").unwrap();
            assert!(!is_case_only_same_entry(
                &nfc.full_path,
                &nfd.full_path,
                &nfc.rel_posix,
                &nfd.rel_posix,
            ));
            match verify_rename_dest_absent(&nfc, &nfd).unwrap_err() {
                PathError::AlreadyExists(msg) => {
                    assert_eq!(msg, format!("destination `{nfd_name}` already exists"));
                }
                other => panic!("expected AlreadyExists, got {other:?}"),
            }
        }
    }

    #[test]
    fn verify_safe_folder_recursive_enforces_max_depth_and_max_entries() {
        let dir = tempfile::tempdir().unwrap();
        let root = crate::strip_verbatim(&std::fs::canonicalize(dir.path()).unwrap());

        // 1. Nesting depth cap (`MAX_FOLDER_WALK_DEPTH` = 64).
        // Use 1-char folder names so the full path stays well under Windows' 260-char MAX_PATH.
        let mut deep_exact = root.join("d");
        for _ in 0..MAX_FOLDER_WALK_DEPTH {
            deep_exact.push("a");
        }
        std::fs::create_dir_all(&deep_exact).unwrap();
        std::fs::write(deep_exact.join("ok.ds"), "let x = 1;\n").unwrap();

        let exact_resolved = parse_workspace_path(&root, "d", false).unwrap();
        // Depth 0..=64 (64 nested levels inside `d`) succeeds.
        verify_safe_folder_tree(&root, &exact_resolved, "delete")
            .expect("depth == MAX_FOLDER_WALK_DEPTH should succeed");

        // Adding one more level reaches depth 65 > MAX_FOLDER_WALK_DEPTH -> 403 Forbidden.
        let too_deep = deep_exact.join("a");
        std::fs::create_dir(&too_deep).unwrap();
        let depth_err = verify_safe_folder_tree(&root, &exact_resolved, "delete").unwrap_err();
        match &depth_err {
            PathError::Forbidden(msg) => {
                assert!(
                    msg.contains(&format!("maximum depth ({MAX_FOLDER_WALK_DEPTH})")),
                    "unexpected depth error: {msg}"
                );
            }
            other => panic!("expected Forbidden for max depth, got {other:?}"),
        }
        assert_eq!(depth_err.into_response().status(), StatusCode::FORBIDDEN);

        // 2. Entry count cap (`MAX_FOLDER_WALK_ENTRIES` = 10,000).
        let counted_dir = root.join("counted");
        std::fs::create_dir(&counted_dir).unwrap();
        std::fs::write(counted_dir.join("one.ds"), "let a = 1;\n").unwrap();

        // Visiting the 10,000th entry is allowed.
        let mut visited_at_cap = MAX_FOLDER_WALK_ENTRIES - 1;
        let mut steps = Vec::new();
        verify_safe_folder_recursive(
            &root,
            "counted",
            "counted",
            &counted_dir,
            "delete",
            0,
            &mut visited_at_cap,
            &mut steps,
        )
        .expect("visited_entries == MAX_FOLDER_WALK_ENTRIES should succeed");
        assert_eq!(visited_at_cap, MAX_FOLDER_WALK_ENTRIES);

        // Visiting the 10,001st entry fails with 403 Forbidden.
        let mut visited_over_cap = MAX_FOLDER_WALK_ENTRIES;
        let mut steps_over = Vec::new();
        let entries_err = verify_safe_folder_recursive(
            &root,
            "counted",
            "counted",
            &counted_dir,
            "delete",
            0,
            &mut visited_over_cap,
            &mut steps_over,
        )
        .unwrap_err();
        match &entries_err {
            PathError::Forbidden(msg) => {
                assert!(
                    msg.contains(&format!("maximum entry count ({MAX_FOLDER_WALK_ENTRIES})")),
                    "unexpected entry-count error: {msg}"
                );
            }
            other => panic!("expected Forbidden for max entries, got {other:?}"),
        }
        assert_eq!(entries_err.into_response().status(), StatusCode::FORBIDDEN);
    }

    #[cfg(windows)]
    fn create_ntfs_junction(link: &Path, target: &Path) {
        let link_str = crate::strip_verbatim(link);
        let target_str = crate::strip_verbatim(target);
        let output = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link_str)
            .arg(&target_str)
            .output()
            .expect("invoke cmd /C mklink /J");
        assert!(
            output.status.success(),
            "mklink /J failed: stdout={} stderr={}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_ads_ntfs_junction_and_unsafe_ffi_branches() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().join("workspace");
        let outside = dir.path().join("outside_target");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let root = crate::strip_verbatim(&std::fs::canonicalize(&workspace).unwrap());
        std::fs::write(outside.join("secret.ds"), "let secret = 1;\n").unwrap();

        std::fs::create_dir_all(root.join("data")).unwrap();
        std::fs::create_dir_all(root.join("real_dir")).unwrap();
        std::fs::write(root.join("data/orders.csv"), "a\n1\n").unwrap();
        std::fs::write(root.join("real_dir/note.ds"), "let x = 1;\n").unwrap();

        // 1. NTFS Alternate Data Stream (`:`) rejection on path parsers -> Forbidden (403).
        for bad in [
            "data/orders.csv:evil.ds",
            "notes.dsnb:stream",
            "dir:alt/file.ds",
        ] {
            let err = parse_workspace_path(&root, bad, false).unwrap_err();
            assert!(
                matches!(err, PathError::Forbidden(ref msg) if msg.contains(':')),
                "{bad}: {err:?}"
            );
            assert_eq!(err.into_response().status(), StatusCode::FORBIDDEN);

            let acc_err = parse_accessible_file_path(&root, bad).unwrap_err();
            assert!(
                matches!(acc_err, PathError::Forbidden(ref msg) if msg.contains(':')),
                "accessible {bad}: {acc_err:?}"
            );

            let cre_err = parse_creatable_file_path(&root, bad).unwrap_err();
            assert!(
                matches!(cre_err, PathError::Forbidden(ref msg) if msg.contains(':')),
                "creatable {bad}: {cre_err:?}"
            );
        }

        // 2. NTFS directory junctions (`mklink /J`) set `FILE_ATTRIBUTE_REPARSE_POINT` and are
        //    detected by `is_symlink_or_reparse` and blocked across path_guard helpers.
        let outside_junction = root.join("junc_outside");
        create_ntfs_junction(&outside_junction, &outside);
        let in_root_junction = root.join("junc_inside");
        create_ntfs_junction(&in_root_junction, &root.join("real_dir"));

        let real_meta = std::fs::symlink_metadata(root.join("real_dir")).unwrap();
        assert!(!is_symlink_or_reparse(&real_meta));
        let junc_meta = std::fs::symlink_metadata(&outside_junction).unwrap();
        assert!(
            is_symlink_or_reparse(&junc_meta),
            "NTFS junction must be detected by is_symlink_or_reparse"
        );
        let in_junc_meta = std::fs::symlink_metadata(&in_root_junction).unwrap();
        assert!(is_symlink_or_reparse(&in_junc_meta));

        for junc_name in ["junc_outside", "junc_inside"] {
            let resolved_dir = parse_workspace_path(&root, junc_name, true).unwrap();
            assert!(matches!(
                verify_existing_dir(&root, &resolved_dir),
                Err(PathError::Forbidden(_))
            ));

            let resolved_child =
                parse_workspace_path(&root, &format!("{junc_name}/secret.ds"), false).unwrap();
            assert!(matches!(
                verify_parent_dirs_exist(&root, &resolved_child),
                Err(PathError::Forbidden(_))
            ));
            assert!(matches!(
                open_existing_file_nofollow(&root, &resolved_child),
                Err(PathError::Forbidden(_))
            ));
            assert!(matches!(
                resolve_notebook_base_dir(&root, Some(&format!("{junc_name}/nb.dsnb"))),
                Err(PathError::Forbidden(_))
            ));
        }

        // Safe folder verification refuses a folder containing an NTFS junction.
        std::fs::create_dir_all(root.join("holder")).unwrap();
        let holder_sub_junc = root.join("holder").join("sub_junc");
        create_ntfs_junction(&holder_sub_junc, &root.join("real_dir"));
        let holder = parse_workspace_path(&root, "holder", false).unwrap();
        assert!(matches!(
            verify_safe_folder_tree(&root, &holder, "delete"),
            Err(PathError::Forbidden(_))
        ));

        // 3. `GetFileInformationByHandle` branches in `read_file_identities_nofollow` /
        //    `is_case_only_same_entry`:
        //    - reparse-point junction returns `None` / `false` (never treated as same entry),
        //    - missing path returns `None`,
        //    - device handle (`\\.\NUL`) makes `GetFileInformationByHandle` fail (`ok == 0`) -> `None`.
        assert!(read_file_identities_nofollow(&root.join("real_dir"), &in_root_junction).is_none());
        assert!(!is_case_only_same_entry(
            &root.join("real_dir"),
            &in_root_junction,
            "real_dir",
            "junc_inside",
        ));
        assert!(!is_case_only_same_entry(
            &in_root_junction,
            &root.join("JUNC_INSIDE"),
            "junc_inside",
            "JUNC_INSIDE",
        ));
        assert!(
            read_file_identities_nofollow(&root.join("real_dir"), &root.join("missing.ds"))
                .is_none()
        );
        assert!(
            read_file_identities_nofollow(Path::new(r"\\.\NUL"), &root.join("real_dir/note.ds"))
                .is_none()
        );

        // 4. `MoveFileExW` branches in `rename_no_replace` / `rename_no_replace_raw`:
        //    - file and folder renames succeed,
        //    - existing regular destination via `rename_no_replace_raw` hits `ERROR_ALREADY_EXISTS`,
        //    - case-only rename via `rename_no_replace` returns the case-insensitive conflict message,
        //    - reparse-point junction destination is refused as `Forbidden`,
        //    - missing source returns `PathError::Io(NotFound)`.
        std::fs::write(root.join("mv_src.ds"), "let mv = 1;\n").unwrap();
        let src_p = parse_workspace_path(&root, "mv_src.ds", false).unwrap();
        let dst_p = parse_workspace_path(&root, "mv_dst.ds", false).unwrap();
        rename_no_replace(&src_p, &dst_p, false).unwrap();
        assert!(!src_p.full_path.exists());
        assert!(dst_p.full_path.exists());

        std::fs::create_dir(root.join("mv_dir_a")).unwrap();
        let dir_a = parse_workspace_path(&root, "mv_dir_a", false).unwrap();
        let dir_b = parse_workspace_path(&root, "mv_dir_b", false).unwrap();
        rename_no_replace(&dir_a, &dir_b, true).unwrap();
        assert!(!dir_a.full_path.exists());
        assert!(dir_b.full_path.is_dir());

        // Existing regular destination via raw `MoveFileExW` -> AlreadyExists.
        std::fs::write(root.join("mv_other.ds"), "let other = 2;\n").unwrap();
        let other_p = parse_workspace_path(&root, "mv_other.ds", false).unwrap();
        let exists_err = rename_no_replace_raw(
            &dst_p.full_path,
            &other_p.full_path,
            false,
            &dst_p.rel_posix,
            &other_p.rel_posix,
        )
        .unwrap_err();
        assert!(
            matches!(exists_err, PathError::AlreadyExists(_)),
            "{exists_err:?}"
        );

        // Case-only collision via `rename_no_replace` -> AlreadyExists with case-insensitive message.
        let dst_upper = parse_workspace_path(&root, "MV_DST.ds", false).unwrap();
        let case_err = rename_no_replace(&dst_p, &dst_upper, false).unwrap_err();
        match case_err {
            PathError::AlreadyExists(msg) => {
                assert!(msg.contains("intermediate name"), "{msg}");
            }
            other => panic!("expected case-only AlreadyExists, got {other:?}"),
        }

        // Destination is an NTFS junction -> Forbidden (reparse point) via both
        // `verify_rename_dest_absent` and `map_existing_dest_err`.
        let junc_p = parse_workspace_path(&root, "junc_inside", false).unwrap();
        assert!(matches!(
            verify_rename_dest_absent(&dir_b, &junc_p),
            Err(PathError::Forbidden(_))
        ));
        assert!(matches!(
            map_existing_dest_err(
                &dir_b.full_path,
                &in_root_junction,
                &dir_b.rel_posix,
                "junc_inside",
            ),
            PathError::Forbidden(_)
        ));
        // Raw `MoveFileExW` onto an existing junction must fail (never clobber or replace it).
        let raw_junc_err = rename_no_replace_raw(
            &dir_b.full_path,
            &in_root_junction,
            true,
            &dir_b.rel_posix,
            "junc_inside",
        )
        .unwrap_err();
        assert!(
            matches!(raw_junc_err, PathError::Forbidden(_) | PathError::Io(_)),
            "{raw_junc_err:?}"
        );
        assert!(dir_b.full_path.is_dir());

        // Missing source via raw `MoveFileExW` -> PathError::Io(NotFound).
        let missing_err = rename_no_replace_raw(
            &root.join("no_such_src.ds"),
            &root.join("no_such_dst.ds"),
            false,
            "no_such_src.ds",
            "no_such_dst.ds",
        )
        .unwrap_err();
        match missing_err {
            PathError::Io(io_err) => assert_eq!(io_err.kind(), io::ErrorKind::NotFound),
            other => panic!("expected PathError::Io(NotFound), got {other:?}"),
        }

        // Clean up junctions before tempdir drop so recursive removal never trips on reparse points.
        let _ = std::fs::remove_dir(&outside_junction);
        let _ = std::fs::remove_dir(&in_root_junction);
        let _ = std::fs::remove_dir(&holder_sub_junc);
    }
}
