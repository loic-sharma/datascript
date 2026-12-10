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
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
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
import { formatDataFileSnippet } from "./paths.ts";
import { formatShortcutKeys } from "./platform.ts";
import { canOpenFileEntry, type SelectedSource } from "./types.ts";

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
  /** Called when the user opens a `.dsnb`, `.ds`, or text file (or unprobed entry). */
  onOpenFile: (entry: FileEntry) => void;
  /** Called when the user single-clicks a data file or other entry. */
  onSelectSource: (source: SelectedSource) => void;
  /** Called when the user double-clicks (or clicks Insert on) a data file. */
  onInsertDataFile: (entry: FileEntry) => void;
  /** Called when the user double-clicks (or clicks Insert on) an attached table. */
  onInsertHostTable: (tableName: string) => void;
  /** Optional callback registering a helper to focus a rendered `TreeRow` by path (returns true if focused). */
  onRegisterFocusRow?: (fn: ((path: string) => boolean) | null) => void;
  /** Optional callback to open Quick Open (`Cmd/Ctrl+P`) from the filter box keycap hint. */
  onOpenQuickOpen?: () => void;
}

interface FlatTreeItem {
  readonly entry: FileEntry;
  readonly depth: number;
  readonly expanded: boolean;
}

function collectFilteredTree(
  dir: string,
  depth: number,
  entriesByDir: Readonly<Record<string, readonly FileEntry[]>>,
  queryLower: string,
): FlatTreeItem[] {
  const entries = entriesByDir[dir] ?? [];
  const items: FlatTreeItem[] = [];

  for (const entry of entries) {
    if (entry.kind === "directory") {
      const childMatches = collectFilteredTree(
        entry.path,
        depth + 1,
        entriesByDir,
        queryLower,
      );
      const nameMatches = entry.name.toLowerCase().includes(queryLower);
      if (nameMatches || childMatches.length > 0) {
        items.push({ entry, depth, expanded: childMatches.length > 0 });
        items.push(...childMatches);
      }
    } else if (
      entry.name.toLowerCase().includes(queryLower) ||
      entry.path.toLowerCase().includes(queryLower)
    ) {
      items.push({ entry, depth, expanded: false });
    }
  }

  return items;
}

function collectExpandedTree(
  dir: string,
  depth: number,
  entriesByDir: Readonly<Record<string, readonly FileEntry[]>>,
  expandedDirs: ReadonlySet<string>,
): FlatTreeItem[] {
  const entries = entriesByDir[dir] ?? [];
  const items: FlatTreeItem[] = [];

  for (const entry of entries) {
    if (entry.kind === "directory") {
      const isExpanded = expandedDirs.has(entry.path);
      items.push({ entry, depth, expanded: isExpanded });
      if (isExpanded) {
        items.push(
          ...collectExpandedTree(
            entry.path,
            depth + 1,
            entriesByDir,
            expandedDirs,
          ),
        );
      }
    } else {
      items.push({ entry, depth, expanded: false });
    }
  }

  return items;
}

/**
 * Left workspace pane: working-directory tree, live filename filter, hidden-files toggle,
 * New Notebook trigger, and Attached Tables section (WEB_UI.md §4.1, DESIGN.md §6).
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
  onInsertDataFile,
  onInsertHostTable,
  onRegisterFocusRow,
  onOpenQuickOpen,
}: FileTreePaneProps) {
  const quickOpenKeys = useMemo(
    () => formatShortcutKeys("P", { mod: true }),
    [],
  );
  const [filterQuery, setFilterQuery] = useState("");
  const [openMenuPath, setOpenMenuPath] = useState<string | null>(null);
  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const menuOpenedDialogRef = useRef(false);

  useEffect(() => {
    if (!onRegisterFocusRow) {
      return;
    }
    onRegisterFocusRow((path: string) => {
      const el = rowRefs.current.get(path);
      if (el && el.isConnected) {
        el.focus();
        return true;
      }
      return false;
    });
    return () => {
      onRegisterFocusRow(null);
    };
  }, [onRegisterFocusRow]);
  const trimmedFilter = filterQuery.trim();
  const isFiltering = trimmedFilter.length > 0;
  const canManage =
    workspaceFilesEnabled &&
    fileManagementEnabled &&
    Boolean(onRequestRename && onRequestDelete);

  const handleFilterChange = (next: string) => {
    setFilterQuery(next);
  };

  const visibleItems = useMemo(() => {
    if (isFiltering) {
      return collectFilteredTree(
        "",
        0,
        entriesByDir,
        trimmedFilter.toLowerCase(),
      );
    }
    return collectExpandedTree("", 0, entriesByDir, expandedDirs);
  }, [entriesByDir, expandedDirs, isFiltering, trimmedFilter]);

  const visibleTables = useMemo(() => {
    if (!isFiltering) {
      return hostTables;
    }
    const q = trimmedFilter.toLowerCase();
    return hostTables.filter((name) => name.toLowerCase().includes(q));
  }, [hostTables, isFiltering, trimmedFilter]);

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
          aria-label="Filter files"
          data-testid="file-filter-input"
          placeholder="Filter files"
          value={filterQuery}
          onChange={(e) => handleFilterChange(e.target.value)}
          onClear={() => handleFilterChange("")}
          clearLabel="Clear file filter"
          leadingIcon={<Icon icon={Search} size={16} />}
          trailing={
            !isFiltering && onOpenQuickOpen ? (
              <Tooltip content="Quick Open" side="bottom" align="end">
                <button
                  type="button"
                  aria-label="Open Quick Open"
                  data-testid="file-filter-quick-open-hint"
                  onClick={onOpenQuickOpen}
                  className="inline-flex items-center rounded-sm cursor-pointer focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-1"
                >
                  <KbdGroup keys={quickOpenKeys} />
                </button>
              </Tooltip>
            ) : undefined
          }
        />
      </div>

      {/* Scrollable tree */}
      <div className="flex-1 min-h-0 overflow-y-auto py-1">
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
                variant="secondary"
                size="sm"
                leadingIcon={<Icon icon={FilePlus} size={12} />}
                onClick={() => onNewNotebook()}
              >
                New notebook
              </Button>
            }
          />
        ) : isFiltering &&
          visibleItems.length === 0 &&
          visibleTables.length === 0 ? (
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
                variant="secondary"
                size="sm"
                onClick={() => handleFilterChange("")}
              >
                Clear filter
              </Button>
            }
          />
        ) : (
          <div role="tree" aria-label="Workspace files" className="pb-2">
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
            {visibleItems.map(({ entry, depth, expanded }) => {
              const isOpenDoc = activeFilePath === entry.path;
              const isSelectedData =
                selectedSource?.kind === "file" &&
                selectedSource.entry.path === entry.path;
              const isSelected = isOpenDoc || isSelectedData;
              const isDataScriptFile =
                entry.kind === "notebook" || entry.kind === "script";
              const isOpenable = canOpenFileEntry(entry);
              const isDirectory = entry.kind === "directory";
              const isData = entry.kind === "data";
              const isManageable =
                canManage && (isDataScriptFile || isDirectory);
              const isMenuOpen = isManageable && openMenuPath === entry.path;

              let trailing: ReactNode;
              if (isData) {
                const snippet = formatDataFileSnippet(
                  activeFilePath,
                  entry.path,
                );
                trailing = (
                  <Tooltip content={`Insert ${snippet}`} side="right">
                    <IconButton
                      size="xs"
                      aria-label={`Insert ${entry.name}`}
                      data-testid={`insert-data-${entry.path}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onInsertDataFile(entry);
                      }}
                      className="hidden group-hover/row:inline-grid group-focus-within/row:inline-grid focus-visible:inline-grid"
                    >
                      <Icon icon={Plus} size={12} />
                    </IconButton>
                  </Tooltip>
                );
              } else if (isManageable) {
                trailing = (
                  <MenuTrigger asChild>
                    <IconButton
                      size="xs"
                      aria-label={`Actions for ${entry.name}`}
                      data-testid={`tree-actions-${entry.path}`}
                      onClick={(e) => {
                        e.stopPropagation();
                      }}
                      className={cn(
                        isMenuOpen
                          ? "inline-grid"
                          : "hidden group-hover/row:inline-grid group-focus-within/row:inline-grid focus-visible:inline-grid",
                      )}
                    >
                      <Icon icon={MoreHorizontal} size={12} />
                    </IconButton>
                  </MenuTrigger>
                );
              }

              const row = (
                <TreeRow
                  ref={(el) => {
                    if (el) {
                      rowRefs.current.set(entry.path, el);
                    } else {
                      rowRefs.current.delete(entry.path);
                    }
                  }}
                  data-testid={`tree-row-${entry.path}`}
                  data-entry-kind={entry.kind}
                  name={entry.name}
                  kind={entry.kind}
                  depth={depth}
                  expanded={expanded}
                  loading={isDirectory && loadingDirs.has(entry.path)}
                  selected={isSelected}
                  active={isOpenDoc}
                  tooltip={isMenuOpen ? false : entry.path}
                  trailing={trailing}
                  className="group/row"
                  onContextMenu={
                    isManageable
                      ? (e) => {
                          e.preventDefault();
                          menuOpenedDialogRef.current = false;
                          setOpenMenuPath(entry.path);
                        }
                      : undefined
                  }
                  onClick={() => {
                    if (isDirectory) {
                      if (!isFiltering) {
                        onToggleDir(entry.path);
                      }
                    } else if (isOpenable) {
                      onOpenFile(entry);
                    } else if (isData) {
                      onSelectSource({ kind: "file", entry });
                    }
                  }}
                  onDoubleClick={() => {
                    if (isData) {
                      onInsertDataFile(entry);
                    } else if (isOpenable) {
                      onOpenFile(entry);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) {
                      return;
                    }
                    if (e.key === "F2" && isManageable) {
                      e.preventDefault();
                      onRequestRename?.(entry);
                      return;
                    }
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      if (isDirectory) {
                        if (!isFiltering) {
                          onToggleDir(entry.path);
                        }
                      } else if (isOpenable) {
                        onOpenFile(entry);
                      } else if (isData) {
                        onInsertDataFile(entry);
                      }
                    } else if (
                      !isFiltering &&
                      e.key === "ArrowRight" &&
                      isDirectory &&
                      !expanded
                    ) {
                      e.preventDefault();
                      onToggleDir(entry.path);
                    } else if (
                      !isFiltering &&
                      e.key === "ArrowLeft" &&
                      isDirectory &&
                      expanded
                    ) {
                      e.preventDefault();
                      onToggleDir(entry.path);
                    }
                  }}
                />
              );

              if (!isManageable) {
                return <div key={entry.path}>{row}</div>;
              }

              return (
                <Menu
                  key={entry.path}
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
                  {row}
                  <MenuContent
                    side="right"
                    align="start"
                    onCloseAutoFocus={(e) => {
                      if (menuOpenedDialogRef.current) {
                        menuOpenedDialogRef.current = false;
                        e.preventDefault();
                        return;
                      }
                      e.preventDefault();
                      rowRefs.current.get(entry.path)?.focus();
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

            {/* Attached Tables section — shown ONLY when host tables are registered */}
            {hostTables.length > 0 && visibleTables.length > 0 && (
              <div data-testid="attached-tables-section" className="mt-3">
                <div className="h-6 px-3 flex items-center justify-between">
                  <span className="font-sans text-[11px] font-semibold leading-4 tracking-[0.06em] uppercase text-text-tertiary">
                    Attached tables
                  </span>
                </div>
                {visibleTables.map((tableName) => {
                  const isSelected =
                    selectedSource?.kind === "table" &&
                    selectedSource.name === tableName;
                  return (
                    <TreeRow
                      key={`table:${tableName}`}
                      data-testid={`attached-table-${tableName}`}
                      name={tableName}
                      kind="table"
                      depth={0}
                      selected={isSelected}
                      tooltip={`Attached table: ${tableName}`}
                      trailing={
                        <Tooltip
                          content={`Insert from ${tableName}`}
                          side="right"
                        >
                          <IconButton
                            size="xs"
                            aria-label={`Insert ${tableName}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              onInsertHostTable(tableName);
                            }}
                            className="hidden group-hover/row:inline-grid group-focus-within/row:inline-grid focus-visible:inline-grid"
                          >
                            <Icon icon={Plus} size={12} />
                          </IconButton>
                        </Tooltip>
                      }
                      className="group/row"
                      onClick={() =>
                        onSelectSource({ kind: "table", name: tableName })
                      }
                      onDoubleClick={() => onInsertHostTable(tableName)}
                      onKeyDown={(e) => {
                        if (e.target !== e.currentTarget) {
                          return;
                        }
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onInsertHostTable(tableName);
                        }
                      }}
                    />
                  );
                })}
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
