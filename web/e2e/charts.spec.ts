import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  attachCspMonitor,
  expect,
  signIn,
  startDsUi,
  test,
} from "./harness.ts";

const E2E_DIR = path.dirname(fileURLToPath(import.meta.url));
const TEST_DATA_DIR = path.resolve(E2E_DIR, "../../tests/data");

function copyCoreFixtures(workspaceDir: string): void {
  const dataDir = path.join(workspaceDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.copyFileSync(
    path.join(TEST_DATA_DIR, "orders.csv"),
    path.join(dataDir, "orders.csv"),
  );
  fs.copyFileSync(
    path.join(TEST_DATA_DIR, "customers.csv"),
    path.join(dataDir, "customers.csv"),
  );
}

function makeManySeriesCsv(rows: number): string {
  const lines = ["ts,series_key,amount"];
  const baseMs = Date.UTC(2024, 0, 1, 0, 0, 0);
  for (let i = 0; i < rows; i += 1) {
    const iso = new Date(baseMs + (i % 24) * 3_600_000).toISOString();
    lines.push(`${iso},s-${i},${(i % 100) + 1}`);
  }
  return `${lines.join("\n")}\n`;
}

const ALL_KINDS_QUERIES = [
  {
    kind: "timechart",
    query: [
      "from orders",
      "| join kind = inner customers on customer_id",
      "| where country in ('JP', 'DE', 'CZ')",
      "| summarize revenue = sum(amount) by month = start_of_month(timestamp), country",
      "| sort by month asc, country asc",
      "| render timechart with (title = 'Monthly revenue by country', xtitle = 'Month', ytitle = 'Revenue')",
    ].join("\n"),
  },
  {
    kind: "linechart",
    query: [
      "from orders",
      "| extend day_num = datetime_part('day', timestamp)",
      "| summarize revenue = sum(amount), avg_order = avg(amount) by day_num",
      "| sort by day_num asc",
      "| render linechart with (title = 'Revenue by day of month', xtitle = 'Day', ytitle = 'Amount')",
    ].join("\n"),
  },
  {
    kind: "areachart",
    query: [
      "from orders",
      "| join kind = inner customers on customer_id",
      "| where country in ('JP', 'DE', 'CZ')",
      "| summarize revenue = sum(amount) by month = start_of_month(timestamp), country",
      "| sort by month asc, country asc",
      "| render areachart with (title = 'Stacked monthly revenue', kind = stacked)",
    ].join("\n"),
  },
  {
    kind: "columnchart",
    query: [
      "from orders",
      "| join kind = inner customers on customer_id",
      "| where is_not_null(country)",
      "| summarize revenue = sum(amount), orders = count() by country",
      "| sort by revenue desc, country asc",
      "| render columnchart with (title = 'Revenue by country', xtitle = 'Country', ytitle = 'Amount')",
    ].join("\n"),
  },
  {
    kind: "barchart",
    query: [
      "from orders",
      "| join kind = inner customers on customer_id",
      "| where is_not_null(country)",
      "| summarize revenue = sum(amount) by name",
      "| sort by revenue desc, name asc",
      "| take 6",
      "| render barchart with (title = 'Top customers by revenue', xtitle = 'Customer', ytitle = 'Revenue')",
    ].join("\n"),
  },
  {
    kind: "piechart",
    query: [
      "from orders",
      "| join kind = inner customers on customer_id",
      "| where is_not_null(country)",
      "| summarize revenue = sum(amount) by country",
      "| sort by revenue desc, country asc",
      "| render piechart with (title = 'Revenue share by country')",
    ].join("\n"),
  },
  {
    kind: "scatterchart",
    query: [
      "from orders",
      "| join kind = inner customers on customer_id",
      "| where is_not_null(country)",
      "| summarize orders = count(), revenue = sum(amount) by name, country",
      "| sort by orders asc, name asc",
      "| render scatterchart with (title = 'Orders vs revenue', xcolumn = orders, ycolumns = revenue, series = country, xtitle = 'Orders', ytitle = 'Revenue')",
    ].join("\n"),
  },
  {
    kind: "card",
    query: [
      "from orders",
      "| summarize total_revenue = round(sum(amount), 2), order_count = count(), avg_order = round(avg(amount), 2)",
      "| render card with (title = 'Order summary')",
    ].join("\n"),
  },
  {
    kind: "table",
    query: [
      "from orders",
      "| join kind = inner customers on customer_id",
      "| where is_not_null(country)",
      "| summarize revenue = round(sum(amount), 2), orders = count() by country",
      "| sort by revenue desc, country asc",
      "| render table with (title = 'Revenue table')",
    ].join("\n"),
  },
] as const;

function buildAllKindsNotebook(): string {
  const sections = [
    "```ds",
    "let orders = from 'data/orders.csv';",
    "let customers = from 'data/customers.csv';",
    "```",
  ];
  for (const item of ALL_KINDS_QUERIES) {
    sections.push("", "```ds", item.query, "```");
  }
  return `${sections.join("\n")}\n`;
}

test.describe("M4-03 charts from RenderSpec (Apache ECharts, KPI card, exports, Visualize & degradation)", () => {
  test("renders all 9 render kinds, toggles Chart/Table, exports PNG & SVG, expands fullscreen, switches theme, and supports Visualize helper", async ({
    context,
    page,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);

    const plainTableNotebook = [
      buildAllKindsNotebook().trimEnd(),
      "",
      "```ds",
      "from orders | join kind = inner customers on customer_id | where is_not_null(country) | summarize revenue = sum(amount) by country | sort by revenue desc, country asc",
      "```",
      "",
    ].join("\n");

    const instance = await startDsUi({
      rootName: "charts-demo",
      files: {
        "charts.dsnb": plainTableNotebook,
      },
    });

    try {
      copyCoreFixtures(instance.workspaceDir);
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);

      await page.getByTestId("tree-row-charts.dsnb").click();
      const cells = page.getByTestId("notebook-cell");
      // 1 let cell + 9 render-kind cells + 1 plain table cell = 11 cells
      await expect(cells).toHaveCount(11);

      // Run all cells top to bottom.
      await page.getByTestId("run-all-button").click();

      // Verify all 7 ECharts kinds default to Chart view with a rendered <canvas>.
      const echartsKinds = [
        "timechart",
        "linechart",
        "areachart",
        "columnchart",
        "barchart",
        "piechart",
        "scatterchart",
      ] as const;

      for (let i = 0; i < echartsKinds.length; i += 1) {
        const cell = cells.nth(i + 1);
        const kind = echartsKinds[i]!;
        const container = cell.getByTestId("chart-canvas-container");
        await expect(container).toBeVisible();
        await expect(container).toHaveAttribute("data-render-kind", kind);
        await expect(container.locator("canvas")).toBeVisible();
        await expect(cell.getByTestId("view-toggle-chart")).toHaveAttribute(
          "aria-pressed",
          "true",
        );
      }

      // Verify `card` renders custom KPI tiles and click-to-copy copies the value.
      const cardCell = cells.nth(8);
      await expect(cardCell.getByTestId("kpi-card-view")).toBeVisible();
      await expect(cardCell.getByTestId("kpi-card-title")).toHaveText(
        "Order summary",
      );
      await expect(cardCell.getByTestId("kpi-card-tile")).toHaveCount(3);
      await cardCell
        .locator('[data-testid="kpi-card-tile"][data-column-name="order_count"]')
        .click();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("50");

      // Verify `table` stays in Table view with no Chart/Table toggle and shows inline render title.
      const tableCell = cells.nth(9);
      await expect(tableCell.getByTestId("arrow-results-grid")).toBeVisible();
      await expect(tableCell.getByTestId("result-view-toggle")).toHaveCount(0);
      await expect(tableCell.getByTestId("table-render-title")).toHaveText(
        "Revenue table",
      );

      // Chart <-> Table toggle on timechart cell + symmetric fullscreen expand from Table view too.
      const timeCell = cells.nth(1);
      await timeCell.getByTestId("view-toggle-table").click();
      await expect(timeCell.getByTestId("arrow-results-grid")).toBeVisible();
      await expect(timeCell.getByTestId("chart-canvas-container")).toHaveCount(0);
      await expect(timeCell.getByTestId("chart-expand-fullscreen")).toBeVisible();
      await timeCell.getByTestId("view-toggle-chart").click();
      await expect(timeCell.getByTestId("chart-canvas-container")).toBeVisible();

      // Plain wheel over inline chart must not hijack page scrolling; Ctrl+wheel zooms inline,
      // fullscreen preserves zoom (and allows bare-wheel zoom), and Reset zoom clears it.
      const scatterCell = cells.nth(7);
      const scatterCanvas = scatterCell
        .getByTestId("chart-canvas-container")
        .locator("canvas");
      await scatterCanvas.scrollIntoViewIfNeeded();
      const box = await scatterCanvas.boundingBox();
      expect(box).toBeTruthy();
      await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
      await page.mouse.wheel(0, -240);
      const resetZoomBtn = scatterCell.getByTestId("chart-reset-zoom");
      await expect(resetZoomBtn).toHaveCount(0);

      // Re-center in case plain wheel scrolled the canvas, then Ctrl+wheel to zoom inline.
      await scatterCanvas.scrollIntoViewIfNeeded();
      const zoomedBox = await scatterCanvas.boundingBox();
      expect(zoomedBox).toBeTruthy();
      await page.mouse.move(
        zoomedBox!.x + zoomedBox!.width / 2,
        zoomedBox!.y + zoomedBox!.height / 2,
      );
      await page.keyboard.down("Control");
      await page.mouse.wheel(0, -240);
      await page.keyboard.up("Control");
      await expect(resetZoomBtn).toBeVisible();

      // Expanding to fullscreen preserves the active zoom state; resetting in fullscreen persists back.
      await scatterCell.getByTestId("chart-expand-fullscreen").click();
      const scatterOverlay = page.getByTestId("chart-fullscreen-overlay");
      await expect(scatterOverlay).toBeVisible();
      await expect(scatterOverlay.getByTestId("chart-reset-zoom")).toBeVisible();
      await scatterOverlay.getByTestId("chart-reset-zoom").click();
      await expect(scatterOverlay.getByTestId("chart-reset-zoom")).toHaveCount(0);

      // Inside fullscreen, bare wheel zooms directly without Ctrl.
      const fsCanvas = scatterOverlay.locator("canvas");
      const fsBox = await fsCanvas.boundingBox();
      expect(fsBox).toBeTruthy();
      await page.mouse.move(fsBox!.x + fsBox!.width / 2, fsBox!.y + fsBox!.height / 2);
      await page.mouse.wheel(0, -240);
      await expect(scatterOverlay.getByTestId("chart-reset-zoom")).toBeVisible();

      // Closing fullscreen preserves zoom back to inline, where Reset zoom clears it.
      await page.keyboard.press("Escape");
      await expect(scatterOverlay).toBeHidden();
      await expect(resetZoomBtn).toBeVisible();
      await resetZoomBtn.click();
      await expect(resetZoomBtn).toHaveCount(0);

      // PNG export via Canvas renderer produces a valid PNG download.
      await timeCell.getByTestId("chart-export-button").click();
      const [pngDownload] = await Promise.all([
        page.waitForEvent("download"),
        page.getByTestId("chart-export-png").click(),
      ]);
      expect(pngDownload.suggestedFilename()).toBe(
        "monthly-revenue-by-country.png",
      );
      const pngPath = await pngDownload.path();
      expect(pngPath).toBeTruthy();
      const pngBytes = fs.readFileSync(pngPath!);
      expect(pngBytes.length).toBeGreaterThan(100);
      // PNG file signature: 89 50 4E 47
      expect([...pngBytes.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);

      // SVG export via off-screen SVGRenderer produces valid standalone SVG XML.
      await timeCell.getByTestId("chart-export-button").click();
      const [svgDownload] = await Promise.all([
        page.waitForEvent("download"),
        page.getByTestId("chart-export-svg").click(),
      ]);
      expect(svgDownload.suggestedFilename()).toBe(
        "monthly-revenue-by-country.svg",
      );
      const svgPath = await svgDownload.path();
      expect(svgPath).toBeTruthy();
      const svgText = fs.readFileSync(svgPath!, "utf8");
      expect(svgText).toContain("<svg");
      expect(svgText).toContain("</svg>");

      // Fullscreen expand supports Chart <-> Table toggle and Escape dismissal.
      await timeCell.getByTestId("chart-expand-fullscreen").click();
      const overlay = page.getByTestId("chart-fullscreen-overlay");
      await expect(overlay).toBeVisible();
      await expect(overlay.locator("canvas")).toBeVisible();
      await overlay.getByTestId("view-toggle-table").click();
      await expect(overlay.getByTestId("arrow-results-grid")).toBeVisible();
      await overlay.getByTestId("view-toggle-chart").click();
      await expect(overlay.locator("canvas")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(overlay).toBeHidden();

      // Theme toggle live-updates chart theme without reload.
      await expect(timeCell.getByTestId("chart-canvas-container")).toHaveAttribute(
        "data-chart-theme",
        "dark",
      );
      await page.getByTestId("theme-toggle-button").click();
      await expect(timeCell.getByTestId("chart-canvas-container")).toHaveAttribute(
        "data-chart-theme",
        "light",
      );
      await page.getByTestId("theme-toggle-button").click();
      await expect(timeCell.getByTestId("chart-canvas-container")).toHaveAttribute(
        "data-chart-theme",
        "dark",
      );

      // Plain table query stays in Table view and offers quiet Visualize (`| render`) helper.
      const plainCell = cells.nth(10);
      await expect(plainCell.getByTestId("arrow-results-grid")).toBeVisible();
      await expect(plainCell.getByTestId("result-view-toggle")).toHaveCount(0);
      await plainCell.getByTestId("visualize-button").click();
      await page.getByTestId("visualize-option-columnchart").click();

      await expect(plainCell.locator(".cm-content")).toContainText(
        "| render columnchart",
      );
      await expect(plainCell.getByTestId("chart-canvas-container")).toBeVisible();
      await expect(plainCell.getByTestId("chart-canvas-container")).toHaveAttribute(
        "data-render-kind",
        "columnchart",
      );

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("degrades immediately on 10,000 distinct series, empty data, and all-null values with one-click Table switch", async ({
    page,
  }) => {
    const notebook = [
      "```ds",
      "from 'many_series.csv' | render timechart",
      "```",
      "",
      "```ds",
      "from 'data/orders.csv' | where amount < 0 | summarize total = sum(amount) by customer_id | render columnchart",
      "```",
      "",
      "```ds",
      "from 'data/orders.csv' | extend v = real(null) | project customer_id, v | take 5 | render columnchart",
      "```",
      "",
    ].join("\n");

    const instance = await startDsUi({
      rootName: "degrade-demo",
      files: {
        "many_series.csv": makeManySeriesCsv(10_000),
        "degrade.dsnb": notebook,
      },
    });

    try {
      copyCoreFixtures(instance.workspaceDir);
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);

      await page.getByTestId("tree-row-degrade.dsnb").click();
      const cells = page.getByTestId("notebook-cell");
      await expect(cells).toHaveCount(3);

      // 1. 10,000 distinct series degrades immediately (no hang) with one-click Table switch.
      const manyCell = cells.nth(0);
      await manyCell.getByTestId("cell-run-button").click();
      const degraded = manyCell.getByTestId("chart-degraded-state");
      await expect(degraded).toBeVisible({ timeout: 10_000 });
      await expect(degraded).toHaveAttribute(
        "data-degrade-reason",
        "too-many-series",
      );
      await expect(degraded).toContainText("Too many series to chart.");

      // One-click switch to Table view opens virtualized grid.
      await manyCell.getByTestId("degraded-switch-to-table").click();
      await expect(manyCell.getByTestId("arrow-results-grid")).toBeVisible();
      await expect(manyCell.getByTestId("view-toggle-table")).toHaveAttribute(
        "aria-pressed",
        "true",
      );

      // 2. Empty result degrades cleanly.
      const emptyCell = cells.nth(1);
      await emptyCell.getByTestId("cell-run-button").click();
      await expect(emptyCell.getByTestId("chart-degraded-state")).toHaveAttribute(
        "data-degrade-reason",
        "empty",
      );
      await emptyCell.getByTestId("degraded-switch-to-table").click();
      await expect(emptyCell.getByTestId("arrow-results-grid")).toBeVisible();

      // 3. All-null series degrades cleanly.
      const nullCell = cells.nth(2);
      await nullCell.getByTestId("cell-run-button").click();
      await expect(nullCell.getByTestId("chart-degraded-state")).toHaveAttribute(
        "data-degrade-reason",
        "all-null",
      );
      await nullCell.getByTestId("degraded-switch-to-table").click();
      await expect(nullCell.getByTestId("arrow-results-grid")).toBeVisible();

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("supports multi-row card 'View all rows' and `.ds` script Visualize + chart rendering", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "script-charts-demo",
      files: {
        "multi_card.dsnb":
          "```ds\nfrom 'data/orders.csv' | take 5 | render card with (title = 'First order')\n```\n",
        "report.ds":
          "from 'data/orders.csv' | summarize revenue = sum(amount) by customer_id | sort by revenue desc | take 5\n",
      },
    });

    try {
      copyCoreFixtures(instance.workspaceDir);
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);

      // Multi-row card shows row 1 notice and "View all rows" switches to Table view.
      await page.getByTestId("tree-row-multi_card.dsnb").click();
      const cardCell = page.getByTestId("notebook-cell").first();
      await cardCell.getByTestId("cell-run-button").click();
      await expect(cardCell.getByTestId("kpi-card-row-note")).toContainText(
        "Showing row 1 of 5 rows",
      );
      await cardCell.getByTestId("kpi-card-view-all-rows").click();
      await expect(cardCell.getByTestId("arrow-results-grid")).toBeVisible();
      await expect(cardCell.getByTestId("view-toggle-table")).toHaveAttribute(
        "aria-pressed",
        "true",
      );

      // Plain `.ds` script runs in Table view and Visualize appends `| render columnchart` and re-runs as Chart.
      await page.getByTestId("tree-row-report.ds").click();
      await page.getByTestId("script-run-button").click();
      const scriptCard = page.getByTestId("script-editor-card");
      await expect(scriptCard.getByTestId("arrow-results-grid")).toBeVisible();
      await scriptCard.getByTestId("visualize-button").click();
      await page.getByTestId("visualize-option-columnchart").click();
      await expect(scriptCard.locator(".cm-content")).toContainText(
        "| render columnchart",
      );
      await expect(
        scriptCard.getByTestId("chart-canvas-container"),
      ).toHaveAttribute("data-render-kind", "columnchart");

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });
});

test.describe("M4-03 visual-regression baselines (dark & light themes for every render kind & workspace screens)", () => {
  const captureDir = process.env.DS_CAPTURE_SCREENSHOTS;

  const WORKSPACE_CHART_NOTEBOOK = [
    "# Monthly revenue analysis",
    "",
    "KPI headline metrics and monthly trend over `data/orders.csv` joined with `data/customers.csv`.",
    "",
    "```ds",
    "let orders = from '../data/orders.csv';",
    "let customers = from '../data/customers.csv';",
    "```",
    "",
    "```ds",
    "from orders",
    "| summarize total_revenue = round(sum(amount), 2), order_count = count(), avg_order = round(avg(amount), 2)",
    "| render card with (title = 'Order KPIs')",
    "```",
    "",
    "```ds",
    "from orders",
    "| join kind = inner customers on customer_id",
    "| where country in ('JP', 'DE', 'CZ')",
    "| summarize revenue = sum(amount) by month = start_of_month(timestamp), country",
    "| sort by month asc, country asc",
    "| render timechart with (title = 'Monthly revenue by country', xtitle = 'Month', ytitle = 'Revenue')",
    "```",
    "",
  ].join("\n");

  for (const theme of ["dark", "light"] as const) {
    for (const [width, height] of [
      [1280, 800],
      [1440, 900],
    ] as const) {
      test(`visual: charts workspace (${theme} @ ${width}x${height})`, async ({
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
            "notebooks/charts.dsnb": WORKSPACE_CHART_NOTEBOOK,
          },
        });

        try {
          copyCoreFixtures(instance.workspaceDir);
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
          await page.getByTestId("tree-row-notebooks/charts.dsnb").click();

          const cells = page.getByTestId("notebook-cell");
          await expect(cells).toHaveCount(4);
          await page.getByTestId("run-all-button").click();

          await expect(cells.nth(2).getByTestId("kpi-card-view")).toBeVisible();
          await expect(
            cells.nth(3).getByTestId("chart-canvas-container"),
          ).toBeVisible();
          await expect(cells.nth(3).locator("canvas")).toBeVisible();

          // Stabilize timing strings for deterministic snapshots.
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

          // Scroll canvas slightly so both KPI card and timechart are cleanly framed.
          await cells.nth(3).scrollIntoViewIfNeeded();
          await expect(cells.nth(3)).toBeInViewport();
          await page.evaluate(
            () =>
              new Promise<void>((resolve) =>
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => resolve()),
                ),
              ),
          );

          if (captureDir) {
            fs.mkdirSync(captureDir, { recursive: true });
            await page.screenshot({
              path: path.join(
                captureDir,
                `charts-workspace-${theme}-${width}.png`,
              ),
              animations: "disabled",
            });
          }
          if (shouldAssertBaseline) {
            await expect(page).toHaveScreenshot(
              `charts-workspace-${theme}-${width}.png`,
            );
          }
        } finally {
          await instance.stop();
        }
      });
    }

    test(`visual: all 9 render kinds (${theme})`, async ({ page }) => {
      const shouldAssertBaseline =
        process.platform === "linux" || process.env.DS_VISUAL_TESTS === "1";
      test.skip(
        !shouldAssertBaseline && !captureDir,
        "Canonical visual baselines target Linux (ubuntu-latest CI); set DS_VISUAL_TESTS=1 or DS_CAPTURE_SCREENSHOTS=<dir>",
      );

      const instance = await startDsUi({
        rootName: "render-kinds",
        files: {
          "all_kinds.dsnb": buildAllKindsNotebook(),
        },
      });

      try {
        copyCoreFixtures(instance.workspaceDir);
        await page.setViewportSize({ width: 1280, height: 900 });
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

        await page.getByTestId("tree-row-all_kinds.dsnb").click();
        const cells = page.getByTestId("notebook-cell");
        await expect(cells).toHaveCount(ALL_KINDS_QUERIES.length + 1);
        await page.getByTestId("run-all-button").click();

        // Wait for the last cell (`render table`) to finish so every cell above it is done too.
        await expect(
          cells
            .nth(ALL_KINDS_QUERIES.length)
            .getByTestId("arrow-results-grid"),
        ).toBeVisible({ timeout: 15_000 });

        for (let i = 0; i < ALL_KINDS_QUERIES.length; i += 1) {
          const { kind } = ALL_KINDS_QUERIES[i]!;
          const cell = cells.nth(i + 1);
          const resultsView = cell.getByTestId("cell-results-view");
          await resultsView.scrollIntoViewIfNeeded();
          await expect(resultsView).toBeVisible();
          await expect(resultsView).toBeInViewport();
          if (kind !== "card" && kind !== "table") {
            const canvas = resultsView.locator("canvas");
            await expect(canvas).toBeVisible();
            await expect
              .poll(() =>
                canvas.evaluate((el) => {
                  const rect = el.getBoundingClientRect();
                  return rect.width > 0 && rect.height > 0;
                }),
              )
              .toBe(true);
          }
          await page.evaluate(
            () =>
              new Promise<void>((resolve) =>
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => resolve()),
                ),
              ),
          );

          if (captureDir) {
            fs.mkdirSync(captureDir, { recursive: true });
            await resultsView.screenshot({
              path: path.join(captureDir, `charts-kind-${kind}-${theme}.png`),
              animations: "disabled",
            });
          }
          if (shouldAssertBaseline) {
            await expect(resultsView).toHaveScreenshot(
              `charts-kind-${kind}-${theme}.png`,
            );
          }
        }
      } finally {
        await instance.stop();
      }
    });
  }
});
