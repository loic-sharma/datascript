import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FileSaveQueue,
  RuntimeError,
  type Cell,
  type FileDocumentInput,
  type WriteResult,
} from "../index.ts";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function nb(text: string): FileDocumentInput {
  return { cells: [{ kind: "datascript", text }] };
}

function docsEqual(a: FileDocumentInput, b: FileDocumentInput): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

describe("FileSaveQueue", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("merges edits made while a slow PUT is in flight into exactly one follow-up PUT with the fresh version", async () => {
    const calls: Array<{
      path: string;
      doc: FileDocumentInput;
      expectedVersion: string;
      deferred: Deferred<WriteResult>;
    }> = [];

    const runtime = {
      writeFile: vi.fn(
        (path: string, doc: FileDocumentInput, expectedVersion: string) => {
          const deferred = createDeferred<WriteResult>();
          calls.push({ path, doc, expectedVersion, deferred });
          return deferred.promise;
        },
      ),
    };

    const queue = new FileSaveQueue({
      runtime,
      path: "notebooks/sales.dsnb",
      initialVersion: "v1",
      debounceMs: 500,
    });

    // Edit 1 starts PUT #1 after debounce.
    queue.enqueue(nb("from 'orders.csv' | take 1"));
    expect(calls).toHaveLength(0);
    expect(queue.getState().status).toBe("pending");

    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.expectedVersion).toBe("v1");
    expect(calls[0]!.doc).toEqual(nb("from 'orders.csv' | take 1"));
    expect(queue.getState().status).toBe("saving");

    // Multiple edits arrive while PUT #1 is slow and still in flight.
    await vi.advanceTimersByTimeAsync(100);
    queue.enqueue(nb("from 'orders.csv' | take 2"));
    await vi.advanceTimersByTimeAsync(100);
    queue.enqueue(nb("from 'orders.csv' | take 3"));
    await vi.advanceTimersByTimeAsync(600);
    queue.enqueue(nb("from 'orders.csv' | take 4"));
    // Advance past debounce while PUT #1 is STILL in flight — must never overlap!
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(1);

    // PUT #1 finishes with v2 -> exactly one follow-up PUT #2 with edit 4 and expectedVersion v2.
    calls[0]!.deferred.resolve({ version: "v2" });
    await vi.advanceTimersByTimeAsync(0);

    expect(calls).toHaveLength(2);
    expect(calls[1]!.expectedVersion).toBe("v2");
    expect(calls[1]!.doc).toEqual(nb("from 'orders.csv' | take 4"));
    expect(queue.getState().status).toBe("saving");

    // PUT #2 finishes with v3 -> queue returns to idle with no conflict.
    calls[1]!.deferred.resolve({ version: "v3" });
    await vi.advanceTimersByTimeAsync(0);

    expect(calls).toHaveLength(2);
    expect(queue.getState()).toMatchObject({
      status: "idle",
      version: "v3",
      hasUnsavedChanges: false,
      unsavedDoc: null,
      error: null,
    });
  });

  it("resends the same cells with the old version after a timeout (when original did NOT land), then sends newer edits", async () => {
    // Simulates datascript-server's idempotent PUT on disk.
    let diskVersion = "v1";
    let diskDoc: FileDocumentInput = nb("initial");
    let seq = 1;

    const sent: Array<{ doc: FileDocumentInput; expectedVersion: string }> = [];
    const firstPut = createDeferred<WriteResult>();

    const runtime = {
      writeFile: vi.fn(
        async (
          _path: string,
          doc: FileDocumentInput,
          expectedVersion: string,
        ): Promise<WriteResult> => {
          sent.push({ doc, expectedVersion });
          if (sent.length === 1) {
            return firstPut.promise;
          }
          if (expectedVersion !== diskVersion) {
            if (docsEqual(diskDoc, doc)) {
              return { version: diskVersion };
            }
            throw new RuntimeError("conflict", "changed on disk", {
              status: 409,
            });
          }
          seq += 1;
          diskVersion = `v${seq}`;
          diskDoc = doc;
          return { version: diskVersion };
        },
      ),
    };

    const queue = new FileSaveQueue({
      runtime,
      path: "sales.dsnb",
      initialVersion: "v1",
      debounceMs: 100,
      retryDelayMs: 200,
    });

    queue.enqueue(nb("edit-A"));
    await vi.advanceTimersByTimeAsync(100);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({ doc: nb("edit-A"), expectedVersion: "v1" });

    // Newer edit arrives while edit-A is in flight.
    queue.enqueue(nb("edit-B"));

    // First PUT times out WITHOUT landing on disk.
    firstPut.reject(new RuntimeError("timeout", "Request timed out"));
    await vi.advanceTimersByTimeAsync(0);

    expect(queue.getState().status).toBe("retrying");
    expect(queue.getState().version).toBe("v1");
    expect(queue.getState().unsavedDoc).toEqual(nb("edit-B"));
    expect(sent).toHaveLength(1);

    // Retry fires: must resend edit-A with old expectedVersion "v1", then edit-B with "v2".
    await vi.advanceTimersByTimeAsync(200);
    await vi.advanceTimersByTimeAsync(100);

    expect(sent).toEqual([
      { doc: nb("edit-A"), expectedVersion: "v1" },
      { doc: nb("edit-A"), expectedVersion: "v1" },
      { doc: nb("edit-B"), expectedVersion: "v2" },
    ]);
    expect(diskDoc).toEqual(nb("edit-B"));
    expect(queue.getState()).toMatchObject({
      status: "idle",
      version: "v3",
      hasUnsavedChanges: false,
      error: null,
    });
  });

  it("resends the same cells with the old version after a timeout even when the original HAD landed (idempotent PUT, no 409)", async () => {
    let diskVersion = "v1";
    let diskDoc: FileDocumentInput = nb("initial");
    let seq = 1;

    const sent: Array<{ doc: FileDocumentInput; expectedVersion: string }> = [];
    const firstPut = createDeferred<WriteResult>();

    const runtime = {
      writeFile: vi.fn(
        async (
          _path: string,
          doc: FileDocumentInput,
          expectedVersion: string,
        ): Promise<WriteResult> => {
          sent.push({ doc, expectedVersion });
          if (sent.length === 1) {
            // Original PUT actually lands on disk before the response is lost/times out!
            seq += 1;
            diskVersion = `v${seq}`;
            diskDoc = doc;
            return firstPut.promise;
          }
          if (expectedVersion !== diskVersion) {
            // Server idempotency check (WEB_UI.md §2, files.rs): matching disk content answers 200.
            if (docsEqual(diskDoc, doc)) {
              return { version: diskVersion };
            }
            throw new RuntimeError("conflict", "changed on disk", {
              status: 409,
            });
          }
          seq += 1;
          diskVersion = `v${seq}`;
          diskDoc = doc;
          return { version: diskVersion };
        },
      ),
    };

    const queue = new FileSaveQueue({
      runtime,
      path: "sales.dsnb",
      initialVersion: "v1",
      debounceMs: 100,
      retryDelayMs: 200,
    });

    // Mutate caller's cell array after enqueue to also verify snapshot isolation.
    const cellsA: Cell[] = [{ kind: "datascript", text: "edit-A" }];
    queue.enqueue({ cells: cellsA });
    cellsA[0]!.text = "mutated-after-enqueue";

    await vi.advanceTimersByTimeAsync(100);
    expect(sent).toHaveLength(1);
    expect(diskVersion).toBe("v2");
    expect(diskDoc).toEqual(nb("edit-A"));

    // Newer edit arrives while the client still hasn't heard back from PUT #1.
    queue.enqueue(nb("edit-B"));

    // Client times out even though PUT #1 had landed on disk.
    firstPut.reject(new RuntimeError("timeout", "Request timed out"));
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.getState().status).toBe("retrying");

    // Retry resends edit-A with old expectedVersion v1 -> idempotent 200 { version: "v2" } ->
    // then sends edit-B with v2 -> 200 { version: "v3" }, zero conflicts!
    await vi.advanceTimersByTimeAsync(200);
    await vi.advanceTimersByTimeAsync(100);

    expect(sent).toEqual([
      { doc: nb("edit-A"), expectedVersion: "v1" },
      { doc: nb("edit-A"), expectedVersion: "v1" },
      { doc: nb("edit-B"), expectedVersion: "v2" },
    ]);
    expect(diskDoc).toEqual(nb("edit-B"));
    expect(queue.getState()).toMatchObject({
      status: "idle",
      version: "v3",
      hasUnsavedChanges: false,
      error: null,
    });
  });

  it("stops the queue on 409 Conflict, keeps unsaved edits in memory, and supports Reload / Overwrite actions", async () => {
    const conflictErr = new RuntimeError(
      "conflict",
      "file `sales.dsnb` has changed on disk since version `v1`",
      { status: 409 },
    );

    const writeFile = vi
      .fn<
        (
          path: string,
          doc: FileDocumentInput,
          expectedVersion: string,
        ) => Promise<WriteResult>
      >()
      .mockRejectedValueOnce(conflictErr)
      .mockResolvedValueOnce({ version: "v-overwritten" });

    const queue = new FileSaveQueue({
      runtime: { writeFile },
      path: "sales.dsnb",
      initialVersion: "v1",
      debounceMs: 100,
    });

    queue.enqueue(nb("my-unsaved-edit"));
    await vi.advanceTimersByTimeAsync(100);

    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(queue.getState()).toMatchObject({
      status: "conflict",
      version: "v1",
      hasUnsavedChanges: true,
      unsavedDoc: nb("my-unsaved-edit"),
      error: conflictErr,
    });

    // Further edits while conflicted stay in memory and do NOT trigger any PUT.
    queue.enqueue(nb("my-even-newer-edit"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(queue.getState()).toMatchObject({
      status: "conflict",
      hasUnsavedChanges: true,
      unsavedDoc: nb("my-even-newer-edit"),
    });

    // flush() while conflicted does not send a PUT and reports conflict.
    const flushWhileConflict = await queue.flush();
    expect(flushWhileConflict).toEqual({
      ok: false,
      status: "conflict",
      version: "v1",
      error: conflictErr,
    });
    expect(writeFile).toHaveBeenCalledTimes(1);

    // Overwrite disk action: adopt fresh disk version and flush preserved edits.
    const overwriteResult = await queue.resolveConflictWithVersion("v-disk-2");
    expect(overwriteResult).toEqual({
      ok: true,
      status: "idle",
      version: "v-overwritten",
    });
    expect(writeFile).toHaveBeenCalledTimes(2);
    expect(writeFile).toHaveBeenNthCalledWith(
      2,
      "sales.dsnb",
      nb("my-even-newer-edit"),
      "v-disk-2",
    );
    expect(queue.getState()).toMatchObject({
      status: "idle",
      version: "v-overwritten",
      hasUnsavedChanges: false,
      unsavedDoc: null,
      error: null,
    });
  });

  it("flush resolves only after the last queued save answers", async () => {
    const deferreds: Array<Deferred<WriteResult>> = [];
    const writeFile = vi.fn(() => {
      const d = createDeferred<WriteResult>();
      deferreds.push(d);
      return d.promise;
    });

    const queue = new FileSaveQueue({
      runtime: { writeFile },
      path: "query.ds",
      initialVersion: "v1",
      debounceMs: 500,
    });

    // Idle flush resolves immediately.
    await expect(queue.flush()).resolves.toEqual({
      ok: true,
      status: "idle",
      version: "v1",
    });

    // Start PUT #1 via debounce.
    queue.enqueue({ text: "print 1" });
    await vi.advanceTimersByTimeAsync(500);
    expect(deferreds).toHaveLength(1);

    // Queue edit #2 while PUT #1 is in flight, then call flush().
    queue.enqueue({ text: "print 2" });

    let settled = false;
    const flushPromise = queue.flush().then((res) => {
      settled = true;
      return res;
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);

    // PUT #1 answers -> PUT #2 starts immediately, flush MUST still wait!
    deferreds[0]!.resolve({ version: "v2" });
    await vi.advanceTimersByTimeAsync(0);
    expect(deferreds).toHaveLength(2);
    expect(settled).toBe(false);

    // Edit #3 arrives while PUT #2 is in flight.
    queue.enqueue({ text: "print 3" });
    deferreds[1]!.resolve({ version: "v3" });
    await vi.advanceTimersByTimeAsync(0);
    expect(deferreds).toHaveLength(3);
    expect(settled).toBe(false);

    // PUT #3 answers -> NOW flush resolves with the final version.
    deferreds[2]!.resolve({ version: "v4" });
    const result = await flushPromise;
    expect(settled).toBe(true);
    expect(result).toEqual({ ok: true, status: "idle", version: "v4" });
    expect(writeFile).toHaveBeenNthCalledWith(
      1,
      "query.ds",
      { text: "print 1" },
      "v1",
    );
    expect(writeFile).toHaveBeenNthCalledWith(
      2,
      "query.ds",
      { text: "print 2" },
      "v2",
    );
    expect(writeFile).toHaveBeenNthCalledWith(
      3,
      "query.ds",
      { text: "print 3" },
      "v3",
    );
  });

  it("stops on definite 4xx (401/413) without retry spam, retries on flush if unedited, and lets newer edits supersede rejected payloads", async () => {
    const authErr = new RuntimeError("unauthorized", "session expired", {
      status: 401,
    });
    const writeFile = vi
      .fn<
        (
          path: string,
          doc: FileDocumentInput,
          expectedVersion: string,
        ) => Promise<WriteResult>
      >()
      .mockRejectedValueOnce(authErr)
      .mockResolvedValueOnce({ version: "v2" });

    const queue = new FileSaveQueue({
      runtime: { writeFile },
      path: "sales.dsnb",
      initialVersion: "v1",
      debounceMs: 100,
      retryDelayMs: 100,
    });

    queue.enqueue(nb("edit-1"));
    await vi.advanceTimersByTimeAsync(100);

    expect(queue.getState()).toMatchObject({
      status: "error",
      version: "v1",
      hasUnsavedChanges: true,
      unsavedDoc: nb("edit-1"),
      error: authErr,
    });
    // No automatic retries on 401.
    await vi.advanceTimersByTimeAsync(5000);
    expect(writeFile).toHaveBeenCalledTimes(1);

    // Clicking Retry / flush without making a new edit still resends edit-1 with v1.
    const flushRes = await queue.flush();
    expect(flushRes).toEqual({ ok: true, status: "idle", version: "v2" });
    expect(writeFile).toHaveBeenNthCalledWith(
      2,
      "sales.dsnb",
      nb("edit-1"),
      "v1",
    );
  });

  it("a definite 4xx (e.g. 413 payload too large) does not block newer smaller edits", async () => {
    const sent: string[] = [];
    const runtime = {
      writeFile: vi.fn(
        async (_path: string, doc: FileDocumentInput, expectedVersion: string) => {
          const text = "cells" in doc && doc.cells ? doc.cells[0]!.text : doc.text ?? "";
          sent.push(`${text}@${expectedVersion}`);
          if (text.startsWith("HUGE")) {
            throw new RuntimeError("bad_request", "length limit exceeded", {
              status: 413,
            });
          }
          return { version: "v2" };
        },
      ),
    };

    const queue = new FileSaveQueue({
      runtime,
      path: "a.dsnb",
      initialVersion: "v1",
      debounceMs: 10,
    });

    queue.enqueue(nb("HUGE paste"));
    await vi.advanceTimersByTimeAsync(10);
    expect(queue.getState().status).toBe("error");

    // User undoes the huge paste; the smaller edit must supersede it and save cleanly with v1.
    queue.enqueue(nb("small"));
    await vi.advanceTimersByTimeAsync(10);
    const result = await queue.flush();
    expect(result).toEqual({ ok: true, status: "idle", version: "v2" });
    expect(sent).toEqual(["HUGE paste@v1", "small@v1"]);
  });

  it("ignores stale in-flight responses after resetFromDisk (Reload from disk) and notifies subscribers", async () => {
    const slowPut = createDeferred<WriteResult>();
    const writeFile = vi.fn(() => slowPut.promise);

    const queue = new FileSaveQueue({
      runtime: { writeFile },
      path: "sales.dsnb",
      initialVersion: "v1",
      debounceMs: 50,
    });

    const statuses: string[] = [];
    const unsubscribe = queue.subscribe((s) => statuses.push(s.status));

    queue.enqueue(nb("stale-edit"));
    await vi.advanceTimersByTimeAsync(50);
    expect(queue.getState().status).toBe("saving");

    // User reloads from disk while old PUT is still in flight.
    queue.resetFromDisk("v-reloaded");
    expect(queue.getState()).toMatchObject({
      status: "idle",
      version: "v-reloaded",
      hasUnsavedChanges: false,
    });

    // Stale PUT eventually resolves with an outdated version — must be ignored!
    slowPut.resolve({ version: "v-stale" });
    await vi.advanceTimersByTimeAsync(0);

    expect(queue.getState().version).toBe("v-reloaded");
    expect(statuses).toEqual(["pending", "saving", "idle"]);

    unsubscribe();
    queue.dispose();
  });

  it("exhausts maxRetries on persistent transient failures, settles flush with error, and keeps retryDoc + nextDoc", async () => {
    const netErr = new RuntimeError("network", "connection refused");
    const writeFile = vi
      .fn<
        (
          path: string,
          doc: FileDocumentInput,
          expectedVersion: string,
        ) => Promise<WriteResult>
      >()
      .mockRejectedValueOnce(netErr)
      .mockRejectedValueOnce(netErr)
      .mockRejectedValueOnce(netErr)
      .mockResolvedValueOnce({ version: "v2" })
      .mockResolvedValueOnce({ version: "v3" });

    const queue = new FileSaveQueue({
      runtime: { writeFile },
      path: "sales.dsnb",
      initialVersion: "v1",
      debounceMs: 50,
      retryDelayMs: 100,
      maxRetries: 2,
    });

    queue.enqueue(nb("edit-1"));
    const flushPromise = queue.flush();
    queue.enqueue(nb("edit-2"));

    // Initial attempt + 2 automatic retries fail.
    await vi.advanceTimersByTimeAsync(200);
    const failedResult = await flushPromise;

    expect(writeFile).toHaveBeenCalledTimes(3);
    expect(failedResult).toEqual({
      ok: false,
      status: "error",
      version: "v1",
      error: netErr,
    });
    expect(queue.getState()).toMatchObject({
      status: "error",
      version: "v1",
      hasUnsavedChanges: true,
      unsavedDoc: nb("edit-2"),
    });

    // Manual flush later resends edit-1 with old v1 first, then edit-2 with v2.
    const recovered = await queue.flush();
    expect(recovered).toEqual({ ok: true, status: "idle", version: "v3" });
    expect(writeFile).toHaveBeenNthCalledWith(
      4,
      "sales.dsnb",
      nb("edit-1"),
      "v1",
    );
    expect(writeFile).toHaveBeenNthCalledWith(
      5,
      "sales.dsnb",
      nb("edit-2"),
      "v2",
    );
  });

  it("preserves newer queued edits when an in-flight PUT fails with 409 Conflict", async () => {
    const deferred = createDeferred<WriteResult>();
    const writeFile = vi.fn(() => deferred.promise);

    const queue = new FileSaveQueue({
      runtime: { writeFile },
      path: "sales.dsnb",
      initialVersion: "v1",
      debounceMs: 50,
    });

    queue.enqueue(nb("edit-in-flight"));
    await vi.advanceTimersByTimeAsync(50);

    // Newer edit arrives before the 409 response returns.
    queue.enqueue(nb("edit-newer-local"));

    deferred.reject(
      new RuntimeError("conflict", "changed on disk", { status: 409 }),
    );
    await vi.advanceTimersByTimeAsync(0);

    expect(queue.getState()).toMatchObject({
      status: "conflict",
      hasUnsavedChanges: true,
      unsavedDoc: nb("edit-newer-local"),
    });
  });

  it("handles debounceMs === 0 without double-emitting and handles synchronous writeFile throws without wedging", async () => {
    const statuses: string[] = [];
    let shouldThrowSync = true;
    const writeFile = vi.fn(
      (_path: string, _doc: FileDocumentInput, _expectedVersion: string) => {
        if (shouldThrowSync) {
          shouldThrowSync = false;
          throw new RuntimeError("unauthorized", "sync auth failure", {
            status: 401,
          });
        }
        return Promise.resolve({ version: "v2" });
      },
    );

    const queue = new FileSaveQueue({
      runtime: { writeFile },
      path: "query.ds",
      initialVersion: "v1",
      debounceMs: 0,
    });
    queue.subscribe((s) => statuses.push(s.status));

    queue.enqueue({ text: "print 1" });
    expect(statuses).toEqual(["saving"]);

    await vi.advanceTimersByTimeAsync(0);
    expect(queue.getState().status).toBe("error");
    expect(statuses).toEqual(["saving", "error"]);

    // Queue is not wedged: flush() retries cleanly and succeeds.
    const res = await queue.flush();
    expect(res).toEqual({ ok: true, status: "idle", version: "v2" });
    expect(statuses).toEqual(["saving", "error", "saving", "idle"]);
  });

  it("flush cancels pending debounce/retry timers immediately and dispose settles pending flush waiters", async () => {
    const first = createDeferred<WriteResult>();
    const second = createDeferred<WriteResult>();
    const writeFile = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    const queue = new FileSaveQueue({
      runtime: { writeFile },
      path: "query.ds",
      initialVersion: "v1",
      debounceMs: 1000,
      retryDelayMs: 5000,
    });

    // flush() during debounce cancels timer and sends immediately.
    queue.enqueue({ text: "v1-edit" });
    const flush1 = queue.flush();
    expect(writeFile).toHaveBeenCalledTimes(1);

    // Timeout triggers retrying state with 5s retry timer.
    first.reject(new RuntimeError("timeout", "timed out"));
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.getState().status).toBe("retrying");

    // Calling flush() while retrying cancels the 5s retry timer and resends immediately.
    const flush2 = queue.flush();
    expect(writeFile).toHaveBeenCalledTimes(2);
    expect(queue.getState().status).toBe("saving");

    // Disposing settles all waiting flush promises cleanly with kind "disposed" instead of hanging.
    queue.dispose();
    const [res1, res2] = await Promise.all([flush1, flush2]);
    expect(res1.ok).toBe(false);
    expect(res2.ok).toBe(false);
    if (!res1.ok && !res2.ok) {
      expect(res1.error.kind).toBe("disposed");
      expect(res2.error.kind).toBe("disposed");
    }
    const afterDispose = await queue.flush();
    expect(afterDispose.ok).toBe(false);
    if (!afterDispose.ok) {
      expect(afterDispose.error.kind).toBe("disposed");
    }
  });

  it("enforces at most one PUT in flight even across resolveConflictWithVersion and resetFromDisk", async () => {
    let activeCalls = 0;
    let maxConcurrent = 0;
    const deferreds: Array<Deferred<WriteResult>> = [];

    const writeFile = vi.fn(() => {
      activeCalls += 1;
      maxConcurrent = Math.max(maxConcurrent, activeCalls);
      const d = createDeferred<WriteResult>();
      deferreds.push(d);
      return d.promise.finally(() => {
        activeCalls -= 1;
      });
    });

    const queue = new FileSaveQueue({
      runtime: { writeFile },
      path: "sales.dsnb",
      initialVersion: "v1",
      debounceMs: 0,
    });

    // Start PUT #1 immediately (debounceMs: 0).
    queue.enqueue(nb("edit-1"));
    expect(writeFile).toHaveBeenCalledTimes(1);

    // Calling resolveConflictWithVersion outside status "conflict" throws instead of firing a 2nd PUT.
    expect(() => queue.resolveConflictWithVersion("v9")).toThrowError(
      RuntimeError,
    );
    expect(writeFile).toHaveBeenCalledTimes(1);

    // Calling resetFromDisk while PUT #1 is still on the wire, then immediately editing,
    // must NOT start PUT #2 until PUT #1 settles.
    queue.resetFromDisk("v-reloaded");
    queue.enqueue(nb("edit-after-reload"));
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(queue.getState().status).toBe("pending");

    // Once stale PUT #1 settles, its stale version is ignored and PUT #2 starts with v-reloaded.
    deferreds[0]!.resolve({ version: "v-stale" });
    await vi.advanceTimersByTimeAsync(0);

    expect(writeFile).toHaveBeenCalledTimes(2);
    expect(writeFile).toHaveBeenNthCalledWith(
      2,
      "sales.dsnb",
      nb("edit-after-reload"),
      "v-reloaded",
    );
    expect(maxConcurrent).toBe(1);

    deferreds[1]!.resolve({ version: "v-final" });
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.getState()).toMatchObject({
      status: "idle",
      version: "v-final",
      hasUnsavedChanges: false,
    });
  });

  it("forwards keepalive: true from flush({ keepalive: true }) to runtime.writeFile", async () => {
    const writeFile = vi.fn(async () => ({ version: "v2" }));
    const queue = new FileSaveQueue({
      runtime: { writeFile },
      path: "sales.dsnb",
      initialVersion: "v1",
      debounceMs: 500,
    });

    queue.enqueue(nb("from 'orders.csv'"));
    const result = await queue.flush({ keepalive: true });
    expect(result).toEqual({ ok: true, status: "idle", version: "v2" });
    expect(writeFile).toHaveBeenCalledWith(
      "sales.dsnb",
      nb("from 'orders.csv'"),
      "v1",
      { keepalive: true },
    );
  });

  it("markExternalConflict ignores matching versions, enters conflict immediately on external edits, and preserves doc for Overwrite disk", async () => {
    const writeFile = vi.fn(async () => ({ version: "v3" }));
    const queue = new FileSaveQueue({
      runtime: { writeFile },
      path: "sales.dsnb",
      initialVersion: "v1",
      debounceMs: 500,
    });

    // Matching version (e.g. our own save) is ignored.
    expect(queue.markExternalConflict(nb("initial"), "v1")).toBe(false);
    expect(queue.getState().status).toBe("idle");

    // External change with different version transitions directly to conflict without any save.
    expect(queue.markExternalConflict(nb("initial"), "v2-external")).toBe(true);
    expect(queue.getState().status).toBe("conflict");
    expect(writeFile).not.toHaveBeenCalled();

    // Resolving via Overwrite disk writes the preserved in-memory doc on top of the disk version.
    const res = await queue.resolveConflictWithVersion("v2-external");
    expect(res).toEqual({ ok: true, status: "idle", version: "v3" });
    expect(writeFile).toHaveBeenCalledWith(
      "sales.dsnb",
      nb("initial"),
      "v2-external",
    );
  });

  it("ignores stale rescan markExternalConflict when a save already advanced past observedAtVersion", async () => {
    const writeFile = vi.fn(async () => ({ version: "v2" }));
    const queue = new FileSaveQueue({
      runtime: { writeFile },
      path: "sales.dsnb",
      initialVersion: "v1",
      debounceMs: 500,
    });

    const versionBeforeRescan = queue.getState().version;
    const seqBeforeRescan = queue.getVersionSeq();

    // Auto-save completes while the reconnect rescan's GET /api/file is in flight.
    queue.enqueue(nb("from 'orders.csv' | take 5"));
    const flushRes = await queue.flush();
    expect(flushRes).toEqual({ ok: true, status: "idle", version: "v2" });
    expect(queue.getVersionSeq()).toBeGreaterThan(seqBeforeRescan);

    // Stale GET resolves with old version "v1" observed when queue was at "v1": MUST NOT conflict.
    expect(
      queue.markExternalConflict(
        nb("from 'orders.csv' | take 5"),
        "v1",
        versionBeforeRescan,
      ),
    ).toBe(false);
    expect(queue.getState()).toMatchObject({
      status: "idle",
      version: "v2",
      hasUnsavedChanges: false,
    });
  });

  it("retargetPath updates the queue path and optional version without triggering conflict (M4-16)", async () => {
    const writeFile = vi.fn(async () => ({ version: "v3" }));
    const queue = new FileSaveQueue({
      runtime: { writeFile },
      path: "notebooks/sales.dsnb",
      initialVersion: "v1",
      debounceMs: 50,
    });

    const states: string[] = [];
    queue.subscribe((s) => states.push(`${s.path}@${s.version}:${s.status}`));

    queue.retargetPath("notebooks/revenue.dsnb", "v2");
    expect(queue.path).toBe("notebooks/revenue.dsnb");
    expect(queue.getState()).toMatchObject({
      path: "notebooks/revenue.dsnb",
      version: "v2",
      status: "idle",
      hasUnsavedChanges: false,
    });

    queue.enqueue(nb("from 'orders.csv' | take 20"));
    const res = await queue.flush();
    expect(res).toEqual({ ok: true, status: "idle", version: "v3" });
    expect(writeFile).toHaveBeenCalledWith(
      "notebooks/revenue.dsnb",
      nb("from 'orders.csv' | take 20"),
      "v2",
    );
    expect(states[0]).toBe("notebooks/revenue.dsnb@v2:idle");
  });
});
