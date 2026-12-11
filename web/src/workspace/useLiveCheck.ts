import { useCallback, useEffect, useRef, useState } from "react";
import type {
  CellDiagnostic,
  CheckRequest,
  CheckResponse,
  LetSummary,
  Runtime,
} from "../runtime/index.ts";
import {
  mapCheckResponseToCells,
  type MappedNotebookDiagnostics,
} from "./diagnosticMapping.ts";
import {
  isDataScriptSingleEditorTab,
  isNonDataScriptTab,
  type OpenTab,
} from "./types.ts";

export const DEFAULT_CHECK_DEBOUNCE_MS = 250;

export interface TabCheckState {
  readonly diagnosticsByCellId: Readonly<
    Record<string, readonly CellDiagnostic[]>
  >;
  readonly inScopeLetsByCellId: Readonly<Record<string, readonly LetSummary[]>>;
  readonly scriptDiagnostics: readonly CellDiagnostic[];
  /** In-scope `let` summaries for `.ds` script tabs (used by M4-17 Scope tab). */
  readonly scriptInScopeLets: readonly LetSummary[];
  readonly unattachedDiagnostics: readonly CellDiagnostic[];
  /** Checked text per cell id matching `diagnosticsByCellId` spans (avoids caret/preview drift while typing). */
  readonly checkedTextByCellId: Readonly<Record<string, string>>;
  /** Checked script text matching `scriptDiagnostics` spans (avoids caret/preview drift while typing). */
  readonly checkedScriptText: string;
  /** Signature of the tab content that produced these diagnostics (`null` before first check). */
  readonly checkedSignature: string | null;
  readonly checking: boolean;
  readonly checkError: string | null;
}

export const EMPTY_TAB_CHECK_STATE: TabCheckState = {
  diagnosticsByCellId: {},
  inScopeLetsByCellId: {},
  scriptDiagnostics: [],
  scriptInScopeLets: [],
  unattachedDiagnostics: [],
  checkedTextByCellId: {},
  checkedScriptText: "",
  checkedSignature: null,
  checking: false,
  checkError: null,
};

/**
 * Computes a stable content fingerprint for a tab's checkable DataScript content and path.
 * Markdown cells contribute only their `id` and `kind` (their position affects DataScript
 * `cellIndex`es, whereas editing prose text never changes compilation results).
 */
export function computeCheckSignature(tab: OpenTab): string {
  if (isNonDataScriptTab(tab)) {
    return "";
  }
  if (isDataScriptSingleEditorTab(tab)) {
    return `${tab.kind}\0${tab.path ?? ""}\0${tab.scriptText}`;
  }
  const parts = tab.cells.map((c) =>
    c.kind === "markdown"
      ? `${c.id}\x1f${c.kind}`
      : `${c.id}\x1f${c.kind}\x1f${c.text}`,
  );
  return `nb\0${tab.path ?? ""}\0${parts.join("\x1e")}`;
}

/**
 * Returns `true` iff `checkState` was computed for the exact current DataScript content of `tab`,
 * making UTF-16 `Apply fix` edits safe to apply without risking stale-offset corruption.
 */
export function canApplySuggestionForTab(
  tab: OpenTab,
  checkState: TabCheckState | undefined,
): boolean {
  if (tab.loading || tab.loadError || tab.largeFileGate || !checkState) {
    return false;
  }
  return (
    checkState.checkedSignature !== null &&
    checkState.checkedSignature === computeCheckSignature(tab)
  );
}

interface TabScheduleEntry {
  seq: number;
  hasScheduledOnce: boolean;
  lastScheduledSig: string | null;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Framework-independent debounced check scheduler managing per-tab sequences, initial-load vs.
 * edit debouncing, stale-response rejection, and explicit immediate re-checks.
 */
export class LiveCheckScheduler {
  private readonly runtime: Pick<Runtime, "check">;
  private readonly debounceMs: number;
  private readonly onStateChange: (
    tabId: string,
    updater: (prev: TabCheckState) => TabCheckState,
  ) => void;
  private readonly entries = new Map<string, TabScheduleEntry>();
  private disposed = false;

  constructor(options: {
    runtime: Pick<Runtime, "check">;
    debounceMs?: number;
    onStateChange: (
      tabId: string,
      updater: (prev: TabCheckState) => TabCheckState,
    ) => void;
  }) {
    this.runtime = options.runtime;
    this.debounceMs = options.debounceMs ?? DEFAULT_CHECK_DEBOUNCE_MS;
    this.onStateChange = options.onStateChange;
  }

  /**
   * Schedules a check for `tab` if its signature changed (or when `forceImmediate` is `true`).
   * Only the very first check for a tab or an explicit `forceImmediate` runs at `0ms`; all
   * subsequent edits debounce at `debounceMs` even if an earlier check failed or is still in flight.
   */
  schedule(tab: OpenTab, options: { forceImmediate?: boolean } = {}): void {
    if (
      this.disposed ||
      tab.loading ||
      tab.loadError ||
      tab.largeFileGate ||
      isNonDataScriptTab(tab)
    ) {
      return;
    }
    const tabId = tab.id;
    const signature = computeCheckSignature(tab);
    let entry = this.entries.get(tabId);
    if (!entry) {
      entry = {
        seq: 0,
        hasScheduledOnce: false,
        lastScheduledSig: null,
        timer: undefined,
      };
      this.entries.set(tabId, entry);
    }

    if (!options.forceImmediate && entry.lastScheduledSig === signature) {
      return;
    }

    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }

    const immediate = !entry.hasScheduledOnce || Boolean(options.forceImmediate);
    entry.hasScheduledOnce = true;
    entry.lastScheduledSig = signature;
    // Bump sequence immediately so any slower in-flight response from an earlier edit is
    // rejected even if it resolves during the debounce window.
    entry.seq += 1;
    const nextSeq = entry.seq;
    const snapshotTab = tab;
    const snapshotSig = signature;

    const dispatch = () => {
      entry.timer = undefined;
      if (this.disposed) {
        return;
      }
      const current = this.entries.get(tabId);
      if (!current || current.seq !== nextSeq) {
        return;
      }

      this.onStateChange(tabId, (prev) => ({
        ...prev,
        checking: true,
      }));

      const req: CheckRequest =
        isDataScriptSingleEditorTab(snapshotTab)
          ? {
              ...(snapshotTab.path ? { path: snapshotTab.path } : {}),
              text: snapshotTab.scriptText,
            }
          : {
              ...(snapshotTab.path ? { path: snapshotTab.path } : {}),
              cells: snapshotTab.cells.map(({ kind, text }) => ({
                kind,
                text,
              })),
            };

      void this.runtime
        .check(req)
        .then((response: CheckResponse) => {
          if (this.disposed) {
            return;
          }
          const latest = this.entries.get(tabId);
          if (!latest || latest.seq !== nextSeq) {
            return;
          }

          if (isDataScriptSingleEditorTab(snapshotTab)) {
            const mapped = mapCheckResponseToCells(response, [
              { id: snapshotTab.scriptEditorId, kind: "datascript" },
            ]);
            this.onStateChange(tabId, () => ({
              diagnosticsByCellId: {},
              inScopeLetsByCellId: {},
              scriptDiagnostics:
                mapped.diagnosticsByCellId[snapshotTab.scriptEditorId] ?? [],
              scriptInScopeLets:
                mapped.inScopeLetsByCellId[snapshotTab.scriptEditorId] ?? [],
              unattachedDiagnostics: mapped.unattachedDiagnostics,
              checkedTextByCellId: {},
              checkedScriptText: snapshotTab.scriptText,
              checkedSignature: snapshotSig,
              checking: false,
              checkError: mapped.versionMismatch,
            }));
          } else {
            const mapped: MappedNotebookDiagnostics = mapCheckResponseToCells(
              response,
              snapshotTab.cells,
            );
            const checkedTextByCellId: Record<string, string> = {};
            for (const c of snapshotTab.cells) {
              checkedTextByCellId[c.id] = c.text;
            }
            this.onStateChange(tabId, () => ({
              diagnosticsByCellId: mapped.diagnosticsByCellId,
              inScopeLetsByCellId: mapped.inScopeLetsByCellId,
              scriptDiagnostics: [],
              scriptInScopeLets: [],
              unattachedDiagnostics: mapped.unattachedDiagnostics,
              checkedTextByCellId,
              checkedScriptText: "",
              checkedSignature: snapshotSig,
              checking: false,
              checkError: mapped.versionMismatch,
            }));
          }
        })
        .catch((err: unknown) => {
          if (this.disposed) {
            return;
          }
          const latest = this.entries.get(tabId);
          if (!latest || latest.seq !== nextSeq) {
            return;
          }
          const message = err instanceof Error ? err.message : String(err);
          this.onStateChange(tabId, (prev) => ({
            ...prev,
            checking: false,
            checkError: message,
          }));
        });
    };

    if (immediate) {
      dispatch();
    } else {
      entry.timer = setTimeout(dispatch, this.debounceMs);
    }
  }

  /** Cancels timers and drops tracking for tabs that are no longer open. */
  prune(openTabIds: ReadonlySet<string>): void {
    for (const [id, entry] of this.entries) {
      if (!openTabIds.has(id)) {
        if (entry.timer !== undefined) {
          clearTimeout(entry.timer);
        }
        this.entries.delete(id);
      }
    }
  }

  /** Cancels all pending timers and ignores all in-flight responses. */
  dispose(): void {
    this.disposed = true;
    for (const entry of this.entries.values()) {
      if (entry.timer !== undefined) {
        clearTimeout(entry.timer);
      }
    }
    this.entries.clear();
  }
}

export interface UseLiveCheckOptions {
  readonly runtime: Pick<Runtime, "check">;
  readonly tabs: readonly OpenTab[];
  readonly activeTabId: string;
  /** Debounce delay for edits in milliseconds (defaults to 250ms). */
  readonly debounceMs?: number;
}

export interface LiveCheckHandle {
  readonly checkByTabId: Readonly<Record<string, TabCheckState>>;
  /** Immediately triggers a fresh check for `tabId` (e.g. after Reload from disk or Retry). */
  readonly triggerImmediateCheck: (tabId: string) => void;
}

/**
 * Runs debounced whole-notebook / script live checking (`POST /api/check`) for the active tab,
 * caching results per tab across tab switches and discarding stale out-of-order responses.
 */
export function useLiveCheck({
  runtime,
  tabs,
  activeTabId,
  debounceMs = DEFAULT_CHECK_DEBOUNCE_MS,
}: UseLiveCheckOptions): LiveCheckHandle {
  const [checkByTabId, setCheckByTabId] = useState<
    Record<string, TabCheckState>
  >({});

  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;

  const schedulerRef = useRef<LiveCheckScheduler | null>(null);

  useEffect(() => {
    const scheduler = new LiveCheckScheduler({
      runtime,
      debounceMs,
      onStateChange: (tabId, updater) => {
        setCheckByTabId((prev) => ({
          ...prev,
          [tabId]: updater(prev[tabId] ?? EMPTY_TAB_CHECK_STATE),
        }));
      },
    });
    schedulerRef.current = scheduler;
    return () => {
      scheduler.dispose();
      if (schedulerRef.current === scheduler) {
        schedulerRef.current = null;
      }
    };
  }, [runtime, debounceMs]);

  // Prune cached check state for closed tabs.
  useEffect(() => {
    const openIds = new Set(tabs.map((t) => t.id));
    schedulerRef.current?.prune(openIds);
    setCheckByTabId((prev) => {
      let changed = false;
      const next: Record<string, TabCheckState> = {};
      for (const [id, state] of Object.entries(prev)) {
        if (openIds.has(id)) {
          next[id] = state;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [tabs]);

  const triggerImmediateCheck = useCallback((tabId: string) => {
    const tab = tabsRef.current.find((t) => t.id === tabId);
    if (tab) {
      schedulerRef.current?.schedule(tab, { forceImmediate: true });
    }
  }, []);

  const activeTab = tabs.find((t) => t.id === activeTabId);
  const activeSignature =
    activeTab &&
    !activeTab.loading &&
    !activeTab.loadError &&
    !isNonDataScriptTab(activeTab)
      ? computeCheckSignature(activeTab)
      : null;

  useEffect(() => {
    if (!activeTab || activeSignature === null) {
      return;
    }
    schedulerRef.current?.schedule(activeTab);
    // Keyed on runtime, debounceMs, active tab identity, and checkable DataScript signature.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runtime, debounceMs, activeTab?.id, activeSignature]);

  return {
    checkByTabId,
    triggerImmediateCheck,
  };
}
