import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import {
  attachCspMonitor,
  expect,
  signIn,
  startDsUi,
  test,
  waitForAnimationsToSettle,
} from "./harness.ts";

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

const ORDERS_CSV = [
  "order_id,customer_id,amount",
  "o-1,c-1,120.50",
  "o-2,c-2,85.00",
].join("\n") + "\n";

const SALES_NOTEBOOK = [
  "# Sales Overview",
  "",
  "```ds",
  "from '../data/orders.csv' | take 5",
  "```",
  "",
].join("\n");

const REPORT_NOTEBOOK = [
  "```ds",
  "from 'data/orders.csv' | take 2",
  "```",
  "",
].join("\n");

const ADHOC_SCRIPT = "from '../data/orders.csv' | take 3\n";

test.describe("M4-36 File Explorer keyboard navigation & accessibility", () => {
  test("Cmd/Ctrl+Shift+E and Command Palette focus the tree (including from collapsed sidebar), roving Tab stop persists across sidebar collapse, and Cmd/Ctrl+B / Esc return focus to document", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "kb-nav-focus",
      files: {
        "data/orders.csv": ORDERS_CSV,
        "notebooks/sales.dsnb": SALES_NOTEBOOK,
        "alpha.dsnb": REPORT_NOTEBOOK,
        "zeta.dsnb": REPORT_NOTEBOOK,
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);
      await expect(page.getByTestId("workspace-shell")).toBeVisible();
      await expect(page.getByTestId("tree-row-data")).toBeVisible();
      const modKey = await getBrowserModKey(page);

      // 1. Cmd/Ctrl+Shift+E focuses the tree from anywhere in the workspace.
      const firstEditor = page.locator(".cm-content").first();
      await firstEditor.click();
      await expect(firstEditor).toBeFocused();

      await page.keyboard.press(`${modKey}+Shift+KeyE`);
      await expect(page.getByTestId("tree-row-data")).toBeFocused();

      // Move down to `alpha.dsnb`.
      await page.keyboard.press("ArrowDown");
      await expect(page.getByTestId("tree-row-notebooks")).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await expect(page.getByTestId("tree-row-alpha.dsnb")).toBeFocused();

      // 2. One Tab leaves the tree (hover buttons and sibling rows are NOT Tab stops);
      // Shift+Tab enters the tree back onto the exact same row (`alpha.dsnb`).
      await page.keyboard.press("Tab");
      const activeInTreeAfterTab = await page.evaluate(() =>
        Boolean(document.activeElement?.closest('[role="tree"]')),
      );
      expect(activeInTreeAfterTab).toBe(false);

      await page.keyboard.press("Shift+Tab");
      await expect(page.getByTestId("tree-row-alpha.dsnb")).toBeFocused();

      // 3. Esc from a tree row returns focus back to the active document (previously focused editor).
      await page.keyboard.press("Escape");
      await expect(firstEditor).toBeFocused();

      // 4. Cmd/Ctrl+Shift+E returns focus to the last focused row (`alpha.dsnb`).
      await page.keyboard.press(`${modKey}+Shift+KeyE`);
      await expect(page.getByTestId("tree-row-alpha.dsnb")).toBeFocused();

      // 5. Cmd/Ctrl+B while the tree is focused collapses the sidebar and returns focus to the
      // active document instead of dropping focus on `<body>`.
      await page.keyboard.press(`${modKey}+b`);
      await expect(page.getByTestId("left-pane")).toHaveCount(0);
      await expect(firstEditor).toBeFocused();

      // 6. Cmd/Ctrl+Shift+E while the sidebar is collapsed opens it and focuses `alpha.dsnb`
      // (last focused row survived pane unmount).
      await page.keyboard.press(`${modKey}+Shift+KeyE`);
      await expect(page.getByTestId("left-pane")).toBeVisible();
      await expect(page.getByTestId("tree-row-alpha.dsnb")).toBeFocused();

      // 7. Collapse again, then open via Command Palette's "Focus File Explorer".
      await page.keyboard.press(`${modKey}+b`);
      await expect(page.getByTestId("left-pane")).toHaveCount(0);

      await page.keyboard.press(`${modKey}+k`);
      await expect(page.getByTestId("command-palette-modal")).toBeVisible();
      await page.keyboard.type("Focus File Explorer");
      await expect(
        page.getByTestId("command-palette-row").first(),
      ).toHaveAttribute("data-command-id", "view.focus-file-explorer");
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("command-palette-modal")).toBeHidden();
      await expect(page.getByTestId("left-pane")).toBeVisible();
      await expect(page.getByTestId("tree-row-alpha.dsnb")).toBeFocused();

      // 8. Collapsing and reopening via Cmd/Ctrl+B preserves the roving Tab stop on `alpha.dsnb`.
      await page.keyboard.press(`${modKey}+b`);
      await expect(page.getByTestId("left-pane")).toHaveCount(0);
      await page.keyboard.press(`${modKey}+b`);
      await expect(page.getByTestId("left-pane")).toBeVisible();
      await expect(page.getByTestId("tree-row-alpha.dsnb")).toHaveAttribute(
        "tabindex",
        "0",
      );
      // Tab from the filter box lands directly on `alpha.dsnb` in one Tab stop (skipping quick-open hint if needed).
      await page.getByTestId("file-filter-input").focus();
      await page.keyboard.press("Tab"); // Quick Open hint button
      await page.keyboard.press("Tab"); // Tree roving row
      await expect(page.getByTestId("tree-row-alpha.dsnb")).toBeFocused();

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("navigates nested folders, opens .dsnb/.ds/.txt/.md/.csv via Enter (focusing document) vs Space/click (staying in tree), and supports Home/End, PageUp/PageDown, ArrowLeft, type-ahead, and filter box", async ({
    page,
  }) => {
    const files: Record<string, string> = {
      "data/orders.csv": ORDERS_CSV,
      "notebooks/sales.dsnb": SALES_NOTEBOOK,
      "notebooks/adhoc.ds": ADHOC_SCRIPT,
      "notes.txt": "plain text content\n",
      "readme.md": "# Project Notes\n\nHello world.\n",
      "zebra.dsnb": REPORT_NOTEBOOK,
    };
    // Add enough extra files so the tree scrolls for PageDown / PageUp.
    for (let i = 1; i <= 25; i += 1) {
      const num = String(i).padStart(2, "0");
      files[`item_${num}.dsnb`] = REPORT_NOTEBOOK;
    }

    const instance = await startDsUi({
      rootName: "kb-nav-open",
      files,
    });

    try {
      await page.clock.install();
      const monitor = await attachCspMonitor(page);
      await page.setViewportSize({ width: 1280, height: 600 });
      await signIn(page, instance);
      await expect(page.getByTestId("workspace-shell")).toBeVisible();
      await expect(page.getByTestId("tree-row-notebooks")).toBeVisible();
      const modKey = await getBrowserModKey(page);

      // Focus the tree via shortcut.
      await page.keyboard.press(`${modKey}+Shift+KeyE`);
      await expect(page.getByTestId("tree-row-data")).toBeFocused();

      // 1. ArrowDown -> `notebooks`, ArrowRight expands it, ArrowRight again enters first child (`adhoc.ds` or `sales.dsnb`).
      await page.keyboard.press("ArrowDown");
      await expect(page.getByTestId("tree-row-notebooks")).toBeFocused();
      await page.keyboard.press("ArrowRight");
      await expect(
        page.getByTestId("tree-row-notebooks/sales.dsnb"),
      ).toBeVisible();
      await page.keyboard.press("ArrowRight");
      await expect(
        page.getByTestId("tree-row-notebooks/adhoc.ds"),
      ).toBeFocused();

      // 2. Move down to `notebooks/sales.dsnb` and press Enter -> opens `.dsnb` and focuses its first cell frame!
      await page.keyboard.press("ArrowDown");
      await expect(
        page.getByTestId("tree-row-notebooks/sales.dsnb"),
      ).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(
        page.locator(
          '[data-testid="open-tab"][data-tab-path="notebooks/sales.dsnb"]',
        ),
      ).toBeVisible();
      await expect(page.getByTestId("notebook-cell").first()).toBeFocused();

      // 3. Return to tree and press Enter on ALREADY OPEN `notebooks/sales.dsnb` -> focuses cell frame right away.
      await page.keyboard.press(`${modKey}+Shift+KeyE`);
      await expect(
        page.getByTestId("tree-row-notebooks/sales.dsnb"),
      ).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("notebook-cell").first()).toBeFocused();

      // 4. Return to tree, ArrowUp to `notebooks/adhoc.ds`, press Enter -> opens `.ds` and focuses its editor!
      await page.keyboard.press(`${modKey}+Shift+KeyE`);
      await page.keyboard.press("ArrowUp");
      await expect(
        page.getByTestId("tree-row-notebooks/adhoc.ds"),
      ).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(
        page.locator(
          '[data-testid="open-tab"][data-tab-path="notebooks/adhoc.ds"]',
        ),
      ).toBeVisible();
      await expect(
        page.getByTestId("script-editor-card").locator(".cm-content"),
      ).toBeFocused();

      // 5. Return to tree, ArrowLeft moves from child to parent `notebooks`, ArrowLeft again collapses `notebooks`.
      await page.keyboard.press(`${modKey}+Shift+KeyE`);
      await expect(
        page.getByTestId("tree-row-notebooks/adhoc.ds"),
      ).toBeFocused();
      await page.keyboard.press("ArrowLeft");
      await expect(page.getByTestId("tree-row-notebooks")).toBeFocused();
      await page.keyboard.press("ArrowLeft");
      await expect(page.getByTestId("tree-row-notebooks")).toHaveAttribute(
        "aria-expanded",
        "false",
      );
      await expect(
        page.getByTestId("tree-row-notebooks/sales.dsnb"),
      ).toHaveCount(0);

      // 6. Plain text file (M4-26): Space opens it and keeps focus on the row; Enter moves focus into editor.
      await page.keyboard.type("notes");
      await expect(page.getByTestId("tree-row-notes.txt")).toBeFocused();
      // Deterministically advance the browser clock past TYPEAHEAD_TIMEOUT_MS (500ms) before pressing Space.
      await page.clock.fastForward(600);
      await page.keyboard.press("Space");
      await expect(
        page.locator('[data-testid="open-tab"][data-tab-path="notes.txt"]'),
      ).toBeVisible();
      await expect(page.getByTestId("text-editor-card")).toBeVisible();
      await expect(page.getByTestId("tree-row-notes.txt")).toBeFocused();

      await page.keyboard.press("Enter");
      await expect(
        page.getByTestId("text-editor-card").locator(".cm-content"),
      ).toBeFocused();

      // 7. Markdown file (M4-27): Space opens it and keeps focus on the row; Enter focuses markdown-file-card.
      await page.keyboard.press(`${modKey}+Shift+KeyE`);
      await page.keyboard.type("readme");
      await expect(page.getByTestId("tree-row-readme.md")).toBeFocused();
      await page.clock.fastForward(600);
      await page.keyboard.press("Space");
      await expect(
        page.locator('[data-testid="open-tab"][data-tab-path="readme.md"]'),
      ).toBeVisible();
      await expect(page.getByTestId("markdown-file-card")).toBeVisible();
      await expect(page.getByTestId("tree-row-readme.md")).toBeFocused();

      await page.keyboard.press("Enter");
      await expect(page.getByTestId("markdown-file-card")).toBeFocused();

      // 8. Data file (M4-28): Space opens temporary data tab + Source Schema while keeping focus in tree;
      // Enter moves focus into the data tab's query editor.
      await page.keyboard.press(`${modKey}+Shift+KeyE`);
      await page.keyboard.press("Home");
      await expect(page.getByTestId("tree-row-data")).toBeFocused();
      await page.keyboard.press("ArrowRight");
      await expect(page.getByTestId("tree-row-data/orders.csv")).toBeVisible();
      await page.keyboard.press("ArrowRight");
      await expect(page.getByTestId("tree-row-data/orders.csv")).toBeFocused();
      await page.keyboard.press("Space");
      await expect(
        page.locator(
          '[data-testid="open-tab"][data-tab-path="data/orders.csv"]',
        ),
      ).toBeVisible();
      await expect(page.getByTestId("tree-row-data/orders.csv")).toBeFocused();

      await page.keyboard.press("Enter");
      await expect(
        page.getByTestId("data-editor-card").locator(".cm-content"),
      ).toBeFocused();

      // 9. Mouse click on a file opens it and keeps focus on the tree row (like Space).
      await page.getByTestId("tree-row-zebra.dsnb").click();
      await expect(
        page.locator('[data-testid="open-tab"][data-tab-path="zebra.dsnb"]'),
      ).toBeVisible();
      await expect(page.getByTestId("tree-row-zebra.dsnb")).toBeFocused();

      // 10. Home / End and PageDown / PageUp.
      await page.keyboard.press("Home");
      await expect(page.getByTestId("tree-row-data")).toBeFocused();
      await page.keyboard.press("PageDown");
      const focusedAfterPageDown = await page.evaluate(() =>
        document.activeElement?.getAttribute("data-testid"),
      );
      expect(focusedAfterPageDown).not.toBe("tree-row-data");
      expect(focusedAfterPageDown).toMatch(/^tree-row-/);

      await page.keyboard.press("PageUp");
      await expect(page.getByTestId("tree-row-data")).toBeFocused();

      await page.keyboard.press("End");
      await expect(page.getByTestId("tree-row-zebra.dsnb")).toBeFocused();

      // 11. Type-ahead jumps to a file by name.
      await page.keyboard.type("item_15");
      await expect(page.getByTestId("tree-row-item_15.dsnb")).toBeFocused();

      // 12. Filter box: ArrowDown enters filtered rows; Esc clears the filter.
      const filterInput = page.getByTestId("file-filter-input");
      await filterInput.focus();
      await filterInput.fill("sales");
      await expect(
        page.getByTestId("tree-row-notebooks/sales.dsnb"),
      ).toBeVisible();
      await page.keyboard.press("ArrowDown");
      await expect(page.getByTestId("tree-row-notebooks")).toBeFocused();
      await page.keyboard.press("ArrowRight");
      await expect(
        page.getByTestId("tree-row-notebooks/sales.dsnb"),
      ).toBeFocused();

      await filterInput.focus();
      await page.keyboard.press("Escape");
      await expect(filterInput).toHaveValue("");
      await expect(filterInput).toBeFocused();

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("supports F2 rename, Delete/cancel/confirm (including expanded folder), Shift+F10 Actions menu, Attached Tables keyboard flow, and passes axe-core with and without Attached Tables", async ({
    page,
  }) => {
    // Part A: With Attached Tables (`--table`)
    const instanceWithTables = await startDsUi({
      rootName: "kb-nav-actions",
      files: {
        "data/orders.csv": ORDERS_CSV,
        "folder_a/child_1.dsnb": REPORT_NOTEBOOK,
        "folder_a/child_2.dsnb": REPORT_NOTEBOOK,
        "alpha.dsnb": REPORT_NOTEBOOK,
        "beta.dsnb": REPORT_NOTEBOOK,
        "gamma.dsnb": REPORT_NOTEBOOK,
      },
      tables: {
        live_orders: "data/orders.csv",
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instanceWithTables);
      await expect(page.getByTestId("workspace-shell")).toBeVisible();
      await expect(page.getByTestId("tree-row-folder_a")).toBeVisible();
      await expect(page.getByTestId("attached-table-live_orders")).toBeVisible();

      // 1. Axe-core accessibility check on File Explorer WITH Attached Tables (including expanded folder).
      await page.getByTestId("tree-row-folder_a").click();
      await expect(
        page.getByTestId("tree-row-folder_a/child_1.dsnb"),
      ).toBeVisible();
      const axeWithTables = await new AxeBuilder({ page })
        .include('[data-testid="left-pane"]')
        .analyze();
      expect(axeWithTables.violations).toEqual([]);

      // Also verify light theme WITH Attached Tables passes axe-core, then restore dark theme.
      await page.getByTestId("theme-toggle-button").click();
      await expect
        .poll(() =>
          page.evaluate(() => document.documentElement.dataset.theme),
        )
        .toBe("light");
      await waitForAnimationsToSettle(page);
      const axeLightWithTables = await new AxeBuilder({ page })
        .include('[data-testid="left-pane"]')
        .analyze();
      expect(axeLightWithTables.violations).toEqual([]);
      await page.getByTestId("theme-toggle-button").click();
      await expect
        .poll(() =>
          page.evaluate(() => document.documentElement.dataset.theme),
        )
        .toBe("dark");
      await waitForAnimationsToSettle(page);

      // 2. Shift+F10 opens the Actions menu once, focuses its first item; Esc closes and returns focus to row.
      await page.getByTestId("tree-row-alpha.dsnb").focus();
      await page.keyboard.press("Shift+F10");
      await expect(page.locator('[role="menu"]')).toHaveCount(1);
      await expect(page.getByTestId("tree-menu-rename")).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(page.locator('[role="menu"]')).toHaveCount(0);
      await expect(page.getByTestId("tree-row-alpha.dsnb")).toBeFocused();

      // 3. F2 opens Rename dialog; renaming lands focus on the renamed row!
      await page.keyboard.press("F2");
      await expect(page.getByTestId("rename-entry-dialog")).toBeVisible();
      await page.getByTestId("rename-entry-name-input").fill("alpha_renamed.dsnb");
      await page.getByTestId("rename-entry-submit").click();
      await expect(page.getByTestId("rename-entry-dialog")).toBeHidden();
      await expect(page.getByTestId("tree-row-alpha_renamed.dsnb")).toBeFocused();

      // 4. Delete opens delete confirmation dialog; cancelling returns focus to the row.
      await page.keyboard.press("Delete");
      await expect(page.getByTestId("confirm-delete-dialog")).toBeVisible();
      await expect(page.getByTestId("confirm-delete-cancel")).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("confirm-delete-dialog")).toBeHidden();
      await expect(page.getByTestId("tree-row-alpha_renamed.dsnb")).toBeFocused();

      // 5. Confirming Delete on `alpha_renamed.dsnb` deletes it and focuses the next row (`beta.dsnb`).
      await page.keyboard.press("Delete");
      await expect(page.getByTestId("confirm-delete-dialog")).toBeVisible();
      await page.getByTestId("confirm-delete-submit").click();
      await expect(page.getByTestId("confirm-delete-dialog")).toBeHidden();
      await expect(
        page.getByTestId("tree-row-alpha_renamed.dsnb"),
      ).toHaveCount(0);
      await expect(page.getByTestId("tree-row-beta.dsnb")).toBeFocused();

      // 6. Deleting an EXPANDED folder (`folder_a`) skips its removed children and focuses the next row outside it (`beta.dsnb`).
      await page.getByTestId("tree-row-folder_a").focus();
      await expect(
        page.getByTestId("tree-row-folder_a/child_1.dsnb"),
      ).toBeVisible();
      await page.keyboard.press("Delete");
      await expect(page.getByTestId("confirm-delete-dialog")).toBeVisible();
      await page.getByTestId("confirm-delete-submit").click();
      await expect(page.getByTestId("confirm-delete-dialog")).toBeHidden();
      await expect(page.getByTestId("tree-row-folder_a")).toHaveCount(0);
      await expect(page.getByTestId("tree-row-beta.dsnb")).toBeFocused();

      // 7. Attached Tables: reachable via ArrowDown; Space shows Source Schema keeping focus; Enter inserts!
      await page.keyboard.press("ArrowDown");
      await expect(page.getByTestId("tree-row-gamma.dsnb")).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await expect(
        page.getByTestId("attached-table-live_orders"),
      ).toBeFocused();

      await page.keyboard.press("Space");
      await expect(page.getByTestId("right-pane")).toBeVisible();
      await expect(page.getByTestId("inspector-source-schema")).toContainText(
        "live_orders",
      );
      await expect(
        page.getByTestId("attached-table-live_orders"),
      ).toBeFocused();

      await page.keyboard.press("Enter");
      const editor = page.locator(".cm-content").first();
      await expect(editor).toBeFocused();
      await expect(editor).toContainText("from live_orders");

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instanceWithTables.stop();
    }

    // Part B: Axe-core check WITHOUT Attached Tables
    const instanceWithoutTables = await startDsUi({
      rootName: "kb-nav-axe-no-tables",
      files: {
        "data/orders.csv": ORDERS_CSV,
        "notebooks/sales.dsnb": SALES_NOTEBOOK,
        "notes.txt": "hello\n",
      },
    });

    try {
      await signIn(page, instanceWithoutTables);
      await expect(page.getByTestId("workspace-shell")).toBeVisible();
      await expect(page.getByTestId("tree-row-notebooks")).toBeVisible();
      await page.getByTestId("tree-row-notebooks").click();
      await expect(
        page.getByTestId("tree-row-notebooks/sales.dsnb"),
      ).toBeVisible();
      await expect(page.getByTestId("attached-tables-section")).toHaveCount(0);

      const axeWithoutTables = await new AxeBuilder({ page })
        .include('[data-testid="left-pane"]')
        .analyze();
      expect(axeWithoutTables.violations).toEqual([]);

      // Also verify light theme File Explorer sidebar passes axe-core.
      await page.getByTestId("theme-toggle-button").click();
      await expect
        .poll(() =>
          page.evaluate(() => document.documentElement.dataset.theme),
        )
        .toBe("light");
      await waitForAnimationsToSettle(page);
      const axeLightWithoutTables = await new AxeBuilder({ page })
        .include('[data-testid="left-pane"]')
        .analyze();
      expect(axeLightWithoutTables.violations).toEqual([]);
    } finally {
      await instanceWithoutTables.stop();
    }
  });

  test("focuses loading/load-error tabs when switching via Enter, transfers focus when an already-open loading tab finishes, and falls back when prior focused document element becomes disabled", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "kb-nav-focus-edge-cases",
      files: {
        "alpha.dsnb": REPORT_NOTEBOOK,
        "broken.dsnb": REPORT_NOTEBOOK,
        "slow.dsnb": REPORT_NOTEBOOK,
        "slow_same.dsnb": REPORT_NOTEBOOK,
      },
    });

    try {
      const monitor = await attachCspMonitor(page);

      let releaseSlow!: () => void;
      const slowGate = new Promise<void>((resolve) => {
        releaseSlow = resolve;
      });
      let releaseSlowSame!: () => void;
      const slowSameGate = new Promise<void>((resolve) => {
        releaseSlowSame = resolve;
      });

      await page.route("**/api/file**", async (route) => {
        const url = new URL(route.request().url());
        const filePath = url.searchParams.get("path");
        if (filePath === "broken.dsnb") {
          await route.fulfill({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify({ error: "disk read failed" }),
          });
          return;
        }
        if (filePath === "slow.dsnb") {
          await slowGate;
        } else if (filePath === "slow_same.dsnb") {
          await slowSameGate;
        }
        await route.continue();
      });

      await signIn(page, instance);
      await expect(page.getByTestId("workspace-shell")).toBeVisible();
      await expect(page.getByTestId("tree-row-alpha.dsnb")).toBeVisible();
      const modKey = await getBrowserModKey(page);

      // 1. Open `alpha.dsnb` (loaded), `broken.dsnb` (loadError), and `slow.dsnb` (loading) via Space
      // so focus stays in the tree while all three tabs are open.
      await page.keyboard.press(`${modKey}+Shift+KeyE`);
      await expect(page.getByTestId("tree-row-alpha.dsnb")).toBeFocused();
      await page.keyboard.press("Space");
      await expect(page.getByTestId("notebook-cell").first()).toBeVisible();
      await expect(page.getByTestId("tree-row-alpha.dsnb")).toBeFocused();

      await page.keyboard.press("ArrowDown"); // broken.dsnb
      await expect(page.getByTestId("tree-row-broken.dsnb")).toBeFocused();
      await page.keyboard.press("Space");
      await expect(page.getByTestId("document-load-error")).toBeVisible();
      await expect(page.getByTestId("tree-row-broken.dsnb")).toBeFocused();

      await page.keyboard.press("ArrowDown"); // slow.dsnb
      await expect(page.getByTestId("tree-row-slow.dsnb")).toBeFocused();
      await page.keyboard.press("Space");
      await expect(page.getByTestId("document-loading")).toBeVisible();
      await expect(page.getByTestId("tree-row-slow.dsnb")).toBeFocused();

      // 2. Switch back to normal loaded tab (`alpha.dsnb`), then press Enter on already-open
      // `broken.dsnb` (load-error) -> must focus `document-load-error`, not `canvas-scroll` or `body`.
      await page.keyboard.press("Home"); // alpha.dsnb
      await page.keyboard.press("Space");
      await expect(page.getByTestId("notebook-cell").first()).toBeVisible();
      await page.keyboard.press("ArrowDown"); // broken.dsnb
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("document-load-error")).toBeFocused();

      // 3. From `broken.dsnb` (`document-load-error`), switch via Enter to `slow.dsnb` (`document-loading`)
      // -> must focus `document-loading` instead of dropping focus to `document.body`.
      await page.keyboard.press(`${modKey}+Shift+KeyE`);
      await page.keyboard.press("ArrowDown"); // slow.dsnb
      await expect(page.getByTestId("tree-row-slow.dsnb")).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("document-loading")).toBeFocused();

      // 4. From `slow.dsnb` (`document-loading`), switch via Enter back to `broken.dsnb` (`document-load-error`)
      // -> must focus `document-load-error` instead of dropping focus to `document.body`.
      await page.keyboard.press(`${modKey}+Shift+KeyE`);
      await page.keyboard.press("ArrowUp"); // broken.dsnb
      await expect(page.getByTestId("tree-row-broken.dsnb")).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("document-load-error")).toBeFocused();

      // 5. Switch back to `slow.dsnb` (`document-loading`) via Enter, then let `/api/file` finish
      // -> focus must transition from `document-loading` onto the loaded cell frame (never `body`).
      await page.keyboard.press(`${modKey}+Shift+KeyE`);
      await page.keyboard.press("ArrowDown"); // slow.dsnb
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("document-loading")).toBeFocused();
      releaseSlow();
      await expect(page.getByTestId("notebook-cell").first()).toBeFocused();

      // 6. Direct Space -> Enter on the same loading row (`slow_same.dsnb`): `Enter` focuses
      // `document-loading`, and when `/api/file` finishes focus transitions to the cell frame.
      await page.keyboard.press(`${modKey}+Shift+KeyE`);
      await page.keyboard.press("ArrowDown"); // slow_same.dsnb
      await expect(page.getByTestId("tree-row-slow_same.dsnb")).toBeFocused();
      await page.keyboard.press("Space");
      await expect(page.getByTestId("document-loading")).toBeVisible();
      await expect(page.getByTestId("tree-row-slow_same.dsnb")).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("document-loading")).toBeFocused();
      releaseSlowSame();
      await expect(page.getByTestId("notebook-cell").first()).toBeFocused();

      // 7. Return focus fallback: if the last focused element in `canvas-scroll` is still
      // connected in the DOM but becomes `disabled`, `Esc` from a tree row and `Cmd/Ctrl+B`
      // collapsing the sidebar fall back to focusing the active document instead of staying
      // stuck in the tree or dropping to `document.body`.
      const runBtn = page.getByTestId("cell-run-button").first();
      await runBtn.focus();
      await expect(runBtn).toBeFocused();
      await runBtn.evaluate((el: HTMLButtonElement) => {
        el.disabled = true;
      });

      await page.keyboard.press(`${modKey}+Shift+KeyE`);
      await expect(page.getByTestId("tree-row-slow_same.dsnb")).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("notebook-cell").first()).toBeFocused();

      // Repeat with a disabled saved element + `Cmd/Ctrl+B` sidebar collapse.
      await runBtn.evaluate((el: HTMLButtonElement) => {
        el.disabled = false;
      });
      await runBtn.focus();
      await expect(runBtn).toBeFocused();
      await runBtn.evaluate((el: HTMLButtonElement) => {
        el.disabled = true;
      });

      await page.keyboard.press(`${modKey}+Shift+KeyE`);
      await expect(page.getByTestId("tree-row-slow_same.dsnb")).toBeFocused();
      await page.keyboard.press(`${modKey}+b`);
      await expect(page.getByTestId("left-pane")).toHaveCount(0);
      await expect(page.getByTestId("notebook-cell").first()).toBeFocused();

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  // Visual regression baselines for File Explorer keyboard focus states in both dark & light
  // themes at 1280×820 and 1440×900 (M4-22 carry-over).
  const captureDir = process.env.DS_CAPTURE_SCREENSHOTS;

  for (const theme of ["dark", "light"] as const) {
    for (const [width, height] of [
      [1280, 820],
      [1440, 900],
    ] as const) {
      test(`visual: File Explorer keyboard focus states (${theme}, ${width}x${height})`, async ({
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
            "notebooks/sales.dsnb": SALES_NOTEBOOK,
            "notebooks/adhoc.ds": ADHOC_SCRIPT,
            "notes.txt": "Quick workspace notes.\n",
            "README.md": "# Acme Analytics\n",
          },
          tables: {
            live_orders: "data/orders.csv",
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

          const modKey = await getBrowserModKey(page);

          // Expand `notebooks`, open `sales.dsnb` (so it has active + selected styling),
          // then move keyboard focus onto `adhoc.ds` so focus ring vs active/selected styling
          // are both clearly visible side by side.
          await page.keyboard.press(`${modKey}+Shift+KeyE`);
          await page.keyboard.press("ArrowDown"); // notebooks
          await page.keyboard.press("ArrowRight"); // expand notebooks
          await expect(
            page.getByTestId("tree-row-notebooks/sales.dsnb"),
          ).toBeVisible();
          await page.keyboard.press("ArrowRight"); // adhoc.ds
          await page.keyboard.press("ArrowDown"); // sales.dsnb
          await page.keyboard.press("Space"); // open sales.dsnb, keep focus in tree
          await expect(
            page.locator(
              '[data-testid="open-tab"][data-tab-path="notebooks/sales.dsnb"]',
            ),
          ).toBeVisible();
          await expect(page.getByTestId("notebook-cell").first()).toBeVisible();
          await page.keyboard.press("ArrowUp"); // focus adhoc.ds via keyboard (:focus-visible!)
          await expect(
            page.getByTestId("tree-row-notebooks/adhoc.ds"),
          ).toBeFocused();
          await page.mouse.move(0, 0);

          if (captureDir) {
            fs.mkdirSync(captureDir, { recursive: true });
            await page.screenshot({
              path: path.join(
                captureDir,
                `file-tree-keyboard-focus-${theme}-${width}.png`,
              ),
              animations: "disabled",
            });
          }
          if (shouldAssertBaseline) {
            await expect(page).toHaveScreenshot(
              `file-tree-keyboard-focus-${theme}-${width}.png`,
            );
          }
        } finally {
          await instance.stop();
        }
      });
    }
  }
});
