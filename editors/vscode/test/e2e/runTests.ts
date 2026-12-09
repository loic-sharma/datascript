// Runs the extension tests in VS Code twice: in a trusted workspace and in an untrusted one.
//
// `@vscode/test-electron`'s `runTests` always passes `--disable-workspace-trust`, so this script
// only borrows its download and launches VS Code itself.
//
// Environment:
// - `DS_PATH`: the `ds` executable to test (default: target/debug/ds of this repository).
// - `VSCODE_EXECUTABLE_PATH`: a VS Code to run instead of downloading the latest stable one.

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { downloadAndUnzipVSCode } from '@vscode/test-electron';

const extensionRoot = path.resolve(__dirname, '../../..');
const repoRoot = path.resolve(extensionRoot, '../..');

// Node 22 enables Happy Eyeballs with a 250 ms attempt timeout, which falls back to IPv6
// (ENETUNREACH on GitHub-hosted Ubuntu runners) whenever an IPv4 connect exceeds 250 ms.
export const AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS = 5_000;
const DEFAULT_DOWNLOAD_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000];

export type Mode = 'trusted' | 'untrusted';

export interface DownloadVSCodeOptions {
  delaysMs?: readonly number[];
  download?: () => Promise<string>;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}

function formatError(error: unknown): string {
  if (error instanceof AggregateError) {
    const code = 'code' in error && typeof error.code === 'string' ? ` [${error.code}]` : '';
    const details = error.errors.map((entry) => formatError(entry)).join('; ');
    const header = error.message
      ? `${error.name}${code}: ${error.message}`
      : `${error.name}${code}`;
    return details ? `${header} (${details})` : header;
  }
  if (error instanceof Error) {
    return error.message ? `${error.name}: ${error.message}` : error.name;
  }
  return String(error);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function configureHappyEyeballsTimeout(
  timeoutMs = AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS,
): void {
  if (typeof net.setDefaultAutoSelectFamilyAttemptTimeout === 'function') {
    net.setDefaultAutoSelectFamilyAttemptTimeout(timeoutMs);
  }
}

/**
 * Downloads VS Code `'stable'` with bounded retries and backoff to absorb transient network or CDN
 * flakes. `@vscode/test-electron` removes the target directory before each extraction and only
 * writes its `is-complete` sentinel after stream length and SHA-256 verification, so partial
 * downloads are cleaned up automatically on retry.
 */
export async function downloadVSCodeWithRetry(
  attempts = DEFAULT_DOWNLOAD_ATTEMPTS,
  options: DownloadVSCodeOptions = {},
): Promise<string> {
  if (!Number.isInteger(attempts) || attempts < 1) {
    throw new RangeError(`attempts must be a positive integer, got ${attempts}`);
  }
  const delaysMs = options.delaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const download =
    options.download ??
    (() => {
      configureHappyEyeballsTimeout();
      return downloadAndUnzipVSCode('stable');
    });
  const sleep = options.sleep ?? defaultSleep;
  const log = options.log ?? ((message: string) => console.error(message));

  for (let attempt = 1; ; attempt++) {
    try {
      return await download();
    } catch (error) {
      if (attempt >= attempts) {
        throw error;
      }
      const delayMs =
        delaysMs.length > 0 ? delaysMs[Math.min(attempt - 1, delaysMs.length - 1)] : 0;
      log(
        `VS Code download attempt ${attempt}/${attempts} failed (${formatError(error)}); retrying in ${delayMs}ms...`,
      );
      if (delayMs > 0) {
        await sleep(delayMs);
      }
    }
  }
}

function dsPath(): string {
  const exe = process.platform === 'win32' ? 'ds.exe' : 'ds';
  const ds = process.env.DS_PATH ?? path.join(repoRoot, 'target', 'debug', exe);
  if (!fs.existsSync(ds)) {
    throw new Error(`${ds} does not exist; build it with \`cargo build -p datascript-cli\``);
  }
  return path.resolve(ds);
}

/** A fresh workspace, user data directory and extensions directory for one run, all in `base`. */
function prepare(
  mode: Mode,
  ds: string,
): { base: string; workspace: string; userData: string; extensions: string } {
  // Short: VS Code's IPC socket lives in the user data directory, and macOS limits socket paths
  // to 103 bytes.
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `ds-${mode[0]}-`));
  const workspace = path.join(base, 'workspace');
  fs.cpSync(path.join(extensionRoot, 'test', 'workspace'), workspace, { recursive: true });
  if (mode === 'untrusted') {
    // A hostile workspace setting. VS Code must ignore it in an untrusted workspace
    // (`restrictedConfigurations`), so the server still starts from the user setting.
    fs.mkdirSync(path.join(workspace, '.vscode'));
    fs.writeFileSync(
      path.join(workspace, '.vscode', 'settings.json'),
      JSON.stringify({ 'datascript.server.path': './not-ds', 'datascript.server.extraArgs': ['x'] }),
    );
  }
  const userData = path.join(base, 'u');
  fs.mkdirSync(path.join(userData, 'User'), { recursive: true });
  fs.writeFileSync(
    path.join(userData, 'User', 'settings.json'),
    JSON.stringify(
      {
        'datascript.server.path': ds,
        'security.workspace.trust.enabled': mode === 'untrusted',
        // Open the untrusted folder in Restricted Mode without asking.
        'security.workspace.trust.startupPrompt': 'never',
        'security.workspace.trust.banner': 'never',
        'extensions.autoUpdate': false,
        'telemetry.telemetryLevel': 'off',
      },
      null,
      2,
    ),
  );
  const extensions = path.join(base, 'x');
  fs.mkdirSync(extensions);
  return { base, workspace, userData, extensions };
}

async function run(executable: string, mode: Mode, ds: string): Promise<number> {
  const { base, workspace, userData, extensions } = prepare(mode, ds);
  try {
    return await launch(executable, mode, workspace, userData, extensions);
  } finally {
    // Retries: on Windows, VS Code's helper processes may hold files for a moment after exit.
    // Never let temp-directory cleanup replace the test exit code.
    try {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (error) {
      console.warn(`warning: could not remove temporary test directory ${base}: ${error}`);
    }
  }
}

function launch(
  executable: string,
  mode: Mode,
  workspace: string,
  userData: string,
  extensions: string,
): Promise<number> {
  const args = [
    workspace,
    '--no-sandbox',
    '--disable-gpu-sandbox',
    '--disable-updates',
    '--skip-welcome',
    '--skip-release-notes',
    '--disable-extensions',
    ...(mode === 'trusted' ? ['--disable-workspace-trust'] : []),
    `--user-data-dir=${userData}`,
    `--extensions-dir=${extensions}`,
    `--extensionDevelopmentPath=${extensionRoot}`,
    `--extensionTestsPath=${path.join(__dirname, 'suite', 'index.js')}`,
  ];
  console.log(`\n=== ${mode} workspace: ${workspace}`);
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      env: { ...process.env, DS_E2E_MODE: mode, ELECTRON_RUN_AS_NODE: undefined },
      stdio: 'inherit',
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}

export async function resolveVSCodeExecutable(
  env: NodeJS.ProcessEnv = process.env,
  download: () => Promise<string> = () => downloadVSCodeWithRetry(),
): Promise<string> {
  return env.VSCODE_EXECUTABLE_PATH ?? (await download());
}

async function main(): Promise<void> {
  const ds = dsPath();
  const executable = await resolveVSCodeExecutable();
  const failed: Mode[] = [];
  for (const mode of ['trusted', 'untrusted'] as const) {
    if ((await run(executable, mode, ds)) !== 0) {
      failed.push(mode);
    }
  }
  if (failed.length > 0) {
    console.error(`\nExtension tests failed in: ${failed.join(', ')}`);
    process.exit(1);
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
