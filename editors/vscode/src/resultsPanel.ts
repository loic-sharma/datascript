// Results panel (M3-06): manages the DataScript Results webview panel that renders the shared
// `web/src/components/results/` virtualized Arrow grid, ECharts charts, sub-tabs, and diagnostic
// cards inside VS Code.

import * as crypto from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';

/** Column metadata returned by `datascript/run` (`format: "arrow"`). */
export interface ArrowColumnPayload {
  name: string;
  type: string;
  arrowType?: string;
}

/** Per-query result payload returned by `datascript/run` (`format: "arrow"`). */
export interface ArrowQueryResultPayload {
  statementIndex: number;
  sourceCount: number;
  columns: ArrowColumnPayload[];
  arrowIpc: string;
  rows: number;
  truncated: boolean;
  durationMs: number;
  render?: Record<string, unknown>;
  diagnostics: unknown[];
}

/** Response payload of `datascript/run` (`format: "arrow"`). */
export interface ArrowRunResultPayload {
  output: string;
  failed: boolean;
  rowLimit?: number;
  durationMs?: number;
  nowMicros?: number;
  diagnosticsVersion?: number;
  diagnostics?: unknown[];
  results?: ArrowQueryResultPayload[];
}

/** Messages sent from the extension host to the webview (mirrors `web/src/vscode/protocol.ts`). */
export type HostToWebviewMessage =
  | {
      type: 'runStarted';
      runId: string;
      title: string;
      statement?: number;
      documentText: string;
      rowLimit: number;
    }
  | {
      type: 'runCompleted';
      runId: string;
      title: string;
      statement?: number;
      documentText: string;
      result: ArrowRunResultPayload;
    }
  | {
      type: 'runCancelled';
      runId: string;
      title: string;
      statement?: number;
      durationMs: number;
    }
  | {
      type: 'runRefused';
      runId: string;
      title: string;
      statement?: number;
      message: string;
    }
  | {
      type: 'rowLimitChanged';
      rowLimit: number;
    }
  | {
      type: 'setReportRender';
      enabled: boolean;
    };

/** Rendered DOM summary posted back by the webview (used by E2E tests). */
export interface WebviewRenderSummary {
  runId: string;
  status: 'idle' | 'running' | 'done' | 'error' | 'cancelled';
  resultCount: number;
  subTabTitles: string[];
  activeView: 'grid' | 'chart' | 'card' | 'none';
  decodedRows: number;
  gridColumnNames: string[];
  hasChartCanvas: boolean;
  renderKind?: string;
  truncated: boolean;
  truncationText?: string;
  singleResultStatusText?: string;
  diagnosticCodes: string[];
  transportError: string | null;
}

type WebviewToHostMessage =
  | { type: 'ready' }
  | { type: 'cancel'; runId: string }
  | { type: 'changeRowLimit'; rowLimit: number }
  | { type: 'exportFile'; filename: string; mimeType: string; base64: string }
  | { type: 'jumpToSpan'; line: number; column: number; endLine: number; endColumn: number }
  | { type: 'rendered'; summary: WebviewRenderSummary };

export interface ResultsPanelCallbacks {
  onCancel(runId: string): void;
  onClosed(): void;
  onChangeRowLimit(rowLimit: number): void;
  onJumpToSpan(
    documentUri: string,
    line: number,
    column: number,
    endLine: number,
    endColumn: number,
  ): void;
}

const VIEW_TYPE = 'datascript.results';
const PANEL_TITLE = 'DataScript Results';
const MAX_PANEL_MAX_ROWS = 1_000_000;

interface RenderWaiter {
  runId: string;
  predicate?: (summary: WebviewRenderSummary) => boolean;
  resolve: (summary: WebviewRenderSummary) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/** Owns the reusable VS Code `WebviewPanel` showing DataScript query results. */
export class ResultsPanelManager implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private ready = false;
  private reportRender = false;
  private pendingRunMessage:
    | Exclude<HostToWebviewMessage, { type: 'rowLimitChanged' | 'setReportRender' }>
    | undefined;
  private pendingRowLimit: number | undefined;
  private currentDocumentUri: string | undefined;
  private latestRendered: WebviewRenderSummary | undefined;
  private readonly renderWaiters: RenderWaiter[] = [];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly callbacks: ResultsPanelCallbacks,
  ) {}

  /** Whether the results webview panel is currently open. */
  isOpen(): boolean {
    return this.panel !== undefined;
  }

  /** The latest DOM render summary reported by the webview. */
  lastRendered(): WebviewRenderSummary | undefined {
    return this.latestRendered;
  }

  /** Enables or disables webview DOM render-summary reporting (used by E2E tests). */
  setReportRender(enabled: boolean): void {
    this.reportRender = enabled;
    if (this.panel && this.ready) {
      void this.panel.webview.postMessage({ type: 'setReportRender', enabled });
    }
  }

  /** Waits until the webview reports a rendered summary matching `runId` (and optional `predicate`). */
  waitForRendered(
    runId: string,
    predicate?: (summary: WebviewRenderSummary) => boolean,
    timeoutMs = 15_000,
  ): Promise<WebviewRenderSummary> {
    if (
      this.latestRendered &&
      this.latestRendered.runId === runId &&
      (!predicate || predicate(this.latestRendered))
    ) {
      return Promise.resolve(this.latestRendered);
    }
    if (!this.reportRender) {
      this.setReportRender(true);
    }
    return new Promise((resolve, reject) => {
      const waiter: RenderWaiter = {
        runId,
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          const idx = this.renderWaiters.indexOf(waiter);
          if (idx >= 0) {
            this.renderWaiters.splice(idx, 1);
          }
          reject(
            new Error(
              `timed out waiting for results panel to render run ${runId} (last: ${JSON.stringify(this.latestRendered)})`,
            ),
          );
        }, timeoutMs),
      };
      this.renderWaiters.push(waiter);
    });
  }

  showRunStarted(msg: Extract<HostToWebviewMessage, { type: 'runStarted' }>): void {
    // Keep `currentDocumentUri` pointing at the results still on screen until `showRunCompleted`
    // replaces them, so clicking an earlier run's diagnostic while a new run is in flight opens
    // the right file.
    this.ensurePanel();
    this.panel?.reveal(vscode.ViewColumn.Beside, true);
    this.postRunMessage(msg);
  }

  showRunCompleted(
    documentUri: string,
    msg: Extract<HostToWebviewMessage, { type: 'runCompleted' }>,
  ): void {
    if (!this.panel) {
      return;
    }
    this.currentDocumentUri = documentUri;
    this.postRunMessage(msg);
  }

  showRunCancelled(msg: Extract<HostToWebviewMessage, { type: 'runCancelled' }>): void {
    if (!this.panel) {
      return;
    }
    this.postRunMessage(msg);
  }

  showRunRefused(msg: Extract<HostToWebviewMessage, { type: 'runRefused' }>): void {
    if (!this.panel) {
      return;
    }
    this.postRunMessage(msg);
  }

  notifyRowLimitChanged(rowLimit: number): void {
    if (!this.panel) {
      return;
    }
    if (this.ready) {
      void this.panel.webview.postMessage({ type: 'rowLimitChanged', rowLimit });
    } else {
      this.pendingRowLimit = rowLimit;
    }
  }

  /** Closes the results panel if open (used by tests and cleanup). */
  close(): void {
    this.panel?.dispose();
  }

  dispose(): void {
    for (const waiter of this.renderWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('results panel disposed'));
    }
    this.panel?.dispose();
    this.panel = undefined;
    this.ready = false;
    this.pendingRunMessage = undefined;
    this.pendingRowLimit = undefined;
  }

  private ensurePanel(): vscode.WebviewPanel {
    if (this.panel) {
      return this.panel;
    }
    const webviewRoot = vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview');
    const created = vscode.window.createWebviewPanel(
      VIEW_TYPE,
      PANEL_TITLE,
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [webviewRoot],
      },
    );
    this.panel = created;
    this.ready = false;
    created.webview.html = this.buildHtml(created.webview, webviewRoot);

    created.webview.onDidReceiveMessage((message: WebviewToHostMessage) => {
      if (!message || typeof message !== 'object' || !('type' in message)) {
        return;
      }
      switch (message.type) {
        case 'ready':
          this.ready = true;
          if (this.reportRender) {
            void created.webview.postMessage({ type: 'setReportRender', enabled: true });
          }
          if (this.pendingRunMessage) {
            const queued = this.pendingRunMessage;
            this.pendingRunMessage = undefined;
            void created.webview.postMessage(queued);
          }
          if (this.pendingRowLimit !== undefined) {
            const limit = this.pendingRowLimit;
            this.pendingRowLimit = undefined;
            void created.webview.postMessage({ type: 'rowLimitChanged', rowLimit: limit });
          }
          break;
        case 'cancel':
          if (typeof message.runId === 'string' && message.runId.length > 0) {
            this.callbacks.onCancel(message.runId);
          }
          break;
        case 'changeRowLimit':
          if (
            Number.isInteger(message.rowLimit) &&
            message.rowLimit >= 1 &&
            message.rowLimit <= MAX_PANEL_MAX_ROWS
          ) {
            this.callbacks.onChangeRowLimit(message.rowLimit);
          }
          break;
        case 'exportFile':
          if (
            typeof message.filename === 'string' &&
            typeof message.mimeType === 'string' &&
            typeof message.base64 === 'string'
          ) {
            void this.saveExportedFile(message.filename, message.mimeType, message.base64);
          }
          break;
        case 'jumpToSpan':
          if (
            this.currentDocumentUri &&
            Number.isFinite(message.line) &&
            Number.isFinite(message.column) &&
            Number.isFinite(message.endLine) &&
            Number.isFinite(message.endColumn)
          ) {
            this.callbacks.onJumpToSpan(
              this.currentDocumentUri,
              message.line,
              message.column,
              message.endLine,
              message.endColumn,
            );
          }
          break;
        case 'rendered':
          if (message.summary && typeof message.summary === 'object') {
            this.handleRendered(message.summary);
          }
          break;
      }
    });

    created.onDidDispose(() => {
      if (this.panel === created) {
        this.panel = undefined;
        this.ready = false;
        this.pendingRunMessage = undefined;
        this.pendingRowLimit = undefined;
        this.latestRendered = undefined;
        for (const waiter of this.renderWaiters.splice(0)) {
          clearTimeout(waiter.timer);
          waiter.reject(new Error('results panel closed'));
        }
      }
      this.callbacks.onClosed();
    });

    return created;
  }

  private postRunMessage(
    message: Exclude<HostToWebviewMessage, { type: 'rowLimitChanged' | 'setReportRender' }>,
  ): void {
    if (!this.panel) {
      return;
    }
    if (this.ready) {
      void this.panel.webview.postMessage(message);
    } else {
      // Only the latest pre-`ready` run message is kept because every run message replaces the
      // webview's displayed run state rather than appending to it.
      this.pendingRunMessage = message;
    }
  }

  private handleRendered(summary: WebviewRenderSummary): void {
    this.latestRendered = summary;
    for (let i = this.renderWaiters.length - 1; i >= 0; i -= 1) {
      const waiter = this.renderWaiters[i];
      if (
        waiter.runId === summary.runId &&
        (!waiter.predicate || waiter.predicate(summary))
      ) {
        clearTimeout(waiter.timer);
        this.renderWaiters.splice(i, 1);
        waiter.resolve(summary);
      }
    }
  }

  private async saveExportedFile(
    filename: string,
    mimeType: string,
    base64: string,
  ): Promise<void> {
    const rawBase = path.win32.basename(path.posix.basename(filename));
    const safeName = rawBase && rawBase !== '.' && rawBase !== '..' ? rawBase : 'chart';
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
    const defaultUri = folder ? vscode.Uri.joinPath(folder, safeName) : undefined;
    const filters: Record<string, string[]> =
      mimeType === 'image/svg+xml'
        ? { 'SVG Image': ['svg'] }
        : mimeType === 'image/png'
          ? { 'PNG Image': ['png'] }
          : { 'All Files': ['*'] };
    const target = await vscode.window.showSaveDialog({ defaultUri, filters });
    if (!target) {
      return;
    }
    try {
      const bytes = Buffer.from(base64, 'base64');
      await vscode.workspace.fs.writeFile(target, bytes);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      void vscode.window.showErrorMessage(`DataScript: failed to save ${safeName}: ${reason}`);
    }
  }

  private buildHtml(webview: vscode.Webview, webviewRoot: vscode.Uri): string {
    const nonce = crypto.randomBytes(16).toString('hex');
    const jsUri = webview.asWebviewUri(vscode.Uri.joinPath(webviewRoot, 'results.js'));
    const cssUri = webview.asWebviewUri(vscode.Uri.joinPath(webviewRoot, 'results.css'));
    // `style-src-attr 'unsafe-inline'` is needed for ECharts HTML tooltip markup (`innerHTML` with
    // inline `style="..."` attributes in `chartOptions.ts` and ECharts's `entry.marker`), while
    // keeping `style-src` locked to the bundled stylesheet (`<style>` elements remain blocked).
    const csp = [
      "default-src 'none'",
      `img-src ${webview.cspSource} data: blob:`,
      `style-src ${webview.cspSource}`,
      "style-src-attr 'unsafe-inline'",
      `script-src 'nonce-${nonce}'`,
    ].join('; ');

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <link rel="stylesheet" href="${cssUri}" />
  <title>${PANEL_TITLE}</title>
</head>
<body>
  <div id="root"></div>
  <script nonce="${nonce}" src="${jsUri}"></script>
</body>
</html>`;
  }
}
