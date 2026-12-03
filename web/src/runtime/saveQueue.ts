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
  /**
   * Latest unsaved document snapshot held in memory (frozen, or `null` when synced).
   * Safe to read directly from UI state without mutating.
   */
  readonly unsavedDoc: FileDocumentInput | null;
  /** Most recent save error (conflict, transient retry error, or terminal error). */
  readonly error: RuntimeError | null;
  /** Number of automatic retry attempts scheduled for the current failing save. */
  readonly retryAttempt: number;
}

export interface FlushOptions {
  /**
   * Pass `keepalive: true` through to `Runtime.writeFile` for `pagehide` unload flushes.
   */
  readonly keepalive?: boolean;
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
   * Delay before resending a failed unknown-outcome `PUT`, either a fixed millisecond count or a
   * function of the 1-based retry attempt. Defaults to capped exponential backoff (500ms, 1s, 2s…).
   */
  retryDelayMs?: number | ((attempt: number) => number);
  /** Maximum automatic retries for unknown-outcome errors before stopping in `"error"`. Defaults to 3. */
  maxRetries?: number;
}

const DEFAULT_DEBOUNCE_MS = 500;
const DEFAULT_MAX_RETRIES = 3;

function defaultRetryDelayMs(attempt: number): number {
  return Math.min(500 * 2 ** (attempt - 1), 5_000);
}

/** Deep-clones and freezes a document snapshot so neither caller nor queue state can mutate it. */
function cloneAndFreezeDoc(doc: FileDocumentInput): FileDocumentInput {
  if ("cells" in doc && doc.cells !== undefined) {
    const cells = doc.cells.map((cell) =>
      Object.freeze({ kind: cell.kind, text: cell.text }),
    );
    return Object.freeze({ cells: Object.freeze(cells) as typeof cells });
  }
  return Object.freeze({ text: doc.text });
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

/**
 * Errors where the client cannot tell whether the `PUT` landed on disk before failing.
 * For these, the queue MUST resend the exact failed payload with the old `expectedVersion`
 * (relying on the server's idempotent `PUT`) before sending newer edits.
 *
 * By contrast, definite `4xx` rejections (`400`, `401`, `403`, `404`, `413`, `422`, `428`) mean
 * the server rejected the write before modifying disk, so newer edits (e.g. undoing an oversized
 * paste after `413`) can safely supersede the rejected payload with the same old `expectedVersion`.
 */
function isOutcomeUnknown(err: RuntimeError): boolean {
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
 * - At most one `PUT /api/file` in flight per file on the wire under all call sequences.
 * - Edits made while a `PUT` is in flight merge into a single follow-up save sent with the fresh
 *   `version` returned by the previous response.
 * - After a timeout, lost response, or 5xx error (unknown outcome), resends the exact same payload
 *   with the old `expectedVersion` (safe because `PUT` is idempotent on the server) and sends
 *   newer edits only after that answers.
 * - After a definite `4xx` rejection other than `409`, stops automatic retries without poisoning
 *   subsequent edits (newer edits replace the rejected payload and send with the old version).
 * - A `409 Conflict` stops the queue for this file and keeps the unsaved edits in memory so the UI
 *   can show the "changed on disk" banner (`Reload from disk` / `Overwrite disk`).
 * - Pure TypeScript with no React or DOM dependency.
 */
export class FileSaveQueue {
  private currentPath: string;

  private readonly runtime: Pick<Runtime, "writeFile">;
  private readonly debounceMs: number;
  private readonly retryDelay: (attempt: number) => number;
  private readonly maxRetries: number;

  private version: string;
  private status: SaveQueueStatus = "idle";
  private error: RuntimeError | null = null;
  private retryAttempt = 0;

  /**
   * True while an underlying `runtime.writeFile(...)` promise is unsettled on the wire, even if
   * `resetFromDisk` bumped `generation` so its result will be ignored. Guarantees at most one
   * `PUT` per path is ever in flight concurrently.
   */
  private requestInFlight = false;
  /** Payload currently being sent by the active generation's `writeFile` call. */
  private inFlightDoc: FileDocumentInput | null = null;
  /** Exact payload that failed an unknown-outcome save and must be resent with old `version` first. */
  private retryDoc: FileDocumentInput | null = null;
  /** Newer merged edits waiting to be sent after any in-flight or retry save succeeds. */
  private nextDoc: FileDocumentInput | null = null;
  private nextDocEnqueuedAt = 0;
  /** Latest unsaved edits preserved while the queue is halted on a `409` conflict. */
  private conflictDoc: FileDocumentInput | null = null;

  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;

  private flushRequested = false;
  private flushKeepalive = false;
  private flushWaiters: Array<(result: FlushResult) => void> = [];
  /**
   * If an external `workspaceChanged` event arrives while our own `PUT` is still in flight,
   * record the external version (plus the latest in-memory doc) so we can check whether disk
   * diverged once the in-flight `PUT` answers.
   */
  private pendingExternalConflict: {
    readonly diskVersion: string | undefined;
    readonly fallbackDoc: FileDocumentInput;
  } | null = null;

  private generation = 0;
  /** Monotonic counter incremented every time `this.version` changes (save, reload, overwrite). */
  private versionSeq = 0;
  private disposed = false;

  private listeners = new Set<(state: SaveQueueState) => void>();
  private cachedState: SaveQueueState;

  constructor(options: FileSaveQueueOptions) {
    this.runtime = options.runtime;
    this.currentPath = options.path;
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

  /** Current workspace-relative path targeted by this save queue. */
  get path(): string {
    return this.currentPath;
  }

  /**
   * Updates the target path (and optionally confirmed disk `version`) after the user renames
   * this file or an ancestor folder through the UI (M4-16), keeping existing edits/status intact
   * without triggering a false "changed on disk" conflict.
   */
  retargetPath(newPath: string, newVersion?: string): void {
    if (this.disposed) {
      return;
    }
    const pathChanged = this.currentPath !== newPath;
    const versionChanged =
      newVersion !== undefined && newVersion !== this.version;
    if (!pathChanged && !versionChanged) {
      return;
    }
    this.currentPath = newPath;
    if (versionChanged) {
      this.version = newVersion;
      this.versionSeq += 1;
    }
    this.emitState();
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

    const snapshot = cloneAndFreezeDoc(doc);

    if (this.status === "conflict") {
      this.conflictDoc = snapshot;
      this.emitState();
      return;
    }

    this.nextDoc = snapshot;
    this.nextDocEnqueuedAt = Date.now();

    // If a save is in flight (including a stale pre-reset request still settling on the wire)
    // or waiting to retry, keep the newer edit queued behind it.
    if (
      this.inFlightDoc !== null ||
      this.requestInFlight ||
      this.status === "retrying"
    ) {
      if (this.inFlightDoc === null && this.status !== "retrying") {
        // A stale request from before `resetFromDisk` is still settling; stay "pending" until it
        // completes and triggers `drainAfterStaleRequest()`.
        this.status = "pending";
      }
      this.emitState();
      return;
    }

    // If previously stopped in terminal "error", preserve any unknown-outcome `retryDoc` and
    // schedule a fresh debounced attempt. (For definite 4xx errors, `retryDoc` was already
    // cleared so `this.nextDoc` replaces the rejected payload cleanly.)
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
  flush(options?: FlushOptions): Promise<FlushResult> {
    if (this.disposed) {
      return Promise.resolve({
        ok: false,
        status: "error",
        version: this.version,
        error: new RuntimeError("disposed", "Save queue has been disposed"),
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
    if (options?.keepalive) {
      this.flushKeepalive = true;
    }
    const promise = new Promise<FlushResult>((resolve) => {
      this.flushWaiters.push(resolve);
    });

    if (this.inFlightDoc === null && !this.requestInFlight) {
      this.clearTimers();
      if (this.status === "error") {
        this.retryAttempt = 0;
        this.error = null;
      }
      this.startNextWrite();
    }

    return promise;
  }

  /** Returns a monotonic counter incremented every time the queue's confirmed disk version changes. */
  getVersionSeq(): number {
    return this.versionSeq;
  }

  /**
   * Transitions the queue into `"conflict"` when `WS /api/ws` `workspaceChanged` reports that
   * this file changed externally on disk (M4-09, WEB_UI.md §4.1), without waiting for a save.
   *
   * Ignores events whose `diskVersion` already matches the queue's confirmed version, and ignores
   * stale async observations (`observedAtVersion`) when the queue has already saved or reloaded
   * past that version. When a `PUT` is currently in flight, defers the check until that `PUT`
   * settles so the server's own save response is never misclassified as an external edit.
   *
   * Returns `true` if the queue immediately transitioned into `"conflict"`.
   */
  markExternalConflict(
    currentDoc: FileDocumentInput,
    diskVersion?: string,
    observedAtVersion?: string,
  ): boolean {
    if (this.disposed) {
      return false;
    }
    if (
      observedAtVersion !== undefined &&
      observedAtVersion !== this.version
    ) {
      return false;
    }
    if (diskVersion !== undefined && diskVersion === this.version) {
      return false;
    }
    if (this.status === "conflict") {
      return false;
    }

    const fallbackDoc = cloneAndFreezeDoc(currentDoc);

    if (this.requestInFlight || this.inFlightDoc !== null) {
      this.pendingExternalConflict = { diskVersion, fallbackDoc };
      return false;
    }

    this.enterExternalConflict(fallbackDoc);
    return true;
  }

  private enterExternalConflict(fallbackDoc: FileDocumentInput): void {
    const err = new RuntimeError(
      "conflict",
      `File \`${this.path}\` changed on disk`,
    );
    this.clearTimers();
    this.conflictDoc =
      this.conflictDoc ?? this.nextDoc ?? this.retryDoc ?? fallbackDoc;
    this.nextDoc = null;
    this.retryDoc = null;
    this.pendingExternalConflict = null;
    this.error = err;
    this.retryAttempt = 0;
    this.status = "conflict";
    this.flushRequested = false;
    this.flushKeepalive = false;
    this.emitState();
    this.settleFlushWaiters({
      ok: false,
      status: "conflict",
      version: this.version,
      error: err,
    });
  }

  /**
   * Resets the queue after reloading the file from disk (M4-02's "Reload from disk" action, or
   * M4-09 external-reload handling).
   *
   * Discards unsaved edits and ignores any in-flight save response from before the reset, while
   * still serializing any subsequent save behind an unsettled wire request so at most one `PUT`
   * per path is ever in flight. Settles any pending `flush()` waiters with the reloaded version.
   */
  resetFromDisk(newVersion: string): void {
    if (this.disposed) {
      return;
    }
    this.generation += 1;
    this.clearTimers();
    this.version = newVersion;
    this.versionSeq += 1;
    this.status = "idle";
    this.error = null;
    this.retryAttempt = 0;
    this.inFlightDoc = null;
    this.retryDoc = null;
    this.nextDoc = null;
    this.conflictDoc = null;
    this.pendingExternalConflict = null;
    this.flushRequested = false;
    this.flushKeepalive = false;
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
   *
   * Must only be called when `getState().status === "conflict"` (in which case no save is in
   * flight); throws a `RuntimeError("bad_request")` otherwise.
   */
  resolveConflictWithVersion(diskVersion: string): Promise<FlushResult> {
    if (this.disposed) {
      return Promise.resolve({
        ok: false,
        status: "error",
        version: this.version,
        error: new RuntimeError("disposed", "Save queue has been disposed"),
      });
    }

    if (this.status !== "conflict") {
      throw new RuntimeError(
        "bad_request",
        `resolveConflictWithVersion() requires status "conflict" (current status: "${this.status}")`,
      );
    }

    const latestUnsaved = this.conflictDoc;
    this.generation += 1;
    this.clearTimers();
    this.version = diskVersion;
    this.versionSeq += 1;
    this.error = null;
    this.retryAttempt = 0;
    this.inFlightDoc = null;
    this.retryDoc = null;
    this.conflictDoc = null;
    this.pendingExternalConflict = null;
    this.flushKeepalive = false;
    this.nextDoc = latestUnsaved;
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
    this.pendingExternalConflict = null;
    this.flushRequested = false;
    this.flushKeepalive = false;
    const err = new RuntimeError("disposed", "Save queue has been disposed");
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
    if (
      this.disposed ||
      this.requestInFlight ||
      this.inFlightDoc !== null ||
      this.status === "conflict"
    ) {
      return;
    }

    // Always resend an unknown-outcome failed payload first with the old `version` before sending
    // newer edits.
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
      this.flushKeepalive = false;
      this.emitState();
      this.settleFlushWaiters({
        ok: true,
        status: "idle",
        version: this.version,
      });
      return;
    }

    this.requestInFlight = true;
    this.inFlightDoc = payload;
    this.status = "saving";
    this.emitState();

    const attemptGen = this.generation;
    const expectedVersion = this.version;
    const keepalive = this.flushKeepalive;

    let writePromise: Promise<{ version: string }>;
    try {
      writePromise = keepalive
        ? this.runtime.writeFile(this.path, payload, expectedVersion, {
            keepalive: true,
          })
        : this.runtime.writeFile(this.path, payload, expectedVersion);
    } catch (syncError) {
      writePromise = Promise.reject(syncError);
    }

    void writePromise.then(
      (result) => {
        this.requestInFlight = false;
        if (this.disposed) {
          return;
        }
        if (attemptGen !== this.generation) {
          this.drainAfterStaleRequest();
          return;
        }
        this.onWriteSuccess(result.version);
      },
      (rawError: unknown) => {
        this.requestInFlight = false;
        if (this.disposed) {
          return;
        }
        if (attemptGen !== this.generation) {
          this.drainAfterStaleRequest();
          return;
        }
        this.onWriteFailure(toRuntimeError(rawError));
      },
    );
  }

  /**
   * Called when an unsettled `PUT` from before `resetFromDisk` finally completes on the wire.
   * Starts any edits queued after the reset without ever overlapping two wire requests.
   */
  private drainAfterStaleRequest(): void {
    if (this.status === "conflict" || this.inFlightDoc !== null) {
      return;
    }
    if (this.nextDoc === null && this.retryDoc === null) {
      return;
    }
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
  }

  private onWriteSuccess(newVersion: string): void {
    this.version = newVersion;
    this.versionSeq += 1;
    const completedDoc = this.inFlightDoc;
    this.inFlightDoc = null;
    this.retryDoc = null;
    this.error = null;
    this.retryAttempt = 0;

    const pendingExternal = this.pendingExternalConflict;
    this.pendingExternalConflict = null;
    if (
      pendingExternal !== null &&
      (pendingExternal.diskVersion === undefined ||
        pendingExternal.diskVersion !== newVersion)
    ) {
      this.enterExternalConflict(
        this.nextDoc ?? completedDoc ?? pendingExternal.fallbackDoc,
      );
      return;
    }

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
    this.flushKeepalive = false;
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
      this.pendingExternalConflict = null;
      this.error = err;
      this.retryAttempt = 0;
      this.status = "conflict";
      this.flushRequested = false;
      this.flushKeepalive = false;
      this.emitState();
      this.settleFlushWaiters({
        ok: false,
        status: "conflict",
        version: this.version,
        error: err,
      });
      return;
    }

    if (isOutcomeUnknown(err)) {
      // Unknown outcome (timeout, network error, 5xx): keep the exact failed payload to resend
      // with the old `expectedVersion` before sending any newer edits.
      this.retryDoc = failedDoc;
      this.error = err;

      if (this.retryAttempt < this.maxRetries) {
        this.retryAttempt += 1;
        this.status = "retrying";
        const delay = this.retryDelay(this.retryAttempt);
        this.scheduleRetry(delay);
        this.emitState();
        return;
      }

      // Retries exhausted: stop automatic retries while preserving `retryDoc` and `nextDoc`.
      this.clearTimers();
      const pendingExternal = this.pendingExternalConflict;
      this.pendingExternalConflict = null;
      if (
        pendingExternal !== null &&
        (pendingExternal.diskVersion === undefined ||
          pendingExternal.diskVersion !== this.version)
      ) {
        this.enterExternalConflict(
          this.nextDoc ?? failedDoc ?? pendingExternal.fallbackDoc,
        );
        return;
      }
      this.status = "error";
      this.flushRequested = false;
      this.flushKeepalive = false;
      this.emitState();
      this.settleFlushWaiters({
        ok: false,
        status: "error",
        version: this.version,
        error: err,
      });
      return;
    }

    // Definite 4xx rejection (e.g. 400, 401, 403, 404, 413, 422, 428): the server rejected the
    // request before writing to disk, so `this.version` is still current. Do NOT lock `retryDoc`
    // to a rejected payload; keep the latest unsaved doc in `nextDoc` so a newer edit cleanly
    // supersedes it, while an explicit `flush()` without edits still retries it with `this.version`.
    this.retryDoc = null;
    this.nextDoc = this.nextDoc ?? failedDoc;
    const pendingExternal4xx = this.pendingExternalConflict;
    this.pendingExternalConflict = null;
    if (
      pendingExternal4xx !== null &&
      (pendingExternal4xx.diskVersion === undefined ||
        pendingExternal4xx.diskVersion !== this.version)
    ) {
      this.enterExternalConflict(
        this.nextDoc ?? pendingExternal4xx.fallbackDoc,
      );
      return;
    }
    this.error = err;
    this.retryAttempt = 0;
    this.clearTimers();
    this.status = "error";
    this.flushRequested = false;
    this.flushKeepalive = false;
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
      unsavedDoc: latest,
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
