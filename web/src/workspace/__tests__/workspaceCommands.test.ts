import { ChevronLeft } from "lucide-react";
import { describe, expect, it, vi } from "vitest";
import type { CellRunOutput } from "../../components/results/index.ts";
import { hasCollapsibleCellOutput } from "../NotebookCanvas.tsx";
import { createScratchpadTab } from "../tabHelpers.ts";
import type { OpenTab } from "../types.ts";
import {
  buildWorkspaceCommands,
  type BuildWorkspaceCommandsInput,
} from "../workspaceCommands.ts";

function makeInput(
  overrides: Partial<BuildWorkspaceCommandsInput> = {},
): BuildWorkspaceCommandsInput {
  const scratch = createScratchpadTab();
  const savedTab: OpenTab = {
    ...scratch,
    id: "tab-saved",
    kind: "notebook",
    path: "notebooks/sales.dsnb",
    title: "sales.dsnb",
  };
  return {
    activeTab: savedTab,
    tabs: [savedTab],
    activeCell: savedTab.cells[0]!,
    activeCellIndex: 0,
    activeCellHasCollapsibleOutput: true,
    activeCellHasClearableOutput: true,
    activeCellOutputCollapsed: false,
    isActiveTabRunning: false,
    workspaceFilesEnabled: true,
    fileManagementEnabled: true,
    outputCacheEnabled: true,
    hasManageableEntries: true,
    showHidden: false,
    hasExpandedDirs: true,
    canCloseOtherTabs: false,
    canCloseUnpinnedTabs: true,
    hasCellClipboard: true,
    canUndoCellStructure: true,
    resolvedTheme: "dark",
    leftOpen: true,
    rightOpen: false,
    onOpenQuickOpen: vi.fn(),
    onNewNotebook: vi.fn(),
    onNewScratchpad: vi.fn(),
    onNewFolder: vi.fn(),
    onRenameActiveFile: vi.fn(),
    onDeleteActiveFile: vi.fn(),
    onSave: vi.fn(),
    onToggleHidden: vi.fn(),
    onCollapseAllFolders: vi.fn(),
    onCloseActiveTab: vi.fn(),
    onTogglePinActiveTab: vi.fn(),
    onCloseOtherTabs: vi.fn(),
    onCloseUnpinnedTabs: vi.fn(),
    onSelectNextTab: vi.fn(),
    onSelectPrevTab: vi.fn(),
    onRunActiveCellOrScript: vi.fn(),
    onRunCellAndAdvance: vi.fn(),
    onRunStatementAtCursor: vi.fn(),
    onRunCellAndBelow: vi.fn(),
    onRunAll: vi.fn(),
    onCancelRun: vi.fn(),
    onClearOutputCache: vi.fn(),
    onToggleCollapseOutput: vi.fn(),
    onClearCellOutput: vi.fn(),
    onInsertDataScriptAbove: vi.fn(),
    onInsertDataScriptBelow: vi.fn(),
    onInsertMarkdownAbove: vi.fn(),
    onInsertMarkdownBelow: vi.fn(),
    onMoveCellUp: vi.fn(),
    onMoveCellDown: vi.fn(),
    onConvertToMarkdown: vi.fn(),
    onConvertToDataScript: vi.fn(),
    onCutCell: vi.fn(),
    onCopyCell: vi.fn(),
    onPasteCell: vi.fn(),
    onDeleteCell: vi.fn(),
    onUndoCellStructure: vi.fn(),
    onEnterCommandMode: vi.fn(),
    onEnterEditMode: vi.fn(),
    onToggleLeftPane: vi.fn(),
    onToggleRightPane: vi.fn(),
    onShowInspectorProfile: vi.fn(),
    onShowInspectorOutline: vi.fn(),
    onShowInspectorScope: vi.fn(),
    onToggleTheme: vi.fn(),
    onOpenShortcutsSheet: vi.fn(),
    ...overrides,
  };
}

describe("buildWorkspaceCommands", () => {
  it("exposes M4-16 file management, M4-02 close tab, M4-17 pin tab, Quick Open, Command Mode, and help actions", () => {
    const cmds = buildWorkspaceCommands(makeInput());
    const byId = new Map(cmds.map((c) => [c.id, c]));

    // M4-16 file management
    expect(byId.get("file.new-folder")?.disabled).toBeFalsy();
    expect(byId.get("file.rename-active")?.disabled).toBeFalsy();
    expect(byId.get("file.rename-any")?.opensEntryPicker).toBe("rename");
    expect(byId.get("file.delete-active")?.disabled).toBeFalsy();
    expect(byId.get("file.delete-any")?.opensEntryPicker).toBe("delete");

    // M4-02 & M4-17 tabs
    expect(byId.get("tab.close-active")?.disabled).toBeFalsy();
    expect(byId.get("tab.toggle-pin")?.label).toBe("Pin Active Tab");

    // Quick Open, Shortcuts, Inspector, Cell Command Mode
    expect(byId.has("file.quick-open")).toBe(true);
    expect(byId.has("help.shortcuts")).toBe(true);
    expect(byId.has("view.toggle-right")).toBe(true);
    expect(byId.has("cell.toggle-collapse-output")).toBe(true);
    expect(byId.has("cell.undo-structure")).toBe(true);
    expect(byId.has("cell.cut")).toBe(true);
    expect(byId.has("cell.copy")).toBe(true);
    expect(byId.has("cell.paste")).toBe(true);
  });

  it("disables Close Active Tab when active tab is pinned and switches label to Unpin", () => {
    const base = makeInput();
    const pinnedTab = { ...base.activeTab, pinned: true };
    const cmds = buildWorkspaceCommands({
      ...base,
      activeTab: pinnedTab,
      tabs: [pinnedTab],
    });
    const byId = new Map(cmds.map((c) => [c.id, c]));

    expect(byId.get("tab.close-active")?.disabled).toBe(true);
    expect(byId.get("tab.toggle-pin")?.label).toBe("Unpin Active Tab");
  });

  it("disables active-file Rename/Delete on unsaved Scratchpads while keeping picker actions enabled", () => {
    const scratch = createScratchpadTab();
    const cmds = buildWorkspaceCommands(
      makeInput({
        activeTab: scratch,
        tabs: [scratch],
        activeCell: scratch.cells[0]!,
      }),
    );
    const byId = new Map(cmds.map((c) => [c.id, c]));

    expect(byId.get("file.rename-active")?.disabled).toBe(true);
    expect(byId.get("file.delete-active")?.disabled).toBe(true);
    expect(byId.get("file.rename-any")?.disabled).toBeFalsy();
    expect(byId.get("file.delete-any")?.disabled).toBeFalsy();
  });

  it("uses ChevronLeft for Previous Tab and disables Save while loading or errored", () => {
    const base = makeInput();
    const loadingTab: OpenTab = { ...base.activeTab, loading: true };
    const erroredTab: OpenTab = {
      ...base.activeTab,
      loadError: "Permission denied",
    };

    const cmdsDefault = buildWorkspaceCommands(base);
    expect(cmdsDefault.find((c) => c.id === "tab.prev")?.icon).toBe(
      ChevronLeft,
    );
    expect(cmdsDefault.find((c) => c.id === "file.save")?.disabled).toBe(false);

    const cmdsLoading = buildWorkspaceCommands({
      ...base,
      activeTab: loadingTab,
      tabs: [loadingTab],
    });
    expect(cmdsLoading.find((c) => c.id === "file.save")?.disabled).toBe(true);

    const cmdsErrored = buildWorkspaceCommands({
      ...base,
      activeTab: erroredTab,
      tabs: [erroredTab],
    });
    expect(cmdsErrored.find((c) => c.id === "file.save")?.disabled).toBe(true);
  });

  it("disables Collapse Output on let-only validated cells while keeping Clear Output enabled", () => {
    const cmds = buildWorkspaceCommands(
      makeInput({
        activeCellHasCollapsibleOutput: false,
        activeCellHasClearableOutput: true,
      }),
    );
    const byId = new Map(cmds.map((c) => [c.id, c]));
    expect(byId.get("cell.toggle-collapse-output")?.disabled).toBe(true);
    expect(byId.get("cell.clear-output")?.disabled).toBe(false);
  });

  it("disables Run, cell, and active-file Rename/Delete commands for plain text tabs, and disables Save for read-only text tabs", () => {
    const base = makeInput();
    const writableTextTab: OpenTab = {
      ...base.activeTab,
      id: "tab-text",
      kind: "text",
      path: "notes.txt",
      title: "notes.txt",
      cells: [],
      scriptText: "hello",
      readOnly: false,
    };
    const writableCmds = new Map(
      buildWorkspaceCommands({
        ...base,
        activeTab: writableTextTab,
        tabs: [writableTextTab],
        activeCell: null,
        activeCellIndex: -1,
      }).map((c) => [c.id, c]),
    );

    expect(writableCmds.get("file.save")?.disabled).toBeFalsy();
    expect(writableCmds.get("file.rename-active")?.disabled).toBe(true);
    expect(writableCmds.get("file.delete-active")?.disabled).toBe(true);
    expect(writableCmds.get("run.cell-or-script")?.disabled).toBe(true);
    expect(writableCmds.get("run.statement-at-cursor")?.disabled).toBe(true);
    expect(writableCmds.get("run.all")?.disabled).toBe(true);
    expect(writableCmds.get("cell.insert-ds-below")?.disabled).toBe(true);

    const readOnlyTextTab: OpenTab = {
      ...writableTextTab,
      path: ".env",
      title: ".env",
      readOnly: true,
    };
    const readOnlyCmds = new Map(
      buildWorkspaceCommands({
        ...base,
        activeTab: readOnlyTextTab,
        tabs: [readOnlyTextTab],
        activeCell: null,
        activeCellIndex: -1,
      }).map((c) => [c.id, c]),
    );

    expect(readOnlyCmds.get("file.save")?.disabled).toBe(true);
    expect(readOnlyCmds.get("run.all")?.disabled).toBe(true);
  });

  it("enables Run commands and disables Save, cell, and Rename/Delete commands for temporary data file tabs (M4-28)", () => {
    const base = makeInput();
    const dataTab: OpenTab = {
      ...base.activeTab,
      id: "tab-data",
      kind: "data",
      path: null,
      sourceEntry: {
        name: "orders.csv",
        path: "data/orders.csv",
        kind: "data",
        isHidden: false,
      },
      title: "orders.csv",
      cells: [],
      scriptText: "from 'data/orders.csv'",
    };
    const cmds = new Map(
      buildWorkspaceCommands({
        ...base,
        activeTab: dataTab,
        tabs: [dataTab],
        activeCell: null,
        activeCellIndex: -1,
      }).map((c) => [c.id, c]),
    );

    expect(cmds.get("file.save")?.label).toBe("Save Now");
    expect(cmds.get("file.save")?.disabled).toBe(true);
    expect(cmds.get("file.rename-active")?.disabled).toBe(true);
    expect(cmds.get("file.delete-active")?.disabled).toBe(true);
    expect(cmds.get("run.cell-or-script")?.label).toBe("Run Query");
    expect(cmds.get("run.cell-or-script")?.disabled).toBeFalsy();
    expect(cmds.get("run.statement-at-cursor")?.disabled).toBeFalsy();
    expect(cmds.get("run.all")?.label).toBe("Run Entire Query");
    expect(cmds.get("run.all")?.disabled).toBeFalsy();
    expect(cmds.get("run.cell-and-advance")?.disabled).toBe(true);
    expect(cmds.get("run.cell-and-below")?.disabled).toBe(true);
    expect(cmds.get("cell.insert-ds-below")?.disabled).toBe(true);
    expect(cmds.get("cell.delete")?.disabled).toBe(true);
  });

  it("disables Run, cell, and Rename/Delete commands for Markdown file tabs and disables Save when read-only (M4-27)", () => {
    const base = makeInput();
    const mdTab: OpenTab = {
      ...base.activeTab,
      id: "tab-md",
      kind: "markdown",
      path: "README.md",
      title: "README.md",
      cells: [],
      scriptText: "# Notes\n",
      readOnly: false,
    };
    const cmds = new Map(
      buildWorkspaceCommands({
        ...base,
        activeTab: mdTab,
        tabs: [mdTab],
        activeCell: null,
        activeCellIndex: -1,
      }).map((c) => [c.id, c]),
    );

    expect(cmds.get("file.save")?.label).toBe("Save Now");
    expect(cmds.get("file.save")?.disabled).toBe(false);
    expect(cmds.get("file.rename-active")?.disabled).toBe(true);
    expect(cmds.get("file.delete-active")?.disabled).toBe(true);
    expect(cmds.get("run.cell-or-script")?.disabled).toBe(true);
    expect(cmds.get("run.statement-at-cursor")?.disabled).toBe(true);
    expect(cmds.get("run.all")?.disabled).toBe(true);
    expect(cmds.get("cell.insert-ds-below")?.disabled).toBe(true);

    const readOnlyMdTab: OpenTab = {
      ...mdTab,
      path: ".github/README.md",
      readOnly: true,
      readOnlyReason: "hiddenPath",
    };
    const readOnlyCmds = new Map(
      buildWorkspaceCommands({
        ...base,
        activeTab: readOnlyMdTab,
        tabs: [readOnlyMdTab],
        activeCell: null,
        activeCellIndex: -1,
      }).map((c) => [c.id, c]),
    );

    expect(readOnlyCmds.get("file.save")?.disabled).toBe(true);
    expect(readOnlyCmds.get("run.all")?.disabled).toBe(true);
  });
});

describe("hasCollapsibleCellOutput", () => {
  const baseOutput: CellRunOutput = {
    runId: "run-1",
    status: "done",
    ok: true,
    results: [],
    diagnostics: [],
    bindingsCount: 0,
    durationMs: 12,
    nowMicros: 0,
    rowLimit: 10_000,
    transportError: null,
    runFingerprint: "fp",
    documentSignature: "sig",
    cellTextSnapshot: "let x = from 'a.csv'",
    mode: "cell",
  };

  it("returns false for let-only validated cells whose only run diagnostic is DS0004", () => {
    const letOnly: CellRunOutput = {
      ...baseOutput,
      bindingsCount: 1,
      diagnostics: [
        {
          code: "DS0004",
          severity: "warning",
          message: "no query statement",
          cellIndex: 0,
          primary: null,
          secondary: [],
          notes: [],
          help: [],
        },
      ],
    };
    expect(hasCollapsibleCellOutput(letOnly, [])).toBe(false);
  });

  it("returns false when run diagnostics are fully deduplicated against live check diagnostics", () => {
    const diag = {
      code: "DS1001",
      severity: "error" as const,
      message: "unknown column",
      cellIndex: 0,
      primary: {
        span: {
          cellIndex: 0,
          start: 0,
          end: 3,
          line: 1,
          column: 1,
          endLine: 1,
          endColumn: 4,
        },
        message: "unknown column",
      },
      secondary: [],
      notes: [],
      help: [],
    };
    const out: CellRunOutput = {
      ...baseOutput,
      ok: false,
      diagnostics: [diag],
    };
    expect(hasCollapsibleCellOutput(out, [diag])).toBe(false);
    expect(hasCollapsibleCellOutput(out, [])).toBe(true);
  });
});

describe("buildWorkspaceCommands — local output cache (M4-07)", () => {
  it("exposes Clear Local Output Cache and disables it when unavailable", () => {
    const onClearOutputCache = vi.fn();
    const enabled = buildWorkspaceCommands(
      makeInput({ outputCacheEnabled: true, onClearOutputCache }),
    );
    const cmd = enabled.find((c) => c.id === "run.clear-output-cache");
    expect(cmd).toBeDefined();
    expect(cmd!.label).toBe("Clear Local Output Cache");
    expect(cmd!.disabled).toBe(false);
    cmd!.run();
    expect(onClearOutputCache).toHaveBeenCalledTimes(1);

    const disabled = buildWorkspaceCommands(
      makeInput({ outputCacheEnabled: false }),
    );
    const disabledCmd = disabled.find((c) => c.id === "run.clear-output-cache");
    expect(disabledCmd?.disabled).toBe(true);
  });
});

describe("buildWorkspaceCommands — Focus File Explorer (M4-36)", () => {
  it("exposes Focus File Explorer with managesFocus: true", () => {
    const onFocusFileExplorer = vi.fn();
    const cmds = buildWorkspaceCommands(makeInput({ onFocusFileExplorer }));
    const cmd = cmds.find((c) => c.id === "view.focus-file-explorer");
    expect(cmd).toBeDefined();
    expect(cmd!.label).toBe("Focus File Explorer");
    expect(cmd!.managesFocus).toBe(true);
    expect(cmd!.disabled).toBe(false);
    cmd!.run();
    expect(onFocusFileExplorer).toHaveBeenCalledTimes(1);
  });
});

describe("buildWorkspaceCommands — largeFileGate (M4-29)", () => {
  it("disables save, run, cell-insert, and cell-paste commands while a notebook or script tab is gated", () => {
    const base = makeInput();
    const gatedNotebook: OpenTab = {
      ...base.activeTab,
      cells: [],
      activeCellId: null,
      largeFileGate: {
        kind: "confirm_open",
        fileKind: "notebook",
        sizeBytes: 3 * 1024 * 1024,
        thresholdBytes: 2 * 1024 * 1024,
      },
    };
    const nbCmds = new Map(
      buildWorkspaceCommands({
        ...base,
        activeTab: gatedNotebook,
        tabs: [gatedNotebook],
        activeCell: null,
        activeCellIndex: -1,
        hasCellClipboard: true,
      }).map((c) => [c.id, c]),
    );

    expect(nbCmds.get("file.save")?.disabled).toBe(true);
    expect(nbCmds.get("run.cell-or-script")?.disabled).toBe(true);
    expect(nbCmds.get("run.statement-at-cursor")?.disabled).toBe(true);
    expect(nbCmds.get("run.all")?.disabled).toBe(true);
    expect(nbCmds.get("cell.insert-ds-above")?.disabled).toBe(true);
    expect(nbCmds.get("cell.insert-ds-below")?.disabled).toBe(true);
    expect(nbCmds.get("cell.insert-md-above")?.disabled).toBe(true);
    expect(nbCmds.get("cell.insert-md-below")?.disabled).toBe(true);
    expect(nbCmds.get("cell.paste")?.disabled).toBe(true);

    const tooLargeScript: OpenTab = {
      ...base.activeTab,
      kind: "script",
      path: "huge.ds",
      title: "huge.ds",
      cells: [],
      activeCellId: null,
      largeFileGate: {
        kind: "too_large",
        sizeBytes: 18 * 1024 * 1024,
        maxBytes: 16 * 1024 * 1024,
      },
    };
    const scriptCmds = new Map(
      buildWorkspaceCommands({
        ...base,
        activeTab: tooLargeScript,
        tabs: [tooLargeScript],
        activeCell: null,
        activeCellIndex: -1,
      }).map((c) => [c.id, c]),
    );

    expect(scriptCmds.get("file.save")?.disabled).toBe(true);
    expect(scriptCmds.get("run.cell-or-script")?.disabled).toBe(true);
    expect(scriptCmds.get("run.statement-at-cursor")?.disabled).toBe(true);
    expect(scriptCmds.get("run.all")?.disabled).toBe(true);
  });
});
