import fs from "node:fs";
import path from "node:path";
import {
  attachCspMonitor,
  expect,
  signIn,
  startDsUi,
  test,
} from "./harness.ts";

function makeRepeatedText(targetBytes: number, line: string): string {
  return line.repeat(Math.ceil(targetBytes / line.length)).slice(0, targetBytes);
}

function makeLargeMarkdown(targetBytes: number): string {
  const section = [
    "## Quarterly Metrics Overview",
    "",
    "This document summarizes **revenue** and `order_id` totals across EMEA and APAC.",
    "",
    "| Region | Orders | Revenue |",
    "| --- | ---: | ---: |",
    "| EMEA | 120 | 1450.5 |",
    "| APAC | 95 | 980.0 |",
    "",
  ].join("\n");
  return section
    .repeat(Math.ceil(targetBytes / section.length))
    .slice(0, targetBytes);
}

function writeLargeCsv(filePath: string, targetBytes: number): void {
  const fd = fs.openSync(filePath, "w");
  try {
    fs.writeSync(fd, "order_id,customer_id,region,amount,notes\n");
    const blockLines: string[] = [];
    for (let i = 0; i < 1000; i += 1) {
      blockLines.push(
        `${i},c-${String(i % 500).padStart(4, "0")},EMEA,${(i * 1.25).toFixed(2)},large_csv_payload_padding_0123456789abcdef0123456789abcdef`,
      );
    }
    const block = `${blockLines.join("\n")}\n`;
    let written = 41;
    while (written < targetBytes) {
      fs.writeSync(fd, block);
      written += block.length;
    }
  } finally {
    fs.closeSync(fd);
  }
}

test.describe("M4-29: Large file guard (text, Markdown, >16 MiB / 413, and data files)", () => {
  test("warns before fetching large text (>2 MiB), supports Cancel, Open read-only, and Open for editing", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "large-text-demo",
      files: {
        "small.txt": "hello world\n",
      },
    });

    try {
      // Write a ~2.2 MiB plain text file directly to the workspace directory.
      const bigLogPath = path.join(instance.workspaceDir, "big.log");
      fs.writeFileSync(
        bigLogPath,
        makeRepeatedText(
          Math.round(2.2 * 1024 * 1024),
          "2026-11-29T12:00:00Z INFO worker processed batch ok=true\n",
        ),
      );

      const monitor = await attachCspMonitor(page);
      const fileGets: string[] = [];
      const filePuts: string[] = [];
      page.on("request", (req) => {
        if (new URL(req.url()).pathname === "/api/file") {
          if (req.method() === "GET") {
            fileGets.push(req.url());
          } else if (req.method() === "PUT") {
            filePuts.push(req.url());
          }
        }
      });

      await signIn(page, instance);
      await expect(page.getByTestId("workspace-shell")).toBeVisible();

      // 1. Clicking `big.log` shows the in-tab warning BEFORE fetching `GET /api/file`, with no editor.
      await page.getByTestId("tree-row-big.log").click();
      const warningCard = page.getByTestId("large-file-warning");
      await expect(warningCard).toBeVisible();
      await expect(warningCard).toHaveAttribute("data-file-kind", "text");
      await expect(warningCard).toContainText("Large text file");
      await expect(warningCard).toContainText("big.log");
      await expect(warningCard).toContainText("> 2 MiB");
      await expect(page.getByTestId("cm-editor")).toHaveCount(0);
      await expect(page.getByTestId("text-editor-card")).toHaveCount(0);
      expect(fileGets).toEqual([]);

      // 2. Clicking Cancel closes the gated tab with zero fetches.
      await warningCard.getByTestId("large-file-cancel-button").click();
      await expect(page.getByTestId("large-file-warning")).toHaveCount(0);
      expect(fileGets).toEqual([]);

      // 3. Re-opening and choosing "Open read-only" fetches once and mounts read-only CodeMirror.
      await page.getByTestId("tree-row-big.log").click();
      await expect(warningCard).toBeVisible();
      await warningCard.getByTestId("large-file-open-readonly-button").click();

      const textCard = page.getByTestId("text-editor-card");
      await expect(textCard).toBeVisible();
      await expect(textCard).toHaveAttribute("data-readonly", "true");
      await expect(textCard.getByTestId("text-readonly-note")).toContainText(
        "Opened read-only to avoid auto-save slowdowns on large files.",
      );
      expect(fileGets).toHaveLength(1);
      expect(filePuts).toEqual([]);

      // 4. Close tab, reopen, choose "Open for editing" -> opens writable CodeMirror and saves edits.
      await page
        .locator(
          '[data-testid="open-tab"][data-tab-path="big.log"] [data-testid="tab-close-button"]',
        )
        .click();
      await page.getByTestId("tree-row-big.log").click();
      await expect(warningCard).toBeVisible();
      await warningCard.getByTestId("large-file-open-edit-button").click();

      await expect(textCard).toBeVisible();
      await expect(textCard).toHaveAttribute("data-readonly", "false");
      await textCard.locator(".cm-line").first().click();
      await page.keyboard.type("#edit ");
      await expect
        .poll(() => fs.readFileSync(bigLogPath, "utf8").includes("#edit "))
        .toBe(true);

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("warns before fetching large Markdown (>256 KiB), supports Open as plain text and Open rendered", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "large-md-demo",
      files: {},
    });

    try {
      fs.writeFileSync(
        path.join(instance.workspaceDir, "handbook.md"),
        makeLargeMarkdown(320 * 1024),
      );

      const monitor = await attachCspMonitor(page);
      const fileGets: string[] = [];
      page.on("request", (req) => {
        if (
          new URL(req.url()).pathname === "/api/file" &&
          req.method() === "GET"
        ) {
          fileGets.push(req.url());
        }
      });

      await signIn(page, instance);
      await expect(page.getByTestId("workspace-shell")).toBeVisible();

      // 1. Clicking `handbook.md` warns before fetching, with no rendered Markdown or editor.
      await page.getByTestId("tree-row-handbook.md").click();
      const warningCard = page.getByTestId("large-file-warning");
      await expect(warningCard).toBeVisible();
      await expect(warningCard).toHaveAttribute("data-file-kind", "markdown");
      await expect(warningCard).toContainText("Large Markdown file");
      await expect(warningCard).toContainText("> 256 KiB");
      await expect(page.getByTestId("markdown-file-card")).toHaveCount(0);
      await expect(page.getByTestId("cm-editor")).toHaveCount(0);
      expect(fileGets).toEqual([]);

      // 2. "Open as plain text" opens read-only CodeMirror without Markdown rendering.
      await warningCard.getByTestId("large-file-open-plaintext-button").click();
      const textCard = page.getByTestId("text-editor-card");
      await expect(textCard).toBeVisible();
      await expect(textCard).toHaveAttribute("data-readonly", "true");
      await expect(textCard.getByTestId("text-readonly-note")).toContainText(
        "Opened as read-only plain text to avoid Markdown rendering slowdowns.",
      );
      await expect(page.getByTestId("markdown-rendered")).toHaveCount(0);
      expect(fileGets).toHaveLength(1);

      // 3. Close, reopen, and click "Open rendered" -> renders Markdown normally.
      await page
        .locator(
          '[data-testid="open-tab"][data-tab-path="handbook.md"] [data-testid="tab-close-button"]',
        )
        .click();
      await page.getByTestId("tree-row-handbook.md").click();
      await expect(warningCard).toBeVisible();
      await warningCard.getByTestId("large-file-open-rendered-button").click();

      const mdCard = page.getByTestId("markdown-file-card");
      await expect(mdCard).toBeVisible();
      await expect(
        mdCard.getByTestId("markdown-rendered").locator("h2").first(),
      ).toHaveText("Quarterly Metrics Overview");

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("refuses files above MAX_EDITABLE_FILE_BYTES (16 MiB) both pre-fetch and on HTTP 413 with clear message, no editor, and working Check again", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "too-large-demo",
      files: {
        "growing.txt": "initially small\n",
      },
    });

    try {
      const giantPath = path.join(instance.workspaceDir, "giant.txt");
      const growingPath = path.join(instance.workspaceDir, "growing.txt");
      const overCapBytes = 16 * 1024 * 1024 + 512 * 1024;
      fs.writeFileSync(
        giantPath,
        makeRepeatedText(overCapBytes, "0123456789abcdef".repeat(4) + "\n"),
      );

      const monitor = await attachCspMonitor(page);
      const fileGetUrls: string[] = [];
      let saw413 = false;
      page.on("request", (req) => {
        if (
          new URL(req.url()).pathname === "/api/file" &&
          req.method() === "GET"
        ) {
          fileGetUrls.push(req.url());
        }
      });
      page.on("response", (res) => {
        if (
          new URL(res.url()).pathname === "/api/file" &&
          res.status() === 413
        ) {
          saw413 = true;
        }
      });

      await signIn(page, instance);
      await expect(page.getByTestId("workspace-shell")).toBeVisible();

      // 1. Pre-fetch guard: `giant.txt` (>16 MiB) shows clear oversized message, zero editor, zero GET /api/file.
      await page.getByTestId("tree-row-giant.txt").click();
      const tooLargeCard = page.getByTestId("large-file-too-large");
      await expect(tooLargeCard).toBeVisible();
      await expect(tooLargeCard).toContainText("File too large to open");
      await expect(tooLargeCard).toContainText("giant.txt");
      await expect(tooLargeCard).toContainText("16 MiB");
      await expect(page.getByTestId("cm-editor")).toHaveCount(0);
      await expect(page.getByTestId("text-editor-card")).toHaveCount(0);
      expect(fileGetUrls).toEqual([]);

      // Closing the oversized tab requires no discard prompt.
      await tooLargeCard.getByTestId("large-file-close-button").click();
      await expect(page.getByTestId("large-file-too-large")).toHaveCount(0);
      await expect(page.getByTestId("confirm-discard-dialog")).toHaveCount(0);

      // 2. Server 413 fallback: grow `growing.txt` past 16 MiB on disk after listing so `sizeBytes`
      // in the tree is stale, click it immediately, and verify HTTP 413 lands on `large-file-too-large`.
      // Intercept `/api/files` refresh so the tree keeps the stale 16-byte entry long enough to click.
      await page.route("**/api/files*", (route) => route.abort());
      fs.writeFileSync(
        growingPath,
        makeRepeatedText(overCapBytes, "abcdef0123456789".repeat(4) + "\n"),
      );
      await page.getByTestId("tree-row-growing.txt").click();

      await expect(tooLargeCard).toBeVisible();
      await expect(tooLargeCard).toContainText("File too large to open");
      await expect(tooLargeCard).toContainText("growing.txt");
      await expect(tooLargeCard).toContainText("16 MiB limit");
      // Must NOT show the stale 16 B size from before the file grew.
      await expect(tooLargeCard.getByTestId("large-file-meta")).not.toContainText(
        "16 B",
      );
      await expect(page.getByTestId("cm-editor")).toHaveCount(0);
      expect(saw413).toBe(true);

      // 3. Trim `growing.txt` back under 16 MiB and click "Check again" -> opens cleanly in editor.
      await page.unroute("**/api/files*");
      fs.writeFileSync(growingPath, "Now trimmed and readable.\n");
      await tooLargeCard.getByTestId("large-file-recheck-button").click();

      const textCard = page.getByTestId("text-editor-card");
      await expect(textCard).toBeVisible();
      await expect(textCard.locator(".cm-content")).toContainText(
        "Now trimmed and readable.",
      );

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("skips auto-run on large data files (>50 MiB), loads Source Schema, and supports Preview 100 rows", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "large-data-demo",
      files: {},
    });

    try {
      writeLargeCsv(
        path.join(instance.workspaceDir, "events_large.csv"),
        51 * 1024 * 1024,
      );

      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);
      await expect(page.getByTestId("workspace-shell")).toBeVisible();

      // 1. Clicking `events_large.csv` opens temporary data tab + Source Schema, skips auto-run,
      // and shows the warning banner with Preview 100 rows / Run query.
      await page.getByTestId("tree-row-events_large.csv").click();
      const dataCard = page.getByTestId("data-editor-card");
      await expect(dataCard).toBeVisible();

      const banner = page.getByTestId("large-data-warning-banner");
      await expect(banner).toBeVisible();
      await expect(banner).toContainText("Large data file");
      await expect(banner).toContainText("Auto-run was skipped");

      // Source Schema loads immediately in the right-hand inspector without running the query.
      await expect(page.getByTestId("inspector-source-schema")).toBeVisible();
      await expect(page.getByTestId("schema-col-order_id")).toBeVisible();
      await expect(dataCard.getByTestId("arrow-results-grid")).toHaveCount(0);
      await expect(dataCard.getByTestId("cell-status-line")).toHaveCount(0);

      // 2. Clicking "Preview 100 rows" rewrites the query with `| take 100`, dismisses banner, and runs.
      await banner.getByTestId("large-data-preview-button").click();
      await expect(page.getByTestId("large-data-warning-banner")).toHaveCount(
        0,
      );
      await expect(dataCard.locator(".cm-content")).toContainText(
        "from 'events_large.csv' | take 100",
      );
      await expect(dataCard.getByTestId("arrow-results-grid")).toBeVisible();
      await expect(dataCard.getByTestId("cell-status-line")).toContainText(
        "100 rows",
      );

      // 3. Reopening the large data tab and running via Command Palette ("Run Query") also
      // dismisses the warning banner and executes the query.
      await page
        .locator(
          '[data-testid="open-tab"][data-tab-path="events_large.csv"] [data-testid="tab-close-button"]',
        )
        .click();
      await page.getByTestId("tree-row-events_large.csv").click();
      await expect(page.getByTestId("large-data-warning-banner")).toBeVisible();

      await page.getByTestId("command-palette-button").click();
      await expect(page.getByTestId("command-palette-modal")).toBeVisible();
      await page.getByTestId("command-palette-input").fill("Run Query");
      const runQueryRow = page.getByTestId("command-palette-row").first();
      await expect(runQueryRow).toContainText("Run Query");
      await runQueryRow.click();
      await expect(page.getByTestId("large-data-warning-banner")).toHaveCount(
        0,
      );
      await expect(dataCard.getByTestId("arrow-results-grid")).toBeVisible();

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
      test(`visual: large-file warning, >16 MiB refusal, and large-data guard (${theme} @ ${width}x${height})`, async ({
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
            "notes.txt": "Small note\n",
          },
        });

        try {
          fs.writeFileSync(
            path.join(instance.workspaceDir, "server.log"),
            makeRepeatedText(
              3 * 1024 * 1024,
              "2026-11-29T12:00:00Z INFO request_ok latency_ms=4.2\n",
            ),
          );
          fs.writeFileSync(
            path.join(instance.workspaceDir, "archive_dump.txt"),
            makeRepeatedText(
              17 * 1024 * 1024,
              "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcde\n",
            ),
          );
          writeLargeCsv(
            path.join(instance.workspaceDir, "raw_events.csv"),
            51 * 1024 * 1024,
          );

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

          // 1. Large text file warning screen (>2 MiB)
          await page.getByTestId("tree-row-server.log").click();
          await expect(page.getByTestId("large-file-warning")).toBeVisible();
          await page.mouse.move(0, 0);

          if (captureDir) {
            fs.mkdirSync(captureDir, { recursive: true });
            await page.screenshot({
              path: path.join(
                captureDir,
                `large-file-warning-${theme}-${width}.png`,
              ),
              animations: "disabled",
            });
          }
          if (shouldAssertBaseline) {
            await expect(page).toHaveScreenshot(
              `large-file-warning-${theme}-${width}.png`,
            );
          }

          // 2. Oversized file (>16 MiB) screen with no editor
          await page.getByTestId("tree-row-archive_dump.txt").click();
          await expect(page.getByTestId("large-file-too-large")).toBeVisible();
          await page.mouse.move(0, 0);

          if (captureDir) {
            await page.screenshot({
              path: path.join(
                captureDir,
                `large-file-too-large-${theme}-${width}.png`,
              ),
              animations: "disabled",
            });
          }
          if (shouldAssertBaseline) {
            await expect(page).toHaveScreenshot(
              `large-file-too-large-${theme}-${width}.png`,
            );
          }

          // 3. Large data file (>50 MiB) skipped auto-run banner + Source Schema
          await page.getByTestId("tree-row-raw_events.csv").click();
          await expect(
            page.getByTestId("large-data-warning-banner"),
          ).toBeVisible();
          await expect(
            page.getByTestId("inspector-source-schema"),
          ).toBeVisible();
          await expect(page.getByTestId("schema-col-order_id")).toBeVisible();
          await page.mouse.move(0, 0);

          if (captureDir) {
            await page.screenshot({
              path: path.join(
                captureDir,
                `large-data-warning-${theme}-${width}.png`,
              ),
              animations: "disabled",
            });
          }
          if (shouldAssertBaseline) {
            await expect(page).toHaveScreenshot(
              `large-data-warning-${theme}-${width}.png`,
            );
          }
        } finally {
          await instance.stop();
        }
      });
    }
  }
});
