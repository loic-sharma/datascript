import fs from "node:fs";
import path from "node:path";
import {
  attachCspMonitor,
  expect,
  signIn,
  startDsUi,
  test,
} from "./harness.ts";

function makeCsv(rows: number): string {
  const lines = ["id,region,amount,note"];
  const regions = ["EMEA", "APAC", "AMER", "LATAM"];
  for (let i = 1; i <= rows; i += 1) {
    const region = regions[i % regions.length]!;
    const amount = ((i * 37) % 1000) + 0.25;
    const note = i % 5 === 0 ? "" : `order-${i}`;
    lines.push(`${i},${region},${amount},${note}`);
  }
  return `${lines.join("\n")}\n`;
}

test.describe("M4-14 streaming full-result export (real ds ui)", () => {
  test("streams uncapped CSV & NDJSON past row_limit without page unload, preserves Stale run-time snapshot, and renders POST diagnostics in footer", async ({
    page,
  }) => {
    const totalRows = 10_150;
    const expectedCsv = makeCsv(totalRows);
    const notebook = [
      "# Export full result demo",
      "",
      "```ds",
      "from 'orders.csv' | sort by id asc",
      "```",
      "",
    ].join("\n");

    const instance = await startDsUi({
      rootName: "export-demo",
      files: {
        "orders.csv": expectedCsv,
        "export.dsnb": notebook,
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);

      await page.getByTestId("tree-row-export.dsnb").click();
      const cells = page.getByTestId("notebook-cell");
      await expect(cells).toHaveCount(2);
      const queryCell = cells.nth(1);

      // Run query -> truncated at default 10,000 rows.
      await queryCell.getByTestId("cell-run-button").click();
      await expect(queryCell.getByTestId("truncation-notice")).toContainText(
        "Showing first 10,000 rows",
      );

      // Plant a sentinel on `window` to prove `<a download>` never unloads or reloads the SPA.
      await page.evaluate(() => {
        (window as unknown as Record<string, unknown>).__exportNoUnload =
          "alive";
      });

      // 1. Open Export full result menu -> lists strictly the server's `exportFormats` (csv, ndjson), NOT parquet.
      const exportBtn = queryCell.getByTestId("export-result-button");
      await expect(exportBtn).toBeVisible();
      await expect(exportBtn).toHaveText("Export");
      await expect(exportBtn).toHaveAttribute(
        "aria-label",
        "Export full result",
      );
      await exportBtn.click();

      const menu = page.getByTestId("export-result-menu");
      await expect(menu).toBeVisible();
      await expect(menu).toContainText("Export full result");
      await expect(menu.getByRole("menuitem")).toHaveCount(2);
      await expect(page.getByTestId("export-format-csv")).toBeVisible();
      await expect(page.getByTestId("export-format-ndjson")).toBeVisible();
      await expect(page.getByTestId("export-format-parquet")).toHaveCount(0);
      await expect(page.getByTestId("export-disk-note")).toContainText(
        "Re-reads source files from disk",
      );

      // 2. Download CSV -> receives all 10,150 uncapped rows matching row-for-row.
      const [csvDownload] = await Promise.all([
        page.waitForEvent("download"),
        page.getByTestId("export-format-csv").click(),
      ]);
      expect(csvDownload.suggestedFilename()).toBe("export.csv");
      const csvPath = await csvDownload.path();
      expect(csvPath).toBeTruthy();
      const csvActual = fs.readFileSync(csvPath!, "utf8");
      expect(csvActual).toBe(expectedCsv);

      // Page did not unload.
      expect(
        await page.evaluate(
          () =>
            (window as unknown as Record<string, unknown>).__exportNoUnload,
        ),
      ).toBe("alive");

      // 3. Download NDJSON -> receives all 10,150 JSON lines matching row-for-row.
      await exportBtn.click();
      const [ndjsonDownload] = await Promise.all([
        page.waitForEvent("download"),
        page.getByTestId("export-format-ndjson").click(),
      ]);
      expect(ndjsonDownload.suggestedFilename()).toBe("export.ndjson");
      const ndjsonPath = await ndjsonDownload.path();
      expect(ndjsonPath).toBeTruthy();
      const ndjsonLines = fs
        .readFileSync(ndjsonPath!, "utf8")
        .trimEnd()
        .split("\n");
      expect(ndjsonLines).toHaveLength(totalRows);
      expect(JSON.parse(ndjsonLines[0]!)).toEqual({
        id: 1,
        region: "APAC",
        amount: 37.25,
        note: "order-1",
      });
      expect(JSON.parse(ndjsonLines[totalRows - 1]!)).toEqual({
        id: totalRows,
        region: "AMER",
        amount: ((totalRows * 37) % 1000) + 0.25,
        note: null,
      });

      // 4. Edit the cell into Stale state (without re-running) -> Export MUST still export the
      //    immutable run-time snapshot (all 10,150 rows), NOT the edited `| take 1` query!
      const editor = queryCell.locator(".cm-content");
      await editor.click();
      await page.keyboard.press("End");
      await page.keyboard.type(" | take 1");
      await expect(queryCell.getByTestId("cell-stale-badge")).toBeVisible();

      await exportBtn.click();
      await expect(page.getByTestId("export-disk-note")).toContainText(
        "Exports this run's snapshot",
      );
      const [staleDownload] = await Promise.all([
        page.waitForEvent("download"),
        page.getByTestId("export-format-csv").click(),
      ]);
      const stalePath = await staleDownload.path();
      const staleCsv = fs.readFileSync(stalePath!, "utf8");
      expect(staleCsv).toBe(expectedCsv);

      // 5. Delete the source file on disk -> POST /api/export returns DS3001 diagnostic rendered
      //    in the cell footer without navigating away, and can be dismissed.
      fs.unlinkSync(path.join(instance.workspaceDir, "orders.csv"));
      await expect(page.getByTestId("tree-row-orders.csv")).toHaveCount(0, {
        timeout: 10_000,
      });
      await exportBtn.click();
      await expect(page.getByTestId("export-format-csv")).toBeVisible();
      await page.getByTestId("export-format-csv").click();

      const errorFooter = queryCell.getByTestId("export-error-footer");
      await expect(errorFooter).toBeVisible();
      await expect(errorFooter).toContainText("Export failed (CSV)");
      // DS3001 if the workspace watcher invalidated the schema cache first; DS3008 if execution
      // detected the deleted file against the cached schema.
      await expect(errorFooter).toContainText(/DS3001|DS3008/);
      await expect(errorFooter.getByTestId("diagnostic-card")).toHaveCount(1);

      await errorFooter.getByTestId("dismiss-export-error").click();
      await expect(errorFooter).toHaveCount(0);

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("surfaces mid-stream DS4003 export failure via WS exportFailed with download failure and dismissible DiagnosticCard", async ({
    page,
  }) => {
    // 20,000 rows: default row_limit is 10,000 and DataFusion processes 8,192-row batches.
    // Putting denom=0 at row 20,000 (in batch 3, past 2*8192 = 16,384) ensures:
    // - Cell Run (capped at 10,000 rows) succeeds cleanly and truncates before batch 3.
    // - Export CSV streams `200 OK` headers + initial rows, then hits DS4003 mid-stream on batch 3,
    //   aborting the HTTP download and broadcasting WS `exportFailed`.
    const lines = ["id,denom"];
    for (let i = 1; i <= 20_000; i += 1) {
      lines.push(`${i},${i === 20_000 ? 0 : 1}`);
    }
    const divZeroCsv = `${lines.join("\n")}\n`;
    const notebook = [
      "# Mid-stream export failure",
      "",
      "```ds",
      "from 'divzero.csv' | extend ratio = 100 / denom",
      "```",
      "",
    ].join("\n");

    const instance = await startDsUi({
      rootName: "export-midstream-fail",
      files: {
        "divzero.csv": divZeroCsv,
        "fail.dsnb": notebook,
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);

      await page.getByTestId("tree-row-fail.dsnb").click();
      const queryCell = page.getByTestId("notebook-cell").nth(1);

      // Run query -> succeeds truncated at 10,000 rows (never evaluates row 20,000).
      await queryCell.getByTestId("cell-run-button").click();
      await expect(queryCell.getByTestId("truncation-notice")).toContainText(
        "Showing first 10,000 rows",
      );

      // Trigger full CSV export -> POST /api/export returns 200 OK, GET /api/export/<ticket> starts
      // streaming with 200 OK, then aborts mid-stream with DS4003 delivered over WS `exportFailed`.
      await queryCell.getByTestId("export-result-button").click();
      const postExportPromise = page.waitForResponse(
        (resp) =>
          resp.request().method() === "POST" &&
          new URL(resp.url()).pathname === "/api/export",
      );
      const downloadPromise = page.waitForEvent("download");
      await page.getByTestId("export-format-csv").click();

      const [postExportResp, download] = await Promise.all([
        postExportPromise,
        downloadPromise,
      ]);
      expect(postExportResp.status()).toBe(200);
      expect(download.suggestedFilename()).toBe("fail.csv");

      // Aborted chunked HTTP stream causes the browser download to fail rather than complete.
      const downloadFailure = await download.failure();
      expect(downloadFailure).toBeTruthy();

      // Cell footer renders the DS4003 DiagnosticCard from WS `exportFailed` and dismisses cleanly.
      const errorFooter = queryCell.getByTestId("export-error-footer");
      await expect(errorFooter).toBeVisible();
      await expect(errorFooter).toContainText("Export failed (CSV)");
      const card = errorFooter.getByTestId("diagnostic-card");
      await expect(card).toHaveCount(1);
      await expect(card).toHaveAttribute("data-diagnostic-code", "DS4003");

      await errorFooter.getByTestId("dismiss-export-error").click();
      await expect(errorFooter).toHaveCount(0);

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("Export menu renders Parquet only when GET /api/info advertises it in capabilities.exportFormats", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "export-formats-demo",
      files: {
        "orders.csv": makeCsv(5),
        "formats.dsnb": "```ds\nfrom 'orders.csv'\n```\n",
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);

      // First verify default server does NOT show Parquet.
      await page.getByTestId("tree-row-formats.dsnb").click();
      const cell = page.getByTestId("notebook-cell").first();
      await cell.getByTestId("cell-run-button").click();
      await expect(cell.getByTestId("arrow-results-grid")).toBeVisible();

      await cell.getByTestId("export-result-button").click();
      await expect(page.getByTestId("export-format-csv")).toBeVisible();
      await expect(page.getByTestId("export-format-ndjson")).toBeVisible();
      await expect(page.getByTestId("export-format-parquet")).toHaveCount(0);
      await page.keyboard.press("Escape");

      // Intercept `/api/info` to advertise `parquet` and reload -> Parquet now appears!
      await page.route("**/api/info", async (route) => {
        const resp = await route.fetch();
        const json = (await resp.json()) as {
          capabilities: { exportFormats: string[] };
        };
        json.capabilities.exportFormats = ["csv", "ndjson", "parquet"];
        await route.fulfill({
          response: resp,
          contentType: "application/json",
          body: JSON.stringify(json),
        });
      });

      await page.reload();
      await expect(page.getByTestId("workspace-shell")).toBeVisible();
      await page.getByTestId("tree-row-formats.dsnb").click();
      const reloadedCell = page.getByTestId("notebook-cell").first();
      await reloadedCell.getByTestId("cell-run-button").click();
      await expect(
        reloadedCell.getByTestId("arrow-results-grid"),
      ).toBeVisible();

      await reloadedCell.getByTestId("export-result-button").click();
      const menu = page.getByTestId("export-result-menu");
      await expect(menu.getByRole("menuitem")).toHaveCount(3);
      await expect(page.getByTestId("export-format-csv")).toBeVisible();
      await expect(page.getByTestId("export-format-ndjson")).toBeVisible();
      await expect(page.getByTestId("export-format-parquet")).toBeVisible();
      await expect(page.getByTestId("export-format-parquet")).toContainText(
        "Parquet",
      );

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  // Visual regression baselines in both themes at 1280px and 1440px (M4-22 carry-over).
  const captureDir = process.env.DS_CAPTURE_SCREENSHOTS;
  const viewports = [
    { width: 1280, height: 800 },
    { width: 1440, height: 900 },
  ] as const;

  for (const theme of ["dark", "light"] as const) {
    for (const { width, height } of viewports) {
      test(`visual baseline: Export full result menu (${theme}, ${width}px)`, async ({
        page,
      }) => {
        const shouldAssertBaseline =
          process.platform === "linux" || process.env.DS_VISUAL_TESTS === "1";
        test.skip(
          !shouldAssertBaseline && !captureDir,
          "Canonical visual baselines target Linux (ubuntu-latest CI); set DS_VISUAL_TESTS=1 or DS_CAPTURE_SCREENSHOTS=<dir>",
        );

        const notebook = [
          "# Monthly Orders Export",
          "",
          "```ds",
          "from '../data/orders.csv' | sort by id asc",
          "```",
          "",
        ].join("\n");

        const instance = await startDsUi({
          rootName: "acme-analytics",
          files: {
            "data/orders.csv": makeCsv(150),
            "notebooks/export.dsnb": notebook,
          },
        });

        try {
          await page.setViewportSize({ width, height });
          await signIn(page, instance);
          await expect(page.getByTestId("workspace-shell")).toBeVisible();
          await page.evaluate(() => document.fonts.ready);

          // Set workspace row limit to 100 so 150 rows cleanly triggers truncation.
          await page.evaluate(async () => {
            await fetch("/api/prefs", {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ rowLimit: 100 }),
            });
          });
          await page.reload();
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
          await page.getByTestId("tree-row-notebooks/export.dsnb").click();

          const cells = page.getByTestId("notebook-cell");
          await expect(cells).toHaveCount(2);
          const queryCell = cells.nth(1);
          await queryCell.getByTestId("cell-run-button").click();
          await expect(
            queryCell.getByTestId("truncation-notice"),
          ).toContainText("Showing first 100 rows");

          // Stabilize timing strings for deterministic snapshots.
          await page.evaluate(() => {
            for (const el of Array.from(
              document.querySelectorAll('[data-testid="cell-status-line"]'),
            )) {
              for (const node of Array.from(el.querySelectorAll("*"))) {
                if (
                  node.childElementCount === 0 &&
                  node.textContent &&
                  (/\b\d+ms\b/.test(node.textContent) ||
                    /\b\d+\.\d+s\b/.test(node.textContent))
                ) {
                  node.textContent = node.textContent
                    .replace(/\b\d+ms\b/g, "12ms")
                    .replace(/\b\d+\.\d+s\b/g, "12ms");
                }
              }
            }
          });

          // Open the Export full result menu so both the button and dropdown are captured.
          await queryCell.getByTestId("export-result-button").click();
          await expect(page.getByTestId("export-result-menu")).toBeVisible();

          if (captureDir) {
            fs.mkdirSync(captureDir, { recursive: true });
            await page.screenshot({
              path: path.join(captureDir, `export-menu-${theme}-${width}.png`),
              animations: "disabled",
            });
          }
          if (shouldAssertBaseline) {
            await expect(page).toHaveScreenshot(
              `export-menu-${theme}-${width}.png`,
            );
          }
        } finally {
          await instance.stop();
        }
      });
    }
  }
});
