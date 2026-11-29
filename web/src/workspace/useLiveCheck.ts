import { useCallback, useEffect, useRef, useState } from "react";
import type {
  CellDiagnostic,
  CheckRequest,
  LetSummary,
  Runtime,
} from "../runtime/index.ts";
import {
  mapCheckResponseToCells,
  type MappedNotebookDiagnostics,
} from "./diagnosticMapping.ts";
import type { OpenTab } from "./types.ts";

export const DEFAULT_CHECK_DEBOUNCE_MS = 250;

export interface TabCheckState {
  readonly diagnosticsByCellId: Readonly<
    Record<string, readonly CellDiagnostic[]>
  >;
  readonly inScopeLetsByCellId: Readonly<Record<string, readonly LetSummary[]>>;
  readonly scriptDiagnostics: readonly CellDiagnostic[];
  readonly unattachedDiagnostics: readonly CellDiagnostic[];
  /** Signature of the tab content that produced these diagnostics (`null` before first check). */
  readonly checkedSignature: string | null;
  readonly checking: boolean;
  readonly checkError: string | null;
}

export const EMPTY_TAB_CHECK_STATE: TabCheckState = {
  diagnosticsByCellId: {},
  inScopeLetsByCellId: {},
  scriptDiagnostics: [],
  unattachedDiagnostics: [],
  checkedSignature: null,
  checking: false,
  checkError: null,
};

/** Computes a stable content fingerprint for a tab's checkable DataScript content and path. */
export function computeCheckSignature(tab: OpenTab): string {
  if (tab.kind === "script") {
    return `script\0${tab.path ?? ""}\0${tab.scriptText}`;
  }
  // Include cell IDs, kinds, and texts so reordering, kind-switching, or editing triggers re-check.
  const parts = tab.cells.map((c) => `${c.id}\x1f${c.kind}\x1f${c.text}`);
  return `nb\0${tab.path ?? ""}\0${parts.join("\x1e")}`;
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
  /** Immediately triggers a fresh check for `tabId` (e.g. after Reload from disk). */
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
  const [forceCounter, setForceCounter] = useState(0);

  // Per-tab monotonic sequence number to drop stale responses.
  const seqByTabRef = useRef<Map<string, number>>(new Map());
  // Last successfully checked signature per tab so switching tabs doesn't redundantly re-check unchanged docs.
  const checkedSigByTabRef = useRef<Map<string, string>>(new Map());
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== undefined) {
        clearTimeout(timerRef.current);
      }
    };
  }, []);

  // Prune cached check state for closed tabs.
  useEffect(() => {
    const openIds = new Set(tabs.map((t) => t.id));
    for (const id of seqByTabRef.current.keys()) {
      if (!openIds.has(id)) {
        seqByTabRef.current.delete(id);
        checkedSigByTabRef.current.delete(id);
      }
    }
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
    checkedSigByTabRef.current.delete(tabId);
    setForceCounter((c) => c + 1);
  }, []);

  const activeTab = tabs.find((t) => t.id === activeTabId);
  const activeSignature =
    activeTab && !activeTab.loading && !activeTab.loadError
      ? computeCheckSignature(activeTab)
      : null;

  useEffect(() => {
    if (timerRef.current !== undefined) {
      clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }

    if (!activeTab || activeSignature === null) {
      return;
    }

    const tabId = activeTab.id;
    const prevCheckedSig = checkedSigByTabRef.current.get(tabId);
    if (prevCheckedSig === activeSignature) {
      return;
    }

    // Check immediately when opening a tab for the first time; debounce subsequent edits.
    const delay = prevCheckedSig === undefined ? 0 : debounceMs;
    const snapshotTab = activeTab;
    const snapshotSig = activeSignature;

    // Bump sequence immediately when scheduling a new check so any slower in-flight response
    // from an earlier edit/reorder is rejected even if it resolves during the debounce window.
    const nextSeq = (seqByTabRef.current.get(tabId) ?? 0) + 1;
    seqByTabRef.current.set(tabId, nextSeq);

    const runCheck = () => {
      if (seqByTabRef.current.get(tabId) !== nextSeq) {
        return;
      }

      setCheckByTabId((prev) => ({
        ...prev,
        [tabId]: {
          ...(prev[tabId] ?? EMPTY_TAB_CHECK_STATE),
          checking: true,
        },
      }));

      const req: CheckRequest =
        snapshotTab.kind === "script"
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

      void runtime
        .check(req)
        .then((response) => {
          if (!mountedRef.current) {
            return;
          }
          if (seqByTabRef.current.get(tabId) !== nextSeq) {
            return;
          }

          checkedSigByTabRef.current.set(tabId, snapshotSig);

          if (snapshotTab.kind === "script") {
            const mapped = mapCheckResponseToCells(response, [
              { id: snapshotTab.scriptEditorId, kind: "datascript" },
            ]);
            setCheckByTabId((prev) => ({
              ...prev,
              [tabId]: {
                diagnosticsByCellId: {},
                inScopeLetsByCellId: {},
                scriptDiagnostics:
                  mapped.diagnosticsByCellId[snapshotTab.scriptEditorId] ?? [],
                unattachedDiagnostics: mapped.unattachedDiagnostics,
                checkedSignature: snapshotSig,
                checking: false,
                checkError: mapped.versionMismatch,
              },
            }));
          } else {
            const mapped: MappedNotebookDiagnostics = mapCheckResponseToCells(
              response,
              snapshotTab.cells,
            );
            setCheckByTabId((prev) => ({
              ...prev,
              [tabId]: {
                diagnosticsByCellId: mapped.diagnosticsByCellId,
                inScopeLetsByCellId: mapped.inScopeLetsByCellId,
                scriptDiagnostics: [],
                unattachedDiagnostics: mapped.unattachedDiagnostics,
                checkedSignature: snapshotSig,
                checking: false,
                checkError: mapped.versionMismatch,
              },
            }));
          }
        })
        .catch((err: unknown) => {
          if (!mountedRef.current) {
            return;
          }
          if (seqByTabRef.current.get(tabId) !== nextSeq) {
            return;
          }
          const message = err instanceof Error ? err.message : String(err);
          setCheckByTabId((prev) => ({
            ...prev,
            [tabId]: {
              ...(prev[tabId] ?? EMPTY_TAB_CHECK_STATE),
              checking: false,
              checkError: message,
            },
          }));
        });
    };

    if (delay === 0) {
      runCheck();
    } else {
      timerRef.current = setTimeout(runCheck, delay);
    }

    return () => {
      if (timerRef.current !== undefined) {
        clearTimeout(timerRef.current);
        timerRef.current = undefined;
      }
    };
    // Keyed on active tab identity, checkable signature, and explicit force counter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runtime, activeTab?.id, activeSignature, debounceMs, forceCounter]);

  return {
    checkByTabId,
    triggerImmediateCheck,
  };
}
