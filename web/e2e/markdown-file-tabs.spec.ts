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

/** CodeMirror editing modifier (select-all / undo) follows the host OS in Playwright Chromium. */
const EDITOR_MOD_KEY = process.platform === "darwin" ? "Meta" : "Control";

const SAMPLE_ORDERS_CSV =
  "order_id,customer_id,amount\n1,c-001,120.5\n2,c-002,89.0\n";

const SAMPLE_README_MD = [
  "# Quarterly Revenue Handbook",
  "",
  "This workspace tracks **monthly revenue** and `order_id` totals. See [reference](https://example.com).",
  "",
  "## Metrics",
  "",
  "| Region | Revenue |",
  "| --- | ---: |",
  "| EMEA | 1250.5 |",
  "| APAC | 980.0 |",
  "",
  "- [x] Reconciled orders",
  "- [ ] Published Q2 summary",
  "",
  "## Sample Query",
  "",
  "```ds",
  "from 'orders.csv'",
  "| summarize total = sum(amount) by customer_id",
  "```",
  "",
  "![Remote blocked](https://tracker.example/pixel.png)",
  "![Relative blocked](./diagram.png)",
  "![SVG blocked](data:image/svg+xml;base64,PHN2Zy8+)",
  "![Inline PNG](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=)",
  "",
].join("\n");

const PARITY_SOURCE = [
  "# Shared Markdown Parity",
  "",
  "Body with **bold**, *italic*, and `inline_code`.",
  "",
  "| Col A | Col B |",
  "| --- | --- |",
  "| 1 | 2 |",
  "",
  "- [x] Checked",
  "- [ ] Pending",
  "",
  "```json",
  '{"ok": true}',
  "```",
].join("\n");

const SAMPLE_CRLF_MD =
  "# Windows doc\r\n\r\nFirst line\r\nSecond line\r\n\r\n## Lower section\r\n\r\nDetails after heading.\r\n";

test.describe("M4-27 Markdown file tabs (real ds ui)", () => {
  test("opens .md rendered by default, renders ```ds as plain code block with no Run, matches notebook cell rendering, and focuses already-open tabs", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "markdown-tabs-demo",
      files: {
        "orders.csv": SAMPLE_ORDERS_CSV,
        "README.md": SAMPLE_README_MD,
        "parity.md": `${PARITY_SOURCE}\n`,
        "parity.dsnb": `${PARITY_SOURCE}\n`,
        "notes.txt": "Plain text file\n",
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      const checkRequests: string[] = [];
      page.on("request", (req) => {
        if (req.url().includes("/api/check")) {
          checkRequests.push(req.postData() ?? "");
        }
      });

      await signIn(page, instance);
      await expect(page.getByTestId("workspace-shell")).toBeVisible();

      // `.md` row is classified as `markdown`, un-dimmed, and displays `MD` extension badge.
      const readmeRow = page.getByTestId("tree-row-README.md");
      await expect(readmeRow).toHaveAttribute("data-entry-kind", "markdown");
      await expect(readmeRow).toContainText("README");
      await expect(readmeRow).toContainText(/md/i);

      // 1. Single-clicking `.md` opens it rendered by default with no `/api/check` and no Run controls.
      checkRequests.length = 0;
      await readmeRow.click();
      const mdCard = page.getByTestId("markdown-file-card");
      await expect(mdCard).toBeVisible();
      await expect(mdCard).toHaveAttribute("data-editing", "false");
      await expect(mdCard).toHaveAttribute("data-readonly", "false");

      const rendered = mdCard.getByTestId("markdown-rendered");
      await expect(rendered.locator("h1")).toHaveText(
        "Quarterly Revenue Handbook",
      );
      await expect(rendered.locator("table tbody tr")).toHaveCount(2);
      await expect(
        rendered.locator('input[type="checkbox"]'),
      ).toHaveCount(2);

      // 2. ```ds fence renders as a plain code block with no Run button anywhere.
      await expect(rendered.locator("pre code.language-ds")).toContainText(
        "from 'orders.csv'",
      );
      await expect(page.getByTestId("run-all-button")).toHaveCount(0);
      await expect(page.getByTestId("cell-run-button")).toHaveCount(0);
      await expect(page.getByTestId("script-run-button")).toHaveCount(0);
      await expect(page.getByTestId("cell-kind-switch")).toHaveCount(0);
      expect(checkRequests).toEqual([]);

      // Image sanitization matches notebook Markdown cells: remote/relative/SVG blocked, PNG kept.
      await expect(rendered.locator("img")).toHaveCount(1);
      await expect(rendered.locator("img")).toHaveAttribute(
        "src",
        /^data:image\/png;base64,/,
      );

      // 3. Clicking `README.md` again focuses its already-open tab instead of opening a second one.
      await page.getByTestId("tree-row-notes.txt").click();
      await expect(page.getByTestId("open-tab")).toHaveCount(2);
      await readmeRow.click();
      await expect(page.getByTestId("open-tab")).toHaveCount(2);
      await expect(
        page.locator('[data-testid="open-tab"][data-tab-path="README.md"]'),
      ).toHaveAttribute("aria-selected", "true");

      // 4. Parity check: `.md` file tab and `.dsnb` notebook Markdown cell render the same source identically.
      await page.getByTestId("tree-row-parity.md").click();
      const fileHtml = await page
        .getByTestId("markdown-file-card")
        .getByTestId("markdown-rendered")
        .innerHTML();

      await page.getByTestId("tree-row-parity.dsnb").click();
      const cellHtml = await page
        .getByTestId("notebook-cell")
        .first()
        .getByTestId("markdown-rendered")
        .innerHTML();
      expect(fileHtml).toBe(cellHtml);

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("pencil -> edit -> check saves edits, Esc and Cmd/Ctrl+Enter render, Shift+Enter stays in editor, close flushes before debounce, and CRLF is preserved", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "markdown-edit-demo",
      files: {
        "guide.md": "# Initial Heading\n\nOriginal paragraph.\n",
        "close-flush.md": "# Before close\n",
        "windows.md": SAMPLE_CRLF_MD,
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);
      const modKey = await getBrowserModKey(page);

      const guidePath = path.join(instance.workspaceDir, "guide.md");
      const closeFlushPath = path.join(instance.workspaceDir, "close-flush.md");
      const windowsPath = path.join(instance.workspaceDir, "windows.md");

      // 1. Open `guide.md`, click pencil -> edit in CodeMirror (markdown highlighting) -> click check.
      await page.getByTestId("tree-row-guide.md").click();
      const mdCard = page.getByTestId("markdown-file-card");
      await expect(mdCard.getByTestId("markdown-rendered").locator("h1")).toHaveText(
        "Initial Heading",
      );

      await mdCard.getByTestId("markdown-edit-button").click();
      await expect(mdCard).toHaveAttribute("data-editing", "true");
      await expect(page.getByTestId("cell-kind-switch")).toHaveCount(0);

      const cmEditor = mdCard.getByTestId("cm-editor");
      await expect(cmEditor).toHaveAttribute("data-editor-language", "markdown");
      // Markdown syntax highlighting renders styled spans inside CodeMirror.
      await expect
        .poll(() => cmEditor.locator(".cm-line span").count())
        .toBeGreaterThan(0);

      const cmContent = cmEditor.locator(".cm-content");
      await cmContent.click();
      await page.keyboard.press(`${EDITOR_MOD_KEY}+a`);
      await page.keyboard.type("# Updated Heading\n\nEdited body text.\n");

      // Clicking check returns to rendered view showing the edits, and debounced auto-save writes disk.
      await mdCard.getByTestId("markdown-render-button").click();
      await expect(mdCard).toHaveAttribute("data-editing", "false");
      await expect(mdCard.getByTestId("markdown-rendered").locator("h1")).toHaveText(
        "Updated Heading",
      );
      await expect(mdCard.getByTestId("markdown-rendered")).toContainText(
        "Edited body text.",
      );
      await expect
        .poll(() => fs.readFileSync(guidePath, "utf8"))
        .toBe("# Updated Heading\n\nEdited body text.\n");
      await expect(
        page.locator('[data-testid="open-tab"][data-tab-path="guide.md"]'),
      ).toHaveAttribute("data-save-status", "saved");

      // 2. Esc returns to rendered view.
      await mdCard.getByTestId("markdown-edit-button").click();
      await expect(mdCard).toHaveAttribute("data-editing", "true");
      await page.keyboard.press("Escape");
      await expect(mdCard).toHaveAttribute("data-editing", "false");

      // 3. Shift+Enter does NOT render/advance; Cmd/Ctrl+Enter returns to rendered view.
      await mdCard.getByTestId("markdown-edit-button").click();
      await expect(mdCard).toHaveAttribute("data-editing", "true");
      await page.keyboard.press("Shift+Enter");
      await expect(mdCard).toHaveAttribute("data-editing", "true");
      await page.keyboard.press(`${EDITOR_MOD_KEY}+Enter`);
      await expect(mdCard).toHaveAttribute("data-editing", "false");

      // 4. Editing and closing the tab before the debounce fires still saves the edit.
      await page.getByTestId("tree-row-close-flush.md").click();
      await mdCard.getByTestId("markdown-edit-button").click();
      const closeCm = mdCard.getByTestId("cm-editor").locator(".cm-content");
      await closeCm.click();
      await page.keyboard.press(`${EDITOR_MOD_KEY}+a`);
      await page.keyboard.type("# Saved on close before debounce\n");
      const closeTab = page.locator(
        '[data-testid="open-tab"][data-tab-path="close-flush.md"]',
      );
      await closeTab.getByTestId("tab-close-button").click();
      await expect(closeTab).toHaveCount(0);
      expect(fs.readFileSync(closeFlushPath, "utf8")).toBe(
        "# Saved on close before debounce\n",
      );

      // 5. Opening a CRLF `.md` file: Outline jump in edit mode before editing lands at the exact
      //    heading start (no CRLF overshoot), and editing preserves CRLF line endings on disk.
      await page.getByTestId("tree-row-windows.md").click();
      await mdCard.getByTestId("markdown-edit-button").click();
      await expect(mdCard).toHaveAttribute("data-editing", "true");
      await page.getByTestId("toggle-right-pane").click();
      await page.getByTestId("inspector-tab-outline").click();
      const crlfOutlineItems = page
        .getByTestId("inspector-outline")
        .getByTestId("outline-item");
      await expect(crlfOutlineItems).toHaveCount(2);
      await crlfOutlineItems.nth(1).click();
      await expect
        .poll(() =>
          page.evaluate(() => {
            const sel = window.getSelection();
            const node = sel?.anchorNode;
            const el =
              node instanceof Element ? node : (node?.parentElement ?? null);
            const line = el?.closest(".cm-line");
            if (!line || !sel?.anchorNode) {
              return { lineText: "", offsetInLine: -1 };
            }
            const range = document.createRange();
            range.setStart(line, 0);
            range.setEnd(sel.anchorNode, sel.anchorOffset);
            return {
              lineText: line.textContent ?? "",
              offsetInLine: range.toString().length,
            };
          }),
        )
        .toEqual({ lineText: "## Lower section", offsetInLine: 0 });
      await page.getByTestId("close-right-pane").click();

      const winCm = mdCard.getByTestId("cm-editor").locator(".cm-content");
      await winCm.click();
      await page.keyboard.press(`${EDITOR_MOD_KEY}+a`);
      await page.keyboard.type(
        "# Windows doc\n\nFirst line\nSecond line\nThird line\n",
      );
      await page.keyboard.press(`${modKey}+s`);
      await expect
        .poll(() => fs.readFileSync(windowsPath, "utf8"))
        .toBe("# Windows doc\r\n\r\nFirst line\r\nSecond line\r\nThird line\r\n");

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("handles read-only hidden .md files, external 409 conflicts, keyboard open, Quick Open, Outline headings, and unprobed .md entries", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "markdown-extra-demo",
      files: {
        "README.md": "# Overview\n\n## Details\n\nOriginal disk text.\n",
        "notes.md": "# Keyboard Notes\n",
        "cloud.md": "# Cloud Placeholder Doc\n\nLoaded on demand.\n",
        "cloud-bin.md": Buffer.from("# Bad\0binary\n"),
        ".github/CONTRIBUTING.md": "# Contributing\n\nRead-only hidden doc.\n",
      },
    });

    try {
      const monitor = await attachCspMonitor(page);

      // Simulate `GET /api/files` returning `cloud.md` and `cloud-bin.md` as unprobed `other`
      // (`probed: false`, matching macOS `SF_DATALESS` or >1,000-file listings, M4-31).
      await page.route("**/api/files**", async (route) => {
        const response = await route.fetch();
        const json = (await response.json()) as {
          dir: string;
          entries: Array<{
            name: string;
            path: string;
            kind: string;
            isHidden: boolean;
            probed?: boolean;
          }>;
        };
        for (const entry of json.entries) {
          if (entry.path === "cloud.md" || entry.path === "cloud-bin.md") {
            entry.kind = "other";
            entry.probed = false;
          }
        }
        await route.fulfill({ response, json });
      });

      await signIn(page, instance);
      const modKey = await getBrowserModKey(page);

      // 1. Keyboard open in File Explorer: `Enter` and `Space` open `.md` files.
      const readmeRow = page.getByTestId("tree-row-README.md");
      await readmeRow.focus();
      await page.keyboard.press("Enter");
      await expect(
        page.locator('[data-testid="open-tab"][data-tab-path="README.md"]'),
      ).toHaveAttribute("aria-selected", "true");
      await expect(
        page.getByTestId("markdown-file-card").getByTestId("markdown-rendered"),
      ).toContainText("Original disk text.");

      const notesRow = page.getByTestId("tree-row-notes.md");
      await notesRow.focus();
      await page.keyboard.press(" ");
      await expect(
        page.locator('[data-testid="open-tab"][data-tab-path="notes.md"]'),
      ).toHaveAttribute("aria-selected", "true");
      await expect(
        page.getByTestId("markdown-file-card").getByTestId("markdown-rendered"),
      ).toContainText("Keyboard Notes");

      // 2. Quick Open (`Cmd/Ctrl+P`) finds Markdown files and focuses already-open tabs (M4-05).
      await page.keyboard.press(`${modKey}+p`);
      await expect(page.getByTestId("quick-open-modal")).toBeVisible();
      await page.getByTestId("quick-open-input").fill("README.md");
      const quickRow = page.locator(
        '[data-testid="quick-open-row"][data-item-id="file:README.md"]',
      );
      await expect(quickRow).toBeVisible();
      await expect(quickRow.getByTestId("quick-open-open-tag")).toHaveText(
        "open",
      );
      await page.keyboard.press("Enter");
      await expect(
        page.locator('[data-testid="open-tab"][data-tab-path="README.md"]'),
      ).toHaveAttribute("aria-selected", "true");
      await expect(page.getByTestId("open-tab")).toHaveCount(2);

      // 3. Outline inspector lists Markdown headings, uses Markdown empty-filter copy, and jumps in rendered & edit modes.
      await page.getByTestId("toggle-right-pane").click();
      await page.getByTestId("inspector-tab-outline").click();
      const outlineItems = page
        .getByTestId("inspector-outline")
        .getByTestId("outline-item");
      await expect(outlineItems).toHaveCount(2);
      await expect(outlineItems.nth(0)).toContainText("Overview");
      await expect(outlineItems.nth(1)).toContainText("Details");
      await expect(page.getByTestId("outline-footer")).toContainText(
        "2 headings",
      );
      await page.getByTestId("outline-filter-input").fill("no-such-heading");
      await expect(page.getByTestId("inspector-outline")).toContainText(
        "Try a different heading.",
      );
      await page.getByTestId("outline-filter-input").fill("");
      await expect(outlineItems).toHaveCount(2);

      // Jump in rendered mode.
      await outlineItems.nth(1).click();
      await expect(
        page
          .getByTestId("markdown-file-card")
          .getByTestId("markdown-rendered")
          .locator("h2", { hasText: "Details" }),
      ).toBeInViewport();

      // Jump in edit mode moves CodeMirror caret onto the target heading line.
      const outlineMdCard = page.getByTestId("markdown-file-card");
      await outlineMdCard.getByTestId("markdown-edit-button").click();
      await expect(outlineMdCard).toHaveAttribute("data-editing", "true");
      await outlineItems.nth(1).click();
      await expect
        .poll(() =>
          page.evaluate(() => {
            const sel = window.getSelection();
            const node = sel?.anchorNode;
            const el =
              node instanceof Element ? node : (node?.parentElement ?? null);
            return el?.closest(".cm-line")?.textContent ?? "";
          }),
        )
        .toBe("## Details");
      await outlineMdCard.getByTestId("markdown-render-button").click();
      await expect(outlineMdCard).toHaveAttribute("data-editing", "false");
      await page.getByTestId("close-right-pane").click();

      // 4. External change on disk shows the conflict banner on `.md` tabs.
      const readmeDiskPath = path.join(instance.workspaceDir, "README.md");
      fs.writeFileSync(
        readmeDiskPath,
        "# Overview\n\n## Details\n\nChanged externally on disk.\n",
        "utf8",
      );
      await expect(page.getByTestId("conflict-banner")).toBeVisible();
      await page.getByTestId("conflict-reload-button").click();
      await expect(page.getByTestId("conflict-banner")).toHaveCount(0);
      await expect(
        page.getByTestId("markdown-file-card").getByTestId("markdown-rendered"),
      ).toContainText("Changed externally on disk.");

      // 5. Read-only hidden `.md` file has no pencil, shows read-only note, and ignores clicks.
      await page.getByTestId("toggle-hidden-files").click();
      await page.getByTestId("tree-row-.github").click();
      await page.getByTestId("tree-row-.github/CONTRIBUTING.md").click();
      const roCard = page.getByTestId("markdown-file-card");
      await expect(roCard).toHaveAttribute("data-readonly", "true");
      await expect(roCard.getByTestId("markdown-readonly-badge")).toContainText(
        "Read-only",
      );
      await expect(roCard.getByTestId("markdown-readonly-note")).toContainText(
        "hidden or system paths",
      );
      await expect(roCard.getByTestId("markdown-edit-button")).toHaveCount(0);
      await roCard.getByTestId("markdown-rendered").click();
      await expect(roCard).toHaveAttribute("data-editing", "false");
      await expect(roCard.getByTestId("cm-editor")).toHaveCount(0);

      // 6. Unprobed `.md` (`probed: false`): binary shows 422 toast without opening a tab; valid opens rendered.
      await page.getByTestId("tree-row-cloud-bin.md").click();
      await expect(page.getByRole("alert")).toContainText(/NUL/i);
      await expect(
        page.locator('[data-testid="open-tab"][data-tab-path="cloud-bin.md"]'),
      ).toHaveCount(0);

      await page.getByTestId("tree-row-cloud.md").click();
      await expect(
        page.locator('[data-testid="open-tab"][data-tab-path="cloud.md"]'),
      ).toHaveAttribute("aria-selected", "true");
      await expect(
        page.locator('[data-testid="open-tab"][data-tab-path="cloud.md"]'),
      ).toHaveAttribute("data-tab-kind", "markdown");
      await expect(
        page.getByTestId("markdown-file-card").getByTestId("markdown-rendered"),
      ).toContainText("Cloud Placeholder Doc");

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
      test(`visual: markdown file tabs rendered, edit, and read-only (${theme} @ ${width}x${height})`, async ({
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
            "data/orders.csv": SAMPLE_ORDERS_CSV,
            "README.md": SAMPLE_README_MD,
            "notes.txt": "Plain text notes\n",
            ".github/CONTRIBUTING.md":
              "# Contributing\n\nPlease run `cargo test --workspace` before opening a PR.\n",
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

          // 1. Rendered Markdown file tab (`README.md`)
          await page.getByTestId("tree-row-README.md").click();
          const mdCard = page.getByTestId("markdown-file-card");
          await expect(mdCard.getByTestId("markdown-rendered")).toBeVisible();

          if (captureDir) {
            fs.mkdirSync(captureDir, { recursive: true });
            await page.screenshot({
              path: path.join(
                captureDir,
                `markdown-file-tab-${theme}-${width}.png`,
              ),
              animations: "disabled",
            });
          }
          if (shouldAssertBaseline) {
            await expect(page).toHaveScreenshot(
              `markdown-file-tab-${theme}-${width}.png`,
            );
          }

          // 2. Edit mode Markdown file tab (`README.md`)
          await mdCard.getByTestId("markdown-edit-button").click();
          await expect(mdCard.getByTestId("cm-editor")).toBeVisible();

          if (captureDir) {
            await page.screenshot({
              path: path.join(
                captureDir,
                `markdown-file-edit-${theme}-${width}.png`,
              ),
              animations: "disabled",
            });
          }
          if (shouldAssertBaseline) {
            await expect(page).toHaveScreenshot(
              `markdown-file-edit-${theme}-${width}.png`,
            );
          }

          // 3. Read-only hidden Markdown file tab (`.github/CONTRIBUTING.md`)
          await page.getByTestId("toggle-hidden-files").click();
          await page.getByTestId("tree-row-.github").click();
          await page.getByTestId("tree-row-.github/CONTRIBUTING.md").click();
          await expect(
            page.getByTestId("markdown-readonly-note"),
          ).toBeVisible();

          if (captureDir) {
            await page.screenshot({
              path: path.join(
                captureDir,
                `markdown-file-readonly-${theme}-${width}.png`,
              ),
              animations: "disabled",
            });
          }
          if (shouldAssertBaseline) {
            await expect(page).toHaveScreenshot(
              `markdown-file-readonly-${theme}-${width}.png`,
            );
          }
        } finally {
          await instance.stop();
        }
      });
    }
  }
});
