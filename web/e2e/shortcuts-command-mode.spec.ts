import fs from "node:fs";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import {
  attachCspMonitor,
  expect,
  signIn,
  startDsUi,
  test,
  waitForAnimationsToSettle,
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

const ORDERS_CSV = [
  "order_id,customer_id,amount,region",
  "o-001,c-01,120.50,EMEA",
  "o-002,c-02,89.00,NA",
  "o-003,c-01,245.75,APAC",
].join("\n") + "\n";

const CUSTOMERS_CSV = [
  "customer_id,name,country",
  "c-01,Acme Corp,DE",
  "c-02,Northwind,US",
].join("\n") + "\n";

const SALES_NOTEBOOK = [
  "# Sales Overview",
  "",
  "```ds",
  "from '../data/orders.csv' | take 2",
  "```",
  "",
  "```ds",
  "from '../data/customers.csv' | take 2",
  "```",
  "",
].join("\n");

const AUDIT_NOTEBOOK = [
  "# Records Audit",
  "",
  "```ds",
  "from '../data/orders.csv' | summarize total = sum(amount)",
  "```",
  "",
].join("\n");

const ADHOC_SCRIPT = "from '../data/orders.csv' | take 3\n";

test.describe("M4-05 Command Mode, Command Palette, Quick Open & shortcuts", () => {
  test("Quick Open fuzzy search, Recent/open tag, data schema on Enter, relative insert on Shift+Enter, and excludes other files", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "quick-open-e2e",
      files: {
        "data/orders.csv": ORDERS_CSV,
        "data/customers.csv": CUSTOMERS_CSV,
        "notebooks/sales.dsnb": SALES_NOTEBOOK,
        "notebooks/records_audit.dsnb": AUDIT_NOTEBOOK,
        "scripts/adhoc.ds": ADHOC_SCRIPT,
        "notes/binary.bin": "\u0000\u0001\u0002binary",
      },
      tables: {
        live_orders: "data/orders.csv",
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);
      const modKey = await getBrowserModKey(page);
      await expect(page.getByTestId("workspace-shell")).toBeVisible();

      // 1. Open Quick Open via the left filter box keycap hint.
      await page.getByTestId("file-filter-quick-open-hint").click();
      await expect(page.getByTestId("quick-open-modal")).toBeVisible();
      await expect(page.getByTestId("quick-open-input")).toBeFocused();

      // Grayed-out `other` binary files are excluded from Quick Open.
      await expect(
        page.locator('[data-testid="quick-open-row"][data-item-id="file:notes/binary.bin"]'),
      ).toHaveCount(0);

      // Search for `sales` and press Enter to open `notebooks/sales.dsnb`.
      await page.keyboard.type("sales");
      const firstRow = page.getByTestId("quick-open-row").first();
      await expect(firstRow).toContainText("sales.dsnb");
      await expect(firstRow).toHaveAttribute("data-selected", "true");
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("quick-open-modal")).toBeHidden();

      const salesTab = page.locator(
        '[data-testid="open-tab"][data-tab-path="notebooks/sales.dsnb"]',
      );
      await expect(salesTab).toBeVisible();
      await expect(salesTab).toHaveAttribute("aria-selected", "true");

      // 2. Open Quick Open via Cmd/Ctrl+P -> empty query shows Recent section with `open` tag.
      await page.keyboard.press(`${modKey}+p`);
      await expect(page.getByTestId("quick-open-modal")).toBeVisible();
      await expect(page.getByTestId("quick-open-results")).toContainText("Recent");
      const openTaggedRow = page.locator(
        '[data-testid="quick-open-row"][data-item-id="file:notebooks/sales.dsnb"]',
      );
      await expect(
        openTaggedRow.getByTestId("quick-open-open-tag"),
      ).toHaveText("open");

      // Open `scripts/adhoc.ds` via Quick Open.
      await page.keyboard.type("adhoc");
      await expect(page.getByTestId("quick-open-row").first()).toContainText(
        "adhoc.ds",
      );
      await page.keyboard.press("Enter");
      await expect(
        page.locator('[data-testid="open-tab"][data-tab-path="scripts/adhoc.ds"]'),
      ).toHaveAttribute("aria-selected", "true");

      // Opening already-open `notebooks/sales.dsnb` via Quick Open focuses the existing tab (no duplicate).
      await page.keyboard.press(`${modKey}+p`);
      await page.keyboard.type("sales");
      await page.keyboard.press("Enter");
      await expect(salesTab).toHaveAttribute("aria-selected", "true");
      await expect(page.getByTestId("open-tab")).toHaveCount(2);

      // 3. Data file in Quick Open (M4-28): Enter opens a temporary data file tab (running
      //    immediately and showing Source Schema, without editing the notebook); Shift+Enter
      //    inserts notebook-relative `from '../data/customers.csv'`.
      await page.getByTestId("notebook-cell").nth(1).focus();
      await expect(page.getByTestId("notebook-cell").nth(1)).toHaveAttribute(
        "data-command-mode",
        "true",
      );
      await page.keyboard.press(`${modKey}+p`);
      await page.keyboard.type("ord");
      const ordersRow = page.locator(
        '[data-testid="quick-open-row"][data-item-id="file:data/orders.csv"]',
      );
      await expect(ordersRow).toHaveAttribute("data-selected", "true");
      await expect(page.getByTestId("quick-open-footer")).toContainText("open");
      await expect(page.getByTestId("quick-open-footer")).toContainText(
        "from '../data/orders.csv'",
      );

      // Enter -> opens temporary `orders.csv` data file tab, runs query, and shows Source Schema.
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("quick-open-modal")).toBeHidden();
      const ordersTab = page.locator(
        '[data-testid="open-tab"][data-tab-path="data/orders.csv"]',
      );
      await expect(ordersTab).toHaveAttribute("aria-selected", "true");
      await expect(ordersTab).toHaveAttribute("data-tab-kind", "data");
      await expect(
        page.getByTestId("data-editor-card").getByTestId("arrow-results-grid"),
      ).toBeVisible();
      await expect(page.getByTestId("right-pane")).toBeVisible();
      await expect(page.getByTestId("right-pane")).toContainText("order_id");

      // Switch back to `notebooks/sales.dsnb` (unchanged), focus cell 1's editor, open Quick Open
      // via trigger button, search `customers`, press Shift+Enter -> inserts relative path AND
      // keeps editor focused (Radix Dialog must not restore focus to trigger).
      await salesTab.click();
      await expect(salesTab).toHaveAttribute("aria-selected", "true");
      const cell1Editor = page
        .getByTestId("notebook-cell")
        .nth(1)
        .locator(".cm-content");
      await cell1Editor.click();
      await page.getByTestId("file-filter-quick-open-hint").click();
      await expect(page.getByTestId("quick-open-input")).toBeFocused();
      await page.keyboard.type("cust");
      await expect(page.getByTestId("quick-open-footer")).toContainText(
        "from '../data/customers.csv'",
      );
      await page.keyboard.press("Shift+Enter");
      await expect(page.getByTestId("quick-open-modal")).toBeHidden();
      await expect(cell1Editor).toContainText("../data/customers.csv");
      await expect(cell1Editor).toBeFocused();

      // 3b. Attached host table in Quick Open: Enter shows schema, Shift+Enter inserts `from live_orders`.
      await page.keyboard.press(`${modKey}+p`);
      await page.keyboard.type("live_orders");
      const tableRow = page.locator(
        '[data-testid="quick-open-row"][data-item-id="table:live_orders"]',
      );
      await expect(tableRow).toHaveAttribute("data-selected", "true");
      await expect(page.getByTestId("quick-open-footer")).toContainText(
        "show schema",
      );
      await expect(page.getByTestId("quick-open-footer")).toContainText(
        "from live_orders",
      );
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("quick-open-modal")).toBeHidden();
      await expect(page.getByTestId("right-pane")).toBeVisible();
      await expect(page.getByTestId("right-pane")).toContainText("live_orders");

      await cell1Editor.click();
      await page.keyboard.press(`${modKey}+p`);
      await page.keyboard.type("live_orders");
      await page.keyboard.press("Shift+Enter");
      await expect(page.getByTestId("quick-open-modal")).toBeHidden();
      await expect(cell1Editor).toContainText("from live_orders");
      await expect(cell1Editor).toBeFocused();

      // 4. No-matches state shows plain message and notes hidden files are not searched.
      await page.keyboard.press(`${modKey}+p`);
      await page.keyboard.type("nonexistent_zzz");
      await expect(page.getByTestId("quick-open-empty")).toContainText(
        "Hidden files are not searched.",
      );
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("quick-open-modal")).toBeHidden();

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("Command Palette, Alt+W/Alt+N text-input suppression, Cmd/Ctrl+Shift+B preventability, and ? cheat sheet", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "palette-shortcuts-e2e",
      files: {
        "data/orders.csv": ORDERS_CSV,
        "notebooks/sales.dsnb": SALES_NOTEBOOK,
        "notebooks/audit.dsnb": AUDIT_NOTEBOOK,
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);
      const modKey = await getBrowserModKey(page);
      await expect(page.getByTestId("workspace-shell")).toBeVisible();

      // Verify empty Scratchpad shows inline keycap footer hints (DESIGN.md §6) and hides them once typed.
      await expect(page.getByTestId("scratchpad-cell-hints")).toBeVisible();
      const scratchEditor = page
        .getByTestId("notebook-cell")
        .first()
        .locator(".cm-content");
      await scratchEditor.click();
      await page.keyboard.type("1");
      await expect(page.getByTestId("scratchpad-cell-hints")).toHaveCount(0);
      await page.keyboard.press("Backspace");
      await expect(page.getByTestId("scratchpad-cell-hints")).toBeVisible();

      // Open `notebooks/sales.dsnb`.
      await page.getByTestId("tree-row-notebooks").click();
      await page.getByTestId("tree-row-notebooks/sales.dsnb").click();
      await expect(
        page.locator('[data-testid="open-tab"][data-tab-path="notebooks/sales.dsnb"]'),
      ).toBeVisible();

      // 1. Verify Cmd/Ctrl+Shift+B is preventable in Chromium and toggles the right inspector pane.
      await expect(page.getByTestId("right-pane")).toHaveCount(0);
      await page.keyboard.press(`${modKey}+Shift+KeyB`);
      await expect(page.getByTestId("right-pane")).toBeVisible();
      await page.keyboard.press(`${modKey}+Shift+KeyB`);
      await expect(page.getByTestId("right-pane")).toHaveCount(0);

      // 2. Verify Alt+N / Alt+W suppression inside CodeMirror vs activation outside text inputs.
      const cellEditor = page
        .getByTestId("notebook-cell")
        .nth(1)
        .locator(".cm-content");
      await cellEditor.click();
      await expect(page.getByTestId("open-tab")).toHaveCount(1);

      // Inside CodeMirror: Alt+N and Alt+W must NOT open a Scratchpad or close the active tab!
      await page.keyboard.press("Alt+KeyN");
      await page.keyboard.press("Alt+KeyW");
      await expect(page.getByTestId("open-tab")).toHaveCount(1);
      await expect(
        page.locator('[data-testid="open-tab"][data-tab-path="notebooks/sales.dsnb"]'),
      ).toBeVisible();

      // Also `?` inside CodeMirror must NOT open the shortcuts cheat sheet (it types `?`).
      await page.keyboard.press("?");
      await expect(page.getByTestId("shortcuts-cheat-sheet-modal")).toHaveCount(0);
      await expect(cellEditor).toContainText("?");
      // Remove the `?` we just typed so the cell stays clean, then exit editor to Command Mode.
      await page.keyboard.press("Backspace");
      // First Escape dismisses any pending completion; if still in editor, a second Escape enters Command Mode.
      await page.keyboard.press("Escape");
      if (
        (await page
          .getByTestId("notebook-cell")
          .nth(1)
          .getAttribute("data-command-mode")) !== "true"
      ) {
        await page.keyboard.press("Escape");
      }
      await expect(page.getByTestId("notebook-cell").nth(1)).toHaveAttribute(
        "data-command-mode",
        "true",
      );

      // Outside text inputs: Alt+N opens a new Scratchpad tab!
      await page.keyboard.press("Alt+KeyN");
      await expect(page.getByTestId("open-tab")).toHaveCount(2);

      // Focus the new tab element (outside text inputs) and press Alt+W -> closes the pristine Scratchpad!
      await page.getByTestId("open-tab").nth(1).focus();
      await page.keyboard.press("Alt+KeyW");
      await expect(page.getByTestId("open-tab")).toHaveCount(1);
      await expect(
        page.locator('[data-testid="open-tab"][data-tab-path="notebooks/sales.dsnb"]'),
      ).toBeVisible();

      // 3. `?` outside text inputs opens Keyboard Shortcuts Cheat Sheet; Escape closes it.
      await page.keyboard.press("?");
      await expect(
        page.getByTestId("shortcuts-cheat-sheet-modal"),
      ).toBeVisible();
      await expect(
        page.getByTestId("shortcuts-cheat-sheet-modal"),
      ).toContainText("Cell Command Mode");
      await page.keyboard.press("Escape");
      await expect(
        page.getByTestId("shortcuts-cheat-sheet-modal"),
      ).toBeHidden();

      // 4. Command Palette via Cmd/Ctrl+K: Pin Active Tab (M4-17), and verify Alt+W cannot close a pinned tab.
      await page.keyboard.press(`${modKey}+k`);
      await expect(page.getByTestId("command-palette-modal")).toBeVisible();
      await page.keyboard.type("pin active tab");
      await expect(
        page.getByTestId("command-palette-row").first(),
      ).toHaveAttribute("data-command-id", "tab.toggle-pin");
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("command-palette-modal")).toBeHidden();
      await expect(
        page.locator('[data-testid="open-tab"][data-tab-path="notebooks/sales.dsnb"]'),
      ).toHaveAttribute("data-pinned", "true");

      // Alt+W on a pinned tab must NOT close it.
      await page.getByTestId("open-tab").first().focus();
      await page.keyboard.press("Alt+KeyW");
      await expect(page.getByTestId("open-tab")).toHaveCount(1);
      await expect(
        page.locator('[data-testid="open-tab"][data-tab-path="notebooks/sales.dsnb"]'),
      ).toBeVisible();

      // 4b. Focus preservation from Command Palette toolbar button:
      //     (a) `Enter Cell Command Mode` focuses the cell frame (not the toolbar trigger),
      //     (b) `Quick Open File or Table…` opens Quick Open with its input focused.
      await page.getByTestId("command-palette-button").click();
      await expect(page.getByTestId("command-palette-modal")).toBeVisible();
      await page.keyboard.type("enter cell command mode");
      await expect(
        page.getByTestId("command-palette-row").first(),
      ).toHaveAttribute("data-command-id", "cell.command-mode");
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("command-palette-modal")).toBeHidden();
      await expect(page.getByTestId("notebook-cell").nth(1)).toHaveAttribute(
        "data-command-mode",
        "true",
      );
      await expect(page.getByTestId("notebook-cell").nth(1)).toBeFocused();

      await page.getByTestId("command-palette-button").click();
      await page.keyboard.type("quick open file or table");
      await expect(
        page.getByTestId("command-palette-row").first(),
      ).toHaveAttribute("data-command-id", "file.quick-open");
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("quick-open-modal")).toBeVisible();
      await expect(page.getByTestId("quick-open-input")).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("quick-open-modal")).toBeHidden();
      // Switching Palette -> Quick Open preserves pre-palette focus so Escape returns to the toolbar trigger.
      await expect(page.getByTestId("command-palette-button")).toBeFocused();

      // 4c. Focus preservation for overlay-to-overlay switching, non-focusing, and DOM-reordering commands:
      //     (a) Direct `Cmd/Ctrl+P` -> `Cmd/Ctrl+K` -> `Escape` restores Command Mode focus to cell 1,
      //     (b) From Cell Command Mode, `Copy Cell` restores focus to the cell frame (not document.body),
      //     (c) `Move Cell Down` and `Undo Cell Structure Change` keep Command Mode focus after DOM reorder!
      await page.getByTestId("notebook-cell").nth(1).focus();
      await expect(page.getByTestId("notebook-cell").nth(1)).toHaveAttribute(
        "data-command-mode",
        "true",
      );
      await page.keyboard.press(`${modKey}+p`);
      await expect(page.getByTestId("quick-open-modal")).toBeVisible();
      await page.keyboard.press(`${modKey}+k`);
      await expect(page.getByTestId("command-palette-modal")).toBeVisible();
      await expect(page.getByTestId("command-palette-input")).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("command-palette-modal")).toBeHidden();
      await expect(page.getByTestId("notebook-cell").nth(1)).toHaveAttribute(
        "data-command-mode",
        "true",
      );
      await expect(page.getByTestId("notebook-cell").nth(1)).toBeFocused();

      await page.keyboard.press(`${modKey}+k`);
      await page.keyboard.type("copy cell");
      await expect(
        page.getByTestId("command-palette-row").first(),
      ).toHaveAttribute("data-command-id", "cell.copy");
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("command-palette-modal")).toBeHidden();
      await expect(page.getByTestId("notebook-cell").nth(1)).toHaveAttribute(
        "data-command-mode",
        "true",
      );
      await expect(page.getByTestId("notebook-cell").nth(1)).toBeFocused();

      await page.keyboard.press(`${modKey}+k`);
      await page.keyboard.type("move cell down");
      await expect(
        page.getByTestId("command-palette-row").first(),
      ).toHaveAttribute("data-command-id", "cell.move-down");
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("command-palette-modal")).toBeHidden();
      await expect(
        page.getByTestId("notebook-cell").nth(2).locator(".cm-content"),
      ).toContainText("orders.csv");
      await expect(page.getByTestId("notebook-cell").nth(2)).toHaveAttribute(
        "data-command-mode",
        "true",
      );
      await expect(page.getByTestId("notebook-cell").nth(2)).toBeFocused();

      await page.keyboard.press(`${modKey}+k`);
      await page.keyboard.type("undo cell structure");
      await expect(
        page.getByTestId("command-palette-row").first(),
      ).toHaveAttribute("data-command-id", "cell.undo-structure");
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("command-palette-modal")).toBeHidden();
      await expect(
        page.getByTestId("notebook-cell").nth(1).locator(".cm-content"),
      ).toContainText("orders.csv");
      await expect(page.getByTestId("notebook-cell").nth(1)).toHaveAttribute(
        "data-command-mode",
        "true",
      );
      await expect(page.getByTestId("notebook-cell").nth(1)).toBeFocused();

      // 5. Command Palette via Cmd/Ctrl+Shift+P alias: New Folder (M4-16).
      await page.keyboard.press(`${modKey}+Shift+KeyP`);
      await expect(page.getByTestId("command-palette-modal")).toBeVisible();
      await page.keyboard.type("new folder");
      await expect(
        page.getByTestId("command-palette-row").first(),
      ).toHaveAttribute("data-command-id", "file.new-folder");
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("new-folder-dialog")).toBeVisible();
      await page.getByTestId("new-folder-name-input").fill("reports");
      await page.getByTestId("new-folder-submit").click();
      await expect(page.getByTestId("new-folder-dialog")).toBeHidden();
      await expect(page.getByTestId("tree-row-reports")).toBeVisible();

      // 6. Command Palette via toolbar button: Rename Active File (M4-16).
      await page.getByTestId("command-palette-button").click();
      await expect(page.getByTestId("command-palette-modal")).toBeVisible();
      await page.keyboard.type("rename sales");
      await expect(
        page.getByTestId("command-palette-row").first(),
      ).toHaveAttribute("data-command-id", "file.rename-active");
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("rename-entry-dialog")).toBeVisible();
      await page.getByTestId("rename-entry-name-input").fill("revenue.dsnb");
      await page.getByTestId("rename-entry-submit").click();
      await expect(page.getByTestId("rename-entry-dialog")).toBeHidden();
      await expect(
        page.locator('[data-testid="open-tab"][data-tab-path="notebooks/revenue.dsnb"]'),
      ).toBeVisible();

      // 7. Command Palette: Delete File or Folder via inline entry picker (M4-16).
      await page.keyboard.press(`${modKey}+k`);
      await page.keyboard.type("delete file or folder");
      await expect(
        page.getByTestId("command-palette-row").first(),
      ).toHaveAttribute("data-command-id", "file.delete-any");
      await page.keyboard.press("Enter");
      // Still inside Command Palette, now picking a workspace item.
      await expect(page.getByTestId("command-palette-modal")).toBeVisible();
      await page.keyboard.type("audit");
      await expect(
        page.getByTestId("command-palette-entry-row").first(),
      ).toHaveAttribute("data-entry-path", "notebooks/audit.dsnb");
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("confirm-delete-dialog")).toBeVisible();
      await page.getByTestId("confirm-delete-submit").click();
      await expect(page.getByTestId("confirm-delete-dialog")).toBeHidden();
      expect(
        fs.existsSync(path.join(instance.workspaceDir, "notebooks/audit.dsnb")),
      ).toBe(false);

      // 8. Command Palette fallback for toggling Inspector sidebar & Unpin + Close Active Tab.
      await page.keyboard.press(`${modKey}+k`);
      await page.keyboard.type("show inspector sidebar");
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("right-pane")).toBeVisible();

      await page.keyboard.press(`${modKey}+k`);
      await page.keyboard.type("unpin active tab");
      await page.keyboard.press("Enter");
      await page.keyboard.press(`${modKey}+k`);
      await page.keyboard.type("close active tab");
      await page.keyboard.press("Enter");
      // Closing the only saved tab opens a clean Scratchpad.
      await expect(
        page.locator('[data-testid="open-tab"][data-tab-path=""]'),
      ).toBeVisible();

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("keyboard-only Cell Command Mode workflow (navigate, reorder, insert, convert, cut/copy/paste, dd, undo z, run & collapse o)", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "command-mode-e2e",
      files: {
        "data/orders.csv": ORDERS_CSV,
        "data/customers.csv": CUSTOMERS_CSV,
        "notebooks/sales.dsnb": SALES_NOTEBOOK,
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);
      const modKey = await getBrowserModKey(page);
      await expect(page.getByTestId("workspace-shell")).toBeVisible();

      await page.getByTestId("tree-row-notebooks").click();
      await page.getByTestId("tree-row-notebooks/sales.dsnb").click();

      const cells = page.getByTestId("notebook-cell");
      await expect(cells).toHaveCount(3);

      // Focus cell 1's editor and press Esc -> enters Command Mode on cell 1.
      await cells.nth(1).locator(".cm-content").click();
      await page.keyboard.press("Escape");
      await expect(cells.nth(1)).toHaveAttribute("data-command-mode", "true");

      // Navigate down with `j`, up with `k`, down with `ArrowDown`.
      await page.keyboard.press("j");
      await expect(cells.nth(2)).toHaveAttribute("data-command-mode", "true");
      await page.keyboard.press("k");
      await expect(cells.nth(1)).toHaveAttribute("data-command-mode", "true");
      await page.keyboard.press("k");
      await expect(cells.nth(0)).toHaveAttribute("data-command-mode", "true");
      await page.keyboard.press("ArrowDown");
      await expect(cells.nth(1)).toHaveAttribute("data-command-mode", "true");

      // Reorder cell 1 down with Shift+J (same path as drag handle / menu) and back up with Shift+ArrowUp.
      await page.keyboard.press("Shift+KeyJ");
      await expect(cells.nth(2).locator(".cm-content")).toContainText("orders.csv");
      await expect(cells.nth(2)).toHaveAttribute("data-command-mode", "true");

      await page.keyboard.press("Shift+ArrowUp");
      await expect(cells.nth(1).locator(".cm-content")).toContainText("orders.csv");
      await expect(cells.nth(1)).toHaveAttribute("data-command-mode", "true");

      // Insert cell above (`a`), verify it takes index 1 in Command Mode, then undo (`z`).
      await page.keyboard.press("a");
      await expect(cells).toHaveCount(4);
      await expect(cells.nth(1)).toHaveAttribute("data-command-mode", "true");
      await expect(cells.nth(2).locator(".cm-content")).toContainText("orders.csv");
      await page.keyboard.press("z");
      await expect(cells).toHaveCount(3);
      await expect(cells.nth(1).locator(".cm-content")).toContainText("orders.csv");
      await expect(cells.nth(1)).toHaveAttribute("data-command-mode", "true");

      // Insert cell below (`b`), convert to Markdown (`m`), enter edit mode (`Enter`), type, Esc renders!
      await page.keyboard.press("b");
      await expect(cells).toHaveCount(4);
      await expect(cells.nth(2)).toHaveAttribute("data-command-mode", "true");
      await expect(cells.nth(2)).toHaveAttribute("data-cell-kind", "datascript");

      await page.keyboard.press("m");
      await expect(cells.nth(2)).toHaveAttribute("data-cell-kind", "markdown");
      await expect(cells.nth(2)).toHaveAttribute("data-command-mode", "true");

      await page.keyboard.press("Enter");
      await expect(cells.nth(2).locator(".cm-content")).toBeFocused();
      await page.keyboard.type("## Added via keyboard");
      await page.keyboard.press("Escape");
      await expect(cells.nth(2)).toContainText("Added via keyboard");
      await expect(cells.nth(2)).toHaveAttribute("data-command-mode", "true");

      // Convert back to DataScript (`y`), then undo conversion (`z`) -> Markdown again!
      await page.keyboard.press("y");
      await expect(cells.nth(2)).toHaveAttribute("data-cell-kind", "datascript");
      await page.keyboard.press("z");
      await expect(cells.nth(2)).toHaveAttribute("data-cell-kind", "markdown");

      // Single `d` arms delete chord without deleting; `Escape` cancels it.
      await page.keyboard.press("d");
      await expect(cells.nth(2)).toHaveAttribute("data-delete-armed", "true");
      await page.keyboard.press("Escape");
      await expect(cells.nth(2)).not.toHaveAttribute("data-delete-armed", "true");
      await expect(cells).toHaveCount(4);

      // `d d` deletes cell 2; `z` restores it!
      await page.keyboard.press("d");
      await page.keyboard.press("d");
      await expect(cells).toHaveCount(3);
      await page.keyboard.press("z");
      await expect(cells).toHaveCount(4);
      await expect(cells.nth(2)).toContainText("Added via keyboard");

      // Copy (`c`) and paste (`v`) cell 2 below -> 5 cells; cut (`x`) removes pasted copy -> 4 cells.
      await page.keyboard.press("c");
      await page.keyboard.press("v");
      await expect(cells).toHaveCount(5);
      await expect(cells.nth(3)).toContainText("Added via keyboard");
      await page.keyboard.press("x");
      await expect(cells).toHaveCount(4);
      await expect(cells.nth(3)).toHaveAttribute("data-command-mode", "true");

      // Move up from cell 3 to DataScript cell 1 (`k`, `k`), run it (`Mod+Enter`), then collapse & expand output with `o`!
      await page.keyboard.press("k");
      await expect(cells.nth(2)).toHaveAttribute("data-command-mode", "true");
      await page.keyboard.press("k");
      await expect(cells.nth(1)).toHaveAttribute("data-command-mode", "true");
      await page.keyboard.press(`${modKey}+Enter`);
      await expect(cells.nth(1).getByTestId("results-grid-scroll")).toBeVisible();

      await page.keyboard.press("o");
      await expect(
        cells.nth(1).getByTestId("collapsed-output-bar"),
      ).toBeVisible();
      await expect(cells.nth(1).getByTestId("results-grid-scroll")).toHaveCount(0);

      await page.keyboard.press("o");
      await expect(cells.nth(1).getByTestId("results-grid-scroll")).toBeVisible();
      await expect(
        cells.nth(1).getByTestId("collapsed-output-bar"),
      ).toHaveCount(0);

      // Deleting or cutting the last remaining cell focuses `empty-notebook-state`, where `z` restores and `v` pastes!
      await page.keyboard.press("Alt+KeyN");
      await expect(cells).toHaveCount(1);
      await cells.nth(0).locator(".cm-content").click();
      await page.keyboard.type("from 'data/orders.csv'");
      await page.keyboard.press("Escape");
      if ((await cells.nth(0).getAttribute("data-command-mode")) !== "true") {
        await page.keyboard.press("Escape");
      }
      await expect(cells.nth(0)).toHaveAttribute("data-command-mode", "true");

      // `d d` deletes the last remaining cell -> empty canvas focused -> `z` restores it!
      await page.keyboard.press("d");
      await page.keyboard.press("d");
      await expect(page.getByTestId("empty-notebook-state")).toBeVisible();
      await expect(page.getByTestId("empty-notebook-state")).toBeFocused();
      await page.keyboard.press("z");
      await expect(cells).toHaveCount(1);
      await expect(cells.nth(0)).toHaveAttribute("data-command-mode", "true");
      await expect(cells.nth(0).locator(".cm-content")).toContainText(
        "from 'data/orders.csv'",
      );

      // `x` cuts the last remaining cell -> empty canvas focused -> `v` pastes it back!
      await page.keyboard.press("x");
      await expect(page.getByTestId("empty-notebook-state")).toBeVisible();
      await expect(page.getByTestId("empty-notebook-state")).toBeFocused();
      await page.keyboard.press("v");
      await expect(cells).toHaveCount(1);
      await expect(cells.nth(0)).toHaveAttribute("data-command-mode", "true");
      await expect(cells.nth(0).locator(".cm-content")).toContainText(
        "from 'data/orders.csv'",
      );

      // On a fresh Scratchpad, Shift+Enter on the last cell adds a new cell; once text is typed
      // into it, `Esc` -> `z` must NOT delete the edited cell and discard the typed query!
      await page.keyboard.press("Alt+KeyN");
      await expect(cells).toHaveCount(1);
      await cells.nth(0).locator(".cm-content").click();
      await page.keyboard.type("from 'data/orders.csv' | take 1");
      await page.keyboard.press("Shift+Enter");
      await expect(cells).toHaveCount(2);
      await expect(cells.nth(1).locator(".cm-content")).toBeFocused();
      await page.keyboard.type("from 'data/customers.csv' | take 1");
      await page.keyboard.press("Escape");
      if ((await cells.nth(1).getAttribute("data-command-mode")) !== "true") {
        await page.keyboard.press("Escape");
      }
      await expect(cells.nth(1)).toHaveAttribute("data-command-mode", "true");
      await page.keyboard.press("z");
      await expect(cells).toHaveCount(2);
      await expect(cells.nth(1).locator(".cm-content")).toContainText(
        "from 'data/customers.csv' | take 1",
      );

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("pointer drag-and-drop auto-scrolls canvas when dragging cell 1 to the bottom of a tall notebook (M4-15 carry-over)", async ({
    page,
  }) => {
    const tallNotebook = Array.from(
      { length: 14 },
      (_, i) =>
        `\`\`\`ds\n// cell-${i + 1}\nfrom 'orders.csv' | take ${i + 1}\n\`\`\``,
    ).join("\n\n") + "\n";

    const instance = await startDsUi({
      rootName: "drag-autoscroll-e2e",
      files: {
        "orders.csv": ORDERS_CSV,
        "tall.dsnb": tallNotebook,
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await page.setViewportSize({ width: 1280, height: 640 });
      await signIn(page, instance);
      await expect(page.getByTestId("workspace-shell")).toBeVisible();

      await page.getByTestId("tree-row-tall.dsnb").click();
      const cells = page.getByTestId("notebook-cell");
      await expect(cells).toHaveCount(14);

      const scrollEl = page.getByTestId("canvas-scroll");
      const scrollMetrics = await scrollEl.evaluate((el) => ({
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        scrollTop: el.scrollTop,
      }));
      expect(scrollMetrics.scrollHeight).toBeGreaterThan(
        scrollMetrics.clientHeight + 200,
      );
      expect(scrollMetrics.scrollTop).toBe(0);

      // Start dragging cell 1's drag handle.
      const handle0 = cells.nth(0).getByTestId("cell-drag-handle");
      await cells.nth(0).hover();
      const handleBox = await handle0.boundingBox();
      const scrollBox = await scrollEl.boundingBox();
      expect(handleBox).not.toBeNull();
      expect(scrollBox).not.toBeNull();

      await page.mouse.move(
        handleBox!.x + handleBox!.width / 2,
        handleBox!.y + handleBox!.height / 2,
      );
      await page.mouse.down();

      // Move pointer into the bottom 48px auto-scroll zone of the scroll container.
      const bottomEdgeY = scrollBox!.y + scrollBox!.height - 12;
      await page.mouse.move(
        handleBox!.x + handleBox!.width / 2,
        bottomEdgeY,
        { steps: 8 },
      );

      // Wait for the rAF auto-scroll loop to reach the bottom of the tall notebook.
      await expect
        .poll(
          () =>
            scrollEl.evaluate(
              (el) => el.scrollTop + el.clientHeight >= el.scrollHeight - 4,
            ),
          { timeout: 5_000 },
        )
        .toBe(true);

      // Release at the bottom to drop cell 1 after cell 14.
      await page.mouse.up();

      // Verify cell 1 (`// cell-1`) is now the last cell in the notebook!
      await expect(cells.nth(13).locator(".cm-content")).toContainText(
        "// cell-1\n",
      );
      await expect(cells.nth(0).locator(".cm-content")).toContainText(
        "// cell-2",
      );

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  for (const theme of ["dark", "light"] as const) {
    test(`axe-core accessibility check on Quick Open, Command Palette, Shortcuts Cheat Sheet, and workspace dialogs (${theme} theme)`, async ({
      page,
    }) => {
      const instance = await startDsUi({
        rootName: `modals-axe-${theme}`,
        files: {
          "data/orders.csv": ORDERS_CSV,
          "notebooks/sales.dsnb": SALES_NOTEBOOK,
        },
      });

      try {
        const monitor = await attachCspMonitor(page);
        await signIn(page, instance);
        const modKey = await getBrowserModKey(page);
        await expect(page.getByTestId("workspace-shell")).toBeVisible();

        if (theme === "light") {
          await page.getByTestId("theme-toggle-button").click();
          await expect
            .poll(() =>
              page.evaluate(() => document.documentElement.dataset.theme),
            )
            .toBe("light");
          await waitForAnimationsToSettle(page);
        }

        await page.getByTestId("tree-row-notebooks").click();
        await page.getByTestId("tree-row-notebooks/sales.dsnb").click();
        await expect(
          page.locator(
            '[data-testid="open-tab"][data-tab-path="notebooks/sales.dsnb"]',
          ),
        ).toBeVisible();

        // 1. Quick Open modal.
        await page.keyboard.press(`${modKey}+p`);
        await expect(page.getByTestId("quick-open-modal")).toBeVisible();
        await page.keyboard.type("ord");
        await expect(page.getByTestId("quick-open-row").first()).toBeVisible();
        const quickOpenAxe = await new AxeBuilder({ page })
          .include('[data-testid="quick-open-modal"]')
          .analyze();
        expect(quickOpenAxe.violations).toEqual([]);

        // 2. Command Palette modal.
        await page.keyboard.press(`${modKey}+k`);
        await expect(page.getByTestId("command-palette-modal")).toBeVisible();
        const paletteAxe = await new AxeBuilder({ page })
          .include('[data-testid="command-palette-modal"]')
          .analyze();
        expect(paletteAxe.violations).toEqual([]);
        await page.keyboard.press("Escape");
        await expect(page.getByTestId("command-palette-modal")).toBeHidden();

        // 3. Keyboard Shortcuts Cheat Sheet modal.
        await page.getByTestId("open-tab").first().focus();
        await page.keyboard.press("?");
        await expect(
          page.getByTestId("shortcuts-cheat-sheet-modal"),
        ).toBeVisible();
        const sheetAxe = await new AxeBuilder({ page })
          .include('[data-testid="shortcuts-cheat-sheet-modal"]')
          .analyze();
        expect(sheetAxe.violations).toEqual([]);
        await page.keyboard.press("Escape");
        await expect(
          page.getByTestId("shortcuts-cheat-sheet-modal"),
        ).toBeHidden();

        // 4. Rename dialog.
        await page
          .getByTestId("tree-row-notebooks/sales.dsnb")
          .click({ button: "right" });
        await page.getByTestId("tree-menu-rename").click();
        await expect(page.getByTestId("rename-entry-dialog")).toBeVisible();
        const renameAxe = await new AxeBuilder({ page })
          .include('[data-testid="rename-entry-dialog"]')
          .analyze();
        expect(renameAxe.violations).toEqual([]);
        await page.keyboard.press("Escape");
        await expect(page.getByTestId("rename-entry-dialog")).toBeHidden();

        // 5. Delete confirmation AlertDialog.
        await page
          .getByTestId("tree-row-notebooks/sales.dsnb")
          .click({ button: "right" });
        await page.getByTestId("tree-menu-delete").click();
        await expect(page.getByTestId("confirm-delete-dialog")).toBeVisible();
        const deleteAxe = await new AxeBuilder({ page })
          .include('[data-testid="confirm-delete-dialog"]')
          .analyze();
        expect(deleteAxe.violations).toEqual([]);
        await page.keyboard.press("Escape");
        await expect(page.getByTestId("confirm-delete-dialog")).toBeHidden();

        expect(await monitor.getViolations()).toEqual([]);
        expect(monitor.pageErrors).toEqual([]);
      } finally {
        await instance.stop();
      }
    });
  }

  // Visual regression baselines in both dark and light themes at 1280×820 and 1440×900
  // (M4-22 carry-over). Set `DS_CAPTURE_SCREENSHOTS=<dir>` to save local review PNGs.
  const captureDir = process.env.DS_CAPTURE_SCREENSHOTS;

  for (const theme of ["dark", "light"] as const) {
    for (const [width, height] of [
      [1280, 820],
      [1440, 900],
    ] as const) {
      test(`visual: Quick Open, Command Palette & Shortcuts sheet (${theme}, ${width}x${height})`, async ({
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
            "data/customers.csv": CUSTOMERS_CSV,
            "data/archive/orders_2025.csv": ORDERS_CSV,
            "notebooks/sales.dsnb": SALES_NOTEBOOK,
            "notebooks/records_audit.dsnb": AUDIT_NOTEBOOK,
            "scripts/cohort_orders.ds": ADHOC_SCRIPT,
          },
        });

        try {
          await page.setViewportSize({ width, height });
          await signIn(page, instance);
          const modKey = await getBrowserModKey(page);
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

          if (captureDir) {
            fs.mkdirSync(captureDir, { recursive: true });
            await page.mouse.move(0, 0);
            await page.screenshot({
              path: path.join(
                captureDir,
                `shortcuts-scratchpad-hints-${theme}-${width}.png`,
              ),
              animations: "disabled",
            });
          }

          await page.getByTestId("tree-row-notebooks").click();
          await page.getByTestId("tree-row-notebooks/sales.dsnb").click();
          await expect(
            page.locator(
              '[data-testid="open-tab"][data-tab-path="notebooks/sales.dsnb"]',
            ),
          ).toBeVisible();

          // Screen 1: Quick Open (`Cmd/Ctrl+P`) with fuzzy query `ord`.
          await page.keyboard.press(`${modKey}+p`);
          await expect(page.getByTestId("quick-open-modal")).toBeVisible();
          await page.keyboard.type("ord");
          await expect(page.getByTestId("quick-open-row").first()).toBeVisible();
          await page.mouse.move(0, 0);

          if (captureDir) {
            fs.mkdirSync(captureDir, { recursive: true });
            await page.screenshot({
              path: path.join(
                captureDir,
                `shortcuts-quick-open-${theme}-${width}.png`,
              ),
              animations: "disabled",
            });
          }
          if (shouldAssertBaseline) {
            await expect(page).toHaveScreenshot(
              `shortcuts-quick-open-${theme}-${width}.png`,
            );
          }

          // Screen 2: Command Palette (`Cmd/Ctrl+K`).
          await page.keyboard.press(`${modKey}+k`);
          await expect(page.getByTestId("command-palette-modal")).toBeVisible();
          await page.mouse.move(0, 0);

          if (captureDir) {
            fs.mkdirSync(captureDir, { recursive: true });
            await page.screenshot({
              path: path.join(
                captureDir,
                `shortcuts-command-palette-${theme}-${width}.png`,
              ),
              animations: "disabled",
            });
          }
          if (shouldAssertBaseline) {
            await expect(page).toHaveScreenshot(
              `shortcuts-command-palette-${theme}-${width}.png`,
            );
          }

          // Screen 3: Keyboard Shortcuts Cheat Sheet (`?`).
          await page.keyboard.press("Escape");
          await expect(page.getByTestId("command-palette-modal")).toBeHidden();
          await page.getByTestId("open-tab").first().focus();
          await page.keyboard.press("?");
          await expect(
            page.getByTestId("shortcuts-cheat-sheet-modal"),
          ).toBeVisible();
          await page.mouse.move(0, 0);

          if (captureDir) {
            fs.mkdirSync(captureDir, { recursive: true });
            await page.screenshot({
              path: path.join(
                captureDir,
                `shortcuts-cheat-sheet-${theme}-${width}.png`,
              ),
              animations: "disabled",
            });
          }
          if (shouldAssertBaseline) {
            await expect(page).toHaveScreenshot(
              `shortcuts-cheat-sheet-${theme}-${width}.png`,
            );
          }
        } finally {
          await instance.stop();
        }
      });
    }
  }
});
