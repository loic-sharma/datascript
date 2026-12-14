import { createHash } from "node:crypto";
import { tableFromArrays, tableToIPC } from "apache-arrow";
import { describe, expect, it, vi } from "vitest";
import {
  IndexedDbOutputCache,
  ServerRuntime,
  decodeCachedCellFrame,
  decodeLookupBatchFrame,
  encodeCachedCellFrame,
  matchCellsToCachedEntries,
  sha256Hex,
  type CachedEntryCandidate,
  type CachedOutputPutRequest,
} from "../index.ts";
import { computeAllCellRunFingerprints } from "../../workspace/statementAnalysis.ts";
import type { Cell } from "../types.ts";

// ---------------------------------------------------------------------------
// Minimal in-memory `IDBFactory` mock for testing IndexedDbOutputCache LRU,
// QuotaExceededError recovery, and I/O failures deterministically in Vitest.
// ---------------------------------------------------------------------------

interface MockIdbBehavior {
  openError?: Error;
  failNextPutsWithQuota?: number;
  failAllPutsWithError?: Error;
  failTransactions?: boolean;
  supportKeyCursor?: boolean;
  blockNextOpens?: number;
  emitSuccessAfterBlocked?: boolean;
}

function createMockIndexedDB(behavior: MockIdbBehavior = {}) {
  const databases = new Map<
    string,
    {
      version: number;
      stores: Map<
        string,
        {
          keyPath: string;
          records: Map<string, Record<string, unknown>>;
          indexes: Map<string, string | string[]>;
        }
      >;
    }
  >();
  const keyCursorCalls: Array<{
    indexName: string;
    query: unknown;
    direction: IDBCursorDirection;
  }> = [];
  const openCursorCalls: Array<{
    indexName: string;
    query: unknown;
    direction: IDBCursorDirection;
  }> = [];
  const openedConnections: Array<{
    close: ReturnType<typeof vi.fn>;
    triggerVersionChange: () => void;
  }> = [];
  let openCount = 0;

  function makeRequest<T>(executor: () => T): IDBRequest<T> {
    const req: Record<string, unknown> = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
    };
    queueMicrotask(() => {
      try {
        req.result = executor();
        if (typeof req.onsuccess === "function") {
          (req.onsuccess as () => void)();
        }
      } catch (err) {
        req.error = err;
        if (typeof req.onerror === "function") {
          (req.onerror as () => void)();
        }
      }
    });
    return req as unknown as IDBRequest<T>;
  }

  function extractIndexKey(
    rec: Record<string, unknown>,
    keyPath: string | string[],
  ): unknown {
    if (Array.isArray(keyPath)) {
      return keyPath.map((k) => rec[k]);
    }
    return rec[keyPath];
  }

  function keysEqual(a: unknown, b: unknown): boolean {
    if (Array.isArray(a) && Array.isArray(b)) {
      return a.length === b.length && a.every((v, i) => v === b[i]);
    }
    return a === b;
  }

  function compareKeys(a: unknown, b: unknown): number {
    if (typeof a === "number" && typeof b === "number") {
      return a - b;
    }
    if (typeof a === "string" && typeof b === "string") {
      return a < b ? -1 : a > b ? 1 : 0;
    }
    if (Array.isArray(a) && Array.isArray(b)) {
      const len = Math.min(a.length, b.length);
      for (let i = 0; i < len; i += 1) {
        const cmp = compareKeys(a[i], b[i]);
        if (cmp !== 0) {
          return cmp;
        }
      }
      return a.length - b.length;
    }
    return 0;
  }

  function makeStoreHandle(
    storeState: {
      keyPath: string;
      records: Map<string, Record<string, unknown>>;
      indexes: Map<string, string | string[]>;
    },
    pendingDeletes?: string[],
    pendingPuts?: Record<string, unknown>[],
  ) {
    return {
      indexNames: {
        contains: (idxName: string) => storeState.indexes.has(idxName),
      },
      createIndex: (idxName: string, keyPath: string | string[]) => {
        storeState.indexes.set(idxName, keyPath);
      },
      getAll: () =>
        makeRequest(() =>
          [...storeState.records.values()].map((r) => ({ ...r })),
        ),
      delete: (key: string) => {
        pendingDeletes?.push(key);
        return makeRequest(() => undefined);
      },
      put: (val: Record<string, unknown>) => {
        pendingPuts?.push({ ...val });
        return makeRequest(() => val[storeState.keyPath]);
      },
      index: (idxName: string) => {
        const keyPath = storeState.indexes.get(idxName)!;
        const collectOrdered = (
          query?: unknown,
          direction: IDBCursorDirection = "next",
        ) => {
          const matching = [...storeState.records.values()]
            .filter(
              (r) =>
                query === undefined ||
                query === null ||
                keysEqual(extractIndexKey(r, keyPath), query),
            )
            .map((r) => ({
              key: extractIndexKey(r, keyPath),
              value: { ...r },
            }))
            .sort((a, b) => compareKeys(a.key, b.key));
          if (direction === "prev" || direction === "prevunique") {
            matching.reverse();
          }
          return matching[0] ?? null;
        };
        return {
          getAll: (query?: unknown) =>
            makeRequest(() =>
              [...storeState.records.values()]
                .filter(
                  (r) =>
                    query === undefined ||
                    keysEqual(extractIndexKey(r, keyPath), query),
                )
                .map((r) => ({ ...r })),
            ),
          ...(behavior.supportKeyCursor
            ? {
                openKeyCursor: (
                  query?: unknown,
                  direction: IDBCursorDirection = "next",
                ) => {
                  keyCursorCalls.push({ indexName: idxName, query, direction });
                  return makeRequest(() => {
                    const top = collectOrdered(query, direction);
                    return top ? { key: top.key } : null;
                  });
                },
              }
            : {}),
          openCursor: (
            query?: unknown,
            direction: IDBCursorDirection = "next",
          ) => {
            openCursorCalls.push({ indexName: idxName, query, direction });
            return makeRequest(() => collectOrdered(query, direction));
          },
        };
      },
    };
  }

  const factory: IDBFactory = {
    open(name: string, requestedVersion = 1) {
      openCount += 1;
      const req: Record<string, unknown> = {
        result: undefined,
        error: null,
        transaction: null,
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
        onblocked: null,
      };
      queueMicrotask(() => {
        if (behavior.openError) {
          req.error = behavior.openError;
          if (typeof req.onerror === "function") {
            (req.onerror as () => void)();
          }
          return;
        }
        let dbState = databases.get(name);
        const needsUpgrade = !dbState || requestedVersion > dbState.version;
        if (!dbState) {
          dbState = { version: 0, stores: new Map() };
          databases.set(name, dbState);
        }

        const closeSpy = vi.fn();
        const dbObj: Record<string, unknown> = {
          onversionchange: null,
          objectStoreNames: {
            contains: (s: string) => dbState!.stores.has(s),
          },
          createObjectStore: (s: string, opts?: { keyPath?: string }) => {
            const storeState = {
              keyPath: opts?.keyPath ?? "id",
              records: new Map<string, Record<string, unknown>>(),
              indexes: new Map<string, string | string[]>(),
            };
            dbState!.stores.set(s, storeState);
            return makeStoreHandle(storeState);
          },
          transaction: (storeName: string) => {
            const storeState = dbState!.stores.get(storeName)!;
            const pendingDeletes: string[] = [];
            const pendingPuts: Record<string, unknown>[] = [];
            let txError: unknown = null;
            let settled = false;

            const tx: Record<string, unknown> = {
              error: null,
              oncomplete: null,
              onerror: null,
              onabort: null,
              objectStore: () =>
                makeStoreHandle(storeState, pendingDeletes, pendingPuts),
            };

            const finalize = () => {
              if (settled) {
                return;
              }
              settled = true;
              if (behavior.failTransactions) {
                txError = new Error("Simulated IndexedDB transaction failure");
              } else if (pendingPuts.length > 0) {
                if (
                  behavior.failNextPutsWithQuota &&
                  behavior.failNextPutsWithQuota > 0
                ) {
                  behavior.failNextPutsWithQuota -= 1;
                  const err = new Error("Storage quota exceeded");
                  err.name = "QuotaExceededError";
                  txError = err;
                } else if (behavior.failAllPutsWithError) {
                  txError = behavior.failAllPutsWithError;
                }
              }

              if (txError) {
                tx.error = txError;
                if (typeof tx.onerror === "function") {
                  (tx.onerror as () => void)();
                }
                return;
              }
              for (const k of pendingDeletes) {
                storeState.records.delete(k);
              }
              for (const rec of pendingPuts) {
                storeState.records.set(String(rec[storeState.keyPath]), rec);
              }
              if (typeof tx.oncomplete === "function") {
                (tx.oncomplete as () => void)();
              }
            };

            // Finalize after queued request microtasks have flushed.
            setTimeout(finalize, 0);
            return tx as unknown as IDBTransaction;
          },
          close: closeSpy,
        };

        openedConnections.push({
          close: closeSpy,
          triggerVersionChange: () => {
            if (typeof dbObj.onversionchange === "function") {
              (dbObj.onversionchange as () => void)();
            }
          },
        });

        req.result = dbObj;
        if (behavior.blockNextOpens && behavior.blockNextOpens > 0) {
          behavior.blockNextOpens -= 1;
          if (typeof req.onblocked === "function") {
            (req.onblocked as () => void)();
          }
          if (behavior.emitSuccessAfterBlocked && typeof req.onsuccess === "function") {
            (req.onsuccess as () => void)();
          }
          return;
        }
        if (needsUpgrade) {
          dbState.version = requestedVersion;
          req.transaction = {
            objectStore: (s: string) => makeStoreHandle(dbState!.stores.get(s)!),
          };
          if (typeof req.onupgradeneeded === "function") {
            (req.onupgradeneeded as () => void)();
          }
          req.transaction = null;
        }
        if (typeof req.onsuccess === "function") {
          (req.onsuccess as () => void)();
        }
      });
      return req as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;

  return {
    factory,
    keyCursorCalls,
    openCursorCalls,
    openedConnections,
    getOpenCount: () => openCount,
    getRawRecords(dbName = "datascript-output-cache"): Map<string, Record<string, unknown>> {
      return databases.get(dbName)?.stores.get("entries")?.records ?? new Map();
    },
  };
}

function makeArrowIpcBytes(rows: { id: number[]; label: string[] }): Uint8Array {
  const table = tableFromArrays({
    id: new Int32Array(rows.id),
    label: rows.label,
  });
  return tableToIPC(table, "stream");
}

function makePutRequest(
  overrides: Partial<CachedOutputPutRequest> = {},
): CachedOutputPutRequest {
  const batch = makeArrowIpcBytes({ id: [1, 2], label: ["alpha", "beta"] });
  return {
    path: "notebooks/sales.dsnb",
    fingerprintHash: sha256Hex("\x1dfrom 'orders.csv' | take 2"),
    cellIndex: 0,
    cachedAtMs: 1_733_800_000_000,
    mode: "cell",
    nowMicros: 1_733_800_000_000_000,
    rowLimit: 10_000,
    durationMs: 25,
    bindingsCount: 0,
    diagnostics: [],
    results: [
      {
        statementIndex: 0,
        sourceCount: 2,
        columns: [
          { name: "id", type: "int" },
          { name: "label", type: "string" },
        ],
        render: {
          kind: "columnchart",
          x: "label",
          y: ["id"],
          title: "Counts",
          legend: "visible",
          stacking: "default",
        },
        rows: 2,
        truncated: false,
        durationMs: 24,
        diagnostics: [],
        batches: [batch],
      },
    ],
    ...overrides,
  };
}

function buildLookupBatchFrame(
  entries: readonly { cellIndex: number; payload: Uint8Array }[],
): ArrayBuffer {
  const magic = new TextEncoder().encode("DSBATCH1");
  let total = 12;
  for (const e of entries) {
    total += 8 + e.payload.byteLength;
  }
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  out.set(magic, 0);
  view.setUint32(8, entries.length, false);
  let cursor = 12;
  for (const e of entries) {
    view.setUint32(cursor, e.cellIndex, false);
    view.setUint32(cursor + 4, e.payload.byteLength, false);
    cursor += 8;
    out.set(e.payload, cursor);
    cursor += e.payload.byteLength;
  }
  return out.buffer;
}

describe("sha256Hex", () => {
  it("matches standard FIPS 180-4 SHA-256 test vectors", () => {
    expect(sha256Hex("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(
      sha256Hex(
        "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
      ),
    ).toBe(
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    );
    // UTF-8 multi-byte string verified against Node's OpenSSL SHA-256.
    const utf8Expected = createHash("sha256").update("café 🚀", "utf8").digest("hex");
    expect(sha256Hex("café 🚀")).toBe(utf8Expected);
  });
});

describe("DSCACHE1 & DSBATCH1 binary cache serialization", () => {
  it("round-trips metadata, RenderSpec, multi-statement Arrow IPC chunks, and let-only runs", () => {
    const req = makePutRequest({
      activeCellIndices: [2, 4],
      cellIndex: 2,
      results: [
        {
          statementIndex: 0,
          sourceCount: 1,
          columns: [
            { name: "id", type: "int" },
            { name: "label", type: "string" },
          ],
          render: {
            kind: "timechart",
            x: "label",
            y: ["id"],
            title: "Trend",
            legend: "hidden",
          },
          rows: 2,
          truncated: true,
          durationMs: 12,
          diagnostics: [],
          batches: [makeArrowIpcBytes({ id: [1, 2], label: ["a", "b"] })],
        },
        {
          statementIndex: 1,
          sourceCount: 0,
          columns: [{ name: "empty", type: "string" }],
          rows: 0,
          truncated: false,
          durationMs: 1,
          diagnostics: [],
          batches: [],
        },
      ],
    });

    const frame = encodeCachedCellFrame(req);
    const decoded = decodeCachedCellFrame(frame);

    expect(decoded.meta.path).toBe("notebooks/sales.dsnb");
    expect(decoded.meta.cellIndex).toBe(2);
    expect(decoded.meta.activeCellIndices).toEqual([2, 4]);
    expect(decoded.meta.rowLimit).toBe(10_000);
    expect(decoded.meta.results).toHaveLength(2);
    expect(decoded.meta.results[0]!.render?.title).toBe("Trend");
    expect(decoded.meta.results[0]!.batchChunkStart).toBe(0);
    expect(decoded.meta.results[0]!.batchChunkCount).toBe(1);
    expect(decoded.meta.results[1]!.batchChunkStart).toBe(1);
    expect(decoded.meta.results[1]!.batchChunkCount).toBe(0);
    expect(decoded.chunks).toHaveLength(1);

    // Batch lookup decode round-trip.
    const batchBuf = buildLookupBatchFrame([{ cellIndex: 5, payload: frame }]);
    const matches = decodeLookupBatchFrame(batchBuf);
    expect(matches).toHaveLength(1);
    expect(matches[0]!.cellIndex).toBe(5);
    expect(matches[0]!.meta).toEqual(decoded.meta);
    expect(matches[0]!.chunks).toHaveLength(1);
  });

  it("rejects corrupt magic, truncated frames, and trailing bytes", () => {
    const frame = encodeCachedCellFrame(makePutRequest());

    const badMagic = frame.slice();
    badMagic[0] = 0x00;
    expect(() => decodeCachedCellFrame(badMagic)).toThrow(/magic/i);
    expect(() => decodeCachedCellFrame(frame.subarray(0, 10))).toThrow(/truncated/i);

    const trailing = new Uint8Array(frame.byteLength + 2);
    trailing.set(frame);
    expect(() => decodeCachedCellFrame(trailing)).toThrow(/trailing/i);

    expect(() => decodeLookupBatchFrame(new Uint8Array(4))).toThrow(/truncated/i);
  });
});

describe("matchCellsToCachedEntries — insert, delete, reorder, and duplicate identical cells", () => {
  it("preserves outputs across Markdown insertion, query insertion, deletion, and cell reordering", () => {
    const initialCells: Cell[] = [
      { kind: "datascript", text: "let limit_n = 5;" },
      { kind: "datascript", text: "from 'orders.csv' | take limit_n" },
      { kind: "datascript", text: "from 'customers.csv' | take 3" },
    ];
    const initialFps = computeAllCellRunFingerprints(initialCells).map((f) =>
      sha256Hex(f),
    );
    const candidates: CachedEntryCandidate[] = [
      { entryId: "let-cell", fingerprintHash: initialFps[0]!, cellIndex: 0, accessSeq: 1 },
      { entryId: "orders-cell", fingerprintHash: initialFps[1]!, cellIndex: 1, accessSeq: 2 },
      { entryId: "customers-cell", fingerprintHash: initialFps[2]!, cellIndex: 2, accessSeq: 3 },
    ];

    // Insert Markdown at top, insert a new query cell in between, and reorder customers above orders.
    const editedCells: Cell[] = [
      { kind: "markdown", text: "# Overview" },
      { kind: "datascript", text: "let limit_n = 5;" },
      { kind: "datascript", text: "from 'customers.csv' | take 3" },
      { kind: "datascript", text: "from 'orders.csv' | count" }, // brand new
      { kind: "datascript", text: "from 'orders.csv' | take limit_n" },
    ];
    const editedFps = computeAllCellRunFingerprints(editedCells);
    const requested = editedCells
      .map((c, idx) =>
        c.kind === "datascript"
          ? { cellIndex: idx, fingerprintHash: sha256Hex(editedFps[idx]!) }
          : null,
      )
      .filter((x): x is NonNullable<typeof x> => x !== null);

    const matched = matchCellsToCachedEntries(requested, candidates);
    expect(matched).toEqual([
      { cellIndex: 1, entryId: "let-cell" },
      { cellIndex: 2, entryId: "customers-cell" },
      { cellIndex: 4, entryId: "orders-cell" },
    ]);
  });

  it("invalidates downstream cells when an upstream let changes", () => {
    const before: Cell[] = [
      { kind: "datascript", text: "let limit_n = 5;" },
      { kind: "datascript", text: "from 'orders.csv' | take limit_n" },
    ];
    const beforeFps = computeAllCellRunFingerprints(before).map(sha256Hex);
    const candidates: CachedEntryCandidate[] = [
      { entryId: "e0", fingerprintHash: beforeFps[0]!, cellIndex: 0, accessSeq: 1 },
      { entryId: "e1", fingerprintHash: beforeFps[1]!, cellIndex: 1, accessSeq: 2 },
    ];

    const after: Cell[] = [
      { kind: "datascript", text: "let limit_n = 10;" },
      { kind: "datascript", text: "from 'orders.csv' | take limit_n" },
    ];
    const afterFps = computeAllCellRunFingerprints(after).map(sha256Hex);
    const matched = matchCellsToCachedEntries(
      [
        { cellIndex: 0, fingerprintHash: afterFps[0]! },
        { cellIndex: 1, fingerprintHash: afterFps[1]! },
      ],
      candidates,
    );
    expect(matched).toEqual([]);
  });

  it("disambiguates duplicate identical cells across shift, partial run, and deletion", () => {
    const fpDup = sha256Hex("\x1dfrom 'orders.csv' | take 5");
    const twoCached: CachedEntryCandidate[] = [
      { entryId: "dup-first", fingerprintHash: fpDup, cellIndex: 0, accessSeq: 1 },
      { entryId: "dup-second", fingerprintHash: fpDup, cellIndex: 1, accessSeq: 2 },
    ];

    // Shift both down by 1 (insert at top): must preserve order, not swap index 1.
    expect(
      matchCellsToCachedEntries(
        [
          { cellIndex: 1, fingerprintHash: fpDup },
          { cellIndex: 2, fingerprintHash: fpDup },
        ],
        twoCached,
      ),
    ).toEqual([
      { cellIndex: 1, entryId: "dup-first" },
      { cellIndex: 2, entryId: "dup-second" },
    ]);

    // Only the second identical cell was run: unchanged reload pins it to cell 1.
    expect(
      matchCellsToCachedEntries(
        [
          { cellIndex: 0, fingerprintHash: fpDup },
          { cellIndex: 1, fingerprintHash: fpDup },
        ],
        [{ entryId: "only-second", fingerprintHash: fpDup, cellIndex: 1, accessSeq: 5 }],
      ),
    ).toEqual([{ cellIndex: 1, entryId: "only-second" }]);

    // First duplicate replaced with another query so only cell 1 remains: exact index 1 wins.
    expect(
      matchCellsToCachedEntries(
        [{ cellIndex: 1, fingerprintHash: fpDup }],
        twoCached,
      ),
    ).toEqual([{ cellIndex: 1, entryId: "dup-second" }]);

    // One duplicate shifted far away with equidistant candidates: higher accessSeq breaks tie.
    expect(
      matchCellsToCachedEntries(
        [{ cellIndex: 3, fingerprintHash: fpDup }],
        [
          { entryId: "older", fingerprintHash: fpDup, cellIndex: 1, accessSeq: 1 },
          { entryId: "newer", fingerprintHash: fpDup, cellIndex: 5, accessSeq: 9 },
        ],
      ),
    ).toEqual([{ cellIndex: 3, entryId: "newer" }]);
  });
});

describe("IndexedDbOutputCache — LRU eviction, quota recovery, and IO fallback", () => {
  it("evicts least-recently-used entries when exceeding byte or entry-count budgets", async () => {
    const mock = createMockIndexedDB();
    const fp1 = sha256Hex("cell-1");
    const fp2 = sha256Hex("cell-2");
    const fp3 = sha256Hex("cell-3");
    const req1 = makePutRequest({ fingerprintHash: fp1, cellIndex: 0 });
    const req2 = makePutRequest({ fingerprintHash: fp2, cellIndex: 1 });
    const req3 = makePutRequest({ fingerprintHash: fp3, cellIndex: 2 });
    const singleSize = encodeCachedCellFrame(req1).byteLength;

    const cache = new IndexedDbOutputCache({
      indexedDB: mock.factory,
      maxBytes: singleSize * 2 + 16,
      maxEntries: 10,
    });

    await cache.put(req1);
    await cache.put(req2);

    // Touch cell 1 via lookup so cell 2 becomes LRU.
    const hit1 = await cache.lookup({
      path: req1.path,
      cells: [{ cellIndex: 0, fingerprintHash: fp1 }],
    });
    expect(hit1).toHaveLength(1);

    // Inserting cell 3 evicts cell 2 and keeps cells 1 & 3.
    await cache.put(req3);
    const after = await cache.lookup({
      path: req1.path,
      cells: [
        { cellIndex: 0, fingerprintHash: fp1 },
        { cellIndex: 1, fingerprintHash: fp2 },
        { cellIndex: 2, fingerprintHash: fp3 },
      ],
    });
    expect(after.map((m) => m.cellIndex)).toEqual([0, 2]);
  });

  it("preserves global LRU ordering across page reloads and multiple notebook paths", async () => {
    const mock = createMockIndexedDB();
    const fpA = sha256Hex("nb-a-cell-0");
    const fpB = sha256Hex("nb-b-cell-0");
    const fpC = sha256Hex("nb-c-cell-0");
    const fpD = sha256Hex("nb-d-cell-0");

    const session1 = new IndexedDbOutputCache({
      indexedDB: mock.factory,
      maxEntries: 3,
      maxBytes: 10 * 1024 * 1024,
    });

    // Populate three distinct notebooks: accessSeq = 1 (A), 2 (B), 3 (C).
    await session1.put(
      makePutRequest({ path: "notebooks/a.dsnb", fingerprintHash: fpA, cellIndex: 0 }),
    );
    await session1.put(
      makePutRequest({ path: "notebooks/b.dsnb", fingerprintHash: fpB, cellIndex: 0 }),
    );
    await session1.put(
      makePutRequest({ path: "notebooks/c.dsnb", fingerprintHash: fpC, cellIndex: 0 }),
    );
    await session1.close();

    // Simulate a page reload with a brand-new IndexedDbOutputCache instance against the same IDB.
    const session2 = new IndexedDbOutputCache({
      indexedDB: mock.factory,
      maxEntries: 3,
      maxBytes: 10 * 1024 * 1024,
    });

    // Reopen the oldest notebook (a.dsnb, accessSeq = 1). Its bumped accessSeq must exceed
    // untouched b.dsnb (2) and c.dsnb (3) globally.
    const hitA = await session2.lookup({
      path: "notebooks/a.dsnb",
      cells: [{ cellIndex: 0, fingerprintHash: fpA }],
    });
    expect(hitA).toHaveLength(1);

    const recordA = [...mock.getRawRecords().values()].find(
      (r) => r.path === "notebooks/a.dsnb",
    );
    expect(Number(recordA?.accessSeq)).toBeGreaterThan(3);

    // Putting a fourth notebook must evict b.dsnb (the true LRU entry), keeping a.dsnb, c.dsnb, d.dsnb.
    await session2.put(
      makePutRequest({ path: "notebooks/d.dsnb", fingerprintHash: fpD, cellIndex: 0 }),
    );

    const remainingPaths = [...mock.getRawRecords().values()]
      .map((r) => String(r.path))
      .sort();
    expect(remainingPaths).toEqual([
      "notebooks/a.dsnb",
      "notebooks/c.dsnb",
      "notebooks/d.dsnb",
    ]);

    expect(
      await session2.lookup({
        path: "notebooks/a.dsnb",
        cells: [{ cellIndex: 0, fingerprintHash: fpA }],
      }),
    ).toHaveLength(1);
    expect(
      await session2.lookup({
        path: "notebooks/b.dsnb",
        cells: [{ cellIndex: 0, fingerprintHash: fpB }],
      }),
    ).toHaveLength(0);
    await session2.close();
  });

  it("recovers from QuotaExceededError by evicting oldest entries and retrying, and degrades gracefully when permanently full or unavailable", async () => {
    const behavior: MockIdbBehavior = {};
    const mock = createMockIndexedDB(behavior);
    const cache = new IndexedDbOutputCache({
      indexedDB: mock.factory,
      maxBytes: 10 * 1024 * 1024,
      maxEntries: 10,
    });

    const fp1 = sha256Hex("q-1");
    const fp2 = sha256Hex("q-2");
    const fp3 = sha256Hex("q-3");
    await cache.put(makePutRequest({ fingerprintHash: fp1, cellIndex: 0 }));
    await cache.put(makePutRequest({ fingerprintHash: fp2, cellIndex: 1 }));

    // Next put hits QuotaExceededError once, evicts oldest half (fp1), and succeeds on retry.
    behavior.failNextPutsWithQuota = 1;
    await cache.put(makePutRequest({ fingerprintHash: fp3, cellIndex: 2 }));

    const afterRetry = await cache.lookup({
      path: "notebooks/sales.dsnb",
      cells: [
        { cellIndex: 0, fingerprintHash: fp1 },
        { cellIndex: 1, fingerprintHash: fp2 },
        { cellIndex: 2, fingerprintHash: fp3 },
      ],
    });
    expect(afterRetry.map((m) => m.cellIndex)).toEqual([1, 2]);

    // Permanent quota failure never throws.
    behavior.failNextPutsWithQuota = 10;
    await expect(
      cache.put(makePutRequest({ fingerprintHash: sha256Hex("q-4"), cellIndex: 3 })),
    ).resolves.toBeUndefined();

    // Unavailable IndexedDB (e.g. private browsing) degrades cleanly.
    const noIdb = new IndexedDbOutputCache({ indexedDB: null });
    await expect(noIdb.put(makePutRequest())).resolves.toBeUndefined();
    await expect(
      noIdb.lookup({
        path: "notebooks/sales.dsnb",
        cells: [{ cellIndex: 0, fingerprintHash: fp1 }],
      }),
    ).resolves.toEqual([]);
    await expect(noIdb.clear()).resolves.toEqual({
      clearedEntries: 0,
      clearedBytes: 0,
    });

    // Open error degrades cleanly.
    const brokenMock = createMockIndexedDB({
      openError: new Error("IDB blocked"),
    });
    const brokenCache = new IndexedDbOutputCache({
      indexedDB: brokenMock.factory,
    });
    await expect(brokenCache.put(makePutRequest())).resolves.toBeUndefined();
    await expect(
      brokenCache.lookup({
        path: "notebooks/sales.dsnb",
        cells: [{ cellIndex: 0, fingerprintHash: fp1 }],
      }),
    ).resolves.toEqual([]);
  });

  it("prunes corrupt records during lookup and supports scoped clear", async () => {
    const mock = createMockIndexedDB();
    const cache = new IndexedDbOutputCache({ indexedDB: mock.factory });

    const fp1 = sha256Hex("good");
    const fp2 = sha256Hex("corrupt");
    await cache.put(makePutRequest({ fingerprintHash: fp1, cellIndex: 0 }));
    await cache.put(makePutRequest({ fingerprintHash: fp2, cellIndex: 1 }));

    // Corrupt cell 1's stored binary payload directly.
    for (const rec of mock.getRawRecords().values()) {
      if (rec.fingerprintHash === fp2) {
        rec.payload = new Uint8Array([1, 2, 3, 4]);
      }
    }

    const hits = await cache.lookup({
      path: "notebooks/sales.dsnb",
      cells: [
        { cellIndex: 0, fingerprintHash: fp1 },
        { cellIndex: 1, fingerprintHash: fp2 },
      ],
    });
    expect(hits.map((h) => h.cellIndex)).toEqual([0]);
    expect(mock.getRawRecords().size).toBe(1);

    const cleared = await cache.clear();
    expect(cleared.clearedEntries).toBe(1);
    expect(cleared.clearedBytes).toBeGreaterThan(0);
    expect(mock.getRawRecords().size).toBe(0);
  });

  it("prefers openKeyCursor(null, 'prev') over openCursor for global accessSeq lookup (M4-40)", async () => {
    const mock = createMockIndexedDB({ supportKeyCursor: true });
    const fp1 = sha256Hex("kc-1");
    const fp2 = sha256Hex("kc-2");

    const session1 = new IndexedDbOutputCache({ indexedDB: mock.factory });
    await session1.put(makePutRequest({ path: "nb/a.dsnb", fingerprintHash: fp1, cellIndex: 0 }));
    await session1.put(makePutRequest({ path: "nb/b.dsnb", fingerprintHash: fp2, cellIndex: 0 }));
    await session1.close();

    // Fresh instance reads max accessSeq via openKeyCursor(null, "prev") without loading payloads.
    const session2 = new IndexedDbOutputCache({ indexedDB: mock.factory });
    const hits = await session2.lookup({
      path: "nb/a.dsnb",
      cells: [{ cellIndex: 0, fingerprintHash: fp1 }],
    });
    expect(hits).toHaveLength(1);
    expect(mock.keyCursorCalls).toEqual([
      { indexName: "by_access_seq", query: null, direction: "prev" },
    ]);
    expect(mock.openCursorCalls).toHaveLength(0);

    const recA = [...mock.getRawRecords().values()].find((r) => r.path === "nb/a.dsnb");
    expect(Number(recA?.accessSeq)).toBeGreaterThan(2);
    await session2.close();
  });

  it("handles onblocked (closing late success) and onversionchange by resetting dbPromise and reopening cleanly (M4-40)", async () => {
    const behavior: MockIdbBehavior = {
      blockNextOpens: 1,
      emitSuccessAfterBlocked: true,
    };
    const mock = createMockIndexedDB(behavior);
    const cache = new IndexedDbOutputCache({ indexedDB: mock.factory });
    const fp = sha256Hex("blocked-vc");

    // 1. First open is blocked: degrades cleanly, closes the late-arriving connection, and resets dbPromise.
    await expect(
      cache.lookup({
        path: "notebooks/sales.dsnb",
        cells: [{ cellIndex: 0, fingerprintHash: fp }],
      }),
    ).resolves.toEqual([]);
    expect(mock.getOpenCount()).toBe(1);
    expect(mock.openedConnections[0]!.close).toHaveBeenCalledTimes(1);

    // 2. Subsequent put succeeds by retrying open().
    await cache.put(makePutRequest({ fingerprintHash: fp, cellIndex: 0 }));
    expect(mock.getOpenCount()).toBe(2);
    expect(mock.openedConnections[1]!.close).not.toHaveBeenCalled();

    // 3. Another tab triggers onversionchange -> active connection closes and dbPromise clears.
    mock.openedConnections[1]!.triggerVersionChange();
    expect(mock.openedConnections[1]!.close).toHaveBeenCalledTimes(1);

    // 4. Next lookup transparently reopens a fresh connection and reads the stored entry.
    const hits = await cache.lookup({
      path: "notebooks/sales.dsnb",
      cells: [{ cellIndex: 0, fingerprintHash: fp }],
    });
    expect(mock.getOpenCount()).toBe(3);
    expect(hits).toHaveLength(1);
    await cache.close();
  });
});

describe("ServerRuntime output cache methods", () => {
  it("encodes PUT, decodes POST lookup batch frames, and sends DELETE clear queries", async () => {
    const putReq = makePutRequest({ cellIndex: 2 });
    const storedFrame = encodeCachedCellFrame(putReq);

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/output-cache") && init?.method === "PUT") {
        expect(init.body).toBeInstanceOf(Uint8Array);
        const decoded = decodeCachedCellFrame(init.body as Uint8Array);
        expect(decoded.meta.cellIndex).toBe(2);
        return new Response(
          JSON.stringify({ stored: true, entryId: "abc", sizeBytes: storedFrame.byteLength }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/output-cache/lookup") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { path: string; cells: unknown[] };
        expect(body.path).toBe("notebooks/sales.dsnb");
        expect(body.cells).toHaveLength(1);
        const batch = buildLookupBatchFrame([{ cellIndex: 4, payload: storedFrame }]);
        return new Response(batch, {
          status: 200,
          headers: { "Content-Type": "application/octet-stream" },
        });
      }
      if (url.includes("/api/output-cache") && init?.method === "DELETE") {
        return new Response(
          JSON.stringify({ clearedEntries: 1, clearedBytes: storedFrame.byteLength }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("unexpected", { status: 404 });
    });

    const runtime = new ServerRuntime({
      baseUrl: "http://127.0.0.1:9999",
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    });

    await runtime.putCachedOutput(putReq);

    const matches = await runtime.lookupCachedOutputs({
      path: "notebooks/sales.dsnb",
      cells: [{ cellIndex: 4, fingerprintHash: putReq.fingerprintHash }],
    });
    expect(matches).toHaveLength(1);
    expect(matches[0]!.cellIndex).toBe(4);
    expect(matches[0]!.meta.rowLimit).toBe(10_000);
    expect(matches[0]!.chunks).toHaveLength(1);

    const cleared = await runtime.clearCachedOutputs({
      path: "notebooks/sales.dsnb",
      fingerprintHash: putReq.fingerprintHash,
      cellIndex: 2,
    });
    expect(cleared).toEqual({
      clearedEntries: 1,
      clearedBytes: storedFrame.byteLength,
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("short-circuits all output cache calls when GET /api/info reports outputCache: false, and IndexedDbOutputCache skips writes when maxEntries <= 0", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/info")) {
        return new Response(
          JSON.stringify({
            rootName: "ws",
            capabilities: {
              workspaceFiles: true,
              streamingExport: true,
              exportFormats: ["csv"],
              hostTables: true,
              outputCache: false,
            },
            prefs: { rowLimit: 10_000, theme: "dark" },
            hostTables: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected network call: ${url}`);
    });

    const runtime = new ServerRuntime({
      baseUrl: "http://127.0.0.1:9999",
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    });
    await runtime.getInfo();

    const putReq = makePutRequest();
    await runtime.putCachedOutput(putReq);
    expect(
      await runtime.lookupCachedOutputs({
        path: putReq.path,
        cells: [{ cellIndex: 0, fingerprintHash: putReq.fingerprintHash }],
      }),
    ).toEqual([]);
    expect(await runtime.clearCachedOutputs()).toEqual({
      clearedEntries: 0,
      clearedBytes: 0,
    });
    // Only the initial GET /api/info should have fired.
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const mock = createMockIndexedDB();
    const zeroCap = new IndexedDbOutputCache({
      indexedDB: mock.factory,
      maxEntries: 0,
      maxBytes: 10 * 1024 * 1024,
    });
    await zeroCap.put(putReq);
    expect(mock.getRawRecords().size).toBe(0);
  });
});
