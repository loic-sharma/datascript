import {
  attachCspMonitor,
  expect,
  signIn,
  startDsUi,
  test,
} from "./harness.ts";

const ORDERS_CSV = [
  "order_id,customer_id,amount",
  "1,c-001,120.5",
  "2,c-002,89.0",
  "3,c-001,250.0",
  "",
].join("\n");

const DEMO_NOTEBOOK = [
  "# Connection Recovery",
  "",
  "```ds",
  "from 'orders.csv' | sort by order_id asc | take 2",
  "```",
  "",
].join("\n");

test.describe("M4-39 session/connection error banners & WS disconnect recovery", () => {
  test("/api/info 401 and 500 show error banner and recover on Retry", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "info-recovery",
      files: {
        "orders.csv": ORDERS_CSV,
        "demo.dsnb": DEMO_NOTEBOOK,
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      let mode: "401" | "500" | "pass" = "401";

      await page.route("**/api/info", async (route) => {
        if (mode === "401") {
          await route.fulfill({
            status: 401,
            contentType: "application/json",
            body: JSON.stringify({ error: "session expired" }),
          });
          return;
        }
        if (mode === "500") {
          await route.fulfill({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify({ error: "info backend unavailable" }),
          });
          return;
        }
        await route.continue();
      });

      await signIn(page, instance);

      const statusBanner = page.getByTestId("session-status");
      await expect(statusBanner).toHaveAttribute("data-status", "error");
      await expect(statusBanner).toHaveAttribute(
        "data-error-kind",
        "unauthorized",
      );
      await expect(statusBanner).toContainText("Failed to connect to ds ui.");
      await expect(statusBanner).toContainText("session expired");

      // Retry into a 500 server error -> updates banner to server_error.
      mode = "500";
      await statusBanner.getByRole("button", { name: "Retry" }).click();
      await expect(statusBanner).toHaveAttribute("data-status", "error");
      await expect(statusBanner).toHaveAttribute(
        "data-error-kind",
        "server_error",
      );
      await expect(statusBanner).toContainText("info backend unavailable");

      // Restore /api/info and click Retry -> workspace shell loads cleanly.
      mode = "pass";
      await page.unroute("**/api/info");
      await statusBanner.getByRole("button", { name: "Retry" }).click();

      await expect(page.getByTestId("workspace-shell")).toBeVisible();
      await expect(page.getByTestId("session-status")).toHaveAttribute(
        "data-status",
        "ready",
      );
      await expect(page.getByTestId("tree-row-demo.dsnb")).toBeVisible();

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("/api/files 500 shows treeError banner with Retry recovery and /api/prefs failure surfaces error toast", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "tree-prefs-recovery",
      files: {
        "orders.csv": ORDERS_CSV,
        "demo.dsnb": DEMO_NOTEBOOK,
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      let failFiles = true;

      await page.route("**/api/files**", async (route) => {
        if (failFiles) {
          await route.fulfill({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify({ error: "filesystem temporarily unavailable" }),
          });
          return;
        }
        await route.continue();
      });

      await signIn(page, instance);
      await expect(page.getByTestId("workspace-shell")).toBeVisible();

      const leftPane = page.getByTestId("left-pane");
      await expect(leftPane).toContainText("Could not list workspace files.");
      await expect(leftPane).toContainText("filesystem temporarily unavailable");

      // Unblock /api/files and click Retry -> file tree recovers.
      failFiles = false;
      await page.unroute("**/api/files**");
      await leftPane.getByRole("button", { name: "Retry" }).click();

      await expect(page.getByTestId("tree-row-demo.dsnb")).toBeVisible();
      await expect(page.getByTestId("tree-row-orders.csv")).toBeVisible();
      await expect(leftPane).not.toContainText(
        "Could not list workspace files.",
      );

      // Fail PATCH /api/prefs -> theme toggle surfaces an error toast without crashing.
      await page.route("**/api/prefs", async (route) => {
        if (route.request().method() === "PATCH") {
          await route.fulfill({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify({ error: "prefs store unavailable" }),
          });
          return;
        }
        await route.continue();
      });

      await page.getByTestId("theme-toggle-button").click();
      await expect(
        page.getByText(/Could not save theme preference:.*prefs store unavailable/),
      ).toBeVisible();

      await page.unroute("**/api/prefs");
      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });

  test("WS disconnect mid-run surfaces error in cell-run-error and recovers cleanly on the next run", async ({
    page,
  }) => {
    const instance = await startDsUi({
      rootName: "ws-disconnect-recovery",
      files: {
        "orders.csv": ORDERS_CSV,
        "demo.dsnb": DEMO_NOTEBOOK,
      },
    });

    try {
      const monitor = await attachCspMonitor(page);
      let droppedOnce = false;

      await page.routeWebSocket(/\/api\/ws(?:\?|$)/, (ws) => {
        const server = ws.connectToServer();
        let dropRunId: string | null = null;
        let closedThisSocket = false;

        ws.onMessage((raw) => {
          if (closedThisSocket) {
            return;
          }
          if (!droppedOnce && typeof raw === "string") {
            try {
              const msg = JSON.parse(raw) as { type?: string; runId?: string };
              if (msg.type === "run" && msg.runId) {
                droppedOnce = true;
                dropRunId = msg.runId;
              }
            } catch {
              // pass through
            }
          }
          server.send(raw);
        });

        server.onMessage((raw) => {
          if (closedThisSocket) {
            return;
          }
          if (dropRunId && typeof raw === "string") {
            try {
              const msg = JSON.parse(raw) as { type?: string; runId?: string };
              if (msg.runId === dropRunId && msg.type === "started") {
                ws.send(raw);
                closedThisSocket = true;
                ws.close({ code: 1011, reason: "simulated server drop" });
                server.close();
                return;
              }
            } catch {
              // pass through
            }
          }
          ws.send(raw);
        });
      });

      await signIn(page, instance);
      await expect(page.getByTestId("workspace-shell")).toBeVisible();
      await page.getByTestId("tree-row-demo.dsnb").click();

      const queryCell = page.getByTestId("notebook-cell").nth(1);
      await queryCell.getByTestId("cell-run-button").click();

      // Mid-run socket drop surfaces the exact transport error in cell-run-error.
      const runError = queryCell.getByTestId("cell-run-error");
      await expect(runError).toBeVisible();
      await expect(runError).toContainText(
        "Connection to ds ui closed before query finished",
      );

      // Re-running opens a fresh WS connection to the real ds ui server and succeeds!
      await queryCell.getByTestId("cell-run-button").click();
      await expect(runError).toHaveCount(0);
      await expect(queryCell.getByTestId("arrow-results-grid")).toBeVisible();
      await expect(queryCell.getByTestId("cell-status-line")).toContainText(
        "2 rows",
      );

      expect(await monitor.getViolations()).toEqual([]);
      expect(monitor.pageErrors).toEqual([]);
    } finally {
      await instance.stop();
    }
  });
});
