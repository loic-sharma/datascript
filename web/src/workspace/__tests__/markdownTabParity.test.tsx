// @vitest-environment jsdom
import type { EditorState } from "@codemirror/state";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../components/ui/index.ts";
import { NotebookCanvas } from "../NotebookCanvas.tsx";
import type { OpenTab } from "../types.ts";

const SHARED_MARKDOWN_SOURCE = [
  "# Quarterly Revenue Report",
  "",
  "Summary with **bold**, *italic*, `inline_code`, and a [safe link](https://example.com).",
  "",
  "| Region | Revenue |",
  "| --- | ---: |",
  "| EMEA | 1250.5 |",
  "| APAC | 980.0 |",
  "",
  "- [x] Reviewed totals",
  "- [ ] Shared with finance",
  "",
  "```ds",
  "from 'orders.csv' | summarize total = sum(amount)",
  "```",
  "",
  "![Remote blocked](https://tracker.example/pixel.png)",
  "![Relative blocked](./local.png)",
  "![SVG blocked](data:image/svg+xml;base64,PHN2Zy8+)",
  "![PNG allowed](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=)",
].join("\n");

function renderCanvas(tab: OpenTab) {
  const editorStateCache = new Map<string, EditorState>();
  const scrollTopCache = new Map<string, number>();
  return render(
    <TooltipProvider>
      <NotebookCanvas
        tab={tab}
        rootName="demo"
        workspaceDataFiles={[]}
        editorStateCache={editorStateCache}
        scrollTopCache={scrollTopCache}
        resolvingConflict={null}
        onRegisterEditorHandle={vi.fn()}
        onCellChange={vi.fn()}
        onScriptChange={vi.fn()}
        onFocusCell={vi.fn()}
        onAddCell={vi.fn()}
        onDeleteCell={vi.fn()}
        onMoveCell={vi.fn()}
        onConvertCellKind={vi.fn()}
        onSetCellEditing={vi.fn()}
        onSetMarkdownEditing={vi.fn()}
        onApplyFix={vi.fn()}
        onJumpToSpan={vi.fn()}
        onPreviewDataFile={vi.fn()}
        onDismissQuickPreview={vi.fn()}
        onReloadFromDisk={vi.fn()}
        onOverwriteDisk={vi.fn()}
        onRetrySave={vi.fn()}
        onRetryLoad={vi.fn()}
      />
    </TooltipProvider>,
  );
}

afterEach(() => {
  cleanup();
});

describe("Markdown file tab and notebook Markdown cell parity (M4-27)", () => {
  it("renders identical sanitized GFM HTML and prose styling for the same Markdown source", () => {
    const markdownFileTab: OpenTab = {
      id: "tab-md",
      kind: "markdown",
      path: "README.md",
      title: "README.md",
      loading: false,
      loadError: null,
      readOnly: false,
      cells: [],
      scriptText: SHARED_MARKDOWN_SOURCE,
      scriptEditorId: "md-1",
      markdownEditing: false,
      activeCellId: null,
      quickPreviewDismissed: true,
      saveState: null,
    };

    const notebookTab: OpenTab = {
      id: "tab-nb",
      kind: "notebook",
      path: "notes.dsnb",
      title: "notes.dsnb",
      loading: false,
      loadError: null,
      cells: [
        {
          id: "cell-md-1",
          kind: "markdown",
          text: SHARED_MARKDOWN_SOURCE,
          editing: false,
        },
      ],
      scriptText: "",
      scriptEditorId: "script-1",
      activeCellId: "cell-md-1",
      quickPreviewDismissed: true,
      saveState: null,
    };

    const fileRender = renderCanvas(markdownFileTab);
    const fileRenderedEl = fileRender.getByTestId("markdown-rendered");
    const fileHtml = fileRenderedEl.innerHTML;
    const fileClassName = fileRenderedEl.className;

    // A ```ds fence in a .md file renders as a plain code block with no Run button.
    expect(fileRender.queryByTestId("cell-run-button")).toBeNull();
    expect(fileRender.queryByTestId("script-run-button")).toBeNull();
    expect(fileRender.queryByTestId("data-run-button")).toBeNull();
    expect(fileRender.queryByTestId("cell-kind-switch")).toBeNull();
    expect(fileRenderedEl.querySelector("pre code.language-ds")?.textContent).toContain(
      "from 'orders.csv'",
    );

    // Same image sanitization rules apply: only data:image/png survives.
    const imgs = fileRenderedEl.querySelectorAll("img");
    expect(imgs).toHaveLength(1);
    expect(imgs[0]?.getAttribute("src")).toMatch(/^data:image\/png;base64,/);

    fileRender.unmount();

    const cellRender = renderCanvas(notebookTab);
    const cellRenderedEl = cellRender.getByTestId("markdown-rendered");
    const cellHtml = cellRenderedEl.innerHTML;
    const cellClassName = cellRenderedEl.className;

    expect(fileHtml).toBe(cellHtml);
    expect(fileClassName).toBe(cellClassName);
  });

  it("hides the pencil button and shows the read-only note for read-only Markdown files", () => {
    const readOnlyTab: OpenTab = {
      id: "tab-ro-md",
      kind: "markdown",
      path: ".github/README.md",
      title: "README.md",
      loading: false,
      loadError: null,
      readOnly: true,
      readOnlyReason: "hiddenPath",
      cells: [],
      scriptText: "# Hidden\n",
      scriptEditorId: "md-ro",
      markdownEditing: false,
      activeCellId: null,
      quickPreviewDismissed: true,
      saveState: null,
    };

    const view = renderCanvas(readOnlyTab);
    expect(view.getByTestId("markdown-readonly-badge").textContent).toContain(
      "Read-only",
    );
    expect(view.getByTestId("markdown-readonly-note").textContent).toContain(
      "Files under hidden or system paths cannot be edited in the web UI.",
    );
    expect(view.queryByTestId("markdown-edit-button")).toBeNull();
    expect(view.getByTestId("markdown-rendered").querySelector("h1")?.textContent).toBe(
      "Hidden",
    );
  });
});
