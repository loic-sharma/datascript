// Unit tests for `Runner` (`editors/vscode/src/run.ts`): row-limit config/rollback, jumpToSpan,
// refused runs, cross-document superseding, non-DataScript editors, cancellation, and statementAt.

import * as assert from 'node:assert/strict';
import type * as vscode from 'vscode';
import type { LanguageClient } from 'vscode-languageclient/node';
import {
  installVscodeMock,
  makeDocument,
  makeEditor,
  MockDisposable,
  MockLSPErrorCodes,
  MockResponseError,
  mockState,
  MockUri,
  resetMock,
} from './vscodeMock';

installVscodeMock();

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { RUN_STATEMENT_COMMAND, Runner } = require('../../src/run') as typeof import('../../src/run');
import type { RunParams, RunResult } from '../../src/run';

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function makeFakeClient(
  sendRequest: (
    method: string,
    params?: unknown,
    token?: {
      isCancellationRequested: boolean;
      onCancellationRequested: (cb: () => void) => MockDisposable;
    },
  ) => Promise<unknown>,
): LanguageClient {
  return {
    sendRequest,
  } as unknown as LanguageClient;
}

describe('Runner', () => {
  beforeEach(() => {
    resetMock();
  });

  describe('changeRowLimit bridge and configuredPanelMaxRows', () => {
    it('updates Global configuration on valid changeRowLimit and shows info toast', async () => {
      const client = makeFakeClient(async () => ({ output: '', failed: false, results: [] }));
      const runner = new Runner(() => client, MockUri.file('/ext') as unknown as vscode.Uri);
      const doc = makeDocument('file:///workspace/q.ds', "from 'orders.csv'\n");

      await runner.runFile(doc.uri.toString());
      const panel = mockState.createdPanels[0];
      panel.webview.emitMessage({ type: 'ready' });
      panel.webview.emitMessage({ type: 'changeRowLimit', rowLimit: 25_000 });
      await flushMicrotasks();

      assert.deepEqual(mockState.configUpdates, [
        { section: 'datascript.run', key: 'panelMaxRows', value: 25_000, target: 1 },
      ]);
      assert.ok(
        mockState.notifications.some(
          (n) => n.kind === 'info' && /25,000 rows\. Re-run to apply\./.test(n.message),
        ),
      );
      runner.dispose();
    });

    it('rolls back webview row limit and shows error toast when config.update rejects', async () => {
      mockState.configValues.set('datascript.run.panelMaxRows', 5_000);
      mockState.configUpdateImpl = async () => {
        throw new Error('settings file is read-only');
      };
      const client = makeFakeClient(async () => ({ output: '', failed: false, results: [] }));
      const runner = new Runner(() => client, MockUri.file('/ext') as unknown as vscode.Uri);
      const doc = makeDocument('file:///workspace/q.ds', "from 'orders.csv'\n");

      await runner.runFile(doc.uri.toString());
      const panel = mockState.createdPanels[0];
      panel.webview.emitMessage({ type: 'ready' });
      panel.webview.postedMessages.length = 0;

      panel.webview.emitMessage({ type: 'changeRowLimit', rowLimit: 50_000 });
      await flushMicrotasks();

      assert.deepEqual(panel.webview.postedMessages, [
        { type: 'rowLimitChanged', rowLimit: 5_000 },
      ]);
      assert.ok(
        mockState.notifications.some(
          (n) => n.kind === 'error' && /settings file is read-only/.test(n.message),
        ),
      );
      runner.dispose();
    });

    it('falls back to 10_000 for 0, -1, and non-integers, and clamps values > 1_000_000', async () => {
      const seenMaxRows: Array<number | undefined> = [];
      const client = makeFakeClient(async (_method, params) => {
        seenMaxRows.push((params as RunParams).maxRows);
        return { output: '', failed: false, results: [] };
      });
      const runner = new Runner(() => client, MockUri.file('/ext') as unknown as vscode.Uri);
      const doc = makeDocument('file:///workspace/q.ds', "from 'orders.csv'\n");

      for (const configured of [0, -1, 1.5, Number.NaN, 2_500_000, 1_000_000, 500]) {
        mockState.configValues.set('datascript.run.panelMaxRows', configured);
        await runner.runFile(doc.uri.toString());
      }

      assert.deepEqual(seenMaxRows, [10_000, 10_000, 10_000, 10_000, 1_000_000, 1_000_000, 500]);
      runner.dispose();
    });
  });

  describe('jumpToSpan', () => {
    it('opens the document, preserves existing viewColumn, reveals the target span, and clamps <= 0 to 0', async () => {
      const client = makeFakeClient(async () => ({ output: '', failed: true, results: [] }));
      const runner = new Runner(() => client, MockUri.file('/ext') as unknown as vscode.Uri);
      const doc = makeDocument('file:///workspace/err.ds', "from 'orders.csv'\n| project amout\n");
      const editor = makeEditor(doc, { line: 0, character: 0 }, 2);
      mockState.visibleTextEditors = [editor];

      await runner.runFile(doc.uri.toString());
      const panel = mockState.createdPanels[0];
      panel.webview.emitMessage({ type: 'ready' });

      // Normal 1-based span -> 0-based (line 1, col 10 .. line 1, col 15).
      panel.webview.emitMessage({
        type: 'jumpToSpan',
        line: 2,
        column: 11,
        endLine: 2,
        endColumn: 16,
      });
      await flushMicrotasks();

      assert.equal(mockState.showTextDocumentCalls.length, 1);
      const opts = mockState.showTextDocumentCalls[0].options as {
        viewColumn: number;
        selection: { start: { line: number; character: number }; end: { line: number; character: number } };
      };
      assert.equal(opts.viewColumn, 2);
      assert.deepEqual(
        [opts.selection.start.line, opts.selection.start.character, opts.selection.end.line, opts.selection.end.character],
        [1, 10, 1, 15],
      );
      assert.equal(editor.revealedRanges.length, 1);
      assert.equal(editor.revealedRanges[0].revealType, 2);

      // Zero and negative 1-based coordinates clamp to 0; when not already visible, falls back to ViewColumn.One (1).
      mockState.visibleTextEditors = [];
      panel.webview.emitMessage({
        type: 'jumpToSpan',
        line: 0,
        column: -4,
        endLine: -2,
        endColumn: 0,
      });
      await flushMicrotasks();

      const clampedOpts = mockState.showTextDocumentCalls[1].options as {
        viewColumn: number;
        selection: { start: { line: number; character: number }; end: { line: number; character: number } };
      };
      assert.equal(clampedOpts.viewColumn, 1);
      assert.deepEqual(
        [
          clampedOpts.selection.start.line,
          clampedOpts.selection.start.character,
          clampedOpts.selection.end.line,
          clampedOpts.selection.end.character,
        ],
        [0, 0, 0, 0],
      );
      runner.dispose();
    });

    it('shows a warning notification when opening the document fails', async () => {
      const client = makeFakeClient(async () => ({ output: '', failed: true, results: [] }));
      const runner = new Runner(() => client, MockUri.file('/ext') as unknown as vscode.Uri);
      const doc = makeDocument('file:///workspace/gone.ds', 'from a\n');

      await runner.runFile(doc.uri.toString());
      const panel = mockState.createdPanels[0];
      panel.webview.emitMessage({ type: 'ready' });
      mockState.openTextDocumentError = new Error('file was deleted');

      panel.webview.emitMessage({
        type: 'jumpToSpan',
        line: 1,
        column: 1,
        endLine: 1,
        endColumn: 2,
      });
      await flushMicrotasks();

      assert.ok(
        mockState.notifications.some(
          (n) => n.kind === 'warning' && /could not open source location: file was deleted/.test(n.message),
        ),
      );
      runner.dispose();
    });
  });

  describe('refused outcomes', () => {
    it('shows runRefused in panel mode and records outcome: refused', async () => {
      const client = makeFakeClient(async () => {
        throw new Error('statement 9 is out of range');
      });
      const runner = new Runner(() => client, MockUri.file('/ext') as unknown as vscode.Uri);
      const doc = makeDocument('file:///workspace/q.ds', "from 'orders.csv'\n");

      const record = await runner.runStatement(doc.uri.toString(), 9);
      assert.ok(record);
      assert.equal(record.outcome, 'refused');
      assert.equal(record.output, 'statement 9 is out of range');
      assert.equal(record.target, 'panel');

      const panel = mockState.createdPanels[0];
      panel.webview.emitMessage({ type: 'ready' });
      assert.deepEqual(panel.webview.postedMessages, [
        {
          type: 'runRefused',
          runId: record.runId,
          title: 'q.ds (statement 9)',
          statement: 9,
          message: 'statement 9 is out of range',
        },
      ]);
      runner.dispose();
    });

    it('writes red error text in terminal mode and records outcome: refused', async () => {
      mockState.configValues.set('datascript.run.output', 'terminal');
      const client = makeFakeClient(async () => {
        throw new Error('server refused run');
      });
      const runner = new Runner(() => client, MockUri.file('/ext') as unknown as vscode.Uri);
      const doc = makeDocument('file:///workspace/q.ds', "from 'orders.csv'\n");

      const record = await runner.runFile(doc.uri.toString());
      assert.ok(record);
      assert.equal(record.outcome, 'refused');
      assert.equal(record.target, 'terminal');
      assert.equal(record.output, 'server refused run');
      assert.match(record.terminalText, /\x1b\[31merror:\x1b\[0m server refused run/);
      assert.ok(mockState.createdTerminals[0].written.join('').includes('\x1b[31merror:\x1b[0m server refused run'));
      runner.dispose();
    });
  });

  describe('cancellation and cross-document superseding', () => {
    it('forwards panel cancel button message to active run cancellation token', async () => {
      let rejectRun!: (err: unknown) => void;
      let cancelRequested = false;
      const client = makeFakeClient((_method, _params, token) => {
        token?.onCancellationRequested(() => {
          cancelRequested = true;
          rejectRun(new MockResponseError(MockLSPErrorCodes.RequestCancelled, 'cancelled'));
        });
        return new Promise((_resolve, reject) => {
          rejectRun = reject;
        });
      });

      const runner = new Runner(() => client, MockUri.file('/ext') as unknown as vscode.Uri);
      const doc = makeDocument('file:///workspace/slow.ds', "from 'huge.csv'\n");
      const pending = runner.runFile(doc.uri.toString());
      await flushMicrotasks();

      const panel = mockState.createdPanels[0];
      panel.webview.emitMessage({ type: 'ready' });
      const started = panel.webview.postedMessages[0] as { type: string; runId: string };
      assert.equal(started.type, 'runStarted');

      panel.webview.emitMessage({ type: 'cancel', runId: started.runId });
      const record = await pending;
      assert.equal(cancelRequested, true);
      assert.equal(record?.outcome, 'cancelled');
      assert.equal((panel.webview.postedMessages[1] as { type: string }).type, 'runCancelled');
      runner.dispose();
    });

    it('prevents stale runCancelled from doc A from clobbering doc B in panel mode', async () => {
      const deferred = new Map<
        string,
        {
          resolve: (val: RunResult) => void;
          reject: (err: unknown) => void;
          cancelled: boolean;
        }
      >();
      const client = makeFakeClient((_method, params, token) => {
        const uri = (params as RunParams).textDocument.uri;
        return new Promise((resolve, reject) => {
          const entry = { resolve, reject, cancelled: false };
          deferred.set(uri, entry);
          token?.onCancellationRequested(() => {
            entry.cancelled = true;
          });
        });
      });

      const runner = new Runner(() => client, MockUri.file('/ext') as unknown as vscode.Uri);
      const docA = makeDocument('file:///workspace/a.ds', "from 'a.csv'\n");
      const docB = makeDocument('file:///workspace/b.ds', "from 'b.csv'\n");

      const runA = runner.runFile(docA.uri.toString());
      await flushMicrotasks();
      const panel = mockState.createdPanels[0];
      panel.webview.emitMessage({ type: 'ready' });

      // Start doc B while doc A is still in flight.
      const runB = runner.runFile(docB.uri.toString());
      await flushMicrotasks();

      const entryA = deferred.get(docA.uri.toString())!;
      const entryB = deferred.get(docB.uri.toString())!;
      assert.equal(entryA.cancelled, true, 'starting doc B cancels doc A');
      assert.equal(entryB.cancelled, false);

      // Doc B finishes first, then stale doc A settles with RequestCancelled.
      entryB.resolve({ output: '', failed: false, results: [] });
      const recordB = await runB;
      assert.equal(recordB?.outcome, 'ok');

      entryA.reject(new MockResponseError(MockLSPErrorCodes.RequestCancelled, 'cancelled'));
      const recordA = await runA;
      assert.equal(recordA?.outcome, 'cancelled');

      // Panel must NOT have received a stale `runCancelled` after doc B's `runCompleted`.
      const msgTypes = panel.webview.postedMessages.map((m) => ({
        type: (m as { type: string }).type,
        runId: (m as { runId: string }).runId,
      }));
      assert.deepEqual(msgTypes, [
        { type: 'runStarted', runId: recordA!.runId },
        { type: 'runStarted', runId: recordB!.runId },
        { type: 'runCompleted', runId: recordB!.runId },
      ]);
      // `lastRun()` stays monotonic and still points at doc B.
      assert.equal(runner.lastRun()?.runId, recordB!.runId);
      runner.dispose();
    });

    it('cancels an in-flight terminal run via cancelAll (datascript.cancelRun)', async () => {
      mockState.configValues.set('datascript.run.output', 'terminal');
      let cancelRequested = false;
      const client = makeFakeClient((_method, _params, token) => {
        return new Promise((_resolve, reject) => {
          token?.onCancellationRequested(() => {
            cancelRequested = true;
            reject(new MockResponseError(MockLSPErrorCodes.RequestCancelled, 'cancelled'));
          });
        });
      });

      const runner = new Runner(() => client, MockUri.file('/ext') as unknown as vscode.Uri);
      const doc = makeDocument('file:///workspace/slow.ds', "from 'huge.csv'\n");
      const pending = runner.runFile(doc.uri.toString());
      await flushMicrotasks();

      runner.cancelAll();
      const record = await pending;
      assert.equal(cancelRequested, true);
      assert.equal(record?.target, 'terminal');
      assert.equal(record?.outcome, 'cancelled');
      assert.match(record?.terminalText ?? '', /Cancelled after \d+\.\d\d s\./);
      runner.dispose();
    });
  });

  describe('non-DataScript and missing active editors', () => {
    it('shows an info message and sends no request when active editor is missing or not DataScript', async () => {
      let requests = 0;
      const client = makeFakeClient(async () => {
        requests += 1;
        return null;
      });
      const runner = new Runner(() => client, MockUri.file('/ext') as unknown as vscode.Uri);

      // No active editor.
      mockState.activeTextEditor = undefined;
      assert.equal(await runner.runFile(), undefined);
      assert.equal(await runner.runStatement(), undefined);

      // Markdown active editor.
      const mdDoc = makeDocument('file:///workspace/README.md', '# hello\n', 'markdown');
      mockState.activeTextEditor = makeEditor(mdDoc);
      assert.equal(await runner.runFile(), undefined);
      assert.equal(await runner.runStatement(), undefined);

      assert.equal(requests, 0);
      assert.deepEqual(
        mockState.notifications.map((n) => [n.kind, n.message]),
        [
          ['info', 'Open a DataScript file to run it.'],
          ['info', 'Open a DataScript file to run a statement.'],
          ['info', 'Open a DataScript file to run it.'],
          ['info', 'Open a DataScript file to run a statement.'],
        ],
      );
      runner.dispose();
    });
  });

  describe('statementAt same-line character offsets', () => {
    it('selects the second statement when two queries share a single line', async () => {
      const ranStatements: Array<number | undefined> = [];
      const doc = makeDocument(
        'file:///workspace/inline.ds',
        "from 'a.csv' | count; from 'b.csv' | take 1\n",
      );
      const client = makeFakeClient(async (method, params) => {
        if (method === 'textDocument/codeLens') {
          return [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 20 } },
              command: { command: RUN_STATEMENT_COMMAND, arguments: [doc.uri.toString(), 1] },
            },
            {
              range: { start: { line: 0, character: 22 }, end: { line: 0, character: 43 } },
              command: { command: RUN_STATEMENT_COMMAND, arguments: [doc.uri.toString(), 2] },
            },
          ];
        }
        ranStatements.push((params as RunParams).statement);
        return { output: '', failed: false, results: [] };
      });
      const runner = new Runner(() => client, MockUri.file('/ext') as unknown as vscode.Uri);

      // Cursor inside the second statement on line 0 (character 30).
      mockState.activeTextEditor = makeEditor(doc, { line: 0, character: 30 });
      const second = await runner.runStatement();
      assert.equal(second?.statement, 2);

      // Cursor inside the first statement on line 0 (character 5).
      mockState.activeTextEditor = makeEditor(doc, { line: 0, character: 5 });
      const first = await runner.runStatement();
      assert.equal(first?.statement, 1);

      // Cursor in the whitespace between statements (character 21) -> runs nothing.
      mockState.activeTextEditor = makeEditor(doc, { line: 0, character: 21 });
      const gap = await runner.runStatement();
      assert.equal(gap, undefined);

      assert.deepEqual(ranStatements, [2, 1]);
      runner.dispose();
    });
  });
});
