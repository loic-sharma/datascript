import fs from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";
import {
  attachCspMonitor,
  expect,
  signIn,
  startDsUi,
  test,
} from "./harness.ts";

/**
 * Matches the browser's own `isMacPlatform()` detection (`web/src/workspace/platform.ts`).
 */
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

/** CodeMirror editing modifier (select-all / undo / Mod-Enter) follows the host OS in Chromium. */
const EDITOR_MOD_KEY = process.platform === "darwin" ? "Meta" : "Control";

const SAMPLE_ORDERS_CSV =
  "order_id,customer_id,amount,timestamp\n1,c-001,120.5,2026-01-10T00:00:00Z\n2,c-002,89.0,2026-01-11T00:00:00Z\n";
const SAMPLE_CUSTOMERS_CSV =
  "customer_id,name,region\nc-001,Acme,EMEA\nc-002,Northwind,APAC\n";

test.describe("M4-15 cell editing, Markdown, reordering & live checking (real ds ui)", () => {
  test("cross-cell live diagnostics, Apply fix, DS1003 jump link & undo", async ({
    page,
  }) => {
    const notebook = [
      "# Cross-cell revenue check",
      "",
      "```ds",
      "let orders = from 'orders.csv';",
      "```",
      "",
      "```ds",
      "from orders | summarize revenue = sum(amout)",
      "```",
      "",
      "```ds",
      "let orders = from 'customers.csv';",
      "from orders | take 5",
      "```",
      "",
    ].join("\n");

    const instance = await startDsUi({
      rootName: "live-check-demo",
      files: {
        "orders.csv": SAMPLE_ORDERS_CSV,
        "customers.csv": SAMPLE_CUSTOMERS_CSV,
        "analysis.dsnb": notebook,
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);

      await page.getByTestId("tree-row-analysis.dsnb").click();
      const cells = page.getByTestId("notebook-cell");
      await expect(cells).toHaveCount(4);

      // 1. Live check populates cell 2 (index 2) with DS1001 (`amout` -> `amount`) and
      //    cell 3 (index 3) with DS1003 (duplicate `let orders`).
      const cell1 = cells.nth(1);
      const cell2 = cells.nth(2);
      const cell3 = cells.nth(3);

      const cell2Card = cell2.getByTestId("diagnostic-card").first();
      await expect(cell2Card).toBeVisible();
      await expect(cell2Card).toHaveAttribute("data-diagnostic-code", "DS1001");
      await expect(cell2Card).toContainText("unknown column");
      await expect(cell2Card).toContainText("amout");
      await expect(cell2.locator(".cm-lintRange-error")).toBeVisible();

      // One-click Apply fix replaces `amout` -> `amount` and clears the diagnostic.
      await expect(cell2Card.getByTestId("fix-diff-preview")).toContainText(
        "amout → amount",
      );
      await cell2Card.getByTestId("apply-fix-button").click();
      await expect(cell2.locator(".cm-content")).toContainText("sum(amount)");
      await expect(cell2.getByTestId("diagnostic-card")).toHaveCount(0);

      // Undo (`Mod+Z`) reverts the applied fix cleanly, and keyboard-activating Apply fix fixes it again.
      await page.keyboard.press(`${EDITOR_MOD_KEY}+z`);
      await expect(cell2.locator(".cm-content")).toContainText("sum(amout)");
      await expect(cell2.getByTestId("diagnostic-card")).toHaveCount(1);
      const applyFixBtn = cell2.getByTestId("apply-fix-button");
      await expect(applyFixBtn).toBeEnabled();
      await applyFixBtn.focus();
      await expect(applyFixBtn).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(cell2.getByTestId("diagnostic-card")).toHaveCount(0);

      // 2. DS1003 cross-cell jump link in cell 3 is keyboard-reachable (Enter) and jumps focus to cell 1.
      const cell3Card = cell3.getByTestId("diagnostic-card").first();
      await expect(cell3Card).toBeVisible();
      await expect(cell3Card).toHaveAttribute("data-diagnostic-code", "DS1003");
      const jumpLink = cell3Card.getByTestId("diagnostic-jump-link").first();
      await expect(jumpLink).toContainText("Go to cell 2");
      await expect(jumpLink).toHaveAttribute("data-target-cell-index", "1");

      await jumpLink.focus();
      await expect(jumpLink).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(cell1).toHaveAttribute("data-focused", "true");
      await expect(cell1.locator(".cm-content")).toBeFocused();

      // 3. Editing `let orders` -> `let sales` in cell 1 updates downstream cell 2 (DS1002)
      //    AND clears the duplicate-definition DS1003 error in cell 3 in one whole-notebook check!
      await cell1.locator(".cm-content").click();
      await page.keyboard.press(`${EDITOR_MOD_KEY}+a`);
      await page.keyboard.type("let sales = from 'orders.csv';");

      // Cell 2 now reports unknown name `orders` (DS1002); cell 3's DS1003 disappears.
      await expect(
        cell2.getByTestId("diagnostic-card").first(),
      ).toHaveAttribute("data-diagnostic-code", "DS1002");
      await expect(cell3.getByTestId("diagnostic-card")).toHaveCount(0);

      // DataScript syntax highlighting tokens are rendered (using semantic --syn-* classes).
      expect(
        await cell1.locator(".cm-content span[class^='ͼ']").count(),
      ).toBeGreaterThan(0);

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("drag-and-drop cell reorder updates scope and saves keeping untouched cells byte-identical", async ({
    page,
  }) => {
    const untouchedBlock = [
      "~~~datascript preserve-me",
      "let orders = from 'orders.csv';",
      "~~~",
    ].join("\n");

    const initialNotebook = [
      "---",
      "title: Reorder fidelity",
      "---",
      "",
      "# Section heading",
      "",
      untouchedBlock,
      "",
      "```ds",
      "from orders | take 5",
      "```",
      "",
    ].join("\n");

    const instance = await startDsUi({
      rootName: "reorder-demo",
      files: {
        "orders.csv": SAMPLE_ORDERS_CSV,
        "reorder.dsnb": initialNotebook,
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);
      const modKey = await getBrowserModKey(page);

      await page.getByTestId("tree-row-reorder.dsnb").click();
      const cells = page.getByTestId("notebook-cell");
      await expect(cells).toHaveCount(3);
      // Initially: cell 0 = Markdown, cell 1 = `let orders`, cell 2 = `from orders | take 5` (valid, 0 errors).
      await expect(cells.nth(2).getByTestId("diagnostic-card")).toHaveCount(0);

      // Pointer drag cell 2 (`from orders | take 5`) above cell 1 (`let orders`).
      const handle2 = cells.nth(2).getByTestId("cell-drag-handle");
      const cell1Box = await cells.nth(1).boundingBox();
      const handle2Box = await handle2.boundingBox();
      expect(cell1Box).not.toBeNull();
      expect(handle2Box).not.toBeNull();

      await page.mouse.move(
        handle2Box!.x + handle2Box!.width / 2,
        handle2Box!.y + handle2Box!.height / 2,
      );
      await page.mouse.down();
      await page.mouse.move(
        cell1Box!.x + cell1Box!.width / 2,
        cell1Box!.y + 6,
        { steps: 10 },
      );
      await expect(page.getByTestId("cell-drop-indicator")).toBeVisible();
      await page.mouse.up();

      // Order is now: cell 0 = Markdown, cell 1 = `from orders | take 5`, cell 2 = `let orders`.
      await expect(cells.nth(1).locator(".cm-content")).toContainText(
        "from orders | take 5",
      );
      await expect(cells.nth(2).locator(".cm-content")).toContainText(
        "let orders = from 'orders.csv';",
      );

      // Reordering immediately updates top-to-bottom scope: `from orders` is now above `let orders` -> DS1002!
      await expect(
        cells.nth(1).getByTestId("diagnostic-card").first(),
      ).toHaveAttribute("data-diagnostic-code", "DS1002");

      // Flush save and verify disk file keeps frontmatter and the untouched `~~~datascript preserve-me` block byte-identical!
      await page.keyboard.press(`${modKey}+s`);
      const activeTab = page.getByTestId("open-tab").first();
      await expect(activeTab).toHaveAttribute("data-save-status", "saved");

      const diskPath = path.join(instance.workspaceDir, "reorder.dsnb");
      await expect
        .poll(() => fs.readFileSync(diskPath, "utf8"))
        .toContain(untouchedBlock);

      const finalDisk = fs.readFileSync(diskPath, "utf8");
      expect(finalDisk).toContain("---\ntitle: Reorder fidelity\n---");
      expect(finalDisk).toContain(untouchedBlock);
      expect(finalDisk.indexOf("from orders | take 5")).toBeLessThan(
        finalDisk.indexOf(untouchedBlock),
      );

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("Markdown render/edit lifecycle (Esc, Cmd/Ctrl+Enter, Shift+Enter, sanitization), kind switch, and keyboard accessibility", async ({
    page,
  }) => {
    const inlinePng =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const notebook = [
      "# Overview",
      "",
      "Safe paragraph with `code`.",
      "",
      "![blocked remote](https://tracker.example/pixel.png)",
      "![blocked rel](./local.png)",
      `![allowed inline](${inlinePng})`,
      '<script>window.__xss = true;</script>',
      "",
      "```ds",
      "from 'orders.csv' | take 3",
      "```",
      "",
    ].join("\n");

    const instance = await startDsUi({
      rootName: "md-and-a11y",
      files: {
        "orders.csv": SAMPLE_ORDERS_CSV,
        "notes.dsnb": notebook,
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);

      await page.getByTestId("tree-row-notes.dsnb").click();
      const cells = page.getByTestId("notebook-cell");
      await expect(cells).toHaveCount(2);

      // 1. Markdown cell starts rendered; remote & relative images & scripts are stripped, data: image stays, 0 CSP violations.
      const mdCell = cells.nth(0);
      await expect(mdCell).toHaveAttribute("data-cell-editing", "false");
      const rendered = mdCell.getByTestId("markdown-rendered");
      await expect(rendered.locator("h1")).toHaveText("Overview");
      await expect(rendered.locator("img")).toHaveCount(1);
      await expect(rendered.locator("img").first()).toHaveAttribute(
        "src",
        inlinePng,
      );
      await expect(rendered.locator("script")).toHaveCount(0);
      expect(
        await page.evaluate(
          () => (window as unknown as { __xss?: boolean }).__xss,
        ),
      ).toBeUndefined();

      // 2. Click rendered Markdown -> opens CodeMirror edit mode; edit and press Esc -> renders & focuses cell frame.
      await rendered.click();
      await expect(mdCell).toHaveAttribute("data-cell-editing", "true");
      const mdEditor = mdCell.locator(".cm-content");
      await expect(mdEditor).toBeVisible();
      await mdEditor.click();
      await page.keyboard.press(`${EDITOR_MOD_KEY}+a`);
      await page.keyboard.type("# Updated via Esc\n\nBody text.");
      await page.keyboard.press("Escape");

      await expect(mdCell).toHaveAttribute("data-cell-editing", "false");
      await expect(mdCell.getByTestId("markdown-rendered").locator("h1")).toHaveText(
        "Updated via Esc",
      );
      await expect(mdCell).toBeFocused();

      // 3. Pressing Enter on focused rendered Markdown cell re-enters edit mode; Cmd/Ctrl+Enter renders in place.
      await page.keyboard.press("Enter");
      await expect(mdCell).toHaveAttribute("data-cell-editing", "true");
      await page.keyboard.press(`${EDITOR_MOD_KEY}+Enter`);
      await expect(mdCell).toHaveAttribute("data-cell-editing", "false");

      // 4. Pencil button enters edit mode; Shift+Enter renders and advances focus to cell 1 (DataScript editor).
      await mdCell.hover();
      await mdCell.getByTestId("markdown-edit-button").click();
      await expect(mdCell).toHaveAttribute("data-cell-editing", "true");
      await page.keyboard.press("Shift+Enter");
      await expect(mdCell).toHaveAttribute("data-cell-editing", "false");
      await expect(cells.nth(1)).toHaveAttribute("data-focused", "true");
      await expect(cells.nth(1).locator(".cm-content")).toBeFocused();

      // 5. Keyboard reordering via cell drag handle (ArrowUp moves cell 1 to index 0 and keeps focus on handle).
      const handle1 = cells.nth(1).getByTestId("cell-drag-handle");
      await handle1.focus();
      await page.keyboard.press("ArrowUp");
      await expect(cells.nth(0)).toHaveAttribute("data-cell-kind", "datascript");
      await expect(cells.nth(1)).toHaveAttribute("data-cell-kind", "markdown");
      await expect(cells.nth(0).getByTestId("cell-drag-handle")).toBeFocused();

      // 6. Keyboard accessibility of hover insert dividers: focusing button reveals divider and inserts cell on Enter.
      const topInsertDs = page.getByTestId("insert-top-datascript");
      await topInsertDs.focus();
      await expect(topInsertDs).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(cells).toHaveCount(3);
      await expect(cells.nth(0)).toHaveAttribute("data-cell-kind", "datascript");

      // 7. Cell kind switch round-trip: Markdown -> DataScript -> Markdown preserves text cleanly.
      await cells.nth(0).locator(".cm-content").click();
      await page.keyboard.type("# Switched cell");
      await cells.nth(0).getByTestId("cell-kind-switch").click();
      await expect(cells.nth(0)).toHaveAttribute("data-cell-kind", "markdown");
      await expect(cells.nth(0)).toHaveAttribute("data-cell-editing", "true");
      await expect(cells.nth(0).locator(".cm-content")).toContainText(
        "# Switched cell",
      );

      // Switch Markdown -> DataScript and back -> Markdown, keeping exact text.
      await cells.nth(0).getByTestId("cell-kind-switch").click();
      await expect(cells.nth(0)).toHaveAttribute("data-cell-kind", "datascript");
      await expect(cells.nth(0).locator(".cm-content")).toContainText(
        "# Switched cell",
      );
      await cells.nth(0).getByTestId("cell-kind-switch").click();
      await expect(cells.nth(0)).toHaveAttribute("data-cell-kind", "markdown");
      await expect(cells.nth(0)).toHaveAttribute("data-cell-editing", "true");
      await cells.nth(0).getByTestId("markdown-render-button").click();
      await expect(
        cells.nth(0).getByTestId("markdown-rendered").locator("h1"),
      ).toHaveText("Switched cell");

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test(".ds script tab renders live diagnostics and unattached diagnostics with header count", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "script-diags",
      files: {
        "orders.csv": SAMPLE_ORDERS_CSV,
        "report.ds": "from 'orders.csv' | summarize sum(amout)\n",
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);

      // Intercept `/api/check` to append an unattached diagnostic alongside real server diagnostics.
      await page.route("**/api/check", async (route) => {
        const resp = await route.fetch();
        const json = (await resp.json()) as Record<string, unknown>;
        json.unattachedDiagnostics = [
          {
            code: "DS9001",
            severity: "warning",
            message: "synthetic unattached script warning",
            cellIndex: null,
            primary: null,
            secondary: [],
            help: [],
            notes: [],
          },
        ];
        await route.fulfill({
          status: resp.status(),
          headers: resp.headers(),
          contentType: "application/json",
          body: JSON.stringify(json),
        });
      });

      await page.getByTestId("tree-row-report.ds").click();
      const scriptCard = page.getByTestId("script-editor-card");
      await expect(scriptCard).toBeVisible();

      const cards = scriptCard.getByTestId("diagnostic-card");
      await expect(cards).toHaveCount(2);
      await expect(cards.nth(0)).toHaveAttribute("data-diagnostic-code", "DS1001");
      await expect(cards.nth(1)).toHaveAttribute("data-diagnostic-code", "DS9001");
      await expect(cards.nth(1)).toContainText(
        "synthetic unattached script warning",
      );

      // Header diagnostic summary counts both the attached error and the unattached warning.
      const summary = scriptCard.getByTestId("cell-diagnostic-summary");
      await expect(summary).toContainText("1 error");
      await expect(summary).toContainText("1 warning");

      await page.unroute("**/api/check");
      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("typing before the next check preserves mapped squiggle offsets, card snippets, and hides stale tooltip Apply fix", async ({
    page,
  }) => {
    const notebook = [
      "```ds",
      "from 'orders.csv' | where amout > 10",
      "```",
      "",
    ].join("\n");

    const instance = await startDsUi({
      rootName: "squiggle-mapping-demo",
      files: {
        "orders.csv": SAMPLE_ORDERS_CSV,
        "query.dsnb": notebook,
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);

      await page.getByTestId("tree-row-query.dsnb").click();
      const cell = page.getByTestId("notebook-cell").first();
      const squiggle = cell.locator(".cm-lintRange-error");
      await expect(squiggle).toBeVisible();
      await expect(squiggle).toHaveText("amout");
      const applyBtn = cell.getByTestId("apply-fix-button");
      await expect(applyBtn).toBeEnabled();
      await expect(cell.getByTestId("fix-diff-preview")).toContainText(
        "amout → amount",
      );

      // Hold the next /api/check response in-flight so we can inspect the pre-check state deterministically.
      let releaseCheck: () => void = () => {};
      const holdNextCheck = new Promise<void>((resolve) => {
        releaseCheck = resolve;
      });
      let heldOnce = false;
      await page.route("**/api/check", async (route) => {
        if (!heldOnce) {
          heldOnce = true;
          await holdNextCheck;
        }
        await route.continue();
      });

      // Insert a character at offset 0 of the cell: `canApplyFix` flips true -> false,
      // yet CodeMirror's mapped lint range must still cover exactly `amout` and the card
      // diff preview must stay anchored to the checked snapshot (`amout → amount`).
      const cmContent = cell.locator(".cm-content");
      await cmContent.click();
      await page.keyboard.press(
        process.platform === "darwin" ? "Meta+ArrowLeft" : "Home",
      );
      await page.keyboard.type(" ");

      await expect(applyBtn).toBeDisabled();
      await expect(squiggle).toHaveText("amout");
      await expect(cell.getByTestId("fix-diff-preview")).toContainText(
        "amout → amount",
      );

      // Hovering the squiggle while stale shows the diagnostic message but omits the Apply fix action.
      await squiggle.hover();
      await expect(page.locator(".cm-tooltip-lint")).toBeVisible();
      const tooltipAction = page.locator(".cm-diagnosticAction", {
        hasText: "Apply fix",
      });
      await expect(tooltipAction).toHaveCount(0);

      // Move mouse away before releasing check so the next hover opens a fresh tooltip.
      await page.mouse.move(0, 0);
      await expect(page.locator(".cm-tooltip-lint")).toHaveCount(0);

      // Release the check; once fresh diagnostics land, hovering offers Apply fix and clicking it succeeds.
      releaseCheck();
      await expect(applyBtn).toBeEnabled();
      await expect(squiggle).toHaveText("amout");

      await squiggle.hover();
      await expect(tooltipAction).toBeVisible();
      await tooltipAction.click();
      await expect(cmContent).toContainText("where amount > 10");
      await expect(cell.getByTestId("diagnostic-card")).toHaveCount(0);

      await page.unroute("**/api/check");
      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("reordering cells disables stale DS1003 jump links until re-check lands and then jumps to the new cell position", async ({
    page,
  }) => {
    const notebook = [
      "```ds",
      "let orders = from 'orders.csv';",
      "```",
      "",
      "```ds",
      "from orders | take 5",
      "```",
      "",
      "```ds",
      "let orders = from 'customers.csv';",
      "from orders | take 5",
      "```",
      "",
    ].join("\n");

    const instance = await startDsUi({
      rootName: "stale-jump-demo",
      files: {
        "orders.csv": SAMPLE_ORDERS_CSV,
        "customers.csv": SAMPLE_CUSTOMERS_CSV,
        "dup.dsnb": notebook,
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);

      await page.getByTestId("tree-row-dup.dsnb").click();
      const cells = page.getByTestId("notebook-cell");
      await expect(cells).toHaveCount(3);

      // Initially: cell 0 defines `orders`, cell 2 has DS1003 linking to cell 0 ("Go to cell 1").
      const jumpLink = cells.nth(2).getByTestId("diagnostic-jump-link").first();
      await expect(jumpLink).toBeEnabled();
      await expect(jumpLink).toContainText("Go to cell 1");
      await expect(jumpLink).toHaveAttribute("data-target-cell-index", "0");

      // Hold the next /api/check so we can inspect the stale jump link right after reorder.
      let releaseCheck: () => void = () => {};
      const holdNextCheck = new Promise<void>((resolve) => {
        releaseCheck = resolve;
      });
      let heldOnce = false;
      await page.route("**/api/check", async (route) => {
        if (!heldOnce) {
          heldOnce = true;
          await holdNextCheck;
        }
        await route.continue();
      });

      // Move cell 0 (`let orders = from 'orders.csv';`) down to index 1 via keyboard drag handle.
      const cell0Handle = cells.nth(0).getByTestId("cell-drag-handle");
      await cell0Handle.focus();
      await page.keyboard.press("ArrowDown");

      // Cell 0 is now `from orders | take 5`, cell 1 is `let orders = from 'orders.csv';`.
      await expect(cells.nth(0).locator(".cm-content")).toContainText(
        "from orders | take 5",
      );
      await expect(cells.nth(1).locator(".cm-content")).toContainText(
        "let orders = from 'orders.csv';",
      );

      // While stale, cell 2's DS1003 jump link is disabled and cannot focus the wrong cell (cell 0).
      await expect(jumpLink).toBeDisabled();
      await expect(cells.nth(0).locator(".cm-content")).not.toBeFocused();

      // Release re-check: jump link re-enables with updated target index 1 ("Go to cell 2") and focuses cell 1.
      releaseCheck();
      await expect(jumpLink).toBeEnabled();
      await expect(jumpLink).toContainText("Go to cell 2");
      await expect(jumpLink).toHaveAttribute("data-target-cell-index", "1");

      await jumpLink.click();
      await expect(cells.nth(1)).toHaveAttribute("data-focused", "true");
      await expect(cells.nth(1).locator(".cm-content")).toBeFocused();

      await page.unroute("**/api/check");
      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });
});

test.describe("M4-15 visual-regression baselines (both themes @ 1280 & 1440)", () => {
  const captureDir = process.env.DS_CAPTURE_SCREENSHOTS;

  const DIAGNOSTICS_NOTEBOOK = [
    "# Monthly revenue check",
    "",
    "Revenue from completed orders in `data/orders.csv`, joined to `data/customers.csv`.",
    "",
    "```ds",
    "let orders = from '../data/orders.csv' | where amount > 0;",
    "```",
    "",
    "```ds",
    "from orders",
    "| summarize revenue = sum(amout), orders = count() by customer_id",
    "```",
    "",
    "```ds",
    "let orders = from '../data/customers.csv';",
    "```",
    "",
  ].join("\n");

  for (const theme of ["dark", "light"] as const) {
    for (const [width, height] of [
      [1280, 800],
      [1440, 900],
    ] as const) {
      test(`visual: cell editing, rendered Markdown & live diagnostics (${theme} @ ${width}x${height})`, async ({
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
            "notebooks/revenue_check.dsnb": DIAGNOSTICS_NOTEBOOK,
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
          await page
            .getByTestId("tree-row-notebooks/revenue_check.dsnb")
            .click();

          const cells = page.getByTestId("notebook-cell");
          await expect(cells).toHaveCount(4);
          // Wait for whole-notebook live diagnostics to render on both cell 2 (DS1001) and cell 3 (DS1003).
          await expect(
            cells.nth(2).getByTestId("diagnostic-card").first(),
          ).toHaveAttribute("data-diagnostic-code", "DS1001");
          await expect(
            cells.nth(3).getByTestId("diagnostic-card").first(),
          ).toHaveAttribute("data-diagnostic-code", "DS1003");

          // Focus cell 2 so the active cell accent bar + diagnostic card + Apply fix are highlighted cleanly.
          await cells.nth(2).locator(".cm-content").click();

          if (captureDir) {
            fs.mkdirSync(captureDir, { recursive: true });
            await page.screenshot({
              path: path.join(
                captureDir,
                `cell-editing-diagnostics-${theme}-${width}.png`,
              ),
              animations: "disabled",
            });
          }
          if (shouldAssertBaseline) {
            await expect(page).toHaveScreenshot(
              `cell-editing-diagnostics-${theme}-${width}.png`,
            );
          }
        } finally {
          await instance.stop();
        }
      });
    }
  }
});
