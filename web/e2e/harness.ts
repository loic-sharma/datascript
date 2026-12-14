import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  test as base,
  expect,
  type Page,
  type Response,
} from "@playwright/test";
import { resolveDsBinary } from "./global-setup.ts";

const E2E_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(E2E_DIR, "..");

/**
 * Exact `Content-Security-Policy` header emitted by `crates/datascript-server/src/assets.rs`.
 */
export const EXPECTED_CSP =
  "default-src 'self'; img-src 'self' data: blob:; connect-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-src 'none'";

export interface StartDsUiOptions {
  /** Optional workspace folder name (becomes `WorkspaceInfo.rootName`). */
  rootName?: string;
  /** Optional existing workspace directory to reuse across restarts (caller owns cleanup). */
  workspaceDir?: string;
  /** Optional initial workspace files keyed by workspace-relative POSIX path. */
  files?: Record<string, string | Uint8Array>;
  /** Optional host table mappings passed as `--table name=path`. */
  tables?: Record<string, string>;
  /** Optional override for `DATASCRIPT_CONFIG_DIR` (defaults to an isolated temp dir per instance). */
  configDir?: string;
  /** Optional override for `DATASCRIPT_CACHE_DIR` (defaults to an isolated temp dir per instance). */
  cacheDir?: string;
  /** Startup timeout in milliseconds. Defaults to 15,000 ms. */
  startupTimeoutMs?: number;
}

export interface DsUiInstance {
  /** Full launch URL including `?token=...`. */
  readonly launchUrl: string;
  /** Server origin (`http://127.0.0.1:<port>`). */
  readonly origin: string;
  /** Bound localhost TCP port. */
  readonly port: number;
  /** Path to the temporary workspace root directory. */
  readonly workspaceDir: string;
  /** Path to the isolated preferences directory (`DATASCRIPT_CONFIG_DIR`). */
  readonly configDir: string;
  /** Path to the isolated local output cache directory (`DATASCRIPT_CACHE_DIR`). */
  readonly cacheDir: string;
  /** Stops the `ds ui` server process and deletes its temporary workspace directory. */
  stop(): Promise<void>;
}

export interface ViteDevInstance {
  /** Dev server origin (`http://127.0.0.1:<port>`). */
  readonly origin: string;
  /** Bound localhost TCP port. */
  readonly port: number;
  /** Stops the Vite dev server process. */
  stop(): Promise<void>;
}

const LAUNCH_URL_RE =
  /^DataScript UI:\s+(http:\/\/127\.0\.0\.1:(\d+)\/\?token=[a-f0-9]+)\s*$/;

const activeChildren = new Set<ChildProcess>();
let exitHooksInstalled = false;

function killAllActiveChildren(): void {
  for (const proc of activeChildren) {
    if (proc.pid && proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // Process already exited.
      }
    }
  }
  activeChildren.clear();
}

function trackChild(child: ChildProcess): void {
  activeChildren.add(child);
  child.once("exit", () => {
    activeChildren.delete(child);
  });
  if (!exitHooksInstalled) {
    exitHooksInstalled = true;
    process.once("exit", killAllActiveChildren);
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.once(signal, () => {
        killAllActiveChildren();
        // Re-raise so Node/Playwright exits with the signal's standard status.
        process.kill(process.pid, signal);
      });
    }
  }
}

function removeTempDir(dir: string): void {
  try {
    fs.rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  } catch {
    // Best-effort cleanup; ignore transient OS lock failures on exit.
  }
}

/**
 * Spawns a real `ds ui` process on a fresh temporary workspace and waits until it prints its
 * launch URL. Always call `instance.stop()` in a `finally` block (or use the `dsUi` fixture).
 */
export async function startDsUi(
  options: StartDsUiOptions = {},
): Promise<DsUiInstance> {
  const dsBin = resolveDsBinary();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "datascript-ui-e2e-"));
  const workspaceDir =
    options.workspaceDir ??
    (options.rootName
      ? path.join(tempRoot, options.rootName)
      : path.join(tempRoot, "workspace"));
  fs.mkdirSync(workspaceDir, { recursive: true });

  if (options.files) {
    for (const [relPosix, contents] of Object.entries(options.files)) {
      const fullPath = path.join(workspaceDir, ...relPosix.split("/"));
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      if (typeof contents === "string") {
        fs.writeFileSync(fullPath, contents, "utf8");
      } else {
        fs.writeFileSync(fullPath, contents);
      }
    }
  }

  const args = ["ui", workspaceDir, "--no-open"];
  if (options.tables) {
    for (const [name, tablePath] of Object.entries(options.tables)) {
      const resolvedPath = path.isAbsolute(tablePath)
        ? tablePath
        : path.join(workspaceDir, ...tablePath.split("/"));
      args.push("--table", `${name}=${resolvedPath}`);
    }
  }

  const configDir = options.configDir ?? path.join(tempRoot, "config");
  fs.mkdirSync(configDir, { recursive: true });
  const cacheDir = options.cacheDir ?? path.join(tempRoot, "cache");
  fs.mkdirSync(cacheDir, { recursive: true });

  const child = spawn(dsBin, args, {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      DATASCRIPT_CONFIG_DIR: configDir,
      DATASCRIPT_CACHE_DIR: cacheDir,
    },
  });
  trackChild(child);

  const startupTimeoutMs = options.startupTimeoutMs ?? 15_000;
  let launchUrl: string;
  let port: number;

  try {
    const started = await waitForLaunchUrl(child, startupTimeoutMs);
    launchUrl = started.launchUrl;
    port = started.port;
  } catch (err) {
    await stopChild(child);
    removeTempDir(tempRoot);
    throw err;
  }

  const origin = `http://127.0.0.1:${port}`;
  let stopped = false;

  return {
    launchUrl,
    origin,
    port,
    workspaceDir,
    configDir,
    cacheDir,
    async stop() {
      if (stopped) {
        return;
      }
      stopped = true;
      try {
        await stopChild(child);
      } finally {
        removeTempDir(tempRoot);
      }
    },
  };
}

function waitForLaunchUrl(
  child: ChildProcess,
  timeoutMs: number,
): Promise<{ launchUrl: string; port: number }> {
  return new Promise((resolve, reject) => {
    let stdoutAll = "";
    let stdoutPending = "";
    let stderrBuf = "";
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.off("data", onStdout);
      child.stderr?.off("data", onStderr);
      child.off("error", onError);
      child.off("exit", onExit);
      // Drain pipes after detaching listeners so `ds ui` can never block on pipe backpressure.
      child.stdout?.resume();
      child.stderr?.resume();
    };

    const fail = (message: string) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(
        new Error(
          `${message}\n--- stdout ---\n${stdoutAll}\n--- stderr ---\n${stderrBuf}`,
        ),
      );
    };

    const onStdout = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stdoutAll += text;
      stdoutPending += text;
      // Only test complete lines (terminated by `\n`) so a chunk split mid-token cannot match a
      // truncated launch token.
      const lines = stdoutPending.split(/\r?\n/);
      stdoutPending = lines.pop() ?? "";
      for (const line of lines) {
        const match = LAUNCH_URL_RE.exec(line.trim());
        if (match) {
          settled = true;
          cleanup();
          resolve({ launchUrl: match[1]!, port: Number(match[2]!) });
          return;
        }
      }
    };

    const onStderr = (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
    };

    const onError = (err: Error) => {
      fail(`Failed to spawn ds ui: ${err.message}`);
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      fail(
        `ds ui exited before printing launch URL (code=${code}, signal=${signal})`,
      );
    };

    const timer = setTimeout(() => {
      fail(`Timed out after ${timeoutMs}ms waiting for ds ui launch URL`);
    }, timeoutMs);

    child.stdout?.on("data", onStdout);
    child.stderr?.on("data", onStderr);
    child.on("error", onError);
    child.on("exit", onExit);
  });
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
    activeChildren.delete(child);
    return;
  }

  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(forceKill);
      activeChildren.delete(child);
      resolve();
    };

    const forceKill = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          finish();
        }
      }
    }, 5_000);

    child.once("exit", finish);

    try {
      const signaled = child.kill("SIGTERM");
      if (!signaled) {
        finish();
      }
    } catch {
      finish();
    }
  });
}

export interface CspMonitor {
  readonly domViolations: string[];
  readonly consoleViolations: string[];
  readonly pageErrors: string[];
  /** Returns all recorded `securitypolicyviolation` DOM events (persisted across reloads) plus console CSP errors. */
  getViolations(): Promise<string[]>;
}

/**
 * Attaches CSP violation and page-error monitors to `page` before navigation.
 * Uses `page.exposeFunction` so DOM `securitypolicyviolation` events persist in Node across
 * `page.reload()` and cross-document navigations.
 */
export async function attachCspMonitor(page: Page): Promise<CspMonitor> {
  const domViolations: string[] = [];
  const consoleViolations: string[] = [];
  const pageErrors: string[] = [];

  await page.exposeFunction("__dsReportCspViolation", (entry: string) => {
    domViolations.push(entry);
  });

  await page.addInitScript(() => {
    window.addEventListener("securitypolicyviolation", (event) => {
      const report = (
        window as unknown as { __dsReportCspViolation?: (entry: string) => void }
      ).__dsReportCspViolation;
      if (typeof report === "function") {
        report(
          `${event.violatedDirective}: blocked ${event.blockedURI || "(inline)"}`,
        );
      }
    });
  });

  page.on("console", (msg) => {
    const text = msg.text();
    if (
      text.includes("Content Security Policy") ||
      text.includes("Content-Security-Policy")
    ) {
      consoleViolations.push(text);
    }
  });

  page.on("pageerror", (err) => {
    pageErrors.push(err.message);
  });

  return {
    domViolations,
    consoleViolations,
    pageErrors,
    async getViolations() {
      return [...domViolations, ...consoleViolations];
    },
  };
}

/**
 * Navigates `page` to `instance.launchUrl`, following the `302` redirect to `/` so the `HttpOnly`
 * session cookie is set, and returns the final `/` document response.
 */
export async function signIn(
  page: Page,
  instance: DsUiInstance,
): Promise<Response> {
  const response = await page.goto(instance.launchUrl, {
    waitUntil: "networkidle",
  });
  if (!response) {
    throw new Error(
      `No response received when navigating to ${instance.launchUrl}`,
    );
  }
  return response;
}

/**
 * Deterministically flushes one full OS filesystem watcher + server coalesce + WS broadcast cycle
 * by creating a temporary sentinel file in `workspaceDir`, waiting for its row to appear in the
 * File Explorer tree, removing it, and waiting for its row to disappear.
 *
 * Prefer this over fixed `page.waitForTimeout(...)` sleeps when asserting that a prior server
 * save/rename/delete did not produce a spurious self-echo conflict banner.
 */
export async function flushWatcherRoundTrip(
  page: Page,
  workspaceDir: string,
  tag: string,
): Promise<void> {
  const filename = `_watcher_flush_${tag}.txt`;
  const fullPath = path.join(workspaceDir, filename);
  const row = page.getByTestId(`tree-row-${filename}`);
  fs.writeFileSync(fullPath, "ok\n", "utf8");
  try {
    await expect(row).toBeVisible({ timeout: 10_000 });
  } finally {
    fs.rmSync(fullPath, { force: true });
  }
  await expect(row).toHaveCount(0, { timeout: 10_000 });
}

/**
 * Waits for finite in-flight CSS transitions and animations (such as theme toggles or button
 * enabled-state transitions) to finish before running contrast-sensitive checks like axe-core.
 * Infinite animations (e.g. spinners or CodeMirror's blinking caret) are skipped so this never hangs.
 */
export async function waitForAnimationsToSettle(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    await Promise.all(
      document
        .getAnimations()
        .filter((anim) => {
          const timing = anim.effect?.getComputedTiming();
          return (
            timing !== undefined &&
            Number.isFinite(timing.iterations) &&
            Number.isFinite(timing.activeDuration)
          );
        })
        .map((anim) => anim.finished.catch(() => {})),
    );
  });
}

function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close();
        reject(new Error("Failed to allocate ephemeral TCP port"));
        return;
      }
      const { port } = addr;
      server.close((err) => {
        if (err) {
          reject(err);
        } else {
          resolve(port);
        }
      });
    });
  });
}

/**
 * Starts a Vite dev server on an ephemeral `127.0.0.1` port (proxying `/api` to `dsUiOrigin`
 * when given) for testing dev-only routes such as `/__gallery`.
 */
export async function startViteDev(
  dsUiOrigin = "http://127.0.0.1:7777",
  startupTimeoutMs = 15_000,
): Promise<ViteDevInstance> {
  const isWin = process.platform === "win32";
  const viteBin = path.join(
    WEB_DIR,
    "node_modules",
    ".bin",
    isWin ? "vite.cmd" : "vite",
  );

  const maxAttempts = 3;
  let lastError: Error | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const port = await allocateFreePort();
    const origin = `http://127.0.0.1:${port}`;
    let stderrBuf = "";
    let stdoutBuf = "";

    // Pass `--bypass-lock` so parallel Playwright workers (or an active `npm run dev`)
    // do not trip Vite 8's `vite:command-lock` single-process guard.
    const child = spawn(viteBin, ["--bypass-lock"], {
      cwd: WEB_DIR,
      stdio: ["ignore", "pipe", "pipe"],
      shell: isWin,
      env: {
        ...process.env,
        VITE_PORT: String(port),
        DS_UI_URL: dsUiOrigin,
      },
    });
    trackChild(child);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
    });

    const deadline = Date.now() + startupTimeoutMs;
    let ready = false;
    let portConflict = false;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) {
        if (
          stderrBuf.includes("EADDRINUSE") ||
          stderrBuf.includes("is already in use")
        ) {
          portConflict = true;
          break;
        }
        throw new Error(
          `Vite dev server exited prematurely (code=${child.exitCode}, signal=${child.signalCode})\n--- stdout ---\n${stdoutBuf}\n--- stderr ---\n${stderrBuf}`,
        );
      }
      try {
        const res = await fetch(`${origin}/__gallery`, {
          signal: AbortSignal.timeout(2_000),
        });
        if (res.ok) {
          ready = true;
          break;
        }
      } catch {
        // Server not accepting connections yet.
      }
      await new Promise((r) => setTimeout(r, 100));
    }

    if (ready) {
      let stopped = false;
      return {
        origin,
        port,
        async stop() {
          if (stopped) {
            return;
          }
          stopped = true;
          await stopChild(child);
        },
      };
    }

    await stopChild(child);
    lastError = new Error(
      `Failed to start Vite dev server on ${origin} (attempt ${attempt}/${maxAttempts})\n--- stdout ---\n${stdoutBuf}\n--- stderr ---\n${stderrBuf}`,
    );
    if (!portConflict) {
      throw lastError;
    }
  }

  throw lastError ?? new Error("Failed to start Vite dev server");
}

export interface DsUiFixtures {
  /** Override per-file or per-describe via `test.use({ dsUiOptions: { ... } })`. */
  dsUiOptions: StartDsUiOptions;
  dsUi: DsUiInstance;
  cspMonitor: CspMonitor;
  signedInResponse: Response;
}

/**
 * Reusable Playwright test fixture for M4-21, M4-22, M4-02, and later UI tasks.
 * Automatically starts a real `ds ui` on an isolated temp workspace, attaches CSP monitoring,
 * signs in `page`, and cleans up the server and workspace on teardown.
 */
export const test = base.extend<DsUiFixtures>({
  dsUiOptions: [{}, { option: true }],
  dsUi: async ({ dsUiOptions }, use) => {
    const instance = await startDsUi(dsUiOptions);
    try {
      await use(instance);
    } finally {
      await instance.stop();
    }
  },
  cspMonitor: async ({ page }, use) => {
    const monitor = await attachCspMonitor(page);
    await use(monitor);
  },
  signedInResponse: async ({ page, dsUi, cspMonitor }, use) => {
    void cspMonitor;
    const response = await signIn(page, dsUi);
    await use(response);
  },
});

export { expect };
