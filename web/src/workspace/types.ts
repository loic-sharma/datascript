import type { CellKind, FileEntry } from "../runtime/types.ts";
import type { SaveQueueState } from "../runtime/saveQueue.ts";

export type TabKind = "notebook" | "script" | "scratchpad";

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
  | "unsaved";

export interface OpenTab {
  readonly id: string;
  readonly kind: TabKind;
  /** Workspace-relative POSIX path, or `null` for an unsaved Scratchpad. */
  readonly path: string | null;
  /** Display name in the tab bar (basename for saved files, `"Scratchpad"` for scratchpads). */
  readonly title: string;
  /** True while initially fetching file contents from `runtime.readFile`. */
  readonly loading: boolean;
  /** Error message if `readFile` failed. */
  readonly loadError: string | null;
  /** Error message if a newly created file exists on disk but auto-save queue init failed. */
  readonly autoSaveInitError?: string | null;
  /** Cells for `notebook` and `scratchpad` tabs. */
  readonly cells: readonly EditableCell[];
  /** Script text for `script` (`.ds`) tabs. */
  readonly scriptText: string;
  /** Stable CodeMirror state key for `.ds` scripts (changes on Reload from disk). */
  readonly scriptEditorId: string;
  /** Currently focused cell ID (for notebook/scratchpad tabs). */
  readonly activeCellId: string | null;
  /** Whether the Scratchpad quick-preview strip has been dismissed. */
  readonly quickPreviewDismissed: boolean;
  /** Whether this tab is pinned to the left of the tab bar (M4-17). */
  readonly pinned?: boolean;
  /** Snapshot of the tab's `FileSaveQueue` state (`null` for unsaved Scratchpads). */
  readonly saveState: SaveQueueState | null;
}

export type SelectedSource =
  | { readonly kind: "file"; readonly entry: FileEntry }
  | { readonly kind: "table"; readonly name: string };

/** Maps a tab's `FileSaveQueue` state to its simplified visual status for the tab bar. */
export function getTabSaveStatus(tab: OpenTab): TabSaveStatus {
  if (tab.path === null) {
    return "unsaved";
  }
  if (tab.loadError !== null) {
    return "load_error";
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
  }
}
