import {
  EXPECTED_CSP,
  attachCspMonitor,
  expect,
  signIn,
  startDsUi,
  test,
} from "./harness.ts";

test.describe("ds ui scaffold & session auth smoke tests", () => {
  test("serves strict CSP header and loads the SPA with zero CSP violations", async ({
    page,
    dsUi,
    cspMonitor,
    signedInResponse,
  }) => {
    expect(signedInResponse.status()).toBe(200);
    expect(signedInResponse.headers()["content-security-policy"]).toBe(
      EXPECTED_CSP,
    );
    expect(page.url()).toBe(`${dsUi.origin}/`);

    await expect(page.getByTestId("session-status")).toHaveAttribute(
      "data-status",
      "ready",
    );
    await expect(page.getByTestId("workspace-root")).toHaveText("workspace");

    // Verify all loaded scripts and stylesheets came strictly from 'self'.
    const resourceOrigins = await page.evaluate(() =>
      performance
        .getEntriesByType("resource")
        .map((entry) => new URL(entry.name).origin),
    );
    expect(resourceOrigins.length).toBeGreaterThan(0);
    for (const origin of resourceOrigins) {
      expect(origin).toBe(dsUi.origin);
    }

    expect(await cspMonitor.getViolations()).toEqual([]);
    expect(cspMonitor.pageErrors).toEqual([]);
  });

  test("page reload keeps the session cookie authenticated", async ({
    page,
    dsUi,
    cspMonitor,
    signedInResponse,
  }) => {
    expect(signedInResponse.status()).toBe(200);
    await expect(page.getByTestId("workspace-root")).toHaveText("workspace");

    // Token was stripped by the 302 redirect and the cookie is HttpOnly (hidden from JS).
    expect(page.url()).toBe(`${dsUi.origin}/`);
    expect(await page.evaluate(() => document.cookie)).toBe("");

    const reloadResponse = await page.reload({ waitUntil: "networkidle" });
    expect(reloadResponse).not.toBeNull();
    expect(reloadResponse!.status()).toBe(200);
    expect(reloadResponse!.headers()["content-security-policy"]).toBe(
      EXPECTED_CSP,
    );

    await expect(page.getByTestId("session-status")).toHaveAttribute(
      "data-status",
      "ready",
    );
    await expect(page.getByTestId("workspace-root")).toHaveText("workspace");
    expect(await cspMonitor.getViolations()).toEqual([]);
    expect(cspMonitor.pageErrors).toEqual([]);
  });

  test("two ds ui instances open in one browser context both stay signed in", async ({
    context,
  }) => {
    const instanceA = await startDsUi({ rootName: "workspace-alpha" });
    const instanceB = await startDsUi({ rootName: "workspace-beta" });

    try {
      expect(instanceA.port).not.toBe(instanceB.port);

      const pageA = await context.newPage();
      const pageB = await context.newPage();
      const monitorA = await attachCspMonitor(pageA);
      const monitorB = await attachCspMonitor(pageB);

      // Sign in to instance A first.
      const respA = await signIn(pageA, instanceA);
      expect(respA.status()).toBe(200);
      await expect(pageA.getByTestId("workspace-root")).toHaveText(
        "workspace-alpha",
      );

      // Sign in to instance B in the same browser context (shared 127.0.0.1 cookie jar).
      const respB = await signIn(pageB, instanceB);
      expect(respB.status()).toBe(200);
      await expect(pageB.getByTestId("workspace-root")).toHaveText(
        "workspace-beta",
      );

      // Reload both tabs: port-scoped `ds_session_<port>` cookies keep both signed in.
      const reloadA = await pageA.reload({ waitUntil: "networkidle" });
      expect(reloadA?.status()).toBe(200);
      await expect(pageA.getByTestId("workspace-root")).toHaveText(
        "workspace-alpha",
      );

      const reloadB = await pageB.reload({ waitUntil: "networkidle" });
      expect(reloadB?.status()).toBe(200);
      await expect(pageB.getByTestId("workspace-root")).toHaveText(
        "workspace-beta",
      );

      expect(await monitorA.getViolations()).toEqual([]);
      expect(await monitorB.getViolations()).toEqual([]);
      expect(monitorA.pageErrors).toEqual([]);
      expect(monitorB.pageErrors).toEqual([]);
    } finally {
      await Promise.all([instanceA.stop(), instanceB.stop()]);
    }
  });
});
