import {
  ArrowDown,
  ArrowLeftRight,
  ArrowUp,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsDownUp,
  Clipboard,
  Copy,
  Eye,
  FileCode,
  FilePlus,
  Folder,
  FolderPlus,
  Keyboard,
  ListEnd,
  ListTree,
  Moon,
  PanelLeft,
  PanelRight,
  Pencil,
  Pin,
  PinOff,
  Play,
  Plus,
  Save,
  Scissors,
  Search,
  Sparkles,
  Square,
  StepForward,
  Sun,
  Terminal,
  Trash2,
  Undo2,
  Variable,
  X,
} from "lucide-react";
import type { ResolvedTheme } from "../theme/index.ts";
import type { PaletteCommand } from "./CommandPaletteModal.tsx";
import { escapeKeyDisplay, formatShortcutKeys } from "./platform.ts";
import {
  isNonDataScriptTab,
  type EditableCell,
  type OpenTab,
} from "./types.ts";

export interface BuildWorkspaceCommandsInput {
  readonly activeTab: OpenTab;
  readonly tabs: readonly OpenTab[];
  readonly activeCell: EditableCell | null;
  readonly activeCellIndex: number;
  /** True when the active DataScript cell currently renders a collapsible results panel (`showResultsPanel`). */
  readonly activeCellHasCollapsibleOutput: boolean;
  /** True when the active DataScript cell has any clearable output (including `let`-only validation status). */
  readonly activeCellHasClearableOutput: boolean;
  readonly activeCellOutputCollapsed: boolean;
  readonly isActiveTabRunning: boolean;
  readonly workspaceFilesEnabled: boolean;
  readonly fileManagementEnabled: boolean;
  readonly outputCacheEnabled: boolean;
  readonly hasManageableEntries: boolean;
  readonly showHidden: boolean;
  readonly hasExpandedDirs: boolean;
  readonly canCloseOtherTabs: boolean;
  readonly canCloseUnpinnedTabs: boolean;
  readonly hasCellClipboard: boolean;
  readonly canUndoCellStructure: boolean;
  readonly resolvedTheme: ResolvedTheme;
  readonly leftOpen: boolean;
  readonly rightOpen: boolean;
  readonly onOpenQuickOpen: () => void;
  readonly onNewNotebook: () => void;
  readonly onNewScratchpad: () => void;
  readonly onNewFolder: () => void;
  readonly onRenameActiveFile: () => void;
  readonly onDeleteActiveFile: () => void;
  readonly onSave: () => void;
  readonly onToggleHidden: () => void;
  readonly onCollapseAllFolders: () => void;
  readonly onCloseActiveTab: () => void;
  readonly onTogglePinActiveTab: () => void;
  readonly onCloseOtherTabs: () => void;
  readonly onCloseUnpinnedTabs: () => void;
  readonly onSelectNextTab: () => void;
  readonly onSelectPrevTab: () => void;
  readonly onRunActiveCellOrScript: () => void;
  readonly onRunCellAndAdvance: () => void;
  readonly onRunStatementAtCursor: () => void;
  readonly onRunCellAndBelow: () => void;
  readonly onRunAll: () => void;
  readonly onCancelRun: () => void;
  readonly onClearOutputCache: () => void;
  readonly onToggleCollapseOutput: () => void;
  readonly onClearCellOutput: () => void;
  readonly onInsertDataScriptAbove: () => void;
  readonly onInsertDataScriptBelow: () => void;
  readonly onInsertMarkdownAbove: () => void;
  readonly onInsertMarkdownBelow: () => void;
  readonly onMoveCellUp: () => void;
  readonly onMoveCellDown: () => void;
  readonly onConvertToMarkdown: () => void;
  readonly onConvertToDataScript: () => void;
  readonly onCutCell: () => void;
  readonly onCopyCell: () => void;
  readonly onPasteCell: () => void;
  readonly onDeleteCell: () => void;
  readonly onUndoCellStructure: () => void;
  readonly onEnterCommandMode: () => void;
  readonly onEnterEditMode: () => void;
  readonly onToggleLeftPane: () => void;
  readonly onToggleRightPane: () => void;
  readonly onFocusFileExplorer?: () => void;
  readonly onShowInspectorProfile: () => void;
  readonly onShowInspectorOutline: () => void;
  readonly onShowInspectorScope: () => void;
  readonly onToggleTheme: () => void;
  readonly onOpenShortcutsSheet: () => void;
}

/**
 * Builds the complete list of Command Palette actions for the current workspace state
 * (`WEB_UI.md §5`, M4-05). Every workspace, file management (M4-16), tab (M4-02/M4-17),
 * execution (M4-09), cell Command Mode (M4-15/M4-05), view (M4-04/M4-17), and help action
 * is reachable here.
 */
export function buildWorkspaceCommands(
  input: BuildWorkspaceCommandsInput,
): PaletteCommand[] {
  const { activeTab, tabs, activeCell, activeCellIndex } = input;
  const isNotebookLike =
    activeTab.kind === "notebook" || activeTab.kind === "scratchpad";
  const isNonDsTab = isNonDataScriptTab(activeTab);
  const isDataTab = activeTab.kind === "data";
  const docReady =
    !activeTab.loading &&
    activeTab.loadError === null &&
    !activeTab.largeFileGate;
  const isSavedFile = activeTab.path !== null;
  const isManageableActiveKind =
    activeTab.kind === "notebook" || activeTab.kind === "script";
  const canManageActiveFile =
    input.workspaceFilesEnabled &&
    input.fileManagementEnabled &&
    isSavedFile &&
    isManageableActiveKind;
  const canManageAny =
    input.workspaceFilesEnabled &&
    input.fileManagementEnabled &&
    input.hasManageableEntries;
  const hasActiveCell = isNotebookLike && docReady && activeCell !== null;
  const isActiveDataScriptCell =
    hasActiveCell && activeCell.kind === "datascript";

  const mod = (key: string, opts?: { shift?: boolean; alt?: boolean }) =>
    formatShortcutKeys(key, { mod: true, ...opts });
  const shift = (key: string) => formatShortcutKeys(key, { shift: true });
  const alt = (key: string) => formatShortcutKeys(key, { alt: true });

  return [
    // Files & Workspace
    {
      id: "file.quick-open",
      category: "File",
      label: "Quick Open File or Table…",
      keywords: ["open", "find", "search", "goto", "file", "table"],
      icon: Search,
      shortcut: mod("P"),
      switchesOverlay: true,
      managesFocus: true,
      run: input.onOpenQuickOpen,
    },
    {
      id: "file.new-notebook",
      category: "File",
      label: "New Notebook…",
      keywords: ["create", "dsnb", "file"],
      icon: FilePlus,
      disabled: !input.workspaceFilesEnabled,
      managesFocus: true,
      run: input.onNewNotebook,
    },
    {
      id: "file.new-scratchpad",
      category: "File",
      label: "New Scratchpad",
      keywords: ["create", "unsaved", "tab", "notebook"],
      icon: Plus,
      shortcut: alt("N"),
      managesFocus: true,
      run: input.onNewScratchpad,
    },
    {
      id: "file.new-folder",
      category: "File",
      label: "New Folder…",
      keywords: ["create", "directory", "mkdir"],
      icon: FolderPlus,
      disabled: !input.workspaceFilesEnabled || !input.fileManagementEnabled,
      managesFocus: true,
      run: input.onNewFolder,
    },
    {
      id: "file.rename-active",
      category: "File",
      label: `Rename ${activeTab.title}…`,
      keywords: ["rename", "move", "file"],
      icon: Pencil,
      disabled: !canManageActiveFile,
      managesFocus: true,
      run: input.onRenameActiveFile,
    },
    {
      id: "file.rename-any",
      category: "File",
      label: "Rename File or Folder…",
      keywords: ["rename", "move", "directory", "folder", "file"],
      icon: Pencil,
      disabled: !canManageAny,
      opensEntryPicker: "rename",
      run: () => {},
    },
    {
      id: "file.delete-active",
      category: "File",
      label: `Delete ${activeTab.title}…`,
      keywords: ["delete", "remove", "file"],
      icon: Trash2,
      tone: "danger",
      disabled: !canManageActiveFile,
      managesFocus: true,
      run: input.onDeleteActiveFile,
    },
    {
      id: "file.delete-any",
      category: "File",
      label: "Delete File or Folder…",
      keywords: ["delete", "remove", "directory", "folder", "file"],
      icon: Trash2,
      tone: "danger",
      disabled: !canManageAny,
      opensEntryPicker: "delete",
      run: () => {},
    },
    {
      id: "file.save",
      category: "File",
      label:
        activeTab.kind === "scratchpad" && activeTab.path === null
          ? "Save Scratchpad…"
          : "Save Now",
      keywords: ["save", "flush", "write"],
      icon: Save,
      shortcut: mod("S"),
      disabled:
        !docReady ||
        Boolean(activeTab.readOnly) ||
        isDataTab ||
        (activeTab.path === null && !input.workspaceFilesEnabled),
      managesFocus: activeTab.kind === "scratchpad" && activeTab.path === null,
      run: input.onSave,
    },
    {
      id: "file.toggle-hidden",
      category: "File",
      label: input.showHidden ? "Hide Hidden Files" : "Show Hidden Files",
      keywords: ["dotfiles", "hidden", "explorer", "tree"],
      icon: Eye,
      disabled: !input.workspaceFilesEnabled,
      run: input.onToggleHidden,
    },
    {
      id: "file.collapse-all",
      category: "File",
      label: "Collapse All Folders",
      keywords: ["tree", "explorer", "folders"],
      icon: ChevronsDownUp,
      disabled: !input.workspaceFilesEnabled || !input.hasExpandedDirs,
      run: input.onCollapseAllFolders,
    },

    // Tabs (M4-02, M4-17)
    {
      id: "tab.close-active",
      category: "Tab",
      label: "Close Active Tab",
      keywords: ["close", "tab"],
      icon: X,
      shortcut: alt("W"),
      disabled: Boolean(activeTab.pinned),
      run: input.onCloseActiveTab,
    },
    {
      id: "tab.toggle-pin",
      category: "Tab",
      label: activeTab.pinned ? "Unpin Active Tab" : "Pin Active Tab",
      keywords: ["pin", "unpin", "tab"],
      icon: activeTab.pinned ? PinOff : Pin,
      run: input.onTogglePinActiveTab,
    },
    {
      id: "tab.close-others",
      category: "Tab",
      label: "Close Other Tabs",
      keywords: ["close", "tabs"],
      icon: X,
      disabled: !input.canCloseOtherTabs,
      run: input.onCloseOtherTabs,
    },
    {
      id: "tab.close-unpinned",
      category: "Tab",
      label: "Close Unpinned Tabs",
      keywords: ["close", "tabs", "unpinned"],
      icon: X,
      disabled: !input.canCloseUnpinnedTabs,
      run: input.onCloseUnpinnedTabs,
    },
    {
      id: "tab.next",
      category: "Tab",
      label: "Switch to Next Tab",
      keywords: ["tab", "next", "cycle"],
      icon: ChevronRight,
      disabled: tabs.length < 2,
      run: input.onSelectNextTab,
    },
    {
      id: "tab.prev",
      category: "Tab",
      label: "Switch to Previous Tab",
      keywords: ["tab", "previous", "prev", "cycle"],
      icon: ChevronLeft,
      disabled: tabs.length < 2,
      run: input.onSelectPrevTab,
    },

    // Run & Execution
    {
      id: "run.cell-or-script",
      category: "Run",
      label:
        activeTab.kind === "script"
          ? "Run Script"
          : activeTab.kind === "data"
            ? "Run Query"
            : activeCell?.kind === "markdown"
              ? "Render Markdown Cell"
              : "Run Cell",
      keywords: ["execute", "query", "play"],
      icon: Play,
      shortcut: mod("↵"),
      disabled: !docReady || isNonDsTab || (isNotebookLike && !hasActiveCell),
      run: input.onRunActiveCellOrScript,
    },
    {
      id: "run.cell-and-advance",
      category: "Run",
      label: "Run Cell & Advance",
      keywords: ["execute", "next"],
      icon: Play,
      shortcut: shift("↵"),
      disabled: !hasActiveCell,
      managesFocus: true,
      run: input.onRunCellAndAdvance,
    },
    {
      id: "run.statement-at-cursor",
      category: "Run",
      label: "Run Statement at Cursor",
      keywords: ["execute", "query", "statement", "cursor"],
      icon: StepForward,
      shortcut: mod("↵", { alt: true }),
      disabled:
        !docReady || isNonDsTab || (isNotebookLike && !isActiveDataScriptCell),
      run: input.onRunStatementAtCursor,
    },
    {
      id: "run.cell-and-below",
      category: "Run",
      label: "Run Cell & Below",
      keywords: ["execute", "below", "cells"],
      icon: ListEnd,
      disabled: !isActiveDataScriptCell,
      run: input.onRunCellAndBelow,
    },
    {
      id: "run.all",
      category: "Run",
      label:
        activeTab.kind === "script"
          ? "Run Entire Script"
          : activeTab.kind === "data"
            ? "Run Entire Query"
            : "Run All Cells",
      keywords: ["execute", "all", "notebook"],
      icon: Play,
      shortcut: mod("↵", { shift: true }),
      disabled: !docReady || isNonDsTab,
      run: input.onRunAll,
    },
    {
      id: "run.cancel",
      category: "Run",
      label: "Stop Running Query",
      keywords: ["cancel", "abort", "stop"],
      icon: Square,
      shortcut: mod("."),
      disabled: !input.isActiveTabRunning,
      run: input.onCancelRun,
    },
    {
      id: "run.clear-output-cache",
      category: "Run",
      label: "Clear Local Output Cache",
      keywords: ["cache", "output", "clear", "local", "stale", "results", "reset"],
      icon: Trash2,
      disabled: !input.outputCacheEnabled,
      run: input.onClearOutputCache,
    },
    {
      id: "cell.toggle-collapse-output",
      category: "Cell",
      label: input.activeCellOutputCollapsed
        ? "Expand Cell Output"
        : "Collapse Cell Output",
      keywords: ["output", "fold", "hide", "show", "toggle"],
      icon: input.activeCellOutputCollapsed ? ChevronRight : ChevronDown,
      shortcut: ["o"],
      disabled: !isActiveDataScriptCell || !input.activeCellHasCollapsibleOutput,
      run: input.onToggleCollapseOutput,
    },
    {
      id: "cell.clear-output",
      category: "Cell",
      label: "Clear Cell Output",
      keywords: ["output", "clear", "reset"],
      icon: X,
      disabled: !isActiveDataScriptCell || !input.activeCellHasClearableOutput,
      run: input.onClearCellOutput,
    },

    // Cell structure & Command Mode
    {
      id: "cell.insert-ds-above",
      category: "Cell",
      label: "Insert DataScript Cell Above",
      keywords: ["add", "new", "cell", "above", "code"],
      icon: Plus,
      shortcut: ["a"],
      disabled: !isNotebookLike || !docReady,
      managesFocus: true,
      run: input.onInsertDataScriptAbove,
    },
    {
      id: "cell.insert-ds-below",
      category: "Cell",
      label: "Insert DataScript Cell Below",
      keywords: ["add", "new", "cell", "below", "code"],
      icon: Plus,
      shortcut: ["b"],
      disabled: !isNotebookLike || !docReady,
      managesFocus: true,
      run: input.onInsertDataScriptBelow,
    },
    {
      id: "cell.insert-md-above",
      category: "Cell",
      label: "Insert Markdown Cell Above",
      keywords: ["add", "new", "cell", "above", "prose", "notes"],
      icon: Plus,
      disabled: !isNotebookLike || !docReady,
      managesFocus: true,
      run: input.onInsertMarkdownAbove,
    },
    {
      id: "cell.insert-md-below",
      category: "Cell",
      label: "Insert Markdown Cell Below",
      keywords: ["add", "new", "cell", "below", "prose", "notes"],
      icon: Plus,
      disabled: !isNotebookLike || !docReady,
      managesFocus: true,
      run: input.onInsertMarkdownBelow,
    },
    {
      id: "cell.move-up",
      category: "Cell",
      label: "Move Cell Up",
      keywords: ["reorder", "up"],
      icon: ArrowUp,
      shortcut: shift("↑"),
      disabled: !hasActiveCell || activeCellIndex <= 0,
      managesFocus: true,
      run: input.onMoveCellUp,
    },
    {
      id: "cell.move-down",
      category: "Cell",
      label: "Move Cell Down",
      keywords: ["reorder", "down"],
      icon: ArrowDown,
      shortcut: shift("↓"),
      disabled:
        !hasActiveCell || activeCellIndex >= activeTab.cells.length - 1,
      managesFocus: true,
      run: input.onMoveCellDown,
    },
    {
      id: "cell.convert-markdown",
      category: "Cell",
      label: "Convert Cell to Markdown",
      keywords: ["switch", "kind", "prose"],
      icon: ArrowLeftRight,
      shortcut: ["m"],
      disabled: !hasActiveCell || activeCell.kind === "markdown",
      managesFocus: true,
      run: input.onConvertToMarkdown,
    },
    {
      id: "cell.convert-datascript",
      category: "Cell",
      label: "Convert Cell to DataScript",
      keywords: ["switch", "kind", "code", "query"],
      icon: FileCode,
      shortcut: ["y"],
      disabled: !hasActiveCell || activeCell.kind === "datascript",
      managesFocus: true,
      run: input.onConvertToDataScript,
    },
    {
      id: "cell.cut",
      category: "Cell",
      label: "Cut Cell",
      keywords: ["clipboard", "cut"],
      icon: Scissors,
      shortcut: ["x"],
      disabled: !hasActiveCell,
      managesFocus: true,
      run: input.onCutCell,
    },
    {
      id: "cell.copy",
      category: "Cell",
      label: "Copy Cell",
      keywords: ["clipboard", "copy", "duplicate"],
      icon: Copy,
      shortcut: ["c"],
      disabled: !hasActiveCell,
      run: input.onCopyCell,
    },
    {
      id: "cell.paste",
      category: "Cell",
      label: "Paste Cell Below",
      keywords: ["clipboard", "paste"],
      icon: Clipboard,
      shortcut: ["v"],
      disabled: !isNotebookLike || !docReady || !input.hasCellClipboard,
      managesFocus: true,
      run: input.onPasteCell,
    },
    {
      id: "cell.delete",
      category: "Cell",
      label: "Delete Cell",
      keywords: ["remove", "cell"],
      icon: Trash2,
      tone: "danger",
      shortcut: ["d", "d"],
      disabled: !hasActiveCell,
      managesFocus: true,
      run: input.onDeleteCell,
    },
    {
      id: "cell.undo-structure",
      category: "Cell",
      label: "Undo Cell Structure Change",
      keywords: ["undo", "restore", "delete", "move", "convert"],
      icon: Undo2,
      shortcut: ["z"],
      disabled: !isNotebookLike || !input.canUndoCellStructure,
      managesFocus: true,
      run: input.onUndoCellStructure,
    },
    {
      id: "cell.command-mode",
      category: "Cell",
      label: "Enter Cell Command Mode",
      keywords: ["command", "mode", "escape", "frame"],
      icon: Terminal,
      shortcut: [escapeKeyDisplay()],
      disabled: !hasActiveCell,
      managesFocus: true,
      run: input.onEnterCommandMode,
    },
    {
      id: "cell.edit-mode",
      category: "Cell",
      label: "Enter Cell Edit Mode",
      keywords: ["edit", "editor", "focus"],
      icon: Pencil,
      shortcut: ["↵"],
      disabled: !hasActiveCell,
      managesFocus: true,
      run: input.onEnterEditMode,
    },

    // View & Layout
    {
      id: "view.focus-file-explorer",
      category: "View",
      label: "Focus File Explorer",
      keywords: ["files", "sidebar", "explorer", "tree", "focus", "navigate"],
      icon: Folder,
      shortcut: mod("E", { shift: true }),
      disabled: !input.onFocusFileExplorer,
      managesFocus: true,
      run: () => input.onFocusFileExplorer?.(),
    },
    {
      id: "view.toggle-left",
      category: "View",
      label: input.leftOpen ? "Hide Files Sidebar" : "Show Files Sidebar",
      keywords: ["toggle", "sidebar", "explorer", "files", "left"],
      icon: PanelLeft,
      shortcut: mod("B"),
      run: input.onToggleLeftPane,
    },
    {
      id: "view.toggle-right",
      category: "View",
      label: input.rightOpen
        ? "Hide Inspector Sidebar"
        : "Show Inspector Sidebar",
      keywords: ["toggle", "sidebar", "inspector", "profiler", "right"],
      icon: PanelRight,
      shortcut: mod("B", { shift: true }),
      run: input.onToggleRightPane,
    },
    {
      id: "view.inspector-profile",
      category: "View",
      label: "Show Inspector: Profile & Schema",
      keywords: ["inspector", "profiler", "schema", "columns"],
      icon: Sparkles,
      run: input.onShowInspectorProfile,
    },
    {
      id: "view.inspector-outline",
      category: "View",
      label: "Show Inspector: Outline",
      keywords: ["outline", "headings", "toc", "jump"],
      icon: ListTree,
      run: input.onShowInspectorOutline,
    },
    {
      id: "view.inspector-scope",
      category: "View",
      label: "Show Inspector: Scope (lets)",
      keywords: ["scope", "lets", "bindings", "variables"],
      icon: Variable,
      run: input.onShowInspectorScope,
    },
    {
      id: "view.toggle-theme",
      category: "View",
      label:
        input.resolvedTheme === "dark"
          ? "Switch to Light Theme"
          : "Switch to Dark Theme",
      keywords: ["theme", "dark", "light", "appearance", "color"],
      icon: input.resolvedTheme === "dark" ? Sun : Moon,
      run: input.onToggleTheme,
    },

    // Help
    {
      id: "help.shortcuts",
      category: "Help",
      label: "Keyboard Shortcuts",
      keywords: ["cheatsheet", "cheat", "keys", "keybindings", "help"],
      icon: Keyboard,
      shortcut: ["?"],
      switchesOverlay: true,
      managesFocus: true,
      run: input.onOpenShortcutsSheet,
    },
  ];
}
