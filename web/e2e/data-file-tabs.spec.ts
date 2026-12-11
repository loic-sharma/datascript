import fs from "node:fs";
import path from "node:path";
import { attachCspMonitor, expect, signIn, startDsUi, test } from "./harness.ts";

const ORDERS_CSV = [
  "order_id,customer_id,region,amount",
  "101,1,US,45.5",
  "102,2,EU,120.0",
  "103,1,US,15.0",
  "104,3,APAC,88.25",
  "105,2,EU,210.0",
].join("\n") + "\n";

const CUSTOMERS_CSV = [
  "customer_id,name,tier",
  "1,Ada,pro",
  "2,Grace,enterprise",
  "3,Linus,free",
].join("\n") + "\n";

const EVENTS_JSON =
  JSON.stringify(
    [
      { event_id: "e1", kind: "click", latency_ms: 12 },
      { event_id: "e2", kind: "view", latency_ms: 5 },
    ],
    null,
    2,
  ) + "\n";

const SAMPLE_NOTEBOOK = [
  "# Sales overview",
  "",
  "```ds",
  "from '../data/orders.csv' | take 2",
  "```",
  "",
].join("\n");

const SAMPLE_SCRIPT = "from '../data/customers.csv' | take 2\n";

const EDITOR_MOD_KEY = process.platform === "darwin" ? "Meta" : "Control";

async function getBrowserModKey(
  page: import("@playwright/test").Page,
): Promise<"Meta" | "Control"> {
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

function listWorkspaceFilesRecursive(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...listWorkspaceFilesRecursive(path.join(dir, entry.name), rel));
    } else {
      out.push(rel);
    }
  }
  return out.sort();
}

async function stabilizeTimings(page: import("@playwright/test").Page) {
  await page.evaluate(() => {
    for (const el of Array.from(
      document.querySelectorAll(
        '[data-testid="bindings-validated-line"], [data-testid="cell-status-line"]',
      ),
    )) {
      for (const node of Array.from(el.querySelectorAll("*"))) {
        if (
          node.childElementCount === 0 &&
          node.textContent &&
          (/\b\d+ms\b/.test(node.textContent) ||
            /\b\d+\.\d+s\b/.test(node.textContent))
        ) {
          node.textContent = node.textContent
            .replace(/\b\d+ms\b/g, "4ms")
            .replace(/\b\d+\.\d+s\b/g, "4ms");
        }
      }
    }
  });
}

test.describe("M4-28: Data file tabs (temporary, run on open)", () => {
  test("single-clicking opens a temporary auto-run data tab, keeps notebook unchanged, supports query edits, Cmd/Ctrl+S toast, no-prompt close, reload disappearance, and Source Schema sync/Insert", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "data-tabs-e2e",
      files: {
        "data/orders.csv": ORDERS_CSV,
        "data/customers.csv": CUSTOMERS_CSV,
        "data/events.json": EVENTS_JSON,
        "notebooks/sales.dsnb": SAMPLE_NOTEBOOK,
        "notebooks/adhoc.ds": SAMPLE_SCRIPT,
      },
      tables: {
        live_orders: "data/orders.csv",
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      const initialFiles = listWorkspaceFilesRecursive(instance.workspaceDir);
      const initialNotebookDisk = fs.readFileSync(
        path.join(instance.workspaceDir, "notebooks", "sales.dsnb"),
        "utf8",
      );

      await signIn(page, instance);
      await expect(page.getByTestId("workspace-shell")).toBeVisible();
      const modKey = await getBrowserModKey(page);

      // 1. `.dsnb` and `.ds` files still open the way they did before.
      await page.getByTestId("tree-row-notebooks").click();
      await page.getByTestId("tree-row-notebooks/sales.dsnb").click();
      const salesTab = page.locator(
        '[data-testid="open-tab"][data-tab-path="notebooks/sales.dsnb"]',
      );
      await expect(salesTab).toHaveAttribute("aria-selected", "true");
      await expect(page.getByTestId("notebook-cell")).toHaveCount(2);

      await page.getByTestId("tree-row-notebooks/adhoc.ds").click();
      const adhocTab = page.locator(
        '[data-testid="open-tab"][data-tab-path="notebooks/adhoc.ds"]',
      );
      await expect(adhocTab).toHaveAttribute("aria-selected", "true");
      await expect(page.getByTestId("script-editor-card")).toBeVisible();

      // Switch back to `notebooks/sales.dsnb` before opening a data file.
      await salesTab.click();
      await expect(salesTab).toHaveAttribute("aria-selected", "true");

      // 2. No plus icon appears on a data file when hovered or selected, while attached
      //    tables still show their plus icon and keep insert behavior.
      await page.getByTestId("tree-row-data").click();
      const ordersRow = page.getByTestId("tree-row-data/orders.csv");
      await ordersRow.hover();
      await expect(
        page.getByTestId("insert-data-data/orders.csv"),
      ).toHaveCount(0);
      await expect(
        ordersRow.getByRole("button", { name: /Insert/i }),
      ).toHaveCount(0);

      const attachedRow = page.getByTestId("attached-table-live_orders");
      await attachedRow.hover();
      await expect(
        attachedRow.getByRole("button", { name: "Insert live_orders" }),
      ).toBeVisible();

      // 3. Single-clicking `data/orders.csv` opens a new temporary tab and runs immediately
      //    without pressing Run; Source Schema shows in the right-hand inspector.
      await ordersRow.click();

      // Still no plus icon when the data file row is selected/active.
      await expect(
        page.getByTestId("insert-data-data/orders.csv"),
      ).toHaveCount(0);
      await expect(
        ordersRow.getByRole("button", { name: /Insert/i }),
      ).toHaveCount(0);

      const ordersTab = page.locator(
        '[data-testid="open-tab"][data-tab-path="data/orders.csv"]',
      );
      await expect(ordersTab).toHaveAttribute("aria-selected", "true");
      await expect(ordersTab).toHaveAttribute("data-tab-kind", "data");
      await expect(ordersTab).toHaveAttribute("data-save-status", "temporary");
      await expect(page.getByTestId("open-tab")).toHaveCount(3);

      // Visibly temporary tab: italic name, no save-state dot, no Save… button, "not saved" tooltip.
      const tabTitle = ordersTab.getByTestId("tab-title");
      await expect(tabTitle).toHaveText("orders.csv");
      expect(
        await tabTitle.evaluate((el) => getComputedStyle(el).fontStyle),
      ).toBe("italic");
      await expect(ordersTab.getByTestId("tab-status-icon")).toHaveCount(0);
      await expect(page.getByTestId("save-scratchpad-button")).toHaveCount(0);

      await tabTitle.hover();
      const tooltip = page.getByRole("tooltip");
      await expect(tooltip).toBeVisible();
      await expect(tooltip).toContainText("data/orders.csv");
      await expect(tooltip).toContainText(/not saved/i);
      await page.mouse.move(0, 0);

      // Single-cell view: no add-cell dividers; initial query is workspace-root-relative and runs automatically.
      const dataCard = page.getByTestId("data-editor-card");
      await expect(dataCard).toBeVisible();
      await expect(page.getByTestId("insert-divider")).toHaveCount(0);
      await expect(page.getByTestId("add-cell-divider")).toHaveCount(0);
      const dataEditor = dataCard.locator(".cm-content");
      await expect(dataEditor).toContainText("from 'data/orders.csv'");
      await expect(dataCard.getByTestId("arrow-results-grid")).toBeVisible();
      await expect(dataCard.getByTestId("cell-status-line")).toContainText(
        "5 rows",
      );

      // Source Schema stays open for `data/orders.csv` (initial auto-run does not hijack Inspector).
      await expect(page.getByTestId("right-pane")).toBeVisible();
      await expect(page.getByTestId("inspector-source-schema")).toBeVisible();
      await expect(page.getByTestId("schema-source-path")).toHaveText(
        "data/orders.csv",
      );

      // 4. Editing the query and re-running updates the results.
      await dataEditor.click();
      await page.keyboard.press(`${EDITOR_MOD_KEY}+a`);
      await page.keyboard.press("Backspace");
      await page.keyboard.type(
        "from 'data/orders.csv' | where amount > 50 | sort by amount desc",
      );
      await expect(dataEditor).toHaveText(
        "from 'data/orders.csv' | where amount > 50 | sort by amount desc",
      );
      await expect(dataCard.getByTestId("cell-stale-badge")).toBeVisible();
      await page.keyboard.press(`${EDITOR_MOD_KEY}+Enter`);
      await expect(dataCard.getByTestId("cell-stale-badge")).toBeHidden();
      await expect(dataCard.getByTestId("cell-status-line")).toContainText(
        "3 rows",
      );
      await expect(dataCard.getByTestId("arrow-results-grid")).toContainText(
        "210",
      );

      // 5. Cmd/Ctrl+S in a data file tab shows the toast and creates no file.
      await page.keyboard.press(`${modKey}+s`);
      await expect(page.getByRole("status")).toContainText(
        "Data views aren't saved.",
      );
      await expect(page.getByTestId("save-scratchpad-dialog")).toHaveCount(0);
      expect(listWorkspaceFilesRecursive(instance.workspaceDir)).toEqual(
        initialFiles,
      );

      // 6. Previously active notebook is unchanged, and clicking `data/orders.csv` again
      //    focuses the existing tab keeping the query edits (no duplicate tab).
      await salesTab.click();
      await expect(salesTab).toHaveAttribute("aria-selected", "true");
      await expect(page.getByTestId("notebook-cell")).toHaveCount(2);
      await expect(
        page.getByTestId("notebook-cell").nth(1).locator(".cm-content"),
      ).toContainText("from '../data/orders.csv' | take 2");
      expect(
        fs.readFileSync(
          path.join(instance.workspaceDir, "notebooks", "sales.dsnb"),
          "utf8",
        ),
      ).toBe(initialNotebookDisk);

      // Clicking `data/orders.csv` in the tree focuses the already-open tab keeping query edits.
      await ordersRow.click();
      await expect(ordersTab).toHaveAttribute("aria-selected", "true");
      await expect(page.getByTestId("open-tab")).toHaveCount(3);
      await expect(dataEditor).toContainText(
        "from 'data/orders.csv' | where amount > 50 | sort by amount desc",
      );

      // 7. Opening a second data file (`data/customers.csv`) syncs Source Schema when switching tabs,
      //    and Source Schema's `Insert` still inserts into a notebook (M4-04 carry-over).
      await page.getByTestId("tree-row-data/customers.csv").click();
      const customersTab = page.locator(
        '[data-testid="open-tab"][data-tab-path="data/customers.csv"]',
      );
      await expect(customersTab).toHaveAttribute("aria-selected", "true");
      await expect(page.getByTestId("schema-source-path")).toHaveText(
        "data/customers.csv",
      );
      await expect(
        page.getByTestId("data-editor-card").getByTestId("cell-status-line"),
      ).toContainText("3 rows");

      // Switching back to `orders.csv` tab updates Source Schema to `data/orders.csv`.
      await ordersTab.click();
      await expect(page.getByTestId("schema-source-path")).toHaveText(
        "data/orders.csv",
      );

      // Switching to `notebooks/sales.dsnb` keeps `data/orders.csv` in Source Schema so
      // `Insert from '../data/orders.csv'` inserts into the notebook cleanly.
      await salesTab.click();
      await expect(page.getByTestId("schema-source-path")).toHaveText(
        "data/orders.csv",
      );
      await expect(page.getByTestId("schema-insert-button")).toContainText(
        "from '../data/orders.csv'",
      );

      // 8. Closing an edited data file tab does NOT prompt to save and creates no file.
      await ordersTab.click();
      await page.getByRole("button", { name: "Close orders.csv" }).click();
      await expect(page.getByRole("alertdialog")).toHaveCount(0);
      await expect(ordersTab).toHaveCount(0);
      expect(listWorkspaceFilesRecursive(instance.workspaceDir)).toEqual(
        initialFiles,
      );

      // 9. After a reload, open data file tabs are gone (no beforeunload prompt) and no file was created.
      let dialogShown = false;
      page.once("dialog", async (dialog) => {
        dialogShown = true;
        await dialog.dismiss();
      });
      await page.reload();
      await expect(page.getByTestId("workspace-shell")).toBeVisible();
      expect(dialogShown).toBe(false);
      await expect(
        page.locator('[data-testid="open-tab"][data-tab-kind="data"]'),
      ).toHaveCount(0);
      expect(listWorkspaceFilesRecursive(instance.workspaceDir)).toEqual(
        initialFiles,
      );

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("keyboard Enter/Space in File Explorer and Quick Open open/focus data file tabs", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "data-tabs-kbd-e2e",
      files: {
        "data/orders.csv": ORDERS_CSV,
        "data/customers.csv": CUSTOMERS_CSV,
        "data/events.json": EVENTS_JSON,
        "notebooks/sales.dsnb": SAMPLE_NOTEBOOK,
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);
      await expect(page.getByTestId("workspace-shell")).toBeVisible();
      const modKey = await getBrowserModKey(page);

      // Open `notebooks/sales.dsnb` first to verify keyboard open never edits it.
      await page.getByTestId("tree-row-notebooks").click();
      await page.getByTestId("tree-row-notebooks/sales.dsnb").click();
      const salesTab = page.locator(
        '[data-testid="open-tab"][data-tab-path="notebooks/sales.dsnb"]',
      );
      await expect(salesTab).toHaveAttribute("aria-selected", "true");

      // Expand `data/` and press `Enter` on `data/orders.csv`.
      await page.getByTestId("tree-row-data").click();
      const ordersRow = page.getByTestId("tree-row-data/orders.csv");
      await ordersRow.focus();
      await page.keyboard.press("Enter");

      const ordersTab = page.locator(
        '[data-testid="open-tab"][data-tab-path="data/orders.csv"]',
      );
      await expect(ordersTab).toHaveAttribute("aria-selected", "true");
      await expect(
        page.getByTestId("data-editor-card").getByTestId("cell-status-line"),
      ).toContainText("5 rows");

      // Press `Space` on `data/customers.csv`.
      const customersRow = page.getByTestId("tree-row-data/customers.csv");
      await customersRow.focus();
      await page.keyboard.press(" ");

      const customersTab = page.locator(
        '[data-testid="open-tab"][data-tab-path="data/customers.csv"]',
      );
      await expect(customersTab).toHaveAttribute("aria-selected", "true");
      await expect(
        page.getByTestId("data-editor-card").getByTestId("cell-status-line"),
      ).toContainText("3 rows");

      // Quick Open (`Cmd/Ctrl+P`): opens `data/events.json` as a temporary data file tab
      // and runs it immediately (M4-05 carry-over).
      await page.keyboard.press(`${modKey}+p`);
      await expect(page.getByTestId("quick-open-modal")).toBeVisible();
      await page.getByTestId("quick-open-input").fill("events.json");
      const eventsOption = page.locator(
        '[data-testid="quick-open-row"][data-item-id="file:data/events.json"]',
      );
      await expect(eventsOption).toHaveAttribute("data-selected", "true");
      await expect(page.getByTestId("quick-open-footer")).toContainText("open");
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("quick-open-modal")).toBeHidden();

      const eventsTab = page.locator(
        '[data-testid="open-tab"][data-tab-path="data/events.json"]',
      );
      await expect(eventsTab).toHaveAttribute("aria-selected", "true");
      await expect(eventsTab).toHaveAttribute("data-tab-kind", "data");
      await expect(
        page.getByTestId("data-editor-card").getByTestId("cell-status-line"),
      ).toContainText("2 rows");

      // Quick Open tags open data tabs as `open` and focuses the existing tab instead of opening a second one.
      await page.keyboard.press(`${modKey}+p`);
      await page.getByTestId("quick-open-input").fill("orders.csv");
      const ordersOption = page.locator(
        '[data-testid="quick-open-row"][data-item-id="file:data/orders.csv"]',
      );
      await expect(ordersOption.getByTestId("quick-open-open-tag")).toHaveText(
        "open",
      );
      await page.keyboard.press("Enter");
      await expect(ordersTab).toHaveAttribute("aria-selected", "true");
      await expect(page.getByTestId("open-tab")).toHaveCount(4);

      // Verify `notebooks/sales.dsnb` is still completely unchanged.
      await salesTab.click();
      await expect(
        page.getByTestId("notebook-cell").nth(1).locator(".cm-content"),
      ).toContainText("from '../data/orders.csv' | take 2");

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  // Visual regression baselines & review screenshots in both themes at 1280px and 1440px (M4-22).
  const captureDir = process.env.DS_CAPTURE_SCREENSHOTS;

  for (const theme of ["dark", "light"] as const) {
    for (const [width, height] of [
      [1280, 800],
      [1440, 900],
    ] as const) {
      test(`visual: data file tab with results & Source Schema (${theme} @ ${width}x${height})`, async ({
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
            "data/customers.csv": CUSTOMERS_CSV,
            "notebooks/sales.dsnb": SAMPLE_NOTEBOOK,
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
          await expect(page.getByTestId("notebook-cell")).toHaveCount(2);

          await page.getByTestId("tree-row-data").click();
          await page.getByTestId("tree-row-data/orders.csv").click();

          const dataCard = page.getByTestId("data-editor-card");
          await expect(dataCard).toBeVisible();
          await expect(
            dataCard.getByTestId("arrow-results-grid"),
          ).toBeVisible();
          await expect(dataCard.getByTestId("cell-status-line")).toContainText(
            "5 rows",
          );
          await expect(
            page.getByTestId("inspector-source-schema"),
          ).toBeVisible();
          await expect(page.getByTestId("schema-col-amount")).toBeVisible();

          await stabilizeTimings(page);
          await page.mouse.move(0, 0);

          if (captureDir) {
            fs.mkdirSync(captureDir, { recursive: true });
            await page.screenshot({
              path: path.join(
                captureDir,
                `data-file-tab-${theme}-${width}.png`,
              ),
              animations: "disabled",
            });
          }
          if (shouldAssertBaseline) {
            await expect(page).toHaveScreenshot(
              `data-file-tab-${theme}-${width}.png`,
            );
          }
        } finally {
          await instance.stop();
        }
      });
    }
  }
});
