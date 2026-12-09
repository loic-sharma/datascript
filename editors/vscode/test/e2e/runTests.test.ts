import * as assert from 'node:assert/strict';
import { downloadVSCodeWithRetry } from './runTests';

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
