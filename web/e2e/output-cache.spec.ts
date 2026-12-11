import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  attachCspMonitor,
  expect,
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

const INITIAL_NOTEBOOK = [
  "# Revenue Cache Demo",
  "",
  "```ds",
  "let orders = from 'orders.csv';",
  "```",
  "",
  "```ds",
  "from orders | sort by order_id asc | take 2",
  "```",
  "",
  "```ds",
  "from orders | summarize revenue = sum(amount) by customer_id | render columnchart with (title = 'Revenue')",
  "```",
  "",
].join("\n");

test.describe("M4-07 local output cache across ds ui restarts", () => {
  test("restores cached cell outputs with Stale badges across ds ui restart on a new port without modifying .dsnb, and clears via Command Palette", async ({
    page,
  }) => {
    const sharedRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "datascript-m4-07-e2e-"),
    );
    const workspaceDir = path.join(sharedRoot, "workspace");
    const configDir = path.join(sharedRoot, "config");
    const cacheDir = path.join(sharedRoot, "cache");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, "orders.csv"), ORDERS_CSV, "utf8");
    const notebookPath = path.join(workspaceDir, "sales.dsnb");
    fs.writeFileSync(notebookPath, INITIAL_NOTEBOOK, "utf8");

    const monitor = await attachCspMonitor(page);

    let instance1 = await startDsUi({ workspaceDir, configDir, cacheDir });
    let instance2: Awaited<ReturnType<typeof startDsUi>> | null = null;

    try {
      // 1. Launch #1: sign in, open `sales.dsnb`, and run all 3 DataScript cells.
      await signIn(page, instance1);
      await page.getByTestId("tree-row-sales.dsnb").click();

      const cells1 = page.getByTestId("notebook-cell");
      await expect(cells1).toHaveCount(4);

      const cachePuts: Promise<unknown>[] = [];
      page.on("response", (resp) => {
        if (
          resp.url().includes("/api/output-cache") &&
          resp.request().method() === "PUT"
        ) {
          cachePuts.push(Promise.resolve(resp.status()));
        }
      });

      await page.getByTestId("run-all-button").click();

      const letCell1 = cells1.nth(1);
      const tableCell1 = cells1.nth(2);
      const chartCell1 = cells1.nth(3);

      await expect(
        letCell1.getByTestId("bindings-validated-line"),
      ).toContainText("validated · 1 binding");
      await expect(tableCell1.getByTestId("cell-status-line")).toContainText(
        "2 rows",
      );
      await expect(tableCell1.getByTestId("arrow-results-grid")).toBeVisible();
      await expect(chartCell1.getByTestId("cell-status-line")).toContainText(
        "2 rows",
      );
      await expect(chartCell1.getByTestId("chart-canvas-container")).toBeVisible();

      // Fresh runs have NO Stale badge.
      await expect(page.getByTestId("cell-stale-badge")).toHaveCount(0);

      // Wait until all 3 PUT /api/output-cache requests have persisted to the OS cache dir.
      await expect
        .poll(() => cachePuts.length, { timeout: 5_000 })
        .toBeGreaterThanOrEqual(3);

      // Verify `.dsnb` on disk is byte-for-byte unchanged and no cache files exist in workspaceDir.
      expect(fs.readFileSync(notebookPath, "utf8")).toBe(INITIAL_NOTEBOOK);
      expect(fs.readdirSync(workspaceDir).sort()).toEqual([
        "orders.csv",
        "sales.dsnb",
      ]);
      expect(fs.existsSync(path.join(cacheDir, "index.json"))).toBe(true);

      // 2. Restart `ds ui` on a brand-new random port against the same workspace & cache dir.
      const port1 = instance1.port;
      await instance1.stop();
      instance2 = await startDsUi({ workspaceDir, configDir, cacheDir });
      expect(instance2.port).not.toBe(port1);

      await signIn(page, instance2);
      await page.getByTestId("tree-row-sales.dsnb").click();

      const cells2 = page.getByTestId("notebook-cell");
      await expect(cells2).toHaveCount(4);

      const letCell2 = cells2.nth(1);
      const tableCell2 = cells2.nth(2);
      const chartCell2 = cells2.nth(3);

      // Every cached cell hydrates immediately with its output AND a Stale badge.
      await expect(
        letCell2.getByTestId("bindings-validated-line"),
      ).toContainText("validated · 1 binding");
      await expect(letCell2.getByTestId("cell-stale-badge")).toBeVisible();

      await expect(tableCell2.getByTestId("cell-status-line")).toContainText(
        "2 rows",
      );
      await expect(tableCell2.getByTestId("result-source-count")).toContainText(
        "1 source",
      );
      await expect(tableCell2.getByTestId("arrow-results-grid")).toBeVisible();
      await expect(tableCell2.getByTestId("cell-stale-badge")).toBeVisible();

      await expect(chartCell2.getByTestId("cell-status-line")).toContainText(
        "2 rows",
      );
      await expect(chartCell2.getByTestId("chart-canvas-container")).toBeVisible();
      await expect(chartCell2.getByTestId("cell-stale-badge")).toBeVisible();

      // Still zero modification to `.dsnb` on disk.
      expect(fs.readFileSync(notebookPath, "utf8")).toBe(INITIAL_NOTEBOOK);

      // 3. Re-running the table cell clears its Stale badge while other cached cells stay Stale.
      await tableCell2.getByTestId("cell-run-button").click();
      await expect(tableCell2.getByTestId("cell-stale-badge")).toHaveCount(0);
      await expect(letCell2.getByTestId("cell-stale-badge")).toBeVisible();
      await expect(chartCell2.getByTestId("cell-stale-badge")).toBeVisible();

      // 4. Invoke "Clear Local Output Cache" from the Command Palette.
      await page.getByTestId("command-palette-button").click();
      await expect(page.getByTestId("command-palette-modal")).toBeVisible();
      await page.keyboard.type("Clear Local Output Cache");
      await expect(
        page.getByTestId("command-palette-row").first(),
      ).toHaveAttribute("data-command-id", "run.clear-output-cache");
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("command-palette-modal")).toBeHidden();

      // Hydrated Stale outputs disappear immediately while the freshly re-run table cell remains.
      await expect(letCell2.getByTestId("bindings-validated-line")).toHaveCount(
        0,
      );
      await expect(chartCell2.getByTestId("chart-canvas-container")).toHaveCount(
        0,
      );
      await expect(tableCell2.getByTestId("arrow-results-grid")).toBeVisible();

      // Reloading the page and reopening `sales.dsnb` restores nothing now that cache is cleared.
      await page.reload({ waitUntil: "networkidle" });
      await page.getByTestId("tree-row-sales.dsnb").click();
      await expect(page.getByTestId("notebook-cell")).toHaveCount(4);
      await expect(page.getByTestId("cell-stale-badge")).toHaveCount(0);
      await expect(page.getByTestId("arrow-results-grid")).toHaveCount(0);
      await expect(page.getByTestId("chart-canvas-container")).toHaveCount(0);

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance1.stop().catch(() => {});
      if (instance2) {
        await instance2.stop().catch(() => {});
      }
      fs.rmSync(sharedRoot, { recursive: true, force: true });
    }
  });

  test("preserves cached outputs after inserting Markdown and reordering cells before restart", async ({
    page,
  }) => {
    const sharedRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "datascript-m4-07-reorder-e2e-"),
    );
    const workspaceDir = path.join(sharedRoot, "workspace");
    const configDir = path.join(sharedRoot, "config");
    const cacheDir = path.join(sharedRoot, "cache");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, "orders.csv"), ORDERS_CSV, "utf8");
    const notebookPath = path.join(workspaceDir, "reorder.dsnb");
    const originalNb = [
      "```ds",
      "let orders = from 'orders.csv';",
      "```",
      "",
      "```ds",
      "from orders | sort by order_id asc | take 2",
      "```",
      "",
      "```ds",
      "from orders | summarize total = sum(amount)",
      "```",
      "",
    ].join("\n");
    fs.writeFileSync(notebookPath, originalNb, "utf8");

    const monitor = await attachCspMonitor(page);
    const instance1 = await startDsUi({ workspaceDir, configDir, cacheDir });
    let instance2: Awaited<ReturnType<typeof startDsUi>> | null = null;

    try {
      await signIn(page, instance1);
      await page.getByTestId("tree-row-reorder.dsnb").click();
      await expect(page.getByTestId("notebook-cell")).toHaveCount(3);

      let putCount = 0;
      page.on("response", (resp) => {
        if (
          resp.url().includes("/api/output-cache") &&
          resp.request().method() === "PUT" &&
          resp.status() === 200
        ) {
          putCount += 1;
        }
      });

      await page.getByTestId("run-all-button").click();
      await expect(
        page.getByTestId("notebook-cell").nth(2).getByTestId("cell-status-line"),
      ).toContainText("1 row");
      await expect.poll(() => putCount, { timeout: 5_000 }).toBeGreaterThanOrEqual(3);

      await instance1.stop();

      // Externally insert a Markdown heading at the top and swap the two query cells on disk.
      const reorderedNb = [
        "# Reordered Notes",
        "",
        "```ds",
        "let orders = from 'orders.csv';",
        "```",
        "",
        "```ds",
        "from orders | summarize total = sum(amount)",
        "```",
        "",
        "```ds",
        "from orders | sort by order_id asc | take 2",
        "```",
        "",
      ].join("\n");
      fs.writeFileSync(notebookPath, reorderedNb, "utf8");

      instance2 = await startDsUi({ workspaceDir, configDir, cacheDir });
      await signIn(page, instance2);
      await page.getByTestId("tree-row-reorder.dsnb").click();

      const cells = page.getByTestId("notebook-cell");
      await expect(cells).toHaveCount(4);

      // Cell 1 (let), Cell 2 (1-row summary), and Cell 3 (2-row table) all hydrate with Stale.
      await expect(
        cells.nth(1).getByTestId("bindings-validated-line"),
      ).toContainText("validated · 1 binding");
      await expect(cells.nth(1).getByTestId("cell-stale-badge")).toBeVisible();

      await expect(cells.nth(2).getByTestId("cell-status-line")).toContainText(
        "1 row",
      );
      await expect(cells.nth(2).getByTestId("cell-stale-badge")).toBeVisible();

      await expect(cells.nth(3).getByTestId("cell-status-line")).toContainText(
        "2 rows",
      );
      await expect(cells.nth(3).getByTestId("cell-stale-badge")).toBeVisible();

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance1.stop().catch(() => {});
      if (instance2) {
        await instance2.stop().catch(() => {});
      }
      fs.rmSync(sharedRoot, { recursive: true, force: true });
    }
  });
});
