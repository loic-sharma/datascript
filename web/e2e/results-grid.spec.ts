import fs from "node:fs";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import {
  attachCspMonitor,
  expect,
  flushWatcherRoundTrip,
  signIn,
  startDsUi,
  test,
  waitForAnimationsToSettle,
} from "./harness.ts";

const EDITOR_MOD_KEY = process.platform === "darwin" ? "Meta" : "Control";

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

function makeLargeCsv(rows: number): string {
  const lines = ["id,region,amount,note"];
  const regions = ["EMEA", "APAC", "AMER", "LATAM"];
  for (let i = 1; i <= rows; i += 1) {
    const region = regions[i % regions.length]!;
    // Unsorted amounts so global sort vs truncated client sort produces distinct top rows.
    const amount = i === rows ? 99999.5 : ((i * 37) % 1000) + 0.25;
    const note = i % 5 === 0 ? "" : `order-${i}`;
    lines.push(`${i},${region},${amount},${note}`);
  }
  return `${lines.join("\n")}\n`;
}

const SAMPLE_ORDERS_CSV = [
  "order_id,customer_id,amount,timestamp,note",
  "1,c-001,120.5,2026-01-10T00:00:00Z,priority",
  "2,c-002,89.0,2026-01-11T00:00:00Z,",
  "3,c-001,250.0,2026-01-12T00:00:00Z,rush",
  "",
].join("\n");

const SAMPLE_CUSTOMERS_CSV = [
  "customer_id,name,region",
  "c-001,Acme,EMEA",
  "c-002,Northwind,APAC",
  "",
].join("\n");

test.describe("M4-09 cell execution, virtualized Arrow grid, multi-result tabs & live sync (real ds ui)", () => {
  test("Run, Run all (stops on first failure), Cancel, let-only (no DS0004), upstream-let Stale badge, and DS1085 jump", async ({
    page,
  }) => {
    const notebook = [
      "# Execution demo",
      "",
      "```ds",
      "let orders = from 'orders.csv';",
      "let min_amt = 100;",
      "```",
      "",
      "```ds",
      "from orders | where amount >= min_amt | sort by order_id asc",
      "```",
      "",
      "```ds",
      "from orders | summarize total = sum(amount)",
      "```",
      "",
    ].join("\n");

    const instance = await startDsUi({
      rootName: "exec-demo",
      files: {
        "orders.csv": SAMPLE_ORDERS_CSV,
        "exec.dsnb": notebook,
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);

      await page.getByTestId("tree-row-exec.dsnb").click();
      const cells = page.getByTestId("notebook-cell");
      await expect(cells).toHaveCount(4);

      const letCell = cells.nth(1);
      const queryCell1 = cells.nth(2);
      const queryCell2 = cells.nth(3);

      // 1. Run `let`-only cell -> shows validated bindings line, NO DS0004 warning, NO table grid.
      await letCell.getByTestId("cell-run-button").click();
      await expect(
        letCell.getByTestId("bindings-validated-line"),
      ).toContainText("validated · 2 bindings");
      await expect(letCell.getByTestId("diagnostic-card")).toHaveCount(0);
      await expect(letCell.getByTestId("arrow-results-grid")).toHaveCount(0);

      // 2. Run all executes every DataScript cell top-to-bottom cleanly.
      await page.getByTestId("run-all-button").click();
      await expect(queryCell1.getByTestId("cell-status-line")).toContainText(
        "2 rows",
      );
      await expect(queryCell1.getByTestId("result-source-count")).toContainText(
        "1 source",
      );
      await expect(queryCell2.getByTestId("cell-status-line")).toContainText(
        "1 row",
      );
      await expect(queryCell1.getByTestId("cell-stale-badge")).toHaveCount(0);

      // 3. Editing Markdown cell does NOT mark downstream cells Stale.
      await cells.nth(0).getByTestId("markdown-rendered").click();
      await cells.nth(0).locator(".cm-content").click();
      await page.keyboard.type("\nExtra prose");
      await page.keyboard.press("Escape");
      await expect(queryCell1.getByTestId("cell-stale-badge")).toHaveCount(0);

      // 4. Editing an upstream `let` DOES mark downstream cells Stale!
      await letCell.locator(".cm-content").click();
      await page.keyboard.press(`${EDITOR_MOD_KEY}+a`);
      await page.keyboard.type(
        "let orders = from 'orders.csv';\nlet min_amt = 200;",
      );
      await expect(queryCell1.getByTestId("cell-stale-badge")).toBeVisible();
      await expect(queryCell2.getByTestId("cell-stale-badge")).toBeVisible();

      // Re-run queryCell1 -> Stale badge clears and reflects min_amt = 200 (1 row).
      await queryCell1.getByTestId("cell-run-button").click();
      await expect(queryCell1.getByTestId("cell-stale-badge")).toHaveCount(0);
      await expect(queryCell1.getByTestId("cell-status-line")).toContainText(
        "1 row",
      );

      // 5. Break the upstream `let` and run queryCell1 -> DS1085 card with secondary jump link to letCell!
      await letCell.locator(".cm-content").click();
      await page.keyboard.press(`${EDITOR_MOD_KEY}+a`);
      await page.keyboard.type("let orders = from 'missing_file.csv';\nlet min_amt = 200;");

      await queryCell1.getByTestId("cell-run-button").click();
      const ds1085Card = queryCell1
        .getByTestId("run-diagnostics")
        .getByTestId("diagnostic-card")
        .first();
      await expect(ds1085Card).toBeVisible();
      await expect(ds1085Card).toHaveAttribute("data-diagnostic-code", "DS1085");

      const jumpLink = ds1085Card.getByTestId("diagnostic-jump-link").first();
      await expect(jumpLink).toContainText("Go to cell 2");
      await jumpLink.click();
      await expect(letCell).toHaveAttribute("data-focused", "true");
      await expect(letCell.locator(".cm-content")).toBeFocused();

      // 6. Run all stops at the first failing cell (queryCell2 retains its earlier output and stays Stale because min_amt changed to 150).
      await letCell.locator(".cm-content").click();
      await page.keyboard.press(`${EDITOR_MOD_KEY}+a`);
      await page.keyboard.type("let orders = from 'orders.csv';\nlet min_amt = 150;");

      // Break queryCell1 only, leave queryCell2 valid.
      await queryCell1.locator(".cm-content").click();
      await page.keyboard.press(`${EDITOR_MOD_KEY}+a`);
      await page.keyboard.type("from orders | where bad_col > 10");

      await page.getByTestId("run-all-button").click();
      // letCell validates cleanly, queryCell1 fails, and Run all stops BEFORE running queryCell2 (still Stale from earlier).
      await expect(
        letCell.getByTestId("bindings-validated-line"),
      ).toContainText("validated · 2 bindings");
      await expect(queryCell2.getByTestId("cell-stale-badge")).toBeVisible();
      await expect(queryCell2.getByTestId("cell-status-line")).toContainText(
        "1 row",
      );

      // 7. Cancel running query via Stop button: route WebSocket `run` frame to stay open in "running" state and verify cancel sends `cancel` & shows Cancelled.
      await page.routeWebSocket(/\/api\/ws(?:\?|$)/, (ws) => {
        ws.onMessage((raw) => {
          const msg = JSON.parse(String(raw)) as { type: string; runId?: string };
          if (msg.type === "run" && msg.runId) {
            ws.send(
              JSON.stringify({
                type: "started",
                runId: msg.runId,
                nowMicros: Date.now() * 1000,
                rowLimit: 10000,
              }),
            );
          } else if (msg.type === "cancel" && msg.runId) {
            ws.send(JSON.stringify({ type: "cancelled", runId: msg.runId }));
          }
        });
      });

      // Open a fresh page tab or reload to use the mocked WS for deterministic cancel verification.
      await page.reload({ waitUntil: "networkidle" });
      await page.getByTestId("tree-row-exec.dsnb").click();
      const reloadedCells = page.getByTestId("notebook-cell");
      const runBtn = reloadedCells.nth(2).getByTestId("cell-run-button");
      await runBtn.click();
      await expect(runBtn).toHaveAttribute("data-running", "true");
      await expect(
        reloadedCells.nth(2).getByTestId("cell-running-badge"),
      ).toBeVisible();

      // Click Stop button -> cancels immediately.
      await runBtn.click();
      await expect(runBtn).not.toHaveAttribute("data-running", "true");
      await expect(
        reloadedCells.nth(2).getByTestId("cell-output-cancelled"),
      ).toBeVisible();

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("virtualized scrolling (500 rows), NULL badge, inspector trigger, click-to-copy, fullscreen expand, and multi-statement sub-tabs with per-result sourceCount", async ({
    browserName,
    context,
    page,
  }) => {
    if (browserName === "chromium") {
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    }
    const notebook = [
      "```ds",
      "from 'large.csv' | sort by id asc",
      "```",
      "",
      "```ds",
      "from 'orders.csv' | take 2;",
      "from 'orders.csv' | join kind = inner 'customers.csv' on customer_id | render table with (title = 'Joined orders')",
      "```",
      "",
      "```ds",
      "from 'types.parquet' | project id, dec",
      "```",
      "",
    ].join("\n");

    const instance = await startDsUi({
      rootName: "grid-demo",
      files: {
        "large.csv": makeLargeCsv(500),
        "orders.csv": SAMPLE_ORDERS_CSV,
        "customers.csv": SAMPLE_CUSTOMERS_CSV,
        "grid.dsnb": notebook,
      },
    });

    try {
      const typesFixture = path.resolve(
        process.cwd(),
        "..",
        "tests",
        "data",
        "types.parquet",
      );
      fs.copyFileSync(
        typesFixture,
        path.join(instance.workspaceDir, "types.parquet"),
      );
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);

      await page.getByTestId("tree-row-grid.dsnb").click();
      const cells = page.getByTestId("notebook-cell");
      await expect(cells).toHaveCount(3);

      // 1. Run 500-row cell -> virtualized grid renders far fewer than 500 DOM rows initially.
      const largeCell = cells.nth(0);
      await largeCell.getByTestId("cell-run-button").click();
      await expect(largeCell.getByTestId("cell-status-line")).toContainText(
        "500 rows",
      );

      const gridScroll = largeCell.getByTestId("results-grid-scroll");
      await expect(gridScroll).toBeVisible();
      const initialRowCount = await largeCell.getByTestId("grid-row").count();
      expect(initialRowCount).toBeGreaterThan(0);
      expect(initialRowCount).toBeLessThan(60);

      // Scroll to the bottom -> row 500 renders!
      await gridScroll.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await expect(
        largeCell.locator('[data-testid="grid-row"][data-row-index="499"]'),
      ).toBeVisible();
      await expect(
        largeCell
          .locator('[data-testid="grid-row"][data-row-index="499"]')
          .locator('[data-col-name="id"]'),
      ).toHaveText("500");

      // Scroll back to top: verify NULL badge, click-to-copy cell, and clicking `∅` opens right-hand inspector!
      await gridScroll.evaluate((el) => {
        el.scrollTop = 0;
      });
      const nullIndicator = largeCell.getByTestId("grid-col-null-note");
      await expect(nullIndicator).toBeVisible();
      await nullIndicator.click();
      await expect(page.getByTestId("right-pane")).toBeVisible();
      await expect(page.getByTestId("inspector-result-profile")).toBeVisible();
      await expect(page.getByTestId("profiler-row-note")).toHaveAttribute(
        "data-selected",
        "true",
      );
      await expect(page.getByTestId("profiler-detail-note")).toBeVisible();
      await page.getByTestId("close-right-pane").click();

      // Click-to-copy cell & row feedback and actual clipboard content.
      await largeCell
        .locator('[data-testid="grid-row"][data-row-index="0"]')
        .locator('[data-col-name="id"]')
        .click();
      await expect(largeCell.getByTestId("grid-copy-feedback")).toContainText(
        "Copied cell",
      );
      if (browserName === "chromium") {
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
          "1",
        );
      }

      await largeCell
        .locator('[data-testid="grid-row"][data-row-index="0"]')
        .getByTestId("grid-row-number")
        .click();
      await expect(largeCell.getByTestId("grid-copy-feedback")).toContainText(
        "Copied row 1",
      );
      if (browserName === "chromium") {
        expect(
          await page.evaluate(() => navigator.clipboard.readText()),
        ).toContain("1\t");
      }

      // Fullscreen expand & Escape to close.
      await largeCell.getByTestId("grid-expand-fullscreen").click();
      await expect(page.getByTestId("grid-fullscreen-overlay")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("grid-fullscreen-overlay")).toBeHidden();

      // 2. Multi-statement cell: sub-tabs (`Result 1` and `Joined orders` from render title), each with its own sourceCount!
      const multiCell = cells.nth(1);
      await multiCell.getByTestId("cell-run-button").click();
      const subtabs = multiCell.getByTestId("result-subtab");
      await expect(subtabs).toHaveCount(2);
      await expect(subtabs.nth(0)).toContainText("Result 1");
      await expect(subtabs.nth(1)).toContainText("Joined orders");

      // Sub-tab 0 scans 1 source (`orders.csv`).
      await expect(
        multiCell.getByTestId("result-subtab-status"),
      ).toContainText("1 source");
      await expect(
        multiCell.getByTestId("result-subtab-status"),
      ).toContainText("2 rows");

      // Switch to sub-tab 1 -> scans 2 sources (`orders.csv` + `customers.csv`).
      await subtabs.nth(1).click();
      await expect(
        multiCell.getByTestId("result-subtab-status"),
      ).toContainText("2 sources");
      await expect(
        multiCell.getByTestId("result-subtab-status"),
      ).toContainText("3 rows");

      // 3. Run statement at cursor via gutter button on statement 1 only -> produces single result (2 sources).
      const multiEditor = multiCell.locator(".cm-content");
      await multiEditor.click();
      // Move cursor to the end of the cell (inside statement 2).
      await page.keyboard.press(
        process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End",
      );
      await multiCell.getByTestId("cell-run-statement-button").click();
      await expect(multiCell.getByTestId("result-subtab")).toHaveCount(0);
      await expect(multiCell.getByTestId("result-source-count")).toContainText(
        "2 sources",
      );

      // 4. Sort in query after Run statement at cursor re-runs ONLY that statement (subtabs remain 0).
      await multiCell.getByTestId("grid-col-sort-amount").click();
      await multiCell.getByTestId("sort-in-query-button").click();
      await expect(multiEditor).toContainText(
        "| sort by amount asc | render table",
      );
      await expect(multiCell.getByTestId("result-subtab")).toHaveCount(0);
      await expect(multiCell.getByTestId("result-source-count")).toContainText(
        "2 sources",
      );

      // 5. Parquet Decimal128 column renders scaled values (not raw unscaled integers) and sorts numerically.
      const decCell = cells.nth(2);
      await decCell.getByTestId("cell-run-button").click();
      await expect(decCell.getByTestId("cell-status-line")).toContainText(
        "4 rows",
      );
      await expect(
        decCell
          .locator('[data-testid="grid-row"][data-row-index="0"]')
          .locator('[data-col-name="dec"]'),
      ).toHaveText("12345.67");
      await expect(
        decCell
          .locator('[data-testid="grid-row"][data-row-index="1"]')
          .locator('[data-col-name="dec"]'),
      ).toHaveText("-0.01");
      await expect(
        decCell
          .locator('[data-testid="grid-row"][data-row-index="2"]')
          .locator('[data-col-name="dec"]'),
      ).toHaveText("0");
      await expect(
        decCell
          .locator('[data-testid="grid-row"][data-row-index="3"]')
          .locator('[data-col-name="dec"]'),
      ).toHaveText("NULL");

      // Click `dec` header to sort asc -> -0.01, 0, 12345.67, NULL (numeric order, nulls last).
      await decCell.getByTestId("grid-col-sort-dec").click();
      await expect(
        decCell
          .locator('[data-testid="grid-row"][data-row-index="0"]')
          .locator('[data-col-name="dec"]'),
      ).toHaveText("-0.01");
      await expect(
        decCell
          .locator('[data-testid="grid-row"][data-row-index="1"]')
          .locator('[data-col-name="dec"]'),
      ).toHaveText("0");
      await expect(
        decCell
          .locator('[data-testid="grid-row"][data-row-index="2"]')
          .locator('[data-col-name="dec"]'),
      ).toHaveText("12345.67");
      await expect(
        decCell
          .locator('[data-testid="grid-row"][data-row-index="3"]')
          .locator('[data-col-name="dec"]'),
      ).toHaveText("NULL");

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("truncation banner (DS4060) with custom row_limit, Sort in query rewrite & re-run, and row_limit preference persistence", async ({
    page,
  }) => {
    const notebook = [
      "```ds",
      "from 'large.csv'",
      "```",
      "",
    ].join("\n");

    const instance = await startDsUi({
      rootName: "truncate-demo",
      files: {
        "large.csv": makeLargeCsv(150),
        "trunc.dsnb": notebook,
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);

      // Set a non-default workspace row_limit = 25 via PATCH /api/prefs and reload so the UI picks it up.
      const patchResp = await page.evaluate(async () => {
        const r = await fetch("/api/prefs", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ rowLimit: 25 }),
        });
        return r.status;
      });
      expect(patchResp).toBe(200);
      await page.reload({ waitUntil: "networkidle" });

      await page.getByTestId("tree-row-trunc.dsnb").click();
      const cell = page.getByTestId("notebook-cell").first();
      await cell.getByTestId("cell-run-button").click();

      // Dynamic truncation notice + DS4060 info card both use the actual rowLimit (25).
      await expect(cell.getByTestId("truncation-notice")).toContainText(
        "Showing first 25 rows",
      );
      const ds4060Card = cell
        .getByTestId("result-diagnostics")
        .getByTestId("diagnostic-card")
        .first();
      await expect(ds4060Card).toHaveAttribute("data-diagnostic-code", "DS4060");
      await expect(ds4060Card).toContainText("first 25 rows");

      // Client-side sort on `amount` (click twice for desc) shows "sorted first 25 rows" badge.
      const amountHeader = cell.getByTestId("grid-col-sort-amount");
      await amountHeader.click(); // asc
      await amountHeader.click(); // desc
      await expect(cell.getByTestId("sorted-truncated-label")).toHaveText(
        "sorted first 25 rows",
      );
      // In the first 25 rows, row 150 (amount 99999.5) was NOT loaded yet.
      await expect(
        cell
          .locator('[data-testid="grid-row"][data-row-index="0"]')
          .locator('[data-col-name="amount"]'),
      ).not.toHaveText("99999.5");

      // Click "Sort in query" -> rewrites query with explicit `| sort by amount desc` and re-runs over all 150 rows!
      await cell.getByTestId("sort-in-query-button").click();
      await expect(cell.locator(".cm-content")).toContainText(
        "| sort by amount desc",
      );
      // Client-side sort state must reset on the new server-sorted result.
      await expect(cell.getByTestId("sorted-truncated-label")).toHaveCount(0);
      // Now the global max (row 150, amount 99999.5) is row 1!
      await expect(
        cell
          .locator('[data-testid="grid-row"][data-row-index="0"]')
          .locator('[data-col-name="amount"]'),
      ).toHaveText("99999.5");

      // Change workspace row_limit preference from the truncation footer (M4-02 carry-over) -> persists across reload.
      await cell.getByTestId("row-limit-select").click();
      await page.getByRole("option", { name: "100", exact: true }).click();
      await expect(page.getByText("Row limit updated to 100 rows")).toBeVisible();

      const persistedLimit = await page.evaluate(async () => {
        const r = await fetch("/api/info");
        const j = (await r.json()) as { prefs: { rowLimit: number } };
        return j.prefs.rowLimit;
      });
      expect(persistedLimit).toBe(100);

      // Edit-then-sort staleness guard: run a 2-statement cell, then prepend a new query so the
      // output becomes Stale; Sort in query must NOT be offered in footer or column menu, and the
      // cell must NOT re-run.
      await cell.locator(".cm-content").click();
      await page.keyboard.press(`${EDITOR_MOD_KEY}+a`);
      await page.keyboard.type(
        "from 'large.csv' | take 5;\nfrom 'large.csv' | project id, amount | take 5",
      );
      await cell.getByTestId("cell-run-button").click();
      const subtabs = cell.getByTestId("result-subtab");
      await expect(subtabs).toHaveCount(2);
      await subtabs.nth(1).click();

      // Fresh result: client sort shows the Sort in query button and column menu offers Sort in query.
      await cell.getByTestId("grid-col-sort-amount").click();
      await expect(cell.getByTestId("sort-in-query-button")).toBeVisible();

      // Prepend a new query at the top of the cell so Result 2's statementIndex is now stale.
      await cell.locator(".cm-content").click();
      await page.keyboard.press(`${EDITOR_MOD_KEY}+a`);
      await page.keyboard.type(
        "from 'large.csv' | take 1;\nfrom 'large.csv' | take 5;\nfrom 'large.csv' | project id, amount | take 5",
      );
      await expect(cell.getByTestId("cell-stale-badge")).toBeVisible();

      // Footer Sort in query button is gone and column menu omits Sort in query actions.
      await expect(cell.getByTestId("sort-in-query-button")).toHaveCount(0);
      await cell.getByTestId("grid-col-menu-amount").click();
      await expect(
        page.getByRole("menuitem", { name: /Sort in query/ }),
      ).toHaveCount(0);
      await page.keyboard.press("Escape");

      // Cell remained Stale (did not re-run) and still has 2 subtabs from the old run.
      await expect(cell.getByTestId("cell-stale-badge")).toBeVisible();
      await expect(subtabs).toHaveCount(2);

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("live workspace sync: tree refreshes on file add/delete, external edit shows changed-on-disk banner without a save, and auto-save shows no banner", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "sync-demo",
      files: {
        "orders.csv": SAMPLE_ORDERS_CSV,
        "external.dsnb": "```ds\nfrom 'orders.csv' | take 1\n```\n",
        "autosave.dsnb": "```ds\nfrom 'orders.csv' | take 2\n```\n",
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);
      const modKey = await getBrowserModKey(page);

      // 1. Add a new file on disk -> file tree refreshes automatically!
      const addedFile = path.join(instance.workspaceDir, "live_added.csv");
      fs.writeFileSync(addedFile, "x\n1\n", "utf8");
      await expect(page.getByTestId("tree-row-live_added.csv")).toBeVisible({
        timeout: 10_000,
      });

      // 2. Delete that file on disk -> disappears from file tree automatically!
      fs.unlinkSync(addedFile);
      await expect(page.getByTestId("tree-row-live_added.csv")).toHaveCount(0, {
        timeout: 10_000,
      });

      // 3. Open `external.dsnb` and edit it externally on disk WITHOUT editing or saving in UI ->
      //    "changed on disk" banner appears automatically!
      await page.getByTestId("tree-row-external.dsnb").click();
      await expect(page.getByTestId("conflict-banner")).toHaveCount(0);
      fs.writeFileSync(
        path.join(instance.workspaceDir, "external.dsnb"),
        "```ds\nfrom 'orders.csv' | take 99\n```\n",
        "utf8",
      );
      await expect(page.getByTestId("conflict-banner")).toBeVisible({
        timeout: 10_000,
      });

      // Reload from disk clears the banner and loads the external text.
      await page.getByTestId("conflict-reload-button").click();
      await expect(page.getByTestId("conflict-banner")).toHaveCount(0);
      await expect(
        page.getByTestId("notebook-cell").first().locator(".cm-content"),
      ).toContainText("take 99");

      // 4. Open `autosave.dsnb`, edit in UI, save via Cmd/Ctrl+S, wait for watcher debounce ->
      //    NO "changed on disk" banner appears after the server's own save!
      await page.getByTestId("tree-row-autosave.dsnb").click();
      const autoCell = page.getByTestId("notebook-cell").first();
      await autoCell.locator(".cm-content").click();
      await page.keyboard.type(" // own-edit");
      await page.keyboard.press(`${modKey}+s`);
      const autoTab = page
        .getByTestId("open-tab")
        .filter({ hasText: "autosave.dsnb" });
      await expect(autoTab).toHaveAttribute("data-save-status", "saved");

      // Flush one full watcher cycle and assert no self-echo conflict banner appears.
      await flushWatcherRoundTrip(page, instance.workspaceDir, "own_save");
      await expect(page.getByTestId("conflict-banner")).toHaveCount(0);
      await expect(autoTab).toHaveAttribute("data-save-status", "saved");

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("Scratchpad quick-preview runs immediately (M4-02), tab outputs persist across tab switches (M4-22), and failed /api/check preserves mapped squiggle offsets across tab switches (M4-32)", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "carryover-demo",
      files: {
        "orders.csv": SAMPLE_ORDERS_CSV,
        "alpha.dsnb": "```ds\nfrom 'orders.csv' | take 2\n```\n",
        "beta.dsnb": "```ds\nfrom 'orders.csv' | where amout > 10\n```\n",
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);

      // 1. M4-02 carry-over: Scratchpad quick-preview inserts AND runs immediately!
      await expect(page.getByTestId("quick-preview-strip")).toBeVisible();
      await page.getByTestId("preview-file-orders.csv").click();
      const scratchCell = page.getByTestId("notebook-cell").first();
      await expect(scratchCell.locator(".cm-content")).toContainText(
        "from 'orders.csv' | take 100",
      );
      await expect(scratchCell.getByTestId("arrow-results-grid")).toBeVisible();
      await expect(scratchCell.getByTestId("cell-status-line")).toContainText(
        "3 rows",
      );

      // 2. M4-22 carry-over: Run a cell in alpha.dsnb, switch to beta.dsnb and back -> output is still there!
      await page.getByTestId("tree-row-alpha.dsnb").click();
      const alphaCell = page.getByTestId("notebook-cell").first();
      await alphaCell.getByTestId("cell-run-button").click();
      await expect(alphaCell.getByTestId("arrow-results-grid")).toBeVisible();
      await expect(alphaCell.getByTestId("cell-status-line")).toContainText(
        "2 rows",
      );

      await page.getByTestId("tree-row-beta.dsnb").click();
      const betaCell = page.getByTestId("notebook-cell").first();
      const betaSquiggle = betaCell.locator(".cm-lintRange-error");
      await expect(betaSquiggle).toBeVisible();
      await expect(betaSquiggle).toHaveText("amout");

      // Switch back to alpha.dsnb -> its output is still alive!
      await page
        .getByTestId("open-tab")
        .filter({ hasText: "alpha.dsnb" })
        .click();
      await expect(
        page.getByTestId("notebook-cell").first().getByTestId("arrow-results-grid"),
      ).toBeVisible();
      await expect(
        page.getByTestId("notebook-cell").first().getByTestId("cell-status-line"),
      ).toContainText("2 rows");

      // 3. M4-32 carry-over: Switch to beta.dsnb, make /api/check fail, type a prefix before `amout`,
      //    switch to alpha.dsnb and back to beta.dsnb -> squiggle must STILL underline exactly `amout`
      //    (not stale raw offsets!).
      await page
        .getByTestId("open-tab")
        .filter({ hasText: "beta.dsnb" })
        .click();
      await expect(betaSquiggle).toHaveText("amout");

      await page.route("**/api/check", async (route) => {
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ error: "simulated check failure" }),
        });
      });

      const betaEditor = betaCell.locator(".cm-content");
      await betaEditor.click();
      await page.keyboard.press(
        process.platform === "darwin" ? "Meta+ArrowLeft" : "Home",
      );
      await page.keyboard.type("/* pad */ ");
      await expect(page.getByTestId("check-error-banner")).toBeVisible();
      await expect(betaSquiggle).toHaveText("amout");

      // Switch to alpha.dsnb and back to beta.dsnb.
      await page
        .getByTestId("open-tab")
        .filter({ hasText: "alpha.dsnb" })
        .click();
      await page
        .getByTestId("open-tab")
        .filter({ hasText: "beta.dsnb" })
        .click();

      await expect(
        page.getByTestId("notebook-cell").first().locator(".cm-lintRange-error"),
      ).toHaveText("amout");

      await page.unroute("**/api/check");
      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("clearing an unrelated cell's output during Run all lets remaining cells finish, and inserting a cell above DS1085 disables its jump link", async ({
    page,
  }) => {
    const notebook = [
      "```ds",
      "from 'orders.csv' | take 1",
      "```",
      "",
      "```ds",
      "from 'orders.csv' | take 2",
      "```",
      "",
      "```ds",
      "from 'orders.csv' | take 3",
      "```",
      "",
    ].join("\n");

    const instance = await startDsUi({
      rootName: "clear-batch-demo",
      files: {
        "orders.csv": SAMPLE_ORDERS_CSV,
        "batch.dsnb": notebook,
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);

      // Hold cell 2 (targetCellIndex === 1) in "running" state until we release it, while letting
      // cell 1 and cell 3 complete immediately via the real server!
      const gate: { release: (() => void) | null; holdNextCell2: boolean } = {
        release: null,
        holdNextCell2: true,
      };
      let cell2Held!: () => void;
      const cell2Started = new Promise<void>((resolve) => {
        cell2Held = resolve;
      });

      await page.routeWebSocket(/\/api\/ws(?:\?|$)/, (ws) => {
        const server = ws.connectToServer();
        const heldFrames: (string | Buffer)[] = [];
        let cell2RunId: string | null = null;

        ws.onMessage((raw) => {
          try {
            const msg = JSON.parse(String(raw)) as {
              type?: string;
              runId?: string;
              targetCellIndex?: number;
            };
            if (
              gate.holdNextCell2 &&
              msg.type === "run" &&
              msg.targetCellIndex === 1 &&
              msg.runId
            ) {
              gate.holdNextCell2 = false;
              cell2RunId = msg.runId;
            }
          } catch {
            // ignore non-JSON
          }
          server.send(raw);
        });

        server.onMessage((raw) => {
          if (cell2RunId && typeof raw === "string") {
            try {
              const msg = JSON.parse(raw) as { type?: string; runId?: string };
              if (msg.runId === cell2RunId && msg.type === "done") {
                heldFrames.push(raw);
                cell2Held();
                gate.release = () => {
                  cell2RunId = null;
                  for (const frame of heldFrames.splice(0)) {
                    ws.send(frame);
                  }
                };
                return;
              }
            } catch {
              // pass through
            }
          }
          ws.send(raw);
        });
      });

      await page.reload({ waitUntil: "networkidle" });
      await page.getByTestId("tree-row-batch.dsnb").click();

      const cells = page.getByTestId("notebook-cell");
      await expect(cells).toHaveCount(3);

      // Start Run all: cell 1 finishes immediately, cell 2 pauses right before `done`.
      await page.getByTestId("run-all-button").click();
      await cell2Started;

      await expect(cells.nth(0).getByTestId("cell-status-line")).toContainText(
        "1 row",
      );
      await expect(cells.nth(1).getByTestId("cell-running-badge")).toBeVisible();

      // Clear cell 1's output via its overflow menu while cell 2 is still running.
      await cells.nth(0).getByTestId("cell-more-button").click();
      await page.getByRole("menuitem", { name: "Clear output" }).click();
      await expect(cells.nth(0).getByTestId("cell-status-line")).toHaveCount(0);

      // Release cell 2 -> cell 2 AND cell 3 MUST both finish!
      gate.release?.();
      await expect(cells.nth(1).getByTestId("cell-status-line")).toContainText(
        "2 rows",
      );
      await expect(cells.nth(2).getByTestId("cell-status-line")).toContainText(
        "3 rows",
      );

      // Now verify DS1085 jump link becomes disabled with re-run hint after inserting a cell above.
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await cells.nth(0).locator(".cm-content").click();
      await page.keyboard.press(`${EDITOR_MOD_KEY}+a`);
      await page.keyboard.type("let orders = from 'missing_file.csv';");
      await cells.nth(1).locator(".cm-content").click();
      await page.keyboard.press(`${EDITOR_MOD_KEY}+a`);
      await page.keyboard.type("from orders | take 1");

      await cells.nth(1).getByTestId("cell-run-button").click();
      const ds1085Jump = cells
        .nth(1)
        .getByTestId("run-diagnostics")
        .getByTestId("diagnostic-jump-link")
        .first();
      await expect(ds1085Jump).toBeEnabled();

      // Insert a Markdown cell below cell 1 (above cell 2) -> shifts cell 2 to index 2 and stales DS1085.
      await cells.nth(0).getByTestId("cell-more-button").click();
      await page
        .getByRole("menuitem", { name: "Add Markdown cell below" })
        .click();

      const shiftedCell = page.getByTestId("notebook-cell").nth(2);
      const staleJump = shiftedCell
        .getByTestId("run-diagnostics")
        .getByTestId("diagnostic-jump-link")
        .first();
      await expect(staleJump).toBeDisabled();
      await expect(staleJump).toHaveAttribute(
        "title",
        "Re-run cell to update diagnostic locations",
      );

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("real ds ui cancellation over WS via Stop button, Cmd/Ctrl+., and mid-Run all batch leaves subsequent cells unexecuted", async ({
    page,
  }) => {
    // Build a small hash-join build side (`side.csv`, 1,000 rows) joined against a glob of 250
    // small probe files (`chunks/c_000.csv`..`chunks/c_249.csv`, 200 rows each = 50M joined rows).
    // Each probe file opens via async I/O in DataFusion's FileStream, so the server's Tokio task
    // yields on every file boundary and cancels promptly (<50ms) when WS `cancel` arrives, while
    // `where lv + rv == -1` prevents `row_limit` from short-circuiting early.
    const sideLines = ["k,lv"];
    for (let i = 1; i <= 1000; i += 1) {
      sideLines.push(`1,${i}`);
    }
    const chunkLines = ["k,rv"];
    for (let i = 1; i <= 200; i += 1) {
      chunkLines.push(`1,${i}`);
    }
    const chunkCsv = `${chunkLines.join("\n")}\n`;
    const files: Record<string, string> = {
      "orders.csv": SAMPLE_ORDERS_CSV,
      "side.csv": `${sideLines.join("\n")}\n`,
    };
    for (let f = 0; f < 250; f += 1) {
      files[`chunks/c_${String(f).padStart(3, "0")}.csv`] = chunkCsv;
    }

    const slowQuery = [
      "from 'side.csv'",
      "| join kind = inner 'chunks/*.csv' on k",
      "| where lv + rv == -1",
    ].join("\n");
    const notebook = [
      "```ds",
      "from 'orders.csv' | take 1",
      "```",
      "",
      "```ds",
      slowQuery,
      "```",
      "",
      "```ds",
      "from 'orders.csv' | take 3",
      "```",
      "",
    ].join("\n");
    files["cancel.dsnb"] = notebook;

    const instance = await startDsUi({
      rootName: "real-cancel-demo",
      files,
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);
      const modKey = await getBrowserModKey(page);

      await page.getByTestId("tree-row-cancel.dsnb").click();
      const cells = page.getByTestId("notebook-cell");
      await expect(cells).toHaveCount(3);
      const fastCell1 = cells.nth(0);
      const slowCell = cells.nth(1);
      const fastCell3 = cells.nth(2);

      // 1. Real WS cancel via the Stop button.
      const slowRunBtn = slowCell.getByTestId("cell-run-button");
      await slowRunBtn.click();
      await expect(slowRunBtn).toHaveAttribute("data-running", "true");
      await expect(slowCell.getByTestId("cell-running-badge")).toBeVisible();

      await slowRunBtn.click();
      await expect(slowRunBtn).not.toHaveAttribute("data-running", "true");
      await expect(slowCell.getByTestId("cell-status-line")).toHaveText(
        "Cancelled",
      );

      // 2. Real WS cancel via global Cmd/Ctrl+. keyboard shortcut.
      await slowRunBtn.click();
      await expect(slowRunBtn).toHaveAttribute("data-running", "true");
      await expect(slowCell.getByTestId("cell-running-badge")).toBeVisible();

      await page.keyboard.press(`${modKey}+.`);
      await expect(slowRunBtn).not.toHaveAttribute("data-running", "true");
      await expect(slowCell.getByTestId("cell-status-line")).toHaveText(
        "Cancelled",
      );

      // 3. Cancel mid-Run all batch: cell 1 finishes, cell 2 starts running, cancel via Cmd/Ctrl+.
      //    -> cell 2 cancels and cell 3 MUST NOT execute!
      await page.getByTestId("run-all-button").click();
      await expect(fastCell1.getByTestId("cell-status-line")).toContainText(
        "1 row",
      );
      await expect(slowRunBtn).toHaveAttribute("data-running", "true");
      await expect(slowCell.getByTestId("cell-running-badge")).toBeVisible();

      await page.keyboard.press(`${modKey}+.`);
      await expect(slowRunBtn).not.toHaveAttribute("data-running", "true");
      await expect(slowCell.getByTestId("cell-status-line")).toHaveText(
        "Cancelled",
      );
      await expect(fastCell3.getByTestId("cell-status-line")).toHaveCount(0);
      await expect(fastCell3.getByTestId("arrow-results-grid")).toHaveCount(0);

      // Verify the server and WS connection remain healthy after cancellation by running cell 3.
      await fastCell3.getByTestId("cell-run-button").click();
      await expect(fastCell3.getByTestId("cell-status-line")).toContainText(
        "3 rows",
      );

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("wide 55-column table horizontal virtualization and sorted table TSV clipboard copy", async ({
    browserName,
    context,
    page,
  }) => {
    if (browserName === "chromium") {
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    }

    const colCount = 55;
    const headers = Array.from(
      { length: colCount },
      (_, i) => `col_${String(i + 1).padStart(2, "0")}`,
    );
    const unsortedKeys = [30, 10, 50, 20, 40];
    const rows = unsortedKeys.map((key) =>
      headers
        .map((_, idx) => (idx === 0 ? String(key) : `r${key}_c${idx + 1}`))
        .join(","),
    );
    const wideCsv = `${[headers.join(","), ...rows].join("\n")}\n`;
    const notebook = ["```ds", "from 'wide.csv'", "```", ""].join("\n");

    const instance = await startDsUi({
      rootName: "wide-grid-demo",
      files: {
        "wide.csv": wideCsv,
        "wide.dsnb": notebook,
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);

      await page.getByTestId("tree-row-wide.dsnb").click();
      const cell = page.getByTestId("notebook-cell").first();
      await cell.getByTestId("cell-run-button").click();
      await expect(cell.getByTestId("cell-status-line")).toContainText(
        "5 rows",
      );

      const gridScroll = cell.getByTestId("results-grid-scroll");
      await expect(gridScroll).toBeVisible();

      // Horizontal virtualization: far fewer than 55 column headers rendered initially,
      // and the last column (`col_55`) is not in the DOM until scrolled right.
      const initialHeaderCount = await cell
        .locator('[data-testid^="grid-col-header-"]')
        .count();
      expect(initialHeaderCount).toBeGreaterThan(0);
      expect(initialHeaderCount).toBeLessThan(colCount);
      await expect(cell.getByTestId("grid-col-header-col_55")).toHaveCount(0);

      // Scroll horizontally to the far right -> `col_55` header and cells mount and render!
      await gridScroll.evaluate((el) => {
        el.scrollLeft = el.scrollWidth;
      });
      await expect(cell.getByTestId("grid-col-header-col_55")).toBeVisible();
      await expect(
        cell
          .locator('[data-testid="grid-row"][data-row-index="0"]')
          .locator('[data-col-name="col_55"]'),
      ).toHaveText("r30_c55");

      // Scroll back to the left, sort ascending by `col_01`, and verify sorted TSV copy.
      await gridScroll.evaluate((el) => {
        el.scrollLeft = 0;
      });
      await expect(cell.getByTestId("grid-col-sort-col_01")).toBeVisible();
      await cell.getByTestId("grid-col-sort-col_01").click();
      await expect(
        cell
          .locator('[data-testid="grid-row"][data-row-index="0"]')
          .locator('[data-col-name="col_01"]'),
      ).toHaveText("10");

      await cell.getByTestId("copy-table-button").click();
      await expect(cell.getByTestId("grid-copy-feedback")).toContainText(
        "Copied table",
      );

      if (browserName === "chromium") {
        const tsv = await page.evaluate(() => navigator.clipboard.readText());
        const tsvLines = tsv.split("\n");
        expect(tsvLines).toHaveLength(6);
        expect(tsvLines[0]).toBe(headers.join("\t"));
        const sortedKeys = [10, 20, 30, 40, 50];
        for (let i = 0; i < sortedKeys.length; i += 1) {
          const cols = tsvLines[i + 1]!.split("\t");
          expect(cols).toHaveLength(colCount);
          expect(cols[0]).toBe(String(sortedKeys[i]));
          expect(cols[colCount - 1]).toBe(`r${sortedKeys[i]}_c55`);
        }
      }

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  for (const theme of ["dark", "light"] as const) {
    test(`axe-core accessibility check on results grid and fullscreen overlay (${theme} theme)`, async ({
      page,
    }) => {
      const notebook = [
        "```ds",
        "from 'orders.csv' | sort by order_id asc",
        "```",
        "",
      ].join("\n");

      const instance = await startDsUi({
        rootName: `grid-axe-${theme}`,
        files: {
          "orders.csv": SAMPLE_ORDERS_CSV,
          "grid.dsnb": notebook,
        },
      });

      try {
        const monitor = await attachCspMonitor(page);
        await signIn(page, instance);
        await expect(page.getByTestId("workspace-shell")).toBeVisible();

        if (theme === "light") {
          await page.getByTestId("theme-toggle-button").click();
          await expect
            .poll(() =>
              page.evaluate(() => document.documentElement.dataset.theme),
            )
            .toBe("light");
        }

        await page.getByTestId("tree-row-grid.dsnb").click();
        const cell = page.getByTestId("notebook-cell").first();
        await cell.getByTestId("cell-run-button").click();
        await expect(cell.getByTestId("arrow-results-grid")).toBeVisible();
        await waitForAnimationsToSettle(page);

        const inlineBuilder = new AxeBuilder({ page }).include(
          '[data-testid="arrow-results-grid"]',
        );
        if (theme === "dark") {
          // Tracked in M4-41: dark-theme NullBadge (`--text-tertiary` on `bg-fill-hover`, 4.37:1).
          inlineBuilder.exclude('[data-null="true"]');
        }
        const inlineAxe = await inlineBuilder.analyze();
        expect(inlineAxe.violations).toEqual([]);

        // Expand fullscreen overlay and run axe-core on the dialog.
        await cell.getByTestId("grid-expand-fullscreen").click();
        await expect(page.getByTestId("grid-fullscreen-overlay")).toBeVisible();
        await waitForAnimationsToSettle(page);

        const fullscreenBuilder = new AxeBuilder({ page }).include(
          '[data-testid="grid-fullscreen-overlay"]',
        );
        if (theme === "dark") {
          fullscreenBuilder.exclude('[data-null="true"]');
        }
        const fullscreenAxe = await fullscreenBuilder.analyze();
        expect(fullscreenAxe.violations).toEqual([]);

        await page.keyboard.press("Escape");
        await expect(page.getByTestId("grid-fullscreen-overlay")).toBeHidden();

        expect(await monitor.getViolations()).toEqual([]);
        expect(monitor.pageErrors).toEqual([]);
      } finally {
        await instance.stop();
      }
    });
  }
});

test.describe("M4-09 visual-regression baselines (both themes @ 1280 & 1440)", () => {
  const captureDir = process.env.DS_CAPTURE_SCREENSHOTS;

  const RESULTS_NOTEBOOK = [
    "# Monthly revenue by region",
    "",
    "Completed orders joined to `data/customers.csv`.",
    "",
    "```ds",
    "let orders = from '../data/orders.csv';",
    "let customers = from '../data/customers.csv';",
    "```",
    "",
    "```ds",
    "from orders",
    "| join kind = inner customers on customer_id",
    "| sort by amount desc",
    "```",
    "",
  ].join("\n");

  for (const theme of ["dark", "light"] as const) {
    for (const [width, height] of [
      [1280, 800],
      [1440, 900],
    ] as const) {
      test(`visual: results grid & validated let cell (${theme} @ ${width}x${height})`, async ({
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
            "data/customers.csv": SAMPLE_CUSTOMERS_CSV,
            "data/orders.csv": SAMPLE_ORDERS_CSV,
            "notebooks/revenue.dsnb": RESULTS_NOTEBOOK,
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

          await page.getByTestId("tree-row-data").click();
          await page.getByTestId("tree-row-notebooks").click();
          await page.getByTestId("tree-row-notebooks/revenue.dsnb").click();

          const cells = page.getByTestId("notebook-cell");
          await expect(cells).toHaveCount(3);
          await page.getByTestId("run-all-button").click();

          await expect(
            cells.nth(1).getByTestId("bindings-validated-line"),
          ).toContainText("validated · 2 bindings");
          await expect(
            cells.nth(2).getByTestId("arrow-results-grid"),
          ).toBeVisible();

          // Focus the query cell so the active 2px accent bar + accent Run button are visible.
          await cells.nth(2).locator(".cm-content").click();

          // Stabilize timing strings in the screenshot so visual baselines are deterministic.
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

          if (captureDir) {
            fs.mkdirSync(captureDir, { recursive: true });
            await page.screenshot({
              path: path.join(
                captureDir,
                `results-grid-${theme}-${width}.png`,
              ),
              animations: "disabled",
            });
          }
          if (shouldAssertBaseline) {
            await expect(page).toHaveScreenshot(
              `results-grid-${theme}-${width}.png`,
            );
          }
        } finally {
          await instance.stop();
        }
      });
    }
  }
});
