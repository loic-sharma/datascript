import fs from "node:fs";
import path from "node:path";
import {
  attachCspMonitor,
  expect,
  signIn,
  startDsUi,
  test,
} from "./harness.ts";

const SALES_CSV = [
  "order_id,region,currency,amount,created_at",
  "o-0001,EMEA,EUR,120.50,2024-01-05T10:00:00Z",
  "o-0002,EMEA,EUR,240.00,2024-01-12T11:30:00Z",
  "o-0003,NA,EUR,85.25,2024-01-19T14:15:00Z",
  "o-0004,NA,EUR,310.00,2024-02-02T09:00:00Z",
  "o-0005,APAC,EUR,45.00,2024-02-14T16:45:00Z",
  "o-0006,EMEA,EUR,195.75,2024-02-28T08:20:00Z",
].join("\n") + "\n";

const FILLER_PARAGRAPHS = Array.from(
  { length: 8 },
  (_, i) =>
    `Paragraph ${i + 1}: Quarterly analytics notes covering regional fulfillment, unit economics, and seasonal trends across European and North American cohorts.`,
).join("\n\n");

const LONG_NOTEBOOK = [
  "# Quarterly Revenue Analysis",
  "",
  "Executive summary of Q1–Q2 regional transactions.",
  "",
  FILLER_PARAGRAPHS,
  "",
  "```ds",
  "let threshold = 100;",
  'let currency = "EUR";',
  "let high_orders = from '../data/sales.csv'",
  "| where amount >= threshold",
  "| project order_id, region, amount;",
  "```",
  "",
  "## Regional Breakdown",
  "",
  FILLER_PARAGRAPHS,
  "",
  "```ds",
  "from high_orders",
  "| summarize total_revenue = sum(amount), orders = count() by region",
  '| render columnchart with (title = "Revenue by Region")',
  "```",
  "",
  "### Detailed Ledger",
  "",
  FILLER_PARAGRAPHS,
  "",
  "```ds",
  "from high_orders",
  "| sort by amount desc",
  "| take 10",
  "```",
  "",
].join("\n");

const SIMPLE_NOTEBOOK_A = "# Alpha\n\n```ds\nfrom '../data/sales.csv' | take 2\n```\n";
const SIMPLE_NOTEBOOK_B = "# Beta\n\n```ds\nfrom '../data/sales.csv' | take 3\n```\n";
const SIMPLE_NOTEBOOK_C = "# Gamma\n\n```ds\nfrom '../data/sales.csv' | take 4\n```\n";

const REPORT_SCRIPT = [
  "let min_amount = 100;",
  "let scoped_sales = from '../data/sales.csv' | where amount >= min_amount | project order_id, amount;",
  'from scoped_sales | render barchart with (title = "Script Sales")',
].join("\n");

test.describe("M4-17 Tab pinning, Outline & Scope", () => {
  test("pins and unpins tabs, keeps pinned tabs at the left, and preserves them across Close other / Close unpinned", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "tabs-pinning-e2e",
      files: {
        "data/sales.csv": SALES_CSV,
        "notebooks/alpha.dsnb": SIMPLE_NOTEBOOK_A,
        "notebooks/beta.dsnb": SIMPLE_NOTEBOOK_B,
        "notebooks/gamma.dsnb": SIMPLE_NOTEBOOK_C,
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);
      await expect(page.getByTestId("workspace-shell")).toBeVisible();

      // Open three notebooks.
      await page.getByTestId("tree-row-notebooks").click();
      await page.getByTestId("tree-row-notebooks/alpha.dsnb").click();
      await page.getByTestId("tree-row-notebooks/beta.dsnb").click();
      await page.getByTestId("tree-row-notebooks/gamma.dsnb").click();

      const openTabs = page.getByTestId("open-tab");
      await expect(openTabs).toHaveCount(3);

      const tabPaths = () =>
        openTabs.evaluateAll((els) =>
          els.map((el) => [
            el.getAttribute("data-tab-path"),
            el.getAttribute("data-pinned"),
          ]),
        );

      await expect.poll(tabPaths).toEqual([
        ["notebooks/alpha.dsnb", "false"],
        ["notebooks/beta.dsnb", "false"],
        ["notebooks/gamma.dsnb", "false"],
      ]);

      // Hovering an unpinned tab does not shift its width or its Close button's position.
      const gammaTab = page.locator(
        '[data-testid="open-tab"][data-tab-path="notebooks/gamma.dsnb"]',
      );
      const boxBeforeHover = await gammaTab.boundingBox();
      await gammaTab.hover();
      const boxAfterHover = await gammaTab.boundingBox();
      expect(boxAfterHover?.width).toBe(boxBeforeHover?.width);

      // Pin gamma.dsnb via its hover pin button -> moves to the far left (index 0) and hides direct Close X.
      await gammaTab.getByTestId("tab-pin-button").click();
      await expect.poll(tabPaths).toEqual([
        ["notebooks/gamma.dsnb", "true"],
        ["notebooks/alpha.dsnb", "false"],
        ["notebooks/beta.dsnb", "false"],
      ]);
      await expect(gammaTab.getByTestId("tab-close-button")).toHaveCount(0);

      // Opening and dismissing the tab context menu with Escape restores focus to the tab element.
      const betaTab = page.locator(
        '[data-testid="open-tab"][data-tab-path="notebooks/beta.dsnb"]',
      );
      await betaTab.click({ button: "right" });
      await expect(page.getByTestId("tab-menu-pin")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(betaTab).toBeFocused();

      // Pin beta.dsnb via right-click context menu -> moves immediately after gamma.dsnb (index 1).
      await betaTab.click({ button: "right" });
      await page.getByTestId("tab-menu-pin").click();
      await expect.poll(tabPaths).toEqual([
        ["notebooks/gamma.dsnb", "true"],
        ["notebooks/beta.dsnb", "true"],
        ["notebooks/alpha.dsnb", "false"],
      ]);

      // Add an extra clean Scratchpad tab, then run "Close other tabs" on alpha.dsnb.
      await page.getByTestId("new-scratchpad-button").click();
      await expect(openTabs).toHaveCount(4);

      const alphaTab = page.locator(
        '[data-testid="open-tab"][data-tab-path="notebooks/alpha.dsnb"]',
      );
      await alphaTab.click({ button: "right" });
      await page.getByTestId("tab-menu-close-others").click();

      // Pinned tabs (gamma & beta) survive alongside alpha; the clean Scratchpad closes.
      await expect.poll(tabPaths).toEqual([
        ["notebooks/gamma.dsnb", "true"],
        ["notebooks/beta.dsnb", "true"],
        ["notebooks/alpha.dsnb", "false"],
      ]);

      // Create a dirty Scratchpad and run "Close unpinned tabs" from the tab-bar menu:
      // clean unpinned alpha.dsnb closes, pinned tabs survive, and dirty Scratchpad is kept with a warning toast.
      await page.getByTestId("new-scratchpad-button").click();
      await page.getByTestId("notebook-cell").first().locator(".cm-content").click();
      await page.keyboard.type("from 'data/sales.csv'");
      await expect(openTabs).toHaveCount(4);

      await page.getByTestId("tab-bar-menu-button").click();
      await page.getByTestId("tab-bar-menu-close-unpinned").click();

      await expect.poll(tabPaths).toEqual([
        ["notebooks/gamma.dsnb", "true"],
        ["notebooks/beta.dsnb", "true"],
        ["", "false"],
      ]);
      await expect(
        page.getByText("Kept 1 tab with unsaved changes open."),
      ).toBeVisible();

      // Unpin gamma.dsnb via its pin button -> moves to start of unpinned group (right after beta.dsnb)
      // and restores its Close button.
      await gammaTab.getByTestId("tab-pin-button").click();
      await expect.poll(tabPaths).toEqual([
        ["notebooks/beta.dsnb", "true"],
        ["notebooks/gamma.dsnb", "false"],
        ["", "false"],
      ]);
      await gammaTab.click();
      await expect(gammaTab.getByTestId("tab-close-button")).toBeVisible();

      // Right-click -> Close tab on the dirty Scratchpad opens ConfirmDiscardTabDialog (role="alertdialog")
      // and keeps keyboard focus inside the dialog rather than stealing it back to the tab.
      const scratchTab = page
        .locator('[data-testid="open-tab"][data-tab-path=""]')
        .first();
      await scratchTab.click({ button: "right" });
      await page.getByTestId("tab-menu-close").click();
      const discardDialog = page.getByTestId("confirm-discard-dialog");
      await expect(discardDialog).toBeVisible();
      await expect(discardDialog).toHaveAttribute("role", "alertdialog");
      await expect(page.getByTestId("confirm-discard-cancel")).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(discardDialog).toBeHidden();

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("navigates headings and DataScript cells via Outline, and inspects & jumps to let definitions via Scope", async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const instance = await startDsUi({
      rootName: "outline-scope-e2e",
      files: {
        "data/sales.csv": SALES_CSV,
        "notebooks/quarterly.dsnb": LONG_NOTEBOOK,
        "queries/report.ds": REPORT_SCRIPT,
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);
      await expect(page.getByTestId("workspace-shell")).toBeVisible();

      // Open the long notebook.
      await page.getByTestId("tree-row-notebooks").click();
      await page.getByTestId("tree-row-notebooks/quarterly.dsnb").click();
      const cells = page.getByTestId("notebook-cell");
      await expect(cells).toHaveCount(6);

      // Open the right-hand inspector and switch to Outline.
      await page.getByTestId("toggle-right-pane").click();
      const rightPane = page.getByTestId("right-pane");
      await expect(rightPane).toBeVisible();
      await page.getByTestId("inspector-tab-outline").click();
      await expect(rightPane).toHaveAttribute("data-inspector-tab", "outline");

      const outlineItems = page.getByTestId("outline-item");
      await expect(outlineItems).toHaveCount(6);
      await expect(outlineItems.nth(0)).toContainText(
        "Quarterly Revenue Analysis",
      );
      await expect(outlineItems.nth(1)).toContainText(
        "let threshold, currency, high_orders",
      );
      await expect(outlineItems.nth(2)).toContainText("Regional Breakdown");
      await expect(outlineItems.nth(3)).toContainText("Revenue by Region");
      await expect(outlineItems.nth(4)).toContainText("Detailed Ledger");
      await expect(outlineItems.nth(5)).toContainText("from high_orders");

      const getCanvasScrollTop = () =>
        page.evaluate(() => {
          const panel = document.querySelector('main [role="tabpanel"]');
          return panel ? panel.scrollTop : 0;
        });

      // Jump to the bottom heading ("Detailed Ledger") -> scrolls canvas down, keeps Markdown rendered,
      // and stays on the Outline tab.
      expect(await getCanvasScrollTop()).toBe(0);
      await outlineItems.nth(4).click();
      await expect.poll(getCanvasScrollTop).toBeGreaterThan(200);
      await expect(cells.nth(4)).toHaveAttribute("data-cell-editing", "false");
      await expect(rightPane).toHaveAttribute("data-inspector-tab", "outline");

      // Jump to the last DataScript cell ("from high_orders") -> focuses cell 6 and stays on Outline.
      await outlineItems.nth(5).click();
      await expect(outlineItems.nth(5)).toHaveAttribute("data-selected", "true");
      await expect(rightPane).toHaveAttribute("data-inspector-tab", "outline");

      // Jump back up to the top heading ("Quarterly Revenue Analysis") -> scrolls canvas back near top.
      await outlineItems.nth(0).click();
      await expect.poll(getCanvasScrollTop).toBeLessThan(80);

      // Filter Outline narrows items cleanly and clears.
      await page.getByTestId("outline-filter-input").fill("Revenue by Region");
      await expect(outlineItems).toHaveCount(1);
      await expect(outlineItems.first()).toContainText("Revenue by Region");
      await page.getByRole("button", { name: "Clear outline filter" }).click();
      await expect(outlineItems).toHaveCount(6);

      // Focus cell 6 (downstream query cell) and switch to Scope tab.
      await outlineItems.nth(5).click();
      await page.getByTestId("inspector-tab-scope").click();
      await expect(rightPane).toHaveAttribute("data-inspector-tab", "scope");

      // Tabular let `high_orders` shows inferred columns & types and defining cell link `cell 2`.
      const highOrdersCard = page.getByTestId("scope-let-high_orders");
      await expect(highOrdersCard).toBeVisible();
      await expect(highOrdersCard).toContainText("3 cols");
      await expect(page.getByTestId("scope-col-high_orders-order_id")).toContainText(
        "string",
      );
      await expect(page.getByTestId("scope-col-high_orders-region")).toContainText(
        "string",
      );
      await expect(page.getByTestId("scope-col-high_orders-amount")).toContainText(
        "real",
      );
      await expect(page.getByTestId("scope-let-jump-high_orders")).toContainText(
        "cell 2",
      );

      // Scalar lets `threshold` and `currency` show types, constant values, and defining cell link `cell 2`.
      await expect(page.getByTestId("scope-let-threshold")).toContainText("long");
      await expect(page.getByTestId("scope-let-value-threshold")).toHaveText("100");
      await expect(page.getByTestId("scope-let-currency")).toContainText("string");
      await expect(page.getByTestId("scope-let-value-currency")).toHaveText('"EUR"');
      await expect(page.getByTestId("scope-footer")).toContainText(
        "Visible in cell 6",
      );
      await expect(page.getByTestId("scope-footer")).toContainText("3 bindings");

      // Click a tabular let column to copy its name.
      await page.getByTestId("scope-col-high_orders-amount").click();
      await expect(page.getByTestId("scope-col-high_orders-amount")).toContainText(
        "Copied",
      );
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
        "amount",
      );

      // Collapse and re-expand tabular let columns.
      await page.getByTestId("scope-table-toggle-high_orders").click();
      await expect(page.getByTestId("scope-table-columns-high_orders")).toHaveCount(0);
      await page.getByTestId("scope-table-toggle-high_orders").click();
      await expect(page.getByTestId("scope-table-columns-high_orders")).toBeVisible();

      // Click the defining cell link on `high_orders` -> jumps to cell 2, scrolls up, keeps Scope open,
      // and updates the context label to `cell 2` (`this cell`).
      const scrollBeforeJump = await getCanvasScrollTop();
      expect(scrollBeforeJump).toBeGreaterThan(200);
      await page.getByTestId("scope-let-jump-high_orders").click();

      await expect(rightPane).toHaveAttribute("data-inspector-tab", "scope");
      await expect(page.getByTestId("scope-footer")).toContainText(
        "Visible in cell 2",
      );
      await expect(page.getByTestId("scope-let-jump-high_orders")).toContainText(
        "this cell",
      );
      await expect.poll(getCanvasScrollTop).toBeLessThan(scrollBeforeJump);

      // Clicking a Markdown cell shows the designed Markdown empty state in Scope.
      await cells.nth(0).click();
      await expect(page.getByTestId("inspector-scope")).toContainText(
        "Markdown cell",
      );

      // Open a .ds script and verify Outline + Scope both work on scripts.
      await page.getByTestId("tree-row-queries").click();
      await page.getByTestId("tree-row-queries/report.ds").click();
      await expect(page.getByTestId("scope-let-scoped_sales")).toBeVisible();
      await expect(page.getByTestId("scope-let-min_amount")).toContainText("long");
      await expect(page.getByTestId("scope-let-value-min_amount")).toHaveText("100");
      await expect(page.getByTestId("scope-footer")).toContainText(
        "Visible in script",
      );

      await page.getByTestId("inspector-tab-outline").click();
      await expect(page.getByTestId("outline-item")).toHaveCount(3);
      await expect(page.getByTestId("outline-item").nth(0)).toContainText(
        "let min_amount",
      );
      await expect(page.getByTestId("outline-item").nth(2)).toContainText(
        "Script Sales",
      );

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// Visual-regression baselines (M4-22 carry-over: dark & light at 1280px & 1440px)
// ---------------------------------------------------------------------------

test.describe("M4-17 Tab pinning, Outline & Scope visual baselines", () => {
  const captureDir = process.env.DS_CAPTURE_SCREENSHOTS;

  for (const theme of ["dark", "light"] as const) {
    for (const [width, height] of [
      [1280, 820],
      [1440, 900],
    ] as const) {
      test(`visual: Pinned tabs, Outline & Scope (${theme}, ${width}x${height})`, async ({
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
            "notebooks/quarterly.dsnb": LONG_NOTEBOOK,
            "notebooks/alpha.dsnb": SIMPLE_NOTEBOOK_A,
            "queries/report.ds": REPORT_SCRIPT,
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
          await page.getByTestId("tree-row-queries").click();
          await page.getByTestId("tree-row-notebooks/alpha.dsnb").click();
          await page.getByTestId("tree-row-queries/report.ds").click();
          await page.getByTestId("tree-row-notebooks/quarterly.dsnb").click();

          // Pin quarterly.dsnb and alpha.dsnb to show pinned vs unpinned separation at the left.
          const quarterlyTab = page.locator(
            '[data-testid="open-tab"][data-tab-path="notebooks/quarterly.dsnb"]',
          );
          await quarterlyTab.hover();
          await quarterlyTab.getByTestId("tab-pin-button").click();

          const alphaTab = page.locator(
            '[data-testid="open-tab"][data-tab-path="notebooks/alpha.dsnb"]',
          );
          await alphaTab.hover();
          await alphaTab.getByTestId("tab-pin-button").click();
          await quarterlyTab.click();

          // Open right pane on Outline tab with cell 2 focused.
          await page.getByTestId("toggle-right-pane").click();
          await page.getByTestId("inspector-tab-outline").click();
          await expect(page.getByTestId("outline-item")).toHaveCount(6);
          await page.getByTestId("outline-item").nth(1).click();
          await page.mouse.move(0, 0);

          if (captureDir) {
            fs.mkdirSync(captureDir, { recursive: true });
            await page.screenshot({
              path: path.join(captureDir, `tabs-outline-${theme}-${width}.png`),
              animations: "disabled",
            });
          }
          if (shouldAssertBaseline) {
            await expect(page).toHaveScreenshot(
              `tabs-outline-${theme}-${width}.png`,
            );
          }

          // Switch to Scope tab on downstream cell 6 (showing both tabular & scalar lets).
          await page.getByTestId("outline-item").nth(5).click();
          await page.getByTestId("inspector-tab-scope").click();
          await expect(
            page.getByTestId("scope-let-high_orders"),
          ).toBeVisible();
          await expect(
            page.getByTestId("scope-let-value-threshold"),
          ).toHaveText("100");
          await page.mouse.move(0, 0);

          if (captureDir) {
            fs.mkdirSync(captureDir, { recursive: true });
            await page.screenshot({
              path: path.join(captureDir, `tabs-scope-${theme}-${width}.png`),
              animations: "disabled",
            });
          }
          if (shouldAssertBaseline) {
            await expect(page).toHaveScreenshot(
              `tabs-scope-${theme}-${width}.png`,
            );
          }
        } finally {
          await instance.stop();
        }
      });
    }
  }
});
