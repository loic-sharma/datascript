//! Per-root UI preferences persisted in the user's OS config directory (WEB_UI.md §3, §6, D-066).
//!
//! Because `ds ui` binds a random port on each launch, browser `localStorage` resets across
//! restarts. Preferences (`rowLimit`, `theme`) are therefore stored server-side under
//! `<config_dir>/datascript/ui-prefs.json`, keyed by the canonical workspace root path.

use std::collections::BTreeMap;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

/// Default UI result row cap (D-066, WEB_UI.md §3).
pub const DEFAULT_ROW_LIMIT: usize = 10_000;

const PREFS_FILE_NAME: &str = "ui-prefs.json";
const PREFS_SCHEMA_VERSION: u32 = 1;

/// UI color theme preference (WEB_UI.md §1).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    /// Dark theme (default).
    #[default]
    Dark,
    /// High-contrast light theme.
    Light,
    /// Follow the operating system preference.
    System,
}

/// Persisted UI preferences for one workspace root.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePrefs {
    /// Maximum rows streamed to the UI grid per query (default [`DEFAULT_ROW_LIMIT`]).
    #[serde(default = "default_row_limit")]
    pub row_limit: usize,
    /// Active UI theme.
    #[serde(default)]
    pub theme: Theme,
}

fn default_row_limit() -> usize {
    DEFAULT_ROW_LIMIT
}

impl Default for WorkspacePrefs {
    fn default() -> Self {
        WorkspacePrefs {
            row_limit: DEFAULT_ROW_LIMIT,
            theme: Theme::Dark,
        }
    }
}

/// Partial update accepted by `PATCH /api/prefs`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrefsPatch {
    /// New row limit (must be at least 1). Accepts both `rowLimit` and `row_limit`.
    #[serde(default, alias = "row_limit")]
    pub row_limit: Option<usize>,
    /// New UI theme.
    #[serde(default)]
    pub theme: Option<Theme>,
}

/// On-disk JSON envelope holding preferences for all workspace roots.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct PrefsFile {
    #[serde(default = "default_version")]
    version: u32,
    #[serde(default)]
    workspaces: BTreeMap<String, WorkspacePrefs>,
}

fn default_version() -> u32 {
    PREFS_SCHEMA_VERSION
}

/// Why a preference update failed.
#[derive(Debug)]
pub(crate) enum PrefsError {
    /// The caller sent an invalid value (e.g. `rowLimit: 0`).
    Invalid(String),
    /// Persisting to disk failed.
    Io(io::Error),
}

/// Thread-safe, atomic per-root preference store backed by `<config_dir>/ui-prefs.json`.
#[derive(Debug)]
pub(crate) struct PrefsStore {
    root_key: String,
    file_path: Option<PathBuf>,
    state: Mutex<WorkspacePrefs>,
}

impl PrefsStore {
    /// Opens (or initializes) a preference store for canonical workspace `root`.
    ///
    /// If `config_dir_override` is `Some`, preferences are written to
    /// `<config_dir_override>/ui-prefs.json`; otherwise to
    /// `<dirs::config_dir()>/datascript/ui-prefs.json`.
    pub(crate) fn new(root: PathBuf, config_dir_override: Option<PathBuf>) -> Self {
        let root_key = root.to_string_lossy().into_owned();
        let file_path = config_dir_override
            .or_else(|| dirs::config_dir().map(|d| d.join("datascript")))
            .map(|dir| dir.join(PREFS_FILE_NAME));
        let initial = file_path
            .as_deref()
            .and_then(|p| read_prefs_file(p).ok())
            .and_then(|file| file.workspaces.get(&root_key).cloned())
            .unwrap_or_default();
        PrefsStore {
            root_key,
            file_path,
            state: Mutex::new(initial),
        }
    }

    /// Returns the current preferences for this workspace root, reloading from disk when present.
    pub(crate) fn load(&self) -> WorkspacePrefs {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(path) = &self.file_path
            && let Ok(file) = read_prefs_file(path)
            && let Some(saved) = file.workspaces.get(&self.root_key)
        {
            *guard = saved.clone();
        }
        guard.clone()
    }

    /// Validates `patch`, merges it into this workspace's preferences, and writes atomically.
    pub(crate) fn update(&self, patch: PrefsPatch) -> Result<WorkspacePrefs, PrefsError> {
        if let Some(0) = patch.row_limit {
            return Err(PrefsError::Invalid("`rowLimit` must be at least 1".into()));
        }

        let Some(path) = self.file_path.as_deref() else {
            return Err(PrefsError::Io(io::Error::new(
                io::ErrorKind::NotFound,
                "no OS config directory is available for saving preferences",
            )));
        };

        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());

        // Re-read the shared file so concurrent servers for other roots are preserved. Only
        // start from an empty file when it does not exist yet; never overwrite a corrupt or
        // unreadable file and wipe other workspaces' settings.
        let mut file = match read_prefs_file(path) {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => PrefsFile {
                version: PREFS_SCHEMA_VERSION,
                workspaces: BTreeMap::new(),
            },
            Err(e) => return Err(PrefsError::Io(e)),
        };

        let mut current = file
            .workspaces
            .get(&self.root_key)
            .cloned()
            .unwrap_or_else(|| guard.clone());

        if let Some(limit) = patch.row_limit {
            current.row_limit = limit;
        }
        if let Some(theme) = patch.theme {
            current.theme = theme;
        }

        file.version = PREFS_SCHEMA_VERSION;
        file.workspaces
            .insert(self.root_key.clone(), current.clone());

        write_prefs_file_atomic(path, &file).map_err(PrefsError::Io)?;

        *guard = current.clone();
        Ok(current)
    }
}

fn read_prefs_file(path: &Path) -> io::Result<PrefsFile> {
    let bytes = std::fs::read(path)?;
    let mut file: PrefsFile = serde_json::from_slice(&bytes)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    // Guard against hand-edited or corrupt `rowLimit: 0` on disk.
    for prefs in file.workspaces.values_mut() {
        if prefs.row_limit == 0 {
            prefs.row_limit = DEFAULT_ROW_LIMIT;
        }
    }
    Ok(file)
}

fn write_prefs_file_atomic(path: &Path, file: &PrefsFile) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "prefs path has no parent"))?;
    std::fs::create_dir_all(parent)?;

    let mut json = serde_json::to_vec_pretty(file).map_err(io::Error::other)?;
    json.push(b'\n');

    let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
    tmp.write_all(&json)?;
    tmp.as_file().sync_all()?;
    tmp.persist(path).map_err(|e| e.error)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn corrupt_prefs_file_errors_instead_of_overwriting_other_workspaces() {
        let dir = tempfile::tempdir().unwrap();
        let prefs_path = dir.path().join(PREFS_FILE_NAME);
        let corrupt = r#"{ "version": 1, "workspaces": { "/other": { "theme": "light", } } }"#;
        std::fs::write(&prefs_path, corrupt).unwrap();

        let store = PrefsStore::new(
            PathBuf::from("/workspace-a"),
            Some(dir.path().to_path_buf()),
        );
        let err = store.update(PrefsPatch {
            row_limit: None,
            theme: Some(Theme::Light),
        });
        assert!(matches!(err, Err(PrefsError::Io(_))), "{err:?}");
        // Original corrupt file must remain untouched on disk so other workspaces aren't wiped.
        assert_eq!(std::fs::read_to_string(&prefs_path).unwrap(), corrupt);
    }

    #[test]
    fn missing_config_dir_errors_instead_of_silently_succeeding() {
        let store = PrefsStore {
            root_key: "/workspace-a".into(),
            file_path: None,
            state: Mutex::new(WorkspacePrefs::default()),
        };
        let err = store.update(PrefsPatch {
            row_limit: Some(500),
            theme: None,
        });
        assert!(matches!(err, Err(PrefsError::Io(_))), "{err:?}");
    }
}
