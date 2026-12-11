import { useCallback, type RefObject } from "react";
import type { FileEntry, RunMode } from "../runtime/index.ts";
import type { CodeMirrorHandle } from "./CodeMirrorEditor.tsx";
import {
  appendStatementToScript,
  formatDataFileSnippet,
  formatSourceSnippet,
  isHostTablePosition,
  isTablePosition,
} from "./paths.ts";
import { selectStatementAtCursor } from "./statementAnalysis.ts";
import { findSnippetTargetCell, nextClientId } from "./tabHelpers.ts";
import {
  isDataScriptSingleEditorTab,
  isNonDataScriptTab,
  type EditableCell,
  type OpenTab,
  type SelectedSource,
} from "./types.ts";
import type { SaveQueuesHandle } from "./useSaveQueues.ts";

export interface UseSnippetInsertionOptions {
  readonly tabsRef: RefObject<OpenTab[]>;
  readonly activeTabIdRef: RefObject<string>;
  readonly editorHandlesRef: RefObject<Map<string, CodeMirrorHandle>>;
  readonly updateTabs: (updater: (prev: OpenTab[]) => OpenTab[]) => void;
  readonly saveQueues: Pick<SaveQueuesHandle, "enqueueNotebook">;
  readonly requestEditorFocus: (editorId: string) => void;
  readonly handleCellChange: (
    tabId: string,
    cellId: string,
    nextText: string,
  ) => void;
  readonly handleScriptChange?: (tabId: string, nextText: string) => void;
  /** Invoked right after Scratchpad Quick Preview or Inspector Preview/Describe inserts a cell. */
  readonly onRunCellAfterPreview?: (
    tabId: string,
    cellId: string,
    cellsOverride: readonly EditableCell[],
  ) => void;
  /** Invoked right after Inspector Preview/Describe appends a query to a `.ds` script tab. */
  readonly onRunScriptAfterSnippet?: (
    tabId: string,
    scriptTextOverride: string,
    mode: RunMode,
    statementIndex?: number,
  ) => void;
}

export interface SnippetInsertionActions {
  readonly insertSnippetIntoActiveEditor: (
    buildSnippet: (
      activeDocPath: string | null,
      docText: string,
      cursorOffset: number,
    ) => string,
  ) => void;
  readonly handleInsertDataFile: (entry: FileEntry) => void;
  readonly handleInsertHostTable: (tableName: string) => void;
  readonly handleInsertSelectedSource: (source: SelectedSource) => void;
  readonly handlePreviewDataFile: (entry: FileEntry) => void;
  readonly handlePreviewSelectedSource: (source: SelectedSource) => void;
  readonly handleDescribeSelectedSource: (source: SelectedSource) => void;
}

/**
 * Coordinates notebook-relative data-file, host-table, Scratchpad quick-preview, and Source Schema
 * preview/describe snippet insertion into the active script or DataScript cell editor
 * (WEB_UI.md §4.1, §4.3).
 */
export function useSnippetInsertion({
  tabsRef,
  activeTabIdRef,
  editorHandlesRef,
  updateTabs,
  saveQueues,
  requestEditorFocus,
  handleCellChange,
  handleScriptChange,
  onRunCellAfterPreview,
  onRunScriptAfterSnippet,
}: UseSnippetInsertionOptions): SnippetInsertionActions {
  const insertSnippetIntoActiveEditor = useCallback(
    (
      buildSnippet: (
        activeDocPath: string | null,
        docText: string,
        cursorOffset: number,
      ) => string,
    ) => {
      const tab = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
      if (
        !tab ||
        tab.loading ||
        tab.loadError ||
        tab.largeFileGate ||
        isNonDataScriptTab(tab)
      ) {
        return;
      }

      if (isDataScriptSingleEditorTab(tab)) {
        const handle = editorHandlesRef.current.get(tab.scriptEditorId);
        if (handle) {
          handle.insertSnippet((docText, offset) =>
            buildSnippet(tab.path, docText, offset),
          );
        }
        return;
      }

      // Notebook or Scratchpad: prefer active cell if DataScript, else last DataScript cell.
      const targetCell = findSnippetTargetCell(tab);
      if (targetCell) {
        const handle = editorHandlesRef.current.get(targetCell.id);
        if (handle) {
          handle.insertSnippet((docText, offset) =>
            buildSnippet(tab.path, docText, offset),
          );
          updateTabs((prev) =>
            prev.map((t) =>
              t.id === tab.id ? { ...t, activeCellId: targetCell.id } : t,
            ),
          );
          return;
        }
      }

      // No DataScript cell exists yet: create one pre-populated with the snippet.
      const snippet = buildSnippet(tab.path, "", 0);
      const newCell: EditableCell = {
        id: nextClientId("cell"),
        kind: "datascript",
        text: snippet,
      };
      const nextCells = [...tab.cells, newCell];
      requestEditorFocus(newCell.id);
      updateTabs((prev) =>
        prev.map((t) =>
          t.id === tab.id
            ? { ...t, cells: nextCells, activeCellId: newCell.id }
            : t,
        ),
      );
      saveQueues.enqueueNotebook(tab.id, nextCells);
    },
    [
      tabsRef,
      activeTabIdRef,
      editorHandlesRef,
      updateTabs,
      saveQueues,
      requestEditorFocus,
    ],
  );

  const handleInsertDataFile = useCallback(
    (entry: FileEntry) => {
      insertSnippetIntoActiveEditor((docPath, docText, offset) =>
        formatDataFileSnippet(docPath, entry.path, {
          tablePosition: isTablePosition(docText, offset),
        }),
      );
    },
    [insertSnippetIntoActiveEditor],
  );

  const handleInsertHostTable = useCallback(
    (tableName: string) => {
      insertSnippetIntoActiveEditor((docPath, docText, offset) =>
        formatSourceSnippet(
          docPath,
          { kind: "table", name: tableName },
          "insert",
          { tablePosition: isHostTablePosition(docText, offset) },
        ),
      );
    },
    [insertSnippetIntoActiveEditor],
  );

  const handleInsertSelectedSource = useCallback(
    (source: SelectedSource) => {
      if (source.kind === "file") {
        handleInsertDataFile(source.entry);
      } else {
        handleInsertHostTable(source.name);
      }
    },
    [handleInsertDataFile, handleInsertHostTable],
  );

  const runSourceQuery = useCallback(
    (source: SelectedSource, mode: "preview" | "describe") => {
      const tab = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
      if (
        !tab ||
        tab.loading ||
        tab.loadError ||
        tab.largeFileGate ||
        isNonDataScriptTab(tab)
      ) {
        return;
      }

      const snippet = formatSourceSnippet(
        tab.path,
        source.kind === "file"
          ? { kind: "file", path: source.entry.path }
          : { kind: "table", name: source.name },
        mode,
      );

      if (isDataScriptSingleEditorTab(tab)) {
        const nextText = appendStatementToScript(tab.scriptText, snippet);
        const handle = editorHandlesRef.current.get(tab.scriptEditorId);
        if (handle) {
          handle.replaceDoc(nextText);
        } else {
          handleScriptChange?.(tab.id, nextText);
        }
        const selected = selectStatementAtCursor(nextText, nextText.length);
        onRunScriptAfterSnippet?.(
          tab.id,
          nextText,
          selected.mode,
          selected.mode === "statement" ? selected.statementIndex : undefined,
        );
        return;
      }

      // Reuse the lone empty cell of an untouched Scratchpad; otherwise insert a new DataScript
      // cell right below the active cell (or at the bottom) and run it immediately.
      if (
        tab.kind === "scratchpad" &&
        tab.cells.length === 1 &&
        tab.cells[0]?.kind === "datascript" &&
        tab.cells[0].text.trim().length === 0
      ) {
        const firstCell = tab.cells[0];
        const nextCells = [{ ...firstCell, text: snippet }];
        const handle = editorHandlesRef.current.get(firstCell.id);
        if (handle) {
          handle.replaceDoc(snippet);
        } else {
          handleCellChange(tab.id, firstCell.id, snippet);
        }
        onRunCellAfterPreview?.(tab.id, firstCell.id, nextCells);
        return;
      }

      const newCell: EditableCell = {
        id: nextClientId("cell"),
        kind: "datascript",
        text: snippet,
      };
      const activeIdx = tab.activeCellId
        ? tab.cells.findIndex((c) => c.id === tab.activeCellId)
        : -1;
      const insertAt = activeIdx >= 0 ? activeIdx + 1 : tab.cells.length;
      const nextCells = [
        ...tab.cells.slice(0, insertAt),
        newCell,
        ...tab.cells.slice(insertAt),
      ];
      requestEditorFocus(newCell.id);
      updateTabs((prev) =>
        prev.map((t) =>
          t.id === tab.id
            ? { ...t, cells: nextCells, activeCellId: newCell.id }
            : t,
        ),
      );
      saveQueues.enqueueNotebook(tab.id, nextCells);
      onRunCellAfterPreview?.(tab.id, newCell.id, nextCells);
    },
    [
      tabsRef,
      activeTabIdRef,
      editorHandlesRef,
      updateTabs,
      saveQueues,
      requestEditorFocus,
      handleCellChange,
      handleScriptChange,
      onRunCellAfterPreview,
      onRunScriptAfterSnippet,
    ],
  );

  const handlePreviewSelectedSource = useCallback(
    (source: SelectedSource) => {
      runSourceQuery(source, "preview");
    },
    [runSourceQuery],
  );

  const handleDescribeSelectedSource = useCallback(
    (source: SelectedSource) => {
      runSourceQuery(source, "describe");
    },
    [runSourceQuery],
  );

  const handlePreviewDataFile = useCallback(
    (entry: FileEntry) => {
      const tab = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
      if (!tab || tab.kind !== "scratchpad") {
        return;
      }
      const snippet = formatDataFileSnippet(tab.path, entry.path, {
        preview: true,
      });
      const firstCell = tab.cells[0];
      if (firstCell && firstCell.kind === "datascript") {
        const nextCells = tab.cells.map((c) =>
          c.id === firstCell.id ? { ...c, text: snippet } : c,
        );
        const handle = editorHandlesRef.current.get(firstCell.id);
        if (handle) {
          handle.replaceDoc(snippet);
        } else {
          handleCellChange(tab.id, firstCell.id, snippet);
        }
        onRunCellAfterPreview?.(tab.id, firstCell.id, nextCells);
      }
    },
    [
      tabsRef,
      activeTabIdRef,
      editorHandlesRef,
      handleCellChange,
      onRunCellAfterPreview,
    ],
  );

  return {
    insertSnippetIntoActiveEditor,
    handleInsertDataFile,
    handleInsertHostTable,
    handleInsertSelectedSource,
    handlePreviewDataFile,
    handlePreviewSelectedSource,
    handleDescribeSelectedSource,
  };
}
