import type { EditorState } from "@codemirror/state";
import {
  Eye,
  FileCode,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import {
  Banner,
  Button,
  EmptyState,
  ExtLabel,
  FileIcon,
  Icon,
  IconButton,
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  Tooltip,
  splitFileExtension,
} from "../components/ui/index.ts";
import { cn } from "../components/ui/cn.ts";
import type { CellKind, FileEntry } from "../runtime/types.ts";
import {
  CodeMirrorEditor,
  type CodeMirrorHandle,
} from "./CodeMirrorEditor.tsx";
import { formatBytes, formatDataFileSnippet } from "./paths.ts";
import type { OpenTab } from "./types.ts";

export interface NotebookCanvasProps {
  tab: OpenTab;
  rootName: string;
  /** Discovered workspace data files for the Scratchpad quick-preview strip. */
  workspaceDataFiles: readonly FileEntry[];
  /** Shared CodeMirror `EditorState` cache across tab switches (preserves undo history). */
  editorStateCache: Map<string, EditorState>;
  /** Shared scroll-top map keyed by tab ID (preserves scroll position across tab switches). */
  scrollTopCache: Map<string, number>;
  /** Optional ref exposing the scrollable canvas container to the parent shell. */
  scrollContainerRef?: RefObject<HTMLDivElement | null>;
  /** True while a conflict resolution action (`Reload` / `Overwrite`) is in flight. */
  resolvingConflict: "reload" | "overwrite" | null;
  onRegisterEditorHandle: (
    editorId: string,
    handle: CodeMirrorHandle | null,
  ) => void;
  onCellChange: (tabId: string, cellId: string, nextText: string) => void;
  onScriptChange: (tabId: string, nextText: string) => void;
  onFocusCell: (tabId: string, cellId: string) => void;
  onAddCell: (tabId: string, kind: CellKind, afterIndex?: number) => void;
  onDeleteCell: (tabId: string, cellId: string) => void;
  onPreviewDataFile: (entry: FileEntry) => void;
  onDismissQuickPreview: (tabId: string) => void;
  onReloadFromDisk: (tabId: string) => void;
  onOverwriteDisk: (tabId: string) => void;
  onRetrySave: (tabId: string) => void;
  onRetryLoad: (tabId: string) => void;
}

function InsertDivider({
  alwaysVisible = false,
  onAdd,
  testIdPrefix,
}: {
  alwaysVisible?: boolean;
  onAdd: (kind: CellKind) => void;
  testIdPrefix?: string;
}) {
  return (
    <div
      className={cn(
        "group/insert grid grid-cols-[28px_minmax(0,1fr)]",
        alwaysVisible
          ? "mt-1"
          : "-mt-2 mb-2 opacity-0 hover:opacity-100 focus-within:opacity-100 transition-opacity duration-100",
      )}
    >
      <span aria-hidden="true" />
      <div className="relative h-6 flex items-center justify-center gap-2">
        <span
          aria-hidden="true"
          className="absolute inset-x-0 top-1/2 h-px bg-border-default group-hover/insert:bg-accent transition-colors duration-100"
        />
        <Button
          variant="secondary"
          size="sm"
          data-testid={testIdPrefix ? `${testIdPrefix}-datascript` : undefined}
          leadingIcon={<Icon icon={Plus} size={12} />}
          onClick={() => onAdd("datascript")}
          className="relative bg-surface-base text-text-secondary hover:text-text-primary"
        >
          DataScript
        </Button>
        <Button
          variant="secondary"
          size="sm"
          data-testid={testIdPrefix ? `${testIdPrefix}-markdown` : undefined}
          leadingIcon={<Icon icon={Plus} size={12} />}
          onClick={() => onAdd("markdown")}
          className="relative bg-surface-base text-text-secondary hover:text-text-primary"
        >
          Markdown
        </Button>
      </div>
    </div>
  );
}

/**
 * Center pane scrollable document canvas for `.dsnb` notebooks, `.ds` scripts, and Scratchpads.
 * Preserves per-tab scroll position and per-cell CodeMirror undo history across tab switches.
 */
export function NotebookCanvas({
  tab,
  rootName,
  workspaceDataFiles,
  editorStateCache,
  scrollTopCache,
  scrollContainerRef,
  resolvingConflict,
  onRegisterEditorHandle,
  onCellChange,
  onScriptChange,
  onFocusCell,
  onAddCell,
  onDeleteCell,
  onPreviewDataFile,
  onDismissQuickPreview,
  onReloadFromDisk,
  onOverwriteDisk,
  onRetrySave,
  onRetryLoad,
}: NotebookCanvasProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const restoringScrollRef = useRef(false);

  const setScrollNode = (el: HTMLDivElement | null) => {
    scrollRef.current = el;
    if (scrollContainerRef) {
      scrollContainerRef.current = el;
    }
  };

  // Restore saved scroll position whenever the active tab switches, suppressing browser-clamped
  // scroll events until child CodeMirror editors finish laying out.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) {
      return;
    }
    restoringScrollRef.current = true;
    el.scrollTop = scrollTopCache.get(tab.id) ?? 0;
  }, [tab.id, scrollTopCache]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) {
      return;
    }
    const target = scrollTopCache.get(tab.id) ?? 0;
    if (el.scrollTop !== target) {
      el.scrollTop = target;
    }
    const rafId = requestAnimationFrame(() => {
      if (scrollRef.current && scrollRef.current.scrollTop !== target) {
        scrollRef.current.scrollTop = target;
      }
      restoringScrollRef.current = false;
    });
    return () => {
      cancelAnimationFrame(rafId);
      restoringScrollRef.current = false;
    };
  }, [tab.id, tab.loading, scrollTopCache]);

  const handleScroll = () => {
    if (restoringScrollRef.current) {
      return;
    }
    const el = scrollRef.current;
    if (el) {
      scrollTopCache.set(tab.id, el.scrollTop);
    }
  };

  const isNotebookLike = tab.kind === "notebook" || tab.kind === "scratchpad";
  const isConflict = tab.saveState?.status === "conflict";
  const isSaveError = tab.saveState?.status === "error";

  const showQuickPreview =
    tab.kind === "scratchpad" &&
    !tab.quickPreviewDismissed &&
    workspaceDataFiles.length > 0 &&
    tab.cells.length === 1 &&
    tab.cells[0]!.kind === "datascript" &&
    tab.cells[0]!.text.trim().length === 0;

  const firstDataFile = workspaceDataFiles[0]?.path;
  const scratchpadPlaceholder = firstDataFile
    ? formatDataFileSnippet(null, firstDataFile, { preview: true })
    : "from 'orders.csv' | take 100";

  return (
    <div
      ref={setScrollNode}
      id={`tabpanel-${tab.id}`}
      role="tabpanel"
      aria-labelledby={`tab-${tab.id}`}
      data-testid="canvas-scroll"
      data-active-tab-id={tab.id}
      onScroll={handleScroll}
      className="flex-1 min-h-0 overflow-y-auto bg-surface-base"
    >
      <div className="pt-6 pr-8 pb-12 pl-4">
        <div className="max-w-[1120px] mx-auto">
          {/* 409 Conflict Banner */}
          {isConflict && (
            <div
              data-testid="conflict-banner"
              className={cn("mb-4", isNotebookLike && "ml-7")}
            >
              <Banner
                severity="warning"
                title={`${tab.title} changed on disk.`}
                description="Auto-save is paused, so neither version has been overwritten."
                actions={
                  <>
                    <Button
                      variant="secondary"
                      size="sm"
                      data-testid="conflict-reload-button"
                      loading={resolvingConflict === "reload"}
                      disabled={resolvingConflict === "overwrite"}
                      leadingIcon={<Icon icon={RefreshCw} size={12} />}
                      onClick={() => onReloadFromDisk(tab.id)}
                    >
                      Reload from disk
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      tone="danger"
                      data-testid="conflict-overwrite-button"
                      loading={resolvingConflict === "overwrite"}
                      disabled={resolvingConflict === "reload"}
                      onClick={() => onOverwriteDisk(tab.id)}
                    >
                      Overwrite disk
                    </Button>
                  </>
                }
              />
            </div>
          )}

          {/* Terminal Save Error or Auto-save Init Failure Banner */}
          {(isSaveError || Boolean(tab.autoSaveInitError)) && (
            <div
              data-testid="save-error-banner"
              className={cn("mb-4", isNotebookLike && "ml-7")}
            >
              <Banner
                severity="error"
                title={
                  tab.autoSaveInitError
                    ? `Created ${tab.title}, but could not start auto-save.`
                    : `Could not save ${tab.title}.`
                }
                description={
                  tab.autoSaveInitError ??
                  tab.saveState?.error?.message ??
                  "Edits are kept in this tab until saving succeeds."
                }
                actions={
                  <Button
                    variant="secondary"
                    size="sm"
                    data-testid="retry-save-button"
                    onClick={() => onRetrySave(tab.id)}
                  >
                    Retry now
                  </Button>
                }
              />
            </div>
          )}

          {/* File load states */}
          {tab.loading ? (
            <div
              data-testid="document-loading"
              className="py-12 text-center text-[13px] text-text-tertiary"
            >
              Loading {tab.title}…
            </div>
          ) : tab.loadError ? (
            <div className={cn(isNotebookLike && "ml-7")}>
              <Banner
                severity="error"
                title={`Could not open ${tab.title}.`}
                description={tab.loadError}
                actions={
                  <Button
                    variant="secondary"
                    size="sm"
                    leadingIcon={<Icon icon={RefreshCw} size={12} />}
                    onClick={() => onRetryLoad(tab.id)}
                  >
                    Retry
                  </Button>
                }
              />
            </div>
          ) : tab.kind === "script" ? (
            /* Plain `.ds` script editor */
            <div
              data-testid="script-editor-card"
              className="relative rounded-md border border-border-default focus-within:border-border-strong bg-surface-raised"
            >
              <div className="h-8 flex items-center gap-2 pl-3 pr-2 border-b border-border-subtle">
                <Icon
                  icon={FileCode}
                  size={12}
                  className="text-text-tertiary"
                />
                <span className="font-sans text-[11px] font-medium leading-4 text-text-tertiary">
                  DataScript script
                </span>
              </div>
              <CodeMirrorEditor
                editorId={tab.scriptEditorId}
                initialDoc={tab.scriptText}
                stateCache={editorStateCache}
                ariaLabel={`Script editor for ${tab.title}`}
                placeholder="from 'orders.csv' | take 100"
                onDocChange={(nextText) => onScriptChange(tab.id, nextText)}
                registerHandle={onRegisterEditorHandle}
                className="min-h-[240px]"
              />
            </div>
          ) : (
            /* `.dsnb` notebook or Scratchpad cell list */
            <div>
              {tab.cells.length === 0 ? (
                <div className="ml-7 mb-4 rounded-md border border-border-subtle bg-surface-base">
                  <EmptyState
                    icon={FileCode}
                    title="Empty notebook"
                    description="Add a DataScript cell to query local files or a Markdown cell for notes."
                    action={
                      <div className="flex items-center gap-2">
                        <Button
                          variant="secondary"
                          size="sm"
                          leadingIcon={<Icon icon={Plus} size={12} />}
                          onClick={() => onAddCell(tab.id, "datascript")}
                        >
                          DataScript cell
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          leadingIcon={<Icon icon={Plus} size={12} />}
                          onClick={() => onAddCell(tab.id, "markdown")}
                        >
                          Markdown cell
                        </Button>
                      </div>
                    }
                  />
                </div>
              ) : (
                tab.cells.map((cell, index) => {
                  const isFocused = tab.activeCellId === cell.id;
                  const kindLabel =
                    cell.kind === "datascript" ? "DataScript" : "Markdown";
                  const cellPlaceholder =
                    cell.kind === "datascript"
                      ? tab.kind === "scratchpad" && index === 0
                        ? scratchpadPlaceholder
                        : "from 'data/orders.csv' | take 100"
                      : "# Heading or notes…";

                  return (
                    <div key={cell.id}>
                      {index > 0 && (
                        <InsertDivider
                          onAdd={(kind) => onAddCell(tab.id, kind, index - 1)}
                        />
                      )}
                      <div
                        data-testid="notebook-cell"
                        data-cell-id={cell.id}
                        data-cell-kind={cell.kind}
                        data-cell-index={index}
                        data-focused={isFocused ? "true" : undefined}
                        className="group/cell relative grid grid-cols-[28px_minmax(0,1fr)] mb-4"
                        onMouseDown={() => {
                          if (!isFocused) {
                            onFocusCell(tab.id, cell.id);
                          }
                        }}
                      >
                        {/* 28px quiet cell gutter */}
                        <div className="flex flex-col items-center pt-1.5 text-[11px] font-mono tabular-nums text-text-disabled select-none">
                          <span
                            className={cn(
                              "transition-opacity duration-100",
                              isFocused
                                ? "opacity-100 text-text-tertiary"
                                : "opacity-0 group-hover/cell:opacity-100",
                            )}
                          >
                            {index + 1}
                          </span>
                        </div>

                        {/* Cell card */}
                        <div
                          className={cn(
                            "relative min-w-0 overflow-hidden rounded-md border bg-surface-raised transition-[border-color] duration-100 ease-ds",
                            isFocused
                              ? "border-border-strong"
                              : "border-border-subtle group-hover/cell:border-border-default",
                          )}
                        >
                          {/* 2px accent bar clipped cleanly by the card's --r-md corners */}
                          {isFocused && (
                            <span
                              aria-hidden="true"
                              className="absolute left-0 top-0 bottom-0 w-[2px] bg-accent pointer-events-none"
                            />
                          )}

                          {/* 32px cell header */}
                          <div className="h-8 flex items-center gap-2 pl-3 pr-2">
                            <span className="font-sans text-[11px] font-medium leading-4 text-text-tertiary select-none">
                              {kindLabel}
                            </span>
                            <span className="flex-1" />
                            <div
                              className={cn(
                                "flex items-center gap-0.5 transition-opacity duration-100",
                                isFocused
                                  ? "opacity-100"
                                  : "opacity-0 group-hover/cell:opacity-100 group-focus-within/cell:opacity-100",
                              )}
                            >
                              <Tooltip content="Delete cell" side="top">
                                <IconButton
                                  aria-label={`Delete cell ${index + 1}`}
                                  data-testid="delete-cell-button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onDeleteCell(tab.id, cell.id);
                                  }}
                                >
                                  <Icon icon={Trash2} size={12} />
                                </IconButton>
                              </Tooltip>
                              <Menu>
                                <MenuTrigger asChild>
                                  <IconButton
                                    aria-label={`More actions for cell ${index + 1}`}
                                    data-testid="cell-more-button"
                                    onClick={(e) => e.stopPropagation()}
                                  >
                                    <Icon icon={MoreHorizontal} size={16} />
                                  </IconButton>
                                </MenuTrigger>
                                <MenuContent align="end">
                                  <MenuItem
                                    icon={<Icon icon={Plus} size={16} />}
                                    onSelect={() =>
                                      onAddCell(tab.id, "datascript", index)
                                    }
                                  >
                                    Add DataScript cell below
                                  </MenuItem>
                                  <MenuItem
                                    icon={<Icon icon={Plus} size={16} />}
                                    onSelect={() =>
                                      onAddCell(tab.id, "markdown", index)
                                    }
                                  >
                                    Add Markdown cell below
                                  </MenuItem>
                                  <MenuSeparator />
                                  <MenuItem
                                    tone="danger"
                                    icon={<Icon icon={Trash2} size={16} />}
                                    onSelect={() =>
                                      onDeleteCell(tab.id, cell.id)
                                    }
                                  >
                                    Delete cell
                                  </MenuItem>
                                </MenuContent>
                              </Menu>
                            </div>
                          </div>

                          {/* Plain CodeMirror 6 editor */}
                          <CodeMirrorEditor
                            editorId={cell.id}
                            initialDoc={cell.text}
                            stateCache={editorStateCache}
                            ariaLabel={`${kindLabel} cell ${index + 1}`}
                            placeholder={cellPlaceholder}
                            onDocChange={(nextText) =>
                              onCellChange(tab.id, cell.id, nextText)
                            }
                            onFocus={() => onFocusCell(tab.id, cell.id)}
                            registerHandle={onRegisterEditorHandle}
                          />
                        </div>
                      </div>
                    </div>
                  );
                })
              )}

              {/* Scratchpad Quick-Preview Strip (WEB_UI.md §2, DESIGN.md §6) */}
              {showQuickPreview && (
                <section
                  aria-label={`Data files in ${rootName}`}
                  data-testid="quick-preview-strip"
                  className="ml-7 mb-4 rounded-md border border-border-subtle bg-surface-base overflow-hidden"
                >
                  <div className="h-9 flex items-center gap-2 pl-3 pr-2 border-b border-border-subtle">
                    <span className="font-sans text-[11px] font-semibold leading-4 tracking-[0.06em] uppercase text-text-tertiary">
                      Data files in {rootName}
                    </span>
                    <span className="text-[12px] leading-4 text-text-tertiary truncate">
                      · Preview inserts{" "}
                      <code className="font-mono text-[12px]">
                        from &apos;…&apos; | take 100
                      </code>
                    </span>
                    <span className="flex-1" />
                    <Tooltip content="Dismiss" side="top">
                      <IconButton
                        aria-label="Dismiss quick preview"
                        data-testid="dismiss-quick-preview"
                        onClick={() => onDismissQuickPreview(tab.id)}
                      >
                        <Icon icon={X} size={16} />
                      </IconButton>
                    </Tooltip>
                  </div>
                  <div>
                    {workspaceDataFiles.map((file) => {
                      const { extension } = splitFileExtension(
                        file.name,
                        "data",
                      );
                      return (
                        <div
                          key={file.path}
                          data-testid={`quick-preview-row-${file.path}`}
                          className="h-9 grid grid-cols-[16px_minmax(0,1fr)_56px_72px_auto] items-center gap-3 pl-3 pr-2 border-b border-border-subtle last:border-b-0 hover:bg-fill-hover transition-colors duration-100"
                        >
                          <FileIcon
                            kind="data"
                            className="text-text-tertiary"
                          />
                          <Tooltip
                            content={file.path}
                            side="top"
                            align="start"
                          >
                            <span className="min-w-0 truncate font-mono text-[12px] leading-4 text-text-primary">
                              {file.path}
                            </span>
                          </Tooltip>
                          <span className="text-right">
                            {extension && <ExtLabel>{extension}</ExtLabel>}
                          </span>
                          <span className="font-mono text-[12px] leading-4 text-text-tertiary text-right tabular-nums">
                            {formatBytes(file.sizeBytes)}
                          </span>
                          <Button
                            variant="ghost"
                            size="sm"
                            data-testid={`preview-file-${file.path}`}
                            leadingIcon={<Icon icon={Eye} size={12} />}
                            onClick={() => onPreviewDataFile(file)}
                          >
                            Preview
                          </Button>
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}

              {/* Bottom insert divider (always visible) */}
              {tab.cells.length > 0 && (
                <InsertDivider
                  alwaysVisible
                  testIdPrefix="add-cell"
                  onAdd={(kind) => onAddCell(tab.id, kind)}
                />
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
