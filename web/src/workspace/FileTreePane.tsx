import {
  ChevronsDownUp,
  Eye,
  FilePlus,
  Folder,
  FolderPlus,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  Banner,
  Button,
  EmptyState,
  Icon,
  IconButton,
  KbdGroup,
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  TextInput,
  Tooltip,
  TreeRow,
} from "../components/ui/index.ts";
import { cn } from "../components/ui/cn.ts";
import type { FileEntry } from "../runtime/types.ts";
import { formatShortcutKeys, isMacPlatform } from "./platform.ts";
import {
  DEFAULT_TREE_ROW_HEIGHT_PX,
  EMPTY_TYPEAHEAD,
  buildVisibleTreeRows,
  fileRowKey,
  resolveFallbackFocusKey,
  resolveFocusAfterDelete,
  resolveRovingRowKey,
  resolveTreeKeyDown,
  type TypeAheadState,
  type VisibleTreeRow,
} from "./treeKeyboard.ts";
import type { SelectedSource } from "./types.ts";
import type { OpenFileOptions } from "./useOpenTabs.ts";

export interface FileTreeFocusControl {
  /** Returns true if a row matching `keyOrPath` is currently visible in the tree. */
  hasRow(keyOrPath: string): boolean;
  /** Focuses a rendered row by namespaced key (`file:...` / `table:...`) or workspace-relative path. */
  focusRow(keyOrPath: string): boolean;
  /** Focuses the filter box (or empty-state action button) when no tree rows are visible. */
  focusFallback(): boolean;
  /** Computes the next focus key after deleting `deletedPath`, skipping removed folder descendants. */
  getNextFocusAfterDelete(
    deletedPath: string,
    isDirectory: boolean,
  ): string | null;
}

export interface FileTreePaneProps {
  rootName: string;
  width: number;
  /** Map of workspace-relative directory path (`""` for root) to its loaded entries. */
  entriesByDir: Readonly<Record<string, readonly FileEntry[]>>;
  /** Directories currently fetching via `listFiles`. */
  loadingDirs: ReadonlySet<string>;
  /** Directories currently expanded by the user. */
  expandedDirs: ReadonlySet<string>;
  /** Whether hidden files and workspace clutter are included. */
  showHidden: boolean;
  /** Whether the runtime exposes workspace file listing/editing (`capabilities.workspaceFiles`). */
  workspaceFilesEnabled?: boolean;
  /** Whether safe file/folder creation, rename, and delete actions are enabled (M4-16). */
  fileManagementEnabled?: boolean;
  /** True when the initial bounded scan stopped before visiting every nested folder. */
  treeScanTruncated?: boolean;
  /** Error loading the root directory, if any. */
  treeError: string | null;
  /** Workspace-relative path of the active open document (or `null` for Scratchpad). */
  activeFilePath: string | null;
  /** Currently selected source in the tree (data file or attached table). */
  selectedSource: SelectedSource | null;
  /** Host-registered attached tables from `GET /api/info`. */
  hostTables: readonly string[];
  /** Last focused row key (`file:<path>` / `table:<name>`), owned by parent so it survives sidebar collapse. */
  lastFocusedKey?: string | null;
  /** Called whenever a tree row receives focus to persist roving-focus state across unmounts. */
  onLastFocusedKeyChange?: (key: string | null) => void;
  /** Non-zero request nonce triggered by `Cmd/Ctrl+Shift+E` or Command Palette "Focus File Explorer". */
  pendingFocusNonce?: number;
  /** Called once `pendingFocusNonce` has been consumed. */
  onConsumePendingFocus?: () => void;
  /** Called when the user toggles a directory row. */
  onToggleDir: (dirPath: string) => void;
  /** Called when the user clicks "Collapse all". */
  onCollapseAll: () => void;
  /** Called when the user toggles "Show hidden files". */
  onToggleHidden: () => void;
  /** Called when the user clicks "New notebook" (optionally pre-targeted at `initialFolder`). */
  onNewNotebook: (initialFolder?: string) => void;
  /** Called when the user clicks "New folder" (optionally pre-targeted at `initialFolder`). */
  onNewFolder?: (initialFolder?: string) => void;
  /** Called when the user chooses Rename on a `.dsnb`/`.ds` file or folder (M4-16). */
  onRequestRename?: (entry: FileEntry) => void;
  /** Called when the user chooses Delete on a `.dsnb`/`.ds` file or folder (M4-16). */
  onRequestDelete?: (entry: FileEntry) => void;
  /** Called to reload the root directory after an error. */
  onRetryLoad: () => void;
  /** Called when the user opens a `.dsnb`, `.ds`, text, Markdown, or data file (or unprobed entry). */
  onOpenFile: (entry: FileEntry, options?: OpenFileOptions) => void;
  /** Called when the user selects an attached table (shows Source Schema in Inspector). */
  onSelectSource: (source: SelectedSource) => void;
  /** Called when the user inserts an attached table (double-click, `+`, or `Enter`). */
  onInsertHostTable: (tableName: string) => void;
  /** Called when the user presses `Esc` on a tree row to return focus to the active document. */
  onEscapeTree?: () => void;
  /** Registers imperative focus helpers for dialogs (`Rename`, `Delete`) and shell commands. */
  onRegisterFocusControl?: (control: FileTreeFocusControl | null) => void;
  /** Optional callback to open Quick Open (`Cmd/Ctrl+P`) from the filter box keycap hint. */
  onOpenQuickOpen?: () => void;
}

/**
 * Left workspace pane: working-directory tree, live filename filter, hidden-files toggle,
 * New Notebook trigger, and Attached Tables section (WEB_UI.md §4.1, DESIGN.md §6, M4-36).
 *
 * Accessibility layout:
 * - Workspace files and Attached Tables render as two `role="tree"` containers sharing one
 *   roving `tabIndex` (exactly one `tabIndex={0}` row across the entire explorer), keeping the
 *   visible "Attached tables" heading and status notices outside `role="tree"` (`aria-required-children`).
 * - Hover action buttons (`…` and `+`) sit outside `role="treeitem"` with `tabIndex={-1}` and
 *   `aria-hidden="true"` (`nested-interactive`), since keyboard users reach them via `Shift+F10` /
 *   `ContextMenu` and `Enter`.
 */
export function FileTreePane({
  rootName,
  width,
  entriesByDir,
  loadingDirs,
  expandedDirs,
  showHidden,
  workspaceFilesEnabled = true,
  fileManagementEnabled = false,
  treeScanTruncated = false,
  treeError,
  activeFilePath,
  selectedSource,
  hostTables,
  lastFocusedKey: controlledLastFocusedKey,
  onLastFocusedKeyChange,
  pendingFocusNonce = 0,
  onConsumePendingFocus,
  onToggleDir,
  onCollapseAll,
  onToggleHidden,
  onNewNotebook,
  onNewFolder,
  onRequestRename,
  onRequestDelete,
  onRetryLoad,
  onOpenFile,
  onSelectSource,
  onInsertHostTable,
  onEscapeTree,
  onRegisterFocusControl,
  onOpenQuickOpen,
}: FileTreePaneProps) {
  const attachedTablesHeadingId = useId();
  const isMac = useMemo(() => isMacPlatform(), []);
  const quickOpenKeys = useMemo(
    () => formatShortcutKeys("P", { mod: true }),
    [],
  );
  const deleteShortcut = useMemo<string | readonly string[]>(
    () => (isMac ? ["⌘", "⌫"] : "Del"),
    [isMac],
  );

  const [filterQuery, setFilterQuery] = useState("");
  const [openMenuPath, setOpenMenuPath] = useState<string | null>(null);
  const [uncontrolledLastFocusedKey, setUncontrolledLastFocusedKey] = useState<
    string | null
  >(null);

  const isControlledFocus = controlledLastFocusedKey !== undefined;
  const lastFocusedKey = isControlledFocus
    ? controlledLastFocusedKey
    : uncontrolledLastFocusedKey;

  const setLastFocusedKey = useCallback(
    (next: string | null) => {
      if (!isControlledFocus) {
        setUncontrolledLastFocusedKey(next);
      }
      onLastFocusedKeyChange?.(next);
    },
    [isControlledFocus, onLastFocusedKeyChange],
  );

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const filterInputRef = useRef<HTMLInputElement | null>(null);
  const emptyStateButtonRef = useRef<HTMLButtonElement | null>(null);
  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const focusedRowKeyRef = useRef<string | null>(null);
  const typeAheadRef = useRef<TypeAheadState>(EMPTY_TYPEAHEAD);
  const menuOpenedDialogRef = useRef(false);
  const menuOpenedByKeyboardRef = useRef(false);
  const lastKeyboardMenuOpenRef = useRef<{
    readonly path: string;
    readonly at: number;
  } | null>(null);

  const canManage =
    workspaceFilesEnabled &&
    fileManagementEnabled &&
    Boolean(onRequestRename && onRequestDelete);

  const { fileRows, tableRows, allRows, isFiltering } = useMemo(
    () =>
      buildVisibleTreeRows({
        entriesByDir,
        expandedDirs,
        loadingDirs,
        hostTables,
        filterQuery,
        canManage,
        workspaceFilesEnabled,
      }),
    [
      entriesByDir,
      expandedDirs,
      loadingDirs,
      hostTables,
      filterQuery,
      canManage,
      workspaceFilesEnabled,
    ],
  );

  const allRowsRef = useRef<readonly VisibleTreeRow[]>(allRows);
  allRowsRef.current = allRows;
  const prevAllRowsRef = useRef<readonly VisibleTreeRow[]>(allRows);

  const rovingRowKey = useMemo(
    () => resolveRovingRowKey(allRows, lastFocusedKey, activeFilePath),
    [allRows, lastFocusedKey, activeFilePath],
  );
  const rovingRowKeyRef = useRef<string | null>(rovingRowKey);
  rovingRowKeyRef.current = rovingRowKey;

  const focusRowByKey = useCallback(
    (keyOrPath: string): boolean => {
      const normalizedKey =
        keyOrPath.startsWith("file:") || keyOrPath.startsWith("table:")
          ? keyOrPath
          : fileRowKey(keyOrPath);
      const el = rowRefs.current.get(normalizedKey);
      if (el && el.isConnected) {
        focusedRowKeyRef.current = normalizedKey;
        setLastFocusedKey(normalizedKey);
        el.focus();
        if (typeof el.scrollIntoView === "function") {
          el.scrollIntoView({ block: "nearest" });
        }
        return true;
      }
      return false;
    },
    [setLastFocusedKey],
  );

  const focusEmptyFallback = useCallback((): boolean => {
    const filterEl = filterInputRef.current;
    if (filterEl && filterEl.isConnected && !filterEl.disabled) {
      filterEl.focus();
      return true;
    }
    const emptyBtn = emptyStateButtonRef.current;
    if (emptyBtn && emptyBtn.isConnected && !emptyBtn.disabled) {
      emptyBtn.focus();
      return true;
    }
    return false;
  }, []);

  // Register imperative focus helpers for WorkspaceShell (Rename/Delete dialogs & shortcuts).
  useEffect(() => {
    if (!onRegisterFocusControl) {
      return;
    }
    onRegisterFocusControl({
      hasRow: (keyOrPath) =>
        allRowsRef.current.some(
          (r) =>
            r.key === keyOrPath ||
            (r.kind === "file" && r.entry.path === keyOrPath),
        ),
      focusRow: focusRowByKey,
      focusFallback: focusEmptyFallback,
      getNextFocusAfterDelete: (deletedPath, isDirectory) =>
        resolveFocusAfterDelete(allRowsRef.current, deletedPath, isDirectory),
    });
    return () => {
      onRegisterFocusControl(null);
    };
  }, [onRegisterFocusControl, focusRowByKey, focusEmptyFallback]);

  // Consume Focus File Explorer requests (`Cmd/Ctrl+Shift+E` or Command Palette), including
  // right after the pane mounts from a collapsed sidebar.
  useEffect(() => {
    if (pendingFocusNonce <= 0) {
      return;
    }
    onConsumePendingFocus?.();
    const targetKey = rovingRowKeyRef.current;
    if (targetKey && focusRowByKey(targetKey)) {
      return;
    }
    focusEmptyFallback();
  }, [
    pendingFocusNonce,
    onConsumePendingFocus,
    focusRowByKey,
    focusEmptyFallback,
  ]);

  // Keep focus stable when the visible rows change under a focused row (watcher updates,
  // rescan, hidden-files toggle, filter change, or parent folder collapsing).
  useLayoutEffect(() => {
    const prevRows = prevAllRowsRef.current;
    prevAllRowsRef.current = allRows;

    const wasFocusedKey = focusedRowKeyRef.current;
    if (wasFocusedKey === null) {
      return;
    }
    if (allRows.some((r) => r.key === wasFocusedKey)) {
      return;
    }

    const activeEl =
      typeof document !== "undefined" ? document.activeElement : null;
    const focusLostToBody = activeEl === null || activeEl === document.body;
    if (!focusLostToBody) {
      focusedRowKeyRef.current = null;
      return;
    }

    const fallbackKey = resolveFallbackFocusKey(
      prevRows,
      allRows,
      wasFocusedKey,
    );
    if (fallbackKey !== null && focusRowByKey(fallbackKey)) {
      return;
    }
    focusedRowKeyRef.current = null;
    focusEmptyFallback();
  }, [allRows, focusRowByKey, focusEmptyFallback]);

  const handleFilterChange = (next: string) => {
    setFilterQuery(next);
  };

  const handleFilterKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) {
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) {
      return;
    }
    if (e.key === "ArrowDown" && allRows.length > 0) {
      e.preventDefault();
      focusRowByKey(allRows[0]!.key);
      return;
    }
    if (e.key === "Escape" && filterQuery.length > 0) {
      e.preventDefault();
      e.stopPropagation();
      handleFilterChange("");
    }
  };

  const computePageSize = (rowKey: string): number => {
    const containerHeight = scrollContainerRef.current?.clientHeight ?? 0;
    const sampleRowHeight =
      rowRefs.current.get(rowKey)?.getBoundingClientRect().height ||
      DEFAULT_TREE_ROW_HEIGHT_PX;
    if (containerHeight <= 0) {
      return 10;
    }
    return Math.max(1, Math.floor(containerHeight / sampleRowHeight));
  };

  const handleRowKeyDown = (
    row: VisibleTreeRow,
    e: ReactKeyboardEvent<HTMLDivElement>,
  ) => {
    if (e.target !== e.currentTarget) {
      return;
    }

    const res = resolveTreeKeyDown({
      rows: allRows,
      focusedKey: row.key,
      event: {
        key: e.key,
        code: e.code,
        metaKey: e.metaKey,
        ctrlKey: e.ctrlKey,
        shiftKey: e.shiftKey,
        altKey: e.altKey,
        isComposing: e.nativeEvent.isComposing,
        keyCode: e.keyCode,
      },
      isFiltering,
      isMac,
      pageSize: computePageSize(row.key),
      typeAhead: typeAheadRef.current,
      now: Date.now(),
    });

    typeAheadRef.current = res.nextTypeAhead;

    if (res.preventDefault) {
      e.preventDefault();
    }
    if (res.stopPropagation) {
      e.stopPropagation();
    }

    switch (res.action.type) {
      case "none":
        break;
      case "focus":
        focusRowByKey(res.action.key);
        break;
      case "expand-dir":
      case "collapse-dir":
      case "toggle-dir":
        onToggleDir(res.action.path);
        break;
      case "open-file":
        onOpenFile(res.action.entry, {
          focusDocument: res.action.focusDocument,
        });
        break;
      case "select-table":
        onSelectSource({ kind: "table", name: res.action.name });
        break;
      case "insert-table":
        onInsertHostTable(res.action.name);
        break;
      case "rename":
        onRequestRename?.(res.action.entry);
        break;
      case "delete":
        onRequestDelete?.(res.action.entry);
        break;
      case "open-menu":
        menuOpenedDialogRef.current = false;
        menuOpenedByKeyboardRef.current = true;
        lastKeyboardMenuOpenRef.current = {
          path: res.action.entry.path,
          at: Date.now(),
        };
        setOpenMenuPath(res.action.entry.path);
        break;
      case "escape-tree":
        onEscapeTree?.();
        break;
    }
  };

  const handleRowFocus = (rowKey: string) => {
    focusedRowKeyRef.current = rowKey;
    setLastFocusedKey(rowKey);
  };

  const handleRowBlur = (
    rowKey: string,
    e: React.FocusEvent<HTMLDivElement>,
  ) => {
    if (e.relatedTarget !== null) {
      if (focusedRowKeyRef.current === rowKey) {
        focusedRowKeyRef.current = null;
      }
      return;
    }
    // Distinguish an intentional blur to non-focusable background (element remains connected)
    // from a DOM unmount caused by a tree update (`useLayoutEffect` handles unmounts).
    const target = e.currentTarget;
    queueMicrotask(() => {
      if (
        target.isConnected &&
        document.activeElement !== target &&
        focusedRowKeyRef.current === rowKey
      ) {
        focusedRowKeyRef.current = null;
      }
    });
  };

  const trimmedFilter = filterQuery.trim();
  const rootLoaded = entriesByDir[""] !== undefined;
  const rootLoading = loadingDirs.has("") && !rootLoaded;
  const rootEmpty = rootLoaded && (entriesByDir[""]?.length ?? 0) === 0;
  const hostnameDisplay =
    typeof window !== "undefined" ? window.location.hostname : "";
  const hostFull = typeof window !== "undefined" ? window.location.host : "";

  return (
    <aside
      aria-label="Workspace files"
      data-testid="left-pane"
      style={{ width }}
      className="shrink-0 min-w-0 min-h-0 flex flex-col bg-surface-sunken"
    >
      {/* 40px pane header */}
      <div className="h-10 shrink-0 flex items-center gap-1 pl-3 pr-2 border-b border-border-subtle">
        <Tooltip content={rootName} side="bottom" align="start">
          <div className="flex-1 min-w-0 flex items-center gap-2 font-sans text-[13px] font-semibold leading-5 text-text-primary">
            <Icon icon={Folder} size={16} className="text-text-tertiary" />
            <span data-testid="workspace-root" className="truncate">
              {rootName}
            </span>
          </div>
        </Tooltip>
        <Tooltip content="New notebook" side="bottom" align="end">
          <IconButton
            aria-label="New notebook"
            data-testid="new-notebook-button"
            disabled={!workspaceFilesEnabled}
            onClick={() => onNewNotebook()}
          >
            <Icon icon={FilePlus} size={16} />
          </IconButton>
        </Tooltip>
        {onNewFolder && (
          <Tooltip content="New folder" side="bottom" align="end">
            <IconButton
              aria-label="New folder"
              data-testid="new-folder-button"
              disabled={!workspaceFilesEnabled || !fileManagementEnabled}
              onClick={() => onNewFolder()}
            >
              <Icon icon={FolderPlus} size={16} />
            </IconButton>
          </Tooltip>
        )}
        <Tooltip
          content={showHidden ? "Hide hidden files" : "Show hidden files"}
          side="bottom"
          align="end"
        >
          <IconButton
            aria-label="Show hidden files"
            data-testid="toggle-hidden-files"
            disabled={!workspaceFilesEnabled}
            pressed={showHidden}
            onClick={onToggleHidden}
          >
            <Icon icon={Eye} size={16} />
          </IconButton>
        </Tooltip>
        <Tooltip content="Collapse all" side="bottom" align="end">
          <IconButton
            aria-label="Collapse all"
            data-testid="collapse-all-button"
            disabled={!workspaceFilesEnabled || expandedDirs.size === 0}
            onClick={onCollapseAll}
          >
            <Icon icon={ChevronsDownUp} size={16} />
          </IconButton>
        </Tooltip>
      </div>

      {/* Live filename filter */}
      <div className="p-2 pb-1 shrink-0">
        <TextInput
          ref={filterInputRef}
          aria-label="Filter files"
          data-testid="file-filter-input"
          placeholder="Filter files"
          value={filterQuery}
          onChange={(e) => handleFilterChange(e.target.value)}
          onKeyDown={handleFilterKeyDown}
          onClear={() => handleFilterChange("")}
          clearLabel="Clear file filter"
          leadingIcon={<Icon icon={Search} size={16} />}
          trailing={
            !isFiltering && onOpenQuickOpen ? (
              <Tooltip content="Quick Open" side="bottom" align="end">
                <button
                  type="button"
                  data-testid="file-filter-quick-open-hint"
                  onClick={onOpenQuickOpen}
                  className="inline-flex items-center rounded-sm cursor-pointer focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-1"
                >
                  <span className="sr-only">Open Quick Open </span>
                  <KbdGroup keys={quickOpenKeys} />
                </button>
              </Tooltip>
            ) : undefined
          }
        />
      </div>

      {/* Scrollable tree */}
      <div
        ref={scrollContainerRef}
        className="flex-1 min-h-0 overflow-y-auto py-1"
      >
        {!workspaceFilesEnabled && hostTables.length === 0 ? (
          <EmptyState
            icon={Folder}
            title="Workspace files unavailable"
            description="This runtime does not expose a local workspace directory. Use a Scratchpad to run queries."
          />
        ) : treeError ? (
          <div className="px-2 py-2">
            <Banner
              severity="error"
              title="Could not list workspace files."
              description={treeError}
              actions={
                <Button
                  ref={emptyStateButtonRef}
                  variant="secondary"
                  size="sm"
                  leadingIcon={<Icon icon={RefreshCw} size={12} />}
                  onClick={onRetryLoad}
                >
                  Retry
                </Button>
              }
            />
          </div>
        ) : rootLoading ? (
          <div
            data-testid="file-tree-loading"
            className="px-3 py-4 text-[12px] leading-4 text-text-tertiary"
          >
            Loading files…
          </div>
        ) : rootEmpty && hostTables.length === 0 ? (
          <EmptyState
            icon={Folder}
            title="This folder is empty"
            description="Create a notebook to start querying or drop CSV and Parquet files into this directory."
            action={
              <Button
                ref={emptyStateButtonRef}
                variant="secondary"
                size="sm"
                leadingIcon={<Icon icon={FilePlus} size={12} />}
                onClick={() => onNewNotebook()}
              >
                New notebook
              </Button>
            }
          />
        ) : isFiltering && fileRows.length === 0 && tableRows.length === 0 ? (
          <EmptyState
            icon={Search}
            title={`No files match “${trimmedFilter}”`}
            description={
              treeScanTruncated
                ? showHidden
                  ? "Only loaded folders were searched. Clear the filter and expand deeper folders to include them."
                  : "Only loaded, non-hidden folders were searched. Clear the filter, show hidden files, or expand deeper folders."
                : showHidden
                  ? "Try a different filename or clear the filter."
                  : "Hidden files are not searched. Clear the filter or show hidden files."
            }
            action={
              <Button
                ref={emptyStateButtonRef}
                variant="secondary"
                size="sm"
                onClick={() => handleFilterChange("")}
              >
                Clear filter
              </Button>
            }
          />
        ) : (
          <div className="pb-2">
            {/* Notices live above `role="tree"` so `role="tree"` contains only treeitems */}
            {!workspaceFilesEnabled && (
              <p className="m-0 px-3 py-2 text-[12px] leading-4 text-text-tertiary">
                Workspace files are unavailable in this runtime.
              </p>
            )}
            {isFiltering && treeScanTruncated && (
              <p
                data-testid="filter-truncated-notice"
                className="m-0 px-3 py-1 text-[11px] leading-4 text-text-tertiary"
              >
                Searching loaded folders only; expand deeper folders to include
                them.
              </p>
            )}

            {fileRows.length > 0 && (
              <div role="tree" aria-label="Workspace files">
                {fileRows.map((row) => {
                  const { entry, depth, expanded, isDirectory, loading } = row;
                  const isOpenDoc = activeFilePath === entry.path;
                  const isSelectedData =
                    selectedSource?.kind === "file" &&
                    selectedSource.entry.path === entry.path;
                  const isSelected = isOpenDoc || isSelectedData;
                  const isMenuOpen =
                    row.canManage && openMenuPath === entry.path;
                  const tabIndex = row.key === rovingRowKey ? 0 : -1;

                  const treeRowElement = (
                    <TreeRow
                      key={row.canManage ? undefined : row.key}
                      ref={(el) => {
                        if (el) {
                          rowRefs.current.set(row.key, el);
                        } else {
                          rowRefs.current.delete(row.key);
                        }
                      }}
                      data-testid={`tree-row-${entry.path}`}
                      data-entry-kind={entry.kind}
                      name={entry.name}
                      kind={entry.kind}
                      depth={depth}
                      expanded={expanded}
                      loading={loading}
                      selected={isSelected}
                      active={isOpenDoc}
                      tabIndex={tabIndex}
                      aria-setsize={row.setSize}
                      aria-posinset={row.posInSet}
                      tooltip={isMenuOpen ? false : entry.path}
                      className={cn(
                        row.canManage &&
                          (isMenuOpen
                            ? "pr-7"
                            : "group-hover/row:pr-7 group-focus-within/row:pr-7"),
                      )}
                      onFocus={() => handleRowFocus(row.key)}
                      onBlur={(e) => handleRowBlur(row.key, e)}
                      onContextMenu={
                        row.canManage
                          ? (e) => {
                              e.preventDefault();
                              const recentKeyboardOpen =
                                lastKeyboardMenuOpenRef.current;
                              if (
                                recentKeyboardOpen &&
                                recentKeyboardOpen.path === entry.path &&
                                Date.now() - recentKeyboardOpen.at < 250 &&
                                e.button !== 2
                              ) {
                                // Native `contextmenu` emitted immediately after Shift+F10 /
                                // ContextMenu keydown on some browsers: keep keyboard focus mode.
                                return;
                              }
                              menuOpenedDialogRef.current = false;
                              menuOpenedByKeyboardRef.current = false;
                              setOpenMenuPath(entry.path);
                            }
                          : undefined
                      }
                      onClick={() => {
                        if (isDirectory) {
                          if (!isFiltering) {
                            onToggleDir(entry.path);
                          }
                        } else if (row.openable) {
                          onOpenFile(entry, { focusDocument: false });
                        }
                      }}
                      onDoubleClick={() => {
                        if (row.openable) {
                          onOpenFile(entry, { focusDocument: false });
                        }
                      }}
                      onKeyDown={(e) => handleRowKeyDown(row, e)}
                    />
                  );

                  if (!row.canManage) {
                    return treeRowElement;
                  }

                  return (
                    <Menu
                      key={row.key}
                      open={isMenuOpen}
                      onOpenChange={(open) => {
                        if (open) {
                          menuOpenedDialogRef.current = false;
                          setOpenMenuPath(entry.path);
                        } else if (openMenuPath === entry.path) {
                          setOpenMenuPath(null);
                        }
                      }}
                    >
                      <div role="none" className="relative group/row">
                        {treeRowElement}
                        <MenuTrigger asChild>
                          <IconButton
                            size="xs"
                            tabIndex={-1}
                            aria-hidden="true"
                            aria-label={`Actions for ${entry.name}`}
                            data-testid={`tree-actions-${entry.path}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              menuOpenedByKeyboardRef.current = false;
                            }}
                            className={cn(
                              "absolute right-2 top-1/2 -translate-y-1/2 z-10",
                              isMenuOpen
                                ? "inline-grid"
                                : "hidden group-hover/row:inline-grid group-focus-within/row:inline-grid",
                            )}
                          >
                            <Icon icon={MoreHorizontal} size={12} />
                          </IconButton>
                        </MenuTrigger>
                      </div>
                      <MenuContent
                        side="right"
                        align="start"
                        onOpenAutoFocus={(contentEl) => {
                          if (menuOpenedByKeyboardRef.current) {
                            menuOpenedByKeyboardRef.current = false;
                            const firstItem =
                              contentEl.querySelector<HTMLElement>(
                                '[role="menuitem"]:not([data-disabled])',
                              );
                            firstItem?.focus();
                          }
                        }}
                        onCloseAutoFocus={(e) => {
                          if (menuOpenedDialogRef.current) {
                            menuOpenedDialogRef.current = false;
                            e.preventDefault();
                            return;
                          }
                          e.preventDefault();
                          focusRowByKey(row.key);
                        }}
                      >
                        {isDirectory && (
                          <>
                            <MenuItem
                              icon={<Icon icon={FilePlus} size={12} />}
                              data-testid="tree-menu-new-notebook"
                              onSelect={() => {
                                menuOpenedDialogRef.current = true;
                                onNewNotebook(entry.path);
                              }}
                            >
                              New notebook…
                            </MenuItem>
                            {onNewFolder && (
                              <MenuItem
                                icon={<Icon icon={FolderPlus} size={12} />}
                                data-testid="tree-menu-new-folder"
                                onSelect={() => {
                                  menuOpenedDialogRef.current = true;
                                  onNewFolder(entry.path);
                                }}
                              >
                                New folder…
                              </MenuItem>
                            )}
                            <MenuSeparator />
                          </>
                        )}
                        <MenuItem
                          icon={<Icon icon={Pencil} size={12} />}
                          shortcut="F2"
                          data-testid="tree-menu-rename"
                          onSelect={() => {
                            menuOpenedDialogRef.current = true;
                            onRequestRename?.(entry);
                          }}
                        >
                          Rename…
                        </MenuItem>
                        <MenuItem
                          icon={<Icon icon={Trash2} size={12} />}
                          shortcut={deleteShortcut}
                          tone="danger"
                          data-testid="tree-menu-delete"
                          onSelect={() => {
                            menuOpenedDialogRef.current = true;
                            onRequestDelete?.(entry);
                          }}
                        >
                          Delete…
                        </MenuItem>
                      </MenuContent>
                    </Menu>
                  );
                })}
              </div>
            )}

            {/* Attached Tables section — second `role="tree"` sharing one roving focus */}
            {hostTables.length > 0 && tableRows.length > 0 && (
              <div
                data-testid="attached-tables-section"
                className={cn(fileRows.length > 0 && "mt-3")}
              >
                <div className="h-6 px-3 flex items-center justify-between">
                  <span
                    id={attachedTablesHeadingId}
                    className="font-sans text-[11px] font-semibold leading-4 tracking-[0.06em] uppercase text-text-tertiary"
                  >
                    Attached tables
                  </span>
                </div>
                <div role="tree" aria-labelledby={attachedTablesHeadingId}>
                  {tableRows.map((row) => {
                    const tableName = row.name;
                    const isSelected =
                      selectedSource?.kind === "table" &&
                      selectedSource.name === tableName;
                    const tabIndex = row.key === rovingRowKey ? 0 : -1;

                    return (
                      <div
                        key={row.key}
                        role="none"
                        className="relative group/row"
                      >
                        <TreeRow
                          ref={(el) => {
                            if (el) {
                              rowRefs.current.set(row.key, el);
                            } else {
                              rowRefs.current.delete(row.key);
                            }
                          }}
                          data-testid={`attached-table-${tableName}`}
                          name={tableName}
                          kind="table"
                          depth={0}
                          selected={isSelected}
                          tabIndex={tabIndex}
                          aria-setsize={row.setSize}
                          aria-posinset={row.posInSet}
                          tooltip={`Attached table: ${tableName}`}
                          className="group-hover/row:pr-7 group-focus-within/row:pr-7"
                          onFocus={() => handleRowFocus(row.key)}
                          onBlur={(e) => handleRowBlur(row.key, e)}
                          onClick={() =>
                            onSelectSource({ kind: "table", name: tableName })
                          }
                          onDoubleClick={() => onInsertHostTable(tableName)}
                          onKeyDown={(e) => handleRowKeyDown(row, e)}
                        />
                        <Tooltip
                          content={`Insert from ${tableName}`}
                          side="right"
                          openOnFocus={false}
                        >
                          <IconButton
                            size="xs"
                            tabIndex={-1}
                            aria-hidden="true"
                            aria-label={`Insert ${tableName}`}
                            data-testid={`insert-table-${tableName}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              onInsertHostTable(tableName);
                            }}
                            className="absolute right-2 top-1/2 -translate-y-1/2 z-10 hidden group-hover/row:inline-grid group-focus-within/row:inline-grid"
                          >
                            <Icon icon={Plus} size={12} />
                          </IconButton>
                        </Tooltip>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* 32px pane footer */}
      <div className="h-8 shrink-0 flex items-center gap-2 px-3 border-t border-border-subtle text-[12px] leading-4 text-text-tertiary">
        <span
          aria-hidden="true"
          className="w-1.5 h-1.5 rounded-full bg-success shrink-0"
        />
        <span data-testid="session-status" data-status="ready">
          Connected
        </span>
        {hostnameDisplay && (
          <Tooltip content={hostFull} side="top" align="end">
            <span className="ml-auto font-mono text-[11px] leading-4 text-text-tertiary tabular-nums truncate">
              {hostnameDisplay}
            </span>
          </Tooltip>
        )}
      </div>
    </aside>
  );
}
