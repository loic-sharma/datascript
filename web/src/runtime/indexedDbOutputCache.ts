/**
 * Browser `IndexedDB`-backed local output cache for the static WASM playground (`WasmRuntime`,
 * M5-03) on a stable origin (M4-07).
 *
 * Uses the exact same `DSCACHE1` binary framing, `(workspaceKey, path, fingerprintHash, cellIndex)`
 * keying, duplicate-aware fingerprint matching, and bounded LRU eviction as `datascript-server`'s
 * OS cache directory store. Gracefully degrades on `QuotaExceededError`, blocked storage (e.g.
 * private browsing), or corrupt records without throwing to callers.
 */

import {
  DEFAULT_MAX_CACHE_BYTES,
  DEFAULT_MAX_CACHE_ENTRIES,
  MAX_CACHE_ENTRY_BYTES,
  decodeCachedCellFrame,
  encodeCachedCellFrame,
  matchCellsToCachedEntries,
  sha256Hex,
  type CachedEntryCandidate,
} from "./outputCache.ts";
import type {
  CachedOutputClearResult,
  CachedOutputClearTarget,
  CachedOutputLookupRequest,
  CachedOutputMatch,
  CachedOutputPutRequest,
} from "./types.ts";

const DEFAULT_DB_NAME = "datascript-output-cache";
const DB_VERSION = 2;
const STORE_NAME = "entries";
const IDX_WORKSPACE_PATH = "by_workspace_path";
const IDX_WORKSPACE = "by_workspace";
const IDX_ACCESS_SEQ = "by_access_seq";

export interface IndexedDbOutputCacheOptions {
  /** Stable key isolating this workspace/playground inside IndexedDB (e.g. `"wasm-playground"`). */
  readonly workspaceKey?: string;
  /** IndexedDB database name (defaults to `"datascript-output-cache"`). */
  readonly dbName?: string;
  /** Optional `IDBFactory` override for dependency injection in unit tests. */
  readonly indexedDB?: IDBFactory | null;
  /** Total byte budget across all cached entries (defaults to 64 MiB). */
  readonly maxBytes?: number;
  /** Maximum number of cached entries retained (defaults to 512). */
  readonly maxEntries?: number;
  /** Per-entry binary payload cap in bytes (defaults to 8 MiB). */
  readonly maxEntryBytes?: number;
}

interface StoredIdbRecord {
  entryId: string;
  workspaceKey: string;
  path: string;
  fingerprintHash: string;
  cellIndex: number;
  sizeBytes: number;
  accessSeq: number;
  lastAccessedMs: number;
  cachedAtMs: number;
  payload: Uint8Array;
}

function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
  });
}

function idbTransactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () =>
      reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () =>
      reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

function isQuotaExceededError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) {
    return false;
  }
  const name = (err as { name?: unknown }).name;
  return (
    name === "QuotaExceededError" ||
    name === "NS_ERROR_DOM_QUOTA_REACHED"
  );
}

function computeIdbEntryId(
  workspaceKey: string,
  path: string,
  fingerprintHash: string,
  cellIndex: number,
): string {
  return sha256Hex(`${workspaceKey}\0${path}\0${fingerprintHash}\0${cellIndex}`);
}

/**
 * Bounded LRU local output cache backed by browser `IndexedDB` for `WasmRuntime`.
 */
export class IndexedDbOutputCache {
  private readonly workspaceKey: string;
  private readonly dbName: string;
  private readonly idbFactory: IDBFactory | null;
  private readonly maxBytes: number;
  private readonly maxEntries: number;
  private readonly maxEntryBytes: number;
  private dbPromise: Promise<IDBDatabase | null> | null = null;
  private accessSeqCounter = 0;

  constructor(options: IndexedDbOutputCacheOptions = {}) {
    this.workspaceKey = options.workspaceKey ?? "wasm-playground";
    this.dbName = options.dbName ?? DEFAULT_DB_NAME;
    this.idbFactory =
      options.indexedDB !== undefined
        ? options.indexedDB
        : typeof globalThis !== "undefined" && "indexedDB" in globalThis
          ? (globalThis.indexedDB ?? null)
          : null;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_CACHE_BYTES;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_CACHE_ENTRIES;
    this.maxEntryBytes = options.maxEntryBytes ?? MAX_CACHE_ENTRY_BYTES;
  }

  private async openDb(): Promise<IDBDatabase | null> {
    if (!this.idbFactory) {
      return null;
    }
    if (!this.dbPromise) {
      this.dbPromise = new Promise<IDBDatabase | null>((resolve) => {
        try {
          const req = this.idbFactory!.open(this.dbName, DB_VERSION);
          req.onupgradeneeded = () => {
            const db = req.result;
            const store = db.objectStoreNames.contains(STORE_NAME)
              ? req.transaction!.objectStore(STORE_NAME)
              : db.createObjectStore(STORE_NAME, {
                  keyPath: "entryId",
                });
            if (!store.indexNames.contains(IDX_WORKSPACE_PATH)) {
              store.createIndex(IDX_WORKSPACE_PATH, ["workspaceKey", "path"], {
                unique: false,
              });
            }
            if (!store.indexNames.contains(IDX_WORKSPACE)) {
              store.createIndex(IDX_WORKSPACE, "workspaceKey", {
                unique: false,
              });
            }
            if (!store.indexNames.contains(IDX_ACCESS_SEQ)) {
              store.createIndex(IDX_ACCESS_SEQ, "accessSeq", {
                unique: false,
              });
            }
          };
          let settled = false;
          req.onsuccess = () => {
            const db = req.result;
            if (settled) {
              db.close();
              return;
            }
            settled = true;
            db.onversionchange = () => {
              db.close();
              this.dbPromise = null;
            };
            resolve(db);
          };
          req.onerror = () => {
            if (settled) {
              return;
            }
            settled = true;
            this.dbPromise = null;
            resolve(null);
          };
          req.onblocked = () => {
            if (settled) {
              return;
            }
            settled = true;
            this.dbPromise = null;
            resolve(null);
          };
        } catch {
          this.dbPromise = null;
          resolve(null);
        }
      });
    }
    return this.dbPromise;
  }

  private async readGlobalMaxAccessSeq(store: IDBObjectStore): Promise<number> {
    if (store.indexNames.contains(IDX_ACCESS_SEQ)) {
      const idx = store.index(IDX_ACCESS_SEQ);
      const cursor: IDBCursor | null =
        typeof idx.openKeyCursor === "function"
          ? await idbRequest(idx.openKeyCursor(null, "prev"))
          : await idbRequest(idx.openCursor(null, "prev"));
      const key = cursor?.key;
      return typeof key === "number" && Number.isFinite(key) ? key : 0;
    }
    const allRecords = (await idbRequest(store.getAll())) as StoredIdbRecord[];
    let maxExisting = 0;
    for (const rec of allRecords) {
      if (rec.accessSeq > maxExisting) {
        maxExisting = rec.accessSeq;
      }
    }
    return maxExisting;
  }

  private nextSeqFromMax(globalMaxSeq: number): number {
    const base = Math.max(this.accessSeqCounter, globalMaxSeq);
    this.accessSeqCounter = base + 1;
    return this.accessSeqCounter;
  }

  private nextSeq(existingRecords: readonly StoredIdbRecord[]): number {
    let maxExisting = this.accessSeqCounter;
    for (const rec of existingRecords) {
      if (rec.accessSeq > maxExisting) {
        maxExisting = rec.accessSeq;
      }
    }
    this.accessSeqCounter = maxExisting + 1;
    return this.accessSeqCounter;
  }

  /**
   * Encodes and stores one cell's completed output in IndexedDB, enforcing per-entry and LRU
   * budgets. Silently degrades on quota/IO errors without throwing.
   */
  async put(entry: CachedOutputPutRequest): Promise<void> {
    if (this.maxEntries <= 0 || this.maxBytes <= 0) {
      return;
    }
    const payload = encodeCachedCellFrame(entry);
    const sizeBytes = payload.byteLength;
    if (sizeBytes > this.maxEntryBytes || sizeBytes > this.maxBytes) {
      return;
    }

    const db = await this.openDb();
    if (!db) {
      return;
    }

    const entryId = computeIdbEntryId(
      this.workspaceKey,
      entry.path,
      entry.fingerprintHash,
      entry.cellIndex,
    );

    const writeOnce = async (extraEvictFraction: number): Promise<void> => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const allRecords = (await idbRequest(
        store.getAll(),
      )) as StoredIdbRecord[];

      const seq = this.nextSeq(allRecords);
      const activeSet =
        entry.activeCellIndices && entry.activeCellIndices.length > 0
          ? new Set(entry.activeCellIndices)
          : null;

      // Remove obsolete shifted-index siblings for the same `(workspace, path, fingerprintHash)`.
      const kept: StoredIdbRecord[] = [];
      for (const rec of allRecords) {
        if (rec.entryId === entryId) {
          continue;
        }
        const isObsoleteSibling =
          activeSet !== null &&
          rec.workspaceKey === this.workspaceKey &&
          rec.path === entry.path &&
          rec.fingerprintHash === entry.fingerprintHash &&
          !activeSet.has(rec.cellIndex);
        if (isObsoleteSibling) {
          store.delete(rec.entryId);
          continue;
        }
        kept.push(rec);
      }

      const nextRecord: StoredIdbRecord = {
        entryId,
        workspaceKey: this.workspaceKey,
        path: entry.path,
        fingerprintHash: entry.fingerprintHash,
        cellIndex: entry.cellIndex,
        sizeBytes,
        accessSeq: seq,
        lastAccessedMs: Date.now(),
        cachedAtMs: entry.cachedAtMs,
        payload,
      };

      // Sort existing records oldest-first for deterministic LRU eviction.
      kept.sort(
        (a, b) =>
          a.accessSeq - b.accessSeq || a.lastAccessedMs - b.lastAccessedMs,
      );

      let totalBytes =
        sizeBytes + kept.reduce((sum, rec) => sum + rec.sizeBytes, 0);
      let count = kept.length + 1;

      const extraToEvict =
        extraEvictFraction > 0
          ? Math.max(1, Math.ceil(kept.length * extraEvictFraction))
          : 0;
      let evictedExtra = 0;

      while (
        kept.length > 0 &&
        (count > this.maxEntries ||
          totalBytes > this.maxBytes ||
          evictedExtra < extraToEvict)
      ) {
        const victim = kept.shift()!;
        store.delete(victim.entryId);
        totalBytes -= victim.sizeBytes;
        count -= 1;
        evictedExtra += 1;
      }

      store.put(nextRecord);
      await idbTransactionDone(tx);
    };

    try {
      await writeOnce(0);
    } catch (err) {
      if (isQuotaExceededError(err)) {
        // Recover from browser storage quota by aggressively evicting the oldest half and
        // retrying once; if storage is still full, degrade gracefully.
        try {
          await writeOnce(0.5);
        } catch {
          // Graceful fallback: skip caching when storage quota cannot accommodate the entry.
        }
      }
      // Non-quota IndexedDB errors also degrade silently so runs never fail.
    }
  }

  /**
   * Looks up cached outputs matching `(workspaceKey, req.path, cells)` with duplicate-aware
   * fingerprint matching, bumping LRU order for hits and pruning any corrupt entries.
   */
  async lookup(req: CachedOutputLookupRequest): Promise<CachedOutputMatch[]> {
    if (req.cells.length === 0) {
      return [];
    }
    const db = await this.openDb();
    if (!db) {
      return [];
    }

    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const index = store.index(IDX_WORKSPACE_PATH);
      const records = (await idbRequest(
        index.getAll([this.workspaceKey, req.path]),
      )) as StoredIdbRecord[];

      if (records.length === 0) {
        await idbTransactionDone(tx);
        return [];
      }

      const byId = new Map<string, StoredIdbRecord>();
      const candidates: CachedEntryCandidate[] = [];
      for (const rec of records) {
        byId.set(rec.entryId, rec);
        candidates.push({
          entryId: rec.entryId,
          fingerprintHash: rec.fingerprintHash,
          cellIndex: rec.cellIndex,
          accessSeq: rec.accessSeq,
        });
      }

      const matched = matchCellsToCachedEntries(req.cells, candidates);
      if (matched.length === 0) {
        await idbTransactionDone(tx);
        return [];
      }

      const globalMaxSeq = await this.readGlobalMaxAccessSeq(store);
      const now = Date.now();
      const results: CachedOutputMatch[] = [];
      for (const pair of matched) {
        const rec = byId.get(pair.entryId);
        if (!rec) {
          continue;
        }
        try {
          const decoded = decodeCachedCellFrame(rec.payload);
          const nextSeq = this.nextSeqFromMax(globalMaxSeq);
          rec.accessSeq = nextSeq;
          rec.lastAccessedMs = now;
          store.put(rec);
          results.push({
            cellIndex: pair.cellIndex,
            meta: decoded.meta,
            chunks: decoded.chunks,
          });
        } catch {
          // Prune corrupt entry silently and continue hydrating other cells.
          store.delete(rec.entryId);
        }
      }

      await idbTransactionDone(tx).catch(() => {
        // Best-effort LRU touch persistence; still return decoded results.
      });
      return results;
    } catch {
      return [];
    }
  }

  /**
   * Clears cached entries for this workspace (or narrowed by `target.path` / `fingerprintHash` /
   * `cellIndex`).
   */
  async clear(
    target?: CachedOutputClearTarget,
  ): Promise<CachedOutputClearResult> {
    const db = await this.openDb();
    if (!db) {
      return { clearedEntries: 0, clearedBytes: 0 };
    }

    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const records = (await idbRequest(
        target?.path !== undefined
          ? store.index(IDX_WORKSPACE_PATH).getAll([this.workspaceKey, target.path])
          : store.index(IDX_WORKSPACE).getAll(this.workspaceKey),
      )) as StoredIdbRecord[];

      let clearedEntries = 0;
      let clearedBytes = 0;
      for (const rec of records) {
        const matchesFp =
          target?.fingerprintHash === undefined ||
          rec.fingerprintHash === target.fingerprintHash;
        const matchesIdx =
          target?.cellIndex === undefined || rec.cellIndex === target.cellIndex;
        if (matchesFp && matchesIdx) {
          store.delete(rec.entryId);
          clearedEntries += 1;
          clearedBytes += rec.sizeBytes;
        }
      }

      await idbTransactionDone(tx);
      return { clearedEntries, clearedBytes };
    } catch {
      return { clearedEntries: 0, clearedBytes: 0 };
    }
  }

  /** Closes the underlying IndexedDB connection if open. */
  async close(): Promise<void> {
    if (!this.dbPromise) {
      return;
    }
    const db = await this.dbPromise;
    this.dbPromise = null;
    db?.close();
  }
}
