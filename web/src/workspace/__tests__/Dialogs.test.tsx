// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeError, type FileEntry } from "../../runtime/index.ts";
import { ConfirmDeleteDialog } from "../Dialogs.tsx";
import type { OpenTab } from "../types.ts";

afterEach(() => {
  cleanup();
});

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const FOLDER_ENTRY: FileEntry = {
  name: "reports",
  path: "reports",
  kind: "directory",
  isHidden: false,
};

function makeOpenTab(path: string, hasUnsavedChanges = false): OpenTab {
  return {
    id: `tab-${path}`,
    kind: "notebook",
    path,
    title: path.split("/").pop() ?? path,
    loading: false,
    loadError: null,
    cells: [{ id: "c-1", kind: "datascript", text: "from 'orders.csv'" }],
    scriptText: "",
    scriptEditorId: "script-0",
    activeCellId: "c-1",
    quickPreviewDismissed: false,
    saveState: {
      path,
      status: hasUnsavedChanges ? "pending" : "idle",
      version: "v1",
      hasUnsavedChanges,
      unsavedDoc: null,
      error: null,
      retryAttempt: 0,
    },
  };
}

describe("ConfirmDeleteDialog partial-delete (409 PartialDeleteError) UI (M4-40)", () => {
  it("renders Deleted (N) and Remaining (M) lists, hides Delete submit, relabels Cancel to Close, and focuses Close", async () => {
    const onClose = vi.fn();
    const deferred = createDeferred<void>();
    const onConfirmDelete = vi.fn(() => deferred.promise);

    render(
      <ConfirmDeleteDialog
        entry={FOLDER_ENTRY}
        affectedTabs={[makeOpenTab("reports/q1.dsnb", true)]}
        onClose={onClose}
        onConfirmDelete={onConfirmDelete}
      />,
    );

    // Before submitting: Delete button is visible, Cancel is labeled "Cancel", and open-tabs notice shows.
    const cancelBtn = screen.getByTestId(
      "confirm-delete-cancel",
    ) as HTMLButtonElement;
    const submitBtn = screen.getByTestId(
      "confirm-delete-submit",
    ) as HTMLButtonElement;
    expect(cancelBtn.textContent).toContain("Cancel");
    expect(submitBtn).toBeTruthy();
    expect(screen.getByTestId("delete-open-tabs-notice")).toBeTruthy();
    expect(screen.queryByTestId("confirm-delete-partial-details")).toBeNull();

    // Explicitly move focus to Delete before clicking so the post-error focus check is non-vacuous.
    submitBtn.focus();
    expect(document.activeElement).toBe(submitBtn);

    // Trigger Delete and wait for the submitting render (which disables Cancel) before rejecting.
    fireEvent.click(submitBtn);
    await waitFor(() => {
      expect(cancelBtn.disabled).toBe(true);
    });

    await act(async () => {
      deferred.reject(
        new RuntimeError(
          "conflict",
          "Folder could only be partially deleted before encountering a locked file.",
          {
            status: 409,
            partialDelete: {
              partial: true,
              deleted: ["reports/q1.dsnb", "reports/q2.dsnb"],
              remaining: ["reports/locked.dsnb"],
            },
          },
        ),
      );
    });

    const partialDetails = await screen.findByTestId(
      "confirm-delete-partial-details",
    );
    expect(partialDetails.textContent).toContain("Deleted (2):");
    expect(partialDetails.textContent).toContain("reports/q1.dsnb, reports/q2.dsnb");
    expect(partialDetails.textContent).toContain("Remaining (1):");
    expect(partialDetails.textContent).toContain("reports/locked.dsnb");

    expect(screen.getByTestId("confirm-delete-error").textContent).toContain(
      "Folder could only be partially deleted",
    );

    // Delete submit button and open-tabs notice are hidden after a partial delete.
    expect(screen.queryByTestId("confirm-delete-submit")).toBeNull();
    expect(screen.queryByTestId("delete-open-tabs-notice")).toBeNull();

    // Cancel button is re-enabled, relabeled to Close, and receives keyboard focus.
    const closeBtn = screen.getByTestId(
      "confirm-delete-cancel",
    ) as HTMLButtonElement;
    expect(closeBtn.disabled).toBe(false);
    expect(closeBtn.textContent).toContain("Close");
    expect(closeBtn.textContent).not.toContain("Cancel");
    await waitFor(() => {
      expect(document.activeElement).toBe(closeBtn);
    });
    expect(onClose).not.toHaveBeenCalled();

    // Clicking Close dismisses the dialog.
    fireEvent.click(closeBtn);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps Delete button and Cancel label on non-partial refusal errors", async () => {
    const onClose = vi.fn();
    const deferred = createDeferred<void>();
    const onConfirmDelete = vi.fn(() => deferred.promise);

    render(
      <ConfirmDeleteDialog
        entry={FOLDER_ENTRY}
        affectedTabs={[]}
        onClose={onClose}
        onConfirmDelete={onConfirmDelete}
      />,
    );

    const cancelBtn = screen.getByTestId(
      "confirm-delete-cancel",
    ) as HTMLButtonElement;
    const submitBtn = screen.getByTestId(
      "confirm-delete-submit",
    ) as HTMLButtonElement;
    submitBtn.focus();
    expect(document.activeElement).toBe(submitBtn);

    fireEvent.click(submitBtn);
    await waitFor(() => {
      expect(cancelBtn.disabled).toBe(true);
    });

    await act(async () => {
      deferred.reject(
        new RuntimeError(
          "forbidden",
          "Folder contains non-DataScript files (data.csv) and cannot be deleted.",
          { status: 403 },
        ),
      );
    });

    const errBanner = await screen.findByTestId("confirm-delete-error");
    expect(errBanner.textContent).toContain("data.csv");
    expect(screen.queryByTestId("confirm-delete-partial-details")).toBeNull();
    expect(screen.getByTestId("confirm-delete-submit")).toBeTruthy();
    expect(cancelBtn.disabled).toBe(false);
    expect(cancelBtn.textContent).toContain("Cancel");
    await waitFor(() => {
      expect(document.activeElement).toBe(cancelBtn);
    });
  });
});
