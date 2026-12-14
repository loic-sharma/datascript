import fs from "node:fs";
import path from "node:path";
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
  "o-1,c-1,120.50",
  "o-2,c-2,85.00",
  "o-3,c-1,240.00",
].join("\n") + "\n";

const SALES_NOTEBOOK = [
  "# Sales Analysis",
  "",
  "```ds",
  "from '../data/orders.csv' | take 5",
  "```",
  "",
].join("\n");

const EXISTING_NOTEBOOK = [
  "# Existing Report",
  "",
  "```ds",
  "from '../data/orders.csv' | take 2",
  "```",
  "",
].join("\n");

const ADHOC_SCRIPT = "from '../data/orders.csv' | take 3\n";

test.describe("M4-16 Safe file & folder management", () => {
  test("creates folders, renames an open notebook & folder without triggering conflict banner, protects data/hidden-data folders, and deletes cleanly", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "file-mgmt-e2e",
      files: {
        "data/orders.csv": ORDERS_CSV,
        "notebooks/sales.dsnb": SALES_NOTEBOOK,
        "notebooks/existing.dsnb": EXISTING_NOTEBOOK,
        "notebooks/adhoc.ds": ADHOC_SCRIPT,
        "clutter_folder/notes.dsnb": "# Clutter test\n",
        "clutter_folder/.DS_Store": "finder-clutter",
        "guarded_folder/keep.dsnb": "# Guarded notebook\n",
        "guarded_folder/.secret.csv": "a,b\n1,2\n",
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);
      await expect(page.getByTestId("workspace-shell")).toBeVisible();

      // 1. Create a new top-level folder from the File Explorer header.
      await page.getByTestId("new-folder-button").click();
      await expect(page.getByTestId("new-folder-dialog")).toBeVisible();
      await page.getByTestId("new-folder-name-input").fill("reports");
      await page.getByTestId("new-folder-submit").click();
      await expect(page.getByTestId("new-folder-dialog")).toBeHidden();
      await expect(page.getByTestId("tree-row-reports")).toBeVisible();
      expect(fs.existsSync(path.join(instance.workspaceDir, "reports"))).toBe(
        true,
      );

      // 2. Data files NEVER expose Rename or Delete actions in the tree.
      await page.getByTestId("tree-row-data").click();
      await expect(page.getByTestId("tree-row-data/orders.csv")).toBeVisible();
      await expect(
        page.getByTestId("tree-actions-data/orders.csv"),
      ).toHaveCount(0);

      // 3. Open `notebooks/sales.dsnb` so it is the active tab.
      await page.getByTestId("tree-row-notebooks").click();
      await page.getByTestId("tree-row-notebooks/sales.dsnb").click();
      const salesTab = page.locator(
        '[data-testid="open-tab"][data-tab-path="notebooks/sales.dsnb"]',
      );
      await expect(salesTab).toBeVisible();
      await expect(page.getByTestId("conflict-banner")).toHaveCount(0);

      // 4. Attempting to rename `notebooks/sales.dsnb` onto `existing.dsnb` is refused (409 no-clobber).
      await page
        .getByTestId("tree-row-notebooks/sales.dsnb")
        .click({ button: "right" });
      await page.getByTestId("tree-menu-rename").click();
      await expect(page.getByTestId("rename-entry-dialog")).toBeVisible();
      await page.getByTestId("rename-entry-name-input").fill("existing.dsnb");
      await page.getByTestId("rename-entry-submit").click();
      await expect(page.getByTestId("rename-entry-error")).toContainText(
        "already exists",
      );
      expect(
        fs.readFileSync(
          path.join(instance.workspaceDir, "notebooks/existing.dsnb"),
          "utf8",
        ),
      ).toBe(EXISTING_NOTEBOOK);

      // 5. Rename the open notebook to `revenue.dsnb` -> tab follows new path, NO "changed on disk" banner!
      await page.getByTestId("rename-entry-name-input").fill("revenue.dsnb");
      await page.getByTestId("rename-entry-submit").click();
      await expect(page.getByTestId("rename-entry-dialog")).toBeHidden();

      const renamedTab = page.locator(
        '[data-testid="open-tab"][data-tab-path="notebooks/revenue.dsnb"]',
      );
      await expect(renamedTab).toBeVisible();
      await expect(
        page.getByTestId("tree-row-notebooks/revenue.dsnb"),
      ).toBeVisible();
      await expect(
        page.getByTestId("tree-row-notebooks/sales.dsnb"),
      ).toHaveCount(0);

      // Flush one full watcher cycle and verify no conflict banner appears.
      await flushWatcherRoundTrip(page, instance.workspaceDir, "rename_file");
      await expect(page.getByTestId("conflict-banner")).toHaveCount(0);

      // Editing the renamed notebook auto-saves cleanly to `notebooks/revenue.dsnb`.
      const editor = page.locator(".cm-content").first();
      await editor.click();
      await page.keyboard.press("End");
      await page.keyboard.type("\n// renamed-save-check");
      await expect
        .poll(() =>
          fs.readFileSync(
            path.join(instance.workspaceDir, "notebooks/revenue.dsnb"),
            "utf8",
          ),
        )
        .toContain("renamed-save-check");
      await expect(page.getByTestId("conflict-banner")).toHaveCount(0);

      // 6. Rename the `notebooks` folder containing the open notebook -> tab follows `analyses/revenue.dsnb`!
      await page
        .getByTestId("tree-row-notebooks")
        .click({ button: "right" });
      await page.getByTestId("tree-menu-rename").click();
      await expect(page.getByTestId("rename-entry-dialog")).toBeVisible();
      await page.getByTestId("rename-entry-name-input").fill("analyses");
      await page.getByTestId("rename-entry-submit").click();
      await expect(page.getByTestId("rename-entry-dialog")).toBeHidden();

      await expect(
        page.locator(
          '[data-testid="open-tab"][data-tab-path="analyses/revenue.dsnb"]',
        ),
      ).toBeVisible();
      await expect(
        page.getByTestId("tree-row-analyses/revenue.dsnb"),
      ).toBeVisible();
      await flushWatcherRoundTrip(page, instance.workspaceDir, "rename_dir");
      await expect(page.getByTestId("conflict-banner")).toHaveCount(0);

      // 7. Delete the open notebook from the file tree -> focuses Cancel by default, deletes cleanly & closes tab!
      await page
        .getByTestId("tree-row-analyses/revenue.dsnb")
        .click({ button: "right" });
      await page.getByTestId("tree-menu-delete").click();
      await expect(page.getByTestId("confirm-delete-dialog")).toBeVisible();
      await expect(page.getByTestId("confirm-delete-cancel")).toBeFocused();
      await expect(page.getByTestId("delete-open-tabs-notice")).toBeVisible();
      await page.getByTestId("confirm-delete-submit").click();
      await expect(page.getByTestId("confirm-delete-dialog")).toBeHidden();

      await expect(
        page.locator(
          '[data-testid="open-tab"][data-tab-path="analyses/revenue.dsnb"]',
        ),
      ).toHaveCount(0);
      await expect(
        page.getByTestId("tree-row-analyses/revenue.dsnb"),
      ).toHaveCount(0);
      expect(
        fs.existsSync(
          path.join(instance.workspaceDir, "analyses/revenue.dsnb"),
        ),
      ).toBe(false);
      await flushWatcherRoundTrip(page, instance.workspaceDir, "delete_file");
      await expect(page.getByTestId("conflict-banner")).toHaveCount(0);

      // 8. Attempting to delete a folder containing a hidden data file refuses and names the file.
      await page
        .getByTestId("tree-row-guarded_folder")
        .click({ button: "right" });
      await page.getByTestId("tree-menu-delete").click();
      await expect(page.getByTestId("confirm-delete-dialog")).toBeVisible();
      await page.getByTestId("confirm-delete-submit").click();
      await expect(page.getByTestId("confirm-delete-error")).toContainText(
        "guarded_folder/.secret.csv",
      );
      expect(
        fs.existsSync(
          path.join(instance.workspaceDir, "guarded_folder/keep.dsnb"),
        ),
      ).toBe(true);
      await page.getByTestId("confirm-delete-cancel").click();
      await expect(page.getByTestId("confirm-delete-dialog")).toBeHidden();
      await expect(page.getByTestId("tree-row-guarded_folder")).toBeFocused();

      // 9. Deleting a folder containing only notebooks and `.DS_Store` succeeds cleanly.
      await page
        .getByTestId("tree-row-clutter_folder")
        .click({ button: "right" });
      await page.getByTestId("tree-menu-delete").click();
      await expect(page.getByTestId("confirm-delete-dialog")).toBeVisible();
      await page.getByTestId("confirm-delete-submit").click();
      await expect(page.getByTestId("confirm-delete-dialog")).toBeHidden();
      await expect(page.getByTestId("tree-row-clutter_folder")).toHaveCount(0);
      expect(
        fs.existsSync(path.join(instance.workspaceDir, "clutter_folder")),
      ).toBe(false);

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  // Visual regression baselines in both dark and light themes at 1280×820 and 1440×900
  // (M4-22 carry-over). Set `DS_CAPTURE_SCREENSHOTS=<dir>` to save local review PNGs.
  const captureDir = process.env.DS_CAPTURE_SCREENSHOTS;

  for (const theme of ["dark", "light"] as const) {
    for (const [width, height] of [
      [1280, 820],
      [1440, 900],
    ] as const) {
      test(`visual: File management dialogs (${theme}, ${width}x${height})`, async ({
        page,
      }) => {
        const shouldAssertBaseline =
          process.platform === "linux" || process.env.DS_VISUAL_TESTS === "1";
        test.skip(
          !shouldAssertBaseline && !captureDir,
          "Canonical visual baselines target Linux (ubuntu-latest CI); set DS_VISUAL_TESTS=1 or DS_CAPTURE_SCREENSHOTS=<dir>",
        );

        const instance = await startDsUi({
          rootName: "acme-analytics",
          files: {
            "data/orders.csv": ORDERS_CSV,
            "notebooks/sales.dsnb": SALES_NOTEBOOK,
            "notebooks/adhoc.ds": ADHOC_SCRIPT,
            "guarded/keep.dsnb": "# Keep\n",
            "guarded/.secret.csv": "a,b\n1,2\n",
          },
        });

        try {
          await page.setViewportSize({ width, height });
          await signIn(page, instance);
          await expect(page.getByTestId("workspace-shell")).toBeVisible();
          await page.evaluate(() => document.fonts.ready);

          if (theme === "light") {
            await page.getByTestId("theme-toggle-button").click();
            await expect
              .poll(() =>
                page.evaluate(() => document.documentElement.dataset.theme),
              )
              .toBe("light");
          }

          await page.getByTestId("tree-row-notebooks").click();
          await page.getByTestId("tree-row-notebooks/sales.dsnb").click();
          await expect(
            page.locator(
              '[data-testid="open-tab"][data-tab-path="notebooks/sales.dsnb"]',
            ),
          ).toBeVisible();

          // Screen 1: Rename Notebook dialog over open workspace.
          await page
            .getByTestId("tree-row-notebooks/sales.dsnb")
            .click({ button: "right" });
          await page.getByTestId("tree-menu-rename").click();
          await expect(page.getByTestId("rename-entry-dialog")).toBeVisible();
          await page.mouse.move(0, 0);

          if (captureDir) {
            fs.mkdirSync(captureDir, { recursive: true });
            await page.screenshot({
              path: path.join(
                captureDir,
                `file-management-rename-${theme}-${width}.png`,
              ),
              animations: "disabled",
            });
          }
          if (shouldAssertBaseline) {
            await expect(page).toHaveScreenshot(
              `file-management-rename-${theme}-${width}.png`,
            );
          }

          await page.keyboard.press("Escape");
          await expect(page.getByTestId("rename-entry-dialog")).toBeHidden();
          await expect(
            page.getByTestId("tree-row-notebooks/sales.dsnb"),
          ).toBeFocused();

          // Screen 2: Delete Folder dialog showing inline safety refusal naming hidden data file.
          await page.getByTestId("tree-row-guarded").click({ button: "right" });
          await page.getByTestId("tree-menu-delete").click();
          await expect(page.getByTestId("confirm-delete-dialog")).toBeVisible();
          await page.getByTestId("confirm-delete-submit").click();
          await expect(page.getByTestId("confirm-delete-error")).toContainText(
            "guarded/.secret.csv",
          );
          await page.mouse.move(0, 0);

          if (captureDir) {
            fs.mkdirSync(captureDir, { recursive: true });
            await page.screenshot({
              path: path.join(
                captureDir,
                `file-management-delete-${theme}-${width}.png`,
              ),
              animations: "disabled",
            });
          }
          if (shouldAssertBaseline) {
            await expect(page).toHaveScreenshot(
              `file-management-delete-${theme}-${width}.png`,
            );
          }
        } finally {
          await instance.stop();
        }
      });
    }
  }
});
