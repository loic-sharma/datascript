import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FileSaveQueue,
  RuntimeError,
  type FileDocumentInput,
  type WriteResult,
} from "../../runtime/index.ts";
import {
  disposeSaveQueuesOnUnmount,
  flushPendingSaveQueues,
  type SaveQueueEntry,
} from "../useSaveQueues.ts";

function makeEntry(
  path: string,
  writeFile: (
    path: string,
    doc: FileDocumentInput,
    expectedVersion: string,
  ) => Promise<WriteResult>,
): { entry: SaveQueueEntry; unsubscribe: ReturnType<typeof vi.fn> } {
  const queue = new FileSaveQueue({
    runtime: { writeFile },
    path,
    initialVersion: "v1",
    debounceMs: 500,
  });
  const unsubscribe = vi.fn();
  return { entry: { queue, unsubscribe }, unsubscribe };
}

describe("flushPendingSaveQueues", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("flushes pending queues and skips conflict and error queues while reporting unsaved state", async () => {
    const okWrite = vi.fn(async () => ({ version: "v2" }));
    const conflictWrite = vi.fn(async () => {
      throw new RuntimeError("conflict", "changed on disk");
    });
    const errorWrite = vi.fn(async () => {
      throw new RuntimeError("bad_request", "invalid document");
    });

    const pending = makeEntry("pending.dsnb", okWrite);
    const conflicted = makeEntry("conflict.dsnb", conflictWrite);
    const errored = makeEntry("error.dsnb", errorWrite);

    pending.entry.queue.enqueue({ text: "from 'a.csv'" });
    conflicted.entry.queue.enqueue({ text: "from 'b.csv'" });
    errored.entry.queue.enqueue({ text: "from 'c.csv'" });

    // Trigger conflict and error states on the other two queues.
    await conflicted.entry.queue.flush();
    await errored.entry.queue.flush();
    expect(conflicted.entry.queue.getState().status).toBe("conflict");
    expect(errored.entry.queue.getState().status).toBe("error");
    expect(conflictWrite).toHaveBeenCalledTimes(1);
    expect(errorWrite).toHaveBeenCalledTimes(1);

    const anyUnsaved = flushPendingSaveQueues(
      [pending.entry, conflicted.entry, errored.entry],
      () => false,
    );
    expect(anyUnsaved).toBe(true);
    // Only the pending queue should be flushed; conflict and error queues are NOT re-flushed.
    expect(okWrite).toHaveBeenCalledTimes(1);
    expect(conflictWrite).toHaveBeenCalledTimes(1);
    expect(errorWrite).toHaveBeenCalledTimes(1);

    pending.entry.queue.dispose();
    conflicted.entry.queue.dispose();
    errored.entry.queue.dispose();
  });

  it("returns true when all queues are idle but hasOtherUnsaved reports dirty scratchpads or init errors", () => {
    const writeFile = vi.fn(async () => ({ version: "v2" }));
    const idle = makeEntry("clean.dsnb", writeFile);

    expect(flushPendingSaveQueues([idle.entry], () => false)).toBe(false);
    expect(flushPendingSaveQueues([idle.entry], () => true)).toBe(true);
    expect(writeFile).not.toHaveBeenCalled();

    idle.entry.queue.dispose();
  });

  it("passes keepalive: true through to writeFile when flushing during pagehide", () => {
    const writeFile = vi.fn(async () => ({ version: "v2" }));
    const pending = makeEntry("unload.dsnb", writeFile);
    pending.entry.queue.enqueue({ text: "from 'orders.csv'" });

    expect(
      flushPendingSaveQueues([pending.entry], () => false, { keepalive: true }),
    ).toBe(true);
    expect(writeFile).toHaveBeenCalledWith(
      "unload.dsnb",
      { text: "from 'orders.csv'" },
      "v1",
      { keepalive: true },
    );

    pending.entry.queue.dispose();
  });
});

describe("disposeSaveQueuesOnUnmount", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("unsubscribes all entries, flushes non-conflict unsaved queues before disposing, and clears the map", async () => {
    const pendingWrite = vi.fn(async () => ({ version: "v2" }));
    const conflictWrite = vi.fn(async () => {
      throw new RuntimeError("conflict", "changed on disk");
    });
    const idleWrite = vi.fn(async () => ({ version: "v2" }));

    const pending = makeEntry("pending.dsnb", pendingWrite);
    const conflicted = makeEntry("conflict.dsnb", conflictWrite);
    const idle = makeEntry("idle.dsnb", idleWrite);

    pending.entry.queue.enqueue({ text: "from 'a.csv'" });
    conflicted.entry.queue.enqueue({ text: "from 'b.csv'" });
    await conflicted.entry.queue.flush();

    const map = new Map<string, SaveQueueEntry>([
      ["t1", pending.entry],
      ["t2", conflicted.entry],
      ["t3", idle.entry],
    ]);

    disposeSaveQueuesOnUnmount(map);

    expect(map.size).toBe(0);
    expect(pending.unsubscribe).toHaveBeenCalledTimes(1);
    expect(conflicted.unsubscribe).toHaveBeenCalledTimes(1);
    expect(idle.unsubscribe).toHaveBeenCalledTimes(1);
    expect(pendingWrite).toHaveBeenCalledTimes(1);
    expect(conflictWrite).toHaveBeenCalledTimes(1);
    expect(idleWrite).not.toHaveBeenCalled();

    // Let the pending flush's `.finally(() => dispose())` settle cleanly.
    await vi.advanceTimersByTimeAsync(0);
  });
});
