import type { Page, Route } from "@playwright/test";
import {
  attachCspMonitor,
  expect,
  flushWatcherRoundTrip,
  signIn,
  startDsUi,
  test,
} from "./harness.ts";

const ORDERS_CSV = [
  "order_id,customer_id,amount",
  "1,c-001,120.5",
  "2,c-002,89.0",
  "3,c-001,250.0",
  "",
].join("\n");

const SHARED_NOTEBOOK = [
  "# Shared analysis",
  "",
  "```ds",
  "from 'orders.csv' | take 2",
  "```",
  "",
].join("\n");

const NESTED_NOTEBOOK = [
  "# Nested analysis",
  "",
  "```ds",
  "from '../orders.csv' | take 1",
  "```",
  "",
].join("\n");

const REMOVABLE_NOTEBOOK = [
  "# Removable",
  "",
  "```ds",
  "from 'orders.csv' | take 3",
  "```",
  "",
].join("\n");

async function getBrowserModKey(page: Page): Promise<"Meta" | "Control"> {
  const isMac = await page.evaluate(() => {
    const nav = navigator as Navigator & {
      userAgentData?: { platform?: string };
    };
    const platform =
      nav.userAgentData?.platform ||
      navigator.platform ||
      navigator.userAgent ||
      "";
    return /mac|iphone|ipad|ipod/i.test(platform);
  });
  return isMac ? "Meta" : "Control";
}

test.describe("M4-39 multi-window live sync & rename remapping (real ds ui)", () => {
  test("syncs creates, concurrent edits without self-echo, file/folder rename tab remapping, and deletes across two windows on one ds ui server", async ({
    context,
  }) => {
    const instance = await startDsUi({
      rootName: "multi-window-demo",
      files: {
        "orders.csv": ORDERS_CSV,
        "shared.dsnb": SHARED_NOTEBOOK,
        "removable.dsnb": REMOVABLE_NOTEBOOK,
        "notebooks/nested.dsnb": NESTED_NOTEBOOK,
      },
    });

    try {
      const pageA = await context.newPage();
      const pageB = await context.newPage();
      const monitorA = await attachCspMonitor(pageA);
      const monitorB = await attachCspMonitor(pageB);

      // Sign both tabs into the SAME ds ui server.
      await signIn(pageA, instance);
      await signIn(pageB, instance);
      await expect(pageA.getByTestId("workspace-shell")).toBeVisible();
      await expect(pageB.getByTestId("workspace-shell")).toBeVisible();
      await expect(pageA.getByTestId("tree-row-shared.dsnb")).toBeVisible();
      await expect(pageB.getByTestId("tree-row-shared.dsnb")).toBeVisible();

      const modKeyA = await getBrowserModKey(pageA);

      // 1. Creating a new notebook in Window A appears live in Window B's file tree.
      await pageA.getByTestId("new-notebook-button").click();
      await expect(pageA.getByTestId("new-notebook-dialog")).toBeVisible();
      await pageA
        .getByTestId("new-notebook-name-input")
        .fill("created_in_a.dsnb");
      await pageA.getByTestId("new-notebook-submit").click();
      await expect(pageA.getByTestId("new-notebook-dialog")).toBeHidden();
      await expect(
        pageA.getByTestId("tree-row-created_in_a.dsnb"),
      ).toBeVisible();
      await expect(
        pageB.getByTestId("tree-row-created_in_a.dsnb"),
      ).toBeVisible({ timeout: 10_000 });

      // 2. Concurrent edits on `shared.dsnb`: saving in Window A produces NO self-echo conflict
      //    banner in A while Window B shows a conflict banner preserving B's local edits.
      await pageA.getByTestId("tree-row-shared.dsnb").click();
      await pageB.getByTestId("tree-row-shared.dsnb").click();

      const sharedTabA = pageA.locator(
        '[data-testid="open-tab"][data-tab-path="shared.dsnb"]',
      );
      const sharedTabB = pageB.locator(
        '[data-testid="open-tab"][data-tab-path="shared.dsnb"]',
      );
      await expect(sharedTabA).toBeVisible();
      await expect(sharedTabB).toBeVisible();

      // Pause Window B's PUT requests briefly so Window B definitely has unsaved local edits in
      // memory while Window A commits its save first.
      let releasePutB!: () => void;
      const putGateB = new Promise<void>((resolve) => {
        releasePutB = resolve;
      });
      const routePutB = async (route: Route) => {
        if (route.request().method() === "PUT") {
          await putGateB;
        }
        await route.continue();
      };
      let putRouteActive = true;
      const releasePutRouteB = async () => {
        releasePutB();
        if (putRouteActive) {
          putRouteActive = false;
          await pageB.unroute("**/api/file**", routePutB);
        }
      };
      await pageB.route("**/api/file**", routePutB);

      const editorB = pageB.getByTestId("notebook-cell").nth(1).locator(".cm-content");
      try {
        await editorB.click();
        await pageB.keyboard.press("End");
        await pageB.keyboard.type(" // edit-from-b");
        await expect(editorB).toContainText("edit-from-b");

        const editorA = pageA
          .getByTestId("notebook-cell")
          .nth(1)
          .locator(".cm-content");
        await editorA.click();
        await pageA.keyboard.press("End");
        const saveAPromise = pageA.waitForResponse(
          (resp) =>
            resp.request().method() === "PUT" &&
            new URL(resp.url()).pathname === "/api/file",
        );
        await pageA.keyboard.type(" // edit-from-a");
        await pageA.keyboard.press(`${modKeyA}+s`);
        const saveAResp = await saveAPromise;
        expect(saveAResp.status()).toBe(200);
        await expect(sharedTabA).toHaveAttribute("data-save-status", "saved");

        // Release Window B's PUT gate as soon as Window A's save is confirmed on disk. If
        // Window B's 500ms debounce already fired while A was saving, letting B's stale-version
        // PUT settle (409 Conflict) avoids deadlocking behind FileSaveQueue's in-flight deferral
        // of workspaceChanged while still preventing B from overwriting A's save.
        await releasePutRouteB();

        // Window B receives Window A's save broadcast (or 409 from its stale PUT) and shows the
        // conflict banner while keeping Window B's unsaved local text intact.
        await expect(pageB.getByTestId("conflict-banner")).toBeVisible({
          timeout: 10_000,
        });
        await expect(editorB).toContainText("edit-from-b");
      } finally {
        await releasePutRouteB();
      }

      // Flush one full server watcher cycle in Window A — A must still have NO self-echo
      // conflict banner!
      await flushWatcherRoundTrip(pageA, instance.workspaceDir, "multi_win");
      await expect(pageA.getByTestId("conflict-banner")).toHaveCount(0);
      await expect(sharedTabA).toHaveAttribute("data-save-status", "saved");

      // Reload from disk in Window B -> clears banner and picks up Window A's saved edit.
      await pageB.getByTestId("conflict-reload-button").click();
      await expect(pageB.getByTestId("conflict-banner")).toHaveCount(0);
      await expect(
        pageB.getByTestId("notebook-cell").nth(1).locator(".cm-content"),
      ).toContainText("edit-from-a");

      // 3. Renaming an open notebook (`shared.dsnb` -> `renamed_shared.dsnb`) in Window A remaps
      //    the open tab and tree in Window B with no conflict banner in either window.
      await pageA
        .getByTestId("tree-row-shared.dsnb")
        .click({ button: "right" });
      await pageA.getByTestId("tree-menu-rename").click();
      await expect(pageA.getByTestId("rename-entry-dialog")).toBeVisible();
      await pageA
        .getByTestId("rename-entry-name-input")
        .fill("renamed_shared.dsnb");
      await pageA.getByTestId("rename-entry-submit").click();
      await expect(pageA.getByTestId("rename-entry-dialog")).toBeHidden();

      await expect(
        pageA.locator(
          '[data-testid="open-tab"][data-tab-path="renamed_shared.dsnb"]',
        ),
      ).toBeVisible();
      await expect(
        pageB.locator(
          '[data-testid="open-tab"][data-tab-path="renamed_shared.dsnb"]',
        ),
      ).toBeVisible({ timeout: 10_000 });
      await expect(
        pageB.locator('[data-testid="open-tab"][data-tab-path="shared.dsnb"]'),
      ).toHaveCount(0);
      await expect(
        pageB.getByTestId("tree-row-renamed_shared.dsnb"),
      ).toBeVisible();
      await expect(pageB.getByTestId("tree-row-shared.dsnb")).toHaveCount(0);
      await expect(pageA.getByTestId("conflict-banner")).toHaveCount(0);
      await expect(pageB.getByTestId("conflict-banner")).toHaveCount(0);

      // 4. Renaming a parent folder (`notebooks` -> `analyses`) containing an open notebook
      //    (`notebooks/nested.dsnb`) in Window A remaps the open tab in Window B.
      await pageA.getByTestId("tree-row-notebooks").click();
      await pageA.getByTestId("tree-row-notebooks/nested.dsnb").click();
      await pageB.getByTestId("tree-row-notebooks").click();
      await pageB.getByTestId("tree-row-notebooks/nested.dsnb").click();
      await expect(
        pageA.locator(
          '[data-testid="open-tab"][data-tab-path="notebooks/nested.dsnb"]',
        ),
      ).toBeVisible();
      await expect(
        pageB.locator(
          '[data-testid="open-tab"][data-tab-path="notebooks/nested.dsnb"]',
        ),
      ).toBeVisible();

      await pageA.getByTestId("tree-row-notebooks").click({ button: "right" });
      await pageA.getByTestId("tree-menu-rename").click();
      await expect(pageA.getByTestId("rename-entry-dialog")).toBeVisible();
      await pageA.getByTestId("rename-entry-name-input").fill("analyses");
      await pageA.getByTestId("rename-entry-submit").click();
      await expect(pageA.getByTestId("rename-entry-dialog")).toBeHidden();

      await expect(
        pageA.locator(
          '[data-testid="open-tab"][data-tab-path="analyses/nested.dsnb"]',
        ),
      ).toBeVisible();
      await expect(
        pageB.locator(
          '[data-testid="open-tab"][data-tab-path="analyses/nested.dsnb"]',
        ),
      ).toBeVisible({ timeout: 10_000 });
      await expect(
        pageB.locator(
          '[data-testid="open-tab"][data-tab-path="notebooks/nested.dsnb"]',
        ),
      ).toHaveCount(0);
      await expect(pageB.getByTestId("tree-row-analyses")).toBeVisible();
      await expect(
        pageB.getByTestId("tree-row-analyses/nested.dsnb"),
      ).toBeVisible();
      await expect(pageB.getByTestId("tree-row-notebooks")).toHaveCount(0);
      await expect(pageA.getByTestId("conflict-banner")).toHaveCount(0);
      await expect(pageB.getByTestId("conflict-banner")).toHaveCount(0);

      // 5. Deleting a closed file (`removable.dsnb`) and an open file (`analyses/nested.dsnb`) in
      //    Window A reflects live in Window B (tree updates + open tab in B flags conflict).
      await pageA
        .getByTestId("tree-row-removable.dsnb")
        .click({ button: "right" });
      await pageA.getByTestId("tree-menu-delete").click();
      await expect(pageA.getByTestId("confirm-delete-dialog")).toBeVisible();
      await pageA.getByTestId("confirm-delete-submit").click();
      await expect(pageA.getByTestId("confirm-delete-dialog")).toBeHidden();
      await expect(pageA.getByTestId("tree-row-removable.dsnb")).toHaveCount(0);
      await expect(pageB.getByTestId("tree-row-removable.dsnb")).toHaveCount(
        0,
        { timeout: 10_000 },
      );

      await pageA
        .getByTestId("tree-row-analyses/nested.dsnb")
        .click({ button: "right" });
      await pageA.getByTestId("tree-menu-delete").click();
      await expect(pageA.getByTestId("confirm-delete-dialog")).toBeVisible();
      await pageA.getByTestId("confirm-delete-submit").click();
      await expect(pageA.getByTestId("confirm-delete-dialog")).toBeHidden();

      await expect(
        pageA.locator(
          '[data-testid="open-tab"][data-tab-path="analyses/nested.dsnb"]',
        ),
      ).toHaveCount(0);
      await expect(
        pageB.getByTestId("tree-row-analyses/nested.dsnb"),
      ).toHaveCount(0, { timeout: 10_000 });
      await expect(pageB.getByTestId("conflict-banner")).toBeVisible({
        timeout: 10_000,
      });

      expect(await monitorA.getViolations()).toEqual([]);
      expect(await monitorB.getViolations()).toEqual([]);
      expect(monitorA.pageErrors).toEqual([]);
      expect(monitorB.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });
});
