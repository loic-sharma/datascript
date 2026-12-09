import * as assert from 'node:assert/strict';
import * as net from 'node:net';
import {
  AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS,
  configureHappyEyeballsTimeout,
  downloadVSCodeWithRetry,
  resolveVSCodeExecutable,
} from './runTests';

describe('VS Code E2E download hardening', () => {
  it('returns immediately when the first download attempt succeeds', async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const logs: string[] = [];

    const executable = await downloadVSCodeWithRetry(3, {
      download: async () => {
        calls++;
        return '/path/to/code';
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      log: (message) => {
        logs.push(message);
      },
    });

    assert.equal(executable, '/path/to/code');
    assert.equal(calls, 1);
    assert.deepEqual(sleeps, []);
    assert.deepEqual(logs, []);
  });

  it('retries with backoff on transient errors and succeeds on a later attempt', async () => {
    const happyEyeballsError = Object.assign(
      new AggregateError(
        [
          new Error('connect ETIMEDOUT 150.171.109.152:443'),
          new Error('connect ENETUNREACH 2603:1061:14:98::1:443'),
        ],
        '',
      ),
      { code: 'ETIMEDOUT' },
    );

    let calls = 0;
    const sleeps: number[] = [];
    const logs: string[] = [];

    const executable = await downloadVSCodeWithRetry(3, {
      download: async () => {
        calls++;
        if (calls === 1) {
          throw happyEyeballsError;
        }
        if (calls === 2) {
          throw new Error('socket hang up');
        }
        return '/downloaded/code';
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      log: (message) => {
        logs.push(message);
      },
    });

    assert.equal(executable, '/downloaded/code');
    assert.equal(calls, 3);
    assert.deepEqual(sleeps, [2_000, 5_000]);
    assert.equal(logs.length, 2);
    assert.match(logs[0], /attempt 1\/3 failed/);
    assert.match(logs[0], /AggregateError \[ETIMEDOUT\]/);
    assert.match(logs[0], /ETIMEDOUT 150\.171\.109\.152:443/);
    assert.match(logs[0], /ENETUNREACH/);
    assert.match(logs[0], /retrying in 2000ms/);
    assert.match(logs[1], /attempt 2\/3 failed.*socket hang up.*retrying in 5000ms/);
  });

  it('propagates the last error once retries are exhausted', async () => {
    const finalError = new Error('persistent CDN failure');
    let calls = 0;
    const sleeps: number[] = [];
    const logs: string[] = [];

    await assert.rejects(
      () =>
        downloadVSCodeWithRetry(3, {
          download: async () => {
            calls++;
            if (calls < 3) {
              throw new Error(`transient failure ${calls}`);
            }
            throw finalError;
          },
          sleep: async (ms) => {
            sleeps.push(ms);
          },
          log: (message) => {
            logs.push(message);
          },
        }),
      (error: unknown) => error === finalError,
    );

    assert.equal(calls, 3);
    assert.deepEqual(sleeps, [2_000, 5_000]);
    assert.equal(logs.length, 2);
  });

  it('rejects invalid attempt counts', async () => {
    await assert.rejects(() => downloadVSCodeWithRetry(0), RangeError);
    await assert.rejects(() => downloadVSCodeWithRetry(-1), RangeError);
  });

  it('bypasses download when VSCODE_EXECUTABLE_PATH is set', async () => {
    let downloadCalled = false;
    const executable = await resolveVSCodeExecutable(
      { VSCODE_EXECUTABLE_PATH: '/custom/vscode' },
      async () => {
        downloadCalled = true;
        return '/downloaded/code';
      },
    );

    assert.equal(executable, '/custom/vscode');
    assert.equal(downloadCalled, false);
  });

  it('downloads VS Code when VSCODE_EXECUTABLE_PATH is unset', async () => {
    let downloadCalled = false;
    const executable = await resolveVSCodeExecutable({}, async () => {
      downloadCalled = true;
      return '/downloaded/code';
    });

    assert.equal(executable, '/downloaded/code');
    assert.equal(downloadCalled, true);
  });

  it('sets Node default Happy Eyeballs attempt timeout to 5000ms', () => {
    if (typeof net.getDefaultAutoSelectFamilyAttemptTimeout !== 'function') {
      return;
    }
    const previous = net.getDefaultAutoSelectFamilyAttemptTimeout();
    try {
      configureHappyEyeballsTimeout();
      assert.equal(
        net.getDefaultAutoSelectFamilyAttemptTimeout(),
        AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS,
      );
    } finally {
      net.setDefaultAutoSelectFamilyAttemptTimeout(previous);
    }
  });
});
