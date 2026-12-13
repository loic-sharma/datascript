// Unit tests for `ResultsPanelManager` (webview-to-host bridge, export sanitization, validation).

import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import type * as vscode from 'vscode';
import { installVscodeMock, mockState, MockUri, resetMock } from './vscodeMock';

installVscodeMock();

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { ResultsPanelManager } = require('../../src/resultsPanel') as typeof import('../../src/resultsPanel');
import type {
  ResultsPanelCallbacks,
  WebviewRenderSummary,
} from '../../src/resultsPanel';

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function makeManager() {
  const cancelled: string[] = [];
  let closedCount = 0;
  const rowLimitChanges: number[] = [];
  const jumps: Array<{
    uri: string;
    line: number;
    column: number;
    endLine: number;
    endColumn: number;
  }> = [];

  const callbacks: ResultsPanelCallbacks = {
    onCancel: (runId) => cancelled.push(runId),
    onClosed: () => {
      closedCount += 1;
    },
    onChangeRowLimit: (limit) => rowLimitChanges.push(limit),
    onJumpToSpan: (uri, line, column, endLine, endColumn) => {
      jumps.push({ uri, line, column, endLine, endColumn });
    },
  };

  const extensionUri = MockUri.file('/ext') as unknown as vscode.Uri;
  const manager = new ResultsPanelManager(extensionUri, callbacks);

  const openAndReady = () => {
    manager.showRunStarted({
      type: 'runStarted',
      runId: '1',
      title: 'query.ds (whole file)',
      documentText: "from 'orders.csv'\n",
      rowLimit: 10_000,
    });
    const panel = mockState.createdPanels[0];
    assert.ok(panel, 'webview panel was created');
    panel.webview.emitMessage({ type: 'ready' });
    return panel;
  };

  return {
    manager,
    cancelled,
    get closedCount() {
      return closedCount;
    },
    rowLimitChanges,
    jumps,
    openAndReady,
  };
}

describe('ResultsPanelManager', () => {
  beforeEach(() => {
    resetMock();
  });

  describe('exportFile / saveExportedFile', () => {
    it('sanitizes path-traversal filenames before passing defaultUri to showSaveDialog', async () => {
      const { manager, openAndReady } = makeManager();
      const panel = openAndReady();
      const cases: Array<[input: string, expectedBase: string]> = [
        ['../../etc/passwd', 'passwd'],
        ['..\\a.svg', 'a.svg'],
        ['.', 'chart'],
        ['..', 'chart'],
        ['', 'chart'],
        ['nested/..\\b.png', 'b.png'],
        ['nested\\..', 'chart'],
        ['normal-chart.svg', 'normal-chart.svg'],
      ];

      for (const [filename, expectedBase] of cases) {
        mockState.saveDialogCalls.length = 0;
        mockState.saveDialogResult = undefined;
        panel.webview.emitMessage({
          type: 'exportFile',
          filename,
          mimeType: 'image/svg+xml',
          base64: Buffer.from('<svg/>', 'utf8').toString('base64'),
        });
        await flushMicrotasks();
        assert.equal(mockState.saveDialogCalls.length, 1, `dialog shown for ${JSON.stringify(filename)}`);
        const defaultUri = mockState.saveDialogCalls[0].defaultUri;
        assert.ok(defaultUri, `defaultUri set for ${JSON.stringify(filename)}`);
        assert.equal(
          defaultUri.fsPath,
          path.join(path.resolve('/workspace'), expectedBase),
          `sanitized ${JSON.stringify(filename)} -> ${expectedBase}`,
        );
      }
      manager.dispose();
    });

    it('uses appropriate save dialog filters for SVG, PNG, and unknown mime types', async () => {
      const { manager, openAndReady } = makeManager();
      const panel = openAndReady();
      mockState.saveDialogResult = undefined;

      panel.webview.emitMessage({
        type: 'exportFile',
        filename: 'chart.svg',
        mimeType: 'image/svg+xml',
        base64: '',
      });
      panel.webview.emitMessage({
        type: 'exportFile',
        filename: 'chart.png',
        mimeType: 'image/png',
        base64: '',
      });
      panel.webview.emitMessage({
        type: 'exportFile',
        filename: 'data.bin',
        mimeType: 'application/octet-stream',
        base64: '',
      });
      await flushMicrotasks();

      assert.deepEqual(
        mockState.saveDialogCalls.map((c) => c.filters),
        [{ 'SVG Image': ['svg'] }, { 'PNG Image': ['png'] }, { 'All Files': ['*'] }],
      );
      manager.dispose();
    });

    it('leaves defaultUri undefined when no workspace folder is open', async () => {
      mockState.workspaceFolders = undefined;
      const { manager, openAndReady } = makeManager();
      const panel = openAndReady();
      mockState.saveDialogResult = undefined;

      panel.webview.emitMessage({
        type: 'exportFile',
        filename: 'chart.png',
        mimeType: 'image/png',
        base64: '',
      });
      await flushMicrotasks();

      assert.equal(mockState.saveDialogCalls.length, 1);
      assert.equal(mockState.saveDialogCalls[0].defaultUri, undefined);
      manager.dispose();
    });

    it('decodes base64 and writes exact bytes to the chosen URI', async () => {
      const { manager, openAndReady } = makeManager();
      const panel = openAndReady();
      const target = MockUri.file('/tmp/exported.png');
      mockState.saveDialogResult = target;

      const rawBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      panel.webview.emitMessage({
        type: 'exportFile',
        filename: 'sales.png',
        mimeType: 'image/png',
        base64: Buffer.from(rawBytes).toString('base64'),
      });
      await flushMicrotasks();

      assert.equal(mockState.writtenFiles.length, 1);
      assert.equal(mockState.writtenFiles[0].uri.fsPath, target.fsPath);
      assert.deepEqual(Array.from(mockState.writtenFiles[0].bytes), Array.from(rawBytes));
      assert.deepEqual(mockState.notifications, []);
      manager.dispose();
    });

    it('does not write or show an error when the user cancels the save dialog', async () => {
      const { manager, openAndReady } = makeManager();
      const panel = openAndReady();
      mockState.saveDialogResult = undefined;

      panel.webview.emitMessage({
        type: 'exportFile',
        filename: 'sales.svg',
        mimeType: 'image/svg+xml',
        base64: Buffer.from('<svg></svg>').toString('base64'),
      });
      await flushMicrotasks();

      assert.equal(mockState.writtenFiles.length, 0);
      assert.deepEqual(mockState.notifications, []);
      manager.dispose();
    });

    it('shows an error toast when vscode.workspace.fs.writeFile rejects', async () => {
      const { manager, openAndReady } = makeManager();
      const panel = openAndReady();
      mockState.saveDialogResult = MockUri.file('/readonly/chart.svg');
      mockState.writeFileError = new Error('EACCES: permission denied');

      panel.webview.emitMessage({
        type: 'exportFile',
        filename: '../../evil/chart.svg',
        mimeType: 'image/svg+xml',
        base64: Buffer.from('<svg/>').toString('base64'),
      });
      await flushMicrotasks();

      assert.equal(mockState.notifications.length, 1);
      assert.equal(mockState.notifications[0].kind, 'error');
      assert.match(mockState.notifications[0].message, /failed to save chart\.svg: EACCES: permission denied/);
      manager.dispose();
    });
  });

  describe('cancel message', () => {
    it('forwards non-empty runId to onCancel and ignores empty/non-string values', () => {
      const { manager, cancelled, openAndReady } = makeManager();
      const panel = openAndReady();

      panel.webview.emitMessage({ type: 'cancel', runId: 'run-42' });
      panel.webview.emitMessage({ type: 'cancel', runId: '' });
      panel.webview.emitMessage({ type: 'cancel', runId: 42 });
      panel.webview.emitMessage({ type: 'cancel' });

      assert.deepEqual(cancelled, ['run-42']);
      manager.dispose();
    });
  });

  describe('changeRowLimit message', () => {
    it('accepts integers in [1, 1_000_000] and rejects invalid payloads', () => {
      const { manager, rowLimitChanges, openAndReady } = makeManager();
      const panel = openAndReady();

      panel.webview.emitMessage({ type: 'changeRowLimit', rowLimit: 1 });
      panel.webview.emitMessage({ type: 'changeRowLimit', rowLimit: 50_000 });
      panel.webview.emitMessage({ type: 'changeRowLimit', rowLimit: 1_000_000 });

      // Invalid payloads must all be rejected.
      panel.webview.emitMessage({ type: 'changeRowLimit', rowLimit: 0 });
      panel.webview.emitMessage({ type: 'changeRowLimit', rowLimit: -10 });
      panel.webview.emitMessage({ type: 'changeRowLimit', rowLimit: 1_000_001 });
      panel.webview.emitMessage({ type: 'changeRowLimit', rowLimit: 1.5 });
      panel.webview.emitMessage({ type: 'changeRowLimit', rowLimit: Number.NaN });
      panel.webview.emitMessage({ type: 'changeRowLimit', rowLimit: Number.POSITIVE_INFINITY });
      panel.webview.emitMessage({ type: 'changeRowLimit', rowLimit: '500' });

      assert.deepEqual(rowLimitChanges, [1, 50_000, 1_000_000]);
      manager.dispose();
    });
  });

  describe('jumpToSpan message', () => {
    it('ignores jumpToSpan before any run has completed and forwards valid spans afterwards', () => {
      const { manager, jumps, openAndReady } = makeManager();
      const panel = openAndReady();

      // No completed run yet -> currentDocumentUri is undefined.
      panel.webview.emitMessage({
        type: 'jumpToSpan',
        line: 1,
        column: 2,
        endLine: 1,
        endColumn: 5,
      });
      assert.deepEqual(jumps, []);

      manager.showRunCompleted('file:///workspace/a.ds', {
        type: 'runCompleted',
        runId: '1',
        title: 'a.ds',
        documentText: 'from a',
        result: { output: '', failed: true, diagnostics: [], results: [] },
      });

      panel.webview.emitMessage({
        type: 'jumpToSpan',
        line: 2,
        column: 5,
        endLine: 2,
        endColumn: 10,
      });
      assert.deepEqual(jumps, [
        { uri: 'file:///workspace/a.ds', line: 2, column: 5, endLine: 2, endColumn: 10 },
      ]);
      manager.dispose();
    });

    it('preserves currentDocumentUri while a newer run is in flight until showRunCompleted replaces it', () => {
      const { manager, jumps, openAndReady } = makeManager();
      const panel = openAndReady();

      manager.showRunCompleted('file:///workspace/first.ds', {
        type: 'runCompleted',
        runId: '1',
        title: 'first.ds',
        documentText: 'from first',
        result: { output: '', failed: true, diagnostics: [], results: [] },
      });

      // Start a newer run for another file; results on screen are still from first.ds.
      manager.showRunStarted({
        type: 'runStarted',
        runId: '2',
        title: 'second.ds',
        documentText: 'from second',
        rowLimit: 10_000,
      });

      panel.webview.emitMessage({
        type: 'jumpToSpan',
        line: 3,
        column: 1,
        endLine: 3,
        endColumn: 4,
      });
      assert.equal(jumps.length, 1);
      assert.equal(jumps[0].uri, 'file:///workspace/first.ds');

      // Once the second run completes, currentDocumentUri switches to second.ds.
      manager.showRunCompleted('file:///workspace/second.ds', {
        type: 'runCompleted',
        runId: '2',
        title: 'second.ds',
        documentText: 'from second',
        result: { output: '', failed: true, diagnostics: [], results: [] },
      });
      panel.webview.emitMessage({
        type: 'jumpToSpan',
        line: 4,
        column: 2,
        endLine: 4,
        endColumn: 6,
      });
      assert.equal(jumps.length, 2);
      assert.equal(jumps[1].uri, 'file:///workspace/second.ds');
      manager.dispose();
    });

    it('rejects NaN and Infinity coordinates', () => {
      const { manager, jumps, openAndReady } = makeManager();
      const panel = openAndReady();
      manager.showRunCompleted('file:///workspace/a.ds', {
        type: 'runCompleted',
        runId: '1',
        title: 'a.ds',
        documentText: '',
        result: { output: '', failed: true, diagnostics: [], results: [] },
      });

      const badPayloads = [
        { type: 'jumpToSpan', line: Number.NaN, column: 1, endLine: 1, endColumn: 2 },
        { type: 'jumpToSpan', line: 1, column: Number.POSITIVE_INFINITY, endLine: 1, endColumn: 2 },
        { type: 'jumpToSpan', line: 1, column: 1, endLine: Number.NEGATIVE_INFINITY, endColumn: 2 },
        { type: 'jumpToSpan', line: 1, column: 1, endLine: 1, endColumn: Number.NaN },
        { type: 'jumpToSpan', line: '1', column: 1, endLine: 1, endColumn: 2 },
      ];
      for (const payload of badPayloads) {
        panel.webview.emitMessage(payload);
      }
      assert.deepEqual(jumps, []);
      manager.dispose();
    });
  });

  describe('malformed and unknown messages', () => {
    it('safely ignores null, primitives, unknown types, and wrong-typed payloads', async () => {
      const { manager, cancelled, rowLimitChanges, jumps, openAndReady } = makeManager();
      const panel = openAndReady();

      const badMessages: unknown[] = [
        null,
        undefined,
        'ready',
        123,
        {},
        { type: 'totallyUnknown', foo: 'bar' },
        { type: 'exportFile', filename: 123, mimeType: 'image/png', base64: '' },
        { type: 'exportFile', filename: 'a.png', mimeType: null, base64: '' },
        { type: 'exportFile', filename: 'a.png', mimeType: 'image/png', base64: 99 },
        { type: 'rendered', summary: null },
        { type: 'rendered' },
      ];
      for (const msg of badMessages) {
        assert.doesNotThrow(() => panel.webview.emitMessage(msg));
      }
      await flushMicrotasks();

      assert.deepEqual(cancelled, []);
      assert.deepEqual(rowLimitChanges, []);
      assert.deepEqual(jumps, []);
      assert.equal(mockState.saveDialogCalls.length, 0);
      manager.dispose();
    });
  });

  describe('queueing and lifecycle', () => {
    it('queues run message and rowLimitChanged before ready and flushes them on ready', () => {
      const { manager } = makeManager();
      manager.showRunStarted({
        type: 'runStarted',
        runId: '1',
        title: 'a.ds',
        documentText: '',
        rowLimit: 10_000,
      });
      manager.notifyRowLimitChanged(5_000);
      manager.setReportRender(true);

      const panel = mockState.createdPanels[0];
      assert.deepEqual(panel.webview.postedMessages, []);

      panel.webview.emitMessage({ type: 'ready' });
      assert.deepEqual(
        panel.webview.postedMessages.map((m) => (m as { type: string }).type),
        ['setReportRender', 'runStarted', 'rowLimitChanged'],
      );
      assert.deepEqual(panel.webview.postedMessages[2], {
        type: 'rowLimitChanged',
        rowLimit: 5_000,
      });
      manager.dispose();
    });

    it('resolves waitForRendered on matching rendered summary and rejects when closed', async () => {
      const { manager, openAndReady } = makeManager();
      const panel = openAndReady();

      const waitOk = manager.waitForRendered('1', (s) => s.status === 'done', 5_000);
      const summary: WebviewRenderSummary = {
        runId: '1',
        status: 'done',
        resultCount: 1,
        subTabTitles: [],
        activeView: 'grid',
        decodedRows: 2,
        gridColumnNames: ['a'],
        hasChartCanvas: false,
        truncated: false,
        rowLimit: 10_000,
        diagnosticCodes: [],
        transportError: null,
      };
      panel.webview.emitMessage({ type: 'rendered', summary });
      assert.deepEqual(await waitOk, summary);

      const waitClosed = manager.waitForRendered('2', undefined, 5_000);
      manager.close();
      await assert.rejects(waitClosed, /results panel closed/);
    });
  });
});
