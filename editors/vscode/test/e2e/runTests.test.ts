import * as assert from 'node:assert/strict';
import { buildLaunchSpec, downloadVSCodeWithRetry } from './runTests';

describe('downloadVSCodeWithRetry', () => {
  const originalError = console.error;
  beforeEach(() => {
    console.error = () => {};
  });
  afterEach(() => {
    console.error = originalError;
  });

  it('retries transient failures and succeeds on a later attempt', async () => {
    let calls = 0;
    const executable = await downloadVSCodeWithRetry(async () => {
      calls++;
      if (calls < 3) {
        throw new Error(`transient failure ${calls}`);
      }
      return '/path/to/code';
    }, [0, 0]);

    assert.equal(executable, '/path/to/code');
    assert.equal(calls, 3);
  });

  it('propagates the final error once retries are exhausted', async () => {
    const finalError = new Error('persistent failure');
    let calls = 0;

    await assert.rejects(
      () =>
        downloadVSCodeWithRetry(async () => {
          calls++;
          throw calls < 3 ? new Error(`transient failure ${calls}`) : finalError;
        }, [0, 0]),
      (error: unknown) => error === finalError,
    );

    assert.equal(calls, 3);
  });
});

describe('buildLaunchSpec', () => {
  it('adds --disable-dev-shm-usage on Linux and strips ELECTRON_RUN_AS_NODE', () => {
    const spec = buildLaunchSpec(
      '/opt/vscode/code',
      'trusted',
      '/tmp/ws',
      '/tmp/u',
      '/tmp/x',
      'linux',
      { PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1' },
    );

    assert.equal(spec.shell, false);
    assert.equal(spec.command, '/opt/vscode/code');
    assert.ok(spec.args.includes('--no-cached-data'));
    assert.ok(spec.args.includes('--disable-dev-shm-usage'));
    assert.ok(spec.args.includes('--disable-workspace-trust'));
    assert.equal('ELECTRON_RUN_AS_NODE' in spec.env, false);
    assert.equal(spec.env.DS_E2E_MODE, 'trusted');
  });

  it('omits --disable-dev-shm-usage and --disable-workspace-trust in untrusted macOS runs', () => {
    const spec = buildLaunchSpec(
      '/Applications/Visual Studio Code.app/Contents/MacOS/Code',
      'untrusted',
      '/tmp/ws',
      '/tmp/u',
      '/tmp/x',
      'darwin',
      { PATH: '/usr/bin' },
    );

    assert.equal(spec.shell, false);
    assert.equal(spec.args.includes('--disable-dev-shm-usage'), false);
    assert.equal(spec.args.includes('--disable-workspace-trust'), false);
    assert.equal(spec.env.DS_E2E_MODE, 'untrusted');
  });

  it('uses shell quoting for Windows .cmd wrappers and strips ELECTRON_RUN_AS_NODE case-insensitively', () => {
    const spec = buildLaunchSpec(
      'C:\\Program Files\\VS Code\\bin\\code.CMD',
      'trusted',
      'C:\\temp\\ws',
      'C:\\temp\\u',
      'C:\\temp\\x',
      'win32',
      { Path: 'C:\\Windows', Electron_Run_As_Node: '1' },
    );

    assert.equal(spec.shell, true);
    assert.equal(spec.command, '"C:\\Program Files\\VS Code\\bin\\code.CMD"');
    assert.ok(spec.args.every((arg) => arg.startsWith('"') && arg.endsWith('"')));
    assert.equal('Electron_Run_As_Node' in spec.env, false);
    assert.equal('ELECTRON_RUN_AS_NODE' in spec.env, false);
    assert.equal(spec.env.DS_E2E_MODE, 'trusted');
  });

  it('spawns Windows .exe directly without shell', () => {
    const spec = buildLaunchSpec(
      'C:\\VSCode\\Code.exe',
      'trusted',
      'C:\\temp\\ws',
      'C:\\temp\\u',
      'C:\\temp\\x',
      'win32',
      {},
    );

    assert.equal(spec.shell, false);
    assert.equal(spec.command, 'C:\\VSCode\\Code.exe');
  });
});
