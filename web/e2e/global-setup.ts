import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const E2E_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(E2E_DIR, "..");
const REPO_ROOT = path.resolve(WEB_DIR, "..");

/**
 * Resolves the `ds` CLI binary path used by Playwright tests.
 * Uses `DS_BIN` when set, otherwise `<repo>/target/debug/ds[.exe]`.
 */
export function resolveDsBinary(): string {
  if (process.env.DS_BIN) {
    return path.resolve(process.env.DS_BIN);
  }
  const binaryName = process.platform === "win32" ? "ds.exe" : "ds";
  return path.join(REPO_ROOT, "target", "debug", binaryName);
}

/**
 * Playwright `globalSetup`:
 * 1. Builds the `web/` production bundle (`web/dist/`) unless `DS_SKIP_WEB_BUILD=1`.
 * 2. Ensures the `ds` binary exists (running `cargo build -p datascript-cli` if missing).
 */
export default async function globalSetup(): Promise<void> {
  if (process.env.DS_SKIP_WEB_BUILD !== "1") {
    const isWin = process.platform === "win32";
    execFileSync(isWin ? "npm.cmd" : "npm", ["run", "build"], {
      cwd: WEB_DIR,
      stdio: "inherit",
      shell: isWin,
    });
  }

  const dsBin = resolveDsBinary();
  if (!fs.existsSync(dsBin)) {
    if (process.env.DS_BIN) {
      throw new Error(`DS_BIN points to a missing binary: ${dsBin}`);
    }
    execFileSync("cargo", ["build", "-p", "datascript-cli"], {
      cwd: REPO_ROOT,
      stdio: "inherit",
    });
  }
}
