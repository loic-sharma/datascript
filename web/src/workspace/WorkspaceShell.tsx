import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Banner,
  Button,
  Icon,
  Splitter,
  Toast,
  type ToastVariant,
} from "../components/ui/index.ts";
import {
  isRuntimeError,
  type Runtime,
  type WorkspaceInfo,
} from "../runtime/index.ts";
import { useTheme } from "../theme/index.ts";
import {
  ConfirmDiscardTabDialog,
  NewNotebookDialog,
  SaveScratchpadDialog,
} from "./Dialogs.tsx";
import { FileTreePane } from "./FileTreePane.tsx";
import { InspectorPane } from "./InspectorPane.tsx";
import { NotebookCanvas } from "./NotebookCanvas.tsx";
import { TabBar } from "./TabBar.tsx";
import type { SelectedSource } from "./types.ts";
import { useConflictResolution } from "./useConflictResolution.ts";
import { useGlobalShortcuts } from "./useGlobalShortcuts.ts";
import { useOpenTabs } from "./useOpenTabs.ts";
import { useWorkspaceTree } from "./useWorkspaceTree.ts";

const DEFAULT_LEFT_WIDTH = 256;
const MIN_LEFT_WIDTH = 180;
const MAX_LEFT_WIDTH = 480;

const DEFAULT_RIGHT_WIDTH = 320;
const MIN_RIGHT_WIDTH = 240;
const MAX_RIGHT_WIDTH = 520;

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
  const [connectAttempt, setConnectAttempt] = useState(0);

  // Pane layout state (right pane starts collapsed per WEB_UI.md §4)
  const [leftOpen, setLeftOpen] = useState(true);
  const [rightOpen, setRightOpen] = useState(false);
  const [leftWidth, setLeftWidth] = useState(DEFAULT_LEFT_WIDTH);
  const [rightWidth, setRightWidth] = useState(DEFAULT_RIGHT_WIDTH);
  const [selectedSource, setSelectedSource] = useState<SelectedSource | null>(
    null,
  );

  // Dialogs & toast feedback
  const [newNotebookOpen, setNewNotebookOpen] = useState(false);
  const [saveScratchpadOpen, setSaveScratchpadOpen] = useState(false);
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== undefined) {
        clearTimeout(toastTimerRef.current);
      }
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

  // Domain hooks: workspace tree, open tabs & save queues, 409 conflict resolution
  const tree = useWorkspaceTree({ runtime, showToast });

  const onTabDisposedRef = useRef<(tabId: string) => void>(() => {});
  const handleTabDisposed = useCallback((tabId: string) => {
    onTabDisposedRef.current(tabId);
  }, []);

  const tabsState = useOpenTabs({
    runtime,
    showToast,
    expandAndRefreshParentChain: tree.expandAndRefreshParentChain,
    onTabDisposed: handleTabDisposed,
  });

  const conflict = useConflictResolution({
    runtime,
    tabsRef: tabsState.tabsRef,
    updateTabs: tabsState.updateTabs,
    saveQueues: tabsState.saveQueues,
    editorStateCacheRef: tabsState.editorStateCacheRef,
    showToast,
  });
  onTabDisposedRef.current = conflict.clearTabConflictBusy;

  // Initial workspace connection
  const { scanWorkspaceTree, scanFoldersForPicker, treeScanTruncated } = tree;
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
          void scanWorkspaceTree();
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

  // Theme toggle (persists via `runtime.updatePrefs`)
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

  // Dialog openers (trigger deeper folder discovery on demand when truncated)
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

  // Global keyboard shortcuts (Cmd/Ctrl+B, Cmd/Ctrl+Shift+B, Cmd/Ctrl+S)
  useGlobalShortcuts({
    isReady: connection.status === "ready",
    isModalOpen:
      newNotebookOpen ||
      saveScratchpadOpen ||
      tabsState.pendingDiscardTab !== null,
    onToggleLeftPane: () => setLeftOpen((v) => !v),
    onToggleRightPane: () => setRightOpen((v) => !v),
    onSave: () => {
      tabsState.handleSaveActiveTab({
        canSaveScratchpad:
          connection.status === "ready" &&
          connection.info.capabilities.workspaceFiles,
        onOpenSaveScratchpad: openSaveScratchpadDialog,
      });
    },
  });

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
  const { activeTab } = tabsState;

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
            entriesByDir={tree.entriesByDir}
            loadingDirs={tree.loadingDirs}
            expandedDirs={tree.expandedDirs}
            showHidden={tree.showHidden}
            workspaceFilesEnabled={info.capabilities.workspaceFiles}
            treeScanTruncated={tree.treeScanTruncated}
            treeError={tree.treeError}
            activeFilePath={activeTab.path}
            selectedSource={selectedSource}
            hostTables={info.hostTables}
            onToggleDir={tree.handleToggleDir}
            onCollapseAll={tree.handleCollapseAll}
            onToggleHidden={tree.handleToggleHidden}
            onNewNotebook={openNewNotebookDialog}
            onRetryLoad={() => void tree.scanWorkspaceTree()}
            onOpenFile={tabsState.handleOpenFile}
            onSelectSource={setSelectedSource}
            onInsertDataFile={tabsState.handleInsertDataFile}
            onInsertHostTable={tabsState.handleInsertHostTable}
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
          tabs={tabsState.tabs}
          activeTabId={activeTab.id}
          leftOpen={leftOpen}
          rightOpen={rightOpen}
          resolvedTheme={resolvedTheme}
          onSelectTab={tabsState.handleSelectTab}
          onCloseTab={(id) => void tabsState.handleCloseTab(id)}
          onNewScratchpad={tabsState.handleNewScratchpad}
          onSaveScratchpad={openSaveScratchpadDialog}
          onToggleLeft={() => setLeftOpen((v) => !v)}
          onToggleRight={() => setRightOpen((v) => !v)}
          onToggleTheme={handleToggleTheme}
        />

        <NotebookCanvas
          tab={activeTab}
          rootName={info.rootName}
          workspaceDataFiles={tree.workspaceDataFiles}
          editorStateCache={tabsState.editorStateCacheRef.current}
          scrollTopCache={tabsState.scrollTopCacheRef.current}
          scrollContainerRef={tabsState.canvasScrollRef}
          resolvingConflict={
            conflict.resolvingConflictByTab[activeTab.id] ?? null
          }
          onRegisterEditorHandle={tabsState.handleRegisterEditorHandle}
          onCellChange={tabsState.handleCellChange}
          onScriptChange={tabsState.handleScriptChange}
          onFocusCell={tabsState.handleFocusCell}
          onAddCell={tabsState.handleAddCell}
          onDeleteCell={tabsState.handleDeleteCell}
          onPreviewDataFile={tabsState.handlePreviewDataFile}
          onDismissQuickPreview={tabsState.handleDismissQuickPreview}
          onReloadFromDisk={(id) => void conflict.handleReloadFromDisk(id)}
          onOverwriteDisk={(id) => void conflict.handleOverwriteDisk(id)}
          onRetrySave={(id) => void conflict.handleRetrySave(id)}
          onRetryLoad={tabsState.handleRetryLoad}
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
            onInsertSelectedSource={tabsState.handleInsertSelectedSource}
          />
        </>
      )}

      {/* Dialogs */}
      <NewNotebookDialog
        open={newNotebookOpen}
        onOpenChange={setNewNotebookOpen}
        folders={tree.workspaceFolders}
        foldersTruncated={tree.treeScanTruncated}
        onCreate={tabsState.handleCreateNotebook}
      />

      <SaveScratchpadDialog
        open={saveScratchpadOpen}
        onOpenChange={setSaveScratchpadOpen}
        folders={tree.workspaceFolders}
        foldersTruncated={tree.treeScanTruncated}
        cells={activeTab.cells}
        onSave={tabsState.handleSaveScratchpad}
      />

      <ConfirmDiscardTabDialog
        tabTitle={tabsState.pendingDiscardTab?.title ?? null}
        reason={tabsState.pendingDiscardTab?.reason ?? "conflict"}
        onCancel={tabsState.cancelDiscardTab}
        onConfirmDiscard={tabsState.confirmDiscardTab}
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
