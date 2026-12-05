import { describe, expect, it } from "vitest";
import {
  appendStatementToScript,
  basenamePosix,
  buildScratchpadSaveWarning,
  dirnamePosix,
  disambiguateTabHints,
  extractRelativeSourcePaths,
  formatBytes,
  formatDataFileSnippet,
  formatDataScriptIdentifier,
  formatSourceSnippet,
  isHostTablePosition,
  isTablePosition,
  normalizeNewFolderPath,
  normalizeNewWorkspaceFilePath,
  normalizeRenameWorkspacePath,
  normalizeWorkspaceDir,
  quoteDataScriptString,
  relativePosixPath,
} from "../paths.ts";
import {
  getTabSaveStatus,
  getTabSaveStatusLabel,
  type OpenTab,
} from "../types.ts";

describe("notebook-relative path calculation", () => {
  it("resolves paths for a root notebook or Scratchpad", () => {
    expect(dirnamePosix(null)).toBe("");
    expect(dirnamePosix("sales.dsnb")).toBe("");
    expect(relativePosixPath("", "orders.csv")).toBe("orders.csv");
    expect(relativePosixPath("", "data/orders.parquet")).toBe(
      "data/orders.parquet",
    );
    expect(formatDataFileSnippet(null, "data/orders.parquet")).toBe(
      "from 'data/orders.parquet'",
    );
    expect(formatDataFileSnippet("sales.dsnb", "data/orders.parquet")).toBe(
      "from 'data/orders.parquet'",
    );
    expect(
      formatDataFileSnippet(null, "data/orders.parquet", { preview: true }),
    ).toBe("from 'data/orders.parquet' | take 100");
  });

  it("computes ../ segments for notebooks in single and nested subfolders", () => {
    expect(dirnamePosix("notebooks/sales.dsnb")).toBe("notebooks");
    expect(relativePosixPath("notebooks", "data/orders.parquet")).toBe(
      "../data/orders.parquet",
    );
    expect(
      formatDataFileSnippet("notebooks/sales.dsnb", "data/orders.parquet"),
    ).toBe("from '../data/orders.parquet'");

    expect(dirnamePosix("notebooks/2026/q3/sales.dsnb")).toBe(
      "notebooks/2026/q3",
    );
    expect(
      formatDataFileSnippet(
        "notebooks/2026/q3/sales.dsnb",
        "data/raw/events.ndjson",
      ),
    ).toBe("from '../../../data/raw/events.ndjson'");
  });

  it("simplifies sibling and descendant paths inside the same subfolder", () => {
    expect(
      relativePosixPath("notebooks", "notebooks/orders.csv"),
    ).toBe("orders.csv");
    expect(
      relativePosixPath("notebooks", "notebooks/sub/orders.csv"),
    ).toBe("sub/orders.csv");
    expect(
      relativePosixPath("notebooks/sub", "notebooks/orders.csv"),
    ).toBe("../orders.csv");
    expect(
      relativePosixPath("notebooks/a", "notebooks/b/orders.csv"),
    ).toBe("../b/orders.csv");
  });

  it("handles Unicode names and escapes single quotes and backslashes", () => {
    expect(
      formatDataFileSnippet(
        "notebooks/sales.dsnb",
        "data/régions_ventes_2026.csv",
      ),
    ).toBe("from '../data/régions_ventes_2026.csv'");
    expect(
      formatDataFileSnippet("notebooks/sales.dsnb", "data/it's_orders.csv"),
    ).toBe("from '../data/it\\'s_orders.csv'");
    expect(quoteDataScriptString("a\\b'c")).toBe("'a\\\\b\\'c'");
  });

  it("omits leading `from ` when inserting at a table position", () => {
    expect(isTablePosition("from ", 5)).toBe(true);
    expect(isTablePosition("let x = from ", 13)).toBe(true);
    expect(isTablePosition("let x=from ", 11)).toBe(true);
    expect(isTablePosition("from  | take 5", 5)).toBe(true);
    expect(isTablePosition("from orders | lookup ", 21)).toBe(true);
    expect(isTablePosition("from orders | join kind = left ", 31)).toBe(true);
    expect(isTablePosition("from read_csv(", 14)).toBe(true);
    expect(isHostTablePosition("from read_csv(", 14)).toBe(false);
    expect(isHostTablePosition("from ", 5)).toBe(true);
    expect(isHostTablePosition("from orders | join kind = inner ", 32)).toBe(
      true,
    );
    expect(isTablePosition("from orders | where ", 20)).toBe(false);
    expect(isTablePosition("", 0)).toBe(false);

    expect(
      formatDataFileSnippet("notebooks/sales.dsnb", "data/orders.parquet", {
        tablePosition: true,
      }),
    ).toBe("'../data/orders.parquet'");
  });

  it("formats subfolder-relative Insert, Preview, and Describe snippets for files and host tables", () => {
    expect(
      formatDataFileSnippet("notebooks/sales.dsnb", "data/orders.csv", {
        describe: true,
      }),
    ).toBe("from '../data/orders.csv' | describe");
    expect(
      formatDataFileSnippet(
        "notebooks/2026/q3/sales.dsnb",
        "data/orders.parquet",
        { describe: true },
      ),
    ).toBe("from '../../../data/orders.parquet' | describe");
    expect(
      formatSourceSnippet(
        "notebooks/sales.dsnb",
        { kind: "file", path: "data/orders.csv" },
        "insert",
      ),
    ).toBe("from '../data/orders.csv'");
    expect(
      formatSourceSnippet(
        "notebooks/sales.dsnb",
        { kind: "file", path: "data/orders.csv" },
        "preview",
      ),
    ).toBe("from '../data/orders.csv' | take 100");
    expect(
      formatSourceSnippet(
        "notebooks/sales.dsnb",
        { kind: "file", path: "data/orders.csv" },
        "describe",
      ),
    ).toBe("from '../data/orders.csv' | describe");

    expect(
      formatSourceSnippet(
        "notebooks/sales.dsnb",
        { kind: "table", name: "live_events" },
        "insert",
      ),
    ).toBe("from live_events");
    expect(
      formatSourceSnippet(
        "notebooks/sales.dsnb",
        { kind: "table", name: "live_events" },
        "insert",
        { tablePosition: true },
      ),
    ).toBe("live_events");
    expect(
      formatSourceSnippet(
        "notebooks/sales.dsnb",
        { kind: "table", name: "live_events" },
        "preview",
      ),
    ).toBe("from live_events | take 100");
    expect(
      formatSourceSnippet(
        "notebooks/sales.dsnb",
        { kind: "table", name: "live_events" },
        "describe",
      ),
    ).toBe("from live_events | describe");

    expect(formatDataScriptIdentifier("live_events")).toBe("live_events");
    expect(formatDataScriptIdentifier("sales-2026")).toBe("['sales-2026']");
    expect(formatDataScriptIdentifier("order id")).toBe("['order id']");
    // Exact LANGUAGE.md §1.1 case-sensitive reserved words
    for (const kw of ["let", "true", "false", "null", "and", "or", "not"]) {
      expect(formatDataScriptIdentifier(kw)).toBe(`['${kw}']`);
    }
    // Case-sensitive: uppercase variants and contextual keywords remain bare identifiers
    expect(formatDataScriptIdentifier("NULL")).toBe("NULL");
    expect(formatDataScriptIdentifier("True")).toBe("True");
    expect(formatDataScriptIdentifier("LET")).toBe("LET");
    expect(formatDataScriptIdentifier("in")).toBe("in");
    expect(formatDataScriptIdentifier("between")).toBe("between");

    expect(
      formatSourceSnippet(
        "notebooks/sales.dsnb",
        { kind: "table", name: "let" },
        "insert",
      ),
    ).toBe("from ['let']");
    expect(
      formatSourceSnippet(
        "notebooks/sales.dsnb",
        { kind: "table", name: "let" },
        "preview",
      ),
    ).toBe("from ['let'] | take 100");
    expect(
      formatSourceSnippet(
        "notebooks/sales.dsnb",
        { kind: "table", name: "let" },
        "describe",
      ),
    ).toBe("from ['let'] | describe");
  });

  it("appends statements to `.ds` scripts safely across semicolons and trailing line comments (M1)", () => {
    expect(appendStatementToScript("", "from 'a.csv' | describe")).toBe(
      "from 'a.csv' | describe",
    );
    expect(
      appendStatementToScript("from 'a.csv' | take 5", "from 'a.csv' | describe"),
    ).toBe("from 'a.csv' | take 5;\n\nfrom 'a.csv' | describe");
    expect(
      appendStatementToScript("from 'a.csv' | take 5;", "from 'a.csv' | describe"),
    ).toBe("from 'a.csv' | take 5;\n\nfrom 'a.csv' | describe");
    expect(
      appendStatementToScript(
        "from 'a.csv' | take 5 // check rows",
        "from 'a.csv' | describe",
      ),
    ).toBe("from 'a.csv' | take 5 // check rows\n;\n\nfrom 'a.csv' | describe");
    expect(
      appendStatementToScript(
        "from 'a.csv' | take 5; // done",
        "from 'a.csv' | describe",
      ),
    ).toBe("from 'a.csv' | take 5; // done\n\nfrom 'a.csv' | describe");
    expect(
      appendStatementToScript("// header comment", "from 'a.csv' | describe"),
    ).toBe("// header comment\n\nfrom 'a.csv' | describe");
    expect(
      appendStatementToScript(
        "from 'a.csv' | take 5 /* block note */",
        "from 'a.csv' | describe",
      ),
    ).toBe("from 'a.csv' | take 5 /* block note */\n;\n\nfrom 'a.csv' | describe");
    expect(
      appendStatementToScript(
        "from 'a.csv' | take 5; /* block note */",
        "from 'a.csv' | describe",
      ),
    ).toBe("from 'a.csv' | take 5; /* block note */\n\nfrom 'a.csv' | describe");
  });
});

describe("Scratchpad save-location warning", () => {
  const sampleCells = [
    { kind: "markdown" as const, text: "# Analysis\n\nfrom 'not-a-query.csv'" },
    {
      kind: "datascript" as const,
      text: [
        "// from 'commented.csv'",
        "let orders = from 'data/orders.parquet';",
        "from orders | lookup 'customers.csv' on customer_id",
      ].join("\n"),
    },
  ];

  it("returns null when saving to the workspace root", () => {
    expect(buildScratchpadSaveWarning("", sampleCells)).toBeNull();
    expect(buildScratchpadSaveWarning(".", sampleCells)).toBeNull();
    expect(buildScratchpadSaveWarning("/", sampleCells)).toBeNull();
  });

  it("warns with concrete rewritten path examples when saving into a subfolder", () => {
    const warning = buildScratchpadSaveWarning("notebooks", sampleCells);
    expect(warning).not.toBeNull();
    expect(warning!.targetDir).toBe("notebooks");
    expect(warning!.examples).toEqual([
      { original: "data/orders.parquet", updated: "../data/orders.parquet" },
      { original: "customers.csv", updated: "../customers.csv" },
    ]);
    expect(warning!.message).toContain("'data/orders.parquet'");
    expect(warning!.message).toContain("'../data/orders.parquet'");
    expect(warning!.message).toContain("1 more path");
  });

  it("computes multi-level rewrites for deeply nested subfolders", () => {
    const warning = buildScratchpadSaveWarning("notebooks/2026/q3", [
      { kind: "datascript", text: "from 'orders.csv' | take 10" },
    ]);
    expect(warning).not.toBeNull();
    expect(warning!.examples).toEqual([
      { original: "orders.csv", updated: "../../../orders.csv" },
    ]);
    expect(warning!.message).toContain("'../../../orders.csv'");
  });

  it("still warns when saving a Scratchpad with no detected source paths into a subfolder", () => {
    const warning = buildScratchpadSaveWarning("notebooks", [
      { kind: "datascript", text: "" },
    ]);
    expect(warning).not.toBeNull();
    expect(warning!.examples).toEqual([]);
    expect(warning!.message).toContain("notebooks/");
  });

  it("ignores comments, Markdown cells, and absolute/URI paths, and supports verbatim strings", () => {
    const paths = extractRelativeSourcePaths([
      { kind: "markdown", text: "from 'md.csv'" },
      {
        kind: "datascript",
        text: [
          "/* from 'block_comment.csv' */",
          "// from 'line_comment.csv'",
          "from '/abs/file.csv';",
          "from 'https://example.com/a.csv';",
          "from @'data/verbatim.parquet';",
          "from read_csv('data/real.csv', header = true)",
        ].join("\n"),
      },
    ]);
    expect(paths).toEqual(["data/verbatim.parquet", "data/real.csv"]);
  });
});

describe("tab disambiguation & file path validation helpers", () => {
  it("disambiguates same-name tabs with shortest unique folder hints", () => {
    const hints = disambiguateTabHints([
      { id: "t1", path: "notebooks/sales.dsnb", title: "sales.dsnb" },
      { id: "t2", path: "notebooks/archive/sales.dsnb", title: "sales.dsnb" },
      { id: "t3", path: "adhoc.ds", title: "adhoc.ds" },
      { id: "t4", path: null, title: "Scratchpad" },
    ]);
    expect(hints).toEqual({
      t1: "notebooks",
      t2: "…/archive",
      t3: null,
      t4: null,
    });

    // Root vs subfolder and colliding leaf folder names
    const nestedHints = disambiguateTabHints([
      { id: "r1", path: "sales.dsnb", title: "sales.dsnb" },
      { id: "r2", path: "a/archive/sales.dsnb", title: "sales.dsnb" },
      { id: "r3", path: "b/archive/sales.dsnb", title: "sales.dsnb" },
    ]);
    expect(nestedHints).toEqual({
      r1: "/",
      r2: "a/archive",
      r3: "b/archive",
    });
  });

  it("validates and normalizes new workspace file paths", () => {
    expect(normalizeNewWorkspaceFilePath(".", "q3-review")).toEqual({
      ok: true,
      path: "q3-review.dsnb",
      fileName: "q3-review.dsnb",
    });
    expect(normalizeNewWorkspaceFilePath(".", "sales.q3")).toEqual({
      ok: true,
      path: "sales.q3.dsnb",
      fileName: "sales.q3.dsnb",
    });
    expect(normalizeNewWorkspaceFilePath(".", "Q3.DSNB")).toEqual({
      ok: true,
      path: "Q3.dsnb",
      fileName: "Q3.dsnb",
    });
    expect(
      normalizeNewWorkspaceFilePath(".", "Query.DS", { allowScript: true }),
    ).toEqual({
      ok: true,
      path: "Query.ds",
      fileName: "Query.ds",
    });
    expect(
      normalizeNewWorkspaceFilePath("notebooks/", "q3-review.dsnb"),
    ).toEqual({
      ok: true,
      path: "notebooks/q3-review.dsnb",
      fileName: "q3-review.dsnb",
    });
    expect(normalizeNewWorkspaceFilePath(".", "a/b.dsnb").ok).toBe(false);
    expect(normalizeNewWorkspaceFilePath(".", "sales.").ok).toBe(false);
    expect(normalizeNewWorkspaceFilePath(".", "").ok).toBe(false);
    expect(normalizeNewWorkspaceFilePath(".", ".dsnb").ok).toBe(false);
    expect(
      normalizeNewWorkspaceFilePath(".", "query.ds", { allowScript: true }),
    ).toEqual({
      ok: true,
      path: "query.ds",
      fileName: "query.ds",
    });
    expect(normalizeNewWorkspaceFilePath(".", "query.ds")).toEqual({
      ok: true,
      path: "query.ds.dsnb",
      fileName: "query.ds.dsnb",
    });
  });

  it("normalizes directories, basenames, and byte sizes", () => {
    expect(normalizeWorkspaceDir("./notebooks/")).toBe("notebooks");
    expect(basenamePosix("notebooks/sales.dsnb")).toBe("sales.dsnb");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(48.6 * 1024 * 1024)).toBe("48.6 MB");
  });

  it("maps tab save queue states to visual status and tooltip labels", () => {
    const baseTab: OpenTab = {
      id: "t1",
      kind: "notebook",
      path: "sales.dsnb",
      title: "sales.dsnb",
      loading: false,
      loadError: null,
      cells: [],
      scriptText: "",
      scriptEditorId: "s1",
      activeCellId: null,
      quickPreviewDismissed: true,
      saveState: null,
    };

    expect(getTabSaveStatus({ ...baseTab, path: null })).toBe("unsaved");
    // A tab that failed to load reports "load_error" ("Could not open"), never "Save failed".
    expect(getTabSaveStatus({ ...baseTab, loadError: "File not found" })).toBe(
      "load_error",
    );
    // A non-loading tab with a disk path but no attached save queue must report "error", not "saved".
    expect(getTabSaveStatus(baseTab)).toBe("error");
    expect(getTabSaveStatus({ ...baseTab, loading: true })).toBe("saved");
    expect(
      getTabSaveStatus({
        ...baseTab,
        saveState: {
          path: "sales.dsnb",
          status: "idle",
          version: "v1",
          hasUnsavedChanges: false,
          unsavedDoc: null,
          error: null,
          retryAttempt: 0,
        },
      }),
    ).toBe("saved");
    expect(
      getTabSaveStatus({
        ...baseTab,
        saveState: {
          path: "sales.dsnb",
          status: "saving",
          version: "v1",
          hasUnsavedChanges: true,
          unsavedDoc: null,
          error: null,
          retryAttempt: 0,
        },
      }),
    ).toBe("saving");
    expect(
      getTabSaveStatus({
        ...baseTab,
        saveState: {
          path: "sales.dsnb",
          status: "conflict",
          version: "v1",
          hasUnsavedChanges: true,
          unsavedDoc: null,
          error: null,
          retryAttempt: 0,
        },
      }),
    ).toBe("conflict");
    expect(
      getTabSaveStatus({
        ...baseTab,
        saveState: {
          path: "sales.dsnb",
          status: "error",
          version: "v1",
          hasUnsavedChanges: true,
          unsavedDoc: null,
          error: null,
          retryAttempt: 3,
        },
      }),
    ).toBe("error");

    expect(getTabSaveStatusLabel("saved")).toBe("Saved");
    expect(getTabSaveStatusLabel("saving")).toBe("Saving…");
    expect(getTabSaveStatusLabel("conflict")).toBe(
      "Auto-save paused: changed on disk",
    );
    expect(getTabSaveStatusLabel("error")).toBe("Save failed");
    expect(getTabSaveStatusLabel("load_error")).toBe("Could not open");
    expect(getTabSaveStatusLabel("unsaved")).toBe("Unsaved");
  });
});

describe("M4-16 folder and rename path validation", () => {
  it("validates new folder paths and rejects slashes or dot segments", () => {
    expect(normalizeNewFolderPath(".", "reports")).toEqual({
      ok: true,
      path: "reports",
      fileName: "reports",
    });
    expect(normalizeNewFolderPath("reports", "q3")).toEqual({
      ok: true,
      path: "reports/q3",
      fileName: "q3",
    });
    expect(normalizeNewFolderPath(".", "").ok).toBe(false);
    expect(normalizeNewFolderPath(".", "a/b").ok).toBe(false);
    expect(normalizeNewFolderPath(".", "..").ok).toBe(false);
    expect(normalizeNewFolderPath(".", "reports.").ok).toBe(false);
    expect(normalizeNewFolderPath(".", "bad:name").ok).toBe(false);
  });

  it("validates rename targets for notebooks, scripts, and folders", () => {
    expect(
      normalizeRenameWorkspacePath("notebook", "notebooks", "revenue"),
    ).toEqual({
      ok: true,
      path: "notebooks/revenue.dsnb",
      fileName: "revenue.dsnb",
    });
    expect(
      normalizeRenameWorkspacePath("notebook", "notebooks", "sales.q3"),
    ).toEqual({
      ok: true,
      path: "notebooks/sales.q3.dsnb",
      fileName: "sales.q3.dsnb",
    });
    expect(normalizeRenameWorkspacePath("script", ".", "daily")).toEqual({
      ok: true,
      path: "daily.ds",
      fileName: "daily.ds",
    });
    expect(normalizeRenameWorkspacePath("script", ".", "daily.v2")).toEqual({
      ok: true,
      path: "daily.v2.ds",
      fileName: "daily.v2.ds",
    });
    expect(
      normalizeRenameWorkspacePath("notebook", ".", "orders.csv"),
    ).toEqual({
      ok: false,
      error: "File name must end with .dsnb or .ds.",
    });
    expect(normalizeRenameWorkspacePath("script", ".", "notes.txt")).toEqual({
      ok: false,
      error: "File name must end with .dsnb or .ds.",
    });
    expect(
      normalizeRenameWorkspacePath("notebook", ".", "report.md").ok,
    ).toBe(false);
    expect(
      normalizeRenameWorkspacePath("notebook", ".", "bad:name.dsnb").ok,
    ).toBe(false);
    expect(
      normalizeRenameWorkspacePath("directory", "reports", "2026"),
    ).toEqual({
      ok: true,
      path: "reports/2026",
      fileName: "2026",
    });
  });
});
