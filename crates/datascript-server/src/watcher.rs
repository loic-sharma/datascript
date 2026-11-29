//! Workspace file watcher and schema-cache invalidation (WEB_UI.md §2, §4.1, §6; M4-10).
//!
//! Recursively watches the canonical workspace root with [`notify`], coalesces bursts of OS
//! events, invalidates [`Session`]'s schema cache on external file changes, and broadcasts
//! [`WorkspaceChangedEvent`]s to connected `WS /api/ws` clients.
//!
//! Server-initiated saves (`PUT /api/file` and `POST /api/file`, M4-20) are suppressed:
//! 1. Temporary `.ds-tmp-*` files created during atomic saves are ignored.
//! 2. Directory `Modify` events that are not renames (e.g. parent-directory mtime bumps caused by
//!    temp-file renames) are ignored.
//! 3. For editable files (`.dsnb`, `.ds`, and UTF-8 text/Markdown files), the watcher acquires
//!    `WorkspaceFiles::lock_for(path)` before reading the file and computing its version, and
//!    drops any event whose resulting version matches `WorkspaceFiles::is_last_written`.

use std::collections::BTreeMap;
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use notify::event::{ModifyKind, RenameMode};
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use tokio::sync::{broadcast, mpsc};

use crate::AppState;
use crate::files::{MAX_EDITABLE_FILE_BYTES, compute_file_version};
use crate::path_guard::{
    PathError, TEXT_CHECK_PREFIX_BYTES, editable_file_kind, is_data_file_path,
    is_symlink_or_reparse, is_text_bytes, open_existing_file_nofollow, parse_workspace_path,
    verify_parent_dirs_exist,
};

/// Coalescing debounce window for bursts of OS file-watch events.
const DEBOUNCE_WINDOW: Duration = Duration::from_millis(50);

/// Maximum latency before flushing even under continuous writes.
const MAX_COALESCE_WAIT: Duration = Duration::from_millis(200);

/// Maximum distinct paths buffered in one coalesced burst before collapsing to `rescan: true`
/// (guards against huge `tar xf` or `git checkout` bursts).
const MAX_BATCH_PATHS: usize = 256;

/// Broadcast channel capacity for [`WorkspaceChangedEvent`]s delivered to WebSocket clients.
pub(crate) const WORKSPACE_EVENTS_CAPACITY: usize = 64;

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
    /// Current on-disk file version token for existing editable files (`.dsnb`, `.ds`, and UTF-8
    /// text/Markdown files), matching `GET /api/file` so clients can detect external edits without
    /// an extra round-trip.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

/// Broadcast payload emitted over `WS /api/ws` when workspace files change externally.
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

async fn run_processor(state: Arc<AppState>, mut raw_rx: mpsc::UnboundedReceiver<RawEvent>) {
    let mut pending: BTreeMap<String, PendingHint> = BTreeMap::new();
    let mut rescan = false;

    while let Some(first) = raw_rx.recv().await {
        absorb_raw(&state.root, first, &mut pending, &mut rescan);

        let burst_start = tokio::time::Instant::now();
        let max_deadline = burst_start + MAX_COALESCE_WAIT;
        loop {
            let debounce_deadline = tokio::time::Instant::now() + DEBOUNCE_WINDOW;
            let deadline = debounce_deadline.min(max_deadline);
            match tokio::time::timeout_at(deadline, raw_rx.recv()).await {
                Ok(Some(next)) => {
                    absorb_raw(&state.root, next, &mut pending, &mut rescan);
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
    }
}

fn absorb_raw(
    root: &Path,
    raw: RawEvent,
    pending: &mut BTreeMap<String, PendingHint>,
    rescan: &mut bool,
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
                if let Some(rel_posix) = normalize_watched_path(root, &path) {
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
/// (`.ds-tmp-*`), top-level `.git`, Rust `target` directories adjacent to a `Cargo.toml`, and
/// JS `node_modules` directories adjacent to a `package.json`.
fn normalize_watched_path(root: &Path, raw_path: &Path) -> Option<String> {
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
        if s == "target" && parent_dir.join("Cargo.toml").is_file() {
            return None;
        }
        if s == "node_modules" && parent_dir.join("package.json").is_file() {
            return None;
        }
        parent_dir.push(part);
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

    for (rel_posix, hint) in batch {
        match evaluate_path_change(state, &rel_posix, hint).await {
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
        let _ = state.workspace_events.send(WorkspaceChangedEvent {
            changes,
            rescan: was_rescan,
        });
    }
}

async fn evaluate_path_change(
    state: &Arc<AppState>,
    rel_posix: &str,
    hint: PendingHint,
) -> EvaluatedChange {
    let path = Path::new(rel_posix);
    let is_datascript = editable_file_kind(path).is_some();
    let is_data = !is_datascript && is_data_file_path(path);

    if !is_data {
        // Hold the per-path lock so we never race with an in-flight `PUT` or `POST` (files.rs).
        let lock = state.files.lock_for(rel_posix);
        let guard = lock.lock_owned().await;
        let state_clone = Arc::clone(state);
        let rel = rel_posix.to_owned();

        return tokio::task::spawn_blocking(move || {
            let _guard = guard;
            let Ok(resolved) = parse_workspace_path(&state_clone.root, &rel, false) else {
                return EvaluatedChange::Suppress;
            };
            match verify_parent_dirs_exist(&state_clone.root, &resolved) {
                Ok(()) => {}
                Err(PathError::NotFound(_)) => {
                    state_clone.files.remove_written(&rel);
                    return EvaluatedChange::Emit {
                        change: WorkspaceFileChange {
                            path: rel,
                            kind: FileChangeKind::Removed,
                            version: None,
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
                    state_clone.files.remove_written(&rel);
                    return EvaluatedChange::Emit {
                        change: WorkspaceFileChange {
                            path: rel,
                            kind: FileChangeKind::Removed,
                            version: None,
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
                return match hint {
                    PendingHint::Created | PendingHint::Renamed => EvaluatedChange::Emit {
                        change: WorkspaceFileChange {
                            path: rel,
                            kind: FileChangeKind::Created,
                            version: None,
                        },
                        invalidate_schemas: true,
                    },
                    PendingHint::Modified | PendingHint::Removed => EvaluatedChange::Suppress,
                };
            }
            if !meta.is_file() {
                return EvaluatedChange::Suppress;
            }

            let version = read_editable_version(&state_clone.root, &resolved, !is_datascript);
            if let Some(ref v) = version
                && state_clone.files.is_last_written(&rel, v)
            {
                return EvaluatedChange::Suppress;
            }

            // An external write superseded any previous server save; clear the stale entry so a
            // later mtime-preserving restore cannot be misclassified as our own save.
            state_clone.files.remove_written(&rel);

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
                },
                invalidate_schemas: true,
            }
        })
        .await
        .unwrap_or(EvaluatedChange::Suppress);
    }

    // Data files: never hash large data files; verify parents against symlinks and inspect leaf
    // via `symlink_metadata` only.
    let root = state.root.clone();
    let rel = rel_posix.to_owned();
    tokio::task::spawn_blocking(move || {
        let Ok(resolved) = parse_workspace_path(&root, &rel, false) else {
            return EvaluatedChange::Suppress;
        };
        match verify_parent_dirs_exist(&root, &resolved) {
            Ok(()) => {}
            Err(PathError::NotFound(_)) => {
                return EvaluatedChange::Emit {
                    change: WorkspaceFileChange {
                        path: rel,
                        kind: FileChangeKind::Removed,
                        version: None,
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
                return EvaluatedChange::Emit {
                    change: WorkspaceFileChange {
                        path: rel,
                        kind: FileChangeKind::Removed,
                        version: None,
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
            // Ignore plain directory mtime updates (e.g. caused by server `.ds-tmp-*` renames
            // inside the directory); report newly created or renamed-in directories and invalidate
            // schemas since files inside a moved directory do not emit individual child events.
            return match hint {
                PendingHint::Created | PendingHint::Renamed => EvaluatedChange::Emit {
                    change: WorkspaceFileChange {
                        path: rel,
                        kind: FileChangeKind::Created,
                        version: None,
                    },
                    invalidate_schemas: true,
                },
                PendingHint::Modified | PendingHint::Removed => EvaluatedChange::Suppress,
            };
        }
        if !meta.is_file() {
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
        let mut bytes = Vec::with_capacity((meta.len() as usize).min(TEXT_CHECK_PREFIX_BYTES + 1));
        (&file)
            .take((TEXT_CHECK_PREFIX_BYTES + 1) as u64)
            .read_to_end(&mut bytes)
            .ok()?;
        let truncated = bytes.len() > TEXT_CHECK_PREFIX_BYTES;
        let prefix = &bytes[..bytes.len().min(TEXT_CHECK_PREFIX_BYTES)];
        if !is_text_bytes(prefix, truncated) {
            return None;
        }
        if truncated {
            let remaining = MAX_EDITABLE_FILE_BYTES - bytes.len() as u64;
            file.take(remaining + 1).read_to_end(&mut bytes).ok()?;
            if bytes.len() as u64 > MAX_EDITABLE_FILE_BYTES || !is_text_bytes(&bytes, false) {
                return None;
            }
        }
        return Some(compute_file_version(&meta, &bytes));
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

/// Creates the shared broadcast channel for [`WorkspaceChangedEvent`]s.
pub(crate) fn channel() -> broadcast::Sender<WorkspaceChangedEvent> {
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

        assert_eq!(
            normalize_watched_path(root, &root.join("notebooks/sales.dsnb")),
            Some("notebooks/sales.dsnb".into())
        );
        assert_eq!(
            normalize_watched_path(root, &root.join("data/orders.csv")),
            Some("data/orders.csv".into())
        );
        // User data folders named `target` or `node_modules` without Cargo.toml/package.json are kept!
        assert_eq!(
            normalize_watched_path(root, &root.join("data/target/sales.csv")),
            Some("data/target/sales.csv".into())
        );
        assert_eq!(
            normalize_watched_path(root, &root.join("target/q1.csv")),
            Some("target/q1.csv".into())
        );
        assert_eq!(
            normalize_watched_path(root, &root.join("data/node_modules/x.csv")),
            Some("data/node_modules/x.csv".into())
        );
        // Root directory itself is ignored.
        assert_eq!(normalize_watched_path(root, root), None);
        // Paths outside root are ignored.
        assert_eq!(
            normalize_watched_path(root, Path::new("/tmp/other/a.dsnb")),
            None
        );
        // Server atomic-save temp files are ignored.
        assert_eq!(
            normalize_watched_path(root, &root.join("notebooks/.ds-tmp-abc123")),
            None
        );
        // Top-level `.git` is ignored.
        assert_eq!(normalize_watched_path(root, &root.join(".git/index")), None);

        // Once Cargo.toml / package.json exist beside `target` / `node_modules`, those build/dep
        // trees are ignored while unrelated `data/target/sales.csv` stays watched.
        std::fs::write(root.join("Cargo.toml"), "[package]\nname = \"x\"\n").unwrap();
        std::fs::create_dir_all(root.join("web")).unwrap();
        std::fs::write(root.join("web/package.json"), "{}\n").unwrap();
        assert_eq!(
            normalize_watched_path(root, &root.join("target/debug/ds")),
            None
        );
        assert_eq!(
            normalize_watched_path(root, &root.join("web/node_modules/pkg/a.js")),
            None
        );
        assert_eq!(
            normalize_watched_path(root, &root.join("data/target/sales.csv")),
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
        );
        assert!(rescan);
        assert!(pending.is_empty());
    }

    #[test]
    fn read_editable_version_handles_large_text_boundary_utf8_binary_and_late_nul() {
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
}
