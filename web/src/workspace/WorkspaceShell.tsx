import type { EditorState } from "@codemirror/state";
import { RefreshCw } from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Banner,
  Button,
  Icon,
  Splitter,
  Toast,
  type ToastVariant,
} from "../components/ui/index.ts";
import {
  FileSaveQueue,
  isRuntimeError,
  type Cell,
  type CellKind,
  type FileEntry,
  type Runtime,
  type WorkspaceInfo,
} from "../runtime/index.ts";
import { useTheme } from "../theme/index.ts";
import type { CodeMirrorHandle } from "./CodeMirrorEditor.tsx";
import {
  ConfirmDiscardTabDialog,
  NewNotebookDialog,
  SaveScratchpadDialog,
} from "./Dialogs.tsx";
import { FileTreePane } from "./FileTreePane.tsx";
import { InspectorPane } from "./InspectorPane.tsx";
import { NotebookCanvas } from "./NotebookCanvas.tsx";
import { TabBar } from "./TabBar.tsx";
import {
  basenamePosix,
  dirnamePosix,
  formatDataFileSnippet,
  isHostTablePosition,
  isTablePosition,
} from "./paths.ts";
import { isMacPlatform } from "./platform.ts";
import type { EditableCell, OpenTab, SelectedSource } from "./types.ts";

const DEFAULT_LEFT_WIDTH = 256;
const MIN_LEFT_WIDTH = 180;
const MAX_LEFT_WIDTH = 480;

const DEFAULT_RIGHT_WIDTH = 320;
const MIN_RIGHT_WIDTH = 240;
const MAX_RIGHT_WIDTH = 520;

const AUTO_SAVE_DEBOUNCE_MS = 500;
const MAX_SCAN_DIRS = 40;
const MAX_SCAN_DEPTH = 4;
const MAX_PICKER_SCAN_DIRS = 120;
const MAX_PICKER_SCAN_DEPTH = 8;
const MAX_PREVIEW_DATA_FILES = 20;

let idCounter = 0;
function nextClientId(prefix: string): string {
  idCounter += 1;
  return `${prefix}-${idCounter}`;
}

function createScratchpadTab(): OpenTab {
  const firstCell: EditableCell = {
    id: nextClientId("cell"),
    kind: "datascript",
    text: "",
  };
  return {
    id: nextClientId("tab"),
    kind: "scratchpad",
    path: null,
    title: "Scratchpad",
    loading: false,
    loadError: null,
    cells: [firstCell],
    scriptText: "",
    scriptEditorId: nextClientId("script"),
    activeCellId: firstCell.id,
    quickPreviewDismissed: false,
    saveState: null,
  };
}

function isPristineScratchpad(tab: OpenTab): boolean {
  return (
    tab.kind === "scratchpad" &&
    tab.path === null &&
    tab.cells.length === 1 &&
    tab.cells[0]!.kind === "datascript" &&
    tab.cells[0]!.text.length === 0
  );
}

function cellsEqual(a: readonly Cell[], b: readonly Cell[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.kind !== b[i]!.kind || a[i]!.text !== b[i]!.text) {
      return false;
    }
  }
  return true;
}

/**
 * Matches a modifier+letter shortcut by logical key (`event.key`) on Latin keyboard layouts
 * (QWERTY, Dvorak, Colemak, AZERTY, etc.), falling back to physical `event.code` only when
 * `event.key` is not an ASCII letter (e.g. non-Latin keyboard layouts).
 */
function matchesShortcutLetter(
  event: KeyboardEvent,
  letter: string,
  fallbackCode: string,
): boolean {
  if (/^[a-z]$/i.test(event.key)) {
    return event.key.toLowerCase() === letter;
  }
  return event.code === fallbackCode;
}

interface ToastMessage {
  readonly id: number;
  readonly variant: ToastVariant;
  readonly text: string;
}

type ConnectionState =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly info: WorkspaceInfo }
  | { readonly status: "error"; readonly message: string; readonly kind: string };

export interface WorkspaceShellProps {
  runtime: Runtime;
}

/**
 * M4 v1 three-pane workspace shell:
 * - Left pane: working-directory tree, live filter, hidden toggle, New Notebook, Attached Tables
 * - Center pane: multi-file tab bar (D-069), cell list / script editor, Scratchpad quick-preview,
 *   debounced auto-save via `FileSaveQueue`, and 409 conflict banner
 * - Right pane: collapsible inspector shell (starts collapsed; populated in M4-04)
 */
export function WorkspaceShell({ runtime }: WorkspaceShellProps) {
  const { resolved: resolvedTheme, setTheme } = useTheme();

  // Connection & workspace metadata
  const [connection, setConnection] = useState<ConnectionState>({
    status: "loading",
  });
  const connectionRef = useRef<ConnectionState>(connection);
  connectionRef.current = connection;
  const [connectAttempt, setConnectAttempt] = useState(0);

  // Pane layout state (right pane starts collapsed per WEB_UI.md §4)
  const [leftOpen, setLeftOpen] = useState(true);
  const [rightOpen, setRightOpen] = useState(false);
  const [leftWidth, setLeftWidth] = useState(DEFAULT_LEFT_WIDTH);
  const [rightWidth, setRightWidth] = useState(DEFAULT_RIGHT_WIDTH);

  // Workspace file tree state
  const [showHidden, setShowHidden] = useState(false);
  const showHiddenRef = useRef(showHidden);
  showHiddenRef.current = showHidden;
  const [entriesByDir, setEntriesByDir] = useState<
    Record<string, readonly FileEntry[]>
  >({});
  const entriesByDirRef = useRef(entriesByDir);
  entriesByDirRef.current = entriesByDir;
  const [loadingDirs, setLoadingDirs] = useState<Set<string>>(() => new Set());
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(
    () => new Set(),
  );
  const expandedDirsRef = useRef(expandedDirs);
  expandedDirsRef.current = expandedDirs;
  const treeScanGenRef = useRef(0);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [selectedSource, setSelectedSource] = useState<SelectedSource | null>(
    null,
  );

  // Open tabs state (starts with a Scratchpad per WEB_UI.md §2)
  const initialScratchpad = useMemo(() => createScratchpadTab(), []);
  const [tabs, setTabs] = useState<OpenTab[]>(() => [initialScratchpad]);
  const [activeTabId, setActiveTabId] = useState<string>(initialScratchpad.id);
  const tabsRef = useRef<OpenTab[]>(tabs);
  tabsRef.current = tabs;
  const activeTabIdRef = useRef<string>(activeTabId);
  activeTabIdRef.current = activeTabId;

  // Per-tab FileSaveQueue instances & unsub callbacks
  const saveQueuesRef = useRef<
    Map<string, { queue: FileSaveQueue; unsubscribe: () => void }>
  >(new Map());
  // Track tabs currently flushing before close to ignore duplicate Close clicks.
  const closingTabIdsRef = useRef<Set<string>>(new Set());
  // Track directories loaded by `loadDirectory` during the current `treeScanGenRef` so an
  // atomic `scanWorkspaceTree` commit never clobbers a folder expanded mid-scan.
  const scanGenExtraDirsRef = useRef<{
    gen: number;
    entries: Record<string, readonly FileEntry[]>;
  }>({ gen: 0, entries: {} });
  // Shared CodeMirror EditorState cache (preserves undo/redo history across tab switches)
  const editorStateCacheRef = useRef<Map<string, EditorState>>(new Map());
  // Shared scrollTop cache (preserves scroll position across tab switches)
  const scrollTopCacheRef = useRef<Map<string, number>>(new Map());
  // Ref to active scrollable canvas element
  const canvasScrollRef = useRef<HTMLDivElement | null>(null);
  // Live imperative handles for currently mounted editors
  const editorHandlesRef = useRef<Map<string, CodeMirrorHandle>>(new Map());
  // Editor ID waiting to receive focus once mounted
  const pendingFocusEditorIdRef = useRef<string | null>(null);

  // Dialogs, per-tab conflict action busy state, and toast feedback
  const [newNotebookOpen, setNewNotebookOpen] = useState(false);
  const newNotebookOpenRef = useRef(newNotebookOpen);
  newNotebookOpenRef.current = newNotebookOpen;
  const [saveScratchpadOpen, setSaveScratchpadOpen] = useState(false);
  const saveScratchpadOpenRef = useRef(saveScratchpadOpen);
  saveScratchpadOpenRef.current = saveScratchpadOpen;
  const [pendingDiscardTab, setPendingDiscardTab] = useState<{
    readonly id: string;
    readonly title: string;
    readonly reason: "conflict" | "error" | "unsaved";
  } | null>(null);
  const pendingDiscardTabRef = useRef(pendingDiscardTab);
  pendingDiscardTabRef.current = pendingDiscardTab;
  const [resolvingConflictByTab, setResolvingConflictByTab] = useState<
    Record<string, "reload" | "overwrite">
  >({});
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );

  // Flush pending debounced edits on unmount rather than discarding them silently.
  useEffect(() => {
    const queues = saveQueuesRef.current;
    return () => {
      for (const entry of queues.values()) {
        entry.unsubscribe();
        const state = entry.queue.getState();
        if (state.hasUnsavedChanges && state.status !== "conflict") {
          void entry.queue.flush().finally(() => {
            entry.queue.dispose();
          });
        } else {
          entry.queue.dispose();
        }
      }
      queues.clear();
      if (toastTimerRef.current !== undefined) {
        clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  // Warn before page unload and flush pending saves when any file has unsaved changes.
  useEffect(() => {
    const flushPendingQueues = (): boolean => {
      let anyUnsaved = false;
      for (const entry of saveQueuesRef.current.values()) {
        const state = entry.queue.getState();
        if (state.hasUnsavedChanges) {
          anyUnsaved = true;
          if (state.status !== "conflict" && state.status !== "error") {
            void entry.queue.flush();
          }
        }
      }
      for (const tab of tabsRef.current) {
        if (
          (tab.path === null && !isPristineScratchpad(tab)) ||
          tab.autoSaveInitError
        ) {
          anyUnsaved = true;
        }
      }
      return anyUnsaved;
    };

    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      if (flushPendingQueues()) {
        event.preventDefault();
        event.returnValue = "";
      }
    };

    const handlePageHide = () => {
      flushPendingQueues();
    };

    window.addEventListener("beforeunload", handleBeforeUnload);
    window.addEventListener("pagehide", handlePageHide);
    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);
      window.removeEventListener("pagehide", handlePageHide);
    };
  }, []);

  const showToast = useCallback(
    (text: string, variant: ToastVariant = "success") => {
      if (toastTimerRef.current !== undefined) {
        clearTimeout(toastTimerRef.current);
      }
      const id = Date.now();
      setToast({ id, variant, text });
      toastTimerRef.current = setTimeout(() => {
        setToast((cur) => (cur?.id === id ? null : cur));
      }, 4_000);
    },
    [],
  );

  const setTabConflictBusy = useCallback(
    (tabId: string, action: "reload" | "overwrite" | null) => {
      setResolvingConflictByTab((prev) => {
        if (action === null) {
          if (!(tabId in prev)) {
            return prev;
          }
          const next = { ...prev };
          delete next[tabId];
          return next;
        }
        return { ...prev, [tabId]: action };
      });
    },
    [],
  );

  // Synchronously updates `tabsRef.current` alongside React state so save queues always see
  // the exact latest cell/script list even under rapid consecutive edits.
  const updateTabs = useCallback((updater: (prev: OpenTab[]) => OpenTab[]) => {
    const next = updater(tabsRef.current);
    tabsRef.current = next;
    setTabs(next);
  }, []);

  const disposeTabResources = useCallback(
    (tab: OpenTab) => {
      const queueEntry = saveQueuesRef.current.get(tab.id);
      if (queueEntry) {
        queueEntry.unsubscribe();
        saveQueuesRef.current.delete(tab.id);
        queueEntry.queue.dispose();
      }
      closingTabIdsRef.current.delete(tab.id);
      for (const cell of tab.cells) {
        editorStateCacheRef.current.delete(cell.id);
      }
      editorStateCacheRef.current.delete(tab.scriptEditorId);
      scrollTopCacheRef.current.delete(tab.id);
      setTabConflictBusy(tab.id, null);
    },
    [setTabConflictBusy],
  );

  const attachSaveQueue = useCallback(
    (tabId: string, filePath: string, initialVersion: string) => {
      const existing = saveQueuesRef.current.get(tabId);
      if (existing) {
        existing.unsubscribe();
        existing.queue.dispose();
      }
      const queue = new FileSaveQueue({
        runtime,
        path: filePath,
        initialVersion,
        debounceMs: AUTO_SAVE_DEBOUNCE_MS,
      });
      const unsubscribe = queue.subscribe((nextSaveState) => {
        updateTabs((prev) =>
          prev.map((t) =>
            t.id === tabId ? { ...t, saveState: nextSaveState } : t,
          ),
        );
      });
      saveQueuesRef.current.set(tabId, { queue, unsubscribe });
      updateTabs((prev) =>
        prev.map((t) =>
          t.id === tabId ? { ...t, saveState: queue.getState() } : t,
        ),
      );
      return queue;
    },
    [runtime, updateTabs],
  );

  // ---------------------------------------------------------------------------
  // Workspace connection & directory listing
  // ---------------------------------------------------------------------------

  const scanWorkspaceTree = useCallback(
    async (includeHidden: boolean) => {
      const scanGen = ++treeScanGenRef.current;
      scanGenExtraDirsRef.current = { gen: scanGen, entries: {} };
      const isInitialLoad = entriesByDirRef.current[""] === undefined;
      const markedLoading = ["", ...expandedDirsRef.current];

      setTreeError(null);
      setLoadingDirs((prev) => {
        const next = new Set(prev);
        for (const dir of markedLoading) {
          next.add(dir);
        }
        return next;
      });

      try {
        const rootEntries = await runtime.listFiles("", { includeHidden });
        if (scanGen !== treeScanGenRef.current) {
          return;
        }
        const scannedMap: Record<string, readonly FileEntry[]> = {
          "": rootEntries,
        };
        // On first load, paint the root immediately; on refreshes (e.g. toggling hidden files),
        // keep existing expanded folders visible (with loading spinners) until the scan finishes.
        if (isInitialLoad) {
          setEntriesByDir({ "": rootEntries });
        }

        // Background breadth-first scan (bounded) so Scratchpad quick-preview, folder dropdowns,
        // and live filename filter see nested workspace entries immediately.
        const queue: Array<{ dir: string; depth: number }> = [];
        for (const entry of rootEntries) {
          if (entry.kind === "directory") {
            queue.push({ dir: entry.path, depth: 1 });
          }
        }

        let scanned = 1;
        while (queue.length > 0 && scanned < MAX_SCAN_DIRS) {
          if (scanGen !== treeScanGenRef.current) {
            return;
          }
          const current = queue.shift()!;
          if (current.depth > MAX_SCAN_DEPTH) {
            continue;
          }
          scanned += 1;
          try {
            const children = await runtime.listFiles(current.dir, {
              includeHidden,
            });
            if (scanGen !== treeScanGenRef.current) {
              return;
            }
            scannedMap[current.dir] = children;
            for (const child of children) {
              if (child.kind === "directory" && current.depth < MAX_SCAN_DEPTH) {
                queue.push({ dir: child.path, depth: current.depth + 1 });
              }
            }
          } catch {
            // Skip unreadable subdirectories during background scan.
          }
        }

        if (scanGen !== treeScanGenRef.current) {
          return;
        }

        // Reload any deep expanded folders that fell outside the bounded BFS scan so toggling
        // hidden files never leaves expanded directories visually empty.
        const missingExpanded = [...expandedDirsRef.current]
          .filter((dir) => !(dir in scannedMap))
          .sort((a, b) => a.split("/").length - b.split("/").length);

        for (const dir of missingExpanded) {
          if (scanGen !== treeScanGenRef.current) {
            return;
          }
          try {
            scannedMap[dir] = await runtime.listFiles(dir, { includeHidden });
          } catch {
            // Directory may have been removed or hidden when hidden files were toggled off.
          }
        }

        if (scanGen !== treeScanGenRef.current) {
          return;
        }
        // Atomically replace stale pre-toggle entries while preserving any directory explicitly
        // loaded during this scan generation.
        const extra =
          scanGenExtraDirsRef.current.gen === scanGen
            ? scanGenExtraDirsRef.current.entries
            : {};
        setEntriesByDir({ ...scannedMap, ...extra });
      } catch (err: unknown) {
        if (scanGen !== treeScanGenRef.current) {
          return;
        }
        setTreeError(err instanceof Error ? err.message : String(err));
      } finally {
        if (scanGen === treeScanGenRef.current) {
          setLoadingDirs((prev) => {
            const next = new Set(prev);
            for (const dir of markedLoading) {
              next.delete(dir);
            }
            return next;
          });
        }
      }
    },
    [runtime],
  );

  const loadDirectory = useCallback(
    async (dirPath: string, includeHidden: boolean) => {
      const scanGen = treeScanGenRef.current;
      setLoadingDirs((prev) => {
        const next = new Set(prev);
        next.add(dirPath);
        return next;
      });
      try {
        const entries = await runtime.listFiles(dirPath, { includeHidden });
        if (scanGen !== treeScanGenRef.current) {
          return;
        }
        if (scanGenExtraDirsRef.current.gen === scanGen) {
          scanGenExtraDirsRef.current.entries[dirPath] = entries;
        }
        setEntriesByDir((prev) => ({ ...prev, [dirPath]: entries }));
      } catch (err: unknown) {
        if (scanGen !== treeScanGenRef.current) {
          return;
        }
        showToast(
          `Could not list ${dirPath || "workspace"}: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
      } finally {
        if (scanGen === treeScanGenRef.current) {
          setLoadingDirs((prev) => {
            const next = new Set(prev);
            next.delete(dirPath);
            return next;
          });
        }
      }
    },
    [runtime, showToast],
  );

  // When New Notebook or Save Scratchpad opens on a partially scanned workspace, continue scanning
  // deeper directories on demand so the Folder picker lists nested directories up to a higher cap.
  const scanFoldersForPicker = useCallback(async () => {
    const scanGen = treeScanGenRef.current;
    const includeHidden = showHiddenRef.current;
    const known = entriesByDirRef.current;
    const queue: Array<{ dir: string; depth: number }> = [];
    const seen = new Set<string>(Object.keys(known));

    for (const entries of Object.values(known)) {
      for (const entry of entries) {
        if (entry.kind === "directory" && !seen.has(entry.path)) {
          const depth = entry.path.split("/").length;
          if (depth <= MAX_PICKER_SCAN_DEPTH) {
            seen.add(entry.path);
            queue.push({ dir: entry.path, depth });
          }
        }
      }
    }

    if (queue.length === 0) {
      return;
    }

    const discovered: Record<string, readonly FileEntry[]> = {};
    let visited = 0;
    while (queue.length > 0 && visited < MAX_PICKER_SCAN_DIRS) {
      if (scanGen !== treeScanGenRef.current) {
        return;
      }
      const current = queue.shift()!;
      visited += 1;
      try {
        const children = await runtime.listFiles(current.dir, {
          includeHidden,
        });
        if (scanGen !== treeScanGenRef.current) {
          return;
        }
        discovered[current.dir] = children;
        for (const child of children) {
          if (
            child.kind === "directory" &&
            !seen.has(child.path) &&
            current.depth < MAX_PICKER_SCAN_DEPTH
          ) {
            seen.add(child.path);
            queue.push({ dir: child.path, depth: current.depth + 1 });
          }
        }
      } catch {
        // Ignore unreadable directories.
      }
    }

    if (scanGen !== treeScanGenRef.current) {
      return;
    }
    if (Object.keys(discovered).length > 0) {
      if (scanGenExtraDirsRef.current.gen === scanGen) {
        Object.assign(scanGenExtraDirsRef.current.entries, discovered);
      }
      setEntriesByDir((prev) => ({ ...prev, ...discovered }));
    }
  }, [runtime]);

  useEffect(() => {
    let active = true;
    setConnection({ status: "loading" });

    runtime
      .getInfo()
      .then((info) => {
        if (!active) {
          return;
        }
        setTheme(info.prefs.theme);
        setConnection({ status: "ready", info });
        if (info.capabilities.workspaceFiles) {
          void scanWorkspaceTree(showHiddenRef.current);
        }
      })
      .catch((err: unknown) => {
        if (!active) {
          return;
        }
        if (isRuntimeError(err)) {
          setConnection({
            status: "error",
            message: err.message,
            kind: err.kind,
          });
        } else {
          setConnection({
            status: "error",
            message: err instanceof Error ? err.message : String(err),
            kind: "unknown",
          });
        }
      });

    return () => {
      active = false;
    };
  }, [runtime, setTheme, scanWorkspaceTree, connectAttempt]);

  const handleToggleHidden = useCallback(() => {
    const next = !showHiddenRef.current;
    showHiddenRef.current = next;
    setShowHidden(next);
    void scanWorkspaceTree(next);
  }, [scanWorkspaceTree]);

  const handleToggleDir = useCallback(
    (dirPath: string) => {
      const next = new Set(expandedDirsRef.current);
      let shouldLoad = false;
      if (next.has(dirPath)) {
        next.delete(dirPath);
      } else {
        next.add(dirPath);
        shouldLoad = entriesByDirRef.current[dirPath] === undefined;
      }
      expandedDirsRef.current = next;
      setExpandedDirs(next);
      if (shouldLoad) {
        void loadDirectory(dirPath, showHiddenRef.current);
      }
    },
    [loadDirectory],
  );

  const handleCollapseAll = useCallback(() => {
    const empty = new Set<string>();
    expandedDirsRef.current = empty;
    setExpandedDirs(empty);
  }, []);

  // Derive flat sorted lists of workspace folders & data files from scanned entries, plus
  // whether any discovered directory has not yet been listed (for honest filter messaging).
  const { workspaceFolders, workspaceDataFiles, treeScanTruncated } =
    useMemo(() => {
      const folders: string[] = [];
      const dataFiles: FileEntry[] = [];
      let hasUnloadedDirs = false;

      const visit = (dir: string) => {
        const entries = entriesByDir[dir];
        if (!entries) return;
        for (const entry of entries) {
          if (entry.kind === "directory") {
            folders.push(entry.path);
            if (entriesByDir[entry.path] === undefined) {
              hasUnloadedDirs = true;
            } else {
              visit(entry.path);
            }
          } else if (entry.kind === "data") {
            dataFiles.push(entry);
          }
        }
      };
      visit("");

      return {
        workspaceFolders: folders,
        workspaceDataFiles: dataFiles.slice(0, MAX_PREVIEW_DATA_FILES),
        treeScanTruncated: hasUnloadedDirs,
      };
    }, [entriesByDir]);

  // ---------------------------------------------------------------------------
  // Tab lifecycle: open, switch, close, create Scratchpad
  // ---------------------------------------------------------------------------

  const fetchIntoTab = useCallback(
    async (tabId: string, filePath: string) => {
      updateTabs((prev) =>
        prev.map((t) =>
          t.id === tabId ? { ...t, loading: true, loadError: null } : t,
        ),
      );

      try {
        const doc = await runtime.readFile(filePath);
        // Ignore if the tab was closed while loading.
        if (!tabsRef.current.some((t) => t.id === tabId)) {
          return;
        }

        if (doc.kind === "notebook") {
          const cells: EditableCell[] = doc.cells.map((c) => ({
            id: nextClientId("cell"),
            kind: c.kind,
            text: c.text,
          }));
          updateTabs((prev) =>
            prev.map((t) =>
              t.id === tabId
                ? {
                    ...t,
                    kind: "notebook",
                    loading: false,
                    loadError: null,
                    cells,
                    activeCellId: cells[0]?.id ?? null,
                  }
                : t,
            ),
          );
          attachSaveQueue(tabId, doc.path, doc.version);
        } else {
          const scriptEditorId = nextClientId("script");
          updateTabs((prev) =>
            prev.map((t) =>
              t.id === tabId
                ? {
                    ...t,
                    kind: "script",
                    loading: false,
                    loadError: null,
                    scriptText: doc.text,
                    scriptEditorId,
                  }
                : t,
            ),
          );
          attachSaveQueue(tabId, doc.path, doc.version);
        }
      } catch (err: unknown) {
        if (!tabsRef.current.some((t) => t.id === tabId)) {
          return;
        }
        updateTabs((prev) =>
          prev.map((t) =>
            t.id === tabId
              ? {
                  ...t,
                  loading: false,
                  loadError:
                    err instanceof Error ? err.message : String(err),
                }
              : t,
          ),
        );
      }
    },
    [runtime, updateTabs, attachSaveQueue],
  );

  const handleSelectTab = useCallback((tabId: string) => {
    // Selecting a tab while its close flush is in flight cancels the pending close.
    closingTabIdsRef.current.delete(tabId);
    setActiveTabId(tabId);
  }, []);

  const handleOpenFile = useCallback(
    (entry: FileEntry) => {
      if (entry.kind !== "notebook" && entry.kind !== "script") {
        return;
      }
      const existing = tabsRef.current.find((t) => t.path === entry.path);
      if (existing) {
        // Reopening a tab whose close flush is still in flight cancels the pending close.
        closingTabIdsRef.current.delete(existing.id);
        setActiveTabId(existing.id);
        return;
      }

      const newTab: OpenTab = {
        id: nextClientId("tab"),
        kind: entry.kind,
        path: entry.path,
        title: entry.name,
        loading: true,
        loadError: null,
        cells: [],
        scriptText: "",
        scriptEditorId: nextClientId("script"),
        activeCellId: null,
        quickPreviewDismissed: true,
        saveState: null,
      };

      // Replace a single pristine untouched Scratchpad so the tab bar stays clean.
      const onlyPristineScratchpad =
        tabsRef.current.length === 1 &&
        isPristineScratchpad(tabsRef.current[0]!);

      if (onlyPristineScratchpad) {
        disposeTabResources(tabsRef.current[0]!);
        updateTabs(() => [newTab]);
      } else {
        updateTabs((prev) => [...prev, newTab]);
      }
      setActiveTabId(newTab.id);
      void fetchIntoTab(newTab.id, entry.path);
    },
    [disposeTabResources, updateTabs, fetchIntoTab],
  );

  const handleNewScratchpad = useCallback(() => {
    const scratch = createScratchpadTab();
    updateTabs((prev) => [...prev, scratch]);
    setActiveTabId(scratch.id);
    if (scratch.activeCellId) {
      pendingFocusEditorIdRef.current = scratch.activeCellId;
    }
  }, [updateTabs]);

  const closeTabImmediately = useCallback(
    (tabId: string) => {
      const current = tabsRef.current;
      const idx = current.findIndex((t) => t.id === tabId);
      if (idx === -1) {
        return;
      }
      const closing = current[idx]!;
      disposeTabResources(closing);

      const remaining = current.filter((t) => t.id !== tabId);
      if (remaining.length === 0) {
        const scratch = createScratchpadTab();
        updateTabs(() => [scratch]);
        setActiveTabId(scratch.id);
        return;
      }

      updateTabs(() => remaining);
      if (activeTabIdRef.current === tabId) {
        const nextActive = remaining[Math.min(idx, remaining.length - 1)]!;
        setActiveTabId(nextActive.id);
      }
    },
    [disposeTabResources, updateTabs],
  );

  const handleCloseTab = useCallback(
    async (tabId: string) => {
      const closing = tabsRef.current.find((t) => t.id === tabId);
      if (!closing) {
        return;
      }
      if (closing.path === null && !isPristineScratchpad(closing)) {
        setPendingDiscardTab({
          id: closing.id,
          title: closing.title,
          reason: "unsaved",
        });
        return;
      }

      const queueEntry = saveQueuesRef.current.get(tabId);
      const state = queueEntry?.queue.getState();

      if (closing.autoSaveInitError) {
        setPendingDiscardTab({
          id: closing.id,
          title: closing.title,
          reason: "error",
        });
        return;
      }

      if (state && state.hasUnsavedChanges) {
        if (state.status === "conflict" || state.status === "error") {
          setPendingDiscardTab({
            id: closing.id,
            title: closing.title,
            reason: state.status,
          });
          return;
        }

        // Keep the tab open until the pending auto-save flushes cleanly so a 409 conflict or
        // save failure never silently drops local edits.
        if (closingTabIdsRef.current.has(tabId)) {
          return;
        }
        closingTabIdsRef.current.add(tabId);
        try {
          const result = await queueEntry!.queue.flush();
          if (!tabsRef.current.some((t) => t.id === tabId)) {
            return;
          }
          if (result.ok) {
            // Only close if the user did not reopen/reselect this tab during the flush.
            if (closingTabIdsRef.current.has(tabId)) {
              closeTabImmediately(tabId);
            }
            return;
          }

          // Flush failed (e.g. 409 conflict or save error): keep the tab open and surface it.
          setActiveTabId(tabId);
          scrollTopCacheRef.current.set(tabId, 0);
          if (canvasScrollRef.current) {
            canvasScrollRef.current.scrollTop = 0;
          }
          showToast(
            result.status === "conflict"
              ? `Could not close ${closing.title}: file changed on disk.`
              : `Could not close ${closing.title}: ${result.error.message}`,
            "error",
          );
          return;
        } finally {
          closingTabIdsRef.current.delete(tabId);
        }
      }

      closeTabImmediately(tabId);
    },
    [closeTabImmediately, showToast],
  );

  // ---------------------------------------------------------------------------
  // Document edits & auto-save queue wiring
  // ---------------------------------------------------------------------------

  const enqueueNotebookSave = useCallback(
    (tabId: string, cells: readonly EditableCell[]) => {
      const queueEntry = saveQueuesRef.current.get(tabId);
      if (!queueEntry) {
        return;
      }
      queueEntry.queue.enqueue({
        cells: cells.map(({ kind, text }) => ({ kind, text })),
      });
    },
    [],
  );

  const handleCellChange = useCallback(
    (tabId: string, cellId: string, nextText: string) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab) {
        return;
      }
      const nextCells = tab.cells.map((c) =>
        c.id === cellId ? { ...c, text: nextText } : c,
      );
      updateTabs((prev) =>
        prev.map((t) => (t.id === tabId ? { ...t, cells: nextCells } : t)),
      );
      enqueueNotebookSave(tabId, nextCells);
    },
    [updateTabs, enqueueNotebookSave],
  );

  const handleScriptChange = useCallback(
    (tabId: string, nextText: string) => {
      updateTabs((prev) =>
        prev.map((t) =>
          t.id === tabId ? { ...t, scriptText: nextText } : t,
        ),
      );
      const queueEntry = saveQueuesRef.current.get(tabId);
      if (queueEntry) {
        queueEntry.queue.enqueue({ text: nextText });
      }
    },
    [updateTabs],
  );

  const handleFocusCell = useCallback(
    (tabId: string, cellId: string) => {
      updateTabs((prev) =>
        prev.map((t) =>
          t.id === tabId && t.activeCellId !== cellId
            ? { ...t, activeCellId: cellId }
            : t,
        ),
      );
    },
    [updateTabs],
  );

  const handleAddCell = useCallback(
    (tabId: string, kind: CellKind, afterIndex?: number) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab) {
        return;
      }
      const newCell: EditableCell = {
        id: nextClientId("cell"),
        kind,
        text: "",
      };
      const insertAt =
        afterIndex !== undefined
          ? Math.max(0, Math.min(afterIndex + 1, tab.cells.length))
          : tab.cells.length;
      const nextCells = [
        ...tab.cells.slice(0, insertAt),
        newCell,
        ...tab.cells.slice(insertAt),
      ];
      pendingFocusEditorIdRef.current = newCell.id;
      updateTabs((prev) =>
        prev.map((t) =>
          t.id === tabId
            ? { ...t, cells: nextCells, activeCellId: newCell.id }
            : t,
        ),
      );
      enqueueNotebookSave(tabId, nextCells);
    },
    [updateTabs, enqueueNotebookSave],
  );

  const handleDeleteCell = useCallback(
    (tabId: string, cellId: string) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab) {
        return;
      }
      const idx = tab.cells.findIndex((c) => c.id === cellId);
      if (idx === -1) {
        return;
      }
      editorStateCacheRef.current.delete(cellId);
      const nextCells = tab.cells.filter((c) => c.id !== cellId);
      const nextActive =
        tab.activeCellId === cellId
          ? (nextCells[Math.min(idx, nextCells.length - 1)]?.id ?? null)
          : tab.activeCellId;
      updateTabs((prev) =>
        prev.map((t) =>
          t.id === tabId
            ? { ...t, cells: nextCells, activeCellId: nextActive }
            : t,
        ),
      );
      enqueueNotebookSave(tabId, nextCells);
    },
    [updateTabs, enqueueNotebookSave],
  );

  const handleDismissQuickPreview = useCallback(
    (tabId: string) => {
      updateTabs((prev) =>
        prev.map((t) =>
          t.id === tabId ? { ...t, quickPreviewDismissed: true } : t,
        ),
      );
    },
    [updateTabs],
  );

  const handleRegisterEditorHandle = useCallback(
    (editorId: string, handle: CodeMirrorHandle | null) => {
      if (handle) {
        editorHandlesRef.current.set(editorId, handle);
        if (pendingFocusEditorIdRef.current === editorId) {
          pendingFocusEditorIdRef.current = null;
          handle.focus();
        }
      } else {
        editorHandlesRef.current.delete(editorId);
      }
    },
    [],
  );

  // ---------------------------------------------------------------------------
  // Conflict resolution (409) & retry
  // ---------------------------------------------------------------------------

  const handleReloadFromDisk = useCallback(
    async (tabId: string) => {
      const initialTab = tabsRef.current.find((t) => t.id === tabId);
      if (!initialTab || !initialTab.path) {
        return;
      }
      const filePath = initialTab.path;
      setTabConflictBusy(tabId, "reload");
      try {
        const freshDoc = await runtime.readFile(filePath);
        const latestTab = tabsRef.current.find((t) => t.id === tabId);
        if (!latestTab) {
          return;
        }

        // Clear cached EditorStates using the latest tab cells so no entries leak.
        for (const cell of latestTab.cells) {
          editorStateCacheRef.current.delete(cell.id);
        }
        editorStateCacheRef.current.delete(latestTab.scriptEditorId);

        if (freshDoc.kind === "notebook") {
          const freshCells: EditableCell[] = freshDoc.cells.map((c) => ({
            id: nextClientId("cell"),
            kind: c.kind,
            text: c.text,
          }));
          updateTabs((prev) =>
            prev.map((t) =>
              t.id === tabId
                ? {
                    ...t,
                    cells: freshCells,
                    activeCellId: freshCells[0]?.id ?? null,
                  }
                : t,
            ),
          );
        } else {
          const freshScriptEditorId = nextClientId("script");
          updateTabs((prev) =>
            prev.map((t) =>
              t.id === tabId
                ? {
                    ...t,
                    scriptText: freshDoc.text,
                    scriptEditorId: freshScriptEditorId,
                  }
                : t,
            ),
          );
        }

        const queueEntry = saveQueuesRef.current.get(tabId);
        if (queueEntry) {
          queueEntry.queue.resetFromDisk(freshDoc.version);
        } else {
          attachSaveQueue(tabId, freshDoc.path, freshDoc.version);
        }
        showToast(`Reloaded ${latestTab.title} from disk.`);
      } catch (err: unknown) {
        const latestTab = tabsRef.current.find((t) => t.id === tabId);
        if (latestTab) {
          showToast(
            `Could not reload ${latestTab.title}: ${err instanceof Error ? err.message : String(err)}`,
            "error",
          );
        }
      } finally {
        setTabConflictBusy(tabId, null);
      }
    },
    [runtime, updateTabs, attachSaveQueue, showToast, setTabConflictBusy],
  );

  const handleOverwriteDisk = useCallback(
    async (tabId: string) => {
      const initialTab = tabsRef.current.find((t) => t.id === tabId);
      if (!initialTab || !initialTab.path || !saveQueuesRef.current.has(tabId)) {
        return;
      }
      const filePath = initialTab.path;
      setTabConflictBusy(tabId, "overwrite");
      try {
        // Fetch the current on-disk version without overwriting local editor state.
        const freshDoc = await runtime.readFile(filePath);
        const latestTab = tabsRef.current.find((t) => t.id === tabId);
        const latestQueue = saveQueuesRef.current.get(tabId);
        if (
          !latestTab ||
          !latestQueue ||
          latestQueue.queue.getState().status !== "conflict"
        ) {
          return;
        }
        const result = await latestQueue.queue.resolveConflictWithVersion(
          freshDoc.version,
        );
        if (!tabsRef.current.some((t) => t.id === tabId)) {
          return;
        }
        if (result.ok) {
          showToast(`Overwrote ${latestTab.title} on disk.`);
        } else if (result.status === "conflict") {
          showToast(
            `${latestTab.title} changed on disk again. Review before overwriting.`,
            "info",
          );
        } else {
          showToast(
            `Could not overwrite ${latestTab.title}: ${result.error.message}`,
            "error",
          );
        }
      } catch (err: unknown) {
        const latestTab = tabsRef.current.find((t) => t.id === tabId);
        if (latestTab) {
          showToast(
            `Could not overwrite ${latestTab.title}: ${err instanceof Error ? err.message : String(err)}`,
            "error",
          );
        }
      } finally {
        setTabConflictBusy(tabId, null);
      }
    },
    [runtime, showToast, setTabConflictBusy],
  );

  const handleRetrySave = useCallback(
    async (tabId: string) => {
      const queueEntry = saveQueuesRef.current.get(tabId);
      if (queueEntry) {
        void queueEntry.queue.flush();
        return;
      }

      // Recover from a post-`createFile` version-fetch failure without losing local edits.
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab || !tab.path) {
        return;
      }
      try {
        const fresh = await runtime.readFile(tab.path);
        const latestTab = tabsRef.current.find((t) => t.id === tabId);
        if (!latestTab || !latestTab.path) {
          return;
        }
        const queue = attachSaveQueue(tabId, latestTab.path, fresh.version);
        updateTabs((prev) =>
          prev.map((t) =>
            t.id === tabId ? { ...t, autoSaveInitError: null } : t,
          ),
        );
        if (latestTab.kind === "script") {
          queue.enqueue({ text: latestTab.scriptText });
        } else {
          queue.enqueue({
            cells: latestTab.cells.map(({ kind, text }) => ({ kind, text })),
          });
        }
        void queue.flush();
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        updateTabs((prev) =>
          prev.map((t) =>
            t.id === tabId ? { ...t, autoSaveInitError: message } : t,
          ),
        );
      }
    },
    [runtime, attachSaveQueue, updateTabs],
  );

  const handleRetryLoad = useCallback(
    (tabId: string) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (tab?.path) {
        void fetchIntoTab(tab.id, tab.path);
      }
    },
    [fetchIntoTab],
  );

  // ---------------------------------------------------------------------------
  // Data-file & attached-table snippet insertion (notebook-relative paths)
  // ---------------------------------------------------------------------------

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
      const activeCell = tab.cells.find((c) => c.id === tab.activeCellId);
      const targetCell =
        activeCell?.kind === "datascript"
          ? activeCell
          : [...tab.cells].reverse().find((c) => c.kind === "datascript");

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
      pendingFocusEditorIdRef.current = newCell.id;
      updateTabs((prev) =>
        prev.map((t) =>
          t.id === tab.id
            ? { ...t, cells: nextCells, activeCellId: newCell.id }
            : t,
        ),
      );
      enqueueNotebookSave(tab.id, nextCells);
    },
    [updateTabs, enqueueNotebookSave],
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
    [handleCellChange],
  );

  // ---------------------------------------------------------------------------
  // Creating a new notebook & saving a Scratchpad
  // ---------------------------------------------------------------------------

  const expandAndRefreshParentChain = useCallback(
    async (filePath: string) => {
      const parent = dirnamePosix(filePath);
      const ancestors: string[] = [];
      if (parent) {
        const parts = parent.split("/");
        const next = new Set(expandedDirsRef.current);
        let acc = "";
        for (const part of parts) {
          acc = acc ? `${acc}/${part}` : part;
          next.add(acc);
          ancestors.push(acc);
        }
        expandedDirsRef.current = next;
        setExpandedDirs(next);
      }

      // Ensure every intermediate ancestor folder is loaded, and always refresh the direct parent.
      const dirsToLoad = new Set<string>([parent]);
      for (const dir of ["", ...ancestors]) {
        if (entriesByDirRef.current[dir] === undefined) {
          dirsToLoad.add(dir);
        }
      }
      await Promise.all(
        [...dirsToLoad].map((dir) => loadDirectory(dir, showHiddenRef.current)),
      );
    },
    [loadDirectory],
  );

  const handleCreateNotebook = useCallback(
    async (fullPath: string) => {
      const initialCells = [{ kind: "datascript" as const, text: "" }];
      const created = await runtime.createFile(fullPath, {
        cells: initialCells,
      });

      await expandAndRefreshParentChain(created.path);

      const firstCell: EditableCell = {
        id: nextClientId("cell"),
        kind: "datascript",
        text: "",
      };
      const newTab: OpenTab = {
        id: nextClientId("tab"),
        kind: "notebook",
        path: created.path,
        title: created.name || basenamePosix(created.path),
        loading: false,
        loadError: null,
        cells: [firstCell],
        scriptText: "",
        scriptEditorId: nextClientId("script"),
        activeCellId: firstCell.id,
        quickPreviewDismissed: true,
        saveState: null,
      };
      pendingFocusEditorIdRef.current = firstCell.id;

      const onlyPristineScratchpad =
        tabsRef.current.length === 1 &&
        isPristineScratchpad(tabsRef.current[0]!);
      if (onlyPristineScratchpad) {
        disposeTabResources(tabsRef.current[0]!);
        updateTabs(() => [newTab]);
      } else {
        updateTabs((prev) => [...prev, newTab]);
      }
      setActiveTabId(newTab.id);

      if (created.version) {
        attachSaveQueue(newTab.id, created.path, created.version);
      } else {
        void fetchIntoTab(newTab.id, created.path);
      }
      showToast(`Created ${created.path}.`);
    },
    [
      runtime,
      expandAndRefreshParentChain,
      disposeTabResources,
      updateTabs,
      attachSaveQueue,
      fetchIntoTab,
      showToast,
    ],
  );

  const handleSaveScratchpad = useCallback(
    async (fullPath: string) => {
      const tab = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
      if (!tab || tab.path !== null) {
        return;
      }
      const targetTabId = tab.id;
      const sentCells: Cell[] = tab.cells.map(({ kind, text }) => ({
        kind,
        text,
      }));

      const created = await runtime.createFile(fullPath, {
        cells: sentCells,
      });

      await expandAndRefreshParentChain(created.path);

      // Guard in case the tab was somehow closed before completion.
      if (!tabsRef.current.some((t) => t.id === targetTabId)) {
        return;
      }

      // File now exists on disk: always convert the tab to point to it so we never leave an
      // orphaned file behind an unsaved Scratchpad. If the fallback version read fails, surface
      // an explicit auto-save init error banner with a Retry button (and never report "Saved").
      updateTabs((prev) =>
        prev.map((t) =>
          t.id === targetTabId
            ? {
                ...t,
                kind: "notebook",
                path: created.path,
                title: created.name || basenamePosix(created.path),
                quickPreviewDismissed: true,
                autoSaveInitError: null,
              }
            : t,
        ),
      );

      let initialVersion: string;
      try {
        initialVersion =
          created.version ?? (await runtime.readFile(created.path)).version;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        updateTabs((prev) =>
          prev.map((t) =>
            t.id === targetTabId ? { ...t, autoSaveInitError: message } : t,
          ),
        );
        showToast(
          `Created ${created.path}, but could not initialize auto-save.`,
          "error",
        );
        return;
      }

      if (!tabsRef.current.some((t) => t.id === targetTabId)) {
        return;
      }

      const queue = attachSaveQueue(targetTabId, created.path, initialVersion);

      // Reconcile any edits made while `createFile` / directory refresh was in flight.
      const latestTab = tabsRef.current.find((t) => t.id === targetTabId);
      if (latestTab) {
        const latestCells: Cell[] = latestTab.cells.map(({ kind, text }) => ({
          kind,
          text,
        }));
        if (!cellsEqual(sentCells, latestCells)) {
          queue.enqueue({ cells: latestCells });
        }
      }

      const savedDir = dirnamePosix(created.path);
      showToast(
        savedDir
          ? `Saved to ${created.path}. Relative paths now resolve from ${savedDir}/.`
          : `Saved to ${created.path}.`,
      );
    },
    [
      runtime,
      expandAndRefreshParentChain,
      updateTabs,
      attachSaveQueue,
      showToast,
    ],
  );

  // ---------------------------------------------------------------------------
  // Theme toggle (persists via `runtime.updatePrefs`)
  // ---------------------------------------------------------------------------

  const handleToggleTheme = useCallback(() => {
    const next = resolvedTheme === "dark" ? "light" : "dark";
    setTheme(next);
    void runtime.updatePrefs({ theme: next }).catch((err: unknown) => {
      showToast(
        `Could not save theme preference: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    });
  }, [resolvedTheme, setTheme, runtime, showToast]);

  // ---------------------------------------------------------------------------
  // Dialog openers (trigger deeper folder discovery on demand when truncated)
  // ---------------------------------------------------------------------------

  const openNewNotebookDialog = useCallback(() => {
    setNewNotebookOpen(true);
    if (treeScanTruncated) {
      void scanFoldersForPicker();
    }
  }, [treeScanTruncated, scanFoldersForPicker]);

  const openSaveScratchpadDialog = useCallback(() => {
    setSaveScratchpadOpen(true);
    if (treeScanTruncated) {
      void scanFoldersForPicker();
    }
  }, [treeScanTruncated, scanFoldersForPicker]);

  // ---------------------------------------------------------------------------
  // Global keyboard shortcuts (Cmd/Ctrl+B, Cmd/Ctrl+Shift+B, Cmd/Ctrl+S)
  // ---------------------------------------------------------------------------

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // Match strictly Cmd on macOS (preserving Emacs-style Ctrl+B in CodeMirror) and Ctrl elsewhere.
      const mac = isMacPlatform();
      const mod = mac
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey && !event.metaKey;
      if (!mod || event.altKey) {
        return;
      }

      const isSaveShortcut =
        matchesShortcutLetter(event, "s", "KeyS") && !event.shiftKey;
      if (isSaveShortcut) {
        // Always suppress the browser's native "Save Page As" dialog, even while connecting.
        event.preventDefault();
      }

      if (connectionRef.current.status !== "ready") {
        return;
      }
      // Do not hijack shortcuts while a modal dialog (and its text input) is open.
      if (
        newNotebookOpenRef.current ||
        saveScratchpadOpenRef.current ||
        pendingDiscardTabRef.current !== null
      ) {
        return;
      }

      if (matchesShortcutLetter(event, "b", "KeyB") && !event.shiftKey) {
        event.preventDefault();
        setLeftOpen((v) => !v);
        return;
      }

      if (matchesShortcutLetter(event, "b", "KeyB") && event.shiftKey) {
        event.preventDefault();
        setRightOpen((v) => !v);
        return;
      }

      if (isSaveShortcut) {
        const tab = tabsRef.current.find(
          (t) => t.id === activeTabIdRef.current,
        );
        if (!tab) {
          return;
        }
        if (tab.path === null) {
          if (connectionRef.current.info.capabilities.workspaceFiles) {
            openSaveScratchpadDialog();
          }
          return;
        }
        const queueEntry = saveQueuesRef.current.get(tab.id);
        if (!queueEntry) {
          return;
        }
        if (queueEntry.queue.getState().status === "conflict") {
          scrollTopCacheRef.current.set(tab.id, 0);
          if (canvasScrollRef.current) {
            canvasScrollRef.current.scrollTop = 0;
          }
          return;
        }
        void queueEntry.queue.flush();
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [openSaveScratchpadDialog]);

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  if (connection.status === "loading") {
    return (
      <main className="h-screen w-screen bg-surface-base text-text-primary flex items-center justify-center p-6">
        <p
          data-testid="session-status"
          data-status="loading"
          className="m-0 text-[13px] text-text-secondary"
        >
          Connecting to workspace…
        </p>
      </main>
    );
  }

  if (connection.status === "error") {
    return (
      <main className="h-screen w-screen bg-surface-base text-text-primary flex items-center justify-center p-6">
        <div
          data-testid="session-status"
          data-status="error"
          data-error-kind={connection.kind}
          className="w-full max-w-xl"
        >
          <Banner
            severity="error"
            title="Failed to connect to ds ui."
            description={connection.message}
            actions={
              <Button
                variant="secondary"
                size="sm"
                leadingIcon={<Icon icon={RefreshCw} size={12} />}
                onClick={() => setConnectAttempt((n) => n + 1)}
              >
                Retry
              </Button>
            }
          />
        </div>
      </main>
    );
  }

  const { info } = connection;
  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0]!;

  return (
    <div
      data-testid="workspace-shell"
      className="h-screen w-screen overflow-hidden flex bg-surface-base text-text-primary"
    >
      {/* Left pane + splitter */}
      {leftOpen && (
        <>
          <FileTreePane
            rootName={info.rootName}
            width={leftWidth}
            entriesByDir={entriesByDir}
            loadingDirs={loadingDirs}
            expandedDirs={expandedDirs}
            showHidden={showHidden}
            workspaceFilesEnabled={info.capabilities.workspaceFiles}
            treeScanTruncated={treeScanTruncated}
            treeError={treeError}
            activeFilePath={activeTab.path}
            selectedSource={selectedSource}
            hostTables={info.hostTables}
            onToggleDir={handleToggleDir}
            onCollapseAll={handleCollapseAll}
            onToggleHidden={handleToggleHidden}
            onNewNotebook={openNewNotebookDialog}
            onRetryLoad={() => void scanWorkspaceTree(showHiddenRef.current)}
            onOpenFile={handleOpenFile}
            onSelectSource={setSelectedSource}
            onInsertDataFile={handleInsertDataFile}
            onInsertHostTable={handleInsertHostTable}
          />
          <Splitter
            aria-label="Resize files sidebar"
            value={leftWidth}
            min={MIN_LEFT_WIDTH}
            max={MAX_LEFT_WIDTH}
            onResize={setLeftWidth}
            onReset={() => setLeftWidth(DEFAULT_LEFT_WIDTH)}
          />
        </>
      )}

      {/* Center pane */}
      <main className="flex-1 min-w-0 min-h-0 flex flex-col bg-surface-base">
        <TabBar
          tabs={tabs}
          activeTabId={activeTab.id}
          leftOpen={leftOpen}
          rightOpen={rightOpen}
          resolvedTheme={resolvedTheme}
          onSelectTab={handleSelectTab}
          onCloseTab={(id) => void handleCloseTab(id)}
          onNewScratchpad={handleNewScratchpad}
          onSaveScratchpad={openSaveScratchpadDialog}
          onToggleLeft={() => setLeftOpen((v) => !v)}
          onToggleRight={() => setRightOpen((v) => !v)}
          onToggleTheme={handleToggleTheme}
        />

        <NotebookCanvas
          tab={activeTab}
          rootName={info.rootName}
          workspaceDataFiles={workspaceDataFiles}
          editorStateCache={editorStateCacheRef.current}
          scrollTopCache={scrollTopCacheRef.current}
          scrollContainerRef={canvasScrollRef}
          resolvingConflict={resolvingConflictByTab[activeTab.id] ?? null}
          onRegisterEditorHandle={handleRegisterEditorHandle}
          onCellChange={handleCellChange}
          onScriptChange={handleScriptChange}
          onFocusCell={handleFocusCell}
          onAddCell={handleAddCell}
          onDeleteCell={handleDeleteCell}
          onPreviewDataFile={handlePreviewDataFile}
          onDismissQuickPreview={handleDismissQuickPreview}
          onReloadFromDisk={(id) => void handleReloadFromDisk(id)}
          onOverwriteDisk={(id) => void handleOverwriteDisk(id)}
          onRetrySave={(id) => void handleRetrySave(id)}
          onRetryLoad={handleRetryLoad}
        />
      </main>

      {/* Right pane + splitter (collapsed by default) */}
      {rightOpen && (
        <>
          <Splitter
            aria-label="Resize inspector sidebar"
            inverted
            value={rightWidth}
            min={MIN_RIGHT_WIDTH}
            max={MAX_RIGHT_WIDTH}
            onResize={setRightWidth}
            onReset={() => setRightWidth(DEFAULT_RIGHT_WIDTH)}
          />
          <InspectorPane
            width={rightWidth}
            selectedSource={selectedSource}
            activeFilePath={activeTab.path}
            onClose={() => setRightOpen(false)}
            onInsertSelectedSource={handleInsertSelectedSource}
          />
        </>
      )}

      {/* Dialogs */}
      <NewNotebookDialog
        open={newNotebookOpen}
        onOpenChange={setNewNotebookOpen}
        folders={workspaceFolders}
        foldersTruncated={treeScanTruncated}
        onCreate={handleCreateNotebook}
      />

      <SaveScratchpadDialog
        open={saveScratchpadOpen}
        onOpenChange={setSaveScratchpadOpen}
        folders={workspaceFolders}
        foldersTruncated={treeScanTruncated}
        cells={activeTab.cells}
        onSave={handleSaveScratchpad}
      />

      <ConfirmDiscardTabDialog
        tabTitle={pendingDiscardTab?.title ?? null}
        reason={pendingDiscardTab?.reason ?? "conflict"}
        onCancel={() => setPendingDiscardTab(null)}
        onConfirmDiscard={() => {
          const target = pendingDiscardTab;
          setPendingDiscardTab(null);
          if (target) {
            closeTabImmediately(target.id);
          }
        }}
      />

      {/* Floating toast notification */}
      {toast && (
        <div className="fixed right-4 bottom-4 z-50">
          <Toast
            key={toast.id}
            variant={toast.variant}
            onDismiss={() => setToast(null)}
          >
            {toast.text}
          </Toast>
        </div>
      )}
    </div>
  );
}
