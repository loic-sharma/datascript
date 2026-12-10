//! Workspace files API (`GET /api/files`, `GET/POST/PUT/PATCH/DELETE /api/file`, `POST /api/dir`)
//! (WEB_UI.md §2, §4.1, §6; M4-20, M4-25, M4-16).
//!
//! - Lists directories under the workspace root (hiding dotfiles and clutter by default),
//!   classifying `.dsnb`, `.ds`, and data files by extension and probing other regular files over
//!   their first 8 KiB for valid UTF-8 without NUL bytes (`text`, `markdown`, or `other`).
//! - Reads `.dsnb` notebooks as parsed `{ kind, text }` cells + optional frontmatter via M4-13
//!   (`datascript_compiler::notebook`), or `.ds` scripts and non-data UTF-8 text/Markdown files as
//!   UTF-8 text, plus an opaque `version` token (etag from mtime + SHA-256 content hash).
//! - Creates `.dsnb`/`.ds` files atomically with `O_CREAT|O_EXCL` (`OpenOptions::create_new`) and
//!   creates folders atomically via `POST /api/dir`.
//! - Saves existing `.dsnb`, `.ds`, and non-hidden UTF-8 text/Markdown files under a per-path
//!   `tokio::sync::Mutex` with required `expectedVersion` (`428` without it), idempotent `200`
//!   when disk already matches the request, `409` on real external edits, lossless `.dsnb` content
//!   diff via `datascript_compiler::notebook::serialize_with_base`, dominant line-ending and
//!   leading UTF-8 BOM preservation on text/Markdown/script saves, atomic temp-file + `sync_all` +
//!   permission-preserving rename, and last-written version tracking so M4-10's file watcher can
//!   suppress the server's own saves.
//! - Safely renames (`PATCH /api/file`, atomic no-clobber) and deletes (`DELETE /api/file`,
//!   two-phase verify-then-delete bottom-up) `.dsnb`/`.ds` files and safe folders (containing only
//!   `.dsnb`/`.ds`, nested safe subfolders, and OS clutter), never touching data files or symlinks,
//!   and recording its own mutations so the watcher never broadcasts them as external changes.

use std::borrow::Cow;
use std::collections::{BTreeSet, HashMap};
use std::fs::{File, Metadata};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant, UNIX_EPOCH};

use axum::Json;
use axum::extract::rejection::QueryRejection;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use datascript_compiler::notebook::{self, Cell};
use serde::{Deserialize, Deserializer, Serialize};
use sha2::{Digest, Sha256};

use crate::AppState;
use crate::api::{ApiError, ApiJson, DocumentJson};
use crate::path_guard::{
    self, DataScriptFileKind, FileEntryKind, PathError, ReadOnlyReason, VerifiedFolderTree,
    WorkspaceFileKind, classify_entry_kind, classify_entry_kind_by_name, create_new_dir_nofollow,
    create_new_file_nofollow, editable_file_kind, is_dataless_file, is_hidden_or_clutter,
    is_symlink_open_error, is_symlink_or_reparse, open_entry_file_nofollow,
    open_existing_file_nofollow, parse_accessible_file_path, parse_creatable_file_path,
    parse_workspace_path, read_only_file_reason, read_only_path_reason, read_text_check_prefix,
    rename_no_replace, resolve_canonical_existing_path, verify_dest_absent, verify_existing_dir,
    verify_leaf_is_regular_file, verify_parent_dirs_exist, verify_rename_dest_absent,
    verify_safe_folder_tree,
};
use crate::watcher::{
    BroadcastWorkspaceEvent, FileChangeKind, WorkspaceFileChange, extract_client_id,
};

const UTF8_BOM: &str = "\u{FEFF}";

/// Maximum number of unclassified regular files probed (8 KiB prefix read) per `GET /api/files`
/// request (D-071). Directories, `.dsnb`/`.ds` files, supported data files, and macOS dataless
/// placeholders do not consume this budget. Entries are sorted deterministically before probing,
/// with visible files probed before hidden files so toggling `includeHidden=true` never changes
/// visible file classifications; any unclassified regular file past this cap is classified as
/// [`FileEntryKind::Other`] without opening it.
pub(crate) const MAX_TEXT_PROBES_PER_LISTING: usize = 1_000;

/// Unclassified file count above which `GET /api/files` fans 8 KiB prefix probes out across
/// [`MAX_CONCURRENT_LISTING_PROBES`] blocking tasks instead of probing inline on one thread.
const INLINE_LISTING_PROBE_THRESHOLD: usize = 32;

/// Maximum number of concurrent blocking tasks used to probe unclassified files in one
/// `GET /api/files` request.
const MAX_CONCURRENT_LISTING_PROBES: usize = 8;

fn is_false(b: &bool) -> bool {
    !*b
}

/// Maximum editable file size read or written by `/api/file` (16 MiB, covering `.dsnb`, `.ds`,
/// and text/Markdown files). Larger files are rejected with `413 Payload Too Large` so a huge file
/// cannot exhaust server memory.
pub const MAX_EDITABLE_FILE_BYTES: u64 = 16 * 1024 * 1024;

/// One entry in a workspace directory listing (`GET /api/files`) or file creation response
/// (`POST /api/file`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    /// File or directory basename (e.g. `"sales.dsnb"`, `"notebooks"`).
    pub name: String,
    /// Normalized workspace-relative POSIX path (e.g. `"notebooks/sales.dsnb"`).
    pub path: String,
    /// Visual/semantic classification of this entry.
    pub kind: FileEntryKind,
    /// File size in bytes (present for files, omitted for directories).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    /// Whether this entry is hidden or default workspace clutter (e.g. `.git`, `node_modules`).
    pub is_hidden: bool,
    /// Initial version token returned on `POST /api/file` (omitted on `GET /api/files`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// Set to `false` when `GET /api/files` classified an unclassified regular file as `other`
    /// without probing its bytes (macOS `SF_DATALESS` cloud placeholder, beyond
    /// `MAX_TEXT_PROBES_PER_LISTING`, or a probe I/O error, D-071); omitted otherwise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub probed: Option<bool>,
}

/// Response body for `GET /api/files?dir=&includeHidden=`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileListResponse {
    /// Normalized workspace-relative POSIX path of the listed directory (`""` for workspace root).
    pub dir: String,
    /// Sorted entries directly inside `dir` (directories first, then files; symlinks omitted).
    pub entries: Vec<FileEntry>,
}

/// Response body for `GET /api/file?path=`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDocument {
    /// Normalized workspace-relative POSIX path (e.g. `"notebooks/sales.dsnb"`).
    pub path: String,
    /// Document kind: `.dsnb` notebook, `.ds` script, plain UTF-8 text, or UTF-8 Markdown.
    pub kind: WorkspaceFileKind,
    /// Opaque version token (etag from mtime + raw content hash) to send as `expectedVersion` on
    /// save.
    pub version: String,
    /// Parsed normalized cells in document order (present for `.dsnb` notebooks).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cells: Option<Vec<Cell>>,
    /// Verbatim YAML frontmatter block when present on a `.dsnb` notebook.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frontmatter: Option<String>,
    /// UTF-8 text (present for `.ds` scripts, plain text files, and Markdown files; any leading
    /// UTF-8 BOM is stripped on `text` and `markdown` files and preserved on save).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// Set to `true` when `PUT /api/file` refuses saves to this path (for example, a text or
    /// Markdown file under a hidden path such as `.env` or `.git/config`, or a Unix executable
    /// file); omitted when `false`.
    #[serde(default, skip_serializing_if = "is_false")]
    pub read_only: bool,
    /// Why `PUT /api/file` refuses saves (`"hiddenPath"` or `"executable"`); omitted when
    /// writable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_only_reason: Option<ReadOnlyReason>,
}

/// Request body for `POST /api/file`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateFileRequest {
    /// Workspace-relative path of the new `.dsnb` or `.ds` file.
    pub path: String,
    /// Optional initial cells for a `.dsnb` file.
    #[serde(default)]
    pub cells: Option<Vec<Cell>>,
    /// Optional initial text for a `.ds` file.
    #[serde(default)]
    pub text: Option<String>,
}

/// Request body for `PUT /api/file`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteFileRequest {
    /// Workspace-relative path of the existing `.dsnb`, `.ds`, text, or Markdown file.
    pub path: String,
    /// Required version token from `GET /api/file` or the previous `PUT /api/file` (`428` if
    /// omitted or empty).
    #[serde(default)]
    pub expected_version: Option<String>,
    /// Updated notebook cells in document order (required for `.dsnb` files).
    #[serde(default)]
    pub cells: Option<Vec<Cell>>,
    /// Updated text content (required for `.ds`, text, and Markdown files).
    #[serde(default)]
    pub text: Option<String>,
}

/// Response body for `PUT /api/file`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteResult {
    /// Current version token of the file on disk after the save.
    pub version: String,
}

/// Request body for `POST /api/dir` (M4-16).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateDirRequest {
    /// Workspace-relative POSIX path of the new folder.
    pub path: String,
}

/// Request body for `PATCH /api/file` (M4-16).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameFileRequest {
    /// Existing workspace-relative POSIX path of the `.dsnb`/`.ds` file or safe folder.
    pub from: String,
    /// Destination workspace-relative POSIX path (must not already exist).
    pub to: String,
}

/// Response body for a completed `DELETE /api/file` (M4-16).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteResult {
    /// Workspace-relative POSIX paths removed from disk, in deletion order.
    pub deleted: Vec<String>,
}

/// Response body returned with `409 Conflict` when a two-phase folder delete (`DELETE /api/file`)
/// stops midway because a concurrent new file appeared or an entry changed before `rmdir`
/// (WEB_UI.md §4.1, M4-16).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PartialDeleteError {
    /// Human-readable one-line explanation matching [`ApiError`].
    pub error: String,
    /// Always `true` so clients can distinguish a partial delete from other `409` errors.
    pub partial: bool,
    /// Workspace-relative POSIX paths that were already unlinked or removed before stopping.
    pub deleted: Vec<String>,
    /// Workspace-relative POSIX paths still remaining on disk inside the target folder.
    pub remaining: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ListFilesQuery {
    #[serde(default)]
    dir: String,
    #[serde(
        default,
        alias = "include_hidden",
        deserialize_with = "deserialize_optional_bool"
    )]
    include_hidden: bool,
}

fn deserialize_optional_bool<'de, D>(deserializer: D) -> Result<bool, D::Error>
where
    D: Deserializer<'de>,
{
    let raw = Option::<String>::deserialize(deserializer)?;
    match raw.as_deref().map(str::trim) {
        None | Some("") | Some("false") | Some("FALSE") | Some("False") | Some("0") => Ok(false),
        Some("true") | Some("TRUE") | Some("True") | Some("1") => Ok(true),
        Some(other) => Err(serde::de::Error::custom(format!(
            "expected a boolean for `includeHidden`, got `{other}`"
        ))),
    }
}

#[derive(Debug, Deserialize)]
pub(crate) struct ReadFileQuery {
    #[serde(default)]
    path: String,
}

/// How long server-initiated directory creations, removals, and folder-move side effects stay
/// suppressed in the file watcher so bursts of OS events from `POST /api/dir`, `PATCH /api/file`,
/// and `DELETE /api/file` are never broadcast as external changes (WEB_UI.md §4.1, M4-16).
const OWN_CHANGE_SUPPRESSION_TTL: Duration = Duration::from_secs(3);

/// Saved suppression entries returned by [`WorkspaceFiles::record_created_paths`] /
/// [`WorkspaceFiles::record_removed_paths`] so a failed syscall restores any pre-existing
/// suppression state instead of erasing an earlier valid mutation's entry.
#[derive(Debug, Default)]
pub(crate) struct SavedSuppressionState {
    prev_created: Vec<(String, Option<Instant>)>,
    prev_removed: Vec<(String, Option<Instant>)>,
}

/// Per-path async locks and last-written / recent-mutation tracking shared across workspace file
/// handlers (and M4-10's file watcher).
///
/// # Lock order (deadlock-free)
///
/// 1. `tree_lock`: single-path file/dir mutations (`POST /api/file`, `PUT /api/file`,
///    `POST /api/dir`, single-file `PATCH`/`DELETE`) take a shared read lock; folder-level
///    `PATCH`/`DELETE` take an exclusive write lock so no concurrent file create/save can race
///    inside a folder being renamed or deleted.
/// 2. Per-path locks (`lock_for` / `lock_many`), always acquired in strict sorted key order.
///    The file watcher acquires only per-path locks (never `tree_lock`), so no cycle is possible.
#[derive(Debug, Default)]
pub(crate) struct WorkspaceFiles {
    /// Serializes whole-folder renames/deletes against single-file creates/saves inside the tree.
    tree_lock: Arc<tokio::sync::RwLock<()>>,
    /// Weak map of normalized lock key -> per-path async mutex.
    locks: Mutex<HashMap<String, Weak<tokio::sync::Mutex<()>>>>,
    /// Last `version` written by the server per normalized lock key, so M4-10's file watcher can
    /// suppress events caused by the server's own saves (WEB_UI.md §2).
    last_written: Mutex<HashMap<String, String>>,
    /// Server-initiated directory creations (or OS-clutter entries moved inside a renamed folder),
    /// suppressed from broadcasting `Created` while still present on disk.
    recent_created: Mutex<HashMap<String, Instant>>,
    /// Server-initiated deletions or rename source paths, suppressed from broadcasting `Removed`
    /// while missing from disk.
    recent_removed: Mutex<HashMap<String, Instant>>,
}

impl WorkspaceFiles {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// Acquires the shared workspace tree read lock (taken by single-path mutations).
    pub(crate) async fn read_tree_lock(&self) -> tokio::sync::OwnedRwLockReadGuard<()> {
        Arc::clone(&self.tree_lock).read_owned().await
    }

    /// Acquires the exclusive workspace tree write lock (taken by folder renames and deletes).
    pub(crate) async fn write_tree_lock(&self) -> tokio::sync::OwnedRwLockWriteGuard<()> {
        Arc::clone(&self.tree_lock).write_owned().await
    }

    /// Normalizes a POSIX relative path for per-path locking and watcher version lookup.
    ///
    /// Case-folds Unicode on macOS and Windows so concurrent requests differing only in letter case
    /// (`sales.dsnb` vs `Sales.dsnb`) serialize on the same mutex on case-insensitive volumes
    /// (harmless over-serialization on case-sensitive macOS volumes).
    fn key_for(rel_posix: &str) -> String {
        #[cfg(any(target_os = "macos", windows))]
        {
            rel_posix.to_lowercase()
        }
        #[cfg(not(any(target_os = "macos", windows)))]
        {
            rel_posix.to_owned()
        }
    }

    /// Returns the shared per-path `tokio::sync::Mutex` for normalized POSIX path `rel_posix`.
    pub(crate) fn lock_for(&self, rel_posix: &str) -> Arc<tokio::sync::Mutex<()>> {
        let key = Self::key_for(rel_posix);
        let mut guard = self.locks.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = guard.get(&key).and_then(Weak::upgrade) {
            return existing;
        }
        // Opportunistically prune expired entries so long-running sessions do not grow unbounded.
        if guard.len() >= 64 {
            guard.retain(|_, weak| weak.strong_count() > 0);
        }
        let mutex = Arc::new(tokio::sync::Mutex::new(()));
        guard.insert(key, Arc::downgrade(&mutex));
        mutex
    }

    /// Acquires per-path locks for every path in `paths` in deterministic sorted lock-key order
    /// (deduplicated) so multi-path operations (`PATCH`, folder `DELETE`) can never deadlock.
    pub(crate) async fn lock_many(
        &self,
        paths: impl IntoIterator<Item = String>,
    ) -> Vec<tokio::sync::OwnedMutexGuard<()>> {
        let mut keys: Vec<String> = paths.into_iter().map(|p| Self::key_for(&p)).collect();
        keys.sort();
        keys.dedup();

        let mutexes: Vec<Arc<tokio::sync::Mutex<()>>> = {
            let mut guard = self.locks.lock().unwrap_or_else(|e| e.into_inner());
            if guard.len() >= 64 {
                guard.retain(|_, weak| weak.strong_count() > 0);
            }
            keys.into_iter()
                .map(|key| {
                    if let Some(existing) = guard.get(&key).and_then(Weak::upgrade) {
                        existing
                    } else {
                        let mutex = Arc::new(tokio::sync::Mutex::new(()));
                        guard.insert(key, Arc::downgrade(&mutex));
                        mutex
                    }
                })
                .collect()
        };

        let mut guards = Vec::with_capacity(mutexes.len());
        for mutex in mutexes {
            guards.push(mutex.lock_owned().await);
        }
        guards
    }

    /// Records the `version` written by the server for normalized POSIX path `rel_posix`,
    /// returning the previously recorded version (if any) so failed renames can restore it.
    pub(crate) fn record_written(&self, rel_posix: &str, version: String) -> Option<String> {
        let key = Self::key_for(rel_posix);
        {
            let mut removed = self
                .recent_removed
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            removed.remove(&key);
        }
        let mut guard = self.last_written.lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(key, version)
    }

    /// Restores or removes the recorded version for `rel_posix` (used on rename rollback and by
    /// M4-16's `DELETE` / `PATCH` routes).
    pub(crate) fn restore_written(&self, rel_posix: &str, previous: Option<String>) {
        let mut guard = self.last_written.lock().unwrap_or_else(|e| e.into_inner());
        let key = Self::key_for(rel_posix);
        match previous {
            Some(prev) => {
                guard.insert(key, prev);
            }
            None => {
                guard.remove(&key);
            }
        }
    }

    /// Removes any recorded version for `rel_posix` (used by the file watcher on deletion and by
    /// M4-16 on file deletion/rename), returning the previous entry if any.
    pub(crate) fn remove_written(&self, rel_posix: &str) -> Option<String> {
        let mut guard = self.last_written.lock().unwrap_or_else(|e| e.into_inner());
        guard.remove(&Self::key_for(rel_posix))
    }

    /// Returns whether the server has recorded a last-written version for `rel_posix`.
    pub(crate) fn has_last_written(&self, rel_posix: &str) -> bool {
        let guard = self.last_written.lock().unwrap_or_else(|e| e.into_inner());
        guard.contains_key(&Self::key_for(rel_posix))
    }

    /// Returns whether `version` matches the last version written by the server for `rel_posix`
    /// (used by the file watcher to drop events caused by the server's own saves).
    pub(crate) fn is_last_written(&self, rel_posix: &str, version: &str) -> bool {
        let guard = self.last_written.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .get(&Self::key_for(rel_posix))
            .is_some_and(|v| v == version)
    }

    /// Records paths created or moved into place by the server (`POST /api/dir`, `PATCH /api/file`)
    /// so the file watcher suppresses their `Created` events while still present on disk.
    /// Returns the prior entries so failed mutations can restore them cleanly without erasing
    /// an earlier valid suppression entry.
    pub(crate) fn record_created_paths<'a>(
        &self,
        paths: impl IntoIterator<Item = &'a str>,
    ) -> SavedSuppressionState {
        let now = Instant::now();
        let keys: Vec<String> = paths.into_iter().map(Self::key_for).collect();
        let mut saved = SavedSuppressionState::default();
        if keys.is_empty() {
            return saved;
        }
        {
            let mut removed = self
                .recent_removed
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            for key in &keys {
                saved.prev_removed.push((key.clone(), removed.remove(key)));
            }
        }
        let mut created = self
            .recent_created
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if created.len() >= 64 {
            created.retain(|_, ts| now.saturating_duration_since(*ts) < OWN_CHANGE_SUPPRESSION_TTL);
        }
        for key in keys {
            let prev = created.insert(key.clone(), now);
            saved.prev_created.push((key, prev));
        }
        saved
    }

    /// Restores suppression maps from a [`SavedSuppressionState`] after a failed mutation.
    pub(crate) fn restore_suppression(&self, saved: SavedSuppressionState) {
        {
            let mut created = self
                .recent_created
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            for (key, prev) in saved.prev_created {
                match prev {
                    Some(ts) => {
                        created.insert(key, ts);
                    }
                    None => {
                        created.remove(&key);
                    }
                }
            }
        }
        {
            let mut removed = self
                .recent_removed
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            for (key, prev) in saved.prev_removed {
                match prev {
                    Some(ts) => {
                        removed.insert(key, ts);
                    }
                    None => {
                        removed.remove(&key);
                    }
                }
            }
        }
    }

    /// Clears recorded server-created suppression entries for `paths` (used when the watcher
    /// observes a path vanished externally).
    pub(crate) fn clear_created_paths<'a>(&self, paths: impl IntoIterator<Item = &'a str>) {
        let mut created = self
            .recent_created
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        for path in paths {
            created.remove(&Self::key_for(path));
        }
    }

    /// Returns whether `rel_posix` was recently created by the server within the suppression window.
    pub(crate) fn is_recently_created(&self, rel_posix: &str) -> bool {
        let key = Self::key_for(rel_posix);
        let now = Instant::now();
        let mut created = self
            .recent_created
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        match created.get(&key).copied() {
            Some(ts) if now.saturating_duration_since(ts) < OWN_CHANGE_SUPPRESSION_TTL => true,
            Some(_) => {
                created.remove(&key);
                false
            }
            None => false,
        }
    }

    /// Records paths deleted or moved away by the server (`DELETE /api/file`, `PATCH /api/file`)
    /// so the file watcher suppresses their `Removed` events while absent from disk.
    pub(crate) fn record_removed_paths<'a>(
        &self,
        paths: impl IntoIterator<Item = &'a str>,
    ) -> SavedSuppressionState {
        let now = Instant::now();
        let keys: Vec<String> = paths.into_iter().map(Self::key_for).collect();
        let mut saved = SavedSuppressionState::default();
        if keys.is_empty() {
            return saved;
        }
        {
            let mut created = self
                .recent_created
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            for key in &keys {
                saved.prev_created.push((key.clone(), created.remove(key)));
            }
        }
        let mut removed = self
            .recent_removed
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if removed.len() >= 64 {
            removed.retain(|_, ts| now.saturating_duration_since(*ts) < OWN_CHANGE_SUPPRESSION_TTL);
        }
        for key in keys {
            let prev = removed.insert(key.clone(), now);
            saved.prev_removed.push((key, prev));
        }
        saved
    }

    /// Clears recorded server-removed suppression entries for `paths` (used on rollback, partial
    /// delete remaining entries, and when the watcher observes a path re-created on disk).
    pub(crate) fn clear_removed_paths<'a>(&self, paths: impl IntoIterator<Item = &'a str>) {
        let mut removed = self
            .recent_removed
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        for path in paths {
            removed.remove(&Self::key_for(path));
        }
    }

    /// Returns whether `rel_posix` was recently removed by the server within the suppression window.
    pub(crate) fn is_recently_removed(&self, rel_posix: &str) -> bool {
        let key = Self::key_for(rel_posix);
        let now = Instant::now();
        let mut removed = self
            .recent_removed
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        match removed.get(&key).copied() {
            Some(ts) if now.saturating_duration_since(ts) < OWN_CHANGE_SUPPRESSION_TTL => true,
            Some(_) => {
                removed.remove(&key);
                false
            }
            None => false,
        }
    }

    /// Returns the last version recorded by the server for `rel_posix`, if any.
    #[allow(dead_code)] // Consumed by M4-10's file watcher and M4-16; unit-tested below.
    pub(crate) fn last_written_version(&self, rel_posix: &str) -> Option<String> {
        let guard = self.last_written.lock().unwrap_or_else(|e| e.into_inner());
        guard.get(&Self::key_for(rel_posix)).cloned()
    }
}

/// Computes an opaque version token (etag) from a file's modification time and raw bytes
/// (WEB_UI.md §2).
///
/// Combining mtime and SHA-256 guarantees that even two saves within the same filesystem mtime
/// tick produce distinct versions whenever content changes, while an identical inode + content
/// yields the exact same token for M4-10's watcher deduplication.
pub fn compute_file_version(metadata: &Metadata, bytes: &[u8]) -> String {
    let mtime = match metadata.modified() {
        Ok(time) => match time.duration_since(UNIX_EPOCH) {
            Ok(dur) => format!("{}.{:09}", dur.as_secs(), dur.subsec_nanos()),
            Err(err) => {
                let dur = err.duration();
                format!("-{}.{:09}", dur.as_secs(), dur.subsec_nanos())
            }
        },
        Err(_) => "0.000000000".to_owned(),
    };
    let digest = Sha256::digest(bytes);
    format!("v1:{mtime}:{}", hex::encode(digest))
}

/// `GET /api/files?dir=&includeHidden=`
pub(crate) async fn get_files(
    State(state): State<Arc<AppState>>,
    query: Result<Query<ListFilesQuery>, QueryRejection>,
) -> Result<Json<FileListResponse>, Response> {
    let Query(query) = query.map_err(|err| {
        (
            StatusCode::BAD_REQUEST,
            Json(ApiError::new(format!("invalid query parameters: {err}"))),
        )
            .into_response()
    })?;
    let resolved =
        parse_workspace_path(&state.root, &query.dir, true).map_err(PathError::into_response)?;
    let result = list_directory_impl(
        state.root.clone(),
        resolved,
        query.include_hidden,
        MAX_TEXT_PROBES_PER_LISTING,
        is_dataless_file,
        probe_unclassified_file,
    )
    .await?;

    Ok(Json(result))
}

struct PendingListingEntry {
    entry: FileEntry,
    /// Present when `entry.kind` still needs an 8 KiB prefix probe on this path.
    probe_path: Option<PathBuf>,
}

enum ListingScanResult {
    Complete(FileListResponse),
    NeedsProbes {
        dir: String,
        entries: Vec<FileEntry>,
        to_probe: Vec<(usize, String, PathBuf)>,
    },
}

/// Lists one workspace directory, classifying `.dsnb`, `.ds`, directories, and data files by name,
/// skipping macOS dataless files without opening them, sorting entries deterministically, and
/// probing up to `max_probes` unclassified regular files over their leading 8 KiB (inline for
/// small directories, or across at most [`MAX_CONCURRENT_LISTING_PROBES`] blocking tasks for large
/// directories).
async fn list_directory_impl(
    root: PathBuf,
    resolved: path_guard::ResolvedPath,
    include_hidden: bool,
    max_probes: usize,
    dataless_check: fn(&Metadata) -> bool,
    probe_fn: fn(&str, &Path) -> ProbeOutcome,
) -> Result<FileListResponse, Response> {
    let scan = tokio::task::spawn_blocking(move || -> Result<ListingScanResult, PathError> {
        verify_existing_dir(&root, &resolved)?;

        let read_dir = std::fs::read_dir(&resolved.full_path).map_err(PathError::Io)?;
        let mut pending = Vec::new();
        for item in read_dir {
            let entry = item.map_err(PathError::Io)?;
            let name = match entry.file_name().into_string() {
                Ok(name) => name,
                Err(_) => continue,
            };
            // Skip names containing `\` on Unix too: `/api/file` uses POSIX `/` separators and
            // rejects `\`, so listing such entries would produce unopenable tree items.
            if name.contains('\\') {
                continue;
            }
            let is_hidden = is_hidden_or_clutter(&name);
            if !include_hidden && is_hidden {
                continue;
            }
            // `DirEntry::metadata` does not follow symlinks on Unix (`lstat`) or Windows.
            let meta = match entry.metadata() {
                Ok(meta) => meta,
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::NotFound | io::ErrorKind::PermissionDenied
                    ) =>
                {
                    continue;
                }
                Err(e) => return Err(PathError::Io(e)),
            };
            if is_symlink_or_reparse(&meta) {
                continue;
            }
            let is_dir = meta.is_dir();
            if !is_dir && !meta.is_file() {
                continue;
            }
            let (kind, probe_path, probed) =
                if let Some(kind) = classify_entry_kind_by_name(&name, is_dir) {
                    (kind, None, None)
                } else if dataless_check(&meta) {
                    // D-071: never open macOS iCloud/FileProvider dataless placeholders during
                    // listing, because opening them forces macOS to download their bytes.
                    (FileEntryKind::Other, None, Some(false))
                } else {
                    (FileEntryKind::Other, Some(entry.path()), None)
                };
            let rel_path = if resolved.rel_posix.is_empty() {
                name.clone()
            } else {
                format!("{}/{name}", resolved.rel_posix)
            };
            pending.push(PendingListingEntry {
                entry: FileEntry {
                    name,
                    path: rel_path,
                    kind,
                    size_bytes: if is_dir { None } else { Some(meta.len()) },
                    is_hidden,
                    version: None,
                    probed,
                },
                probe_path,
            });
        }

        // Sort deterministically before selecting which unclassified entries to probe so the
        // `max_probes` cap produces identical results regardless of filesystem `read_dir` order.
        // Probing can only refine `Other` into `Text`/`Markdown`/`Other` (never `Directory`), so
        // this order matches the final response order.
        pending.sort_by(|a, b| {
            let a_dir = a.entry.kind != FileEntryKind::Directory;
            let b_dir = b.entry.kind != FileEntryKind::Directory;
            a_dir
                .cmp(&b_dir)
                .then_with(|| {
                    a.entry
                        .name
                        .to_ascii_lowercase()
                        .cmp(&b.entry.name.to_ascii_lowercase())
                })
                .then_with(|| a.entry.name.cmp(&b.entry.name))
        });

        // Probe visible entries before hidden entries so toggling `includeHidden=true` can never
        // steal probe budget from visible files (dotfiles sort before visible names).
        let mut entries = Vec::with_capacity(pending.len());
        let mut to_probe = Vec::new();
        let mut hidden_probes = Vec::new();
        for (idx, mut item) in pending.into_iter().enumerate() {
            if let Some(path) = item.probe_path {
                if !item.entry.is_hidden {
                    if to_probe.len() < max_probes {
                        to_probe.push((idx, item.entry.name.clone(), path));
                    } else {
                        item.entry.probed = Some(false);
                    }
                } else if hidden_probes.len() < max_probes {
                    hidden_probes.push((idx, item.entry.name.clone(), path));
                } else {
                    item.entry.probed = Some(false);
                }
            }
            entries.push(item.entry);
        }
        let remaining = max_probes.saturating_sub(to_probe.len());
        for (i, probe) in hidden_probes.into_iter().enumerate() {
            if i < remaining {
                to_probe.push(probe);
            } else {
                entries[probe.0].probed = Some(false);
            }
        }

        if to_probe.len() <= INLINE_LISTING_PROBE_THRESHOLD {
            let outcomes: Vec<(usize, ProbeOutcome)> = to_probe
                .into_iter()
                .map(|(idx, name, path)| (idx, probe_fn(&name, &path)))
                .collect();
            let entries = apply_probe_outcomes(entries, outcomes);
            return Ok(ListingScanResult::Complete(FileListResponse {
                dir: resolved.rel_posix,
                entries,
            }));
        }

        Ok(ListingScanResult::NeedsProbes {
            dir: resolved.rel_posix,
            entries,
            to_probe,
        })
    })
    .await
    .map_err(join_error_response)?
    .map_err(PathError::into_response)?;

    match scan {
        ListingScanResult::Complete(response) => Ok(response),
        ListingScanResult::NeedsProbes {
            dir,
            entries,
            to_probe,
        } => {
            let chunk_size = to_probe.len().div_ceil(MAX_CONCURRENT_LISTING_PROBES);
            let mut tasks = Vec::with_capacity(MAX_CONCURRENT_LISTING_PROBES);
            let mut iter = to_probe.into_iter();
            loop {
                let chunk: Vec<(usize, String, PathBuf)> = iter.by_ref().take(chunk_size).collect();
                if chunk.is_empty() {
                    break;
                }
                tasks.push(tokio::task::spawn_blocking(move || {
                    chunk
                        .into_iter()
                        .map(|(idx, name, path)| (idx, probe_fn(&name, &path)))
                        .collect::<Vec<_>>()
                }));
            }

            let chunks = futures::future::try_join_all(tasks)
                .await
                .map_err(join_error_response)?;
            let outcomes = chunks.into_iter().flatten();
            let entries = apply_probe_outcomes(entries, outcomes);
            Ok(FileListResponse { dir, entries })
        }
    }
}

enum ProbeOutcome {
    Probed(FileEntryKind),
    Unprobed,
    Skip,
}

fn apply_probe_outcomes(
    mut entries: Vec<FileEntry>,
    outcomes: impl IntoIterator<Item = (usize, ProbeOutcome)>,
) -> Vec<FileEntry> {
    let mut keep = vec![true; entries.len()];
    let mut dropped = false;
    for (idx, outcome) in outcomes {
        match outcome {
            ProbeOutcome::Probed(kind) => entries[idx].kind = kind,
            ProbeOutcome::Unprobed => {
                entries[idx].kind = FileEntryKind::Other;
                entries[idx].probed = Some(false);
            }
            ProbeOutcome::Skip => {
                keep[idx] = false;
                dropped = true;
            }
        }
    }
    if !dropped {
        return entries;
    }
    entries
        .into_iter()
        .zip(keep)
        .filter_map(|(entry, keep)| keep.then_some(entry))
        .collect()
}

/// Probes one unclassified regular file (already verified non-dataless) by opening it without
/// following symlinks and inspecting its leading 8 KiB for valid UTF-8 without NUL bytes.
///
/// Returns [`ProbeOutcome::Skip`] if the entry vanished or became a symlink/non-regular file (so
/// the caller omits it from the listing), [`ProbeOutcome::Unprobed`] if an I/O error prevented
/// inspecting the bytes (so the entry is marked `probed: false` and can fall back to
/// `GET /api/file`), or [`ProbeOutcome::Probed`] for the classified [`FileEntryKind`].
fn probe_unclassified_file(name: &str, path: &Path) -> ProbeOutcome {
    match open_entry_file_nofollow(path) {
        Ok((file, file_meta)) => {
            if is_symlink_or_reparse(&file_meta) || !file_meta.is_file() {
                return ProbeOutcome::Skip;
            }
            match read_text_check_prefix(&file) {
                Ok(probe) => ProbeOutcome::Probed(classify_entry_kind(
                    name,
                    false,
                    Some((probe.prefix(), probe.truncated)),
                )),
                Err(_) => ProbeOutcome::Unprobed,
            }
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound || is_symlink_open_error(&e) => {
            ProbeOutcome::Skip
        }
        Err(_) => ProbeOutcome::Unprobed,
    }
}

/// `GET /api/file?path=`
pub(crate) async fn get_file(
    State(state): State<Arc<AppState>>,
    query: Result<Query<ReadFileQuery>, QueryRejection>,
) -> Result<Json<FileDocument>, Response> {
    let Query(query) = query.map_err(|err| {
        (
            StatusCode::BAD_REQUEST,
            Json(ApiError::new(format!("invalid query parameters: {err}"))),
        )
            .into_response()
    })?;
    let target =
        parse_accessible_file_path(&state.root, &query.path).map_err(PathError::into_response)?;
    let root = state.root.clone();

    let doc = tokio::task::spawn_blocking(move || -> Result<FileDocument, Response> {
        let (file, meta, canonical) =
            open_existing_file_nofollow(&root, &target.path).map_err(PathError::into_response)?;
        let kind = target.category.workspace_kind();
        let reject_nul = matches!(kind, WorkspaceFileKind::Text | WorkspaceFileKind::Markdown);
        let raw_text = read_bounded_utf8(file, &meta, &canonical.rel_posix, reject_nul)?;
        let version = compute_file_version(&meta, raw_text.as_bytes());
        let read_only_reason = read_only_file_reason(kind, &canonical.rel_path, &meta);
        let read_only = read_only_reason.is_some();
        Ok(match kind {
            WorkspaceFileKind::Notebook => {
                let nb = notebook::parse(&raw_text);
                FileDocument {
                    path: canonical.rel_posix,
                    kind: WorkspaceFileKind::Notebook,
                    version,
                    cells: Some(nb.to_cells()),
                    frontmatter: nb.frontmatter.map(|fm| fm.raw),
                    text: None,
                    read_only: false,
                    read_only_reason: None,
                }
            }
            WorkspaceFileKind::Script => FileDocument {
                path: canonical.rel_posix,
                kind: WorkspaceFileKind::Script,
                version,
                cells: None,
                frontmatter: None,
                text: Some(raw_text),
                read_only: false,
                read_only_reason: None,
            },
            WorkspaceFileKind::Text | WorkspaceFileKind::Markdown => {
                let (body, _) = strip_utf8_bom(&raw_text);
                FileDocument {
                    path: canonical.rel_posix,
                    kind,
                    version,
                    cells: None,
                    frontmatter: None,
                    text: Some(body.to_owned()),
                    read_only,
                    read_only_reason,
                }
            }
        })
    })
    .await
    .map_err(join_error_response)??;

    Ok(Json(doc))
}

fn broadcast_server_changes(
    state: &AppState,
    changes: Vec<WorkspaceFileChange>,
    origin_client_id: Option<String>,
) {
    if let Some(ev) = BroadcastWorkspaceEvent::server_mutation(changes, origin_client_id) {
        let _ = state.workspace_events.send(ev);
    }
}

fn broadcast_server_folder_rename(
    state: &AppState,
    old_dir: String,
    new_dir: String,
    changes: Vec<WorkspaceFileChange>,
    origin_client_id: Option<String>,
) {
    if let Some(ev) =
        BroadcastWorkspaceEvent::server_folder_rename(old_dir, new_dir, changes, origin_client_id)
    {
        let _ = state.workspace_events.send(ev);
    }
}

/// `POST /api/file`
pub(crate) async fn post_file(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    DocumentJson(req): DocumentJson<CreateFileRequest>,
) -> Result<(StatusCode, Json<FileEntry>), Response> {
    let origin_client_id = extract_client_id(&headers);
    let editable =
        parse_creatable_file_path(&state.root, &req.path).map_err(PathError::into_response)?;
    let initial_text = validate_create_content(editable.kind, req.cells, req.text)?;
    if initial_text.len() as u64 > MAX_EDITABLE_FILE_BYTES {
        return Err(file_too_large_response(&editable.path.rel_posix));
    }

    let _tree_guard = state.files.read_tree_lock().await;
    let path_lock = state.files.lock_for(&editable.path.rel_posix);
    let guard = path_lock.lock_owned().await;

    let root = state.root.clone();
    let files = Arc::clone(&state);
    let entry = tokio::task::spawn_blocking(move || -> Result<FileEntry, PathError> {
        let _tree_guard = _tree_guard;
        let _guard = guard;
        let mut file = create_new_file_nofollow(&root, &editable.path)?;
        let bytes = initial_text.as_bytes();
        let meta = match file
            .write_all(bytes)
            .and_then(|()| file.sync_all())
            .and_then(|()| file.metadata())
        {
            Ok(meta) => meta,
            Err(err) => {
                drop(file);
                let _ = std::fs::remove_file(&editable.path.full_path);
                return Err(PathError::Io(err));
            }
        };
        drop(file);

        let canonical = resolve_canonical_existing_path(&root, &editable.path)
            .unwrap_or_else(|_| editable.path.clone());
        let version = compute_file_version(&meta, bytes);
        files
            .files
            .record_written(&canonical.rel_posix, version.clone());

        let name = canonical
            .rel_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&canonical.rel_posix)
            .to_owned();
        let is_hidden = is_hidden_or_clutter(&name);
        let kind = match editable.kind {
            DataScriptFileKind::Notebook => FileEntryKind::Notebook,
            DataScriptFileKind::Script => FileEntryKind::Script,
        };
        let entry = FileEntry {
            name,
            path: canonical.rel_posix,
            kind,
            size_bytes: Some(meta.len()),
            is_hidden,
            version: Some(version),
            probed: None,
        };
        // Broadcast while still holding the tree and per-path locks so WS events stay strictly
        // ordered with disk commits.
        broadcast_server_changes(
            &files,
            vec![WorkspaceFileChange {
                path: entry.path.clone(),
                kind: FileChangeKind::Created,
                version: entry.version.clone(),
                renamed_from: None,
            }],
            origin_client_id,
        );
        Ok(entry)
    })
    .await
    .map_err(join_error_response)?
    .map_err(PathError::into_response)?;

    Ok((StatusCode::CREATED, Json(entry)))
}

/// `PUT /api/file`
pub(crate) async fn put_file(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    DocumentJson(req): DocumentJson<WriteFileRequest>,
) -> Result<Json<WriteResult>, Response> {
    let origin_client_id = extract_client_id(&headers);
    let target =
        parse_accessible_file_path(&state.root, &req.path).map_err(PathError::into_response)?;
    let kind = target.category.workspace_kind();
    if let Some(reason) = read_only_path_reason(kind, &target.path.rel_path) {
        return Err(read_only_response(&target.path.rel_posix, reason));
    }
    let content = validate_write_content(kind, req.cells, req.text)?;

    let expected_version = req
        .expected_version
        .filter(|v| !v.is_empty())
        .ok_or_else(|| {
            (
                StatusCode::PRECONDITION_REQUIRED,
                Json(ApiError::new(
                    "`expectedVersion` is required when saving an existing file",
                )),
            )
                .into_response()
        })?;

    let _tree_guard = state.files.read_tree_lock().await;
    let path_lock = state.files.lock_for(&target.path.rel_posix);
    let guard = path_lock.lock_owned().await;

    let state_clone = Arc::clone(&state);
    let result = tokio::task::spawn_blocking(move || -> Result<WriteResult, Response> {
        let _tree_guard = _tree_guard;
        let _guard = guard;
        let (file, disk_meta, canonical) =
            open_existing_file_nofollow(&state_clone.root, &target.path)
                .map_err(PathError::into_response)?;
        if let Some(reason) = read_only_file_reason(kind, &canonical.rel_path, &disk_meta) {
            return Err(read_only_response(&canonical.rel_posix, reason));
        }
        let reject_nul = matches!(kind, WorkspaceFileKind::Text | WorkspaceFileKind::Markdown);
        let disk_text = read_bounded_utf8(file, &disk_meta, &canonical.rel_posix, reject_nul)?;
        let disk_version = compute_file_version(&disk_meta, disk_text.as_bytes());

        if expected_version != disk_version {
            // Idempotent PUT (WEB_UI.md §2): if disk already equals the requested normalized
            // content, answer 200 with the current version instead of 409 so a resent save is
            // harmless.
            if disk_matches_request(&disk_text, &content) {
                return Ok(WriteResult {
                    version: disk_version,
                });
            }
            return Err((
                StatusCode::CONFLICT,
                Json(ApiError::new(format!(
                    "file `{}` has changed on disk since version `{expected_version}`",
                    canonical.rel_posix
                ))),
            )
                .into_response());
        }

        let new_text = match &content {
            WriteContent::Notebook(cells) => notebook::serialize_with_base(&disk_text, cells),
            WriteContent::Script(text)
            | WriteContent::Text(text)
            | WriteContent::Markdown(text) => {
                // Compare LF-normalized text (ignoring a leading UTF-8 BOM if disk has one) so
                // saving an unchanged CRLF/BOM file is a true no-op. When changed, preserve the
                // file's dominant line ending and any leading UTF-8 BOM.
                match apply_text_preservation(&disk_text, text) {
                    Some(updated) => updated,
                    None => {
                        return Ok(WriteResult {
                            version: disk_version,
                        });
                    }
                }
            }
        };

        if new_text == disk_text {
            return Ok(WriteResult {
                version: disk_version,
            });
        }
        if new_text.len() as u64 > MAX_EDITABLE_FILE_BYTES {
            return Err(file_too_large_response(&canonical.rel_posix));
        }

        let new_version = write_file_atomic(
            &state_clone.root,
            &canonical.full_path,
            &canonical,
            new_text.as_bytes(),
            &disk_meta,
            &state_clone.files,
        )
        .map_err(PathError::into_response)?;

        // Broadcast while still holding the tree and per-path locks so WS events stay strictly
        // ordered with disk commits.
        broadcast_server_changes(
            &state_clone,
            vec![WorkspaceFileChange {
                path: canonical.rel_posix,
                kind: FileChangeKind::Modified,
                version: Some(new_version.clone()),
                renamed_from: None,
            }],
            origin_client_id,
        );

        Ok(WriteResult {
            version: new_version,
        })
    })
    .await
    .map_err(join_error_response)??;

    Ok(Json(result))
}

/// `POST /api/dir` (M4-16) — creates a workspace subdirectory atomically, rejecting symlinks,
/// escapes, and existing paths, and suppressing the server's own creation event in the watcher.
pub(crate) async fn post_dir(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    ApiJson(req): ApiJson<CreateDirRequest>,
) -> Result<(StatusCode, Json<FileEntry>), Response> {
    let origin_client_id = extract_client_id(&headers);
    let resolved =
        parse_workspace_path(&state.root, &req.path, false).map_err(PathError::into_response)?;
    let _tree_guard = state.files.read_tree_lock().await;
    let path_lock = state.files.lock_for(&resolved.rel_posix);
    let guard = path_lock.lock_owned().await;

    let state_clone = Arc::clone(&state);
    let entry = tokio::task::spawn_blocking(move || -> Result<FileEntry, PathError> {
        let _tree_guard = _tree_guard;
        let _guard = guard;
        // Pre-check parent dirs and absence before touching suppression maps so duplicate 409
        // requests never disturb an earlier valid creation's suppression entry.
        verify_parent_dirs_exist(&state_clone.root, &resolved)?;
        verify_dest_absent(&resolved)?;

        let saved_created = state_clone
            .files
            .record_created_paths([resolved.rel_posix.as_str()]);
        if let Err(err) = create_new_dir_nofollow(&state_clone.root, &resolved) {
            state_clone.files.restore_suppression(saved_created);
            return Err(err);
        }

        let canonical = resolve_canonical_existing_path(&state_clone.root, &resolved)
            .unwrap_or_else(|_| resolved.clone());
        if canonical.rel_posix != resolved.rel_posix {
            let _ = state_clone
                .files
                .record_created_paths([canonical.rel_posix.as_str()]);
        }

        let name = canonical
            .rel_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&canonical.rel_posix)
            .to_owned();
        let is_hidden = is_hidden_or_clutter(&name);
        let entry = FileEntry {
            name,
            path: canonical.rel_posix,
            kind: FileEntryKind::Directory,
            size_bytes: None,
            is_hidden,
            version: None,
            probed: None,
        };
        broadcast_server_changes(
            &state_clone,
            vec![WorkspaceFileChange {
                path: entry.path.clone(),
                kind: FileChangeKind::Created,
                version: None,
                renamed_from: None,
            }],
            origin_client_id,
        );
        Ok(entry)
    })
    .await
    .map_err(join_error_response)?
    .map_err(PathError::into_response)?;

    Ok((StatusCode::CREATED, Json(entry)))
}

/// `PATCH /api/file` (M4-16) — atomically renames or moves a `.dsnb`/`.ds` file or safe folder
/// without ever overwriting an existing destination or touching data files / symlinks.
pub(crate) async fn patch_file(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    ApiJson(req): ApiJson<RenameFileRequest>,
) -> Result<Json<FileEntry>, Response> {
    let origin_client_id = extract_client_id(&headers);
    let from =
        parse_workspace_path(&state.root, &req.from, false).map_err(PathError::into_response)?;
    let to = parse_workspace_path(&state.root, &req.to, false).map_err(PathError::into_response)?;

    if from.rel_posix == to.rel_posix {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ApiError::new("source and destination paths are the same")),
        )
            .into_response());
    }

    // Determine whether `from` is a directory so folder renames take the exclusive `tree_lock`
    // write guard (serializing against concurrent creates/saves inside the folder) while single
    // file renames take the shared read guard.
    let root_probe = state.root.clone();
    let from_probe = from.clone();
    let to_probe = to.clone();
    let is_dir = tokio::task::spawn_blocking(move || -> Result<bool, PathError> {
        verify_parent_dirs_exist(&root_probe, &from_probe)?;
        verify_parent_dirs_exist(&root_probe, &to_probe)?;
        let meta = match std::fs::symlink_metadata(&from_probe.full_path) {
            Ok(meta) => meta,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                return Err(PathError::NotFound(format!(
                    "path `{}` does not exist",
                    from_probe.rel_posix
                )));
            }
            Err(e) => return Err(PathError::Io(e)),
        };
        if is_symlink_or_reparse(&meta) {
            return Err(PathError::Forbidden(
                "workspace path must not be or traverse a symlink".into(),
            ));
        }
        Ok(meta.is_dir())
    })
    .await
    .map_err(join_error_response)?
    .map_err(PathError::into_response)?;

    if is_dir {
        let tree_guard = state.files.write_tree_lock().await;
        let root_verify = state.root.clone();
        let from_verify = from.clone();
        let to_verify = to.clone();
        let lock_paths = tokio::task::spawn_blocking(move || -> Result<Vec<String>, PathError> {
            verify_parent_dirs_exist(&root_verify, &from_verify)?;
            verify_parent_dirs_exist(&root_verify, &to_verify)?;
            if is_descendant_path(&from_verify.rel_posix, &to_verify.rel_posix) {
                return Err(PathError::Invalid(format!(
                    "cannot move folder `{}` into itself",
                    from_verify.rel_posix
                )));
            }
            verify_existing_dir(&root_verify, &from_verify)?;
            let from_canonical = resolve_canonical_existing_path(&root_verify, &from_verify)?;
            let verified = verify_safe_folder_tree(&root_verify, &from_canonical, "rename")?;
            let old_prefix = &from_canonical.rel_posix;
            let new_prefix = &to_verify.rel_posix;
            let mut paths = vec![old_prefix.clone(), new_prefix.clone()];
            for rel in verified.all_rel_paths() {
                if let Some(suffix) = rel.strip_prefix(old_prefix) {
                    paths.push(format!("{new_prefix}{suffix}"));
                }
                paths.push(rel);
            }
            Ok(paths)
        })
        .await
        .map_err(join_error_response)?
        .map_err(PathError::into_response)?;

        let path_guards = state.files.lock_many(lock_paths).await;
        let state_clone = Arc::clone(&state);
        let entry = tokio::task::spawn_blocking(move || -> Result<FileEntry, PathError> {
            let _tree_guard = tree_guard;
            let _path_guards = path_guards;
            verify_parent_dirs_exist(&state_clone.root, &from)?;
            verify_parent_dirs_exist(&state_clone.root, &to)?;
            let (entry, old_dir, changes) = rename_folder_under_lock(&state_clone, &from, &to)?;
            broadcast_server_folder_rename(
                &state_clone,
                old_dir,
                entry.path.clone(),
                changes,
                origin_client_id,
            );
            Ok(entry)
        })
        .await
        .map_err(join_error_response)?
        .map_err(PathError::into_response)?;

        return Ok(Json(entry));
    }

    let tree_guard = state.files.read_tree_lock().await;
    let path_guards = state
        .files
        .lock_many([from.rel_posix.clone(), to.rel_posix.clone()])
        .await;
    let state_clone = Arc::clone(&state);

    let entry = tokio::task::spawn_blocking(move || -> Result<FileEntry, PathError> {
        let _tree_guard = tree_guard;
        let _path_guards = path_guards;
        verify_parent_dirs_exist(&state_clone.root, &from)?;
        verify_parent_dirs_exist(&state_clone.root, &to)?;

        let meta = match std::fs::symlink_metadata(&from.full_path) {
            Ok(meta) => meta,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                return Err(PathError::NotFound(format!(
                    "path `{}` does not exist",
                    from.rel_posix
                )));
            }
            Err(e) => return Err(PathError::Io(e)),
        };
        if is_symlink_or_reparse(&meta) {
            return Err(PathError::Forbidden(
                "workspace path must not be or traverse a symlink".into(),
            ));
        }

        if meta.is_file() {
            let (entry, changes) = rename_regular_file_under_lock(&state_clone, &from, &to)?;
            broadcast_server_changes(&state_clone, changes, origin_client_id);
            Ok(entry)
        } else if meta.is_dir() {
            Err(PathError::Invalid(format!(
                "`{}` changed to a directory; retry the rename",
                from.rel_posix
            )))
        } else {
            Err(PathError::Invalid(format!(
                "`{}` is not a regular file or directory",
                from.rel_posix
            )))
        }
    })
    .await
    .map_err(join_error_response)?
    .map_err(PathError::into_response)?;

    Ok(Json(entry))
}

fn is_descendant_path(parent_rel: &str, candidate_rel: &str) -> bool {
    let parent_key = WorkspaceFiles::key_for(parent_rel);
    let candidate_key = WorkspaceFiles::key_for(candidate_rel);
    candidate_key.len() > parent_key.len()
        && candidate_key.starts_with(&parent_key)
        && candidate_key.as_bytes()[parent_key.len()] == b'/'
}

fn read_editable_version_if_small(file: &File, meta: &Metadata) -> Option<String> {
    if meta.len() > MAX_EDITABLE_FILE_BYTES {
        return None;
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.take(MAX_EDITABLE_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > MAX_EDITABLE_FILE_BYTES {
        return None;
    }
    Some(compute_file_version(meta, &bytes))
}

fn rename_regular_file_under_lock(
    state: &AppState,
    from: &path_guard::ResolvedPath,
    to: &path_guard::ResolvedPath,
) -> Result<(FileEntry, Vec<WorkspaceFileChange>), PathError> {
    if editable_file_kind(&from.rel_path).is_none() {
        return Err(PathError::Forbidden(
            "only `.dsnb` and `.ds` files can be renamed through `/api/file`".into(),
        ));
    }
    let to_kind = editable_file_kind(&to.rel_path).ok_or_else(|| {
        PathError::Forbidden("destination must have a `.dsnb` or `.ds` extension".into())
    })?;

    let (file, from_meta, from_canonical) = open_existing_file_nofollow(&state.root, from)?;
    if from_canonical.rel_posix == to.rel_posix {
        return Err(PathError::Invalid(
            "source and destination paths are the same".into(),
        ));
    }
    // Pre-check destination before mutating suppression state so a 409/403 refusal never disturbs
    // an earlier valid suppression entry on `to`.
    verify_rename_dest_absent(&from_canonical, to)?;

    let pre_version = read_editable_version_if_small(&file, &from_meta);
    drop(file);

    // Record own-change suppression BEFORE executing the OS rename so the file watcher cannot
    // race ahead and broadcast the rename as an external delete + create.
    let prev_from_written = state.files.remove_written(&from_canonical.rel_posix);
    let (prev_to_written, saved_created) = if let Some(ref v) = pre_version {
        (state.files.record_written(&to.rel_posix, v.clone()), None)
    } else {
        (
            None,
            Some(state.files.record_created_paths([to.rel_posix.as_str()])),
        )
    };
    let saved_removed = state
        .files
        .record_removed_paths([from_canonical.rel_posix.as_str()]);

    if let Err(err) = rename_no_replace(&from_canonical, to, false) {
        state.files.restore_suppression(saved_removed);
        if let Some(saved) = saved_created {
            state.files.restore_suppression(saved);
        }
        state
            .files
            .restore_written(&from_canonical.rel_posix, prev_from_written);
        if pre_version.is_some() {
            state.files.restore_written(&to.rel_posix, prev_to_written);
        }
        return Err(err);
    }

    let (to_canonical, to_meta, final_version) = match open_existing_file_nofollow(&state.root, to)
    {
        Ok((to_file, meta, canonical)) => {
            let v = read_editable_version_if_small(&to_file, &meta).or(pre_version);
            if let Some(ref version) = v {
                state
                    .files
                    .record_written(&canonical.rel_posix, version.clone());
            }
            (canonical, meta, v)
        }
        Err(_) => (to.clone(), from_meta, pre_version),
    };

    let name = to_canonical
        .rel_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&to_canonical.rel_posix)
        .to_owned();
    let is_hidden = is_hidden_or_clutter(&name);
    let kind = match to_kind {
        DataScriptFileKind::Notebook => FileEntryKind::Notebook,
        DataScriptFileKind::Script => FileEntryKind::Script,
    };
    let changes = vec![
        WorkspaceFileChange {
            path: from_canonical.rel_posix.clone(),
            kind: FileChangeKind::Removed,
            version: None,
            renamed_from: None,
        },
        WorkspaceFileChange {
            path: to_canonical.rel_posix.clone(),
            kind: FileChangeKind::Created,
            version: final_version.clone(),
            renamed_from: Some(from_canonical.rel_posix),
        },
    ];
    let entry = FileEntry {
        name,
        path: to_canonical.rel_posix,
        kind,
        size_bytes: Some(to_meta.len()),
        is_hidden,
        version: final_version,
        probed: None,
    };
    Ok((entry, changes))
}

fn rename_folder_under_lock(
    state: &AppState,
    from: &path_guard::ResolvedPath,
    to: &path_guard::ResolvedPath,
) -> Result<(FileEntry, String, Vec<WorkspaceFileChange>), PathError> {
    if is_descendant_path(&from.rel_posix, &to.rel_posix) {
        return Err(PathError::Invalid(format!(
            "cannot move folder `{}` into itself",
            from.rel_posix
        )));
    }
    verify_existing_dir(&state.root, from)?;
    let from_canonical = resolve_canonical_existing_path(&state.root, from)?;
    if from_canonical.rel_posix == to.rel_posix {
        return Err(PathError::Invalid(
            "source and destination paths are the same".into(),
        ));
    }
    if is_descendant_path(&from_canonical.rel_posix, &to.rel_posix) {
        return Err(PathError::Invalid(format!(
            "cannot move folder `{}` into itself",
            from_canonical.rel_posix
        )));
    }

    let verified = verify_safe_folder_tree(&state.root, &from_canonical, "rename")?;
    verify_rename_dest_absent(&from_canonical, to)?;

    // Compute exact destination paths & versions in a read-only pass BEFORE mutating any
    // suppression or `last_written` maps so an early `?` error can never leave partial state.
    let old_prefix = &from_canonical.rel_posix;
    let new_prefix = &to.rel_posix;
    let map_prefix = |old_rel: &str, dest_prefix: &str| -> String {
        if old_rel == old_prefix {
            dest_prefix.to_owned()
        } else if let Some(suffix) = old_rel.strip_prefix(old_prefix) {
            format!("{dest_prefix}{suffix}")
        } else {
            old_rel.to_owned()
        }
    };

    let all_old_paths = verified.all_rel_paths();
    let mut created_suppression: Vec<String> = Vec::new();
    let mut planned_editable: Vec<(String, String, Option<String>)> = Vec::new();
    let mut editable_versions: HashMap<String, Option<String>> = HashMap::new();

    for dir in &verified.dirs_bottom_up {
        created_suppression.push(map_prefix(&dir.rel_posix, new_prefix));
        for file in &dir.files {
            let dest_rel = map_prefix(&file.rel_posix, new_prefix);
            if file.is_editable {
                let resolved_child = parse_workspace_path(&state.root, &file.rel_posix, false)?;
                let version = open_existing_file_nofollow(&state.root, &resolved_child)
                    .ok()
                    .and_then(|(f, m, _)| read_editable_version_if_small(&f, &m));
                if version.is_none() {
                    created_suppression.push(dest_rel.clone());
                }
                editable_versions.insert(file.rel_posix.clone(), version.clone());
                planned_editable.push((file.rel_posix.clone(), dest_rel, version));
            } else {
                // OS clutter inside a renamed folder (e.g. `.DS_Store`): suppress its created event.
                created_suppression.push(dest_rel);
            }
        }
    }

    struct MovedWritten {
        old_rel: String,
        prev_old: Option<String>,
        dest_rel: String,
        prev_new: Option<Option<String>>,
    }

    let mut moved_written: Vec<MovedWritten> = Vec::with_capacity(planned_editable.len());
    for (old_rel, dest_rel, version) in planned_editable {
        let prev_old = state.files.remove_written(&old_rel);
        let prev_new = version.map(|v| state.files.record_written(&dest_rel, v));
        moved_written.push(MovedWritten {
            old_rel,
            prev_old,
            dest_rel,
            prev_new,
        });
    }

    let saved_created = state
        .files
        .record_created_paths(created_suppression.iter().map(String::as_str));
    let saved_removed = state
        .files
        .record_removed_paths(all_old_paths.iter().map(String::as_str));

    if let Err(err) = rename_no_replace(&from_canonical, to, true) {
        state.files.restore_suppression(saved_removed);
        state.files.restore_suppression(saved_created);
        for item in moved_written {
            state.files.restore_written(&item.old_rel, item.prev_old);
            if let Some(prev_dest) = item.prev_new {
                state.files.restore_written(&item.dest_rel, prev_dest);
            }
        }
        return Err(err);
    }

    let to_canonical =
        resolve_canonical_existing_path(&state.root, to).unwrap_or_else(|_| to.clone());
    let mut changes = Vec::new();
    for dir in &verified.dirs_bottom_up {
        changes.push(WorkspaceFileChange {
            path: dir.rel_posix.clone(),
            kind: FileChangeKind::Removed,
            version: None,
            renamed_from: None,
        });
        changes.push(WorkspaceFileChange {
            path: map_prefix(&dir.rel_posix, &to_canonical.rel_posix),
            kind: FileChangeKind::Created,
            version: None,
            renamed_from: Some(dir.rel_posix.clone()),
        });
        for file in &dir.files {
            if !file.is_editable {
                continue;
            }
            changes.push(WorkspaceFileChange {
                path: file.rel_posix.clone(),
                kind: FileChangeKind::Removed,
                version: None,
                renamed_from: None,
            });
            changes.push(WorkspaceFileChange {
                path: map_prefix(&file.rel_posix, &to_canonical.rel_posix),
                kind: FileChangeKind::Created,
                version: editable_versions.get(&file.rel_posix).cloned().flatten(),
                renamed_from: Some(file.rel_posix.clone()),
            });
        }
    }

    let name = to_canonical
        .rel_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&to_canonical.rel_posix)
        .to_owned();
    let is_hidden = is_hidden_or_clutter(&name);
    let entry = FileEntry {
        name,
        path: to_canonical.rel_posix,
        kind: FileEntryKind::Directory,
        size_bytes: None,
        is_hidden,
        version: None,
        probed: None,
    };
    Ok((entry, from_canonical.rel_posix, changes))
}

/// `DELETE /api/file?path=` (M4-16) — deletes a `.dsnb`/`.ds` file or safe folder (two-phase
/// verify-then-delete bottom-up, never calling `remove_dir_all`, refusing symlinks and any folder
/// containing files other than `.dsnb`/`.ds` and OS clutter).
pub(crate) async fn delete_file(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    query: Result<Query<ReadFileQuery>, QueryRejection>,
) -> Result<Json<DeleteResult>, Response> {
    let origin_client_id = extract_client_id(&headers);
    let Query(query) = query.map_err(|err| {
        (
            StatusCode::BAD_REQUEST,
            Json(ApiError::new(format!("invalid query parameters: {err}"))),
        )
            .into_response()
    })?;
    let target =
        parse_workspace_path(&state.root, &query.path, false).map_err(PathError::into_response)?;

    // Probe whether `target` is a directory so folder deletes take the exclusive `tree_lock`
    // write lock (serializing against concurrent creates/saves inside the folder) while single
    // file deletes take the shared read lock.
    let root_probe = state.root.clone();
    let target_probe = target.clone();
    let is_dir = tokio::task::spawn_blocking(move || -> Result<bool, PathError> {
        verify_parent_dirs_exist(&root_probe, &target_probe)?;
        let meta = match std::fs::symlink_metadata(&target_probe.full_path) {
            Ok(meta) => meta,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                return Err(PathError::NotFound(format!(
                    "path `{}` does not exist",
                    target_probe.rel_posix
                )));
            }
            Err(e) => return Err(PathError::Io(e)),
        };
        if is_symlink_or_reparse(&meta) {
            return Err(PathError::Forbidden(
                "workspace path must not be or traverse a symlink".into(),
            ));
        }
        Ok(meta.is_dir())
    })
    .await
    .map_err(join_error_response)?
    .map_err(PathError::into_response)?;

    if is_dir {
        let tree_guard = state.files.write_tree_lock().await;
        let root_verify = state.root.clone();
        let target_verify = target.clone();
        let lock_paths = tokio::task::spawn_blocking(move || -> Result<Vec<String>, PathError> {
            verify_existing_dir(&root_verify, &target_verify)?;
            let canonical = resolve_canonical_existing_path(&root_verify, &target_verify)?;
            let verified = verify_safe_folder_tree(&root_verify, &canonical, "delete")?;
            Ok(verified.all_rel_paths())
        })
        .await
        .map_err(join_error_response)?
        .map_err(PathError::into_response)?;

        let path_guards = state.files.lock_many(lock_paths).await;
        let state_clone = Arc::clone(&state);
        let result = tokio::task::spawn_blocking(move || -> Result<DeleteResult, Response> {
            let _tree_guard = tree_guard;
            let _path_guards = path_guards;
            verify_existing_dir(&state_clone.root, &target).map_err(PathError::into_response)?;
            let canonical = resolve_canonical_existing_path(&state_clone.root, &target)
                .map_err(PathError::into_response)?;
            let verified = verify_safe_folder_tree(&state_clone.root, &canonical, "delete")
                .map_err(PathError::into_response)?;
            match delete_verified_folder_bottom_up(
                &canonical.rel_posix,
                &verified,
                &state_clone.files,
                |_, _| {},
            ) {
                Ok(result) => {
                    let changes = result
                        .deleted
                        .iter()
                        .map(|path| WorkspaceFileChange {
                            path: path.clone(),
                            kind: FileChangeKind::Removed,
                            version: None,
                            renamed_from: None,
                        })
                        .collect();
                    broadcast_server_changes(&state_clone, changes, origin_client_id);
                    Ok(result)
                }
                Err(FolderDeleteError::Aborted(msg)) => {
                    Err((StatusCode::CONFLICT, Json(ApiError::new(msg))).into_response())
                }
                Err(FolderDeleteError::Partial(partial)) => {
                    let changes = partial
                        .deleted
                        .iter()
                        .map(|path| WorkspaceFileChange {
                            path: path.clone(),
                            kind: FileChangeKind::Removed,
                            version: None,
                            renamed_from: None,
                        })
                        .collect();
                    broadcast_server_changes(&state_clone, changes, origin_client_id);
                    Err((StatusCode::CONFLICT, Json(partial)).into_response())
                }
            }
        })
        .await
        .map_err(join_error_response)??;

        return Ok(Json(result));
    }

    let tree_guard = state.files.read_tree_lock().await;
    let path_lock = state.files.lock_for(&target.rel_posix);
    let guard = path_lock.lock_owned().await;
    let state_clone = Arc::clone(&state);

    let result = tokio::task::spawn_blocking(move || -> Result<DeleteResult, Response> {
        let _tree_guard = tree_guard;
        let _guard = guard;
        verify_parent_dirs_exist(&state_clone.root, &target).map_err(PathError::into_response)?;

        let meta = match std::fs::symlink_metadata(&target.full_path) {
            Ok(meta) => meta,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                return Err(PathError::NotFound(format!(
                    "path `{}` does not exist",
                    target.rel_posix
                ))
                .into_response());
            }
            Err(e) => return Err(PathError::Io(e).into_response()),
        };
        if is_symlink_or_reparse(&meta) {
            return Err(PathError::Forbidden(
                "workspace path must not be or traverse a symlink".into(),
            )
            .into_response());
        }

        if meta.is_file() {
            if editable_file_kind(&target.rel_path).is_none() {
                return Err(PathError::Forbidden(
                    "only `.dsnb` and `.ds` files can be deleted through `/api/file`".into(),
                )
                .into_response());
            }
            let canonical = resolve_canonical_existing_path(&state_clone.root, &target)
                .map_err(PathError::into_response)?;
            // Re-verify the leaf via symlink_metadata before unlinking.
            let _ = verify_leaf_is_regular_file(&canonical).map_err(PathError::into_response)?;

            let prev_written = state_clone.files.remove_written(&canonical.rel_posix);
            let saved_removed = state_clone
                .files
                .record_removed_paths([canonical.rel_posix.as_str()]);
            if let Err(err) = std::fs::remove_file(&canonical.full_path) {
                state_clone.files.restore_suppression(saved_removed);
                state_clone
                    .files
                    .restore_written(&canonical.rel_posix, prev_written);
                return Err(PathError::Io(err).into_response());
            }
            broadcast_server_changes(
                &state_clone,
                vec![WorkspaceFileChange {
                    path: canonical.rel_posix.clone(),
                    kind: FileChangeKind::Removed,
                    version: None,
                    renamed_from: None,
                }],
                origin_client_id,
            );
            Ok(DeleteResult {
                deleted: vec![canonical.rel_posix],
            })
        } else if meta.is_dir() {
            Err(PathError::Invalid(format!(
                "`{}` changed to a directory; retry the delete",
                target.rel_posix
            ))
            .into_response())
        } else {
            Err(PathError::Invalid(format!(
                "`{}` is not a regular file or directory",
                target.rel_posix
            ))
            .into_response())
        }
    })
    .await
    .map_err(join_error_response)??;

    Ok(Json(result))
}

/// Failure returned by [`delete_verified_folder_bottom_up`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum FolderDeleteError {
    /// Failed before any entry was removed (`deleted` is empty): returns an ordinary `409`
    /// [`ApiError`] without `partial: true` so the delete dialog keeps the Delete button enabled.
    Aborted(String),
    /// Failed after removing at least one entry: returns `409` [`PartialDeleteError`] with
    /// `partial: true`, `deleted`, and `remaining`.
    Partial(PartialDeleteError),
}

/// Phase 2 of two-phase folder deletion (WEB_UI.md §4.1, M4-16): unlinks every verified regular
/// file and `rmdir`s each directory deepest-first without ever calling `remove_dir_all`.
///
/// Stops immediately on the first failing unlink or `rmdir` (for example when a concurrent new
/// file appeared before `rmdir`), clears watcher suppression for any remaining paths, and returns
/// [`FolderDeleteError::Aborted`] if nothing was deleted yet or [`FolderDeleteError::Partial`]
/// listing both what was deleted and what remains on disk.
pub(crate) fn delete_verified_folder_bottom_up<F>(
    target_rel: &str,
    verified: &VerifiedFolderTree,
    tracker: &WorkspaceFiles,
    mut on_before_rmdir: F,
) -> Result<DeleteResult, FolderDeleteError>
where
    F: FnMut(&Path, &str),
{
    let all_paths = verified.all_rel_paths();
    let mut remaining: BTreeSet<String> = all_paths.iter().cloned().collect();
    let mut deleted: Vec<String> = Vec::new();

    // Suppress watcher `Removed` events for every verified path before starting unlinks.
    // Remove `last_written` per-file right before each unlink (not upfront) so untouched files
    // left behind by a partial delete keep their saved-version suppression intact.
    let saved_removed = tracker.record_removed_paths(all_paths.iter().map(String::as_str));

    let make_failure = |reason: String,
                        failed_dir: Option<(&Path, &str)>,
                        mut remaining: BTreeSet<String>,
                        deleted: Vec<String>,
                        saved_removed: SavedSuppressionState|
     -> FolderDeleteError {
        if deleted.is_empty() {
            // Nothing was removed; restore prior suppression state so earlier valid entries (e.g.
            // an immediate `POST /api/dir` before an aborted delete) are preserved intact.
            tracker.restore_suppression(saved_removed);
            return FolderDeleteError::Aborted(format!(
                "could not delete folder `{target_rel}` (nothing was deleted): {reason}"
            ));
        }
        if let Some((dir_full, dir_rel)) = failed_dir {
            let mut newly_added = 0usize;
            collect_remaining_dir_entries(dir_full, dir_rel, 0, &mut newly_added, &mut remaining);
        }
        let remaining_vec: Vec<String> = remaining.into_iter().collect();
        // Clear removal suppression on anything left behind so future events on them still fire.
        tracker.clear_removed_paths(remaining_vec.iter().map(String::as_str));
        let del_count = deleted.len();
        let rem_count = remaining_vec.len();
        let error = format!(
            "folder `{target_rel}` was only partially deleted: {reason} ({del_count} deleted, {rem_count} remaining)"
        );
        FolderDeleteError::Partial(PartialDeleteError {
            error,
            partial: true,
            deleted,
            remaining: remaining_vec,
        })
    };

    for dir in &verified.dirs_bottom_up {
        for file in &dir.files {
            match std::fs::symlink_metadata(&file.full_path) {
                Ok(meta) if is_symlink_or_reparse(&meta) || !meta.is_file() => {
                    return Err(make_failure(
                        format!("`{}` changed before it could be deleted", file.rel_posix),
                        Some((&dir.full_path, &dir.rel_posix)),
                        remaining,
                        deleted,
                        saved_removed,
                    ));
                }
                Ok(_) => {}
                Err(e) if e.kind() == io::ErrorKind::NotFound => {
                    if file.is_editable {
                        tracker.remove_written(&file.rel_posix);
                    }
                    remaining.remove(&file.rel_posix);
                    continue;
                }
                Err(err) => {
                    return Err(make_failure(
                        format!("could not inspect `{}`: {err}", file.rel_posix),
                        Some((&dir.full_path, &dir.rel_posix)),
                        remaining,
                        deleted,
                        saved_removed,
                    ));
                }
            }

            let prev_written = if file.is_editable {
                tracker.remove_written(&file.rel_posix)
            } else {
                None
            };
            match std::fs::remove_file(&file.full_path) {
                Ok(()) => {
                    remaining.remove(&file.rel_posix);
                    deleted.push(file.rel_posix.clone());
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => {
                    remaining.remove(&file.rel_posix);
                }
                Err(err) => {
                    if file.is_editable {
                        tracker.restore_written(&file.rel_posix, prev_written);
                    }
                    return Err(make_failure(
                        format!("could not delete `{}`: {err}", file.rel_posix),
                        Some((&dir.full_path, &dir.rel_posix)),
                        remaining,
                        deleted,
                        saved_removed,
                    ));
                }
            }
        }

        on_before_rmdir(&dir.full_path, &dir.rel_posix);

        match std::fs::remove_dir(&dir.full_path) {
            Ok(()) => {
                remaining.remove(&dir.rel_posix);
                deleted.push(dir.rel_posix.clone());
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                remaining.remove(&dir.rel_posix);
            }
            Err(err) => {
                let reason = if is_dir_not_empty_error(&err) {
                    format!(
                        "directory `{}` is no longer empty (a new file appeared concurrently)",
                        dir.rel_posix
                    )
                } else {
                    format!("could not remove directory `{}`: {err}", dir.rel_posix)
                };
                return Err(make_failure(
                    reason,
                    Some((&dir.full_path, &dir.rel_posix)),
                    remaining,
                    deleted,
                    saved_removed,
                ));
            }
        }
    }

    Ok(DeleteResult { deleted })
}

fn is_dir_not_empty_error(err: &io::Error) -> bool {
    if err.kind() == io::ErrorKind::DirectoryNotEmpty {
        return true;
    }
    #[cfg(unix)]
    if matches!(err.raw_os_error(), Some(libc::ENOTEMPTY | libc::EEXIST)) {
        return true;
    }
    #[cfg(windows)]
    if err.raw_os_error() == Some(145) {
        // ERROR_DIR_NOT_EMPTY
        return true;
    }
    false
}

const MAX_REMAINING_REPORT_ENTRIES: usize = 1_000;
const MAX_REMAINING_REPORT_DEPTH: usize = 32;

/// Non-following best-effort bounded scan of entries still inside `dir_full` after a failed
/// `rmdir`, so a newly appeared concurrent file is explicitly named in
/// `PartialDeleteError::remaining` without risking unbounded recursion on a huge moved tree.
///
/// Counts only newly discovered entries (inserted into `out` for the first time) toward
/// [`MAX_REMAINING_REPORT_ENTRIES`] so folders that already have over 1,000 verified remaining
/// entries still report newly appeared blocking files.
fn collect_remaining_dir_entries(
    dir_full: &Path,
    dir_rel: &str,
    depth: usize,
    newly_added: &mut usize,
    out: &mut BTreeSet<String>,
) {
    if depth >= MAX_REMAINING_REPORT_DEPTH || *newly_added >= MAX_REMAINING_REPORT_ENTRIES {
        return;
    }
    let Ok(read_dir) = std::fs::read_dir(dir_full) else {
        return;
    };
    for item in read_dir.flatten() {
        if *newly_added >= MAX_REMAINING_REPORT_ENTRIES {
            break;
        }
        let Ok(name) = item.file_name().into_string() else {
            continue;
        };
        let child_rel = format!("{dir_rel}/{name}");
        if out.insert(child_rel.clone()) {
            *newly_added += 1;
        }
        if *newly_added < MAX_REMAINING_REPORT_ENTRIES
            && let Ok(meta) = item.metadata()
            && !is_symlink_or_reparse(&meta)
            && meta.is_dir()
        {
            collect_remaining_dir_entries(&item.path(), &child_rel, depth + 1, newly_added, out);
        }
    }
}

enum WriteContent {
    Notebook(Vec<Cell>),
    Script(String),
    Text(String),
    Markdown(String),
}

fn read_only_response(rel_posix: &str, reason: ReadOnlyReason) -> Response {
    let detail = match reason {
        ReadOnlyReason::HiddenOrClutterPath => {
            "text and Markdown files under hidden or clutter paths are read-only"
        }
        ReadOnlyReason::Executable => "executable text and Markdown files are read-only",
    };
    (
        StatusCode::FORBIDDEN,
        Json(ApiError::new(format!(
            "cannot save `{rel_posix}`: {detail}"
        ))),
    )
        .into_response()
}

fn validate_create_content(
    kind: DataScriptFileKind,
    cells: Option<Vec<Cell>>,
    text: Option<String>,
) -> Result<String, Response> {
    if cells.is_some() && text.is_some() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ApiError::new("provide either `cells` or `text`, not both")),
        )
            .into_response());
    }
    match kind {
        DataScriptFileKind::Notebook => {
            if text.is_some() {
                return Err((
                    StatusCode::BAD_REQUEST,
                    Json(ApiError::new("`.dsnb` files accept `cells`, not `text`")),
                )
                    .into_response());
            }
            Ok(cells.map(|c| notebook::serialize(&c)).unwrap_or_default())
        }
        DataScriptFileKind::Script => {
            if cells.is_some() {
                return Err((
                    StatusCode::BAD_REQUEST,
                    Json(ApiError::new("`.ds` files accept `text`, not `cells`")),
                )
                    .into_response());
            }
            Ok(text.unwrap_or_default())
        }
    }
}

fn validate_write_content(
    kind: WorkspaceFileKind,
    cells: Option<Vec<Cell>>,
    text: Option<String>,
) -> Result<WriteContent, Response> {
    if cells.is_some() && text.is_some() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ApiError::new("provide either `cells` or `text`, not both")),
        )
            .into_response());
    }
    match kind {
        WorkspaceFileKind::Notebook => match cells {
            Some(cells) => Ok(WriteContent::Notebook(cells)),
            None => Err((
                StatusCode::BAD_REQUEST,
                Json(ApiError::new("saving a `.dsnb` file requires `cells`")),
            )
                .into_response()),
        },
        WorkspaceFileKind::Script => match text {
            Some(text) => Ok(WriteContent::Script(text)),
            None => Err((
                StatusCode::BAD_REQUEST,
                Json(ApiError::new("saving a `.ds` file requires `text`")),
            )
                .into_response()),
        },
        WorkspaceFileKind::Text | WorkspaceFileKind::Markdown => {
            let Some(text) = text else {
                let label = if kind == WorkspaceFileKind::Markdown {
                    "a Markdown file"
                } else {
                    "a text file"
                };
                return Err((
                    StatusCode::BAD_REQUEST,
                    Json(ApiError::new(format!("saving {label} requires `text`"))),
                )
                    .into_response());
            };
            if text.contains('\0') {
                return Err((
                    StatusCode::BAD_REQUEST,
                    Json(ApiError::new(
                        "text file content must not contain NUL bytes",
                    )),
                )
                    .into_response());
            }
            Ok(if kind == WorkspaceFileKind::Markdown {
                WriteContent::Markdown(text)
            } else {
                WriteContent::Text(text)
            })
        }
    }
}

fn disk_matches_request(disk_text: &str, content: &WriteContent) -> bool {
    match content {
        WriteContent::Notebook(req_cells) => {
            let disk_cells = notebook::parse(disk_text).to_cells();
            let norm_req = notebook::normalize_cells(req_cells);
            if disk_cells == norm_req {
                return true;
            }
            // Handle the rare case where a cell had an unclosed fence followed by another cell so
            // the serializer appended a closing fence on the initial save.
            notebook::parse(&notebook::serialize(&norm_req)).to_cells() == disk_cells
        }
        WriteContent::Script(req_text)
        | WriteContent::Text(req_text)
        | WriteContent::Markdown(req_text) => {
            let (disk_body, has_bom) = strip_utf8_bom(disk_text);
            let req_body = if has_bom {
                req_text.strip_prefix(UTF8_BOM).unwrap_or(req_text)
            } else {
                req_text
            };
            normalize_lf(disk_body) == normalize_lf(req_body)
        }
    }
}

fn strip_utf8_bom(text: &str) -> (&str, bool) {
    match text.strip_prefix(UTF8_BOM) {
        Some(rest) => (rest, true),
        None => (text, false),
    }
}

/// Compares `disk_text` and `req_text` ignoring line endings (and a single leading UTF-8 BOM when
/// `disk_text` has one). Returns `None` if the logical text is unchanged; otherwise returns the
/// updated text preserving `disk_text`'s dominant line ending and any leading UTF-8 BOM.
fn apply_text_preservation(disk_text: &str, req_text: &str) -> Option<String> {
    let (disk_body, has_bom) = strip_utf8_bom(disk_text);
    let req_body = if has_bom {
        req_text.strip_prefix(UTF8_BOM).unwrap_or(req_text)
    } else {
        req_text
    };
    let norm_req = normalize_lf(req_body);
    if normalize_lf(disk_body) == norm_req {
        return None;
    }
    let body_with_eol = apply_line_ending(&norm_req, detect_dominant_crlf(disk_body));
    if has_bom {
        let mut out = String::with_capacity(UTF8_BOM.len() + body_with_eol.len());
        out.push_str(UTF8_BOM);
        out.push_str(&body_with_eol);
        Some(out)
    } else {
        Some(body_with_eol)
    }
}

fn normalize_lf(text: &str) -> Cow<'_, str> {
    if !text.contains('\r') {
        return Cow::Borrowed(text);
    }
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            out.push('\n');
        } else {
            out.push(c);
        }
    }
    Cow::Owned(out)
}

fn file_too_large_response(rel_posix: &str) -> Response {
    (
        StatusCode::PAYLOAD_TOO_LARGE,
        Json(ApiError::new(format!(
            "file `{rel_posix}` exceeds the {} MiB editable file size limit",
            MAX_EDITABLE_FILE_BYTES / (1024 * 1024)
        ))),
    )
        .into_response()
}

/// Reads `file` up to [`MAX_EDITABLE_FILE_BYTES`] and decodes it as UTF-8, returning `413` for
/// oversized files and `422` for non-UTF-8 content (and, when `reject_nul` is `true`, for files
/// containing NUL bytes).
fn read_bounded_utf8(
    file: File,
    meta: &Metadata,
    rel_posix: &str,
    reject_nul: bool,
) -> Result<String, Response> {
    if meta.len() > MAX_EDITABLE_FILE_BYTES {
        return Err(file_too_large_response(rel_posix));
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.take(MAX_EDITABLE_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| PathError::Io(e).into_response())?;
    if bytes.len() as u64 > MAX_EDITABLE_FILE_BYTES {
        return Err(file_too_large_response(rel_posix));
    }
    if reject_nul && bytes.contains(&0) {
        return Err((
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(ApiError::new(format!(
                "file `{rel_posix}` is not a text file (it contains NUL bytes)"
            ))),
        )
            .into_response());
    }
    String::from_utf8(bytes).map_err(|_| {
        (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(ApiError::new(format!(
                "file `{rel_posix}` is not valid UTF-8"
            ))),
        )
            .into_response()
    })
}

/// Returns `true` when CRLF (`\r\n`) line endings outnumber bare LF (`\n`) line endings (matching
/// `.dsnb`'s dominant-line-ending rule in `datascript_compiler::notebook`).
fn detect_dominant_crlf(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut crlf = 0usize;
    let mut lf = 0usize;
    for (i, &b) in bytes.iter().enumerate() {
        if b == b'\n' {
            if i > 0 && bytes[i - 1] == b'\r' {
                crlf += 1;
            } else {
                lf += 1;
            }
        }
    }
    crlf > lf
}

/// Converts an LF-normalized string to CRLF when `use_crlf` is `true`, otherwise returns it as LF.
fn apply_line_ending(lf_text: &str, use_crlf: bool) -> String {
    if !use_crlf {
        return lf_text.to_owned();
    }
    let mut out = String::with_capacity(lf_text.len() + lf_text.matches('\n').count());
    for (idx, part) in lf_text.split('\n').enumerate() {
        if idx > 0 {
            out.push_str("\r\n");
        }
        out.push_str(part);
    }
    out
}

/// Atomically writes `bytes` to `dest` via a same-directory temp file, preserving existing Unix
/// rwx permissions (`0o777`) and calling `sync_all()` before renaming into place (WEB_UI.md §2).
///
/// Records the new file's expected version in `tracker` **before** the atomic rename so a
/// concurrent file watcher (M4-10) never observes the rename before `last_written` is updated.
fn write_file_atomic(
    root: &Path,
    dest: &PathBuf,
    resolved: &path_guard::ResolvedPath,
    bytes: &[u8],
    existing_meta: &Metadata,
    tracker: &WorkspaceFiles,
) -> Result<String, PathError> {
    let parent = dest
        .parent()
        .ok_or_else(|| PathError::Invalid("workspace path has no parent directory".into()))?;

    let mut tmp = tempfile::Builder::new()
        .prefix(".ds-tmp-")
        .tempfile_in(parent)
        .map_err(PathError::Io)?;
    tmp.write_all(bytes).map_err(PathError::Io)?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = existing_meta.permissions().mode() & 0o777;
        tmp.as_file()
            .set_permissions(std::fs::Permissions::from_mode(mode))
            .map_err(PathError::Io)?;
    }
    #[cfg(not(unix))]
    let _ = existing_meta;

    tmp.as_file().sync_all().map_err(PathError::Io)?;

    // Re-check parents and leaf right before rename so we refuse if an external process swapped a
    // parent directory or the leaf to a symlink while we were preparing the temp file.
    verify_parent_dirs_exist(root, resolved)?;
    let _ = verify_leaf_is_regular_file(resolved)?;

    // Record the pre-rename version (rename preserves mtime on POSIX/NTFS) before persisting so
    // M4-10's file watcher cannot beat `record_written` after the OS fires the rename event.
    let pre_meta = tmp.as_file().metadata().map_err(PathError::Io)?;
    let pre_version = compute_file_version(&pre_meta, bytes);
    let previous_recorded = tracker.record_written(&resolved.rel_posix, pre_version.clone());

    let persisted = match tmp.persist(dest) {
        Ok(file) => file,
        Err(err) => {
            tracker.restore_written(&resolved.rel_posix, previous_recorded);
            return Err(PathError::Io(err.error));
        }
    };
    let new_meta = persisted.metadata().map_err(PathError::Io)?;
    let new_version = compute_file_version(&new_meta, bytes);
    if new_version != pre_version {
        tracker.record_written(&resolved.rel_posix, new_version.clone());
    }
    Ok(new_version)
}

fn join_error_response(err: tokio::task::JoinError) -> Response {
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        Json(ApiError::new(format!("internal file task failed: {err}"))),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_lf_handles_crlf_and_lone_cr() {
        assert_eq!(normalize_lf("a\nb\n"), "a\nb\n");
        assert_eq!(normalize_lf("a\r\nb\r\n"), "a\nb\n");
        assert_eq!(normalize_lf("a\rb\r\nc"), "a\nb\nc");
    }

    #[test]
    fn dominant_line_ending_and_apply_preserve_crlf() {
        assert!(detect_dominant_crlf("a\r\nb\r\n"));
        assert!(detect_dominant_crlf("a\r\nb\r\nc\n"));
        assert!(!detect_dominant_crlf("a\nb\n"));
        assert!(!detect_dominant_crlf("a\r\nb\n"));
        assert!(!detect_dominant_crlf("single line"));

        assert_eq!(apply_line_ending("a\nb\n", true), "a\r\nb\r\n");
        assert_eq!(apply_line_ending("a\nb\n", false), "a\nb\n");
        assert_eq!(apply_line_ending("single", true), "single");
    }

    #[test]
    fn text_preservation_keeps_bom_and_crlf_and_skips_noops() {
        // Unchanged CRLF + BOM -> None (no-op).
        assert_eq!(
            apply_text_preservation("\u{FEFF}a\r\nb\r\n", "a\nb\n"),
            None
        );
        assert_eq!(
            apply_text_preservation("\u{FEFF}a\r\nb\r\n", "\u{FEFF}a\nb\n"),
            None
        );
        // Changed CRLF + BOM -> preserves both BOM (single) and CRLF.
        assert_eq!(
            apply_text_preservation("\u{FEFF}a\r\nb\r\n", "a\nc\n"),
            Some("\u{FEFF}a\r\nc\r\n".to_owned())
        );
        assert_eq!(
            apply_text_preservation("\u{FEFF}a\r\nb\r\n", "\u{FEFF}a\nc\n"),
            Some("\u{FEFF}a\r\nc\r\n".to_owned())
        );
        // BOM + LF -> preserves BOM and LF.
        assert_eq!(
            apply_text_preservation("\u{FEFF}a\nb\n", "a\nc\n"),
            Some("\u{FEFF}a\nc\n".to_owned())
        );
        // BOM-only file edited -> preserves BOM.
        assert_eq!(
            apply_text_preservation("\u{FEFF}", "hello\n"),
            Some("\u{FEFF}hello\n".to_owned())
        );
        assert_eq!(apply_text_preservation("\u{FEFF}", ""), None);
        // Plain LF file without BOM -> no BOM added.
        assert_eq!(
            apply_text_preservation("a\nb\n", "a\nc\n"),
            Some("a\nc\n".to_owned())
        );
    }

    #[test]
    fn workspace_files_tracks_last_written_version_per_path() {
        let tracker = WorkspaceFiles::new();
        assert!(!tracker.has_last_written("a.dsnb"));
        assert!(!tracker.is_last_written("a.dsnb", "v1:1:abc"));
        assert_eq!(tracker.last_written_version("a.dsnb"), None);

        tracker.record_written("a.dsnb", "v1:1:abc".into());
        assert!(tracker.has_last_written("a.dsnb"));
        assert!(tracker.is_last_written("a.dsnb", "v1:1:abc"));
        assert!(!tracker.is_last_written("a.dsnb", "v1:2:def"));
        assert!(!tracker.has_last_written("b.dsnb"));
        assert!(!tracker.is_last_written("b.dsnb", "v1:1:abc"));

        tracker.record_written("a.dsnb", "v1:2:def".into());
        assert!(tracker.has_last_written("a.dsnb"));
        assert!(!tracker.is_last_written("a.dsnb", "v1:1:abc"));
        assert!(tracker.is_last_written("a.dsnb", "v1:2:def"));

        tracker.remove_written("a.dsnb");
        assert!(!tracker.has_last_written("a.dsnb"));
        assert!(!tracker.is_last_written("a.dsnb", "v1:2:def"));
        assert_eq!(tracker.last_written_version("a.dsnb"), None);
    }

    #[test]
    fn compute_file_version_changes_when_content_differs_with_same_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.ds");
        std::fs::write(&path, "let x = 1;").unwrap();
        let meta = std::fs::metadata(&path).unwrap();
        let v1 = compute_file_version(&meta, b"let x = 1;");
        let v2 = compute_file_version(&meta, b"let x = 2;");
        assert_ne!(v1, v2);
        assert_eq!(v1, compute_file_version(&meta, b"let x = 1;"));
    }

    #[test]
    fn apply_probe_outcomes_drops_vanished_entries_and_preserves_order() {
        let make = |name: &str, kind: FileEntryKind| FileEntry {
            name: name.to_owned(),
            path: name.to_owned(),
            kind,
            size_bytes: if kind == FileEntryKind::Directory {
                None
            } else {
                Some(10)
            },
            is_hidden: false,
            version: None,
            probed: None,
        };
        let entries = vec![
            make("dir", FileEntryKind::Directory),
            make("a.txt", FileEntryKind::Other),
            make("vanished.txt", FileEntryKind::Other),
            make("b.md", FileEntryKind::Other),
            make("symlinked.txt", FileEntryKind::Other),
        ];
        let out = apply_probe_outcomes(
            entries,
            vec![
                (1, ProbeOutcome::Probed(FileEntryKind::Text)),
                (2, ProbeOutcome::Skip),
                (3, ProbeOutcome::Probed(FileEntryKind::Markdown)),
                (4, ProbeOutcome::Skip),
            ],
        );
        let summary: Vec<(&str, FileEntryKind)> =
            out.iter().map(|e| (e.name.as_str(), e.kind)).collect();
        assert_eq!(
            summary,
            vec![
                ("dir", FileEntryKind::Directory),
                ("a.txt", FileEntryKind::Text),
                ("b.md", FileEntryKind::Markdown),
            ]
        );
    }

    #[tokio::test]
    async fn list_directory_skips_dataless_and_enforces_deterministic_probe_cap() {
        let dir = tempfile::tempdir().unwrap();
        let root = crate::strip_verbatim(&std::fs::canonicalize(dir.path()).unwrap());

        std::fs::create_dir(root.join("alpha_dir")).unwrap();
        std::fs::write(root.join("01_nb.dsnb"), "```ds\nlet x = 1;\n```\n").unwrap();
        std::fs::write(root.join("02_data.csv"), "a,b\n1,2\n").unwrap();
        // 25-byte files simulate macOS `SF_DATALESS` placeholders via the metadata predicate.
        const EVICTED_BODY: &str = "evicted_cloud_placeholder";
        std::fs::write(root.join("a_cloud.txt"), EVICTED_BODY).unwrap();
        std::fs::write(root.join("b_cloud.md"), EVICTED_BODY).unwrap();
        // Local unclassified files (sorted order: c_first.md, d_second.txt, e_third.txt).
        std::fs::write(root.join("c_first.md"), "# First\n").unwrap();
        std::fs::write(root.join("d_second.txt"), "second\n").unwrap();
        std::fs::write(root.join("e_third.txt"), "third\n").unwrap();

        fn simulated_dataless(meta: &Metadata) -> bool {
            meta.len() == EVICTED_BODY.len() as u64
        }

        fn panic_on_skipped_probe(name: &str, path: &Path) -> ProbeOutcome {
            assert!(
                !matches!(name, "a_cloud.txt" | "b_cloud.md" | "e_third.txt"),
                "must not open dataless or past-cap file `{name}` during listing"
            );
            probe_unclassified_file(name, path)
        }

        let resolved = parse_workspace_path(&root, "", true).unwrap();
        let res = list_directory_impl(
            root.clone(),
            resolved,
            false,
            2,
            simulated_dataless,
            panic_on_skipped_probe,
        )
        .await
        .unwrap();

        let kinds: Vec<(&str, FileEntryKind, Option<bool>)> = res
            .entries
            .iter()
            .map(|e| (e.name.as_str(), e.kind, e.probed))
            .collect();
        assert_eq!(
            kinds,
            vec![
                ("alpha_dir", FileEntryKind::Directory, None),
                ("01_nb.dsnb", FileEntryKind::Notebook, None),
                ("02_data.csv", FileEntryKind::Data, None),
                // Dataless files are classified as `Other` with `probed: false` without opening or consuming budget.
                ("a_cloud.txt", FileEntryKind::Other, Some(false)),
                ("b_cloud.md", FileEntryKind::Other, Some(false)),
                // First 2 non-dataless unclassified files in sorted order are probed (`probed` omitted).
                ("c_first.md", FileEntryKind::Markdown, None),
                ("d_second.txt", FileEntryKind::Text, None),
                // Beyond `max_probes = 2`: left as `Other` with `probed: false` without opening.
                ("e_third.txt", FileEntryKind::Other, Some(false)),
            ]
        );
        // Verify JSON wire format: `probed: false` appears only on unprobed entries.
        let json = serde_json::to_value(&res).unwrap();
        let entries_json = json["entries"].as_array().unwrap();
        assert_eq!(entries_json[3]["probed"], serde_json::json!(false));
        assert_eq!(entries_json[7]["probed"], serde_json::json!(false));
        assert!(entries_json[0].get("probed").is_none());
        assert!(entries_json[6].get("probed").is_none());
    }

    #[tokio::test]
    async fn list_directory_concurrent_probe_fanout_preserves_order_and_kinds() {
        let dir = tempfile::tempdir().unwrap();
        let root = crate::strip_verbatim(&std::fs::canonicalize(dir.path()).unwrap());

        std::fs::create_dir(root.join("sub")).unwrap();
        std::fs::write(root.join("orders.csv"), "a\n1\n").unwrap();
        std::fs::write(root.join("nb.dsnb"), "```ds\nlet x = 1;\n```\n").unwrap();

        // Create > INLINE_LISTING_PROBE_THRESHOLD unclassified files so the concurrent fan-out
        // branch executes.
        let count = INLINE_LISTING_PROBE_THRESHOLD + 20;
        for i in 0..count {
            match i % 3 {
                0 => std::fs::write(root.join(format!("item_{i:03}.txt")), "hello\n").unwrap(),
                1 => std::fs::write(root.join(format!("item_{i:03}.md")), "# Heading\n").unwrap(),
                _ => {
                    std::fs::write(root.join(format!("item_{i:03}.bin")), b"\x00\x01\x02").unwrap()
                }
            }
        }

        let resolved = parse_workspace_path(&root, "", true).unwrap();
        let res = list_directory_impl(
            root.clone(),
            resolved,
            false,
            MAX_TEXT_PROBES_PER_LISTING,
            is_dataless_file,
            probe_unclassified_file,
        )
        .await
        .unwrap();

        assert_eq!(res.entries.len(), count + 3);
        assert_eq!(res.entries[0].name, "sub");
        assert_eq!(res.entries[0].kind, FileEntryKind::Directory);

        // Verify sorted order and exact classification for every generated file.
        for i in 0..count {
            let (name, expected_kind) = match i % 3 {
                0 => (format!("item_{i:03}.txt"), FileEntryKind::Text),
                1 => (format!("item_{i:03}.md"), FileEntryKind::Markdown),
                _ => (format!("item_{i:03}.bin"), FileEntryKind::Other),
            };
            let entry = res.entries.iter().find(|e| e.name == name).unwrap();
            assert_eq!(entry.kind, expected_kind, "{name}");
        }
        let file_names: Vec<&str> = res
            .entries
            .iter()
            .skip(1)
            .map(|e| e.name.as_str())
            .collect();
        let mut sorted = file_names.clone();
        sorted.sort_by(|a, b| {
            a.to_ascii_lowercase()
                .cmp(&b.to_ascii_lowercase())
                .then_with(|| a.cmp(b))
        });
        assert_eq!(file_names, sorted);
    }

    #[tokio::test]
    async fn list_directory_probes_visible_files_before_hidden_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = crate::strip_verbatim(&std::fs::canonicalize(dir.path()).unwrap());

        // Dotfiles sort alphabetically before visible names, but visible files must get probe
        // budget first so `includeHidden=true` never flips visible files from text/md to `Other`.
        std::fs::write(root.join(".a_env"), "KEY=1\n").unwrap();
        std::fs::write(root.join(".b_secret.md"), "# Secret\n").unwrap();
        std::fs::write(root.join("notes.txt"), "visible text\n").unwrap();
        std::fs::write(root.join("README.md"), "# Visible\n").unwrap();

        // With `max_probes = 2`, both visible files get probed and neither hidden file steals
        // their budget.
        let resolved = parse_workspace_path(&root, "", true).unwrap();
        let res_two = list_directory_impl(
            root.clone(),
            resolved.clone(),
            true,
            2,
            is_dataless_file,
            probe_unclassified_file,
        )
        .await
        .unwrap();
        let kinds_two: Vec<(&str, FileEntryKind, Option<bool>)> = res_two
            .entries
            .iter()
            .map(|e| (e.name.as_str(), e.kind, e.probed))
            .collect();
        assert_eq!(
            kinds_two,
            vec![
                (".a_env", FileEntryKind::Other, Some(false)),
                (".b_secret.md", FileEntryKind::Other, Some(false)),
                ("notes.txt", FileEntryKind::Text, None),
                ("README.md", FileEntryKind::Markdown, None),
            ]
        );

        // With `max_probes = 3`, the remaining 1 probe goes to the first hidden file in sorted
        // order (`.a_env`), while `.b_secret.md` stays `Other` with `probed: false`.
        let res_three = list_directory_impl(
            root,
            resolved,
            true,
            3,
            is_dataless_file,
            probe_unclassified_file,
        )
        .await
        .unwrap();
        let kinds_three: Vec<(&str, FileEntryKind, Option<bool>)> = res_three
            .entries
            .iter()
            .map(|e| (e.name.as_str(), e.kind, e.probed))
            .collect();
        assert_eq!(
            kinds_three,
            vec![
                (".a_env", FileEntryKind::Text, None),
                (".b_secret.md", FileEntryKind::Other, Some(false)),
                ("notes.txt", FileEntryKind::Text, None),
                ("README.md", FileEntryKind::Markdown, None),
            ]
        );
    }

    #[tokio::test]
    async fn list_directory_marks_probe_io_errors_as_unprobed() {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        std::fs::write(root.join("flaky.txt"), "hello\n").unwrap();
        std::fs::write(root.join("ok.txt"), "world\n").unwrap();

        fn simulated_io_error(name: &str, path: &Path) -> ProbeOutcome {
            if name == "flaky.txt" {
                return ProbeOutcome::Unprobed;
            }
            probe_unclassified_file(name, path)
        }

        let resolved = parse_workspace_path(&root, "", true).unwrap();
        let res = list_directory_impl(
            root,
            resolved,
            false,
            MAX_TEXT_PROBES_PER_LISTING,
            is_dataless_file,
            simulated_io_error,
        )
        .await
        .unwrap();
        let summary: Vec<(&str, FileEntryKind, Option<bool>)> = res
            .entries
            .iter()
            .map(|e| (e.name.as_str(), e.kind, e.probed))
            .collect();
        assert_eq!(
            summary,
            vec![
                ("flaky.txt", FileEntryKind::Other, Some(false)),
                ("ok.txt", FileEntryKind::Text, None),
            ]
        );
    }

    #[test]
    fn delete_verified_folder_bottom_up_reports_partial_delete_on_concurrent_new_file() {
        let dir = tempfile::tempdir().unwrap();
        let root = crate::strip_verbatim(&std::fs::canonicalize(dir.path()).unwrap());

        std::fs::create_dir_all(root.join("work/sub")).unwrap();
        std::fs::write(root.join("work/sub/a.dsnb"), "```ds\nlet a = 1;\n```\n").unwrap();
        std::fs::write(root.join("work/b.ds"), "let b = 2;\n").unwrap();

        let target = parse_workspace_path(&root, "work", false).unwrap();
        let verified = verify_safe_folder_tree(&root, &target, "delete").unwrap();
        let tracker = WorkspaceFiles::new();
        tracker.record_written("work/sub/a.dsnb", "v-a".into());
        tracker.record_written("work/b.ds", "v-b".into());

        // Simulate a concurrent external file appearing inside `work/sub` right after its verified
        // files are unlinked and right before `rmdir("work/sub")`.
        let FolderDeleteError::Partial(err) = delete_verified_folder_bottom_up(
            &target.rel_posix,
            &verified,
            &tracker,
            |dir_full, dir_rel| {
                if dir_rel == "work/sub" {
                    std::fs::write(dir_full.join("concurrent.csv"), "x\n1\n").unwrap();
                }
            },
        )
        .expect_err("expected partial delete error") else {
            panic!("expected FolderDeleteError::Partial");
        };

        assert!(err.partial);
        assert_eq!(err.deleted, vec!["work/sub/a.dsnb".to_owned()]);
        assert!(
            err.remaining
                .contains(&"work/sub/concurrent.csv".to_owned()),
            "expected newly appeared file in remaining: {:?}",
            err.remaining
        );
        assert!(err.remaining.contains(&"work/sub".to_owned()));
        assert!(err.remaining.contains(&"work/b.ds".to_owned()));
        assert!(err.remaining.contains(&"work".to_owned()));

        // Already-unlinked file stays deleted; unvisited files and directories remain untouched.
        assert!(!root.join("work/sub/a.dsnb").exists());
        assert!(root.join("work/sub/concurrent.csv").exists());
        assert!(root.join("work/b.ds").exists());

        // Watcher suppression stays set for deleted items and is cleared for remaining items;
        // `last_written` is cleared only for deleted files and preserved for untouched files.
        assert!(tracker.is_recently_removed("work/sub/a.dsnb"));
        assert!(!tracker.is_recently_removed("work/b.ds"));
        assert!(!tracker.is_recently_removed("work/sub"));
        assert!(!tracker.is_recently_removed("work"));
        assert!(!tracker.has_last_written("work/sub/a.dsnb"));
        assert!(tracker.has_last_written("work/b.ds"));
    }

    #[test]
    fn restore_suppression_preserves_prior_entry_on_failed_retry() {
        let tracker = WorkspaceFiles::new();
        let _initial = tracker.record_created_paths(["drafts"]);
        assert!(tracker.is_recently_created("drafts"));

        // A subsequent operation records the same path and rolls back; the prior suppression entry
        // must remain active rather than being erased.
        let saved = tracker.record_created_paths(["drafts", "drafts/other"]);
        tracker.restore_suppression(saved);
        assert!(tracker.is_recently_created("drafts"));
        assert!(!tracker.is_recently_created("drafts/other"));
    }

    #[cfg(unix)]
    #[test]
    fn fallback_rename_no_replace_supports_files_no_clobber_and_refuses_folders() {
        let dir = tempfile::tempdir().unwrap();
        let root = crate::strip_verbatim(&std::fs::canonicalize(dir.path()).unwrap());

        let src = root.join("src.ds");
        let dst = root.join("dst.ds");
        let existing = root.join("existing.ds");
        std::fs::write(&src, "let a = 1;\n").unwrap();
        std::fs::write(&existing, "let keep = 99;\n").unwrap();

        // Refuses overwriting an existing file.
        let err =
            path_guard::fallback_rename_no_replace(&src, &existing, false, "src.ds", "existing.ds")
                .unwrap_err();
        assert!(matches!(err, PathError::AlreadyExists(_)), "{err:?}");
        assert_eq!(
            std::fs::read_to_string(&existing).unwrap(),
            "let keep = 99;\n"
        );
        assert!(src.exists());

        // Succeeds via hard_link + unlink when destination does not exist.
        path_guard::fallback_rename_no_replace(&src, &dst, false, "src.ds", "dst.ds").unwrap();
        assert!(!src.exists());
        assert_eq!(std::fs::read_to_string(&dst).unwrap(), "let a = 1;\n");

        // Refuses folder rename cleanly (folders cannot be hard-linked).
        let folder_src = root.join("dir_a");
        let folder_dst = root.join("dir_b");
        std::fs::create_dir(&folder_src).unwrap();
        let err = path_guard::fallback_rename_no_replace(
            &folder_src,
            &folder_dst,
            true,
            "dir_a",
            "dir_b",
        )
        .unwrap_err();
        assert!(matches!(err, PathError::Unsupported(_)), "{err:?}");
        assert!(folder_src.exists());
        assert!(!folder_dst.exists());
    }

    #[cfg(unix)]
    #[test]
    fn verify_folder_rejects_backslash_filenames_and_in_root_dir_symlinks() {
        use std::os::unix::fs::symlink;

        let dir = tempfile::tempdir().unwrap();
        let root = crate::strip_verbatim(&std::fs::canonicalize(dir.path()).unwrap());

        // 1. Folder containing a Unix filename with `\` (hidden from `GET /api/files` and
        //    rejected by `parse_workspace_path`) must be refused before delete or rename.
        std::fs::create_dir(root.join("backslash_dir")).unwrap();
        std::fs::write(root.join("backslash_dir/good.dsnb"), "# ok\n").unwrap();
        std::fs::write(
            root.join("backslash_dir").join(r"bad\name.ds"),
            "let x = 1;\n",
        )
        .unwrap();
        let resolved = parse_workspace_path(&root, "backslash_dir", false).unwrap();
        let err = verify_safe_folder_tree(&root, &resolved, "delete").unwrap_err();
        match err {
            PathError::Forbidden(msg) => {
                assert!(msg.contains(r"bad\name.ds"), "{msg}");
            }
            other => panic!("expected Forbidden, got {other:?}"),
        }

        // 2. An in-root directory symlink (`link_dir -> real_safe`) must be rejected by
        //    `verify_existing_dir` before any `resolve_canonical_existing_path` call so a
        //    TOCTOU swap can never redirect folder rename/delete onto `real_safe`.
        std::fs::create_dir(root.join("real_safe")).unwrap();
        std::fs::write(root.join("real_safe/a.dsnb"), "# safe\n").unwrap();
        symlink(root.join("real_safe"), root.join("link_dir")).unwrap();
        let link_resolved = parse_workspace_path(&root, "link_dir", false).unwrap();
        let err = verify_existing_dir(&root, &link_resolved).unwrap_err();
        assert!(matches!(err, PathError::Forbidden(_)), "{err:?}");
    }

    #[test]
    fn delete_verified_folder_bottom_up_returns_non_partial_error_when_nothing_deleted() {
        let dir = tempfile::tempdir().unwrap();
        let root = crate::strip_verbatim(&std::fs::canonicalize(dir.path()).unwrap());

        // Case 1: empty folder fails `rmdir` because a concurrent file appeared before any unlink.
        std::fs::create_dir_all(root.join("empty_work")).unwrap();
        let target = parse_workspace_path(&root, "empty_work", false).unwrap();
        let verified = verify_safe_folder_tree(&root, &target, "delete").unwrap();
        let tracker = WorkspaceFiles::new();
        // Pre-record a recent creation entry to verify an aborted zero-deleted folder delete
        // restores prior suppression state rather than erasing it.
        let _ = tracker.record_created_paths(["empty_work"]);

        let err = delete_verified_folder_bottom_up(
            &target.rel_posix,
            &verified,
            &tracker,
            |dir_full, _dir_rel| {
                std::fs::write(dir_full.join("blocker.csv"), "a\n1\n").unwrap();
            },
        )
        .expect_err("expected aborted delete error");

        match err {
            FolderDeleteError::Aborted(msg) => {
                assert!(msg.contains("nothing was deleted"), "{msg}");
                assert!(msg.contains("empty_work"), "{msg}");
            }
            FolderDeleteError::Partial(p) => {
                panic!("expected non-partial FolderDeleteError::Aborted, got Partial: {p:?}");
            }
        }
        // Removal suppression must be cleared and the prior creation suppression entry restored.
        assert!(!tracker.is_recently_removed("empty_work"));
        assert!(tracker.is_recently_created("empty_work"));

        // Case 2: first verified file is replaced with a directory before any unlink occurs.
        std::fs::create_dir_all(root.join("first_fail")).unwrap();
        std::fs::write(root.join("first_fail/a.dsnb"), "# a\n").unwrap();
        let target2 = parse_workspace_path(&root, "first_fail", false).unwrap();
        let verified2 = verify_safe_folder_tree(&root, &target2, "delete").unwrap();
        // Swap `a.dsnb` to a directory between phase 1 and phase 2.
        std::fs::remove_file(root.join("first_fail/a.dsnb")).unwrap();
        std::fs::create_dir(root.join("first_fail/a.dsnb")).unwrap();

        let err2 =
            delete_verified_folder_bottom_up(&target2.rel_posix, &verified2, &tracker, |_, _| {})
                .expect_err("expected aborted delete error");

        match err2 {
            FolderDeleteError::Aborted(msg) => {
                assert!(msg.contains("nothing was deleted"), "{msg}");
                assert!(msg.contains("first_fail/a.dsnb"), "{msg}");
            }
            FolderDeleteError::Partial(p) => {
                panic!("expected non-partial FolderDeleteError::Aborted, got Partial: {p:?}");
            }
        }
        assert!(!tracker.is_recently_removed("first_fail"));
        assert!(!tracker.is_recently_removed("first_fail/a.dsnb"));
    }

    #[test]
    fn delete_verified_folder_bottom_up_reports_concurrent_file_with_over_1000_verified_entries() {
        let dir = tempfile::tempdir().unwrap();
        let root = crate::strip_verbatim(&std::fs::canonicalize(dir.path()).unwrap());

        // Create > MAX_REMAINING_REPORT_ENTRIES (1,000) verified files in `big/` plus a nested
        // `big/sub/a.dsnb` that gets unlinked first before a concurrent blocking file appears.
        std::fs::create_dir_all(root.join("big/sub")).unwrap();
        std::fs::write(root.join("big/sub/a.dsnb"), "# sub\n").unwrap();
        for i in 0..(MAX_REMAINING_REPORT_ENTRIES + 50) {
            std::fs::write(root.join(format!("big/file_{i:04}.ds")), "let x = 1;\n").unwrap();
        }

        let target = parse_workspace_path(&root, "big", false).unwrap();
        let verified = verify_safe_folder_tree(&root, &target, "delete").unwrap();
        let tracker = WorkspaceFiles::new();

        let FolderDeleteError::Partial(err) = delete_verified_folder_bottom_up(
            &target.rel_posix,
            &verified,
            &tracker,
            |dir_full, dir_rel| {
                if dir_rel == "big/sub" {
                    std::fs::write(dir_full.join("concurrent_blocker.csv"), "k\n1\n").unwrap();
                }
            },
        )
        .expect_err("expected partial delete error") else {
            panic!("expected FolderDeleteError::Partial");
        };

        assert!(err.partial);
        assert_eq!(err.deleted, vec!["big/sub/a.dsnb".to_owned()]);
        assert!(
            err.remaining.len() > MAX_REMAINING_REPORT_ENTRIES,
            "expected >1,000 remaining entries, got {}",
            err.remaining.len()
        );
        assert!(
            err.remaining
                .contains(&"big/sub/concurrent_blocker.csv".to_owned()),
            "newly appeared blocking file must still be reported even when >1,000 verified entries remain"
        );
    }

    #[test]
    fn collect_remaining_dir_entries_caps_newly_discovered_entries_separately() {
        let dir = tempfile::tempdir().unwrap();
        let root = crate::strip_verbatim(&std::fs::canonicalize(dir.path()).unwrap());
        let folder = root.join("overflow");
        std::fs::create_dir_all(&folder).unwrap();
        for i in 0..(MAX_REMAINING_REPORT_ENTRIES + 25) {
            std::fs::write(folder.join(format!("new_{i:04}.txt")), "x").unwrap();
        }

        let mut out: BTreeSet<String> = (0..500)
            .map(|i| format!("existing/pre_{i:04}.ds"))
            .collect();
        let initial_len = out.len();
        let mut newly_added = 0usize;
        collect_remaining_dir_entries(&folder, "overflow", 0, &mut newly_added, &mut out);

        assert_eq!(newly_added, MAX_REMAINING_REPORT_ENTRIES);
        assert_eq!(out.len(), initial_len + MAX_REMAINING_REPORT_ENTRIES);
    }
}
