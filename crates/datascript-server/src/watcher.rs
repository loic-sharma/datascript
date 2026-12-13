//! Workspace file watcher and schema-cache invalidation (WEB_UI.md §2, §4.1, §6; M4-10, M4-35).
//!
//! Recursively watches the canonical workspace root with [`notify`], coalesces bursts of OS
//! events, invalidates [`Session`]'s schema cache on external file changes, and broadcasts
//! [`WorkspaceChangedEvent`]s to connected `WS /api/ws` clients.
//!
//! OS watcher events caused by server HTTP mutations (`PUT /api/file`, `POST /api/file`,
//! `POST /api/dir`, `PATCH /api/file`, `DELETE /api/file`) are suppressed here so the OS watcher
//! never emits duplicate external notifications for them; instead, committed HTTP mutations
//! broadcast directly via [`BroadcastWorkspaceEvent::server_mutation`] to every connected WS
//! client whose `?clientId=` differs from the request's `X-DataScript-Client-Id` header:
//! 1. Temporary `.ds-tmp-*` files created during atomic saves are ignored.
//! 2. Directory `Modify` events that are not renames (e.g. parent-directory mtime bumps caused by
//!    temp-file renames) are ignored.
//! 3. For writable editable files (`.dsnb`, `.ds`, and writable UTF-8 text/Markdown files), the
//!    watcher acquires `WorkspaceFiles::lock_for(path)` before reading the file and computing its
//!    version, and drops any event whose resulting version matches `WorkspaceFiles::is_last_written`.
//!    Read-only text/Markdown paths (hidden/clutter segments or Unix executable files with no
//!    `last_written` entry), oversized files, and macOS `SF_DATALESS` files skip full-file hashing
//!    and emit `version: None`.

use std::collections::{BTreeMap, HashMap};
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::http::HeaderMap;
use futures::stream::{self, StreamExt};
use notify::event::{ModifyKind, RenameMode};
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use tokio::sync::{broadcast, mpsc};

use crate::AppState;
use crate::files::{MAX_EDITABLE_FILE_BYTES, compute_file_version};
use crate::path_guard::{
    PathError, editable_file_kind, is_data_file_path, is_dataless_file, is_executable_file,
    is_hidden_or_clutter_path, is_symlink_or_reparse, is_text_bytes, open_existing_file_nofollow,
    parse_workspace_path, read_text_check_prefix, verify_parent_dirs_exist,
};

/// Coalescing debounce window for bursts of OS file-watch events.
const DEBOUNCE_WINDOW: Duration = Duration::from_millis(50);

/// Maximum latency before flushing even under continuous writes.
const MAX_COALESCE_WAIT: Duration = Duration::from_millis(200);

/// Maximum distinct paths buffered in one coalesced burst before collapsing to `rescan: true`
/// (guards against huge `tar xf` or `git checkout` bursts).
const MAX_BATCH_PATHS: usize = 256;

/// Maximum number of paths evaluated concurrently during one watcher batch flush, bounding disk
/// I/O, SHA-256 hashing concurrency, and transient memory (at most `4 × MAX_EDITABLE_FILE_BYTES` =
/// 64 MiB even if every concurrent file is a maximum-size writable text file).
const MAX_CONCURRENT_WATCH_EVALS: usize = 4;

/// How long a previously observed plain `venv/` directory (identified by `venv/pyvenv.cfg`) stays
/// in the watcher's filter set after the directory disappears from disk, so trailing OS removal
/// events from `rm -rf venv` are still suppressed after `pyvenv.cfg` is deleted.
const VENV_REMOVAL_GRACE: Duration = Duration::from_secs(2);

/// Broadcast channel capacity for [`BroadcastWorkspaceEvent`]s delivered to WebSocket clients.
pub(crate) const WORKSPACE_EVENTS_CAPACITY: usize = 64;

/// HTTP request header identifying the originating browser window/client on mutating `/api/file`
/// and `/api/dir` routes so `WS /api/ws` suppresses self-echoes for that client while broadcasting
/// workspace changes to every other connected window (M4-35).
pub const CLIENT_ID_HEADER: &str = "x-datascript-client-id";

/// Maximum accepted byte length for a client identifier (`?clientId=` / `X-DataScript-Client-Id`).
const MAX_CLIENT_ID_LEN: usize = 128;

/// Validates and normalizes a client identifier (`?clientId=` on `WS /api/ws` or
/// `X-DataScript-Client-Id` on mutating file/dir HTTP routes).
///
/// Accepts non-empty ASCII identifiers up to 128 bytes composed of `[A-Za-z0-9._-]`; empty or
/// malformed values are treated as absent (`None`).
pub(crate) fn normalize_client_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_CLIENT_ID_LEN {
        return None;
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return None;
    }
    Some(trimmed.to_owned())
}

/// Extracts and validates the optional [`CLIENT_ID_HEADER`] from an HTTP request's headers.
pub(crate) fn extract_client_id(headers: &HeaderMap) -> Option<String> {
    headers
        .get(CLIENT_ID_HEADER)
        .and_then(|v| v.to_str().ok())
        .and_then(normalize_client_id)
}

/// Origin of a broadcast workspace change, determining which `WS /api/ws` connections receive it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum BroadcastOrigin {
    /// External filesystem change observed by the OS watcher: delivered to every connected client.
    External,
    /// Server HTTP mutation initiated by `origin_client_id` (`X-DataScript-Client-Id`, or `None`
    /// when omitted): suppressed for any WS client with the matching `?clientId=` and delivered to
    /// every other connected client.
    ServerMutation { origin_client_id: Option<String> },
}

/// Internal broadcast envelope carried on `AppState::workspace_events`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct BroadcastWorkspaceEvent {
    pub(crate) event: WorkspaceChangedEvent,
    pub(crate) origin: BroadcastOrigin,
}

impl BroadcastWorkspaceEvent {
    pub(crate) fn external(event: WorkspaceChangedEvent) -> Self {
        Self {
            event,
            origin: BroadcastOrigin::External,
        }
    }

    /// Constructs a server-mutation broadcast from a list of **distinct** path changes.
    /// Collapses bursts exceeding [`MAX_BATCH_PATHS`] into `rescan: true`.
    pub(crate) fn server_mutation(
        changes: Vec<WorkspaceFileChange>,
        origin_client_id: Option<String>,
    ) -> Option<Self> {
        Self::server_mutation_with_rescan_changes(changes, Vec::new(), origin_client_id)
    }

    /// Constructs a server-mutation broadcast for a folder rename, collapsing bursts exceeding
    /// [`MAX_BATCH_PATHS`] into `rescan: true` while preserving the top-level folder rename pair
    /// (`old_dir` removed + `new_dir` created with `renamedFrom`) so other windows can remap open
    /// tabs under the renamed folder before rescanning (M4-37).
    pub(crate) fn server_folder_rename(
        old_dir: String,
        new_dir: String,
        changes: Vec<WorkspaceFileChange>,
        origin_client_id: Option<String>,
    ) -> Option<Self> {
        let mut rescan_changes = vec![
            WorkspaceFileChange {
                path: old_dir.clone(),
                kind: FileChangeKind::Removed,
                version: None,
                renamed_from: None,
            },
            WorkspaceFileChange {
                path: new_dir,
                kind: FileChangeKind::Created,
                version: None,
                renamed_from: Some(old_dir),
            },
        ];
        rescan_changes.sort_by(|a, b| a.path.cmp(&b.path));
        Self::server_mutation_with_rescan_changes(changes, rescan_changes, origin_client_id)
    }

    fn server_mutation_with_rescan_changes(
        mut changes: Vec<WorkspaceFileChange>,
        rescan_changes: Vec<WorkspaceFileChange>,
        origin_client_id: Option<String>,
    ) -> Option<Self> {
        if changes.is_empty() {
            return None;
        }
        changes.sort_by(|a, b| a.path.cmp(&b.path));
        debug_assert!(
            changes.windows(2).all(|w| w[0].path != w[1].path),
            "server_mutation expects distinct paths: {changes:?}"
        );
        changes.dedup_by(|a, b| a.path == b.path);
        let event = if changes.len() > MAX_BATCH_PATHS {
            WorkspaceChangedEvent {
                changes: rescan_changes,
                rescan: true,
            }
        } else {
            WorkspaceChangedEvent {
                changes,
                rescan: false,
            }
        };
        Some(Self {
            event,
            origin: BroadcastOrigin::ServerMutation { origin_client_id },
        })
    }

    /// Filters this broadcast for one WebSocket client (`ws_client_id`), returning `None` only when
    /// both the mutation and the socket carry the same client ID.
    pub(crate) fn for_client(&self, ws_client_id: Option<&str>) -> Option<WorkspaceChangedEvent> {
        match &self.origin {
            BroadcastOrigin::External => Some(self.event.clone()),
            BroadcastOrigin::ServerMutation { origin_client_id } => {
                if matches!(
                    (origin_client_id.as_deref(), ws_client_id),
                    (Some(origin), Some(client)) if origin == client
                ) {
                    None
                } else {
                    Some(self.event.clone())
                }
            }
        }
    }
}

/// What happened to a workspace path on disk.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FileChangeKind {
    /// A file or directory was created.
    Created,
    /// An existing file was modified externally.
    Modified,
    /// A file or directory was removed (or renamed away).
    Removed,
}

/// One path change inside a [`WorkspaceChangedEvent`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileChange {
    /// Normalized workspace-relative POSIX path (e.g. `"notebooks/sales.dsnb"`, `"data/orders.csv"`).
    pub path: String,
    /// What happened on disk.
    pub kind: FileChangeKind,
    /// Current on-disk file version token for existing writable editable files (`.dsnb`, `.ds`,
    /// and writable UTF-8 text/Markdown files), matching `GET /api/file` so clients can detect
    /// external edits without an extra round-trip. Omitted for data files, binary files, read-only
    /// hidden/clutter or Unix executable text files, oversized files, and macOS dataless files.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// Previous workspace-relative POSIX path when this `created` entry was produced by a
    /// server-initiated `PATCH /api/file` rename of a file or folder, allowing other open browser
    /// windows to remap matching open tabs instead of marking them deleted (M4-37).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub renamed_from: Option<String>,
}

/// Broadcast payload emitted over `WS /api/ws` when workspace files change externally or via
/// another browser window's server mutation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceChangedEvent {
    /// Individual path changes observed in this coalesced batch, sorted by path.
    pub changes: Vec<WorkspaceFileChange>,
    /// Set when the OS watcher overflowed or required a full rescan (or a WS subscriber lagged).
    #[serde(default, skip_serializing_if = "is_false")]
    pub rescan: bool,
}

fn is_false(b: &bool) -> bool {
    !*b
}

/// Owns the OS watcher handle and background processor task; dropping it stops watching.
pub(crate) struct WorkspaceWatcher {
    _watcher: Option<RecommendedWatcher>,
    task: Option<tokio::task::JoinHandle<()>>,
}

impl std::fmt::Debug for WorkspaceWatcher {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WorkspaceWatcher")
            .field("active", &self._watcher.is_some())
            .finish_non_exhaustive()
    }
}

impl Drop for WorkspaceWatcher {
    fn drop(&mut self) {
        self._watcher = None;
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PendingHint {
    Created,
    /// A path arrived via rename (`ModifyKind::Name`); for directories, treated as a newly
    /// visible directory that also invalidates cached schemas.
    Renamed,
    Modified,
    Removed,
}

impl PendingHint {
    fn merge(self, next: Self) -> Self {
        match (self, next) {
            (_, PendingHint::Removed) => PendingHint::Removed,
            (PendingHint::Created, PendingHint::Modified) => PendingHint::Created,
            (PendingHint::Renamed, PendingHint::Modified) => PendingHint::Renamed,
            (_, other) => other,
        }
    }
}

#[derive(Debug)]
enum RawEvent {
    Entries {
        entries: Vec<(PathBuf, PendingHint)>,
        rescan: bool,
    },
    Rescan,
}

/// Starts recursively watching `state.root` for changes and processing them on a tokio task.
///
/// If the OS watcher cannot be initialized (for example, Linux inotify watch exhaustion on a very
/// large workspace), logs a warning to stderr and returns an inactive handle so `ds ui` still
/// starts cleanly.
pub(crate) fn start(state: Arc<AppState>) -> WorkspaceWatcher {
    let (raw_tx, raw_rx) = mpsc::unbounded_channel::<RawEvent>();

    let mut watcher = match notify::recommended_watcher(move |res: notify::Result<Event>| match res
    {
        Ok(event) => {
            if let Some(raw) = classify_notify_event(event) {
                let _ = raw_tx.send(raw);
            }
        }
        Err(_) => {
            let _ = raw_tx.send(RawEvent::Rescan);
        }
    }) {
        Ok(w) => w,
        Err(err) => {
            eprintln!("warning: could not start workspace file watcher: {err}");
            return WorkspaceWatcher {
                _watcher: None,
                task: None,
            };
        }
    };

    if let Err(err) = watcher.watch(&state.root, RecursiveMode::Recursive) {
        eprintln!(
            "warning: could not watch workspace `{}`: {err}",
            state.root.display()
        );
        return WorkspaceWatcher {
            _watcher: None,
            task: None,
        };
    }

    let task = tokio::spawn(run_processor(state, raw_rx));
    WorkspaceWatcher {
        _watcher: Some(watcher),
        task: Some(task),
    }
}

fn classify_notify_event(event: Event) -> Option<RawEvent> {
    let rescan = event.need_rescan();
    let entries = match event.kind {
        EventKind::Access(_) | EventKind::Other => {
            return rescan.then_some(RawEvent::Rescan);
        }
        EventKind::Create(_) => event
            .paths
            .into_iter()
            .map(|p| (p, PendingHint::Created))
            .collect(),
        EventKind::Remove(_) => event
            .paths
            .into_iter()
            .map(|p| (p, PendingHint::Removed))
            .collect(),
        EventKind::Modify(ModifyKind::Name(mode)) => match mode {
            RenameMode::From => event
                .paths
                .into_iter()
                .map(|p| (p, PendingHint::Removed))
                .collect(),
            RenameMode::To | RenameMode::Any | RenameMode::Other => event
                .paths
                .into_iter()
                .map(|p| (p, PendingHint::Renamed))
                .collect(),
            RenameMode::Both => {
                let mut iter = event.paths.into_iter();
                let mut out = Vec::new();
                if let Some(from) = iter.next() {
                    out.push((from, PendingHint::Removed));
                }
                for to in iter {
                    out.push((to, PendingHint::Renamed));
                }
                out
            }
        },
        EventKind::Modify(_) | EventKind::Any => event
            .paths
            .into_iter()
            .map(|p| (p, PendingHint::Modified))
            .collect(),
    };

    if entries.is_empty() {
        return rescan.then_some(RawEvent::Rescan);
    }

    Some(RawEvent::Entries { entries, rescan })
}

/// Tracks plain `venv/` directories confirmed to be Python virtualenvs via `pyvenv.cfg`, so
/// removal bursts (`rm -rf venv`) keep being filtered even after `pyvenv.cfg` is unlinked before
/// child `site-packages` events are processed.
#[derive(Debug, Default)]
struct KnownVenvs(HashMap<PathBuf, Option<Instant>>);

impl KnownVenvs {
    fn seed(root: &Path) -> Self {
        let mut map = HashMap::new();
        let top_venv = root.join("venv");
        if top_venv.join("pyvenv.cfg").is_file() {
            map.insert(top_venv, None);
        }
        Self(map)
    }

    fn is_or_record(&mut self, venv_dir: &Path) -> bool {
        if self.0.contains_key(venv_dir) {
            return true;
        }
        if venv_dir.join("pyvenv.cfg").is_file() {
            self.0.insert(venv_dir.to_path_buf(), None);
            return true;
        }
        false
    }

    fn prune_expired(&mut self, now: Instant) {
        self.0.retain(|_, missing_since| {
            missing_since
                .is_none_or(|since| now.saturating_duration_since(since) < VENV_REMOVAL_GRACE)
        });
    }

    fn refresh_after_flush(&mut self, now: Instant) {
        for (dir, missing_since) in &mut self.0 {
            if dir.exists() {
                *missing_since = None;
            } else if missing_since.is_none() {
                *missing_since = Some(now);
            }
        }
        self.prune_expired(now);
    }
}

async fn run_processor(state: Arc<AppState>, mut raw_rx: mpsc::UnboundedReceiver<RawEvent>) {
    let mut pending: BTreeMap<String, PendingHint> = BTreeMap::new();
    let mut rescan = false;
    let mut known_venvs = KnownVenvs::seed(&state.root);

    while let Some(first) = raw_rx.recv().await {
        known_venvs.prune_expired(Instant::now());
        absorb_raw(
            &state.root,
            first,
            &mut pending,
            &mut rescan,
            &mut known_venvs,
        );

        let burst_start = tokio::time::Instant::now();
        let max_deadline = burst_start + MAX_COALESCE_WAIT;
        loop {
            let debounce_deadline = tokio::time::Instant::now() + DEBOUNCE_WINDOW;
            let deadline = debounce_deadline.min(max_deadline);
            match tokio::time::timeout_at(deadline, raw_rx.recv()).await {
                Ok(Some(next)) => {
                    absorb_raw(
                        &state.root,
                        next,
                        &mut pending,
                        &mut rescan,
                        &mut known_venvs,
                    );
                    if tokio::time::Instant::now() >= max_deadline {
                        break;
                    }
                }
                Ok(None) => {
                    // Watcher channel closed: flush what we have and exit.
                    flush_batch(&state, &mut pending, &mut rescan).await;
                    return;
                }
                Err(_) => break,
            }
        }

        flush_batch(&state, &mut pending, &mut rescan).await;
        known_venvs.refresh_after_flush(Instant::now());
    }
}

fn absorb_raw(
    root: &Path,
    raw: RawEvent,
    pending: &mut BTreeMap<String, PendingHint>,
    rescan: &mut bool,
    known_venvs: &mut KnownVenvs,
) {
    match raw {
        RawEvent::Rescan => {
            *rescan = true;
            pending.clear();
        }
        RawEvent::Entries {
            entries,
            rescan: need_rescan,
        } => {
            if need_rescan {
                *rescan = true;
                pending.clear();
                return;
            }
            if *rescan {
                return;
            }
            for (path, hint) in entries {
                if let Some(rel_posix) = normalize_watched_path(root, &path, known_venvs) {
                    if !pending.contains_key(&rel_posix) && pending.len() >= MAX_BATCH_PATHS {
                        *rescan = true;
                        pending.clear();
                        return;
                    }
                    pending
                        .entry(rel_posix)
                        .and_modify(|prev| *prev = prev.merge(hint))
                        .or_insert(hint);
                }
            }
        }
    }
}

/// Converts an OS path reported by `notify` to a normalized workspace-relative POSIX path,
/// returning `None` for the root directory itself, paths outside `root`, atomic-save temp files
/// (`.ds-tmp-*`), top-level `.git`, hidden Python virtualenv `.venv` directories (unconditionally,
/// covering creation before `pyvenv.cfg` is written and `rm -rf .venv` after it is unlinked),
/// Rust `target` directories adjacent to a `Cargo.toml`, JS `node_modules` directories adjacent to
/// a `package.json`, and plain `venv` directories containing a `pyvenv.cfg` (remembered in
/// `known_venvs` across `rm -rf venv` removal bursts).
fn normalize_watched_path(
    root: &Path,
    raw_path: &Path,
    known_venvs: &mut KnownVenvs,
) -> Option<String> {
    let stripped_path = crate::strip_verbatim(raw_path);
    let rel = stripped_path.strip_prefix(root).ok()?;
    let mut segments = Vec::new();
    let mut parent_dir = root.to_path_buf();
    for (idx, component) in rel.components().enumerate() {
        let Component::Normal(part) = component else {
            return None;
        };
        let s = part.to_str()?;
        if idx == 0 && s == ".git" {
            return None;
        }
        if s == ".venv" {
            return None;
        }
        if s == "target" && parent_dir.join("Cargo.toml").is_file() {
            return None;
        }
        if s == "node_modules" && parent_dir.join("package.json").is_file() {
            return None;
        }
        parent_dir.push(part);
        if s == "venv" && known_venvs.is_or_record(&parent_dir) {
            return None;
        }
        segments.push(s);
    }
    let last = *segments.last()?;
    if last.starts_with(".ds-tmp-") {
        return None;
    }
    Some(segments.join("/"))
}

enum EvaluatedChange {
    Emit {
        change: WorkspaceFileChange,
        invalidate_schemas: bool,
    },
    InvalidateOnly,
    Suppress,
}

async fn flush_batch(
    state: &Arc<AppState>,
    pending: &mut BTreeMap<String, PendingHint>,
    rescan: &mut bool,
) {
    let batch = std::mem::take(pending);
    let was_rescan = std::mem::take(rescan);

    let mut changes = Vec::new();
    let mut invalidate_schemas = was_rescan;

    // Evaluate paths with bounded concurrency while preserving the BTreeMap's sorted order.
    let mut evals = stream::iter(batch)
        .map(|(rel_posix, hint)| {
            let state = Arc::clone(state);
            async move { evaluate_path_change(&state, &rel_posix, hint).await }
        })
        .buffered(MAX_CONCURRENT_WATCH_EVALS);

    while let Some(outcome) = evals.next().await {
        match outcome {
            EvaluatedChange::Emit {
                change,
                invalidate_schemas: inv,
            } => {
                invalidate_schemas |= inv;
                changes.push(change);
            }
            EvaluatedChange::InvalidateOnly => {
                invalidate_schemas = true;
            }
            EvaluatedChange::Suppress => {}
        }
    }

    if invalidate_schemas {
        state.session.invalidate_schemas();
    }

    if !changes.is_empty() || was_rescan {
        let _ = state
            .workspace_events
            .send(BroadcastWorkspaceEvent::external(WorkspaceChangedEvent {
                changes,
                rescan: was_rescan,
            }));
    }
}

/// Returns whether the watcher should skip opening and hashing a regular file for `version`:
/// - Always skipped for macOS `SF_DATALESS` files (opening would trigger a cloud download) and
///   files above [`MAX_EDITABLE_FILE_BYTES`].
/// - For non-DataScript files (neither `.dsnb` nor `.ds`) with no `last_written` entry, skipped
///   when `PUT /api/file` cannot save them (hidden/clutter path segments or Unix executable bits).
fn should_skip_version_hash(
    is_datascript: bool,
    rel_path: &Path,
    meta: &std::fs::Metadata,
    has_last_written: bool,
) -> bool {
    if is_dataless_file(meta) || meta.len() > MAX_EDITABLE_FILE_BYTES {
        return true;
    }
    !is_datascript
        && !has_last_written
        && (is_hidden_or_clutter_path(rel_path) || is_executable_file(meta))
}

async fn evaluate_path_change(
    state: &Arc<AppState>,
    rel_posix: &str,
    hint: PendingHint,
) -> EvaluatedChange {
    let path = Path::new(rel_posix);
    let is_datascript = editable_file_kind(path).is_some();
    let is_data = !is_datascript && is_data_file_path(path);
    // Hidden/clutter non-DataScript files are refused by `PUT /api/file` before locking disk, so
    // when `last_written` has no entry we can inspect metadata only without lock-map churn or
    // full-file hashing.
    let is_readonly_hidden_text = !is_datascript
        && !is_data
        && is_hidden_or_clutter_path(path)
        && !state.files.has_last_written(rel_posix);

    if is_data || is_readonly_hidden_text {
        return evaluate_metadata_only_change(state, rel_posix, hint).await;
    }

    // Hold the per-path lock so we never race with an in-flight `PUT` or `POST` (files.rs).
    let lock = state.files.lock_for(rel_posix);
    let guard = lock.lock_owned().await;
    let state_clone = Arc::clone(state);
    let rel = rel_posix.to_owned();

    tokio::task::spawn_blocking(move || {
        let _guard = guard;
        let Ok(resolved) = parse_workspace_path(&state_clone.root, &rel, false) else {
            return EvaluatedChange::Suppress;
        };
        match verify_parent_dirs_exist(&state_clone.root, &resolved) {
            Ok(()) => {}
            Err(PathError::NotFound(_)) => {
                if state_clone.files.is_recently_removed(&rel) {
                    return EvaluatedChange::Suppress;
                }
                state_clone.files.clear_created_paths([rel.as_str()]);
                state_clone.files.remove_written(&rel);
                return EvaluatedChange::Emit {
                    change: WorkspaceFileChange {
                        path: rel,
                        kind: FileChangeKind::Removed,
                        version: None,
                        renamed_from: None,
                    },
                    invalidate_schemas: true,
                };
            }
            // Refuse symlinked parent directories or escapes.
            Err(_) => return EvaluatedChange::Suppress,
        }
        let meta = match std::fs::symlink_metadata(&resolved.full_path) {
            Ok(meta) => meta,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                if state_clone.files.is_recently_removed(&rel) {
                    return EvaluatedChange::Suppress;
                }
                state_clone.files.clear_created_paths([rel.as_str()]);
                state_clone.files.remove_written(&rel);
                return EvaluatedChange::Emit {
                    change: WorkspaceFileChange {
                        path: rel,
                        kind: FileChangeKind::Removed,
                        version: None,
                        renamed_from: None,
                    },
                    invalidate_schemas: true,
                };
            }
            Err(_) => {
                return if is_datascript {
                    EvaluatedChange::Suppress
                } else {
                    EvaluatedChange::InvalidateOnly
                };
            }
        };

        if is_symlink_or_reparse(&meta) {
            return if is_datascript {
                EvaluatedChange::Suppress
            } else {
                EvaluatedChange::InvalidateOnly
            };
        }
        if meta.is_dir() {
            state_clone.files.clear_removed_paths([rel.as_str()]);
            return match hint {
                PendingHint::Created | PendingHint::Renamed => {
                    if state_clone.files.is_recently_created(&rel) {
                        return EvaluatedChange::Suppress;
                    }
                    EvaluatedChange::Emit {
                        change: WorkspaceFileChange {
                            path: rel,
                            kind: FileChangeKind::Created,
                            version: None,
                            renamed_from: None,
                        },
                        invalidate_schemas: true,
                    }
                }
                PendingHint::Modified | PendingHint::Removed => EvaluatedChange::Suppress,
            };
        }
        if !meta.is_file() {
            return EvaluatedChange::Suppress;
        }
        state_clone.files.clear_removed_paths([rel.as_str()]);

        let has_last_written = state_clone.files.has_last_written(&rel);
        let version =
            if should_skip_version_hash(is_datascript, &resolved.rel_path, &meta, has_last_written)
            {
                None
            } else {
                read_editable_version(&state_clone.root, &resolved, !is_datascript)
            };
        if let Some(ref v) = version
            && state_clone.files.is_last_written(&rel, v)
        {
            return EvaluatedChange::Suppress;
        }
        if version.is_none() && state_clone.files.is_recently_created(&rel) {
            return EvaluatedChange::Suppress;
        }

        // An external write superseded any previous server save; clear the stale entry so a
        // later mtime-preserving restore cannot be misclassified as our own save.
        if has_last_written {
            state_clone.files.remove_written(&rel);
        }

        let kind = match hint {
            PendingHint::Created => FileChangeKind::Created,
            PendingHint::Renamed | PendingHint::Modified | PendingHint::Removed => {
                FileChangeKind::Modified
            }
        };
        EvaluatedChange::Emit {
            change: WorkspaceFileChange {
                path: rel,
                kind,
                version,
                renamed_from: None,
            },
            invalidate_schemas: true,
        }
    })
    .await
    .unwrap_or(EvaluatedChange::Suppress)
}

/// Evaluates a workspace change using `symlink_metadata` only (never opens or hashes the file).
/// Used for data files and read-only hidden/clutter non-DataScript paths without a `last_written`
/// entry.
async fn evaluate_metadata_only_change(
    state: &Arc<AppState>,
    rel_posix: &str,
    hint: PendingHint,
) -> EvaluatedChange {
    let state_clone = Arc::clone(state);
    let root = state.root.clone();
    let rel = rel_posix.to_owned();
    tokio::task::spawn_blocking(move || {
        let Ok(resolved) = parse_workspace_path(&root, &rel, false) else {
            return EvaluatedChange::Suppress;
        };
        match verify_parent_dirs_exist(&root, &resolved) {
            Ok(()) => {}
            Err(PathError::NotFound(_)) => {
                if state_clone.files.is_recently_removed(&rel) {
                    return EvaluatedChange::Suppress;
                }
                state_clone.files.clear_created_paths([rel.as_str()]);
                return EvaluatedChange::Emit {
                    change: WorkspaceFileChange {
                        path: rel,
                        kind: FileChangeKind::Removed,
                        version: None,
                        renamed_from: None,
                    },
                    invalidate_schemas: true,
                };
            }
            // Refuse symlinked parent directories or escapes (never broadcast symlink paths).
            Err(_) => return EvaluatedChange::Suppress,
        }
        let meta = match std::fs::symlink_metadata(&resolved.full_path) {
            Ok(meta) => meta,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                if state_clone.files.is_recently_removed(&rel) {
                    return EvaluatedChange::Suppress;
                }
                state_clone.files.clear_created_paths([rel.as_str()]);
                return EvaluatedChange::Emit {
                    change: WorkspaceFileChange {
                        path: rel,
                        kind: FileChangeKind::Removed,
                        version: None,
                        renamed_from: None,
                    },
                    invalidate_schemas: true,
                };
            }
            Err(_) => return EvaluatedChange::InvalidateOnly,
        };

        if is_symlink_or_reparse(&meta) {
            return EvaluatedChange::InvalidateOnly;
        }
        if meta.is_dir() {
            state_clone.files.clear_removed_paths([rel.as_str()]);
            // Ignore plain directory mtime updates (e.g. caused by server `.ds-tmp-*` renames
            // inside the directory); report newly created or renamed-in directories and invalidate
            // schemas since files inside a moved directory do not emit individual child events.
            return match hint {
                PendingHint::Created | PendingHint::Renamed => {
                    if state_clone.files.is_recently_created(&rel) {
                        return EvaluatedChange::Suppress;
                    }
                    EvaluatedChange::Emit {
                        change: WorkspaceFileChange {
                            path: rel,
                            kind: FileChangeKind::Created,
                            version: None,
                            renamed_from: None,
                        },
                        invalidate_schemas: true,
                    }
                }
                PendingHint::Modified | PendingHint::Removed => EvaluatedChange::Suppress,
            };
        }
        if !meta.is_file() {
            return EvaluatedChange::Suppress;
        }
        state_clone.files.clear_removed_paths([rel.as_str()]);
        if state_clone.files.is_recently_created(&rel) {
            return EvaluatedChange::Suppress;
        }

        let kind = match hint {
            PendingHint::Created => FileChangeKind::Created,
            PendingHint::Renamed | PendingHint::Modified | PendingHint::Removed => {
                FileChangeKind::Modified
            }
        };
        EvaluatedChange::Emit {
            change: WorkspaceFileChange {
                path: rel,
                kind,
                version: None,
                renamed_from: None,
            },
            invalidate_schemas: true,
        }
    })
    .await
    .unwrap_or(EvaluatedChange::Suppress)
}

fn read_editable_version(
    root: &Path,
    resolved: &crate::path_guard::ResolvedPath,
    require_text_check: bool,
) -> Option<String> {
    let (file, meta, _) = open_existing_file_nofollow(root, resolved).ok()?;
    if meta.len() > MAX_EDITABLE_FILE_BYTES {
        return None;
    }
    if require_text_check {
        let mut probe = read_text_check_prefix(&file).ok()?;
        if !probe.is_text() {
            return None;
        }
        if probe.truncated {
            let remaining = MAX_EDITABLE_FILE_BYTES - probe.bytes.len() as u64;
            file.take(remaining + 1)
                .read_to_end(&mut probe.bytes)
                .ok()?;
            if probe.bytes.len() as u64 > MAX_EDITABLE_FILE_BYTES
                || !is_text_bytes(&probe.bytes, false)
            {
                return None;
            }
        }
        return Some(compute_file_version(&meta, &probe.bytes));
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.take(MAX_EDITABLE_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > MAX_EDITABLE_FILE_BYTES {
        return None;
    }
    Some(compute_file_version(&meta, &bytes))
}

/// Creates the shared broadcast channel for [`BroadcastWorkspaceEvent`]s.
pub(crate) fn channel() -> broadcast::Sender<BroadcastWorkspaceEvent> {
    let (tx, _) = broadcast::channel(WORKSPACE_EVENTS_CAPACITY);
    tx
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_watched_path_filters_tmp_clutter_and_keeps_user_target_dirs() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let mut known_venvs = KnownVenvs::default();

        assert_eq!(
            normalize_watched_path(root, &root.join("notebooks/sales.dsnb"), &mut known_venvs),
            Some("notebooks/sales.dsnb".into())
        );
        assert_eq!(
            normalize_watched_path(root, &root.join("data/orders.csv"), &mut known_venvs),
            Some("data/orders.csv".into())
        );
        // User data folders named `target` or `node_modules` without Cargo.toml/package.json are kept!
        assert_eq!(
            normalize_watched_path(root, &root.join("data/target/sales.csv"), &mut known_venvs),
            Some("data/target/sales.csv".into())
        );
        assert_eq!(
            normalize_watched_path(root, &root.join("target/q1.csv"), &mut known_venvs),
            Some("target/q1.csv".into())
        );
        assert_eq!(
            normalize_watched_path(
                root,
                &root.join("data/node_modules/x.csv"),
                &mut known_venvs
            ),
            Some("data/node_modules/x.csv".into())
        );
        // Root directory itself is ignored.
        assert_eq!(normalize_watched_path(root, root, &mut known_venvs), None);
        // Paths outside root are ignored.
        assert_eq!(
            normalize_watched_path(root, Path::new("/tmp/other/a.dsnb"), &mut known_venvs),
            None
        );
        // Server atomic-save temp files are ignored.
        assert_eq!(
            normalize_watched_path(
                root,
                &root.join("notebooks/.ds-tmp-abc123"),
                &mut known_venvs
            ),
            None
        );
        // Top-level `.git` is ignored.
        assert_eq!(
            normalize_watched_path(root, &root.join(".git/index"), &mut known_venvs),
            None
        );

        // Once Cargo.toml / package.json exist beside `target` / `node_modules`, those build/dep
        // trees are ignored while unrelated `data/target/sales.csv` stays watched.
        std::fs::write(root.join("Cargo.toml"), "[package]\nname = \"x\"\n").unwrap();
        std::fs::create_dir_all(root.join("web")).unwrap();
        std::fs::write(root.join("web/package.json"), "{}\n").unwrap();
        assert_eq!(
            normalize_watched_path(root, &root.join("target/debug/ds"), &mut known_venvs),
            None
        );
        assert_eq!(
            normalize_watched_path(
                root,
                &root.join("web/node_modules/pkg/a.js"),
                &mut known_venvs
            ),
            None
        );
        assert_eq!(
            normalize_watched_path(root, &root.join("data/target/sales.csv"), &mut known_venvs),
            Some("data/target/sales.csv".into())
        );
    }

    #[test]
    fn pending_hint_merge_prefers_removed_and_preserves_created_or_renamed_through_modify() {
        assert_eq!(
            PendingHint::Created.merge(PendingHint::Modified),
            PendingHint::Created
        );
        assert_eq!(
            PendingHint::Renamed.merge(PendingHint::Modified),
            PendingHint::Renamed
        );
        assert_eq!(
            PendingHint::Created.merge(PendingHint::Removed),
            PendingHint::Removed
        );
        assert_eq!(
            PendingHint::Modified.merge(PendingHint::Removed),
            PendingHint::Removed
        );
        assert_eq!(
            PendingHint::Removed.merge(PendingHint::Created),
            PendingHint::Created
        );
    }

    #[test]
    fn absorb_raw_collapses_huge_burst_to_rescan() {
        let root = Path::new("/tmp/workspace");
        let mut pending = BTreeMap::new();
        let mut rescan = false;
        let mut known_venvs = KnownVenvs::default();
        let entries: Vec<(PathBuf, PendingHint)> = (0..=MAX_BATCH_PATHS)
            .map(|i| (root.join(format!("file_{i}.csv")), PendingHint::Created))
            .collect();
        absorb_raw(
            root,
            RawEvent::Entries {
                entries,
                rescan: false,
            },
            &mut pending,
            &mut rescan,
            &mut known_venvs,
        );
        assert!(rescan);
        assert!(pending.is_empty());
    }

    #[test]
    fn read_editable_version_handles_large_text_boundary_utf8_binary_and_late_nul() {
        use crate::path_guard::TEXT_CHECK_PREFIX_BYTES;

        let dir = tempfile::tempdir().unwrap();
        let root = crate::strip_verbatim(&std::fs::canonicalize(dir.path()).unwrap());

        // 1. >8 KiB valid text file with a 4-byte UTF-8 character straddling byte 8192:
        //    must compute the exact same version as `compute_file_version` over all bytes.
        let mut boundary = vec![b'a'; TEXT_CHECK_PREFIX_BYTES - 2];
        boundary.extend_from_slice("🦀 trailing text past 8 KiB\n".as_bytes());
        std::fs::write(root.join("boundary.txt"), &boundary).unwrap();
        let resolved = parse_workspace_path(&root, "boundary.txt", false).unwrap();
        let expected =
            compute_file_version(&std::fs::metadata(&resolved.full_path).unwrap(), &boundary);
        assert_eq!(
            read_editable_version(&root, &resolved, true),
            Some(expected)
        );

        // 2. >8 KiB binary file (NUL in prefix) short-circuits to `None`.
        let mut bin_prefix = vec![0u8; TEXT_CHECK_PREFIX_BYTES + 128];
        bin_prefix[0] = b'x';
        std::fs::write(root.join("bin_prefix.bin"), &bin_prefix).unwrap();
        let resolved = parse_workspace_path(&root, "bin_prefix.bin", false).unwrap();
        assert_eq!(read_editable_version(&root, &resolved, true), None);

        // 3. >8 KiB file with valid UTF-8 prefix and a NUL byte past 8 KiB returns `None`.
        let mut late_nul = vec![b'x'; TEXT_CHECK_PREFIX_BYTES + 32];
        late_nul.push(0);
        std::fs::write(root.join("late_nul.txt"), &late_nul).unwrap();
        let resolved = parse_workspace_path(&root, "late_nul.txt", false).unwrap();
        assert_eq!(read_editable_version(&root, &resolved, true), None);
    }

    #[test]
    fn normalize_watched_path_filters_python_venv_including_creation_and_removal() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let mut known_venvs = KnownVenvs::default();

        // Hidden `.venv` directories are always filtered (both root and nested), even before
        // `pyvenv.cfg` is written or after `rm -rf .venv` deletes `pyvenv.cfg`.
        assert_eq!(
            normalize_watched_path(root, &root.join(".venv/lib/pkg.py"), &mut known_venvs),
            None
        );
        assert_eq!(
            normalize_watched_path(
                root,
                &root.join("sub/.venv/lib/site-packages/b.py"),
                &mut known_venvs
            ),
            None
        );

        // Plain `venv` folders without `pyvenv.cfg` stay watched (e.g. user data folders).
        assert_eq!(
            normalize_watched_path(root, &root.join("venv/lib/pkg.py"), &mut known_venvs),
            Some("venv/lib/pkg.py".into())
        );
        assert_eq!(
            normalize_watched_path(root, &root.join("data/venv/sales.csv"), &mut known_venvs),
            Some("data/venv/sales.csv".into())
        );

        // Once `venv/pyvenv.cfg` exists, `venv` is filtered and recorded in `known_venvs`, while
        // unrelated `data/venv/sales.csv` stays watched.
        std::fs::create_dir_all(root.join("venv")).unwrap();
        std::fs::write(root.join("venv/pyvenv.cfg"), "home = /usr/bin\n").unwrap();
        assert_eq!(
            normalize_watched_path(root, &root.join("venv/bin/pip"), &mut known_venvs),
            None
        );
        assert_eq!(
            normalize_watched_path(root, &root.join("data/venv/sales.csv"), &mut known_venvs),
            Some("data/venv/sales.csv".into())
        );

        // Startup seeding recognizes an existing top-level `venv/pyvenv.cfg` immediately, so even
        // `rm -rf venv` deleting `pyvenv.cfg` before any event arrives stays filtered.
        let mut seeded = KnownVenvs::seed(root);
        std::fs::remove_file(root.join("venv/pyvenv.cfg")).unwrap();
        assert_eq!(
            normalize_watched_path(root, &root.join("venv/lib/site-packages/a.py"), &mut seeded),
            None
        );
        assert_eq!(
            normalize_watched_path(
                root,
                &root.join("venv/lib/site-packages/a.py"),
                &mut known_venvs
            ),
            None
        );

        // After `venv/` itself is removed, trailing events within `VENV_REMOVAL_GRACE` remain
        // filtered; once the grace period expires, a brand-new non-venv `venv/` is watched again.
        std::fs::remove_dir_all(root.join("venv")).unwrap();
        let t0 = Instant::now();
        seeded.refresh_after_flush(t0);
        assert_eq!(
            normalize_watched_path(
                root,
                &root.join("venv/lib/site-packages/trailing.py"),
                &mut seeded
            ),
            None
        );
        seeded.prune_expired(t0 + VENV_REMOVAL_GRACE);
        assert_eq!(
            normalize_watched_path(root, &root.join("venv/sales.csv"), &mut seeded),
            Some("venv/sales.csv".into())
        );
    }

    #[test]
    fn should_skip_version_hash_skips_readonly_hidden_clutter_executable_and_oversized() {
        let dir = tempfile::tempdir().unwrap();
        let plain_path = dir.path().join("notes.txt");
        std::fs::write(&plain_path, "hello\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&plain_path, std::fs::Permissions::from_mode(0o644)).unwrap();
        }
        let plain_meta = std::fs::symlink_metadata(&plain_path).unwrap();

        // Writable text/Markdown files are hashed.
        assert!(!should_skip_version_hash(
            false,
            Path::new("notes.txt"),
            &plain_meta,
            false
        ));
        assert!(!should_skip_version_hash(
            false,
            Path::new("README.md"),
            &plain_meta,
            false
        ));

        // Hidden/clutter text files are skipped when `last_written` has no entry, and hashed if
        // `last_written` has an entry.
        for hidden in [
            ".env",
            ".hidden/notes.txt",
            "node_modules/pkg/index.js",
            "target/out.txt",
        ] {
            assert!(
                should_skip_version_hash(false, Path::new(hidden), &plain_meta, false),
                "{hidden} should skip hashing"
            );
            assert!(
                !should_skip_version_hash(false, Path::new(hidden), &plain_meta, true),
                "{hidden} with last_written should still check version"
            );
            // DataScript files under hidden folders stay writable and hashed.
            assert!(
                !should_skip_version_hash(true, Path::new(hidden), &plain_meta, false),
                "datascript file at {hidden} must still be hashed"
            );
        }

        // Oversized file skips hashing even for DataScript files.
        let big_path = dir.path().join("huge.txt");
        let big_file = std::fs::File::create(&big_path).unwrap();
        big_file.set_len(MAX_EDITABLE_FILE_BYTES + 1).unwrap();
        drop(big_file);
        let big_meta = std::fs::symlink_metadata(&big_path).unwrap();
        assert!(should_skip_version_hash(
            false,
            Path::new("huge.txt"),
            &big_meta,
            false
        ));
        assert!(should_skip_version_hash(
            true,
            Path::new("huge.ds"),
            &big_meta,
            false
        ));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let exec_path = dir.path().join("deploy.sh");
            std::fs::write(&exec_path, "#!/bin/sh\necho hi\n").unwrap();
            std::fs::set_permissions(&exec_path, std::fs::Permissions::from_mode(0o755)).unwrap();
            let exec_meta = std::fs::symlink_metadata(&exec_path).unwrap();
            assert!(should_skip_version_hash(
                false,
                Path::new("deploy.sh"),
                &exec_meta,
                false
            ));
            assert!(!should_skip_version_hash(
                false,
                Path::new("deploy.sh"),
                &exec_meta,
                true
            ));
            assert!(!should_skip_version_hash(
                true,
                Path::new("run.ds"),
                &exec_meta,
                false
            ));
        }
    }

    #[tokio::test]
    async fn flush_batch_skips_hashing_readonly_text_and_preserves_writable_suppression_and_order()
    {
        let dir = tempfile::tempdir().unwrap();
        let root = crate::strip_verbatim(&std::fs::canonicalize(dir.path()).unwrap());
        let cfg_dir = dir.path().join("cfg");

        std::fs::create_dir_all(root.join(".hidden")).unwrap();
        std::fs::create_dir_all(root.join("data")).unwrap();
        std::fs::create_dir_all(root.join("scripts")).unwrap();

        std::fs::write(root.join(".hidden/secret.txt"), "secret\n").unwrap();
        std::fs::write(root.join(".hidden/query.ds"), "let x = 1;\n").unwrap();
        std::fs::write(root.join("README.md"), "# Readme\n").unwrap();
        std::fs::write(root.join("data/orders.csv"), "a,b\n1,2\n").unwrap();
        std::fs::write(root.join("server_saved.txt"), "saved by put\n").unwrap();

        // Create > MAX_CONCURRENT_WATCH_EVALS writable text files to exercise concurrent batching
        // and deterministic sorted output.
        for i in 0..10 {
            let p = root.join(format!("note_{i:02}.txt"));
            std::fs::write(&p, format!("note {i}\n")).unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o644)).unwrap();
            }
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for rel in ["README.md", "server_saved.txt", ".hidden/secret.txt"] {
                std::fs::set_permissions(root.join(rel), std::fs::Permissions::from_mode(0o644))
                    .unwrap();
            }
            let exec_path = root.join("scripts/deploy.sh");
            std::fs::write(&exec_path, "#!/bin/sh\nexit 0\n").unwrap();
            std::fs::set_permissions(&exec_path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        let session = Arc::new(datascript_engine::Session::new(
            Arc::new(datascript_datafusion::DataFusionEngine::default()),
            Arc::new(datascript_engine::SystemClock),
        ));
        let state = Arc::new(AppState {
            session,
            root: root.clone(),
            root_name: "test".into(),
            host_tables: Vec::new(),
            auth: crate::auth::AuthState::new(0).unwrap(),
            prefs: crate::prefs::PrefsStore::new(root.clone(), Some(cfg_dir.clone())),
            output_cache: Arc::new(crate::output_cache::OutputCacheStore::new(
                root.clone(),
                Some(cfg_dir.join("cache")),
                crate::output_cache::OutputCacheConfig::default(),
            )),
            files: crate::files::WorkspaceFiles::new(),
            exports: crate::export::ExportStore::new(crate::DEFAULT_EXPORT_TICKET_TTL),
            workspace_events: channel(),
            export_events: crate::export::event_channel(),
        });

        let saved_version = compute_file_version(
            &std::fs::metadata(root.join("server_saved.txt")).unwrap(),
            b"saved by put\n",
        );
        state
            .files
            .record_written("server_saved.txt", saved_version);

        let mut rx = state.workspace_events.subscribe();
        let mut pending = BTreeMap::new();
        for rel in [
            ".hidden/secret.txt",
            ".hidden/query.ds",
            "README.md",
            "data/orders.csv",
            "server_saved.txt",
        ] {
            pending.insert(rel.to_owned(), PendingHint::Modified);
        }
        for i in 0..10 {
            pending.insert(format!("note_{i:02}.txt"), PendingHint::Modified);
        }
        #[cfg(unix)]
        pending.insert("scripts/deploy.sh".to_owned(), PendingHint::Modified);

        let mut rescan = false;
        flush_batch(&state, &mut pending, &mut rescan).await;

        let broadcast = rx.try_recv().expect("expected BroadcastWorkspaceEvent");
        assert_eq!(broadcast.origin, BroadcastOrigin::External);
        let event = broadcast.event;
        assert!(!event.rescan);

        // Strictly sorted by path.
        let paths: Vec<&str> = event.changes.iter().map(|c| c.path.as_str()).collect();
        let mut sorted_paths = paths.clone();
        sorted_paths.sort();
        assert_eq!(paths, sorted_paths);

        // Server-saved writable text file is suppressed.
        assert!(
            !event.changes.iter().any(|c| c.path == "server_saved.txt"),
            "server_saved.txt should be suppressed"
        );

        // Hidden text file and data file skip hashing -> version is None.
        let hidden_txt = event
            .changes
            .iter()
            .find(|c| c.path == ".hidden/secret.txt")
            .unwrap();
        assert_eq!(hidden_txt.version, None);

        let data_csv = event
            .changes
            .iter()
            .find(|c| c.path == "data/orders.csv")
            .unwrap();
        assert_eq!(data_csv.version, None);

        #[cfg(unix)]
        {
            let exec_sh = event
                .changes
                .iter()
                .find(|c| c.path == "scripts/deploy.sh")
                .unwrap();
            assert_eq!(exec_sh.version, None);
        }

        // Hidden `.ds`, writable `README.md`, and all writable `note_XX.txt` emit exact versions.
        for rel in [
            ".hidden/query.ds",
            "README.md",
            "note_00.txt",
            "note_09.txt",
        ] {
            let change = event.changes.iter().find(|c| c.path == rel).unwrap();
            let expected = compute_file_version(
                &std::fs::metadata(root.join(rel)).unwrap(),
                &std::fs::read(root.join(rel)).unwrap(),
            );
            assert_eq!(change.version.as_deref(), Some(expected.as_str()), "{rel}");
        }
    }

    #[test]
    fn normalize_client_id_validates_format_and_length() {
        assert_eq!(normalize_client_id("client-1"), Some("client-1".into()));
        assert_eq!(normalize_client_id("  win_A.01  "), Some("win_A.01".into()));
        assert_eq!(normalize_client_id(""), None);
        assert_eq!(normalize_client_id("   "), None);
        assert_eq!(normalize_client_id("bad id"), None);
        assert_eq!(normalize_client_id("bad/id"), None);
        assert_eq!(
            normalize_client_id(&"a".repeat(MAX_CLIENT_ID_LEN)),
            Some("a".repeat(MAX_CLIENT_ID_LEN))
        );
        assert_eq!(
            normalize_client_id(&"a".repeat(MAX_CLIENT_ID_LEN + 1)),
            None
        );
    }

    #[test]
    fn broadcast_workspace_event_filters_only_originating_client() {
        let change = WorkspaceFileChange {
            path: "sales.dsnb".into(),
            kind: FileChangeKind::Removed,
            version: None,
            renamed_from: None,
        };

        // External disk changes are delivered to every client (named or unnamed).
        let external = BroadcastWorkspaceEvent::external(WorkspaceChangedEvent {
            changes: vec![change.clone()],
            rescan: false,
        });
        assert!(external.for_client(Some("win-a")).is_some());
        assert!(external.for_client(Some("win-b")).is_some());
        assert!(external.for_client(None).is_some());

        // Server mutation from `win-a` is suppressed only for `win-a`, delivered to `win-b` and
        // unnamed sockets.
        let from_a =
            BroadcastWorkspaceEvent::server_mutation(vec![change.clone()], Some("win-a".into()))
                .unwrap();
        assert!(from_a.for_client(Some("win-a")).is_none());
        assert!(from_a.for_client(Some("win-b")).is_some());
        assert!(from_a.for_client(None).is_some());

        // Headerless server mutation (`origin = None`) is delivered to every socket, including
        // sockets that connected without `?clientId=`.
        let unnamed = BroadcastWorkspaceEvent::server_mutation(vec![change], None).unwrap();
        assert!(unnamed.for_client(None).is_some());
        assert!(unnamed.for_client(Some("win-a")).is_some());

        // Large server mutations exceeding `MAX_BATCH_PATHS` collapse to `rescan: true` while
        // preserving per-client suppression for the originating window.
        let huge_changes: Vec<WorkspaceFileChange> = (0..=MAX_BATCH_PATHS)
            .map(|i| WorkspaceFileChange {
                path: format!("bulk/f_{i:04}.dsnb"),
                kind: FileChangeKind::Removed,
                version: None,
                renamed_from: None,
            })
            .collect();
        let huge =
            BroadcastWorkspaceEvent::server_mutation(huge_changes, Some("win-a".into())).unwrap();
        assert!(huge.for_client(Some("win-a")).is_none());
        let for_b = huge.for_client(Some("win-b")).unwrap();
        assert!(for_b.rescan);
        assert!(for_b.changes.is_empty());

        // Large folder renames exceeding `MAX_BATCH_PATHS` collapse to `rescan: true` while
        // preserving the top-level folder rename provenance so other windows remap open tabs.
        let huge_rename_changes: Vec<WorkspaceFileChange> = (0..=MAX_BATCH_PATHS)
            .map(|i| WorkspaceFileChange {
                path: format!("new_bulk/f_{i:04}.dsnb"),
                kind: FileChangeKind::Created,
                version: None,
                renamed_from: Some(format!("old_bulk/f_{i:04}.dsnb")),
            })
            .collect();
        let huge_rename = BroadcastWorkspaceEvent::server_folder_rename(
            "old_bulk".into(),
            "new_bulk".into(),
            huge_rename_changes,
            Some("win-a".into()),
        )
        .unwrap();
        assert!(huge_rename.for_client(Some("win-a")).is_none());
        let rename_for_b = huge_rename.for_client(Some("win-b")).unwrap();
        assert!(rename_for_b.rescan);
        assert_eq!(
            rename_for_b.changes,
            vec![
                WorkspaceFileChange {
                    path: "new_bulk".into(),
                    kind: FileChangeKind::Created,
                    version: None,
                    renamed_from: Some("old_bulk".into()),
                },
                WorkspaceFileChange {
                    path: "old_bulk".into(),
                    kind: FileChangeKind::Removed,
                    version: None,
                    renamed_from: None,
                },
            ]
        );
    }

    #[test]
    fn classify_notify_event_maps_all_event_kinds_and_rescan_flag() {
        use notify::event::{AccessKind, CreateKind, DataChange, Flag, RemoveKind};

        let p1 = PathBuf::from("/w/a.dsnb");
        let p2 = PathBuf::from("/w/b.dsnb");

        let make_ev = |kind: EventKind, paths: Vec<PathBuf>, rescan: bool| {
            let mut ev = Event::new(kind);
            for p in paths {
                ev = ev.add_path(p);
            }
            if rescan {
                ev = ev.set_flag(Flag::Rescan);
            }
            ev
        };

        type EntryCase<'a> = (&'a str, Event, Vec<(PathBuf, PendingHint)>, bool);

        // Table of event kinds that produce `RawEvent::Entries`.
        let entry_cases: Vec<EntryCase<'_>> = vec![
            (
                "Create(File)",
                make_ev(EventKind::Create(CreateKind::File), vec![p1.clone()], false),
                vec![(p1.clone(), PendingHint::Created)],
                false,
            ),
            (
                "Create(File) with rescan",
                make_ev(EventKind::Create(CreateKind::File), vec![p1.clone()], true),
                vec![(p1.clone(), PendingHint::Created)],
                true,
            ),
            (
                "Remove(File)",
                make_ev(EventKind::Remove(RemoveKind::File), vec![p1.clone()], false),
                vec![(p1.clone(), PendingHint::Removed)],
                false,
            ),
            (
                "Modify(Name(From))",
                make_ev(
                    EventKind::Modify(ModifyKind::Name(RenameMode::From)),
                    vec![p1.clone()],
                    false,
                ),
                vec![(p1.clone(), PendingHint::Removed)],
                false,
            ),
            (
                "Modify(Name(To))",
                make_ev(
                    EventKind::Modify(ModifyKind::Name(RenameMode::To)),
                    vec![p2.clone()],
                    false,
                ),
                vec![(p2.clone(), PendingHint::Renamed)],
                false,
            ),
            (
                "Modify(Name(Both))",
                make_ev(
                    EventKind::Modify(ModifyKind::Name(RenameMode::Both)),
                    vec![p1.clone(), p2.clone()],
                    false,
                ),
                vec![
                    (p1.clone(), PendingHint::Removed),
                    (p2.clone(), PendingHint::Renamed),
                ],
                false,
            ),
            (
                "Modify(Name(Any))",
                make_ev(
                    EventKind::Modify(ModifyKind::Name(RenameMode::Any)),
                    vec![p1.clone()],
                    false,
                ),
                vec![(p1.clone(), PendingHint::Renamed)],
                false,
            ),
            (
                "Modify(Name(Other))",
                make_ev(
                    EventKind::Modify(ModifyKind::Name(RenameMode::Other)),
                    vec![p1.clone()],
                    false,
                ),
                vec![(p1.clone(), PendingHint::Renamed)],
                false,
            ),
            (
                "Modify(Data(Content))",
                make_ev(
                    EventKind::Modify(ModifyKind::Data(DataChange::Content)),
                    vec![p1.clone()],
                    false,
                ),
                vec![(p1.clone(), PendingHint::Modified)],
                false,
            ),
            (
                "Any",
                make_ev(EventKind::Any, vec![p1.clone()], false),
                vec![(p1.clone(), PendingHint::Modified)],
                false,
            ),
        ];

        for (label, ev, expected_entries, expected_rescan) in entry_cases {
            match classify_notify_event(ev) {
                Some(RawEvent::Entries { entries, rescan }) => {
                    assert_eq!(entries, expected_entries, "{label}");
                    assert_eq!(rescan, expected_rescan, "{label}");
                }
                other => panic!("{label}: expected RawEvent::Entries, got {other:?}"),
            }
        }

        // `Access`, `Other`, and empty-path events return `None` unless `need_rescan()` is set.
        for (label, kind, paths) in [
            (
                "Access",
                EventKind::Access(AccessKind::Read),
                vec![p1.clone()],
            ),
            ("Other", EventKind::Other, vec![p1.clone()]),
            (
                "Create empty paths",
                EventKind::Create(CreateKind::Any),
                vec![],
            ),
            (
                "Modify(Name(Both)) empty paths",
                EventKind::Modify(ModifyKind::Name(RenameMode::Both)),
                vec![],
            ),
        ] {
            assert!(
                classify_notify_event(make_ev(kind, paths.clone(), false)).is_none(),
                "{label} without rescan should return None"
            );
            assert!(
                matches!(
                    classify_notify_event(make_ev(kind, paths, true)),
                    Some(RawEvent::Rescan)
                ),
                "{label} with rescan should return Some(RawEvent::Rescan)"
            );
        }
    }
}
