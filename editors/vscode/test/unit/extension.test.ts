// Unit tests for `editors/vscode/src/extension.ts`: `resolveServerPath`, Restricted Mode
// trust elevation (`onDidGrantWorkspaceTrust`), `restartServer`/`deactivate` cancellation,
// and non-ENOENT server start failure notifications.

import * as assert from 'node:assert/strict';
import * as os from 'node:os';
import * as path from 'node:path';
import type * as vscode from 'vscode';
import {
  installVscodeMock,
  makeDocument,
  MockDisposable,
  MockLSPErrorCodes,
  MockResponseError,
  mockState,
  MockUri,
  resetMock,
} from './vscodeMock';

installVscodeMock();

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { activate, deactivate, resolveServerPath } = require('../../src/extension') as typeof import('../../src/extension');

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function makeExtensionContext(): {
  context: vscode.ExtensionContext;
  subscriptions: MockDisposable[];
} {
  const subscriptions: MockDisposable[] = [];
  const context = {
    subscriptions,
    extensionUri: MockUri.file('/ext'),
  } as unknown as vscode.ExtensionContext;
  return { context, subscriptions };
}

describe('extension', () => {
  let activeSubscriptions: MockDisposable[] = [];

  function activateTracked() {
    const { context, subscriptions } = makeExtensionContext();
    activeSubscriptions = subscriptions;
    return activate(context);
  }

  beforeEach(() => {
    resetMock();
    activeSubscriptions = [];
  });

  afterEach(async () => {
    await deactivate();
    for (const sub of activeSubscriptions) {
      sub.dispose();
    }
    activeSubscriptions = [];
  });

  describe('resolveServerPath', () => {
    it('expands ~, ~/..., and ~\\... against os.homedir()', () => {
      assert.equal(resolveServerPath('~'), os.homedir());
      assert.equal(resolveServerPath('~/bin/ds'), path.join(os.homedir(), 'bin', 'ds'));
      assert.equal(resolveServerPath('~\\bin\\ds'), path.join(os.homedir(), 'bin', 'ds'));
    });

    it('returns bare names and absolute paths unchanged', () => {
      assert.equal(resolveServerPath('ds'), 'ds');
      const abs = path.resolve('/usr/local/bin/ds');
      assert.equal(resolveServerPath(abs), abs);
    });

    it('resolves relative paths against workspaceFolders[0] only when trusted and a folder is open', () => {
      mockState.isTrusted = true;
      mockState.workspaceFolders = [{ uri: MockUri.file('/trusted-ws') }];
      assert.equal(
        resolveServerPath('./target/debug/ds'),
        path.join(path.resolve('/trusted-ws'), 'target', 'debug', 'ds'),
      );

      // Without a workspace folder, relative path stays untouched.
      mockState.workspaceFolders = undefined;
      assert.equal(resolveServerPath('./target/debug/ds'), './target/debug/ds');
    });

    it('never resolves a relative path into an untrusted workspace folder in Restricted Mode', () => {
      mockState.isTrusted = false;
      mockState.workspaceFolders = [{ uri: MockUri.file('/untrusted-repo') }];
      assert.equal(resolveServerPath('./target/debug/ds'), './target/debug/ds');
      assert.equal(resolveServerPath('bin/ds'), 'bin/ds');
    });
  });

  describe('Restricted Mode trust elevation', () => {
    it('stops syntax-only client and restarts with syntaxOnly: false on onDidGrantWorkspaceTrust', async () => {
      mockState.isTrusted = false;
      mockState.workspaceFolders = [{ uri: MockUri.file('/untrusted-repo') }];
      mockState.configValues.set('datascript.server.path', './bin/ds');

      const api = activateTracked();
      await api.ready();

      assert.equal(mockState.createdClients.length, 1);
      const firstClient = mockState.createdClients[0];
      assert.equal(firstClient.started, true);
      assert.equal(firstClient.disposed, false);
      assert.deepEqual(firstClient.clientOptions.initializationOptions, { syntaxOnly: true });
      assert.deepEqual(api.initializationOptions(), { syntaxOnly: true });
      // In Restricted Mode, neither command nor cwd points into the untrusted workspace.
      assert.equal(firstClient.serverOptions.command, './bin/ds');
      assert.equal(firstClient.serverOptions.options?.cwd, os.homedir());

      // Grant workspace trust -> extension stops first client and starts a new one with syntaxOnly: false.
      mockState.isTrusted = true;
      mockState.trustEmitter.fire();
      await api.ready();

      assert.equal(firstClient.disposed, true);
      assert.equal(mockState.createdClients.length, 2);
      const secondClient = mockState.createdClients[1];
      assert.equal(secondClient.started, true);
      assert.deepEqual(mockState.clientLifecycleEvents, ['start:0', 'dispose:0', 'start:1']);
      assert.deepEqual(secondClient.clientOptions.initializationOptions, { syntaxOnly: false });
      assert.deepEqual(api.initializationOptions(), { syntaxOnly: false });
      assert.equal(
        secondClient.serverOptions.command,
        path.join(path.resolve('/untrusted-repo'), 'bin', 'ds'),
      );
      assert.equal(secondClient.serverOptions.options?.cwd, path.resolve('/untrusted-repo'));
    });
  });

  describe('restartServer and deactivate cancel in-flight runs', () => {
    it('cancels active runs when restartServer or deactivate calls stop()', async () => {
      let cancelCount = 0;
      mockState.nextClientSendRequest = (_method, _params, token) => {
        return new Promise((_resolve, reject) => {
          token?.onCancellationRequested(() => {
            cancelCount += 1;
            reject(new MockResponseError(MockLSPErrorCodes.RequestCancelled, 'cancelled'));
          });
        });
      };

      const api = activateTracked();
      await api.ready();

      const doc = makeDocument('file:///workspace/slow.ds', "from 'huge.csv'\n");
      const run1 = mockState.registeredCommands.get('datascript.runFile')!(doc.uri.toString()) as Promise<{
        outcome: string;
      }>;
      await flushMicrotasks();

      // Restarting the server stops the old client and cancels in-flight runs.
      const restartPromise = mockState.registeredCommands.get('datascript.restartServer')!() as Promise<void>;
      await restartPromise;
      const record1 = await run1;
      assert.equal(record1.outcome, 'cancelled');
      assert.equal(cancelCount, 1);
      assert.equal(mockState.createdClients[0].disposed, true);
      assert.equal(mockState.createdClients[1].started, true);

      // Deactivating also cancels any in-flight run before disposing the client.
      const run2 = mockState.registeredCommands.get('datascript.runFile')!(doc.uri.toString()) as Promise<{
        outcome: string;
      }>;
      await flushMicrotasks();
      await deactivate();
      const record2 = await run2;
      assert.equal(record2.outcome, 'cancelled');
      assert.equal(cancelCount, 2);
      assert.equal(mockState.createdClients[1].disposed, true);
    });
  });

  describe('non-ENOENT server start errors', () => {
    it('shows the non-ENOENT error toast with Open Settings and Show Log actions', async () => {
      mockState.nextClientStartError = new Error('EACCES: permission denied');
      mockState.notificationResponses.set('error', 'Open Settings');

      const api = activateTracked();
      await api.ready();
      await flushMicrotasks();

      assert.equal(api.client(), undefined);
      assert.equal(mockState.createdClients[0].disposed, true);
      assert.equal(mockState.notifications.length, 1);
      assert.equal(mockState.notifications[0].kind, 'error');
      assert.match(
        mockState.notifications[0].message,
        /DataScript: the language server `ds` did not start: EACCES: permission denied/,
      );
      assert.deepEqual(mockState.notifications[0].items, ['Open Settings', 'Show Log']);
      assert.deepEqual(mockState.executedCommands, [
        { command: 'workbench.action.openSettings', args: ['datascript.server'] },
      ]);

      // Retry with 'Show Log' selected to verify output.show() is called.
      mockState.notifications.length = 0;
      mockState.nextClientStartError = new Error('spawn failed with code 1');
      mockState.notificationResponses.set('error', 'Show Log');
      await (mockState.registeredCommands.get('datascript.restartServer')!() as Promise<void>);
      await flushMicrotasks();

      assert.equal(mockState.outputChannels[0].showCount, 1);
    });
  });

  describe('api.ready() drains overlapping restarts', () => {
    it('waits until a follow-up restart enqueued while ready() is pending has settled', async () => {
      const api = activateTracked();
      const readyPromise = api.ready();

      // Trigger a config-change restart while the initial start is still in flight.
      mockState.configChangeEmitter.fire({
        affectsConfiguration: (section) => section === 'datascript.server',
      });

      await readyPromise;

      assert.equal(mockState.createdClients.length, 2);
      assert.equal(mockState.createdClients[0].disposed, true);
      assert.equal(mockState.createdClients[1].started, true);
      assert.equal(api.client(), mockState.createdClients[1]);
      assert.deepEqual(mockState.clientLifecycleEvents, ['start:0', 'dispose:0', 'start:1']);
    });
  });
});
