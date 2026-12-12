// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ResultProfilerView } from "../../components/inspector/ResultProfilerView.tsx";
import type { ArrowResultStore } from "../../components/results/arrowFormat.ts";
import { TooltipProvider } from "../../components/ui/index.ts";
import type { FileEntry, SchemaColumn } from "../../runtime/types.ts";
import {
  LARGE_DATA_AUTORUN_BYTES,
  LARGE_MARKDOWN_WARNING_BYTES,
  LARGE_TEXT_WARNING_BYTES,
  MAX_EDITABLE_FILE_BYTES,
  WIDE_RESULT_PROFILE_CELLS,
  classifyFileOpenGuard,
  editableWarningThresholdFor,
  formatBinaryBytes,
  formatBinaryLimit,
  isClientLargeReadOnlyReason,
  isMarkdownFileName,
} from "../largeFileGuard.ts";

afterEach(() => {
  cleanup();
});

function entry(
  kind: FileEntry["kind"],
  name: string,
  sizeBytes?: number,
  extra: Partial<FileEntry> = {},
): FileEntry {
  return {
    name,
    path: name,
    kind,
    sizeBytes,
    isHidden: false,
    ...extra,
  };
}

describe("largeFileGuard thresholds & classification (M4-29)", () => {
  it("classifies text, notebook, and script files against 2 MiB warning and 16 MiB server cap", () => {
    for (const kind of ["text", "script", "notebook"] as const) {
      const name =
        kind === "notebook"
          ? "big.dsnb"
          : kind === "script"
            ? "big.ds"
            : "big.log";

      expect(classifyFileOpenGuard(entry(kind, name, undefined))).toEqual({
        kind: "allow",
      });
      expect(
        classifyFileOpenGuard(entry(kind, name, LARGE_TEXT_WARNING_BYTES)),
      ).toEqual({ kind: "allow" });

      expect(
        classifyFileOpenGuard(entry(kind, name, LARGE_TEXT_WARNING_BYTES + 1)),
      ).toEqual({
        kind: "warn_editable",
        fileKind: kind,
        sizeBytes: LARGE_TEXT_WARNING_BYTES + 1,
        thresholdBytes: LARGE_TEXT_WARNING_BYTES,
      });

      expect(
        classifyFileOpenGuard(entry(kind, name, MAX_EDITABLE_FILE_BYTES)),
      ).toEqual({
        kind: "warn_editable",
        fileKind: kind,
        sizeBytes: MAX_EDITABLE_FILE_BYTES,
        thresholdBytes: LARGE_TEXT_WARNING_BYTES,
      });

      expect(
        classifyFileOpenGuard(entry(kind, name, MAX_EDITABLE_FILE_BYTES + 1)),
      ).toEqual({
        kind: "too_large",
        sizeBytes: MAX_EDITABLE_FILE_BYTES + 1,
        maxBytes: MAX_EDITABLE_FILE_BYTES,
      });
    }
  });

  it("classifies Markdown files against the lower 256 KiB warning threshold and 16 MiB cap", () => {
    expect(
      classifyFileOpenGuard(
        entry("markdown", "guide.md", LARGE_MARKDOWN_WARNING_BYTES),
      ),
    ).toEqual({ kind: "allow" });

    expect(
      classifyFileOpenGuard(
        entry("markdown", "guide.md", LARGE_MARKDOWN_WARNING_BYTES + 1),
      ),
    ).toEqual({
      kind: "warn_editable",
      fileKind: "markdown",
      sizeBytes: LARGE_MARKDOWN_WARNING_BYTES + 1,
      thresholdBytes: LARGE_MARKDOWN_WARNING_BYTES,
    });

    expect(
      classifyFileOpenGuard(
        entry("markdown", "guide.md", MAX_EDITABLE_FILE_BYTES + 1),
      ),
    ).toEqual({
      kind: "too_large",
      sizeBytes: MAX_EDITABLE_FILE_BYTES + 1,
      maxBytes: MAX_EDITABLE_FILE_BYTES,
    });
  });

  it("classifies unprobed `other` entries by extension before fetching and ignores probed `other` and directories", () => {
    expect(
      classifyFileOpenGuard(
        entry("other", "README.MD", LARGE_MARKDOWN_WARNING_BYTES + 10, {
          probed: false,
        }),
      ),
    ).toEqual({
      kind: "warn_editable",
      fileKind: "markdown",
      sizeBytes: LARGE_MARKDOWN_WARNING_BYTES + 10,
      thresholdBytes: LARGE_MARKDOWN_WARNING_BYTES,
    });

    // `.markdown` and bare `.md` dotfiles match `datascript-server` (`is_markdown_path`) as plain text, not Markdown.
    expect(
      classifyFileOpenGuard(
        entry("other", "README.MARKDOWN", LARGE_MARKDOWN_WARNING_BYTES + 10, {
          probed: false,
        }),
      ),
    ).toEqual({ kind: "allow" });
    expect(
      classifyFileOpenGuard(
        entry("other", ".md", LARGE_MARKDOWN_WARNING_BYTES + 10, {
          path: "docs/.md",
          probed: false,
        }),
      ),
    ).toEqual({ kind: "allow" });
    expect(
      classifyFileOpenGuard(
        entry("other", "README.MARKDOWN", LARGE_TEXT_WARNING_BYTES + 10, {
          probed: false,
        }),
      ),
    ).toEqual({
      kind: "warn_editable",
      fileKind: "text",
      sizeBytes: LARGE_TEXT_WARNING_BYTES + 10,
      thresholdBytes: LARGE_TEXT_WARNING_BYTES,
    });

    expect(
      classifyFileOpenGuard(
        entry("other", "dump.log", LARGE_TEXT_WARNING_BYTES + 10, {
          probed: false,
        }),
      ),
    ).toEqual({
      kind: "warn_editable",
      fileKind: "text",
      sizeBytes: LARGE_TEXT_WARNING_BYTES + 10,
      thresholdBytes: LARGE_TEXT_WARNING_BYTES,
    });

    expect(
      classifyFileOpenGuard(
        entry("other", "huge.bin", MAX_EDITABLE_FILE_BYTES + 10, {
          probed: false,
        }),
      ),
    ).toEqual({
      kind: "too_large",
      sizeBytes: MAX_EDITABLE_FILE_BYTES + 10,
      maxBytes: MAX_EDITABLE_FILE_BYTES,
    });

    expect(
      classifyFileOpenGuard(
        entry("other", "binary.bin", MAX_EDITABLE_FILE_BYTES + 10),
      ),
    ).toEqual({ kind: "allow" });
    expect(classifyFileOpenGuard(entry("directory", "folder"))).toEqual({
      kind: "allow",
    });
  });

  it("classifies large data files above 50 MiB to skip auto-run", () => {
    expect(
      classifyFileOpenGuard(
        entry("data", "orders.csv", LARGE_DATA_AUTORUN_BYTES),
      ),
    ).toEqual({ kind: "allow" });

    expect(
      classifyFileOpenGuard(
        entry("data", "orders.csv", LARGE_DATA_AUTORUN_BYTES + 1),
      ),
    ).toEqual({
      kind: "warn_data",
      sizeBytes: LARGE_DATA_AUTORUN_BYTES + 1,
      thresholdBytes: LARGE_DATA_AUTORUN_BYTES,
    });
  });

  it("formats binary limits, detects Markdown extensions, and identifies client-side read-only reasons", () => {
    expect(formatBinaryLimit(LARGE_MARKDOWN_WARNING_BYTES)).toBe("256 KiB");
    expect(formatBinaryLimit(LARGE_TEXT_WARNING_BYTES)).toBe("2 MiB");
    expect(formatBinaryLimit(MAX_EDITABLE_FILE_BYTES)).toBe("16 MiB");
    expect(formatBinaryLimit(LARGE_DATA_AUTORUN_BYTES)).toBe("50 MiB");
    expect(formatBinaryLimit(1500)).toBe("1,500 B");
    expect(formatBinaryBytes(3 * 1024 * 1024)).toBe("3.0 MiB");
    expect(formatBinaryBytes(512 * 1024)).toBe("512 KiB");
    expect(formatBinaryBytes(undefined)).toBe("");

    expect(isMarkdownFileName("doc.md")).toBe(true);
    expect(isMarkdownFileName("docs/README.MD")).toBe(true);
    expect(isMarkdownFileName(".hidden.md")).toBe(true);
    expect(isMarkdownFileName(".md")).toBe(false);
    expect(isMarkdownFileName("docs/.md")).toBe(false);
    expect(isMarkdownFileName("DOC.MARKDOWN")).toBe(false);
    expect(isMarkdownFileName("notes.txt")).toBe(false);

    expect(editableWarningThresholdFor("markdown")).toBe(
      LARGE_MARKDOWN_WARNING_BYTES,
    );
    expect(editableWarningThresholdFor("text")).toBe(LARGE_TEXT_WARNING_BYTES);

    expect(isClientLargeReadOnlyReason("largeFile")).toBe(true);
    expect(isClientLargeReadOnlyReason("largeMarkdown")).toBe(true);
    expect(isClientLargeReadOnlyReason("hiddenPath")).toBe(false);
    expect(isClientLargeReadOnlyReason("executable")).toBe(false);
    expect(isClientLargeReadOnlyReason(undefined)).toBe(false);
  });
});

describe("ResultProfilerView wide-result safeguard (M4-29)", () => {
  it("shows an opt-in warning instead of synchronously profiling results above WIDE_RESULT_PROFILE_CELLS", () => {
    const colCount = 200;
    const rowCount = Math.ceil(WIDE_RESULT_PROFILE_CELLS / colCount) + 1;
    const columns: SchemaColumn[] = Array.from({ length: colCount }, (_, i) => ({
      name: `col_${i}`,
      type: "long",
    }));
    // Empty chunks with synthetic `totalRows` exercises the cell-count guard without allocating 1M values.
    const wideStore: ArrowResultStore = {
      columns,
      chunks: [],
      totalRows: rowCount,
      hasNullByCol: columns.map(() => false),
      arrowFields: columns.map(() => undefined),
    };

    render(
      <TooltipProvider>
        <ResultProfilerView
          store={wideStore}
          resultKey="run-wide:0"
          truncated={true}
          rowLimit={10_000}
        />
      </TooltipProvider>,
    );

    expect(screen.getByTestId("profiler-wide-warning")).toBeTruthy();
    expect(screen.getByTestId("profiler-meta").textContent).toContain(
      "truncated",
    );
    expect(screen.getByTestId("profiler-wide-warning").textContent).toContain(
      "200 columns",
    );
    expect(screen.queryByTestId("profiler-row-col_0")).toBeNull();

    // Clicking "Profile anyway" proceeds and renders column profiles.
    fireEvent.click(screen.getByTestId("profiler-wide-confirm"));
    expect(screen.queryByTestId("profiler-wide-warning")).toBeNull();
    expect(screen.getByTestId("profiler-row-col_0")).toBeTruthy();
  });
});
