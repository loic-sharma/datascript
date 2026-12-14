import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import AxeBuilder from "@axe-core/playwright";
import {
  EXPECTED_CSP,
  expect,
  startViteDev,
  test,
  type ViteDevInstance,
} from "./harness.ts";

const DIST_ASSETS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../dist/assets",
);

test.describe("design system tokens, zero-flash theming & CSP (production ds ui)", () => {
  test("loads self-hosted Inter and JetBrains Mono fonts and icons with zero CSP violations", async ({
    page,
    dsUi,
    cspMonitor,
    signedInResponse,
  }) => {
    expect(signedInResponse.status()).toBe(200);
    expect(signedInResponse.headers()["content-security-policy"]).toBe(
      EXPECTED_CSP,
    );

    await expect(page.getByTestId("session-status")).toHaveAttribute(
      "data-status",
      "ready",
    );

    // Wait for font faces to load and confirm both product fonts are loaded from 'self'.
    const loadedFamilies = await page.evaluate(async () => {
      await document.fonts.ready;
      const loaded: string[] = [];
      document.fonts.forEach((f) => {
        if (f.status === "loaded") {
          loaded.push(f.family.replace(/^"|"$/g, ""));
        }
      });
      return loaded;
    });
    expect(loadedFamilies).toContain("Inter");
    expect(loadedFamilies).toContain("JetBrains Mono");

    // Verify every loaded resource (scripts, CSS, fonts, theme-init.js) comes strictly from 'self'.
    const resourceUrls = await page.evaluate(() =>
      performance.getEntriesByType("resource").map((entry) => entry.name),
    );
    expect(resourceUrls.some((u) => u.includes("/fonts/inter-"))).toBe(true);
    expect(resourceUrls.some((u) => u.includes("/fonts/jetbrains-mono-"))).toBe(
      true,
    );
    expect(resourceUrls.some((u) => u.endsWith("/theme-init.js"))).toBe(true);
    for (const url of resourceUrls) {
      expect(new URL(url).origin).toBe(dsUi.origin);
    }

    // Default theme is dark warm charcoal (#1e1e1d).
    const initialBg = await page.evaluate(() => ({
      theme: document.documentElement.dataset.theme,
      bg: getComputedStyle(document.body).backgroundColor,
    }));
    expect(initialBg).toEqual({
      theme: "dark",
      bg: "rgb(30, 30, 29)",
    });

    expect(await cspMonitor.getViolations()).toEqual([]);
    expect(cspMonitor.pageErrors).toEqual([]);
  });

  test("applies saved light and system theme preferences before first paint with zero flash", async ({
    page,
    cspMonitor,
    signedInResponse,
  }) => {
    expect(signedInResponse.status()).toBe(200);
    await expect(page.getByTestId("session-status")).toHaveAttribute(
      "data-status",
      "ready",
    );

    // Persist `theme: "light"` through the real server prefs API.
    const patchStatus = await page.evaluate(async () => {
      const res = await fetch("/api/prefs", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ theme: "light" }),
      });
      return res.status;
    });
    expect(patchStatus).toBe(200);

    // Clear localStorage so theme must come from server prefs, not local cache, and record every
    // `data-theme` value seen from the earliest script execution point on reload.
    await page.evaluate(() => window.localStorage.clear());
    await page.addInitScript(() => {
      const seen: Array<string | undefined> = [];
      (window as unknown as { __dsSeenThemes?: typeof seen }).__dsSeenThemes =
        seen;
      const record = () => {
        if (document.documentElement) {
          seen.push(document.documentElement.dataset.theme);
        }
      };
      record();
      new MutationObserver(record).observe(document, {
        childList: true,
        attributes: true,
        subtree: true,
        attributeFilter: ["data-theme"],
      });
    });

    const reloadResp = await page.reload({ waitUntil: "networkidle" });
    expect(reloadResp?.status()).toBe(200);
    await expect(page.getByTestId("session-status")).toHaveAttribute(
      "data-status",
      "ready",
    );

    const afterLightReload = await page.evaluate(() => ({
      seen: (
        window as unknown as { __dsSeenThemes?: Array<string | undefined> }
      ).__dsSeenThemes,
      theme: document.documentElement.dataset.theme,
      bg: getComputedStyle(document.body).backgroundColor,
    }));
    expect(afterLightReload.theme).toBe("light");
    expect(afterLightReload.bg).toBe("rgb(250, 250, 248)");
    expect(afterLightReload.seen).not.toContain("dark");

    // Persist `theme: "system"` and verify `/theme-init.js` resolves OS color scheme pre-paint
    // and `ThemeProvider` reacts to live OS media changes.
    const systemPatch = await page.evaluate(async () => {
      const res = await fetch("/api/prefs", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ theme: "system" }),
      });
      return res.status;
    });
    expect(systemPatch).toBe(200);
    await page.evaluate(() => window.localStorage.clear());

    await page.emulateMedia({ colorScheme: "light" });
    await page.reload({ waitUntil: "networkidle" });
    await expect(page.getByTestId("session-status")).toHaveAttribute(
      "data-status",
      "ready",
    );
    expect(
      await page.evaluate(() => document.documentElement.dataset.theme),
    ).toBe("light");

    await page.emulateMedia({ colorScheme: "dark" });
    await expect
      .poll(() =>
        page.evaluate(() => document.documentElement.dataset.theme),
      )
      .toBe("dark");

    expect(await cspMonitor.getViolations()).toEqual([]);
    expect(cspMonitor.pageErrors).toEqual([]);
  });

  test("excludes the dev-only /__gallery route from the production ds ui build", async ({
    page,
    dsUi,
    signedInResponse,
  }) => {
    expect(signedInResponse.status()).toBe(200);
    const galleryResp = await page.goto(`${dsUi.origin}/__gallery`, {
      waitUntil: "networkidle",
    });
    expect(galleryResp?.status()).toBe(404);

    // Also verify `GalleryPage` was tree-shaken out of the production JS bundle.
    const jsBundles = fs
      .readdirSync(DIST_ASSETS_DIR)
      .filter((name) => name.endsWith(".js"));
    expect(jsBundles.length).toBeGreaterThan(0);
    for (const file of jsBundles) {
      const code = fs.readFileSync(path.join(DIST_ASSETS_DIR, file), "utf8");
      expect(code).not.toContain("Design System Gallery");
      expect(code).not.toContain("design-gallery");
    }
  });
});

test.describe("dev-only /__gallery interactive & visual-regression baselines", () => {
  test.describe.configure({ mode: "default" });

  let viteDev: ViteDevInstance | undefined;

  test.beforeAll(async () => {
    viteDev = await startViteDev();
  });

  test.afterAll(async () => {
    await viteDev?.stop();
  });

  test("gallery renders all components and interactive Radix/Splitter behaviors work", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${viteDev!.origin}/__gallery?theme=dark`, {
      waitUntil: "networkidle",
    });
    await page.evaluate(() => document.fonts.ready);

    await expect(page.getByTestId("design-gallery")).toHaveAttribute(
      "data-gallery-theme",
      "dark",
    );

    // Verify danger button renders in `--error` and Running badge renders in `--text-primary`
    // (guards against Tailwind CSS cascade-order regressions).
    expect(
      await page
        .getByTestId("gallery-danger-button")
        .evaluate((el) => getComputedStyle(el).color),
    ).toBe("rgb(240, 122, 113)");
    expect(
      await page
        .getByTestId("gallery-running-badge")
        .locator("span")
        .evaluate((el) => getComputedStyle(el).color),
    ).toBe("rgb(230, 228, 223)");
    await expect(page.getByTestId("swatch-value-surface-base")).toHaveText(
      "#1e1e1d",
    );

    // Theme toggle switches dark <-> light live and updates token swatches immediately.
    await page.getByTestId("gallery-theme-toggle").click();
    await expect(page.getByTestId("design-gallery")).toHaveAttribute(
      "data-gallery-theme",
      "light",
    );
    await expect(page.getByTestId("swatch-value-surface-base")).toHaveText(
      "#fafaf8",
    );
    await expect(page.getByTestId("gallery-danger-button")).toHaveCSS(
      "color",
      "rgb(192, 57, 47)",
    );
    await page.getByTestId("gallery-theme-toggle").click();
    await expect(page.getByTestId("design-gallery")).toHaveAttribute(
      "data-gallery-theme",
      "dark",
    );

    // Splitter keyboard accessibility (ArrowRight, Shift+ArrowRight, Home, End, Enter reset).
    const splitter = page.getByRole("separator", {
      name: "Resize sample sidebar",
    });
    await splitter.focus();
    await page.keyboard.press("ArrowRight");
    await expect(page.getByTestId("splitter-width")).toHaveText("272px");
    await page.keyboard.press("Shift+ArrowRight");
    await expect(page.getByTestId("splitter-width")).toHaveText("336px");
    await page.keyboard.press("Home");
    await expect(page.getByTestId("splitter-width")).toHaveText("160px");
    await page.keyboard.press("End");
    await expect(page.getByTestId("splitter-width")).toHaveText("420px");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("splitter-width")).toHaveText("256px");

    // TextInput typing, clear button, and refocusing the input after clear.
    const input = page.getByTestId("gallery-text-input");
    await expect(input).toHaveValue("orders");
    await page.getByRole("button", { name: "Clear input" }).click();
    await expect(input).toHaveValue("");
    await expect(input).toBeFocused();
    await input.fill("customers");
    await expect(input).toHaveValue("customers");

    // Uncontrolled TextInput clear fires React onChange and restores focus.
    const uncontrolled = page.getByTestId("gallery-uncontrolled-input");
    await uncontrolled.fill("sales");
    await expect(uncontrolled).toHaveAttribute("data-last-change", "sales");
    await page.getByRole("button", { name: "Clear default input" }).click();
    await expect(uncontrolled).toHaveValue("");
    await expect(uncontrolled).toHaveAttribute("data-last-change", "");
    await expect(uncontrolled).toBeFocused();

    // Live SegmentedControl toggles via click and keyboard arrows.
    const segmented = page.getByTestId("gallery-segmented-control");
    const chartBtn = segmented.getByRole("button", { name: "Chart" });
    const tableBtn = segmented.getByRole("button", { name: "Table" });
    await expect(chartBtn).toHaveAttribute("aria-pressed", "true");
    await expect(tableBtn).toHaveAttribute("aria-pressed", "false");
    await tableBtn.click();
    await expect(tableBtn).toHaveAttribute("aria-pressed", "true");
    await expect(chartBtn).toHaveAttribute("aria-pressed", "false");
    await tableBtn.focus();
    await page.keyboard.press("ArrowLeft");
    await expect(chartBtn).toHaveAttribute("aria-pressed", "true");
    await expect(chartBtn).toBeFocused();

    // Live Radix Select opens, selects an option, and closes.
    const selectTrigger = page.getByTestId("gallery-select-trigger");
    await expect(selectTrigger).toContainText("Default");
    await selectTrigger.click();
    await page.getByRole("option", { name: "Null %" }).click();
    await expect(selectTrigger).toContainText("Null %");

    // Live Radix Tooltip opens on pointer hover (after ~400ms delay).
    await page.getByTestId("gallery-tooltip-trigger").hover();
    await expect(page.getByRole("tooltip")).toContainText("Run cell");
    await page.keyboard.press("Escape");

    // Live Radix Menu opens, selects item, and closes.
    await page.getByTestId("gallery-menu-trigger").click();
    await page.getByRole("menuitem", { name: "Copy query" }).click();
    await expect(page.getByTestId("gallery-menu-result")).toHaveText(
      "Copy query",
    );

    // Live Radix Dialog opens and closes via Escape.
    await page.getByTestId("gallery-save-dialog-trigger").click();
    await expect(
      page.getByRole("dialog", { name: "Save Scratchpad" }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(
      page.getByRole("dialog", { name: "Save Scratchpad" }),
    ).toBeHidden();

    // Live Radix AlertDialog opens and closes via Cancel button.
    await page.getByTestId("gallery-delete-dialog-trigger").click();
    await expect(
      page.getByRole("alertdialog", {
        name: "Delete folder notebooks/archive?",
      }),
    ).toBeVisible();
    await page
      .getByRole("alertdialog", { name: "Delete folder notebooks/archive?" })
      .getByRole("button", { name: /Cancel/ })
      .click();
    await expect(
      page.getByRole("alertdialog", {
        name: "Delete folder notebooks/archive?",
      }),
    ).toBeHidden();

    expect(pageErrors).toEqual([]);
  });

  for (const theme of ["dark", "light"] as const) {
    test(`axe-core accessibility check on /__gallery (${theme} theme)`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${viteDev!.origin}/__gallery?theme=${theme}`, {
        waitUntil: "networkidle",
      });
      await page.evaluate(() => document.fonts.ready);
      await expect(page.getByTestId("design-gallery")).toHaveAttribute(
        "data-gallery-theme",
        theme,
      );

      const builder = new AxeBuilder({ page })
        .include('[data-testid="design-gallery"]')
        // The `--text-disabled` token swatch intentionally previews disabled-text contrast
        // (WCAG 1.4.3 exempts inactive/disabled UI text).
        .exclude('[data-testid="swatch-chip-text-disabled"]')
        // Tracked in M4-41 (requires updating tokens + regenerating Linux visual baselines):
        // danger active-state preview (4.12:1 dark / 4.06:1 light).
        .exclude('[data-preview="active"].text-error');
      if (theme === "light") {
        // Tracked in M4-41: light `--text-tertiary` on tinted hover/selected rows (4.46:1).
        builder
          .exclude('[data-dim="true"]')
          .exclude('[data-preview="hover"] .text-text-tertiary');
      }
      const axeResults = await builder.analyze();
      expect(axeResults.violations).toEqual([]);
    });
  }

  for (const theme of ["dark", "light"] as const) {
    for (const [width, height] of [
      [1280, 800],
      [1440, 900],
    ] as const) {
      test(`visual baseline: gallery ${theme} @ ${width}x${height}`, async ({
        page,
      }) => {
        test.skip(
          process.platform !== "linux" && process.env.DS_VISUAL_TESTS !== "1",
          "Canonical visual baselines target Linux (ubuntu-latest CI); set DS_VISUAL_TESTS=1 or run update-web-snapshots.yml",
        );
        await page.setViewportSize({ width, height });
        await page.goto(`${viteDev!.origin}/__gallery?theme=${theme}`, {
          waitUntil: "networkidle",
        });
        await page.evaluate(() => document.fonts.ready);
        await expect(page.getByTestId("design-gallery")).toHaveAttribute(
          "data-gallery-theme",
          theme,
        );
        await expect(page).toHaveScreenshot(`gallery-${theme}-${width}.png`, {
          fullPage: true,
        });
      });
    }
  }
});
