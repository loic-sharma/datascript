import { describe, expect, it } from "vitest";
import type { FileEntry } from "../../runtime/types.ts";
import { collectQuickOpenItems } from "../QuickOpenModal.tsx";

function entry(
  path: string,
  kind: FileEntry["kind"],
  isHidden = false,
): FileEntry {
  const parts = path.split("/");
  return {
    name: parts[parts.length - 1]!,
    path,
    kind,
    sizeBytes: 128,
    isHidden,
  };
}

describe("collectQuickOpenItems", () => {
  it("collects notebooks, scripts, text files, Markdown files, data files, and host tables while excluding non-actionable files", () => {
    const entriesByDir: Readonly<Record<string, readonly FileEntry[]>> = {
      "": [
        entry("notebooks", "directory"),
        entry("data", "directory"),
        entry("README.md", "markdown"),
        entry("notes.txt", "text"),
        entry("image.png", "other"),
        entry("root_query.ds", "script"),
      ],
      notebooks: [
        entry("notebooks/sales.dsnb", "notebook"),
        entry("notebooks/overview.dsnb", "notebook"),
      ],
      data: [
        entry("data/orders.csv", "data"),
        entry("data/events.parquet", "data"),
        entry("data/readme.txt", "text"),
      ],
    };

    const items = collectQuickOpenItems(
      entriesByDir,
      ["live_metrics", "alpha_table"],
      new Set(["notebooks/sales.dsnb"]),
      ["file:data/orders.csv", "table:live_metrics"],
    );

    const ids = items.map((i) => i.id);
    expect(ids).toEqual([
      "file:data/events.parquet",
      "file:data/orders.csv",
      "file:data/readme.txt",
      "file:notebooks/overview.dsnb",
      "file:notebooks/sales.dsnb",
      "file:notes.txt",
      "file:README.md",
      "file:root_query.ds",
      "table:alpha_table",
      "table:live_metrics",
    ]);

    const sales = items.find((i) => i.id === "file:notebooks/sales.dsnb")!;
    expect(sales.isOpen).toBe(true);
    // Open files are promoted to Recent on empty query
    expect(sales.isRecent).toBe(true);
    expect(sales.dirDisplay).toBe("notebooks/");

    const overview = items.find((i) => i.id === "file:notebooks/overview.dsnb")!;
    expect(overview.isOpen).toBe(false);
    expect(overview.isRecent).toBe(false);

    const orders = items.find((i) => i.id === "file:data/orders.csv")!;
    expect(orders.isOpen).toBe(false);
    expect(orders.isRecent).toBe(true);

    const rootScript = items.find((i) => i.id === "file:root_query.ds")!;
    expect(rootScript.dirDisplay).toBe("");

    const liveTable = items.find((i) => i.id === "table:live_metrics")!;
    expect(liveTable.kind).toBe("table");
    expect(liveTable.isOpen).toBe(false);
    expect(liveTable.isRecent).toBe(true);
    expect(liveTable.dirDisplay).toBe("attached table");
  });

  it("deduplicates duplicate paths and host table names", () => {
    const dup = entry("data/orders.csv", "data");
    const items = collectQuickOpenItems(
      {
        "": [entry("data", "directory"), dup],
        data: [dup],
      },
      ["orders", "orders"],
      new Set(),
      [],
    );

    expect(items.map((i) => i.id)).toEqual([
      "file:data/orders.csv",
      "table:orders",
    ]);
  });
});
