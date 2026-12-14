import fs from "node:fs";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import {
  attachCspMonitor,
  expect,
  signIn,
  startDsUi,
  test,
  waitForAnimationsToSettle,
} from "./harness.ts";

const SALES_CSV = [
  "order_id,region,currency,coupon_code,amount,created_at",
  "o-0001,EMEA,EUR,,120.50,2024-01-05T10:00:00Z",
  "o-0002,EMEA,EUR,,240.00,2024-01-12T11:30:00Z",
  "o-0003,NA,EUR,,85.25,2024-01-19T14:15:00Z",
  "o-0004,NA,EUR,,310.00,2024-02-02T09:00:00Z",
  "o-0005,APAC,EUR,,45.00,2024-02-14T16:45:00Z",
  "o-0006,EMEA,EUR,,195.75,2024-02-28T08:20:00Z",
  "o-0007,LATAM,EUR,,150.00,2024-03-07T12:10:00Z",
  "o-0008,EMEA,EUR,,,2024-03-18T17:00:00Z",
  "o-0009,,EUR,,420.00,2024-04-01T13:30:00Z",
  "o-0010,NA,EUR,,99.90,2024-04-15T15:05:00Z",
  "o-0011,APAC,EUR,,275.50,2024-05-03T10:40:00Z",
  "o-0012,MEA,EUR,,64.00,2024-05-20T18:25:00Z",
].join("\n") + "\n";

const ANALYSIS_NOTEBOOK = [
  "# Sales Overview",
  "",
  "Inspect raw transactions and regional totals.",
  "",
  "```ds",
  "from '../data/sales.csv'",
  "```",
  "",
  "```ds",
  "from '../data/sales.csv'",
  "| summarize total_amount = sum(amount), orders = count() by region",
  "| sort by total_amount desc",
  "```",
  "",
  "```ds",
  "from '../data/sales.csv' | project order_id, amount | take 5;",
  "from '../data/sales.csv' | project region, currency | take 5",
  "```",
  "",
].join("\n");

function makeManyRowsCsv(rows: number): string {
  const lines = ["id,category,score"];
  const cats = ["alpha", "beta", "gamma"];
  for (let i = 1; i <= rows; i += 1) {
    lines.push(`${i},${cats[i % cats.length]},${(i * 1.5).toFixed(1)}`);
  }
  return lines.join("\n") + "\n";
}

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

test.describe("M4-04 Contextual Inspector — Result Profiler & Source Schema", () => {
  test("starts collapsed, opens on demand, profiles columns with search/sort/expand, and updates across cells & sub-tabs", async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const instance = await startDsUi({
      rootName: "inspector-profile-e2e",
      files: {
        "data/sales.csv": SALES_CSV,
        "notebooks/analysis.dsnb": ANALYSIS_NOTEBOOK,
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);
      await expect(page.getByTestId("workspace-shell")).toBeVisible();

      // Right pane starts collapsed by default (WEB_UI.md §4.3).
      await expect(page.getByTestId("right-pane")).toBeHidden();

      // Toggle via Cmd/Ctrl+Shift+B keyboard shortcut.
      const modKey = await getBrowserModKey(page);
      await page.keyboard.press(`${modKey}+Shift+KeyB`);
      await expect(page.getByTestId("right-pane")).toBeVisible();
      await page.keyboard.press(`${modKey}+Shift+KeyB`);
      await expect(page.getByTestId("right-pane")).toBeHidden();

      // Open the notebook and run all cells; right pane remains collapsed until requested.
      await page.getByTestId("tree-row-notebooks").click();
      await page.getByTestId("tree-row-notebooks/analysis.dsnb").click();
      const cells = page.getByTestId("notebook-cell");
      await expect(cells).toHaveCount(4);

      await page.getByTestId("run-all-button").click();
      await expect(
        cells.nth(1).getByTestId("arrow-results-grid"),
      ).toBeVisible();
      await expect(
        cells.nth(2).getByTestId("arrow-results-grid"),
      ).toBeVisible();
      await expect(
        cells.nth(3).getByTestId("result-subtabs"),
      ).toBeVisible();
      await expect(page.getByTestId("right-pane")).toBeHidden();

      // Clicking a column header's `∅` null indicator opens the Result Profiler with that column expanded.
      const cell1 = cells.nth(1);
      await cell1.getByTestId("grid-col-null-region").click();
      const rightPane = page.getByTestId("right-pane");
      await expect(rightPane).toBeVisible();
      await expect(rightPane).toHaveAttribute("data-inspector-mode", "profile");
      await expect(
        page.getByTestId("inspector-header-title"),
      ).toContainText("Result profile");
      await expect(
        page.getByTestId("inspector-header-title"),
      ).toContainText("cell 2");
      await expect(page.getByTestId("profiler-meta")).toContainText("12 rows");
      await expect(page.getByTestId("profiler-meta")).toContainText(
        "6 columns",
      );
      await expect(page.getByTestId("profiler-footer")).toContainText(
        "Computed over all 12 loaded rows",
      );

      // `region` is auto-selected & expanded showing ranked top values (`EMEA`) and NULL share.
      await expect(page.getByTestId("profiler-row-region")).toHaveAttribute(
        "data-selected",
        "true",
      );
      await expect(page.getByTestId("profiler-detail-region")).toContainText(
        "EMEA",
      );
      await expect(page.getByTestId("profiler-detail-region")).toContainText(
        "NULL",
      );

      // Verify edge-case distribution labels: ≈ unique, all "EUR", all NULL.
      await expect(page.getByTestId("profiler-row-order_id")).toContainText(
        "≈ unique",
      );
      await expect(page.getByTestId("profiler-row-currency")).toContainText(
        'all "EUR"',
      );
      await expect(page.getByTestId("profiler-row-coupon_code")).toContainText(
        "all NULL",
      );
      await expect(page.getByTestId("profiler-row-coupon_code")).toContainText(
        "100%",
      );

      // Click `amount` to expand numeric statistics (min, max, mean, p50, sum, σ).
      await page.getByTestId("profiler-row-amount").locator("button").click();
      const amountDetail = page.getByTestId("profiler-detail-amount");
      await expect(amountDetail).toBeVisible();
      await expect(amountDetail).toContainText("min");
      await expect(amountDetail).toContainText("45.00");
      await expect(amountDetail).toContainText("max");
      await expect(amountDetail).toContainText("420.00");
      await expect(amountDetail).toContainText("p50");
      await expect(amountDetail).toContainText("sum");

      // Column search filter narrows rows and clears cleanly.
      const profilerRows = page.locator(
        '[data-testid="inspector-result-profile"] [data-column-name]',
      );
      const filterInput = page.getByTestId("profiler-filter-input");
      await filterInput.fill("amount");
      await expect(profilerRows).toHaveCount(1);
      await expect(page.getByTestId("profiler-row-amount")).toBeVisible();
      await page.getByRole("button", { name: "Clear column filter" }).click();
      await expect(profilerRows).toHaveCount(6);

      // Sort selector reorders columns by Null %, Name, and Distinct.
      await page.getByTestId("profiler-sort-select").click();
      await page.getByRole("option", { name: "Null %" }).click();
      await expect(profilerRows.first()).toHaveAttribute(
        "data-column-name",
        "coupon_code",
      );

      await page.getByTestId("profiler-sort-select").click();
      await page.getByRole("option", { name: "Name" }).click();
      await expect(profilerRows.first()).toHaveAttribute(
        "data-column-name",
        "amount",
      );

      await page.getByTestId("profiler-sort-select").click();
      await page.getByRole("option", { name: "Distinct" }).click();
      await expect(profilerRows.first()).toHaveAttribute(
        "data-column-name",
        "order_id",
      );

      // Copy schema button copies `name: type` lines to clipboard.
      await page.getByTestId("inspector-copy-schema").click();
      const copied = await page.evaluate(() => navigator.clipboard.readText());
      expect(copied).toContain("order_id: string");
      expect(copied).toContain("amount: real");

      // M2: Collapsing a column, closing the inspector, and reopening does not
      // forcibly re-expand the previously focused column.
      await page.getByTestId("profiler-row-amount").locator("button").click();
      await expect(page.getByTestId("profiler-detail-amount")).toHaveCount(0);
      await page.getByTestId("close-right-pane").click();
      await expect(rightPane).toBeHidden();
      await page.getByTestId("toggle-right-pane").click();
      await expect(rightPane).toBeVisible();
      await expect(page.getByTestId("profiler-detail-region")).toHaveCount(0);
      await expect(page.getByTestId("profiler-detail-amount")).toHaveCount(0);

      // M3: Inspecting a column from grid fullscreen exits fullscreen so the right pane is visible.
      await page.getByTestId("close-right-pane").click();
      await cell1.getByTestId("grid-expand-fullscreen").click();
      const fullscreenOverlay = page.getByTestId("grid-fullscreen-overlay");
      await expect(fullscreenOverlay).toBeVisible();
      await fullscreenOverlay.getByTestId("grid-col-null-region").click();
      await expect(fullscreenOverlay).toBeHidden();
      await expect(rightPane).toBeVisible();
      await expect(page.getByTestId("profiler-detail-region")).toBeVisible();

      // Focusing cell 3 updates the Result Profile immediately to cell 3's summary columns
      // and does not spuriously expand an unrelated column at the previous `selectedCol` index.
      await cells.nth(2).locator(".cm-content").click();
      await expect(
        page.getByTestId("inspector-header-title"),
      ).toContainText("cell 3");
      await expect(page.getByTestId("profiler-row-total_amount")).toBeVisible();
      await expect(page.getByTestId("profiler-row-orders")).toBeVisible();
      await expect(page.getByTestId("profiler-row-coupon_code")).toHaveCount(0);
      await expect(
        page.getByTestId("profiler-detail-total_amount"),
      ).toHaveCount(0);

      // Focusing cell 4 (multi-statement) and switching sub-tabs updates the Result Profile.
      await cells.nth(3).locator(".cm-content").click();
      await expect(page.getByTestId("profiler-row-order_id")).toBeVisible();
      await expect(page.getByTestId("profiler-row-amount")).toBeVisible();
      await expect(page.getByTestId("profiler-row-currency")).toHaveCount(0);

      await cells.nth(3).getByTestId("result-subtab").nth(1).click();
      await expect(page.getByTestId("profiler-row-region")).toBeVisible();
      await expect(page.getByTestId("profiler-row-currency")).toBeVisible();
      await expect(page.getByTestId("profiler-row-order_id")).toHaveCount(0);

      // M5: Switching to another tab and back preserves the selected result sub-tab
      // and keeps the Result Profile synchronized with it.
      await page.getByTestId("new-scratchpad-button").click();
      await expect(page.getByTestId("inspector-empty-state")).toBeVisible();
      await page
        .locator(
          '[data-testid="open-tab"][data-tab-path="notebooks/analysis.dsnb"]',
        )
        .click();
      await expect(
        cells.nth(3).getByTestId("result-subtab").nth(1),
      ).toHaveAttribute("aria-selected", "true");
      await expect(page.getByTestId("profiler-row-region")).toBeVisible();
      await expect(page.getByTestId("profiler-row-currency")).toBeVisible();
      await expect(page.getByTestId("profiler-row-order_id")).toHaveCount(0);

      // Starting a new Run All while switching away to another tab resets cell 4's
      // persisted sub-tab back to Result 1 for the new runId (no stale sub-tab leak).
      await page.getByTestId("run-all-button").click();
      await page
        .locator('[data-testid="open-tab"][data-tab-path=""]')
        .first()
        .click();
      await page
        .locator(
          '[data-testid="open-tab"][data-tab-path="notebooks/analysis.dsnb"]',
        )
        .click();
      await expect(
        cells.nth(3).getByTestId("result-subtab").nth(0),
      ).toHaveAttribute("aria-selected", "true");
      await expect(
        page.getByTestId("inspector-header-title"),
      ).toContainText("cell 4 · Result 1");
      await expect(page.getByTestId("profiler-row-order_id")).toBeVisible();
      await expect(page.getByTestId("profiler-row-currency")).toHaveCount(0);

      // Focusing Markdown cell 1 switches cleanly to a designed empty state.
      await cells.nth(0).click();
      await expect(page.getByTestId("inspector-empty-state")).toContainText(
        "Markdown cell",
      );

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("labels truncated Result Profile with the run's actual non-default rowLimit (D-066)", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "inspector-truncation-e2e",
      files: {
        "data/many.csv": makeManyRowsCsv(40),
        "query.dsnb": "```ds\nfrom 'data/many.csv'\n```\n",
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);
      await expect(page.getByTestId("workspace-shell")).toBeVisible();

      // Set a non-default rowLimit (15) via PATCH /api/prefs and reload so the run truncates at 15.
      const patchOk = await page.evaluate(async () => {
        const res = await fetch("/api/prefs", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ rowLimit: 15 }),
        });
        return res.ok;
      });
      expect(patchOk).toBe(true);
      await page.reload({ waitUntil: "networkidle" });

      await page.getByTestId("tree-row-query.dsnb").click();
      const cell = page.getByTestId("notebook-cell").first();
      await cell.getByTestId("cell-run-button").click();
      await expect(cell.getByTestId("truncation-notice")).toContainText(
        "Showing first 15 rows",
      );

      // Open inspector via top-bar toggle and verify dynamic `"of first 15 rows"` label.
      await page.getByTestId("toggle-right-pane").click();
      await expect(page.getByTestId("inspector-result-profile")).toBeVisible();
      await expect(page.getByTestId("profiler-row-summary")).toContainText(
        "of first 15 rows",
      );
      await expect(page.getByTestId("profiler-meta")).toContainText(
        "truncated",
      );
      await expect(page.getByTestId("profiler-footer")).toContainText(
        "Computed over first 15 rows (truncated)",
      );

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("opens Source Schema for workspace files and attached tables, inserts subfolder-relative paths, runs Preview & Describe, and handles errors", async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const instance = await startDsUi({
      rootName: "inspector-schema-e2e",
      files: {
        "data/sales.csv": SALES_CSV,
        "data/corrupt.json": "{not valid json\n",
        "notebooks/explore.dsnb": "```ds\n\n```\n",
      },
      tables: {
        live_sales: "data/sales.csv",
        let: "data/sales.csv",
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);
      await expect(page.getByTestId("workspace-shell")).toBeVisible();
      await expect(page.getByTestId("right-pane")).toBeHidden();

      // Open subfolder notebook `notebooks/explore.dsnb`.
      await page.getByTestId("tree-row-notebooks").click();
      await page.getByTestId("tree-row-notebooks/explore.dsnb").click();
      await expect(page.getByTestId("notebook-cell")).toHaveCount(1);

      // Single-click `data/sales.csv` in left tree -> opens Source Schema automatically.
      await page.getByTestId("tree-row-data").click();
      await page.getByTestId("tree-row-data/sales.csv").click();

      const rightPane = page.getByTestId("right-pane");
      await expect(rightPane).toBeVisible();
      await expect(rightPane).toHaveAttribute("data-inspector-mode", "source");
      await expect(page.getByTestId("inspector-source-schema")).toBeVisible();
      await expect(page.getByTestId("schema-source-path")).toHaveText(
        "data/sales.csv",
      );
      await expect(page.getByTestId("schema-source-meta")).toContainText("CSV");
      await expect(page.getByTestId("schema-source-meta")).toContainText(
        "6 columns",
      );
      await expect(page.getByTestId("schema-col-order_id")).toContainText(
        "string",
      );
      await expect(page.getByTestId("schema-col-amount")).toContainText("real");
      await expect(page.getByTestId("schema-col-created_at")).toContainText(
        "datetime",
      );

      // Clicking a schema column copies its name to the clipboard.
      await page.getByTestId("schema-col-order_id").click();
      await expect(page.getByTestId("schema-col-order_id")).toContainText(
        "Copied",
      );
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
        "order_id",
      );

      // Searchable schema column list.
      await page.getByTestId("schema-filter-input").fill("amount");
      await expect(page.locator('[data-testid^="schema-col-"]')).toHaveCount(1);
      await page.getByRole("button", { name: "Clear schema filter" }).click();
      await expect(page.locator('[data-testid^="schema-col-"]')).toHaveCount(6);

      // Switch back to `notebooks/explore.dsnb` (Source Schema stays open for `data/sales.csv`).
      await page
        .locator('[data-testid="open-tab"][data-tab-path="notebooks/explore.dsnb"]')
        .click();
      await expect(page.getByTestId("inspector-source-schema")).toBeVisible();

      // Subfolder-relative `Insert from '../data/sales.csv'` inserts into the active cell.
      const insertBtn = page.getByTestId("schema-insert-button");
      await expect(insertBtn).toContainText("from '../data/sales.csv'");
      await insertBtn.click();
      await expect(
        page.getByTestId("notebook-cell").first().locator(".cm-content"),
      ).toContainText("from '../data/sales.csv'");

      // `New preview cell` creates a new cell with `| take 100` and runs it immediately.
      await expect(page.getByTestId("schema-preview-button")).toContainText(
        "New preview cell",
      );
      await page.getByTestId("schema-preview-button").click();
      await expect(page.getByTestId("notebook-cell")).toHaveCount(2);
      const previewCell = page.getByTestId("notebook-cell").nth(1);
      await expect(previewCell.locator(".cm-content")).toContainText(
        "from '../data/sales.csv' | take 100",
      );
      await expect(previewCell.getByTestId("arrow-results-grid")).toBeVisible();
      // Inspector automatically switches to Result Profile for the newly run cell,
      // and exposes the contextual switch back to Source Schema.
      await expect(page.getByTestId("inspector-result-profile")).toBeVisible();
      await page.getByTestId("inspector-switch-schema").click();
      await expect(page.getByTestId("inspector-source-schema")).toBeVisible();

      // M6: Clicking Insert while on Source Schema keeps Source Schema open
      // even though the focused preview cell already has results.
      await insertBtn.click();
      await expect(page.getByTestId("inspector-source-schema")).toBeVisible();

      // `Describe` creates a new cell running `from '../data/sales.csv' | describe`.
      await page.getByTestId("schema-describe-button").click();
      await expect(page.getByTestId("notebook-cell")).toHaveCount(3);
      const describeCell = page.getByTestId("notebook-cell").nth(2);
      await expect(describeCell.locator(".cm-content")).toContainText(
        "from '../data/sales.csv' | describe",
      );
      await expect(
        describeCell.getByTestId("arrow-results-grid"),
      ).toBeVisible();
      await expect(
        describeCell.getByTestId("grid-col-header-column_name"),
      ).toBeVisible();
      await expect(
        describeCell.getByTestId("grid-col-header-null_percentage"),
      ).toBeVisible();
      await expect(
        describeCell.getByTestId("grid-col-header-approx_unique"),
      ).toBeVisible();

      // Single-clicking an attached `--table` host table shows its schema and runs Describe.
      await page.getByTestId("attached-table-live_sales").click();
      await expect(page.getByTestId("inspector-source-schema")).toBeVisible();
      await expect(page.getByTestId("schema-source-path")).toHaveText(
        "live_sales",
      );
      await expect(page.getByTestId("schema-source-meta")).toContainText(
        "TABLE",
      );
      await expect(page.getByTestId("schema-insert-button")).toContainText(
        "from live_sales",
      );
      await page.getByTestId("schema-describe-button").click();
      await expect(page.getByTestId("notebook-cell")).toHaveCount(4);
      const tableDescribeCell = page.getByTestId("notebook-cell").nth(3);
      await expect(tableDescribeCell.locator(".cm-content")).toContainText(
        "from live_sales | describe",
      );
      await expect(
        tableDescribeCell.getByTestId("grid-col-header-column_name"),
      ).toBeVisible();

      // Reserved host table name (`--table let=...`) is bracket-quoted per LANGUAGE.md §1.1
      // and executes cleanly via Describe (`from ['let'] | describe`).
      await page.getByTestId("attached-table-let").click();
      await expect(page.getByTestId("inspector-source-schema")).toBeVisible();
      await expect(page.getByTestId("schema-insert-button")).toContainText(
        "from ['let']",
      );
      await page.getByTestId("schema-describe-button").click();
      await expect(page.getByTestId("notebook-cell")).toHaveCount(5);
      const reservedTableDescribeCell = page.getByTestId("notebook-cell").nth(4);
      await expect(
        reservedTableDescribeCell.locator(".cm-content"),
      ).toContainText("from ['let'] | describe");
      await expect(
        reservedTableDescribeCell.getByTestId("grid-col-header-column_name"),
      ).toBeVisible();

      // Corrupt file shows a designed error banner in Source Schema.
      await page.getByTestId("tree-row-data/corrupt.json").click();
      await expect(page.getByTestId("schema-error")).toBeVisible();
      await expect(page.getByTestId("schema-error")).toContainText(
        "Could not inspect schema.",
      );

      // Transient GET /api/schema failure shows the error banner and Retry recovers cleanly
      // without mutating disk (avoiding races with the live workspace file watcher).
      let failNextSchema = true;
      const isSalesSchemaGet = (req: { method(): string; url(): string }) => {
        if (req.method() !== "GET") {
          return false;
        }
        const url = new URL(req.url());
        return (
          url.pathname === "/api/schema" &&
          url.searchParams.get("source") === "data/sales.csv"
        );
      };
      await page.route("**/api/schema**", async (route) => {
        if (failNextSchema && isSalesSchemaGet(route.request())) {
          failNextSchema = false;
          await route.fulfill({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify({ error: "simulated schema failure" }),
          });
          return;
        }
        await route.continue();
      });
      try {
        await page.getByTestId("tree-row-data/sales.csv").click();
        await expect(page.getByTestId("schema-error")).toBeVisible();
        await expect(page.getByTestId("schema-error")).toContainText(
          "Could not inspect schema.",
        );
        await expect(page.getByTestId("schema-error")).toContainText(
          "simulated schema failure",
        );

        await Promise.all([
          page.waitForResponse(
            (res) => isSalesSchemaGet(res.request()) && res.status() === 200,
          ),
          page
            .getByTestId("schema-error")
            .getByRole("button", { name: "Retry" })
            .click(),
        ]);
        await expect(page.getByTestId("schema-error")).toBeHidden();
        await expect(page.getByTestId("schema-col-order_id")).toContainText(
          "string",
        );
      } finally {
        await page.unroute("**/api/schema**");
      }

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("handles .ds scripts with trailing comments, live Source Schema refresh, and Markdown Run-all guard", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "inspector-script-refresh-e2e",
      files: {
        "data/sales.csv": SALES_CSV,
        "queries/report.ds":
          "from '../data/sales.csv' | project order_id, amount | take 3\n// trailing note",
        "notebooks/markdown_first.dsnb": [
          "# Notes",
          "",
          "```ds",
          "from '../data/sales.csv' | take 2",
          "```",
          "",
        ].join("\n"),
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);
      await expect(page.getByTestId("workspace-shell")).toBeVisible();

      // Open a .ds script whose last line is a `//` line comment.
      await page.getByTestId("tree-row-queries").click();
      await page.getByTestId("tree-row-queries/report.ds").click();
      await expect(page.getByTestId("script-run-button")).toBeVisible();

      // Click `data/sales.csv` (opens temporary data tab + Source Schema), then return to
      // `queries/report.ds` -> Source Schema stays open with script-appropriate `Preview query` label.
      await page.getByTestId("tree-row-data").click();
      await page.getByTestId("tree-row-data/sales.csv").click();
      await expect(page.getByTestId("inspector-source-schema")).toBeVisible();
      await page
        .locator('[data-testid="open-tab"][data-tab-path="queries/report.ds"]')
        .click();
      await expect(page.getByTestId("inspector-source-schema")).toBeVisible();
      await expect(page.getByTestId("schema-preview-button")).toContainText(
        "Preview query",
      );

      // M4: Live refresh picks up a newly added column written to disk without closing Source Schema.
      const updatedSales = SALES_CSV.split("\n")
        .map((line, i) => {
          if (!line) return line;
          return i === 0 ? `${line},channel` : `${line},web`;
        })
        .join("\n");
      fs.writeFileSync(
        path.join(instance.workspaceDir, "data/sales.csv"),
        updatedSales,
        "utf8",
      );
      await expect(page.getByTestId("schema-col-channel")).toBeVisible({
        timeout: 10_000,
      });

      // M1: Clicking Describe appends `\n;\n\nfrom '../data/sales.csv' | describe`
      // without commenting out `;`, runs the appended statement cleanly, and profiles `script`.
      await page.getByTestId("schema-describe-button").click();
      await expect(
        page.getByTestId("inspector-header-title"),
      ).toContainText("Result profile");
      await expect(
        page.getByTestId("inspector-header-title"),
      ).toContainText("script");
      await expect(
        page.getByTestId("profiler-row-column_name"),
      ).toBeVisible();
      await expect(
        page.getByTestId("profiler-row-null_percentage"),
      ).toBeVisible();

      // M6: In a notebook with a Markdown cell focused, Run all keeps Source Schema open
      // rather than switching to the Markdown empty state.
      await page.getByTestId("tree-row-notebooks").click();
      await page.getByTestId("tree-row-notebooks/markdown_first.dsnb").click();
      await page.getByTestId("tree-row-data/sales.csv").click();
      await expect(page.getByTestId("inspector-source-schema")).toBeVisible();
      await page
        .locator(
          '[data-testid="open-tab"][data-tab-path="notebooks/markdown_first.dsnb"]',
        )
        .click();
      const cells = page.getByTestId("notebook-cell");
      await expect(cells).toHaveCount(2);
      await expect(page.getByTestId("inspector-source-schema")).toBeVisible();
      await cells.nth(0).click();
      await page.getByTestId("run-all-button").click();
      await expect(
        cells.nth(1).getByTestId("arrow-results-grid"),
      ).toBeVisible();
      await expect(page.getByTestId("inspector-source-schema")).toBeVisible();

      // L4/M6: With Markdown cell 0 still focused and DataScript cell 1 holding results,
      // clicking Insert jumps focus to cell 1 without switching away from Source Schema.
      await page.getByTestId("schema-insert-button").click();
      await expect(page.getByTestId("inspector-source-schema")).toBeVisible();

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  for (const theme of ["dark", "light"] as const) {
    test(`axe-core accessibility check on Contextual Inspector Result Profile and Source Schema (${theme} theme)`, async ({
      page,
    }) => {
      const instance = await startDsUi({
        rootName: `inspector-axe-${theme}`,
        files: {
          "data/sales.csv": SALES_CSV,
          "notebooks/analysis.dsnb": ANALYSIS_NOTEBOOK,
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

        await page.getByTestId("tree-row-data").click();
        await page.getByTestId("tree-row-notebooks").click();
        await page.getByTestId("tree-row-notebooks/analysis.dsnb").click();

        const cells = page.getByTestId("notebook-cell");
        await expect(cells).toHaveCount(4);
        await cells.nth(1).getByTestId("cell-run-button").click();
        await expect(cells.nth(1).getByTestId("arrow-results-grid")).toBeVisible();

        // Open Result Profile with expanded column details.
        await cells.nth(1).getByTestId("grid-col-null-amount").click();
        await expect(page.getByTestId("inspector-result-profile")).toBeVisible();
        await expect(page.getByTestId("profiler-detail-amount")).toBeVisible();
        await waitForAnimationsToSettle(page);

        const profileBuilder = new AxeBuilder({ page }).include(
          '[data-testid="right-pane"]',
        );
        if (theme === "light") {
          // Tracked in M4-41: light `--text-tertiary` on muted badge (4.46:1) and `--warning`
          // on selected profiler row (4.28:1).
          profileBuilder
            .exclude('[data-dim="true"]')
            .exclude('[data-selected="true"] .text-warning');
        }
        const profileAxe = await profileBuilder.analyze();
        expect(profileAxe.violations).toEqual([]);

        // Switch to Source Schema inspector.
        await page.getByTestId("tree-row-data/sales.csv").click();
        await expect(page.getByTestId("inspector-source-schema")).toBeVisible();
        await expect(page.getByTestId("schema-col-created_at")).toBeVisible();
        await waitForAnimationsToSettle(page);

        const schemaAxe = await new AxeBuilder({ page })
          .include('[data-testid="right-pane"]')
          .analyze();
        expect(schemaAxe.violations).toEqual([]);

        expect(await monitor.getViolations()).toEqual([]);
        expect(monitor.pageErrors).toEqual([]);
      } finally {
        await instance.stop();
      }
    });
  }
});

// ---------------------------------------------------------------------------
// Visual-regression baselines (M4-22 carry-over: dark & light at 1280px & 1440px)
// ---------------------------------------------------------------------------

test.describe("M4-04 Contextual Inspector visual baselines", () => {
  const captureDir = process.env.DS_CAPTURE_SCREENSHOTS;

  for (const theme of ["dark", "light"] as const) {
    for (const [width, height] of [
      [1280, 820],
      [1440, 900],
    ] as const) {
      test(`visual: Result Profile & Source Schema (${theme}, ${width}x${height})`, async ({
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
            "data/sales.csv": SALES_CSV,
            "notebooks/analysis.dsnb": ANALYSIS_NOTEBOOK,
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
          await page.getByTestId("tree-row-notebooks/analysis.dsnb").click();

          const cells = page.getByTestId("notebook-cell");
          await expect(cells).toHaveCount(4);

          // Run cell 2 (raw sales table) and open Result Profile with `amount` expanded.
          await cells.nth(1).getByTestId("cell-run-button").click();
          await expect(
            cells.nth(1).getByTestId("arrow-results-grid"),
          ).toBeVisible();

          await cells.nth(1).getByTestId("grid-col-null-amount").click();
          await expect(
            page.getByTestId("inspector-result-profile"),
          ).toBeVisible();
          await expect(page.getByTestId("profiler-detail-amount")).toBeVisible();

          await stabilizeTimings(page);
          await page.mouse.move(0, 0);

          if (captureDir) {
            fs.mkdirSync(captureDir, { recursive: true });
            await page.screenshot({
              path: path.join(
                captureDir,
                `inspector-profile-${theme}-${width}.png`,
              ),
              animations: "disabled",
            });
          }
          if (shouldAssertBaseline) {
            await expect(page).toHaveScreenshot(
              `inspector-profile-${theme}-${width}.png`,
            );
          }

          // Now click `data/sales.csv` to open Source Schema, close its temporary tab so
          // `analysis.dsnb` stays visible alongside Source Schema, and capture its baseline.
          await page.getByTestId("tree-row-data/sales.csv").click();
          await expect(
            page.getByTestId("inspector-source-schema"),
          ).toBeVisible();
          await expect(
            page.getByTestId("schema-col-created_at"),
          ).toBeVisible();
          await page.getByRole("button", { name: "Close sales.csv" }).click();
          await expect(
            page.getByTestId("inspector-source-schema"),
          ).toBeVisible();
          await page.mouse.move(0, 0);

          if (captureDir) {
            await page.screenshot({
              path: path.join(
                captureDir,
                `inspector-schema-${theme}-${width}.png`,
              ),
              animations: "disabled",
            });
          }
          if (shouldAssertBaseline) {
            await expect(page).toHaveScreenshot(
              `inspector-schema-${theme}-${width}.png`,
            );
          }
        } finally {
          await instance.stop();
        }
      });
    }
  }
});
