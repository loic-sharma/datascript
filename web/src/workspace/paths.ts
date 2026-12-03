import {
  formatDataScriptIdentifier,
  quoteDataScriptString,
  RESERVED_IDENTIFIERS,
} from "../components/results/identifiers.ts";
import type { Cell } from "../runtime/types.ts";

export {
  formatDataScriptIdentifier,
  quoteDataScriptString,
  RESERVED_IDENTIFIERS,
};

/**
 * Sentinel value used in Radix Select for the workspace root folder, because
 * `@radix-ui/react-select` reserves `""` for clearing a selection.
 */
export const ROOT_FOLDER_VALUE = ".";

/** Normalizes a workspace-relative POSIX directory path (`"."`, `"/"`, `""` -> `""`; `"notebooks/"` -> `"notebooks"`). */
export function normalizeWorkspaceDir(dir: string | null | undefined): string {
  if (!dir) {
    return "";
  }
  const trimmed = dir.trim().replace(/\\/g, "/");
  if (trimmed === "" || trimmed === "." || trimmed === "/") {
    return "";
  }
  const parts = trimmed.split("/").filter((seg) => seg.length > 0 && seg !== ".");
  return parts.join("/");
}

/** Returns the workspace-relative POSIX parent directory of a file path (`""` for root files or Scratchpads). */
export function dirnamePosix(filePath: string | null | undefined): string {
  if (!filePath) {
    return "";
  }
  const normalized = filePath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const slash = normalized.lastIndexOf("/");
  if (slash <= 0) {
    return "";
  }
  return normalizeWorkspaceDir(normalized.slice(0, slash));
}

/** Returns the final path segment (file name) of a workspace-relative POSIX path. */
export function basenamePosix(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/").replace(/\/+$/g, "");
  const slash = normalized.lastIndexOf("/");
  return slash === -1 ? normalized : normalized.slice(slash + 1);
}

/**
 * Computes a POSIX relative path from a directory (`fromDir`, e.g. `"notebooks"` or `""` for
 * workspace root) to a workspace-relative target path (`targetPath`, e.g. `"data/orders.parquet"`).
 *
 * Examples:
 * - `relativePosixPath("", "data/orders.parquet")` -> `"data/orders.parquet"`
 * - `relativePosixPath("notebooks", "data/orders.parquet")` -> `"../data/orders.parquet"`
 * - `relativePosixPath("notebooks/2026", "data/orders.parquet")` -> `"../../data/orders.parquet"`
 * - `relativePosixPath("notebooks", "notebooks/orders.csv")` -> `"orders.csv"`
 */
export function relativePosixPath(fromDir: string, targetPath: string): string {
  const fromSegments = normalizeWorkspaceDir(fromDir)
    .split("/")
    .filter((s) => s.length > 0);
  const rawTarget = targetPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const targetSegments = rawTarget
    .split("/")
    .filter((s) => s.length > 0 && s !== ".");

  // Resolve any internal `..` segments in targetPath when possible.
  const resolvedTarget: string[] = [];
  for (const seg of targetSegments) {
    if (
      seg === ".." &&
      resolvedTarget.length > 0 &&
      resolvedTarget[resolvedTarget.length - 1] !== ".."
    ) {
      resolvedTarget.pop();
    } else {
      resolvedTarget.push(seg);
    }
  }

  let shared = 0;
  while (
    shared < fromSegments.length &&
    shared < resolvedTarget.length &&
    fromSegments[shared] === resolvedTarget[shared] &&
    resolvedTarget[shared] !== ".."
  ) {
    shared += 1;
  }

  const upCount = fromSegments.length - shared;
  const ups = Array.from({ length: upCount }, () => "..");
  const rest = resolvedTarget.slice(shared);
  const combined = [...ups, ...rest];
  return combined.length > 0 ? combined.join("/") : ".";
}

/**
 * Returns true if the cursor offset inside `docText` is right after a clause keyword that accepts
 * a bare table name (`from `, `join `, `lookup `, `union `), excluding file reader calls like
 * `read_csv(` where a host table name is invalid.
 */
export function isHostTablePosition(
  docText: string,
  cursorOffset: number,
): boolean {
  const clamped = Math.max(0, Math.min(cursorOffset, docText.length));
  const prefix = docText.slice(0, clamped);
  return (
    /(?:^|[\s;(=])from\s+$/.test(prefix) ||
    /(?:^|[\s|])(?:join|lookup|union)\s+(?:kind\s*=\s*[A-Za-z_][A-Za-z0-9_]*\s+)?$/.test(
      prefix,
    )
  );
}

/**
 * Returns true if the cursor offset inside `docText` is already right after a keyword or reader
 * opening paren that expects a quoted source path (`from `, `join `, `lookup `, `union `, `read_*(`).
 */
export function isTablePosition(docText: string, cursorOffset: number): boolean {
  const clamped = Math.max(0, Math.min(cursorOffset, docText.length));
  const prefix = docText.slice(0, clamped);
  return (
    isHostTablePosition(docText, cursorOffset) ||
    /\bread_[A-Za-z0-9_]+\s*\(\s*$/.test(prefix)
  );
}

export interface FormatDataFileSnippetOptions {
  /** When true, generates a quick preview query (`from '<rel>' | take 100`). */
  preview?: boolean;
  /** When true (and not `preview`), generates a describe query (`from '<rel>' | describe`). */
  describe?: boolean;
  /** When true (and not `preview`/`describe`), omits the leading `from ` because the cursor is already in a table position. */
  tablePosition?: boolean;
}

/**
 * Formats the DataScript snippet inserted when interacting with a workspace data file, computing
 * `<rel>` relative to the active notebook's parent directory (or workspace root for Scratchpads).
 */
export function formatDataFileSnippet(
  activeDocumentPath: string | null | undefined,
  dataFilePath: string,
  options: FormatDataFileSnippetOptions = {},
): string {
  const fromDir = dirnamePosix(activeDocumentPath);
  const rel = relativePosixPath(fromDir, dataFilePath);
  const quoted = quoteDataScriptString(rel);
  if (options.preview) {
    return `from ${quoted} | take 100`;
  }
  if (options.describe) {
    return `from ${quoted} | describe`;
  }
  if (options.tablePosition) {
    return quoted;
  }
  return `from ${quoted}`;
}

export type SourceSnippetMode = "insert" | "preview" | "describe";

/**
 * Formats a DataScript snippet (`from '<rel>'`, `from '<rel>' | take 100`, or
 * `from '<rel>' | describe`) for either a workspace data file or an attached host table.
 */
export function formatSourceSnippet(
  activeDocumentPath: string | null | undefined,
  source:
    | { readonly kind: "file"; readonly path: string }
    | { readonly kind: "table"; readonly name: string },
  mode: SourceSnippetMode = "insert",
  options: { readonly tablePosition?: boolean } = {},
): string {
  if (source.kind === "file") {
    return formatDataFileSnippet(activeDocumentPath, source.path, {
      preview: mode === "preview",
      describe: mode === "describe",
      tablePosition: mode === "insert" && options.tablePosition,
    });
  }
  const ident = formatDataScriptIdentifier(source.name);
  if (mode === "preview") {
    return `from ${ident} | take 100`;
  }
  if (mode === "describe") {
    return `from ${ident} | describe`;
  }
  return options.tablePosition ? ident : `from ${ident}`;
}

/** Strips `//` line comments and `/* ... *\/` block comments while preserving string literals. */
export function stripDataScriptComments(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];

    // String literal (`'...'`, `"..."`, `@'...'`, `@"..."`)
    if (
      ch === "'" ||
      ch === '"' ||
      (ch === "@" && (next === "'" || next === '"'))
    ) {
      const verbatim = ch === "@";
      const quote = verbatim ? next! : ch;
      out += verbatim ? ch + quote : quote;
      i += verbatim ? 2 : 1;
      while (i < source.length) {
        const c = source[i]!;
        out += c;
        i += 1;
        if (!verbatim && c === "\\" && i < source.length) {
          out += source[i]!;
          i += 1;
          continue;
        }
        if (c === quote || c === "\n") {
          break;
        }
      }
      continue;
    }

    // Line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    // Block comment
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length) {
        if (source[i] === "*" && source[i + 1] === "/") {
          i += 2;
          break;
        }
        if (source[i] === "\n") {
          out += "\n";
        }
        i += 1;
      }
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Appends a standalone DataScript statement onto an existing `.ds` script, inserting a `;`
 * separator when the existing script does not already end with one—and placing `;` on a new
 * line when the script ends in a `//` line comment so the semicolon is never commented out.
 */
export function appendStatementToScript(
  existingText: string,
  statement: string,
): string {
  const trimmed = existingText.trimEnd();
  if (trimmed.length === 0) {
    return statement;
  }
  const stripped = stripDataScriptComments(trimmed);
  const strippedTrimmed = stripped.trimEnd();
  if (strippedTrimmed.length === 0 || strippedTrimmed.endsWith(";")) {
    return `${trimmed}\n\n${statement}`;
  }
  const lastRawLine = trimmed.slice(trimmed.lastIndexOf("\n") + 1);
  const lastStrippedLine = stripped.slice(stripped.lastIndexOf("\n") + 1);
  const endsWithLineComment =
    lastStrippedLine.trimEnd().length < lastRawLine.trimEnd().length;
  if (endsWithLineComment) {
    return `${trimmed}\n;\n\n${statement}`;
  }
  return `${trimmed};\n\n${statement}`;
}

const URI_OR_ABS_RE = /^(?:\/|[a-zA-Z]:[\\/]|[a-zA-Z][a-zA-Z0-9+.-]*:\/\/)/;

const SOURCE_PATH_RE =
  /(?:\b(?:from|join|lookup|union)\s+(?:kind\s*=\s*[A-Za-z_][A-Za-z0-9_]*\s+)?|\bread_[A-Za-z0-9_]+\s*\(\s*)(?:@'([^'\n]*)'|@"([^"\n]*)"|'((?:\\.|[^'\\\n])*)'|"((?:\\.|[^"\\\n])*)")/g;

function unescapeSimpleString(raw: string): string {
  return raw.replace(/\\(['"\\])/g, "$1");
}

/**
 * Extracts workspace-relative source file paths referenced in DataScript cells.
 * Used to produce concrete examples in the Save Scratchpad subfolder warning.
 */
export function extractRelativeSourcePaths(cells: readonly Cell[]): string[] {
  const seen = new Set<string>();
  const results: string[] = [];

  for (const cell of cells) {
    if (cell.kind !== "datascript") {
      continue;
    }
    const stripped = stripDataScriptComments(cell.text);
    SOURCE_PATH_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = SOURCE_PATH_RE.exec(stripped)) !== null) {
      const verbatimRaw = match[1] ?? match[2];
      const escapedRaw = match[3] ?? match[4];
      const value =
        verbatimRaw !== undefined
          ? verbatimRaw.trim()
          : escapedRaw !== undefined
            ? unescapeSimpleString(escapedRaw).trim()
            : "";
      if (value.length === 0 || URI_OR_ABS_RE.test(value)) {
        continue;
      }
      if (!seen.has(value)) {
        seen.add(value);
        results.push(value);
      }
    }
  }

  return results;
}

export interface RewrittenPathExample {
  readonly original: string;
  readonly updated: string;
}

export interface ScratchpadSaveWarning {
  readonly targetDir: string;
  readonly examples: readonly RewrittenPathExample[];
  readonly message: string;
}

/**
 * Returns a warning when saving a Scratchpad into a subfolder (since Scratchpad paths resolve
 * against the workspace root; WEB_UI.md §2). Returns `null` when saving to the workspace root.
 */
export function buildScratchpadSaveWarning(
  targetDir: string | null | undefined,
  cells: readonly Cell[],
): ScratchpadSaveWarning | null {
  const normalizedDir = normalizeWorkspaceDir(targetDir);
  if (normalizedDir === "") {
    return null;
  }

  const relativePaths = extractRelativeSourcePaths(cells);
  const examples: RewrittenPathExample[] = relativePaths
    .map((original) => ({
      original,
      updated: relativePosixPath(normalizedDir, original),
    }))
    .filter((entry) => entry.original !== entry.updated);

  if (examples.length > 0) {
    const first = examples[0]!;
    const suffix =
      examples.length > 1
        ? ` (and ${examples.length - 1} more path${examples.length === 2 ? "" : "s"})`
        : "";
    return {
      targetDir: normalizedDir,
      examples,
      message: `Paths in this Scratchpad are relative to the workspace root, so ${quoteDataScriptString(first.original)} would need to become ${quoteDataScriptString(first.updated)}${suffix}. Save to the root to keep them working.`,
    };
  }

  return {
    targetDir: normalizedDir,
    examples: [],
    message: `Paths in this Scratchpad resolve relative to the workspace root. Saving into ${normalizedDir}/ means relative file paths will resolve from ${normalizedDir}/ instead.`,
  };
}

export interface TabDisambiguationInput {
  readonly id: string;
  readonly path: string | null;
  readonly title: string;
}

/**
 * Computes dim folder hints (`…/archive`) for open tabs that share the same file name
 * (`DESIGN.md §6`, D-069). Unique tab names receive `null`.
 */
export function disambiguateTabHints(
  tabs: readonly TabDisambiguationInput[],
): Record<string, string | null> {
  const hints: Record<string, string | null> = {};
  const byTitle = new Map<string, TabDisambiguationInput[]>();

  for (const tab of tabs) {
    hints[tab.id] = null;
    if (!tab.path) {
      continue;
    }
    const list = byTitle.get(tab.title) ?? [];
    list.push(tab);
    byTitle.set(tab.title, list);
  }

  for (const group of byTitle.values()) {
    if (group.length < 2) {
      continue;
    }
    const dirSegments = group.map((tab) => {
      const dir = dirnamePosix(tab.path);
      return dir ? dir.split("/") : [];
    });

    // Find the shortest trailing segment count that uniquely identifies every tab in the group.
    const maxDepth = Math.max(...dirSegments.map((s) => s.length));
    for (let i = 0; i < group.length; i++) {
      const segs = dirSegments[i]!;
      if (segs.length === 0) {
        hints[group[i]!.id] = "/";
        continue;
      }
      let chosen = segs.join("/");
      for (let len = 1; len <= Math.max(1, maxDepth); len++) {
        const candidate =
          segs.length > len
            ? `…/${segs.slice(-len).join("/")}`
            : segs.join("/");
        const collides = dirSegments.some((other, j) => {
          if (j === i) return false;
          const otherCand =
            other.length > len
              ? `…/${other.slice(-len).join("/")}`
              : other.join("/");
          return otherCand === candidate;
        });
        if (!collides) {
          chosen = candidate;
          break;
        }
      }
      hints[group[i]!.id] = chosen;
    }
  }

  return hints;
}

export interface NormalizedFilePathResult {
  readonly ok: true;
  readonly path: string;
  readonly fileName: string;
}

export interface NormalizedFilePathError {
  readonly ok: false;
  readonly error: string;
}

/**
 * Validates a user-entered notebook/script file name and joins it with the chosen workspace
 * directory. Appends `.dsnb` unless the name already ends in `.dsnb` (or `.ds` when `allowScript`
 * is true), so dotted names like `sales.q3` become `sales.q3.dsnb`.
 */
export function normalizeNewWorkspaceFilePath(
  folder: string,
  rawName: string,
  options: { allowScript?: boolean } = {},
): NormalizedFilePathResult | NormalizedFilePathError {
  const trimmed = rawName.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: "Enter a file name." };
  }
  if (trimmed.includes("/") || trimmed.includes("\\")) {
    return {
      ok: false,
      error: "File name cannot contain slashes; pick a folder below instead.",
    };
  }
  if (
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.startsWith("..") ||
    trimmed.endsWith(".") ||
    trimmed.includes(":") ||
    trimmed.includes("\0")
  ) {
    return { ok: false, error: "Enter a valid file name." };
  }

  const lower = trimmed.toLowerCase();
  let fileName: string;
  if (lower.endsWith(".dsnb")) {
    fileName = `${trimmed.slice(0, -5)}.dsnb`;
  } else if (options.allowScript && lower.endsWith(".ds")) {
    fileName = `${trimmed.slice(0, -3)}.ds`;
  } else {
    fileName = `${trimmed}.dsnb`;
  }

  const stem = fileName.slice(0, fileName.lastIndexOf("."));
  if (stem.trim().length === 0) {
    return { ok: false, error: "Enter a file name before the extension." };
  }

  const normalizedDir = normalizeWorkspaceDir(folder);
  const fullPath = normalizedDir ? `${normalizedDir}/${fileName}` : fileName;
  return { ok: true, path: fullPath, fileName };
}

/** Known non-DataScript file extensions rejected upfront in the rename dialog. */
const DISALLOWED_RENAME_EXTENSIONS = new Set([
  "csv",
  "tsv",
  "parquet",
  "pq",
  "json",
  "jsonl",
  "ndjson",
  "xlsx",
  "xls",
  "xlsm",
  "ods",
  "gz",
  "zst",
  "bz2",
  "xz",
  "txt",
  "md",
  "markdown",
  "sql",
  "py",
  "rs",
  "js",
  "ts",
  "jsx",
  "tsx",
  "html",
  "xml",
  "yaml",
  "yml",
  "toml",
  "log",
  "pdf",
  "png",
  "jpg",
  "jpeg",
  "svg",
  "zip",
  "tar",
]);

/**
 * Validates a user-entered folder name and joins it with the chosen parent workspace directory.
 */
export function normalizeNewFolderPath(
  parentFolder: string,
  rawName: string,
): NormalizedFilePathResult | NormalizedFilePathError {
  const trimmed = rawName.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: "Enter a folder name." };
  }
  if (trimmed.includes("/") || trimmed.includes("\\")) {
    return {
      ok: false,
      error: "Folder name cannot contain slashes; pick a parent folder below instead.",
    };
  }
  if (
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.endsWith(".") ||
    trimmed.includes(":") ||
    trimmed.includes("\0")
  ) {
    return { ok: false, error: "Enter a valid folder name." };
  }
  const normalizedParent = normalizeWorkspaceDir(parentFolder);
  const fullPath = normalizedParent
    ? `${normalizedParent}/${trimmed}`
    : trimmed;
  return { ok: true, path: fullPath, fileName: trimmed };
}

/**
 * Validates a rename target for an existing `.dsnb` notebook, `.ds` script, or folder.
 *
 * For notebooks and scripts, preserves the current extension when the user omits an extension
 * (e.g. renaming `sales.dsnb` to `sales.q3` yields `sales.q3.dsnb`) and refuses known
 * non-`.dsnb`/`.ds` extensions upfront with clear guidance.
 */
export function normalizeRenameWorkspacePath(
  entryKind: "notebook" | "script" | "directory",
  targetFolder: string,
  rawName: string,
): NormalizedFilePathResult | NormalizedFilePathError {
  if (entryKind === "directory") {
    return normalizeNewFolderPath(targetFolder, rawName);
  }

  const trimmed = rawName.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: "Enter a file name." };
  }
  if (trimmed.includes("/") || trimmed.includes("\\")) {
    return {
      ok: false,
      error: "File name cannot contain slashes; pick a folder below instead.",
    };
  }
  if (
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.startsWith("..") ||
    trimmed.endsWith(".") ||
    trimmed.includes(":") ||
    trimmed.includes("\0")
  ) {
    return { ok: false, error: "Enter a valid file name." };
  }

  const defaultExt = entryKind === "script" ? ".ds" : ".dsnb";
  const lower = trimmed.toLowerCase();
  let fileName: string;
  if (lower.endsWith(".dsnb")) {
    fileName = `${trimmed.slice(0, -5)}.dsnb`;
  } else if (lower.endsWith(".ds")) {
    fileName = `${trimmed.slice(0, -3)}.ds`;
  } else {
    const dot = lower.lastIndexOf(".");
    if (dot > 0) {
      const maybeExt = lower.slice(dot + 1);
      if (DISALLOWED_RENAME_EXTENSIONS.has(maybeExt)) {
        return {
          ok: false,
          error: "File name must end with .dsnb or .ds.",
        };
      }
    }
    fileName = `${trimmed}${defaultExt}`;
  }

  const stem = fileName.slice(0, fileName.lastIndexOf("."));
  if (stem.trim().length === 0) {
    return { ok: false, error: "Enter a file name before the extension." };
  }

  const normalizedDir = normalizeWorkspaceDir(targetFolder);
  const fullPath = normalizedDir ? `${normalizedDir}/${fileName}` : fileName;
  return { ok: true, path: fullPath, fileName };
}

/** Formats a byte count into a compact human-readable string for tabular-nums display. */
export function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return "";
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const kb = bytes / 1024;
  if (kb < 1024) {
    return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  }
  const mb = kb / 1024;
  if (mb < 1024) {
    return `${mb < 100 ? mb.toFixed(1) : Math.round(mb)} MB`;
  }
  const gb = mb / 1024;
  return `${gb.toFixed(1)} GB`;
}
