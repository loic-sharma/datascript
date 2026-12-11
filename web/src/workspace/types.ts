import type {
  CellKind,
  FileEntry,
  ReadOnlyReason,
} from "../runtime/types.ts";
import type { SaveQueueState } from "../runtime/saveQueue.ts";

export type TabKind =
  | "notebook"
  | "script"
  | "text"
  | "markdown"
  | "data"
  | "scratchpad";

export interface EditableCell {
  /** Stable client-side key for React reconciliation and CodeMirror state persistence. */
  readonly id: string;
  readonly kind: CellKind;
  readonly text: string;
  /** For Markdown cells: `true` when editing raw source in CodeMirror; `false`/omitted when rendered. */
  readonly editing?: boolean;
}

export type TabSaveStatus =
  | "saved"
  | "saving"
  | "conflict"
  | "error"
  | "load_error"
  | "unsaved"
  | "read_only"
  | "temporary";

export interface OpenTab {
  readonly id: string;
  readonly kind: TabKind;
  /** Workspace-relative POSIX path for disk-backed documents, or `null` for Scratchpads and temporary data tabs. */
  readonly path: string | null;
  /** Backing workspace data file entry for temporary `data` file tabs (M4-28). */
  readonly sourceEntry?: FileEntry;
  /** Display name in the tab bar (basename for saved/data files, `"Scratchpad"` for scratchpads). */
  readonly title: string;
  /** True while initially fetching file contents from `runtime.readFile`. */
  readonly loading: boolean;
  /** Error message if `readFile` failed. */
  readonly loadError: string | null;
  /** Error message if a newly created file exists on disk but auto-save queue init failed. */
  readonly autoSaveInitError?: string | null;
  /** True when the server marks this text file read-only (hidden/clutter path or Unix executable). */
  readonly readOnly?: boolean;
  /** Server-supplied reason why this tab is read-only; omitted when writable. */
  readonly readOnlyReason?: ReadOnlyReason;
  /**
   * True when a writable tab flipped to read-only while local edits were unsaved (e.g. `chmod +x`
   * before debounce), so close and page-unload guards still warn before discarding the edits on
   * screen even after the save queue is disposed.
   */
  readonly unsavedReadOnlyEdits?: boolean;
  /** Cells for `notebook` and `scratchpad` tabs. */
  readonly cells: readonly EditableCell[];
  /** Text content for single-editor tabs (`script` `.ds`, plain `text`, `markdown` `.md`, and `data` views). */
  readonly scriptText: string;
  /** Stable CodeMirror state key for single-editor tabs (changes on Reload from disk). */
  readonly scriptEditorId: string;
  /** For `markdown` file tabs: `true` when editing raw source in CodeMirror; `false`/omitted when rendered. */
  readonly markdownEditing?: boolean;
  /** Currently focused cell ID (for notebook/scratchpad tabs). */
  readonly activeCellId: string | null;
  /** Whether the Scratchpad quick-preview strip has been dismissed. */
  readonly quickPreviewDismissed: boolean;
  /** Whether this tab is pinned to the left of the tab bar (M4-17). */
  readonly pinned?: boolean;
  /** Snapshot of the tab's `FileSaveQueue` state (`null` for unsaved Scratchpads and read-only files). */
  readonly saveState: SaveQueueState | null;
  /** Monotonic load generation incremented whenever `fetchIntoTab` commits a loaded disk file (M4-07). */
  readonly loadSeq?: number;
}

export type SelectedSource =
  | { readonly kind: "file"; readonly entry: FileEntry }
  | { readonly kind: "table"; readonly name: string };

/** Returns `true` when `tab` is a cell-based notebook or Scratchpad. */
export function isNotebookTab(tab: Pick<OpenTab, "kind">): boolean {
  return tab.kind === "notebook" || tab.kind === "scratchpad";
}

/** Returns `true` when `tab` is a single-editor disk-backed text document (`.ds`, plain text, or `.md`). */
export function isTextDocTab(tab: Pick<OpenTab, "kind">): boolean {
  return (
    tab.kind === "script" || tab.kind === "text" || tab.kind === "markdown"
  );
}

/**
 * Returns `true` when `tab` is a non-DataScript text document (`text` or `markdown` file tab):
 * no DataScript live check, no Run controls, no snippet insertion, and supports `readOnly`.
 */
export function isNonDataScriptTab(tab: Pick<OpenTab, "kind">): boolean {
  return tab.kind === "text" || tab.kind === "markdown";
}

/**
 * Returns `true` when `tab` is a single-editor DataScript view (`.ds` script or temporary
 * `data` file tab) backed by `scriptText` / `scriptEditorId`.
 */
export function isDataScriptSingleEditorTab(
  tab: Pick<OpenTab, "kind">,
): boolean {
  return tab.kind === "script" || tab.kind === "data";
}

/**
 * Returns the workspace-relative display path associated with a tab: `tab.path` for disk-backed
 * files, `tab.sourceEntry.path` for temporary data file tabs, or `null` for Scratchpads.
 */
export function getTabDisplayPath(
  tab: Pick<OpenTab, "path" | "sourceEntry">,
): string | null {
  return tab.path ?? tab.sourceEntry?.path ?? null;
}

/**
 * Returns `true` when clicking or pressing `Enter`/`Space` on `entry` in the File Explorer should
 * open it in a tab. Includes `.dsnb` notebooks, `.ds` scripts, plain `text` files, `.md` Markdown
 * files (M4-27), supported `data` files (temporary data view tabs, M4-28), and unprobed `other`
 * entries (`probed === false`, e.g. macOS `SF_DATALESS` cloud placeholders or files past
 * `MAX_TEXT_PROBES_PER_LISTING`) so `GET /api/file` can validate/download on demand.
 */
export function canOpenFileEntry(entry: FileEntry): boolean {
  if (
    entry.kind === "notebook" ||
    entry.kind === "script" ||
    entry.kind === "text" ||
    entry.kind === "markdown" ||
    entry.kind === "data"
  ) {
    return true;
  }
  return entry.kind === "other" && entry.probed === false;
}

/** Maps a tab's `FileSaveQueue` state to its simplified visual status for the tab bar. */
export function getTabSaveStatus(tab: OpenTab): TabSaveStatus {
  if (tab.kind === "data") {
    return "temporary";
  }
  if (tab.path === null) {
    return "unsaved";
  }
  if (tab.loadError !== null) {
    return "load_error";
  }
  if (tab.readOnly) {
    return "read_only";
  }
  const state = tab.saveState;
  if (!state) {
    // A tab that finished loading with a disk path but has no save queue attached cannot
    // auto-save; never report it as "saved".
    return tab.loading ? "saved" : "error";
  }
  switch (state.status) {
    case "pending":
    case "saving":
    case "retrying":
      return "saving";
    case "conflict":
      return "conflict";
    case "error":
      return "error";
    case "idle":
      return state.hasUnsavedChanges ? "saving" : "saved";
  }
}

/** Human-readable status string shown in tab tooltips (DESIGN.md §6). */
export function getTabSaveStatusLabel(status: TabSaveStatus): string {
  switch (status) {
    case "saved":
      return "Saved";
    case "saving":
      return "Saving…";
    case "conflict":
      return "Auto-save paused: changed on disk";
    case "error":
      return "Save failed";
    case "load_error":
      return "Could not open";
    case "unsaved":
      return "Unsaved";
    case "read_only":
      return "Read-only";
    case "temporary":
      return "Temporary (not saved)";
  }
}
