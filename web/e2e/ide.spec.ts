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
  "order_id,region,amount,created_at",
  "o-0001,EMEA,120.50,2024-01-05T10:00:00Z",
  "o-0002,NA,240.00,2024-01-12T11:30:00Z",
  "o-0003,APAC,85.25,2024-01-19T14:15:00Z",
].join("\n") + "\n";

const IDE_NOTEBOOK = [
  "```ds",
  "let sales = from '../data/sales.csv' | project order_id, region, amount;",
  "let cutoff = 100;",
  "```",
  "",
  "# Exploration",
  "",
  "Cross-cell IDE completion, hover, and signature help.",
  "",
  "```ds",
  "",
  "```",
  "",
].join("\n");

const REPORT_SCRIPT = [
  "from '../data/sales.csv'",
  "| where amount > 50",
  "| extend code = substring(order_id, 0, 2)",
].join("\n");

async function hoverTextInElement(
  page: import("@playwright/test").Page,
  container: import("@playwright/test").Locator,
  targetText: string,
): Promise<void> {
  const coords = await container.evaluate((root, needle) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const text = node.textContent ?? "";
      const idx = text.indexOf(needle);
      if (idx !== -1) {
        const range = document.createRange();
        range.setStart(node, idx);
        range.setEnd(node, idx + needle.length);
        const rect = range.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        }
      }
    }
    return null;
  }, targetText);

  expect(coords, `expected visible text "${targetText}" to hover`).not.toBeNull();
  await page.mouse.move(coords!.x, coords!.y);
}

test.describe("M4-33 CodeMirror IDE: completion, hover & signature help", () => {
  test("drives cross-cell completion, host tables, hover tooltips, and signature help in a .dsnb notebook", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "ide-notebook-e2e",
      files: {
        "data/sales.csv": SALES_CSV,
        "notebooks/explore.dsnb": IDE_NOTEBOOK,
      },
      tables: {
        live_orders: "data/sales.csv",
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);
      await expect(page.getByTestId("workspace-shell")).toBeVisible();

      // Open `notebooks/explore.dsnb` from the tree.
      await page.getByTestId("tree-row-notebooks").click();
      await page.getByTestId("tree-row-notebooks/explore.dsnb").click();

      const cells = page.getByTestId("notebook-cell");
      await expect(cells).toHaveCount(3);

      // Focus cell 2 (empty DataScript cell below cell 0's `let`s and cell 1's Markdown).
      const cell2Editor = cells.nth(2).locator(".cm-content");
      await cell2Editor.click();

      // Type `from ` -> completion popup must offer unreferenced upstream `let` (`sales`) AND host table (`live_orders`).
      await page.keyboard.type("from ");
      const completionList = page.locator(".cm-tooltip-autocomplete");
      await expect(completionList).toBeVisible();
      await expect(
        completionList.locator("li", { hasText: "sales" }),
      ).toBeVisible();
      await expect(
        completionList.locator("li", { hasText: "live_orders" }),
      ).toBeVisible();

      // Type `sal` and press Enter to accept `sales`.
      await page.keyboard.type("sal");
      await expect(
        completionList.locator("li[aria-selected]", { hasText: "sales" }),
      ).toBeVisible();
      await page.keyboard.press("Enter");
      await expect(cell2Editor).toContainText("from sales");

      // Continue typing ` | where am` -> column completion offers `amount` (`real`), accept via Tab.
      await page.keyboard.type(" | where am");
      await expect(completionList).toBeVisible();
      const amountOption = completionList.locator("li", { hasText: "amount" });
      await expect(amountOption).toBeVisible();
      await expect(amountOption).toContainText("real");
      await page.keyboard.press("Tab");
      await expect(cell2Editor).toContainText("from sales | where amount");

      // Continue typing ` > cut` -> upstream scalar `let` `cutoff` is offered and accepted.
      await page.keyboard.type(" > cut");
      await expect(
        completionList.locator("li[aria-selected]", { hasText: "cutoff" }),
      ).toBeVisible();
      await page.keyboard.press("Enter");
      await expect(cell2Editor).toContainText(
        "from sales | where amount > cutoff",
      );

      // Type ` | extend s = substring(order_id, ` -> signature help opens with `start: integer` active.
      await page.keyboard.type("\n| extend s = substring(order_id, ");
      const sigTooltip = page.getByTestId("cm-signature-help");
      await expect(sigTooltip).toBeVisible();
      await expect(page.getByTestId("cm-signature-active-param")).toHaveText(
        "start: integer",
      );

      // Typing `0, ` advances active parameter to `length: integer`.
      await page.keyboard.type("0, ");
      await expect(page.getByTestId("cm-signature-active-param")).toHaveText(
        "length: integer",
      );

      // Pressing Escape dismisses signature help without leaving the editor.
      await page.keyboard.press("Escape");
      await expect(sigTooltip).toBeHidden();
      await expect(cell2Editor).toBeFocused();

      // Finish the expression and hover over `amount` and `sales` to verify hover tooltips.
      await page.keyboard.type("2)");
      await hoverTextInElement(page, cell2Editor, "amount");
      const hoverTooltip = page.getByTestId("cm-hover-tooltip");
      await expect(hoverTooltip).toBeVisible();
      await expect(hoverTooltip).toContainText("amount: real");

      // Move away to dismiss, then hover over upstream `let` `sales`.
      await page.mouse.move(0, 0);
      await expect(hoverTooltip).toBeHidden();
      await hoverTextInElement(page, cell2Editor, "sales");
      await expect(hoverTooltip).toBeVisible();
      await expect(hoverTooltip).toContainText("let sales: table");
      await expect(hoverTooltip).toContainText("order_id");

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("drives completion, hover tooltips, and signature help in a .ds script and Scratchpad", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "ide-script-scratchpad-e2e",
      files: {
        "data/sales.csv": SALES_CSV,
        "queries/report.ds": REPORT_SCRIPT,
      },
      tables: {
        live_orders: "data/sales.csv",
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);
      await expect(page.getByTestId("workspace-shell")).toBeVisible();

      // --- 1. Scratchpad (opened by default) ---
      const scratchCell = page.getByTestId("notebook-cell").first();
      const scratchEditor = scratchCell.locator(".cm-content");
      await scratchEditor.click();

      // Host table completion + file completion in Scratchpad.
      await page.keyboard.type("from live_");
      const completionList = page.locator(".cm-tooltip-autocomplete");
      await expect(completionList).toBeVisible();
      await expect(
        completionList.locator("li[aria-selected]", { hasText: "live_orders" }),
      ).toBeVisible();
      await page.keyboard.press("Enter");
      await expect(scratchEditor).toContainText("from live_orders");

      // Signature help in Scratchpad (`round(amount, ` -> highlights `digits: integer`).
      await page.keyboard.type(" | extend r = round(amount, ");
      const sigTooltip = page.getByTestId("cm-signature-help");
      await expect(sigTooltip).toBeVisible();
      await expect(page.getByTestId("cm-signature-active-param")).toHaveText(
        "digits: integer",
      );
      await page.keyboard.type("1)");
      await expect(sigTooltip).toBeHidden();

      // Hover on host table `live_orders` in Scratchpad.
      await hoverTextInElement(page, scratchEditor, "live_orders");
      const hoverTooltip = page.getByTestId("cm-hover-tooltip");
      await expect(hoverTooltip).toBeVisible();
      await expect(hoverTooltip).toContainText("live_orders: table");
      await expect(hoverTooltip).toContainText("amount");
      await page.mouse.move(0, 0);

      // --- 2. Plain `.ds` script ---
      await page.getByTestId("tree-row-queries").click();
      await page.getByTestId("tree-row-queries/report.ds").click();

      const scriptCard = page.getByTestId("script-editor-card");
      const scriptEditor = scriptCard.locator(".cm-content");
      await expect(scriptEditor).toContainText("from '../data/sales.csv'");

      // Hover on `substring` in `.ds` script.
      await hoverTextInElement(page, scriptEditor, "substring");
      await expect(hoverTooltip).toBeVisible();
      await expect(hoverTooltip).toContainText("substring(");
      await page.mouse.move(0, 0);

      // Append a new pipeline stage in `.ds` script to trigger column completion + signature help.
      await scriptEditor.click();
      await page.keyboard.press("End");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("End");
      await page.keyboard.type("\n| where reg");
      await expect(completionList).toBeVisible();
      await expect(
        completionList.locator("li[aria-selected]", { hasText: "region" }),
      ).toBeVisible();
      await page.keyboard.press("Enter");
      await expect(scriptEditor).toContainText("| where region");

      await page.keyboard.type(" == 'EMEA'\n| extend n = strlen(");
      await expect(sigTooltip).toBeVisible();
      await expect(page.getByTestId("cm-signature-active-param")).toHaveText(
        "source: string",
      );

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

});

test.describe("M4-33 IDE visual baselines", () => {
  for (const theme of ["dark", "light"] as const) {
    test(`visual: completion, signature help & hover (${theme}, 1280x800)`, async ({
      page,
    }) => {
      const captureDir =
        process.env.DS_IDE_SCREENSHOT_DIR || process.env.DS_CAPTURE_SCREENSHOTS;
      const shouldAssertBaseline =
        process.platform === "linux" || process.env.DS_VISUAL_TESTS === "1";
      test.skip(
        !shouldAssertBaseline && !captureDir,
        "Canonical visual baselines target Linux (ubuntu-latest CI); set DS_VISUAL_TESTS=1 or DS_IDE_SCREENSHOT_DIR=<dir>",
      );

      await page.setViewportSize({ width: 1280, height: 800 });

      const visualNotebook = [
        "```ds",
        "let sales = from '../data/sales.csv' | project order_id, region, amount;",
        "let cutoff = 100;",
        "```",
        "",
        "## Exploration",
        "",
        "Cross-cell IDE completion, hover, and signature help.",
        "",
        "```ds",
        "from sales | where amount > cutoff | extend r = round(amount, 2)",
        "```",
        "",
      ].join("\n");

      const instance = await startDsUi({
        rootName: "ide-screenshots",
        files: {
          "data/sales.csv": SALES_CSV,
          "notebooks/explore.dsnb": visualNotebook,
        },
        tables: {
          live_orders: "data/sales.csv",
        },
      });

      try {
        const monitor = await attachCspMonitor(page);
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
        } else {
          await expect(page.locator("html")).toHaveAttribute(
            "data-theme",
            "dark",
          );
        }

        await page.getByTestId("tree-row-notebooks").click();
        await page.getByTestId("tree-row-notebooks/explore.dsnb").click();
        const openTab = page.getByTestId("open-tab").first();
        const cells = page.getByTestId("notebook-cell");
        const cell2Editor = cells.nth(2).locator(".cm-content");
        await expect(cell2Editor).toContainText("round(amount, 2)");

        const snap = async (filename: string) => {
          await expect(openTab).toHaveAttribute("data-save-status", "saved");
          if (captureDir) {
            fs.mkdirSync(captureDir, { recursive: true });
            await page.screenshot({
              path: path.join(captureDir, filename),
              animations: "disabled",
            });
          }
          if (shouldAssertBaseline) {
            await expect(page).toHaveScreenshot(filename);
          }
        };

        // 1. Completion popup on a valid query via Ctrl+Space right after `where `
        // (zero syntax errors, zero auto-save churn).
        await cell2Editor.click();
        await page.keyboard.press("Home");
        for (let i = 0; i < "from sales | where ".length; i++) {
          await page.keyboard.press("ArrowRight");
        }
        await page.keyboard.press("Control+Space");
        const completionList = page.locator(".cm-tooltip-autocomplete");
        await expect(completionList).toBeVisible();
        // Navigate down past the 3 columns + scalar `cutoff` onto a function so both multi-row
        // selection styling and the side documentation info panel are visible.
        await page.keyboard.press("ArrowDown");
        await page.keyboard.press("ArrowDown");
        await page.keyboard.press("ArrowDown");
        await page.keyboard.press("ArrowDown");
        await expect(page.getByTestId("cm-completion-info")).toBeVisible();
        await snap(`ide-completion-${theme}.png`);

        // 2. Signature help popup (`round(amount, 2)` — re-typing `,` keeps the query valid
        // while triggering signature help with active parameter `digits: integer`).
        await page.keyboard.press("Escape");
        await page.keyboard.press("Home");
        for (
          let i = 0;
          i < "from sales | where amount > cutoff | extend r = round(amount,".length;
          i++
        ) {
          await page.keyboard.press("ArrowRight");
        }
        await page.keyboard.press("Backspace");
        await page.keyboard.type(",");
        await expect(page.getByTestId("cm-signature-help")).toBeVisible();
        await expect(page.getByTestId("cm-signature-active-param")).toHaveText(
          "digits: integer",
        );
        await snap(`ide-signature-${theme}.png`);

        // 3. Hover tooltip (hovering on `sales` tabular `let`)
        await page.keyboard.press("Escape");
        await hoverTextInElement(page, cell2Editor, "sales");
        await expect(page.getByTestId("cm-hover-tooltip")).toBeVisible();
        await snap(`ide-hover-${theme}.png`);
        await page.mouse.move(0, 0);

        expect(await monitor.getViolations()).toEqual([]);
        expect(monitor.pageErrors).toEqual([]);
      } finally {
        await instance.stop();
      }
    });
  }
});
