import type { FileEntry, ReadOnlyReason } from "../runtime/types.ts";
import { basenamePosix } from "./paths.ts";

/**
 * Maximum editable file size accepted by `datascript-server` (`MAX_EDITABLE_FILE_BYTES`, 16 MiB).
 * Files above this cap are rejected with `413 Payload Too Large` and guarded client-side before
 * calling `GET /api/file` whenever `GET /api/files` reports `sizeBytes` (M4-29, WEB_UI.md §4.1–§4.2).
 */
export const MAX_EDITABLE_FILE_BYTES = 16 * 1024 * 1024;

/**
 * Empirically measured responsiveness threshold for plain text, `.ds` script, and `.dsnb` notebook
 * files in CodeMirror 6 (2 MiB). Up to 2 MiB, opening stays under ~270 ms and debounced auto-save
 * serialization stays under 40 ms; at 4 MiB+ auto-save `JSON.stringify` crosses the 50 ms long-task
 * budget (59–80 ms at 4 MiB, 144–246 ms at 8–15 MiB).
 */
export const LARGE_TEXT_WARNING_BYTES = 2 * 1024 * 1024;

/**
 * Empirically measured responsiveness threshold for rendered Markdown (`.md`) files (256 KiB).
 * `MarkdownView` (`marked` + `DOMPurify` + full DOM mount) and `OutlineView` (`marked.lexer`) stay
 * responsive up to 256 KiB (~170–270 ms main-thread block), but freeze the tab for 340–520 ms at
 * 512 KiB, 0.65–1.0 s at 1 MiB, and 1.3–2.1 s at 2 MiB. Opening as read-only plain text stays
 * fast (<120 ms, 0 ms long-task) even on multi-megabyte `.md` files.
 */
export const LARGE_MARKDOWN_WARNING_BYTES = 256 * 1024;

/**
 * Empirically measured file-size threshold above which temporary data file tabs (M4-28) skip
 * automatic execution on open (50 MiB). Narrow CSV/JSON files remain fast under D-066's 10,000-row
 * cap, but wide files (600 cols = 50.6 MiB) and large-cell files (10 cols × 1–2 KiB = 96–192 MiB)
 * take 2.5–5.7 s and block the main thread 137–466 ms decoding 10,000 rows over WebSocket.
 * Above 50 MiB, the tab still opens and loads Source Schema immediately while offering one-click
 * **Preview 100 rows** and **Run query** actions.
 */
export const LARGE_DATA_AUTORUN_BYTES = 50 * 1024 * 1024;

/**
 * Maximum cell count (`columns × rows`) automatically profiled synchronously in `ResultProfilerView`
 * (1,000,000 cells, e.g. 100 columns × 10,000 rows). Above this count (e.g. 300–600 columns ×
 * 10,000 rows, measured at 1.4–3.0 s main-thread block), the profiler shows an opt-in warning.
 */
export const WIDE_RESULT_PROFILE_CELLS = 1_000_000;

export type LargeEditableFileKind = "text" | "markdown" | "notebook" | "script";

/**
 * Extended read-only reason for open tabs: server-enforced read-only reasons (`"hiddenPath"`,
 * `"executable"`) plus client-side large-file safeguards (`"largeFile"`, `"largeMarkdown"`).
 */
export type TabReadOnlyReason = ReadOnlyReason | "largeFile" | "largeMarkdown";

export type LargeFileGate =
  | {
      readonly kind: "too_large";
      /** Known file size in bytes from `GET /api/files`, if available. */
      readonly sizeBytes?: number;
      /** Server editable file size limit in bytes (`MAX_EDITABLE_FILE_BYTES`). */
      readonly maxBytes: number;
      /** Optional server error detail when triggered by an HTTP `413` response. */
      readonly serverMessage?: string;
    }
  | {
      readonly kind: "confirm_open";
      /** Editable file category that determines warning copy and action buttons. */
      readonly fileKind: LargeEditableFileKind;
      /** File size in bytes from `GET /api/files`. */
      readonly sizeBytes: number;
      /** Guard threshold in bytes that this file exceeded. */
      readonly thresholdBytes: number;
    };

export type FileOpenDecision =
  | { readonly kind: "allow" }
  | {
      readonly kind: "too_large";
      readonly sizeBytes: number;
      readonly maxBytes: number;
    }
  | {
      readonly kind: "warn_editable";
      readonly fileKind: LargeEditableFileKind;
      readonly sizeBytes: number;
      readonly thresholdBytes: number;
    }
  | {
      readonly kind: "warn_data";
      readonly sizeBytes: number;
      readonly thresholdBytes: number;
    };

export interface ConfirmLargeFileOptions {
  /** Open the file read-only without attaching a `FileSaveQueue` (avoids auto-save stalls). */
  readonly readOnly?: boolean;
  /** For large `.md` files: open as plain-text CodeMirror instead of rendering Markdown. */
  readonly asPlainText?: boolean;
}

/**
 * Returns `true` when `nameOrPath` has a `.md` extension with a non-empty stem (case-insensitive),
 * matching `datascript_server::path_guard::is_markdown_path` and `useWorkspaceSync`.
 */
export function isMarkdownFileName(nameOrPath: string): boolean {
  const base = basenamePosix(nameOrPath).toLowerCase();
  return base.endsWith(".md") && base !== ".md";
}

/** Returns the warning threshold in bytes for the given editable file kind. */
export function editableWarningThresholdFor(kind: LargeEditableFileKind): number {
  return kind === "markdown"
    ? LARGE_MARKDOWN_WARNING_BYTES
    : LARGE_TEXT_WARNING_BYTES;
}

/**
 * Returns `true` when `reason` is a client-side large-file read-only choice (as opposed to a
 * server-enforced hidden/executable file). Used by `useWorkspaceSync` to avoid automatically
 * re-fetching multi-megabyte files on every external disk write.
 */
export function isClientLargeReadOnlyReason(
  reason: TabReadOnlyReason | undefined,
): boolean {
  return reason === "largeFile" || reason === "largeMarkdown";
}

/**
 * Formats a binary byte threshold as a concise exact label (`"256 KiB"`, `"2 MiB"`, `"16 MiB"`,
 * `"50 MiB"`), matching `datascript-server`'s `413` wording.
 */
export function formatBinaryLimit(bytes: number): string {
  const mib = 1024 * 1024;
  const kib = 1024;
  if (bytes >= mib && bytes % mib === 0) {
    return `${bytes / mib} MiB`;
  }
  if (bytes >= kib && bytes % kib === 0) {
    return `${bytes / kib} KiB`;
  }
  return `${bytes.toLocaleString("en-US")} B`;
}

/**
 * Formats a byte count using binary IEC units (`B`, `KiB`, `MiB`, `GiB`) so displayed file sizes
 * in large-file cards align cleanly with binary limits (`256 KiB`, `2 MiB`, `16 MiB`).
 */
export function formatBinaryBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return "";
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const kib = bytes / 1024;
  if (kib < 1024) {
    return `${kib < 10 ? kib.toFixed(1) : Math.round(kib)} KiB`;
  }
  const mib = kib / 1024;
  if (mib < 1024) {
    return `${mib < 100 ? mib.toFixed(1) : Math.round(mib)} MiB`;
  }
  const gib = mib / 1024;
  return `${gib.toFixed(1)} GiB`;
}

/**
 * Evaluates a `FileEntry`'s known `sizeBytes` (from `GET /api/files`) before fetching or
 * auto-running it, returning whether opening should proceed immediately, warn before opening,
 * refuse above `MAX_EDITABLE_FILE_BYTES`, or skip data-tab auto-run.
 */
export function classifyFileOpenGuard(entry: FileEntry): FileOpenDecision {
  const sizeBytes = entry.sizeBytes;
  if (
    sizeBytes === undefined ||
    !Number.isFinite(sizeBytes) ||
    sizeBytes < 0
  ) {
    return { kind: "allow" };
  }

  if (entry.kind === "data") {
    if (sizeBytes > LARGE_DATA_AUTORUN_BYTES) {
      return {
        kind: "warn_data",
        sizeBytes,
        thresholdBytes: LARGE_DATA_AUTORUN_BYTES,
      };
    }
    return { kind: "allow" };
  }

  let editableKind: LargeEditableFileKind | null = null;
  if (
    entry.kind === "text" ||
    entry.kind === "markdown" ||
    entry.kind === "notebook" ||
    entry.kind === "script"
  ) {
    editableKind = entry.kind;
  } else if (entry.kind === "other" && entry.probed === false) {
    editableKind = isMarkdownFileName(entry.name || entry.path)
      ? "markdown"
      : "text";
  }

  if (editableKind === null) {
    return { kind: "allow" };
  }

  if (sizeBytes > MAX_EDITABLE_FILE_BYTES) {
    return {
      kind: "too_large",
      sizeBytes,
      maxBytes: MAX_EDITABLE_FILE_BYTES,
    };
  }

  const thresholdBytes = editableWarningThresholdFor(editableKind);
  if (sizeBytes > thresholdBytes) {
    return {
      kind: "warn_editable",
      fileKind: editableKind,
      sizeBytes,
      thresholdBytes,
    };
  }

  return { kind: "allow" };
}
