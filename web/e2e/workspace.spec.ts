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
 * Note: `devices["Desktop Chrome"]` in `playwright.config.ts` emulates Windows even on macOS
 * hosts, so tests must query the browser rather than Node's `process.platform`.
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

/** CodeMirror editing modifier (select-all / undo) follows the host OS in Playwright Chromium. */
const EDITOR_MOD_KEY = process.platform === "darwin" ? "Meta" : "Control";

const SAMPLE_ORDERS_CSV =
  "order_id,customer_id,amount,timestamp\n1,c-001,120.5,2026-01-10T00:00:00Z\n2,c-002,89.0,2026-01-11T00:00:00Z\n";
const SAMPLE_CUSTOMERS_CSV =
  "customer_id,name,region\nc-001,Acme,EMEA\nc-002,Northwind,APAC\n";

test.describe("M4-02 workspace shell, tabs & auto-save (real ds ui)", () => {
  test("multi-cell subfolder notebook: ../ relative path insertion & lossless consecutive auto-saves", async ({
    page,
  }) => {
    const untouchedBlock = [
      "~~~datascript preserve-me",
      "let customers = from '../data/customers.csv';",
      "~~~",
    ].join("\n");

    const initialNotebook = [
      "---",
      "title: Sales analysis",
      "---",
      "",
      "# Monthly revenue",
      "",
      "Initial overview.",
      "",
      untouchedBlock,
      "",
      "```ds",
      "from customers | take 5",
      "```",
      "",
    ].join("\n");

    const instance = await startDsUi({
      rootName: "acme-analytics",
      files: {
        "data/orders.csv": SAMPLE_ORDERS_CSV,
        "data/customers.csv": SAMPLE_CUSTOMERS_CSV,
        "notebooks/sales.dsnb": initialNotebook,
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);

      await expect(page.getByTestId("workspace-root")).toHaveText(
        "acme-analytics",
      );

      // Expand `notebooks/` and open `notebooks/sales.dsnb`.
      await page.getByTestId("tree-row-notebooks").click();
      await page.getByTestId("tree-row-notebooks/sales.dsnb").click();

      const cells = page.getByTestId("notebook-cell");
      await expect(cells).toHaveCount(3);
      await expect(cells.nth(0)).toHaveAttribute("data-cell-kind", "markdown");
      await expect(cells.nth(1)).toHaveAttribute(
        "data-cell-kind",
        "datascript",
      );
      await expect(cells.nth(2)).toHaveAttribute(
        "data-cell-kind",
        "datascript",
      );

      // Focus cell 2 (third cell) and insert `data/orders.csv` via Source Schema's Insert button -> `../data/orders.csv`.
      const cell2Editor = cells.nth(2).locator(".cm-content");
      await cell2Editor.click();
      await page.keyboard.press(`${EDITOR_MOD_KEY}+a`);
      await page.keyboard.press("Backspace");

      await page.getByTestId("tree-row-data").click();
      await page.getByTestId("tree-row-data/orders.csv").click();
      await expect(page.getByTestId("inspector-source-schema")).toBeVisible();
      await page.getByRole("button", { name: "Close orders.csv" }).click();
      await page.getByTestId("schema-insert-button").click();

      await expect(cell2Editor).toContainText("from '../data/orders.csv'");

      // Wait for the first auto-save (~500ms debounce) to complete on disk.
      const activeTab = page.getByTestId("open-tab").first();
      const notebookDiskPath = path.join(
        instance.workspaceDir,
        "notebooks",
        "sales.dsnb",
      );
      await expect
        .poll(() => fs.readFileSync(notebookDiskPath, "utf8"))
        .toContain("from '../data/orders.csv'");
      await expect(activeTab).toHaveAttribute("data-save-status", "saved");

      // Second consecutive auto-save editing cell 0 (Markdown cell renders by default; click to edit).
      await cells.nth(0).getByTestId("markdown-rendered").click();
      const cell0Editor = cells.nth(0).locator(".cm-content");
      await expect(cell0Editor).toBeVisible();
      await cell0Editor.click();
      await page.keyboard.press(`${EDITOR_MOD_KEY}+ArrowDown`);
      await page.keyboard.press("End");
      await page.keyboard.type("\nUpdated note.");

      await expect
        .poll(() => fs.readFileSync(notebookDiskPath, "utf8"))
        .toContain("Updated note.");
      await expect(activeTab).toHaveAttribute("data-save-status", "saved");

      // Verify frontmatter and the untouched cell (cell 1 with `~~~datascript preserve-me`)
      // survived both consecutive auto-saves byte-identically!
      const finalDisk = fs.readFileSync(notebookDiskPath, "utf8");
      expect(finalDisk).toContain("---\ntitle: Sales analysis\n---");
      expect(finalDisk).toContain(untouchedBlock);
      expect(finalDisk).toContain("from '../data/orders.csv'");
      expect(finalDisk).toContain("Updated note.");

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("409 conflict banner on external edit supports Reload from disk and Overwrite disk", async ({
    page,
  }) => {
    const initialNotebook = [
      "# Notes",
      "",
      "```ds",
      "from 'orders.csv' | take 10",
      "```",
      "",
    ].join("\n");

    const instance = await startDsUi({
      rootName: "conflict-demo",
      files: {
        "orders.csv": SAMPLE_ORDERS_CSV,
        "analysis.dsnb": initialNotebook,
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);
      const modKey = await getBrowserModKey(page);

      await page.getByTestId("tree-row-analysis.dsnb").click();
      const cells = page.getByTestId("notebook-cell");
      await expect(cells).toHaveCount(2);

      const diskPath = path.join(instance.workspaceDir, "analysis.dsnb");
      const tab = page.getByTestId("open-tab").first();

      // 1. External edit on disk while the file is open, then local edit -> 409 conflict banner.
      const externalV1 = [
        "# External edit v1",
        "",
        "```ds",
        "from 'orders.csv' | take 25",
        "```",
        "",
      ].join("\n");
      fs.writeFileSync(diskPath, externalV1, "utf8");

      const cell1Editor = cells.nth(1).locator(".cm-content");
      await cell1Editor.click();
      await page.keyboard.press("End");
      await page.keyboard.type(" // local v1");
      await page.keyboard.press(`${modKey}+s`);

      await expect(page.getByTestId("conflict-banner")).toBeVisible();
      await expect(tab).toHaveAttribute("data-save-status", "conflict");
      await expect(tab.getByTestId("tab-status-icon")).toHaveAttribute(
        "data-status",
        "conflict",
      );

      // Action 1: Reload from disk replaces local edits with externalV1.
      await page.getByTestId("conflict-reload-button").click();
      await expect(page.getByTestId("conflict-banner")).toBeHidden();
      await expect(tab).toHaveAttribute("data-save-status", "saved");
      await expect(cells.nth(0).getByTestId("markdown-rendered")).toContainText(
        "External edit v1",
      );
      await expect(cells.nth(1).locator(".cm-content")).toContainText(
        "from 'orders.csv' | take 25",
      );

      // 2. Second external edit + local edit -> Overwrite disk saves local edits on top.
      const externalV2 = [
        "# External edit v2",
        "",
        "```ds",
        "from 'orders.csv' | take 50",
        "```",
        "",
      ].join("\n");
      fs.writeFileSync(diskPath, externalV2, "utf8");

      const reloadedCell1 = cells.nth(1).locator(".cm-content");
      await reloadedCell1.click();
      await page.keyboard.press(`${EDITOR_MOD_KEY}+a`);
      await page.keyboard.type("from 'orders.csv' | take 99");
      await page.keyboard.press(`${modKey}+s`);

      await expect(page.getByTestId("conflict-banner")).toBeVisible();
      await expect(tab).toHaveAttribute("data-save-status", "conflict");

      await page.getByTestId("conflict-overwrite-button").click();
      await expect(page.getByTestId("conflict-banner")).toBeHidden();
      await expect(tab).toHaveAttribute("data-save-status", "saved");

      await expect
        .poll(() => fs.readFileSync(diskPath, "utf8"))
        .toContain("from 'orders.csv' | take 99");

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("two open tabs preserve scroll position, undo history, and show saving/saved/conflict states", async ({
    page,
  }) => {
    const longNotebook = Array.from(
      { length: 14 },
      (_, i) => `\`\`\`ds\n// cell ${i + 1}\nfrom 'orders.csv' | take ${i + 1}\n\`\`\``,
    ).join("\n\n");

    const longScript = Array.from(
      { length: 65 },
      (_, i) => `// line ${i + 1}: query note`,
    ).join("\n");

    const instance = await startDsUi({
      rootName: "tabs-demo",
      files: {
        "orders.csv": SAMPLE_ORDERS_CSV,
        "alpha.dsnb": `${longNotebook}\n`,
        "beta.ds": `${longScript}\nfrom 'orders.csv' | take 5\n`,
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await page.setViewportSize({ width: 1280, height: 700 });
      await signIn(page, instance);
      const modKey = await getBrowserModKey(page);

      // Open both files in tabs.
      await page.getByTestId("tree-row-alpha.dsnb").click();
      await expect(page.getByTestId("notebook-cell")).toHaveCount(14);
      await page.getByTestId("tree-row-beta.ds").click();
      await expect(page.getByTestId("script-editor-card")).toBeVisible();

      const tabs = page.getByTestId("open-tab");
      await expect(tabs).toHaveCount(2);
      const alphaTab = tabs.filter({ hasText: "alpha.dsnb" });
      const betaTab = tabs.filter({ hasText: "beta.ds" });

      // Switch to alpha.dsnb, scroll down, and verify saving -> saved tab states with a gated PUT.
      await alphaTab.click();
      const canvas = page.getByTestId("canvas-scroll");
      await canvas.evaluate((el) => {
        el.scrollTop = 420;
      });
      await expect
        .poll(() => canvas.evaluate((el) => el.scrollTop))
        .toBeGreaterThanOrEqual(350);
      const alphaSavedScroll = await canvas.evaluate((el) => el.scrollTop);

      let releasePut: (() => void) | null = null;
      let resolvePutStarted!: () => void;
      const putInFlight = new Promise<void>((resolve) => {
        resolvePutStarted = resolve;
      });
      let intercepted = false;
      await page.route("**/api/file", async (route) => {
        if (route.request().method() === "PUT" && !intercepted) {
          intercepted = true;
          resolvePutStarted();
          await new Promise<void>((done) => {
            releasePut = done;
          });
        }
        await route.continue();
      });

      const firstCellEditor = page
        .getByTestId("notebook-cell")
        .nth(0)
        .locator(".cm-content");
      await firstCellEditor.click();
      await page.keyboard.press("End");
      await page.keyboard.type(" // editA");
      await page.keyboard.press(`${modKey}+s`);

      await putInFlight;
      await expect(alphaTab).toHaveAttribute("data-save-status", "saving");
      await expect(alphaTab.getByTestId("tab-status-icon")).toHaveAttribute(
        "data-status",
        "saving",
      );

      releasePut!();
      await expect(alphaTab).toHaveAttribute("data-save-status", "saved");
      await page.unroute("**/api/file");

      // Re-scroll alpha.dsnb after clicking cell 0 scrolled it into view.
      await canvas.evaluate((el, y) => {
        el.scrollTop = y;
      }, alphaSavedScroll);
      await expect
        .poll(() => canvas.evaluate((el) => el.scrollTop))
        .toBe(alphaSavedScroll);

      // Switch to beta.ds, scroll to a distinct offset, and make an undoable edit.
      await betaTab.click();
      await expect(page.getByTestId("script-editor-card")).toBeVisible();
      const betaEditor = page
        .getByTestId("script-editor-card")
        .locator(".cm-content");
      await betaEditor.click();
      await page.keyboard.press("End");
      await page.keyboard.type(" // editB");
      await page.keyboard.press(`${modKey}+s`);
      await expect(betaTab).toHaveAttribute("data-save-status", "saved");

      await canvas.evaluate((el) => {
        el.scrollTop = 260;
      });
      const betaSavedScroll = await canvas.evaluate((el) => el.scrollTop);
      expect(betaSavedScroll).toBeGreaterThanOrEqual(200);

      // Switch back to alpha.dsnb -> scroll position AND undo history are preserved!
      await alphaTab.click();
      await expect
        .poll(() => canvas.evaluate((el) => el.scrollTop))
        .toBe(alphaSavedScroll);

      const alphaCell0Back = page
        .getByTestId("notebook-cell")
        .nth(0)
        .locator(".cm-content");
      await expect(alphaCell0Back).toContainText("// editA");
      await alphaCell0Back.click();
      await page.keyboard.press(`${EDITOR_MOD_KEY}+z`);
      await expect(alphaCell0Back).not.toContainText("// editA");

      // Switch back to beta.ds -> scroll position AND undo history are preserved!
      await betaTab.click();
      await expect
        .poll(() => canvas.evaluate((el) => el.scrollTop))
        .toBe(betaSavedScroll);
      const betaEditorBack = page
        .getByTestId("script-editor-card")
        .locator(".cm-content");
      await expect(betaEditorBack).toContainText("// editB");
      await betaEditorBack.click();
      await page.keyboard.press(`${EDITOR_MOD_KEY}+z`);
      await expect(betaEditorBack).not.toContainText("// editB");

      // Trigger changed-on-disk state on betaTab and verify tab reflects conflict.
      fs.writeFileSync(
        path.join(instance.workspaceDir, "beta.ds"),
        "// externally modified\n",
        "utf8",
      );
      await betaEditorBack.click();
      await page.keyboard.type("x");
      await page.keyboard.press(`${modKey}+s`);
      await expect(betaTab).toHaveAttribute("data-save-status", "conflict");

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("Scratchpad quick-preview, save warning, New Notebook, layout toggles, theme persistence & Attached Tables", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "q3-exports",
      files: {
        "orders.csv": SAMPLE_ORDERS_CSV,
        "notebooks/existing.dsnb": "# Existing\n",
        ".secret.dsnb": "# Hidden\n",
      },
      tables: {
        live_events: path.resolve(
          process.cwd(),
          "../tests/data/orders.csv",
        ),
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);

      // 1. Opens in Scratchpad with quick-preview strip & Attached Tables visible.
      await expect(page.getByTestId("open-tab")).toHaveCount(1);
      await expect(page.getByTestId("open-tab").first()).toHaveAttribute(
        "data-save-status",
        "unsaved",
      );
      await expect(page.getByTestId("quick-preview-strip")).toBeVisible();
      await expect(page.getByTestId("attached-tables-section")).toBeVisible();
      await expect(page.getByTestId("attached-table-live_events")).toBeVisible();

      // Clicking Preview inserts `from 'orders.csv' | take 100` (no execution in M4-02).
      await page.getByTestId("preview-file-orders.csv").click();
      const scratchEditor = page
        .getByTestId("notebook-cell")
        .first()
        .locator(".cm-content");
      await expect(scratchEditor).toContainText("from 'orders.csv' | take 100");
      await expect(page.getByTestId("quick-preview-strip")).toBeHidden();

      // 2. Save Scratchpad warns when selecting a subfolder, resets via "Save to root instead", and saves to disk.
      await page.getByTestId("save-scratchpad-button").click();
      await expect(page.getByTestId("save-scratchpad-dialog")).toBeVisible();
      await expect(
        page.getByTestId("scratchpad-subfolder-warning"),
      ).toBeHidden();

      await page.getByTestId("save-scratchpad-folder-select").click();
      await page.getByRole("option", { name: "notebooks/" }).click();
      await expect(
        page.getByTestId("scratchpad-subfolder-warning"),
      ).toBeVisible();
      await expect(
        page.getByTestId("scratchpad-subfolder-warning"),
      ).toContainText("'../orders.csv'");

      await page.getByTestId("save-to-root-button").click();
      await expect(
        page.getByTestId("scratchpad-subfolder-warning"),
      ).toBeHidden();

      await page
        .getByTestId("save-scratchpad-name-input")
        .fill("quick-check.dsnb");
      await page.getByTestId("save-scratchpad-submit").click();
      await expect(page.getByTestId("save-scratchpad-dialog")).toBeHidden();

      await expect(page.getByTestId("open-tab").first()).toContainText(
        "quick-check.dsnb",
      );
      await expect(page.getByTestId("open-tab").first()).toHaveAttribute(
        "data-save-status",
        "saved",
      );
      expect(
        fs.readFileSync(
          path.join(instance.workspaceDir, "quick-check.dsnb"),
          "utf8",
        ),
      ).toContain("from 'orders.csv' | take 100");

      // 3. Add and delete cells.
      await page.getByTestId("add-cell-markdown").click();
      await expect(page.getByTestId("notebook-cell")).toHaveCount(2);
      await page
        .getByTestId("notebook-cell")
        .nth(1)
        .getByTestId("delete-cell-button")
        .click();
      await expect(page.getByTestId("notebook-cell")).toHaveCount(1);

      // 4. Hidden files toggle & live filename filter.
      await expect(page.getByTestId("tree-row-.secret.dsnb")).toBeHidden();
      await page.getByTestId("toggle-hidden-files").click();
      await expect(page.getByTestId("tree-row-.secret.dsnb")).toBeVisible();

      await page.getByTestId("file-filter-input").fill("nonexistent-xyz");
      await expect(
        page.getByText("No files match “nonexistent-xyz”"),
      ).toBeVisible();
      await page.getByRole("button", { name: "Clear filter" }).click();
      await expect(page.getByTestId("tree-row-orders.csv")).toBeVisible();

      // 5. New Notebook creates a file on disk and opens it in a tab.
      await page.getByTestId("new-notebook-button").click();
      await page
        .getByTestId("new-notebook-name-input")
        .fill("fresh-analysis");
      await page.getByTestId("new-notebook-submit").click();
      await expect(page.getByTestId("open-tab")).toHaveCount(2);
      expect(
        fs.existsSync(
          path.join(instance.workspaceDir, "fresh-analysis.dsnb"),
        ),
      ).toBe(true);

      // 6. Left pane collapses via Cmd/Ctrl+B; right pane starts collapsed and toggles.
      const modKey = await getBrowserModKey(page);
      await expect(page.getByTestId("right-pane")).toBeHidden();
      await page.keyboard.press(`${modKey}+b`);
      await expect(page.getByTestId("left-pane")).toBeHidden();
      await page.keyboard.press(`${modKey}+b`);
      await expect(page.getByTestId("left-pane")).toBeVisible();

      await page.getByTestId("toggle-right-pane").click();
      await expect(page.getByTestId("right-pane")).toBeVisible();
      await page.getByTestId("close-right-pane").click();
      await expect(page.getByTestId("right-pane")).toBeHidden();

      // 7. Theme toggle persists via PATCH /api/prefs across full reload.
      expect(
        await page.evaluate(() => document.documentElement.dataset.theme),
      ).toBe("dark");
      const [themePrefsResp] = await Promise.all([
        page.waitForResponse(
          (resp) =>
            resp.request().method() === "PATCH" &&
            new URL(resp.url()).pathname === "/api/prefs",
        ),
        page.getByTestId("theme-toggle-button").click(),
      ]);
      expect(themePrefsResp.status()).toBe(200);
      await expect
        .poll(() =>
          page.evaluate(() => document.documentElement.dataset.theme),
        )
        .toBe("light");

      await page.evaluate(() => window.localStorage.clear());
      await page.reload({ waitUntil: "networkidle" });
      await expect(page.getByTestId("workspace-shell")).toBeVisible();
      expect(
        await page.evaluate(() => document.documentElement.dataset.theme),
      ).toBe("light");

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("closing tabs flushes pending edits, supports keyboard navigation, table-position insert & duplicate errors", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "edge-cases",
      files: {
        "data/orders.csv": SAMPLE_ORDERS_CSV,
        "notes.dsnb": "```ds\nfrom 'data/orders.csv' | take 1\n```\n",
        "existing.dsnb": "# Existing\n",
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);

      // Dismiss quick-preview strip on initial Scratchpad.
      await expect(page.getByTestId("quick-preview-strip")).toBeVisible();
      await page.getByTestId("dismiss-quick-preview").click();
      await expect(page.getByTestId("quick-preview-strip")).toBeHidden();

      // Open `notes.dsnb`, test table-position insertion (`from ` + Source Schema Insert -> `'data/orders.csv'`).
      await page.getByTestId("tree-row-notes.dsnb").click();
      await page.getByTestId("tree-row-data").click();
      await page.getByTestId("tree-row-data/orders.csv").click();
      await expect(page.getByTestId("inspector-source-schema")).toBeVisible();
      await page.getByRole("button", { name: "Close orders.csv" }).click();
      const editor = page.getByTestId("notebook-cell").first().locator(".cm-content");
      await editor.click();
      await page.keyboard.press(`${EDITOR_MOD_KEY}+a`);
      await page.keyboard.type("from ");
      await page.getByTestId("schema-insert-button").click();
      await expect(editor).toContainText("from 'data/orders.csv'");

      // Immediately close the tab BEFORE the 500ms debounce fires -> pending edit flushes to disk!
      await page.getByRole("button", { name: "Close notes.dsnb" }).click();
      // Closing the last tab opens a fresh Scratchpad automatically.
      await expect(page.getByTestId("open-tab")).toHaveCount(1);
      await expect(page.getByTestId("open-tab").first()).toContainText(
        "Scratchpad",
      );

      // Verify the flushed edit landed on disk and reopening shows it.
      const diskPath = path.join(instance.workspaceDir, "notes.dsnb");
      await expect
        .poll(() => fs.readFileSync(diskPath, "utf8"))
        .toContain("from 'data/orders.csv'");

      // Open two files and test ArrowRight / ArrowLeft keyboard tab switching + `+` New Scratchpad.
      await page.getByTestId("tree-row-notes.dsnb").click();
      await page.getByTestId("tree-row-existing.dsnb").click();
      await page.getByTestId("new-scratchpad-button").click();
      await expect(page.getByTestId("open-tab")).toHaveCount(3);

      const scratchTab = page
        .getByTestId("open-tab")
        .filter({ hasText: "Scratchpad" });
      await scratchTab.focus();
      await page.keyboard.press("ArrowLeft");
      await expect(
        page.getByTestId("open-tab").filter({ hasText: "existing.dsnb" }),
      ).toHaveAttribute("aria-selected", "true");
      await page.keyboard.press("ArrowLeft");
      await expect(
        page.getByTestId("open-tab").filter({ hasText: "notes.dsnb" }),
      ).toHaveAttribute("aria-selected", "true");

      // Duplicate file name in New Notebook dialog shows an inline error without closing.
      await page.getByTestId("new-notebook-button").click();
      await page
        .getByTestId("new-notebook-name-input")
        .fill("existing.dsnb");
      await page.getByTestId("new-notebook-submit").click();
      await expect(page.getByTestId("new-notebook-dialog")).toBeVisible();
      await expect(
        page.getByTestId("new-notebook-dialog").getByRole("alert"),
      ).toBeVisible();
      await page.keyboard.press("Escape");

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("edits during Save Scratchpad are preserved, conflicted tab close prompts, beforeunload guards unsaved edits, and deep expanded folders survive hidden toggle", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "deep-and-races",
      files: {
        "orders.csv": SAMPLE_ORDERS_CSV,
        "conflict.dsnb": "```ds\nfrom 'orders.csv' | take 1\n```\n",
        "d1/d2/d3/d4/d5/deep.dsnb": "# Deep notebook\n",
        "d1/d2/d3/d4/d5/.deep-hidden.dsnb": "# Deep hidden\n",
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);

      // 1. Truncated filename filter notice for folders deeper than MAX_SCAN_DEPTH (4).
      await page.getByTestId("file-filter-input").fill("deep");
      await expect(
        page.getByText(/Only loaded.*folders were searched/),
      ).toBeVisible();
      await page.getByRole("button", { name: "Clear filter" }).click();

      // Opening New Notebook triggers deeper folder discovery so `d1/d2/d3/d4/d5/` appears in the picker.
      await page.getByTestId("new-notebook-button").click();
      await page.getByTestId("new-notebook-folder-select").click();
      await expect(
        page.getByRole("option", { name: "d1/d2/d3/d4/d5/" }),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");

      // Expand down to depth 5 (`d1/d2/d3/d4/d5`) and verify toggling hidden files reloads it.
      for (const dir of [
        "d1",
        "d1/d2",
        "d1/d2/d3",
        "d1/d2/d3/d4",
        "d1/d2/d3/d4/d5",
      ]) {
        await page.getByTestId(`tree-row-${dir}`).click();
      }
      await expect(
        page.getByTestId("tree-row-d1/d2/d3/d4/d5/deep.dsnb"),
      ).toBeVisible();
      await expect(
        page.getByTestId("tree-row-d1/d2/d3/d4/d5/.deep-hidden.dsnb"),
      ).toBeHidden();

      await page.getByTestId("toggle-hidden-files").click();
      await expect(
        page.getByTestId("tree-row-d1/d2/d3/d4/d5/deep.dsnb"),
      ).toBeVisible();
      await expect(
        page.getByTestId("tree-row-d1/d2/d3/d4/d5/.deep-hidden.dsnb"),
      ).toBeVisible();

      // 2. Edits made while Save Scratchpad `POST /api/file` is in flight are reconciled & saved.
      const scratchEditor = page
        .getByTestId("notebook-cell")
        .first()
        .locator(".cm-content");
      await scratchEditor.click();
      await page.keyboard.type("from 'orders.csv' | take 5");

      let releaseCreate: (() => void) | null = null;
      let resolveCreateStarted!: () => void;
      const createInFlight = new Promise<void>((resolve) => {
        resolveCreateStarted = resolve;
      });
      await page.route("**/api/file", async (route) => {
        if (route.request().method() === "POST") {
          resolveCreateStarted();
          await new Promise<void>((done) => {
            releaseCreate = done;
          });
        }
        await route.continue();
      });

      await page.getByTestId("save-scratchpad-button").click();
      await page
        .getByTestId("save-scratchpad-name-input")
        .fill("raced-save.dsnb");
      await page.getByTestId("save-scratchpad-submit").click();
      await createInFlight;

      // Mutate the underlying CodeMirror editor text while `POST /api/file` is still in flight,
      // then wait a frame so CodeMirror's DOMObserver flushes the edit into React state before
      // releasing the in-flight create.
      await scratchEditor.evaluate((el) => {
        const textNode = el.querySelector(".cm-line");
        if (textNode) {
          textNode.textContent = `${textNode.textContent ?? ""} // typed-during-save`;
        }
      });
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );

      releaseCreate!();
      await expect(page.getByTestId("save-scratchpad-dialog")).toBeHidden();
      await page.unroute("**/api/file");

      const racedPath = path.join(instance.workspaceDir, "raced-save.dsnb");
      await expect
        .poll(() =>
          fs.existsSync(racedPath) ? fs.readFileSync(racedPath, "utf8") : "",
        )
        .toContain("// typed-during-save");
      await expect(
        page.getByTestId("open-tab").filter({ hasText: "raced-save.dsnb" }),
      ).toHaveAttribute("data-save-status", "saved");

      // 3. `beforeunload` prevents silent unload while debounced edits are pending or a Scratchpad
      // has content, allows clean unload for saved tabs and pristine Scratchpads, and closing a
      // non-empty Scratchpad prompts before discarding.
      const savedBeforeUnloadPrevented = await page.evaluate(() => {
        const ev = new Event("beforeunload", { cancelable: true });
        window.dispatchEvent(ev);
        return ev.defaultPrevented;
      });
      expect(savedBeforeUnloadPrevented).toBe(false);

      // Closing the only saved tab opens a single pristine Scratchpad, which does not block
      // `beforeunload` and is replaced silently when opening a file from the tree.
      await page.getByRole("button", { name: "Close raced-save.dsnb" }).click();
      const scratchTab = page
        .getByTestId("open-tab")
        .filter({ hasText: "Scratchpad" });
      await expect(scratchTab).toHaveCount(1);
      const pristineScratchUnloadPrevented = await page.evaluate(() => {
        const ev = new Event("beforeunload", { cancelable: true });
        window.dispatchEvent(ev);
        return ev.defaultPrevented;
      });
      expect(pristineScratchUnloadPrevented).toBe(false);

      await page.getByTestId("tree-row-conflict.dsnb").click();
      await expect(page.getByTestId("confirm-discard-dialog")).toBeHidden();
      await expect(scratchTab).toHaveCount(0);

      // A Scratchpad with content blocks `beforeunload` and asks before discarding on close.
      await page.getByTestId("new-scratchpad-button").click();
      await expect(scratchTab).toHaveCount(1);
      const freshScratchEditor = page
        .getByTestId("notebook-cell")
        .first()
        .locator(".cm-content");
      await freshScratchEditor.click();
      await page.keyboard.type("from 'orders.csv'");

      const dirtyScratchUnloadPrevented = await page.evaluate(() => {
        const ev = new Event("beforeunload", { cancelable: true });
        window.dispatchEvent(ev);
        return ev.defaultPrevented;
      });
      expect(dirtyScratchUnloadPrevented).toBe(true);

      await page.getByRole("button", { name: "Close Scratchpad" }).click();
      const scratchDiscardDialog = page.getByTestId("confirm-discard-dialog");
      await expect(scratchDiscardDialog).toBeVisible();
      await expect(scratchDiscardDialog).toContainText("never been saved");
      await expect(page.getByTestId("confirm-discard-cancel")).toBeFocused();

      // Cancel keeps the Scratchpad tab and its text intact.
      await page.getByTestId("confirm-discard-cancel").click();
      await expect(scratchDiscardDialog).toBeHidden();
      await expect(scratchTab).toHaveCount(1);
      await expect(freshScratchEditor).toContainText("from 'orders.csv'");

      // Discard & close removes the Scratchpad tab.
      await page.getByRole("button", { name: "Close Scratchpad" }).click();
      await expect(scratchDiscardDialog).toBeVisible();
      await page.getByTestId("confirm-discard-confirm").click();
      await expect(scratchDiscardDialog).toBeHidden();
      await expect(scratchTab).toHaveCount(0);

      await page.getByTestId("tree-row-conflict.dsnb").click();
      const conflictEditor = page
        .getByTestId("notebook-cell")
        .first()
        .locator(".cm-content");

      // Hold PUT /api/file so the edit cannot finish auto-saving before `beforeunload` fires
      // even if typing stalls past the 500ms debounce window.
      let releaseBeforeUnloadPut!: () => void;
      const beforeUnloadPutGate = new Promise<void>((resolve) => {
        releaseBeforeUnloadPut = resolve;
      });
      await page.route("**/api/file", async (route) => {
        if (route.request().method() === "PUT") {
          await beforeUnloadPutGate;
        }
        await route.continue();
      });

      try {
        await conflictEditor.click();
        await page.keyboard.press("End");
        await page.keyboard.type(" // unsaved-window");

        const unsavedBeforeUnloadPrevented = await page.evaluate(() => {
          const ev = new Event("beforeunload", { cancelable: true });
          window.dispatchEvent(ev);
          return ev.defaultPrevented;
        });
        expect(unsavedBeforeUnloadPrevented).toBe(true);
      } finally {
        releaseBeforeUnloadPut();
        await page.unroute("**/api/file");
      }

      // Wait for the flush triggered by `beforeunload` (or debounce) to finish cleanly.
      const conflictTab = page
        .getByTestId("open-tab")
        .filter({ hasText: "conflict.dsnb" });
      await expect(conflictTab).toHaveAttribute("data-save-status", "saved");

      // 4. Closing a conflicted tab opens an alertdialog defaulting to Cancel and discards only on confirm.
      const conflictDiskPath = path.join(
        instance.workspaceDir,
        "conflict.dsnb",
      );
      fs.writeFileSync(
        conflictDiskPath,
        "```ds\nfrom 'orders.csv' | take 77\n```\n",
        "utf8",
      );
      const modKey = await getBrowserModKey(page);
      await conflictEditor.click();
      await page.keyboard.type(" // local-conflict");
      await page.keyboard.press(`${modKey}+s`);
      await expect(page.getByTestId("conflict-banner")).toBeVisible();

      await page.getByRole("button", { name: "Close conflict.dsnb" }).click();
      const discardDialog = page.getByTestId("confirm-discard-dialog");
      await expect(discardDialog).toBeVisible();
      await expect(page.getByTestId("confirm-discard-cancel")).toBeFocused();

      // Cancel keeps the conflicted tab and its unsaved edits open.
      await page.getByTestId("confirm-discard-cancel").click();
      await expect(discardDialog).toBeHidden();
      await expect(conflictTab).toBeVisible();
      await expect(conflictEditor).toContainText("// local-conflict");

      // Confirm closes the tab without overwriting the external disk version.
      await page.getByRole("button", { name: "Close conflict.dsnb" }).click();
      await expect(discardDialog).toBeVisible();
      await page.getByTestId("confirm-discard-confirm").click();
      await expect(discardDialog).toBeHidden();
      await expect(conflictTab).toHaveCount(0);
      expect(fs.readFileSync(conflictDiskPath, "utf8")).toContain("take 77");

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("closing a tab whose pending flush hits 409 keeps the tab open, reopen cancels pending close, platform shortcuts & Scratchpad retry work, and filter clicks ignore folder toggles", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "close-and-layout",
      files: {
        "data/orders.csv": SAMPLE_ORDERS_CSV,
        "report.dsnb": "```ds\nfrom 'data/orders.csv' | take 1\n```\n",
      },
    });

    try {
      await page.clock.install();
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);

      // 1. Clicking a folder while filename filter is active does not change its expanded state.
      await expect(page.getByTestId("tree-row-data/orders.csv")).toBeHidden();
      await page.getByTestId("file-filter-input").fill("orders");
      await expect(page.getByTestId("tree-row-data/orders.csv")).toBeVisible();
      await page.getByTestId("tree-row-data").click();
      await page.getByRole("button", { name: "Clear file filter" }).click();
      await expect(page.getByTestId("tree-row-data/orders.csv")).toBeHidden();

      // 2. Non-QWERTY shortcut (logical `b` on a different physical `code`) toggles left pane,
      // strictly honoring the platform modifier (never hijacking the opposite modifier) and
      // skipping while modal dialogs are open.
      const modKey = await getBrowserModKey(page);
      const isMac = modKey === "Meta";
      await page.evaluate((mac) => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "b",
            code: "KeyX",
            metaKey: mac,
            ctrlKey: !mac,
            bubbles: true,
            cancelable: true,
          }),
        );
      }, isMac);
      await expect(page.getByTestId("left-pane")).toBeHidden();
      await page.evaluate((mac) => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "b",
            code: "KeyX",
            metaKey: mac,
            ctrlKey: !mac,
            bubbles: true,
            cancelable: true,
          }),
        );
      }, isMac);
      await expect(page.getByTestId("left-pane")).toBeVisible();

      // Opposite modifier (e.g. Ctrl+B on macOS or Meta+B on Windows/Linux) must NOT toggle the sidebar.
      await page.evaluate((mac) => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "b",
            code: "KeyB",
            ctrlKey: mac,
            metaKey: !mac,
            bubbles: true,
            cancelable: true,
          }),
        );
      }, isMac);
      await expect(page.getByTestId("left-pane")).toBeVisible();

      // Shortcuts must not toggle sidebars while a modal dialog is open.
      await page.getByTestId("new-notebook-button").click();
      await expect(page.getByTestId("new-notebook-dialog")).toBeVisible();
      await page.keyboard.press(`${modKey}+b`);
      await expect(page.getByTestId("left-pane")).toBeVisible();
      await page.keyboard.press("Escape");

      // 3. Save Scratchpad converts the tab once `createFile` succeeds (no orphan file on disk),
      // surfaces an auto-save init error banner if the fallback `GET` fails, and recovers on Retry.
      await page.route("**/api/file**", async (route) => {
        const req = route.request();
        if (req.method() === "POST") {
          const resp = await route.fetch();
          const json = (await resp.json()) as Record<string, unknown>;
          delete json.version;
          await route.fulfill({
            status: resp.status(),
            headers: resp.headers(),
            contentType: "application/json",
            body: JSON.stringify(json),
          });
          return;
        }
        if (req.method() === "GET" && req.url().includes("broken.q1.dsnb")) {
          await route.fulfill({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify({ error: "simulated read failure" }),
          });
          return;
        }
        await route.continue();
      });

      await page.getByTestId("save-scratchpad-button").click();
      // Also exercises dotted name without `.dsnb` -> becomes `broken.q1.dsnb`.
      await page.getByTestId("save-scratchpad-name-input").fill("broken.q1");
      await page.getByTestId("save-scratchpad-submit").click();
      await expect(page.getByTestId("save-scratchpad-dialog")).toBeHidden();
      await page.unroute("**/api/file**");

      // Tab points to the created file on disk with error status (never falsely "saved") and Retry banner.
      const brokenTab = page
        .getByTestId("open-tab")
        .filter({ hasText: "broken.q1.dsnb" });
      await expect(brokenTab).toBeVisible();
      await expect(brokenTab).toHaveAttribute("data-save-status", "error");
      await expect(page.getByTestId("save-error-banner")).toContainText(
        "Created broken.q1.dsnb, but could not start auto-save.",
      );
      await page.getByTestId("retry-save-button").click();
      await expect(page.getByTestId("save-error-banner")).toBeHidden();
      await expect(brokenTab).toHaveAttribute("data-save-status", "saved");

      // 4. Reopening a tab while its close flush is in flight cancels the pending close.
      await page.getByTestId("tree-row-report.dsnb").click();
      const reportEditor = page
        .getByTestId("notebook-cell")
        .first()
        .locator(".cm-content");
      await expect(reportEditor).toContainText("from 'data/orders.csv'");

      let releaseClosePut: (() => void) | null = null;
      let resolveClosePutStarted!: () => void;
      const closePutInFlight = new Promise<void>((resolve) => {
        resolveClosePutStarted = resolve;
      });
      await page.route("**/api/file", async (route) => {
        if (route.request().method() === "PUT" && !releaseClosePut) {
          resolveClosePutStarted();
          await new Promise<void>((done) => {
            releaseClosePut = done;
          });
        }
        await route.continue();
      });

      await reportEditor.click();
      await page.keyboard.press("End");
      await page.keyboard.type(" // reopen-cancels-close");
      await page.getByRole("button", { name: "Close report.dsnb" }).click();
      await closePutInFlight;

      // Reopen the same file from the tree while the close flush is still in flight.
      await page.getByTestId("tree-row-report.dsnb").click();
      releaseClosePut!();

      const reportTab = page
        .getByTestId("open-tab")
        .filter({ hasText: "report.dsnb" });
      await expect(reportTab).toBeVisible();
      await expect(reportTab).toHaveAttribute("data-save-status", "saved");
      await page.unroute("**/api/file");
      await expect(reportEditor).toContainText("// reopen-cancels-close");

      // 5. Closing a tab within the 500ms debounce when disk changed externally hits 409 and
      // keeps the tab open with the conflict banner and preserved local edits.
      // Pause the browser clock so the 500ms auto-save debounce cannot fire before Close, and
      // mutate the file on disk right as the close-triggered PUT arrives so the FS watcher cannot
      // race ahead of the close click.
      await page.clock.pauseAt(Date.now());
      let mutatedForCloseConflict = false;
      await page.route("**/api/file", async (route) => {
        if (route.request().method() === "PUT" && !mutatedForCloseConflict) {
          mutatedForCloseConflict = true;
          fs.writeFileSync(
            path.join(instance.workspaceDir, "report.dsnb"),
            "```ds\nfrom 'data/orders.csv' | take 999\n```\n",
            "utf8",
          );
        }
        await route.continue();
      });
      try {
        await reportEditor.click();
        await page.keyboard.press("End");
        await page.keyboard.type(" // keep-me-on-close");

        const closePutRespPromise = page.waitForResponse(
          (resp) =>
            resp.request().method() === "PUT" &&
            new URL(resp.url()).pathname === "/api/file",
        );
        await page.getByRole("button", { name: "Close report.dsnb" }).click();
        const closePutResp = await closePutRespPromise;
        expect(closePutResp.status()).toBe(409);

        // Tab must remain open with conflict banner and local edit intact.
        await expect(reportTab).toBeVisible();
        await expect(reportTab).toHaveAttribute("data-save-status", "conflict");
        await expect(page.getByTestId("conflict-banner")).toBeVisible();
        await expect(reportEditor).toContainText("// keep-me-on-close");
      } finally {
        await page.unroute("**/api/file");
        await page.clock.resume();
      }

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });
});

test.describe("M4-02 visual-regression baselines (both themes @ 1280 & 1440)", () => {
  const captureDir = process.env.DS_CAPTURE_SCREENSHOTS;

  const VISUAL_NOTEBOOK = [
    "# Monthly revenue by region",
    "",
    "Revenue from completed orders joined to the customer master. Source extracts live in `data/`.",
    "",
    "```ds",
    "let orders = from '../data/orders.csv'",
    "| where amount > 0;",
    "let customers = from '../data/customers.csv';",
    "```",
    "",
    "```ds",
    "from orders",
    "| join kind = inner customers on customer_id",
    "| summarize revenue = sum(amount), orders = count() by region",
    "| sort by revenue desc",
    "```",
    "",
  ].join("\n");

  for (const theme of ["dark", "light"] as const) {
    for (const [width, height] of [
      [1280, 800],
      [1440, 900],
    ] as const) {
      test(`visual: shell workspace, scratchpad & conflict (${theme} @ ${width}x${height})`, async ({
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
            "data/events_2026-09-30_export_from_segment_full.ndjson":
              '{"id":1}\n',
            "notebooks/sales.dsnb": VISUAL_NOTEBOOK,
            "notebooks/adhoc_revenue_checks.ds":
              "from '../data/orders.csv' | take 20\n",
            "README.md": "# Analytics workspace\n",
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

          // Expand tree folders so the tree shows nested hierarchy cleanly.
          await page.getByTestId("tree-row-data").click();
          await page.getByTestId("tree-row-notebooks").click();
          await expect(page.getByTestId("quick-preview-strip")).toBeVisible();

          // 1. Scratchpad empty state
          if (captureDir) {
            fs.mkdirSync(captureDir, { recursive: true });
            await page.screenshot({
              path: path.join(
                captureDir,
                `shell-scratchpad-${theme}-${width}.png`,
              ),
              animations: "disabled",
            });
          }
          if (shouldAssertBaseline) {
            await expect(page).toHaveScreenshot(
              `shell-scratchpad-${theme}-${width}.png`,
            );
          }

          // 2. Tree + multi-cell notebook + multiple tabs
          await page.getByTestId("tree-row-notebooks/sales.dsnb").click();
          await expect(page.getByTestId("notebook-cell")).toHaveCount(3);
          await page
            .getByTestId("tree-row-notebooks/adhoc_revenue_checks.ds")
            .click();
          await page
            .getByTestId("open-tab")
            .filter({ hasText: "sales.dsnb" })
            .click();
          await expect(page.getByTestId("notebook-cell")).toHaveCount(3);

          if (captureDir) {
            await page.screenshot({
              path: path.join(
                captureDir,
                `shell-workspace-${theme}-${width}.png`,
              ),
              animations: "disabled",
            });
          }
          if (shouldAssertBaseline) {
            await expect(page).toHaveScreenshot(
              `shell-workspace-${theme}-${width}.png`,
            );
          }

          // 3. Conflict banner (409)
          fs.writeFileSync(
            path.join(instance.workspaceDir, "notebooks", "sales.dsnb"),
            `${VISUAL_NOTEBOOK}\n// external change\n`,
            "utf8",
          );
          const cell2 = page
            .getByTestId("notebook-cell")
            .nth(2)
            .locator(".cm-content");
          const visualModKey = await getBrowserModKey(page);
          await cell2.click();
          await page.keyboard.press("End");
          await page.keyboard.type(" // draft");
          await page.keyboard.press(`${visualModKey}+s`);
          await expect(page.getByTestId("conflict-banner")).toBeVisible();

          if (captureDir) {
            await page.screenshot({
              path: path.join(
                captureDir,
                `shell-conflict-${theme}-${width}.png`,
              ),
              animations: "disabled",
            });
          }
          if (shouldAssertBaseline) {
            await expect(page).toHaveScreenshot(
              `shell-conflict-${theme}-${width}.png`,
            );
          }
        } finally {
          await instance.stop();
        }
      });
    }
  }
});
