import { RuntimeError, isRuntimeError } from "./errors.ts";
import type { FileDocumentInput, Runtime } from "./types.ts";

export type SaveQueueStatus =
  | "idle"
  | "pending"
  | "saving"
  | "retrying"
  | "conflict"
  | "error";

export interface SaveQueueState {
  readonly path: string;
  readonly status: SaveQueueStatus;
  /** Last version token confirmed on disk. */
  readonly version: string;
  /** True whenever local edits have not yet been confirmed on disk. */
  readonly hasUnsavedChanges: boolean;
  /** Latest unsaved document snapshot held in memory (or `null` when synced). */
  readonly unsavedDoc: FileDocumentInput | null;
  /** Most recent save error (conflict, transient retry error, or terminal error). */
  readonly error: RuntimeError | null;
  /** Number of automatic retry attempts scheduled for the current failing save. */
  readonly retryAttempt: number;
}

export type FlushResult =
  | { readonly ok: true; readonly status: "idle"; readonly version: string }
  | {
      readonly ok: false;
      readonly status: "conflict" | "error";
      readonly version: string;
      readonly error: RuntimeError;
    };

export interface FileSaveQueueOptions {
  /** Runtime (or fake runtime in tests) supplying `writeFile`. */
  runtime: Pick<Runtime, "writeFile">;
  /** Workspace-relative path of the open file managed by this queue. */
  path: string;
  /** Initial file version token from `GET /api/file` or `POST /api/file`. */
  initialVersion: string;
  /** Debounce delay in milliseconds after edits stop. Defaults to 500 ms. */
  debounceMs?: number;
  /**
   * Delay before resending a failed transient `PUT`, either a fixed millisecond count or a
   * function of the 1-based retry attempt. Defaults to capped exponential backoff (500ms, 1s, 2s…).
   */
  retryDelayMs?: number | ((attempt: number) => number);
  /** Maximum automatic retries for transient errors before stopping in `"error"`. Defaults to 3. */
  maxRetries?: number;
}

const DEFAULT_DEBOUNCE_MS = 500;
const DEFAULT_MAX_RETRIES = 3;

function defaultRetryDelayMs(attempt: number): number {
  return Math.min(500 * 2 ** (attempt - 1), 5_000);
}

function cloneDoc(doc: FileDocumentInput): FileDocumentInput {
  if ("cells" in doc && doc.cells !== undefined) {
    return {
      cells: doc.cells.map((cell) => ({ kind: cell.kind, text: cell.text })),
    };
  }
  return { text: doc.text };
}

function toRuntimeError(err: unknown): RuntimeError {
  if (isRuntimeError(err)) {
    return err;
  }
  const message =
    err instanceof Error && err.message.trim().length > 0
      ? err.message
      : String(err);
  return new RuntimeError("network", message, { cause: err });
}

function isAutoRetryable(err: RuntimeError): boolean {
  return (
    err.kind === "timeout" ||
    err.kind === "network" ||
    err.kind === "server_error"
  );
}

/**
 * Per-file serialized auto-save queue (WEB_UI.md §2, M4-21).
 *
 * Guarantees:
 * - At most one `PUT /api/file` in flight per file.
 * - Edits made while a `PUT` is in flight merge into a single follow-up save sent with the fresh
 *   `version` returned by the previous response.
 * - After a timeout, lost response, or non-409 error, resends the exact same payload with the old
 *   `expectedVersion` (safe because `PUT` is idempotent on the server) and sends newer edits only
 *   after that answers.
 * - A `409 Conflict` stops the queue for this file and keeps the unsaved edits in memory so the UI
 *   can show the "changed on disk" banner (`Reload from disk` / `Overwrite disk`).
 * - Pure TypeScript with no React or DOM dependency.
 */
export class FileSaveQueue {
  readonly path: string;

  private readonly runtime: Pick<Runtime, "writeFile">;
  private readonly debounceMs: number;
  private readonly retryDelay: (attempt: number) => number;
  private readonly maxRetries: number;

  private version: string;
  private status: SaveQueueStatus = "idle";
  private error: RuntimeError | null = null;
  private retryAttempt = 0;

  /** Payload currently being sent by an active `writeFile` call. */
  private inFlightDoc: FileDocumentInput | null = null;
  /** Exact payload that failed a non-409 save and must be resent with old `version` first. */
  private retryDoc: FileDocumentInput | null = null;
  /** Newer merged edits waiting to be sent after any in-flight or retry save succeeds. */
  private nextDoc: FileDocumentInput | null = null;
  private nextDocEnqueuedAt = 0;
  /** Latest unsaved edits preserved while the queue is halted on a `409` conflict. */
  private conflictDoc: FileDocumentInput | null = null;

  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;

  private flushRequested = false;
  private flushWaiters: Array<(result: FlushResult) => void> = [];

  private generation = 0;
  private disposed = false;

  private listeners = new Set<(state: SaveQueueState) => void>();
  private cachedState: SaveQueueState;

  constructor(options: FileSaveQueueOptions) {
    this.runtime = options.runtime;
    this.path = options.path;
    this.version = options.initialVersion;
    this.debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
    this.maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
    this.retryDelay =
      typeof options.retryDelayMs === "function"
        ? options.retryDelayMs
        : options.retryDelayMs !== undefined
          ? () => Math.max(0, options.retryDelayMs as number)
          : defaultRetryDelayMs;

    this.cachedState = this.buildState();
  }

  /** Returns the current immutable state snapshot (referentially stable between updates). */
  getState(): SaveQueueState {
    return this.cachedState;
  }

  /** Subscribes to state transitions; returns an unsubscribe function. */
  subscribe(listener: (state: SaveQueueState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Records a new document snapshot for auto-save.
   *
   * - When idle/pending, schedules (or resets) the debounce timer.
   * - When a `PUT` is in flight or retrying, merges into the single follow-up snapshot without
   *   modifying the in-flight/retry payload.
   * - When halted on a `409` conflict, keeps the latest edits in memory without sending any `PUT`.
   */
  enqueue(doc: FileDocumentInput): void {
    if (this.disposed) {
      return;
    }

    const snapshot = cloneDoc(doc);

    if (this.status === "conflict") {
      this.conflictDoc = snapshot;
      this.emitState();
      return;
    }

    this.nextDoc = snapshot;
    this.nextDocEnqueuedAt = Date.now();

    // If a save is in flight or waiting to retry, keep the newer edit queued behind it.
    if (this.inFlightDoc !== null || this.status === "retrying") {
      this.emitState();
      return;
    }

    // If previously stopped in terminal "error" (retries exhausted or non-retryable failure),
    // keep any pending `retryDoc` intact and schedule a fresh debounced attempt.
    if (this.status === "error") {
      this.retryAttempt = 0;
      this.error = null;
    }

    if (this.debounceMs === 0) {
      this.startNextWrite();
    } else {
      this.status = "pending";
      this.scheduleDebounce(this.debounceMs);
      this.emitState();
    }
  }

  /**
   * Immediately drains any pending debounce/retry timer and resolves only after the final queued
   * save answers (or the queue stops on conflict/error).
   */
  flush(): Promise<FlushResult> {
    if (this.disposed) {
      return Promise.resolve({
        ok: false,
        status: "error",
        version: this.version,
        error: new RuntimeError("bad_request", "Save queue has been disposed"),
      });
    }

    if (this.status === "conflict") {
      return Promise.resolve({
        ok: false,
        status: "conflict",
        version: this.version,
        error:
          this.error ??
          new RuntimeError("conflict", `File \`${this.path}\` changed on disk`),
      });
    }

    if (
      this.inFlightDoc === null &&
      this.retryDoc === null &&
      this.nextDoc === null
    ) {
      return Promise.resolve({
        ok: true,
        status: "idle",
        version: this.version,
      });
    }

    this.flushRequested = true;
    const promise = new Promise<FlushResult>((resolve) => {
      this.flushWaiters.push(resolve);
    });

    if (this.inFlightDoc === null) {
      this.clearTimers();
      if (this.status === "error") {
        this.retryAttempt = 0;
        this.error = null;
      }
      this.startNextWrite();
    }

    return promise;
  }

  /**
   * Resets the queue after reloading the file from disk (M4-02's "Reload from disk" action).
   * Discards unsaved edits and any in-flight save response from before the reset, and settles any
   * pending `flush()` waiters with the reloaded version.
   */
  resetFromDisk(newVersion: string): void {
    this.generation += 1;
    this.clearTimers();
    this.version = newVersion;
    this.status = "idle";
    this.error = null;
    this.retryAttempt = 0;
    this.inFlightDoc = null;
    this.retryDoc = null;
    this.nextDoc = null;
    this.conflictDoc = null;
    this.flushRequested = false;
    this.emitState();
    this.settleFlushWaiters({
      ok: true,
      status: "idle",
      version: this.version,
    });
  }

  /**
   * Resolves a `409` conflict by adopting the latest on-disk `diskVersion` and immediately saving
   * the preserved in-memory edits on top of it (M4-02's "Overwrite disk" action).
   */
  resolveConflictWithVersion(diskVersion: string): Promise<FlushResult> {
    if (this.disposed) {
      return Promise.resolve({
        ok: false,
        status: "error",
        version: this.version,
        error: new RuntimeError("bad_request", "Save queue has been disposed"),
      });
    }

    const latestUnsaved = this.getLatestUnsavedDoc();
    this.generation += 1;
    this.clearTimers();
    this.version = diskVersion;
    this.error = null;
    this.retryAttempt = 0;
    this.inFlightDoc = null;
    this.retryDoc = null;
    this.conflictDoc = null;
    this.nextDoc = latestUnsaved ? cloneDoc(latestUnsaved) : null;
    this.nextDocEnqueuedAt = Date.now();
    this.status = this.nextDoc ? "pending" : "idle";
    this.emitState();

    return this.flush();
  }

  /** Cancels timers, ignores any in-flight response, releases cached snapshots, and clears listeners. */
  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.generation += 1;
    this.clearTimers();
    this.inFlightDoc = null;
    this.retryDoc = null;
    this.nextDoc = null;
    this.conflictDoc = null;
    this.flushRequested = false;
    const err = new RuntimeError("bad_request", "Save queue has been disposed");
    this.settleFlushWaiters({
      ok: false,
      status: "error",
      version: this.version,
      error: err,
    });
    this.listeners.clear();
  }

  private scheduleDebounce(delayMs: number): void {
    this.clearDebounceTimer();
    if (delayMs <= 0) {
      this.startNextWrite();
      return;
    }
    const gen = this.generation;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      if (this.disposed || gen !== this.generation) {
        return;
      }
      this.startNextWrite();
    }, delayMs);
  }

  private scheduleRetry(delayMs: number): void {
    this.clearRetryTimer();
    const clampedDelay = Math.max(0, delayMs);
    const gen = this.generation;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (this.disposed || gen !== this.generation) {
        return;
      }
      this.startNextWrite();
    }, clampedDelay);
  }

  private startNextWrite(): void {
    if (this.disposed || this.inFlightDoc !== null || this.status === "conflict") {
      return;
    }

    // Always resend a failed non-409 payload first with the old `version` before sending newer edits.
    let payload: FileDocumentInput | null = null;
    if (this.retryDoc !== null) {
      payload = this.retryDoc;
      this.retryDoc = null;
    } else if (this.nextDoc !== null) {
      payload = this.nextDoc;
      this.nextDoc = null;
    }

    if (payload === null) {
      this.status = "idle";
      this.flushRequested = false;
      this.emitState();
      this.settleFlushWaiters({
        ok: true,
        status: "idle",
        version: this.version,
      });
      return;
    }

    this.inFlightDoc = payload;
    this.status = "saving";
    this.emitState();

    const attemptGen = this.generation;
    const expectedVersion = this.version;

    // Send a clone so the runtime cannot accidentally mutate our stored snapshot.
    const requestPayload = cloneDoc(payload);

    let writePromise: Promise<{ version: string }>;
    try {
      writePromise = this.runtime.writeFile(
        this.path,
        requestPayload,
        expectedVersion,
      );
    } catch (syncError) {
      writePromise = Promise.reject(syncError);
    }

    void writePromise.then(
      (result) => {
        if (this.disposed || attemptGen !== this.generation) {
          return;
        }
        this.onWriteSuccess(result.version);
      },
      (rawError: unknown) => {
        if (this.disposed || attemptGen !== this.generation) {
          return;
        }
        this.onWriteFailure(toRuntimeError(rawError));
      },
    );
  }

  private onWriteSuccess(newVersion: string): void {
    this.version = newVersion;
    this.inFlightDoc = null;
    this.retryDoc = null;
    this.error = null;
    this.retryAttempt = 0;

    if (this.nextDoc !== null) {
      const elapsed = Math.max(0, Date.now() - this.nextDocEnqueuedAt);
      const remaining = this.flushRequested
        ? 0
        : Math.max(0, this.debounceMs - elapsed);
      if (remaining === 0) {
        this.startNextWrite();
      } else {
        this.status = "pending";
        this.scheduleDebounce(remaining);
        this.emitState();
      }
      return;
    }

    this.status = "idle";
    this.flushRequested = false;
    this.emitState();
    this.settleFlushWaiters({
      ok: true,
      status: "idle",
      version: this.version,
    });
  }

  private onWriteFailure(err: RuntimeError): void {
    const failedDoc = this.inFlightDoc;
    this.inFlightDoc = null;

    if (err.kind === "conflict") {
      this.clearTimers();
      // Preserve the newest edits in memory (any edit made while the conflicting PUT was in flight
      // supersedes the failed payload).
      this.conflictDoc = this.nextDoc ?? failedDoc;
      this.nextDoc = null;
      this.retryDoc = null;
      this.error = err;
      this.retryAttempt = 0;
      this.status = "conflict";
      this.flushRequested = false;
      this.emitState();
      this.settleFlushWaiters({
        ok: false,
        status: "conflict",
        version: this.version,
        error: err,
      });
      return;
    }

    // Non-409 failure: keep the exact failed payload to resend with the old `expectedVersion`.
    this.retryDoc = failedDoc;
    this.error = err;

    if (isAutoRetryable(err) && this.retryAttempt < this.maxRetries) {
      this.retryAttempt += 1;
      this.status = "retrying";
      const delay = this.retryDelay(this.retryAttempt);
      this.scheduleRetry(delay);
      this.emitState();
      return;
    }

    // Retries exhausted or non-retryable error (e.g. 401/403/404/428/400): stop automatic retries
    // while preserving `retryDoc` and `nextDoc` in memory so an explicit retry/flush still resends
    // `retryDoc` with the old `version` first.
    this.clearTimers();
    this.status = "error";
    this.flushRequested = false;
    this.emitState();
    this.settleFlushWaiters({
      ok: false,
      status: "error",
      version: this.version,
      error: err,
    });
  }

  private getLatestUnsavedDoc(): FileDocumentInput | null {
    return (
      this.conflictDoc ?? this.nextDoc ?? this.retryDoc ?? this.inFlightDoc
    );
  }

  private buildState(): SaveQueueState {
    const latest = this.getLatestUnsavedDoc();
    return {
      path: this.path,
      status: this.status,
      version: this.version,
      hasUnsavedChanges: latest !== null,
      unsavedDoc: latest ? cloneDoc(latest) : null,
      error: this.error,
      retryAttempt: this.retryAttempt,
    };
  }

  private emitState(): void {
    this.cachedState = this.buildState();
    for (const listener of this.listeners) {
      listener(this.cachedState);
    }
  }

  private settleFlushWaiters(result: FlushResult): void {
    if (this.flushWaiters.length === 0) {
      return;
    }
    const waiters = this.flushWaiters;
    this.flushWaiters = [];
    for (const resolve of waiters) {
      resolve(result);
    }
  }

  private clearDebounceTimer(): void {
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
  }

  private clearTimers(): void {
    this.clearDebounceTimer();
    this.clearRetryTimer();
  }
}
