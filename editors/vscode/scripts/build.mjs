// Bundles the extension into dist/extension.js and the results webview (from ../../web) into
// dist/webview/{results.js,results.css}, so the .vsix needs no node_modules.
// `--production` minifies; `--watch` rebuilds on change.
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as esbuild from 'esbuild';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

const extensionDir = path.resolve(import.meta.dirname, '..');
const webDir = path.resolve(extensionDir, '../../web');

function npmCommand() {
  return process.platform === 'win32' ? 'npm.cmd' : 'npm';
}

function assertWebDeps() {
  if (!fs.existsSync(path.join(webDir, 'node_modules'))) {
    throw new Error(
      `Missing ${path.join(webDir, 'node_modules')}. Run \`npm ci\` in \`web/\` before building the VS Code extension.`,
    );
  }
}

function buildWebview() {
  assertWebDeps();
  const res = spawnSync(npmCommand(), ['run', 'build:vscode'], {
    cwd: webDir,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (res.error) {
    throw new Error(`Failed to invoke npm for VS Code results webview build: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(`Building the VS Code results webview failed with exit code ${res.status}`);
  }
}

const options = {
  entryPoints: ['src/extension.ts'],
  bundle: true,
  outfile: 'dist/extension.js',
  external: ['vscode'],
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
};

if (watch) {
  assertWebDeps();
  const webviewWatcher = spawn(
    npmCommand(),
    ['run', 'build:vscode', '--', '--watch'],
    {
      cwd: webDir,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    },
  );
  const context = await esbuild.context(options);
  const shutdown = () => {
    webviewWatcher.kill();
    void context.dispose().finally(() => process.exit(0));
  };
  process.on('exit', () => webviewWatcher.kill());
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  await context.watch();
} else {
  buildWebview();
  await esbuild.build(options);
}
