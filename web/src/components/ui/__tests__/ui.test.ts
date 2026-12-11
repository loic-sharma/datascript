import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BookOpen,
  Database,
  File,
  FileCode,
  FileText,
  Folder,
  FolderOpen,
  Notebook,
  Table,
} from "lucide-react";
import { describe, expect, it } from "vitest";
import { cn } from "../cn.ts";
import { getFileKindIcon, splitFileExtension } from "../FileIcon.tsx";
import { clampSplitterSize, computeSplitterKeySize } from "../splitterMath.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_SRC_DIR = path.resolve(THIS_DIR, "../../..");

describe("cn", () => {
  it("joins truthy class names and skips falsy values", () => {
    expect(cn("a", false, null, undefined, "", "b", "c")).toBe("a b c");
    expect(cn(false, undefined)).toBe("");
  });

  it("resolves conflicting Tailwind utilities including custom semantic color tokens", () => {
    expect(cn("h-7 px-3", "h-8")).toBe("px-3 h-8");
    expect(cn("w-6 h-6", "w-5 h-5")).toBe("w-5 h-5");
    expect(cn("text-[13px] text-text-primary", "text-error")).toBe(
      "text-[13px] text-error",
    );
    expect(cn("bg-surface-raised border-border-default", "bg-surface-overlay")).toBe(
      "border-border-default bg-surface-overlay",
    );
  });
});

describe("FileIcon helpers", () => {
  it("maps every workspace file kind to its approved Lucide icon", () => {
    expect(getFileKindIcon("notebook")).toBe(Notebook);
    expect(getFileKindIcon("script")).toBe(FileCode);
    expect(getFileKindIcon("data")).toBe(Table);
    expect(getFileKindIcon("directory", false)).toBe(Folder);
    expect(getFileKindIcon("directory", true)).toBe(FolderOpen);
    expect(getFileKindIcon("folder", false)).toBe(Folder);
    expect(getFileKindIcon("folder", true)).toBe(FolderOpen);
    expect(getFileKindIcon("text")).toBe(FileText);
    expect(getFileKindIcon("markdown")).toBe(BookOpen);
    expect(getFileKindIcon("other")).toBe(File);
    expect(getFileKindIcon("table")).toBe(Database);
  });

  it("splits recognized file extensions while keeping folders, dotfiles, and other files intact", () => {
    expect(splitFileExtension("sales.dsnb", "notebook")).toEqual({
      stem: "sales",
      extension: "dsnb",
    });
    expect(splitFileExtension("adhoc.v2.ds", "script")).toEqual({
      stem: "adhoc.v2",
      extension: "ds",
    });
    expect(splitFileExtension("notes.txt", "text")).toEqual({
      stem: "notes",
      extension: "txt",
    });
    expect(splitFileExtension("config.yaml", "text")).toEqual({
      stem: "config",
      extension: "yaml",
    });
    expect(splitFileExtension(".env", "text")).toEqual({
      stem: ".env",
      extension: null,
    });
    expect(splitFileExtension("Makefile", "text")).toEqual({
      stem: "Makefile",
      extension: null,
    });
    expect(
      splitFileExtension("backup.2026-12-09-production-notes", "text"),
    ).toEqual({
      stem: "backup.2026-12-09-production-notes",
      extension: null,
    });
    expect(splitFileExtension("notes.v1 draft", "text")).toEqual({
      stem: "notes.v1 draft",
      extension: null,
    });
    expect(
      splitFileExtension(
        "events_2026-09-30_export_from_segment_full.ndjson",
        "data",
      ),
    ).toEqual({
      stem: "events_2026-09-30_export_from_segment_full",
      extension: "ndjson",
    });
    expect(splitFileExtension("README.md", "markdown")).toEqual({
      stem: "README",
      extension: "md",
    });
    expect(splitFileExtension(".notes.md", "markdown")).toEqual({
      stem: ".notes",
      extension: "md",
    });
    expect(splitFileExtension("README.md", "other")).toEqual({
      stem: "README.md",
      extension: null,
    });
    expect(splitFileExtension("notebooks", "directory")).toEqual({
      stem: "notebooks",
      extension: null,
    });
    expect(splitFileExtension(".gitignore", "script")).toEqual({
      stem: ".gitignore",
      extension: null,
    });
    expect(splitFileExtension("live_events", "table")).toEqual({
      stem: "live_events",
      extension: null,
    });
  });
});

describe("Splitter math", () => {
  it("clamps and rounds sizes to [min, max]", () => {
    expect(clampSplitterSize(256.4, 160, 420)).toBe(256);
    expect(clampSplitterSize(100, 160, 420)).toBe(160);
    expect(clampSplitterSize(999, 160, 420)).toBe(420);
    expect(clampSplitterSize(Number.NaN, 160, 420)).toBe(160);
  });

  it("computes vertical keyboard steps, shift steps, Home/End, and inversion", () => {
    const base = {
      orientation: "vertical" as const,
      value: 256,
      min: 160,
      max: 420,
      step: 16,
      largeStep: 64,
    };

    expect(
      computeSplitterKeySize({ ...base, key: "ArrowRight", shiftKey: false }),
    ).toBe(272);
    expect(
      computeSplitterKeySize({ ...base, key: "ArrowLeft", shiftKey: false }),
    ).toBe(240);
    expect(
      computeSplitterKeySize({ ...base, key: "ArrowRight", shiftKey: true }),
    ).toBe(320);
    expect(
      computeSplitterKeySize({
        ...base,
        key: "ArrowLeft",
        shiftKey: false,
        inverted: true,
      }),
    ).toBe(272);
    expect(
      computeSplitterKeySize({ ...base, key: "Home", shiftKey: false }),
    ).toBe(160);
    expect(
      computeSplitterKeySize({ ...base, key: "End", shiftKey: false }),
    ).toBe(420);
    expect(
      computeSplitterKeySize({ ...base, key: "ArrowUp", shiftKey: false }),
    ).toBeNull();
  });

  it("computes horizontal keyboard steps", () => {
    const base = {
      orientation: "horizontal" as const,
      value: 200,
      min: 100,
      max: 500,
      step: 16,
      largeStep: 64,
    };
    expect(
      computeSplitterKeySize({ ...base, key: "ArrowDown", shiftKey: false }),
    ).toBe(216);
    expect(
      computeSplitterKeySize({ ...base, key: "ArrowUp", shiftKey: true }),
    ).toBe(136);
    expect(
      computeSplitterKeySize({ ...base, key: "ArrowLeft", shiftKey: false }),
    ).toBeNull();
  });
});

describe("design token hygiene", () => {
  it("forbids default Tailwind palette classes and raw color literals in all web/src/ components", () => {
    const paletteRe =
      /\b(?:bg|text|border|outline|ring|fill|stroke)-(?:(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-(?:50|100|200|300|400|500|600|700|800|900|950)|white|black)\b/;
    const rawColorRe = /#[0-9a-fA-F]{3,8}\b|\brgba?\(\s*\d+/;

    const walk = (dir: string): string[] => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      const files: string[] = [];
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "__tests__") continue;
          files.push(...walk(full));
        } else if (entry.name.endsWith(".tsx") || entry.name.endsWith(".ts")) {
          files.push(full);
        }
      }
      return files;
    };

    const sourceFiles = walk(WEB_SRC_DIR);
    expect(sourceFiles.length).toBeGreaterThan(0);
    for (const file of sourceFiles) {
      const content = fs.readFileSync(file, "utf8");
      const paletteMatch = paletteRe.exec(content);
      expect(
        paletteMatch,
        `Forbidden default Tailwind palette class "${paletteMatch?.[0]}" in ${path.relative(WEB_SRC_DIR, file)}`,
      ).toBeNull();
      if (file.endsWith(".tsx")) {
        const rawMatch = rawColorRe.exec(content);
        expect(
          rawMatch,
          `Forbidden raw color literal "${rawMatch?.[0]}" in ${path.relative(WEB_SRC_DIR, file)}`,
        ).toBeNull();
      }
    }
  });

  it("matches every dark and light token value in docs/design/DESIGN.md", () => {
    const repoRoot = path.resolve(WEB_SRC_DIR, "../..");
    const designMd = fs.readFileSync(
      path.join(repoRoot, "docs/design/DESIGN.md"),
      "utf8",
    );
    const tokensCss = fs.readFileSync(
      path.join(WEB_SRC_DIR, "styles/tokens.css"),
      "utf8",
    );

    const parseBlock = (blockText: string): Map<string, string> => {
      const map = new Map<string, string>();
      const declRe = /(--[a-z0-9-]+)\s*:\s*([^;]+);/g;
      for (const m of blockText.matchAll(declRe)) {
        map.set(m[1]!, normalizeCssValue(m[2]!));
      }
      return map;
    };

    const normalizeCssValue = (val: string): string =>
      val
        .trim()
        .toLowerCase()
        .replace(/\s+/g, " ")
        .replace(/\b0\.(\d*?)0+\b/g, (_, digits: string) =>
          digits ? `0.${digits}` : "0",
        );

    const darkBlock = tokensCss.slice(
      tokensCss.indexOf('[data-theme="dark"] {'),
      tokensCss.indexOf('[data-theme="light"] {'),
    );
    const lightBlock = tokensCss.slice(
      tokensCss.indexOf('[data-theme="light"] {'),
    );

    const darkTokens = parseBlock(darkBlock);
    const lightTokens = parseBlock(lightBlock);

    // Parse the §2.1 token table: | `--token` | `dark` | `light` |
    const rowRe = /^\|\s*`(--[a-z0-9-]+)`\s*\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|$/gm;
    const rows = [...designMd.matchAll(rowRe)];
    expect(rows.length).toBeGreaterThanOrEqual(45);

    for (const row of rows) {
      const name = row[1]!;
      const expectedDark = normalizeCssValue(row[2]!);
      const expectedLight = normalizeCssValue(row[3]!);
      expect(darkTokens.get(name), `dark token ${name}`).toBe(expectedDark);
      expect(lightTokens.get(name), `light token ${name}`).toBe(expectedLight);
    }
  });
});
