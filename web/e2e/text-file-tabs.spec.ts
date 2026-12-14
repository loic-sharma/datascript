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
  "order_id,customer_id,amount\n1,c-001,120.5\n2,c-002,89.0\n";

const SAMPLE_NOTEBOOK = [
  "# Sales overview",
  "",
  "```ds",
  "from 'orders.csv' | take 5",
  "```",
  "",
].join("\n");

const SAMPLE_SCRIPT = "from 'orders.csv' | take 3\n";

const SAMPLE_YAML = [
  "service: analytics-worker",
  "retries: 3",
  "features:",
  "  - streaming",
  "  - auto_save",
  "",
].join("\n");

const SAMPLE_TXT = "Release notes\nLine two\n";

const SAMPLE_CRLF_TXT = "alpha\r\nbeta\r\ngamma\r\n";

test.describe("M4-26 plain text file tabs (real ds ui)", () => {
  test("opens .txt and .yaml as plain text with no highlighting/check/run, focuses already-open tabs, keeps .ds/.dsnb working, and opens empty files", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "text-tabs-demo",
      files: {
        "orders.csv": SAMPLE_ORDERS_CSV,
        "analysis.dsnb": SAMPLE_NOTEBOOK,
        "adhoc.ds": SAMPLE_SCRIPT,
        "notes.txt": SAMPLE_TXT,
        "config.yaml": SAMPLE_YAML,
        "empty.txt": "",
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

      // Verify `.txt`, `.yaml`, and empty `.txt` are classified as `text` and un-dimmed.
      await expect(page.getByTestId("tree-row-notes.txt")).toHaveAttribute(
        "data-entry-kind",
        "text",
      );
      await expect(page.getByTestId("tree-row-config.yaml")).toHaveAttribute(
        "data-entry-kind",
        "text",
      );
      await expect(page.getByTestId("tree-row-empty.txt")).toHaveAttribute(
        "data-entry-kind",
        "text",
      );

      // 1. Clicking `.txt` opens it as plain text with no highlighting and no Run button.
      checkRequests.length = 0;
      await page.getByTestId("tree-row-notes.txt").click();
      await expect(page.getByTestId("text-editor-card")).toBeVisible();
      const txtEditor = page.getByTestId("cm-editor");
      await expect(txtEditor).toHaveAttribute("data-editor-language", "plain");
      await expect(txtEditor.locator(".cm-content")).toContainText(
        "Release notes",
      );
      await expect(page.getByTestId("run-all-button")).toHaveCount(0);
      // No syntax-highlighting token classes (e.g. `ͼ` generated highlight tags) inside plain editor.
      const styledTokenCount = await txtEditor
        .locator(".cm-line span")
        .count();
      expect(styledTokenCount).toBe(0);

      // 2. Clicking `.yaml` opens a second tab as plain text with no highlighting.
      await page.getByTestId("tree-row-config.yaml").click();
      await expect(page.getByTestId("open-tab")).toHaveCount(2);
      const yamlEditor = page.getByTestId("cm-editor");
      await expect(yamlEditor).toHaveAttribute("data-editor-language", "plain");
      await expect(yamlEditor.locator(".cm-content")).toContainText(
        "service: analytics-worker",
      );
      await expect(page.getByTestId("run-all-button")).toHaveCount(0);
      expect(await yamlEditor.locator(".cm-line span").count()).toBe(0);
      expect(checkRequests).toEqual([]);

      // 3. Clicking `notes.txt` again focuses the already-open tab instead of opening a duplicate.
      await page.getByTestId("tree-row-notes.txt").click();
      await expect(page.getByTestId("open-tab")).toHaveCount(2);
      const notesTab = page.locator(
        '[data-testid="open-tab"][data-tab-path="notes.txt"]',
      );
      await expect(notesTab).toHaveAttribute("aria-selected", "true");
      await expect(page.getByTestId("cm-editor").locator(".cm-content")).toContainText(
        "Release notes",
      );

      // 4. Empty file opens as plain text and is editable.
      await page.getByTestId("tree-row-empty.txt").click();
      await expect(page.getByTestId("open-tab")).toHaveCount(3);
      await expect(page.getByTestId("text-editor-card")).toBeVisible();
      await expect(page.getByTestId("cm-editor")).toHaveAttribute(
        "data-editor-language",
        "plain",
      );
      const emptyContent = page.getByTestId("cm-editor").locator(".cm-content");
      await emptyContent.click();
      await page.keyboard.type("first line");
      const emptyDiskPath = path.join(instance.workspaceDir, "empty.txt");
      await expect
        .poll(() => fs.readFileSync(emptyDiskPath, "utf8"))
        .toBe("first line");

      // 5. `.dsnb` and `.ds` files still open the way they did before.
      await page.getByTestId("tree-row-analysis.dsnb").click();
      await expect(page.getByTestId("notebook-cell")).toHaveCount(2);
      await expect(page.getByTestId("run-all-button")).toBeVisible();

      await page.getByTestId("tree-row-adhoc.ds").click();
      await expect(page.getByTestId("script-editor-card")).toBeVisible();
      await expect(page.getByTestId("cm-editor")).toHaveAttribute(
        "data-editor-language",
        "datascript",
      );
      await expect(page.getByTestId("run-all-button")).toBeVisible();

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("auto-saves after debounce, Cmd/Ctrl+S flushes immediately, close flushes before debounce, and CRLF line endings are preserved", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "text-save-demo",
      files: {
        "notes.txt": SAMPLE_TXT,
        "flush-close.txt": "before close\n",
        "windows.txt": SAMPLE_CRLF_TXT,
      },
    });

    try {
      await page.clock.install();
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);
      const modKey = await getBrowserModKey(page);

      const notesPath = path.join(instance.workspaceDir, "notes.txt");
      const flushClosePath = path.join(
        instance.workspaceDir,
        "flush-close.txt",
      );
      const windowsPath = path.join(instance.workspaceDir, "windows.txt");

      // 1. Editing auto-saves after debounce with no manual save.
      await page.getByTestId("tree-row-notes.txt").click();
      const editor = page.getByTestId("cm-editor").locator(".cm-content");
      await editor.click();
      await page.keyboard.press(`${EDITOR_MOD_KEY}+ArrowDown`);
      await page.keyboard.press("End");
      await page.keyboard.type("Auto-saved line");

      await expect
        .poll(() => fs.readFileSync(notesPath, "utf8"))
        .toContain("Auto-saved line");
      const notesTab = page.locator(
        '[data-testid="open-tab"][data-tab-path="notes.txt"]',
      );
      await expect(notesTab).toHaveAttribute("data-save-status", "saved");

      // 2. Cmd/Ctrl+S flushes immediately before the 500ms debounce.
      // Pause the browser clock so the 500ms auto-save debounce cannot fire on its own;
      // the only way PUT /api/file can fire is via Cmd/Ctrl+S flushing immediately.
      await page.clock.pauseAt(Date.now());
      let putCountWhilePaused = 0;
      const onPausedPut = (req: { url(): string; method(): string }) => {
        if (req.url().includes("/api/file") && req.method() === "PUT") {
          putCountWhilePaused += 1;
        }
      };
      page.on("request", onPausedPut);
      try {
        await editor.click();
        await page.keyboard.press(`${EDITOR_MOD_KEY}+ArrowDown`);
        await page.keyboard.press("End");
        await page.keyboard.type("\nImmediate save");
        expect(putCountWhilePaused).toBe(0);

        const putPromise = page.waitForRequest(
          (req) => req.url().includes("/api/file") && req.method() === "PUT",
        );
        await page.keyboard.press(`${modKey}+s`);
        await putPromise;
        await expect
          .poll(() => fs.readFileSync(notesPath, "utf8"))
          .toContain("Immediate save");

        // 3. Editing a file and closing its tab before the debounce fires still saves the edit.
        // Clock remains paused so debounce cannot fire before the close click.
        putCountWhilePaused = 0;
        await page.getByTestId("tree-row-flush-close.txt").click();
        const closeEditor = page.getByTestId("cm-editor").locator(".cm-content");
        await closeEditor.click();
        await page.keyboard.press(`${EDITOR_MOD_KEY}+a`);
        await page.keyboard.type("saved on close before debounce");
        expect(putCountWhilePaused).toBe(0);

        const closeTab = page.locator(
          '[data-testid="open-tab"][data-tab-path="flush-close.txt"]',
        );
        await closeTab.getByTestId("tab-close-button").click();

        await expect(closeTab).toHaveCount(0);
        expect(putCountWhilePaused).toBe(1);
        expect(fs.readFileSync(flushClosePath, "utf8")).toBe(
          "saved on close before debounce",
        );
      } finally {
        page.off("request", onPausedPut);
        await page.clock.resume();
      }

      // 4. Editing a CRLF file preserves CRLF (`\r\n`) on disk.
      await page.getByTestId("tree-row-windows.txt").click();
      const crlfEditor = page.getByTestId("cm-editor").locator(".cm-content");
      await expect(crlfEditor).toContainText("alpha");
      await crlfEditor.click();
      await page.keyboard.press(`${EDITOR_MOD_KEY}+ArrowDown`);
      await page.keyboard.press("End");
      await page.keyboard.type("delta\n");
      await page.keyboard.press(`${modKey}+s`);

      await expect
        .poll(() => fs.readFileSync(windowsPath, "utf8"))
        .toContain("delta");
      const rawWindows = fs.readFileSync(windowsPath, "utf8");
      expect(rawWindows).toBe("alpha\r\nbeta\r\ngamma\r\ndelta\r\n");

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("shows changed-on-disk conflict banner on external edit and supports Reload and Overwrite", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "text-conflict-demo",
      files: {
        "notes.txt": "initial text\n",
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      await signIn(page, instance);
      const modKey = await getBrowserModKey(page);

      const diskPath = path.join(instance.workspaceDir, "notes.txt");
      await page.getByTestId("tree-row-notes.txt").click();
      const tab = page.locator(
        '[data-testid="open-tab"][data-tab-path="notes.txt"]',
      );
      await expect(tab).toBeVisible();

      // 1. Change file on disk externally, then edit in the tab -> changed on disk banner.
      fs.writeFileSync(diskPath, "external v1\n", "utf8");
      const editor = page.getByTestId("cm-editor").locator(".cm-content");
      await editor.click();
      await page.keyboard.press("End");
      await page.keyboard.type(" local edit");
      await page.keyboard.press(`${modKey}+s`);

      await expect(page.getByTestId("conflict-banner")).toBeVisible();
      await expect(tab).toHaveAttribute("data-save-status", "conflict");

      // Reload from disk adopts external v1.
      await page.getByTestId("conflict-reload-button").click();
      await expect(page.getByTestId("conflict-banner")).toBeHidden();
      await expect(tab).toHaveAttribute("data-save-status", "saved");
      await expect(
        page.getByTestId("cm-editor").locator(".cm-content"),
      ).toContainText("external v1");

      // 2. External v2 + local edit -> Overwrite disk saves local edit.
      fs.writeFileSync(diskPath, "external v2\n", "utf8");
      const reloadedEditor = page
        .getByTestId("cm-editor")
        .locator(".cm-content");
      await reloadedEditor.click();
      await page.keyboard.press(`${EDITOR_MOD_KEY}+a`);
      await page.keyboard.type("my overwrite v2");
      await page.keyboard.press(`${modKey}+s`);

      await expect(page.getByTestId("conflict-banner")).toBeVisible();
      await page.getByTestId("conflict-overwrite-button").click();
      await expect(page.getByTestId("conflict-banner")).toBeHidden();
      await expect(tab).toHaveAttribute("data-save-status", "saved");
      await expect
        .poll(() => fs.readFileSync(diskPath, "utf8"))
        .toBe("my overwrite v2");

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("keeps non-UTF-8 and NUL-byte files grayed out and non-clickable, surfaces 422 on late-NUL files without opening an editor, and opens hidden .env read-only", async ({
    page,
  }) => {
    const lateNul = Buffer.concat([
      Buffer.from("a".repeat(9000), "utf8"),
      Buffer.from([0x00]),
      Buffer.from("after nul", "utf8"),
    ]);

    const instance = await startDsUi({
      rootName: "text-guards-demo",
      files: {
        "notes.txt": "hello\n",
        "invalid-utf8.bin": Buffer.from([0xff, 0xfe, 0x80, 0x81]),
        "utf8-with-nul.txt": Buffer.from("hello\0world", "utf8"),
        "late-nul.txt": lateNul,
        ".env": "API_KEY=do-not-edit\n",
        ...(process.platform !== "win32"
          ? { "deploy.sh": "#!/bin/sh\necho deploy\n" }
          : {}),
      },
    });
    if (process.platform !== "win32") {
      fs.chmodSync(path.join(instance.workspaceDir, "deploy.sh"), 0o755);
    }

    try {
      await page.clock.install();
      const monitor = await attachCspMonitor(page);
      const fileRequests: string[] = [];
      page.on("request", (req) => {
        if (req.url().includes("/api/file?")) {
          fileRequests.push(req.url());
        }
      });

      await signIn(page, instance);
      await expect(page.getByTestId("workspace-shell")).toBeVisible();

      // 1. Non-UTF-8 file stays grayed out (`other`) and does nothing when clicked or pressed.
      const invalidRow = page.getByTestId("tree-row-invalid-utf8.bin");
      await expect(invalidRow).toHaveAttribute("data-entry-kind", "other");
      await expect(invalidRow).toHaveClass(/text-text-tertiary/);
      await invalidRow.click();
      await invalidRow.focus();
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("open-tab")).toHaveCount(1);
      await expect(page.getByTestId("open-tab").first()).toContainText(
        "Scratchpad",
      );

      // 2. Valid UTF-8 file containing a NUL byte stays grayed out (`other`) and does nothing.
      const nulRow = page.getByTestId("tree-row-utf8-with-nul.txt");
      await expect(nulRow).toHaveAttribute("data-entry-kind", "other");
      await expect(nulRow).toHaveClass(/text-text-tertiary/);
      await nulRow.click();
      await expect(page.getByTestId("open-tab")).toHaveCount(1);
      await expect(page.getByTestId("open-tab").first()).toContainText(
        "Scratchpad",
      );
      expect(fileRequests).toEqual([]);

      // 3. File listed as `text` (valid UTF-8 in first 8 KiB) with NUL later gets 422:
      // shows the server's message and does NOT open an editor or tab.
      const lateNulRow = page.getByTestId("tree-row-late-nul.txt");
      await expect(lateNulRow).toHaveAttribute("data-entry-kind", "text");
      await lateNulRow.click();
      await expect(page.getByRole("alert")).toContainText(/NUL/i);
      await expect(page.getByTestId("text-editor-card")).toHaveCount(0);
      await expect(page.getByTestId("open-tab")).toHaveCount(1);
      await expect(page.getByTestId("open-tab").first()).toContainText(
        "Scratchpad",
      );

      // 4. With hidden files shown, `.env` opens read-only with the quiet note and typing changes nothing.
      await page.getByTestId("toggle-hidden-files").click();
      const envRow = page.getByTestId("tree-row-.env");
      await expect(envRow).toBeVisible();
      await expect(envRow).toHaveAttribute("data-entry-kind", "text");
      await envRow.click();

      await expect(page.getByTestId("text-editor-card")).toHaveAttribute(
        "data-readonly",
        "true",
      );
      await expect(page.getByTestId("text-readonly-note")).toBeVisible();
      await expect(page.getByTestId("text-readonly-note")).toContainText(
        "hidden",
      );
      const envTab = page.locator(
        '[data-testid="open-tab"][data-tab-path=".env"]',
      );
      await expect(envTab).toHaveAttribute("data-save-status", "read_only");
      const envEditor = page.getByTestId("cm-editor").locator(".cm-content");
      await expect(envEditor).toContainText("API_KEY=do-not-edit");
      await expect(envEditor).toHaveAttribute("aria-readonly", "true");

      // Attempt to type and press Cmd/Ctrl+S: neither editor nor disk should change.
      let putCount = 0;
      page.on("request", (req) => {
        if (req.url().includes("/api/file") && req.method() === "PUT") {
          putCount += 1;
        }
      });
      await envEditor.click();
      await page.keyboard.type("MUTATED=1");
      const modKey = await getBrowserModKey(page);
      await page.keyboard.press(`${modKey}+s`);
      // Deterministically advance the browser clock past FileSaveQueue's 500ms debounce
      // to confirm no delayed PUT fires for a read-only hidden file.
      await page.clock.fastForward(600);

      await expect(envEditor).toHaveText("API_KEY=do-not-edit");
      expect(
        fs.readFileSync(path.join(instance.workspaceDir, ".env"), "utf8"),
      ).toBe("API_KEY=do-not-edit\n");
      expect(putCount).toBe(0);

      // 4a. External modification and deletion of `.env` update the read-only viewer automatically.
      const envDiskPath = path.join(instance.workspaceDir, ".env");
      fs.writeFileSync(envDiskPath, "API_KEY=updated-on-disk\n");
      await expect(
        page.getByTestId("cm-editor").locator(".cm-content"),
      ).toContainText("API_KEY=updated-on-disk");

      fs.unlinkSync(envDiskPath);
      await expect(page.getByText(/Could not open \.env/i)).toBeVisible();
      await expect(page.getByText(/removed from disk/i)).toBeVisible();

      // 4b. On POSIX, executable text files also open read-only with the executable note.
      if (process.platform !== "win32") {
        const execPath = path.join(instance.workspaceDir, "deploy.sh");
        await expect(page.getByTestId("tree-row-deploy.sh")).toBeVisible();
        await page.getByTestId("tree-row-deploy.sh").click();

        await expect(page.getByTestId("text-editor-card")).toHaveAttribute(
          "data-readonly",
          "true",
        );
        await expect(page.getByTestId("text-readonly-note")).toContainText(
          "Executable files",
        );
        const execEditor = page.getByTestId("cm-editor").locator(".cm-content");
        await expect(execEditor).toHaveAttribute("tabindex", "0");
        await execEditor.click();
        await page.keyboard.type("MUTATED");
        await page.keyboard.press(`${modKey}+s`);
        // Deterministically advance the browser clock past FileSaveQueue's 500ms debounce
        // to confirm no delayed PUT fires for an executable read-only file.
        await page.clock.fastForward(600);
        expect(fs.readFileSync(execPath, "utf8")).toBe(
          "#!/bin/sh\necho deploy\n",
        );
        expect(putCount).toBe(0);
      }

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("keyboard Enter and Space open text rows, Quick Open opens and focuses text files, and unprobed other entries try GET /api/file on click", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "text-kbd-quickopen-demo",
      files: {
        "notes.txt": "hello from notes\n",
        "config.yaml": "env: dev\n",
        "cloud.txt": "materialized on demand\n",
        "cloud-bin.dat": Buffer.from([0x00, 0x01, 0x02, 0x03]),
      },
    });

    try {
      const monitor = await attachCspMonitor(page);

      // Simulate `GET /api/files` returning `probed: false` for `cloud.txt` and `cloud-bin.dat`
      // (as happens on macOS `SF_DATALESS` placeholders or past `MAX_TEXT_PROBES_PER_LISTING`).
      await page.route("**/api/files*", async (route) => {
        const res = await route.fetch();
        const json = (await res.json()) as {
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
          if (entry.name === "cloud.txt" || entry.name === "cloud-bin.dat") {
            entry.kind = "other";
            entry.probed = false;
          }
        }
        await route.fulfill({ response: res, json });
      });

      await signIn(page, instance);
      const modKey = await getBrowserModKey(page);

      // 1. Keyboard `Enter` opens `notes.txt`.
      const notesRow = page.getByTestId("tree-row-notes.txt");
      await notesRow.focus();
      await page.keyboard.press("Enter");
      await expect(
        page.locator('[data-testid="open-tab"][data-tab-path="notes.txt"]'),
      ).toHaveAttribute("aria-selected", "true");
      await expect(
        page.getByTestId("cm-editor").locator(".cm-content"),
      ).toContainText("hello from notes");

      // 2. Keyboard `Space` opens `config.yaml`.
      const yamlRow = page.getByTestId("tree-row-config.yaml");
      await yamlRow.focus();
      await page.keyboard.press("Space");
      await expect(
        page.locator('[data-testid="open-tab"][data-tab-path="config.yaml"]'),
      ).toHaveAttribute("aria-selected", "true");
      await expect(
        page.getByTestId("cm-editor").locator(".cm-content"),
      ).toContainText("env: dev");

      // 3. Quick Open (Cmd/Ctrl+P) lists text files, focuses already-open `notes.txt`, and opens closed ones.
      await page.keyboard.press(`${modKey}+p`);
      await expect(page.getByTestId("quick-open-modal")).toBeVisible();
      await page.getByTestId("quick-open-input").fill("notes.txt");
      const notesOption = page.locator(
        '[data-testid="quick-open-row"][data-item-id="file:notes.txt"]',
      );
      await expect(notesOption).toBeVisible();
      await expect(notesOption.getByTestId("quick-open-open-tag")).toHaveText(
        "open",
      );
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("quick-open-modal")).toBeHidden();
      await expect(page.getByTestId("open-tab")).toHaveCount(2);
      await expect(
        page.locator('[data-testid="open-tab"][data-tab-path="notes.txt"]'),
      ).toHaveAttribute("aria-selected", "true");

      // Close `config.yaml`, then reopen it via Quick Open.
      await page
        .locator('[data-testid="open-tab"][data-tab-path="config.yaml"]')
        .getByTestId("tab-close-button")
        .click();
      await expect(page.getByTestId("open-tab")).toHaveCount(1);

      await page.keyboard.press(`${modKey}+p`);
      await page.getByTestId("quick-open-input").fill("config.yaml");
      await expect(
        page.locator(
          '[data-testid="quick-open-row"][data-item-id="file:config.yaml"]',
        ),
      ).toBeVisible();
      await page.keyboard.press("Enter");
      await expect(
        page.locator('[data-testid="open-tab"][data-tab-path="config.yaml"]'),
      ).toHaveAttribute("aria-selected", "true");

      // 4. Unprobed `other` (`probed: false`): text file opens on click, binary file shows 422 toast.
      const cloudBinRow = page.getByTestId("tree-row-cloud-bin.dat");
      await expect(cloudBinRow).toHaveAttribute("data-entry-kind", "other");
      await cloudBinRow.click();
      await expect(page.getByRole("alert")).toContainText(/NUL/i);
      await expect(page.getByTestId("open-tab")).toHaveCount(2);

      const cloudTxtRow = page.getByTestId("tree-row-cloud.txt");
      await expect(cloudTxtRow).toHaveAttribute("data-entry-kind", "other");
      await cloudTxtRow.click();
      await expect(
        page.locator('[data-testid="open-tab"][data-tab-path="cloud.txt"]'),
      ).toHaveAttribute("aria-selected", "true");
      await expect(
        page.getByTestId("cm-editor").locator(".cm-content"),
      ).toContainText("materialized on demand");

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
      test(`visual: plain text & read-only text tabs (${theme} @ ${width}x${height})`, async ({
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
            "notebooks/sales.dsnb": SAMPLE_NOTEBOOK,
            "config.yaml": SAMPLE_YAML,
            "notes.txt": SAMPLE_TXT,
            "preview.bin": Buffer.from([0x00, 0x01, 0xff, 0xfe]),
            ".env": "DATABASE_URL=postgres://localhost/analytics\nLOG_LEVEL=info\n",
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

          // 1. Writable plain text file (`config.yaml`)
          await page.getByTestId("tree-row-config.yaml").click();
          await expect(page.getByTestId("text-editor-card")).toBeVisible();

          if (captureDir) {
            fs.mkdirSync(captureDir, { recursive: true });
            await page.screenshot({
              path: path.join(
                captureDir,
                `text-file-tab-${theme}-${width}.png`,
              ),
              animations: "disabled",
            });
          }
          if (shouldAssertBaseline) {
            await expect(page).toHaveScreenshot(
              `text-file-tab-${theme}-${width}.png`,
            );
          }

          // 2. Read-only hidden file (`.env`) with hidden files shown
          await page.getByTestId("toggle-hidden-files").click();
          await page.getByTestId("tree-row-.env").click();
          await expect(page.getByTestId("text-readonly-note")).toBeVisible();

          if (captureDir) {
            await page.screenshot({
              path: path.join(
                captureDir,
                `text-file-readonly-${theme}-${width}.png`,
              ),
              animations: "disabled",
            });
          }
          if (shouldAssertBaseline) {
            await expect(page).toHaveScreenshot(
              `text-file-readonly-${theme}-${width}.png`,
            );
          }
        } finally {
          await instance.stop();
        }
      });
    }
  }
});
