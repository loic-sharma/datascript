import { useCallback, type RefObject } from "react";
import type { FileEntry } from "../runtime/index.ts";
import type { CodeMirrorHandle } from "./CodeMirrorEditor.tsx";
import {
  formatDataFileSnippet,
  isHostTablePosition,
  isTablePosition,
} from "./paths.ts";
import { findSnippetTargetCell, nextClientId } from "./tabHelpers.ts";
import type { EditableCell, OpenTab, SelectedSource } from "./types.ts";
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
}

/**
 * Coordinates notebook-relative data-file, host-table, and Scratchpad quick-preview snippet
 * insertion into the active script or DataScript cell editor (WEB_UI.md §4.1).
 */
export function useSnippetInsertion({
  tabsRef,
  activeTabIdRef,
  editorHandlesRef,
  updateTabs,
  saveQueues,
  requestEditorFocus,
  handleCellChange,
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
      if (!tab || tab.loading || tab.loadError) {
        return;
      }

      if (tab.kind === "script") {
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
      insertSnippetIntoActiveEditor((_docPath, docText, offset) =>
        isHostTablePosition(docText, offset) ? tableName : `from ${tableName}`,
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
        const handle = editorHandlesRef.current.get(firstCell.id);
        if (handle) {
          handle.replaceDoc(snippet);
          return;
        }
        handleCellChange(tab.id, firstCell.id, snippet);
      }
    },
    [tabsRef, activeTabIdRef, editorHandlesRef, handleCellChange],
  );

  return {
    insertSnippetIntoActiveEditor,
    handleInsertDataFile,
    handleInsertHostTable,
    handleInsertSelectedSource,
    handlePreviewDataFile,
  };
}
