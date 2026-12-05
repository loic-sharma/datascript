// Run (M3-05, M3-06, D-054): runs a DataScript document, or one of its query statements, through
// the server's `datascript/run` request and displays results either in the interactive results
// panel (`format: "arrow"`, default) or in a CLI-style terminal (`format: "text"`), controlled by
// `datascript.run.output`.
//
// The server runs its own copy of the document, which the client keeps in sync as the user
// types, so unsaved edits run without saving. A run is cancelled (`$/cancelRequest`, which stops
// the query on the server) when the user clicks Cancel in the panel, presses Ctrl+C in the
// terminal, closes the panel/terminal, invokes `datascript.cancelRun`, or runs the same document
// again.

import * as vscode from 'vscode';
import {
  CancellationTokenSource,
  LanguageClient,
  LSPErrorCodes,
  ResponseError,
} from 'vscode-languageclient/node';
import {
  ArrowRunResultPayload,
  ResultsPanelManager,
  WebviewRenderSummary,
} from './resultsPanel';

/** Output destination configured by `datascript.run.output`. */
export type RunOutputTarget = 'panel' | 'terminal';

/** The params of `datascript/run` (crates/datascript-lsp/src/run.rs). */
export interface RunParams {
  textDocument: { uri: string };
  /** 1-based, counting query statements only, like `ds run --statement`. */
  statement?: number;
  maxRows?: number;
  color?: boolean;
  /** `"text"` (default, M3-05) or `"arrow"` (M3-06). */
  format?: 'text' | 'arrow';
}

/** The result of `datascript/run`. */
export interface RunResult extends ArrowRunResultPayload {
  /** What `ds run --format table` prints for the run, `\n` line ends (empty for `arrow`). */
  output: string;
  /** Errors from checking, or a runtime error. */
  failed: boolean;
}

/** How a run ended, as the API reports it to tests. */
export interface RunRecord {
  runId: string;
  target: RunOutputTarget;
  uri: string;
  statement?: number;
  /** `ok`, `failed` (errors in the program), `cancelled`, or `refused` (the server said no). */
  outcome: 'ok' | 'failed' | 'cancelled' | 'refused';
  /** The server's text output (for terminal runs), or the reason it refused. */
  output: string;
  /** Everything this run wrote to the terminal (for terminal runs), `\n` line ends. */
  terminalText: string;
  /** Structured Arrow result payload (for panel runs). */
  arrowResult?: RunResult;
}

const RUN_METHOD = 'datascript/run';
const TERMINAL_NAME = 'DataScript';
const DEFAULT_PANEL_MAX_ROWS = 10_000;

/** The commands the server's CodeLenses invoke (crates/datascript-lsp/src/run.rs). */
export const RUN_STATEMENT_COMMAND = 'datascript.runStatement';
export const RUN_FILE_COMMAND = 'datascript.runFile';
export const CANCEL_RUN_COMMAND = 'datascript.cancelRun';

/** A terminal that shows run output and turns Ctrl+C into a cancellation. */
class RunTerminal implements vscode.Pseudoterminal {
  private readonly writer = new vscode.EventEmitter<string>();
  private readonly closer = new vscode.EventEmitter<void>();
  readonly onDidWrite = this.writer.event;
  readonly onDidClose = this.closer.event;
  /** Text written before VS Code opened the terminal. */
  private pending: string[] | undefined = [];
  readonly terminal: vscode.Terminal;

  constructor(
    private readonly onInterrupt: () => void,
    private readonly onClosed: () => void,
  ) {
    this.terminal = vscode.window.createTerminal({ name: TERMINAL_NAME, pty: this });
  }

  open(): void {
    const pending = this.pending ?? [];
    this.pending = undefined;
    for (const text of pending) {
      this.writer.fire(text);
    }
  }

  close(): void {
    this.onClosed();
  }

  handleInput(data: string): void {
    if (data.includes('\x03')) {
      this.onInterrupt();
    }
  }

  /** Writes `text`, turning `\n` into the `\r\n` a terminal needs. */
  write(text: string): void {
    const converted = text.replace(/\r?\n/g, '\r\n');
    if (this.pending) {
      this.pending.push(converted);
    } else {
      this.writer.fire(converted);
    }
  }

  dispose(): void {
    this.terminal.dispose();
    this.writer.dispose();
    this.closer.dispose();
  }
}

interface ActiveRun {
  runId: string;
  target: RunOutputTarget;
  source: CancellationTokenSource;
}

/** Runs documents and owns both the results webview panel and the optional CLI-style terminal. */
export class Runner implements vscode.Disposable {
  private terminal: RunTerminal | undefined;
  private readonly panel: ResultsPanelManager;
  /** The running request of each document, by URI. */
  private readonly running = new Map<string, ActiveRun>();
  private nextRunId = 0;
  private activePanelRunId: string | undefined;
  private last: RunRecord | undefined;

  constructor(
    private readonly client: () => LanguageClient | undefined,
    extensionUri: vscode.Uri,
  ) {
    this.panel = new ResultsPanelManager(extensionUri, {
      onCancel: (runId) => this.cancelById(runId),
      onClosed: () => {
        this.activePanelRunId = undefined;
        this.cancelPanelRuns();
      },
      onChangeRowLimit: (rowLimit) => void this.updatePanelRowLimit(rowLimit),
      onJumpToSpan: (uri, line, column, endLine, endColumn) =>
        void this.jumpToSpan(uri, line, column, endLine, endColumn),
    });
  }

  /** The latest finished run. */
  lastRun(): RunRecord | undefined {
    return this.last;
  }

  /** Whether the results webview panel is currently open. */
  isPanelOpen(): boolean {
    return this.panel.isOpen();
  }

  /** Latest rendered DOM summary reported by the results panel. */
  lastPanelRender(): WebviewRenderSummary | undefined {
    return this.panel.lastRendered();
  }

  /** Waits for the results panel to render `runId` matching optional `predicate`. */
  waitForPanelRender(
    runId: string,
    predicate?: (summary: WebviewRenderSummary) => boolean,
    timeoutMs?: number,
  ): Promise<WebviewRenderSummary> {
    return this.panel.waitForRendered(runId, predicate, timeoutMs);
  }

  /** Closes the results panel if open. */
  closePanel(): void {
    this.panel.close();
  }

  /** `datascript.runStatement`: from a CodeLens (URI and statement), or at the cursor. */
  async runStatement(uri?: string, statement?: number): Promise<RunRecord | undefined> {
    // Trust and the server come first: without them there is no statement to find, and the
    // user should hear the real reason.
    const client = this.runnableClient();
    if (!client) {
      return undefined;
    }
    if (uri !== undefined && statement !== undefined) {
      return this.run(client, vscode.Uri.parse(uri), statement);
    }
    const editor = vscode.window.activeTextEditor;
    if (!editor || !isDataScriptLanguage(editor.document.languageId)) {
      void vscode.window.showInformationMessage('Open a DataScript file to run a statement.');
      return undefined;
    }
    const at = await this.statementAt(client, editor.document, editor.selection.active);
    if (at === undefined) {
      void vscode.window.showInformationMessage(
        'Put the cursor in a query statement to run it. `let` statements run with the queries that use them.',
      );
      return undefined;
    }
    return this.run(client, editor.document.uri, at);
  }

  /** `datascript.runFile`: from a CodeLens (URI), or the active editor. */
  async runFile(uri?: string): Promise<RunRecord | undefined> {
    const client = this.runnableClient();
    if (!client) {
      return undefined;
    }
    if (uri !== undefined) {
      return this.run(client, vscode.Uri.parse(uri));
    }
    const editor = vscode.window.activeTextEditor;
    if (!editor || !isDataScriptLanguage(editor.document.languageId)) {
      void vscode.window.showInformationMessage('Open a DataScript file to run it.');
      return undefined;
    }
    return this.run(client, editor.document.uri);
  }

  /** Cancels every active run. */
  cancelAll(): void {
    for (const active of this.running.values()) {
      active.source.cancel();
    }
  }

  /** Cancels a specific run by id. */
  cancelById(runId: string): void {
    for (const active of this.running.values()) {
      if (active.runId === runId) {
        active.source.cancel();
      }
    }
  }

  /** Notifies the panel when `datascript.run.panelMaxRows` changes externally. */
  syncRowLimitConfig(): void {
    const limit = this.configuredPanelMaxRows();
    this.panel.notifyRowLimitChanged(limit);
  }

  dispose(): void {
    this.cancelAll();
    this.panel.dispose();
    this.terminal?.dispose();
    this.terminal = undefined;
  }

  private cancelPanelRuns(): void {
    for (const active of this.running.values()) {
      if (active.target === 'panel') {
        active.source.cancel();
      }
    }
  }

  private cancelTerminalRuns(): void {
    for (const active of this.running.values()) {
      if (active.target === 'terminal') {
        active.source.cancel();
      }
    }
  }

  private configuredOutputTarget(): RunOutputTarget {
    const raw = vscode.workspace
      .getConfiguration('datascript.run')
      .get<string>('output', 'panel');
    return raw === 'terminal' ? 'terminal' : 'panel';
  }

  private configuredPanelMaxRows(): number {
    const raw = vscode.workspace
      .getConfiguration('datascript.run')
      .get<number>('panelMaxRows', DEFAULT_PANEL_MAX_ROWS);
    return Number.isInteger(raw) && raw >= 1 ? raw : DEFAULT_PANEL_MAX_ROWS;
  }

  private async updatePanelRowLimit(rowLimit: number): Promise<void> {
    const config = vscode.workspace.getConfiguration('datascript.run');
    const target =
      vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0
        ? vscode.ConfigurationTarget.Workspace
        : vscode.ConfigurationTarget.Global;
    try {
      await config.update('panelMaxRows', rowLimit, target);
      void vscode.window.showInformationMessage(
        `DataScript: panel row limit updated to ${rowLimit.toLocaleString('en-US')} rows. Re-run to apply.`,
      );
    } catch (error) {
      this.syncRowLimitConfig();
      const reason = error instanceof Error ? error.message : String(error);
      void vscode.window.showErrorMessage(
        `DataScript: could not update datascript.run.panelMaxRows: ${reason}`,
      );
    }
  }

  private async jumpToSpan(
    documentUri: string,
    line: number,
    column: number,
    endLine: number,
    endColumn: number,
  ): Promise<void> {
    try {
      const parsed = vscode.Uri.parse(documentUri);
      const doc = await vscode.workspace.openTextDocument(parsed);
      const start = new vscode.Position(Math.max(0, line - 1), Math.max(0, column - 1));
      const end = new vscode.Position(Math.max(0, endLine - 1), Math.max(0, endColumn - 1));
      const range = new vscode.Range(start, end);
      const existingColumn = vscode.window.visibleTextEditors.find(
        (e) => e.document.uri.toString() === documentUri,
      )?.viewColumn;
      const editor = await vscode.window.showTextDocument(doc, {
        viewColumn: existingColumn ?? vscode.ViewColumn.One,
        selection: range,
      });
      editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      void vscode.window.showWarningMessage(
        `DataScript: could not open source location: ${reason}`,
      );
    }
  }

  /**
   * The client to run with, or `undefined` after telling the user why nothing can run: the
   * workspace is in Restricted Mode, or the server is not running.
   */
  private runnableClient(): LanguageClient | undefined {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage(
        'DataScript runs no queries in Restricted Mode. Trust the workspace to run it.',
      );
      return undefined;
    }
    const client = this.client();
    if (!client) {
      void vscode.window.showErrorMessage(
        'DataScript: the language server is not running, so nothing can run.',
      );
      return undefined;
    }
    return client;
  }

  /** The query statement whose CodeLens range holds `position`, 1-based. */
  private async statementAt(
    client: LanguageClient,
    document: vscode.TextDocument,
    position: vscode.Position,
  ): Promise<number | undefined> {
    const lenses = (await client.sendRequest('textDocument/codeLens', {
      textDocument: { uri: document.uri.toString() },
    })) as Array<{
      range: { start: { line: number }; end: { line: number } };
      command?: { command: string; arguments?: unknown[] };
    }> | null;
    for (const lens of lenses ?? []) {
      const { start, end } = lens.range;
      if (
        lens.command?.command === RUN_STATEMENT_COMMAND &&
        start.line <= position.line &&
        position.line <= end.line
      ) {
        return Number(lens.command.arguments?.[1]);
      }
    }
    return undefined;
  }

  private async run(
    client: LanguageClient,
    uri: vscode.Uri,
    statement?: number,
  ): Promise<RunRecord | undefined> {
    // The server runs documents it has open; opening is a no-op when the editor has it already.
    const document = await vscode.workspace.openTextDocument(uri);
    const target = this.configuredOutputTarget();
    const runId = String(++this.nextRunId);
    const key = uri.toString();
    // In panel mode there is a single shared results panel, so starting a new panel run cancels
    // any in-flight panel run (even on another document) rather than leaving an orphaned query.
    if (target === 'panel') {
      this.activePanelRunId = runId;
      this.cancelPanelRuns();
    }
    this.running.get(key)?.source.cancel();
    const source = new CancellationTokenSource();
    const active: ActiveRun = { runId, target, source };
    this.running.set(key, active);

    if (target === 'terminal') {
      return this.runInTerminal(client, uri, key, runId, statement, active);
    }
    return this.runInPanel(client, document, key, runId, statement, active);
  }

  private async runInPanel(
    client: LanguageClient,
    document: vscode.TextDocument,
    key: string,
    runId: string,
    statement: number | undefined,
    active: ActiveRun,
  ): Promise<RunRecord> {
    const what = statement === undefined ? 'whole file' : `statement ${statement}`;
    const title = `${vscode.workspace.asRelativePath(document.uri)} (${what})`;
    const documentText = document.getText();
    const rowLimit = this.configuredPanelMaxRows();

    this.activePanelRunId = runId;
    this.panel.showRunStarted(key, {
      type: 'runStarted',
      runId,
      title,
      statement,
      documentText,
      rowLimit,
    });

    const params: RunParams = {
      textDocument: { uri: key },
      statement,
      maxRows: rowLimit,
      format: 'arrow',
    };

    const started = Date.now();
    let record: RunRecord;
    try {
      const result = (await client.sendRequest(
        RUN_METHOD,
        params,
        active.source.token,
      )) as RunResult;
      if (active.source.token.isCancellationRequested) {
        if (this.activePanelRunId === runId) {
          this.panel.showRunCancelled({
            type: 'runCancelled',
            runId,
            title,
            statement,
            durationMs: Date.now() - started,
          });
        }
        record = {
          runId,
          target: 'panel',
          uri: key,
          statement,
          outcome: 'cancelled',
          output: '',
          terminalText: '',
        };
      } else {
        if (this.activePanelRunId === runId) {
          this.panel.showRunCompleted(key, {
            type: 'runCompleted',
            runId,
            title,
            statement,
            documentText,
            result,
          });
        }
        record = {
          runId,
          target: 'panel',
          uri: key,
          statement,
          outcome: result.failed ? 'failed' : 'ok',
          output: '',
          terminalText: '',
          arrowResult: result,
        };
      }
    } catch (error) {
      if (active.source.token.isCancellationRequested || isCancelled(error)) {
        if (this.activePanelRunId === runId) {
          this.panel.showRunCancelled({
            type: 'runCancelled',
            runId,
            title,
            statement,
            durationMs: Date.now() - started,
          });
        }
        record = {
          runId,
          target: 'panel',
          uri: key,
          statement,
          outcome: 'cancelled',
          output: '',
          terminalText: '',
        };
      } else {
        const reason = error instanceof Error ? error.message : String(error);
        if (this.activePanelRunId === runId) {
          this.panel.showRunRefused({
            type: 'runRefused',
            runId,
            title,
            statement,
            message: reason,
          });
        }
        record = {
          runId,
          target: 'panel',
          uri: key,
          statement,
          outcome: 'refused',
          output: reason,
          terminalText: '',
        };
      }
    } finally {
      if (this.running.get(key) === active) {
        this.running.delete(key);
      }
      active.source.dispose();
    }
    this.recordLast(record);
    return record;
  }

  private async runInTerminal(
    client: LanguageClient,
    uri: vscode.Uri,
    key: string,
    runId: string,
    statement: number | undefined,
    active: ActiveRun,
  ): Promise<RunRecord> {
    const terminal = this.ensureTerminal();
    terminal.terminal.show(true);
    let text = '';
    const write = (chunk: string) => {
      text += chunk;
      terminal.write(chunk);
    };
    const what = statement === undefined ? 'whole file' : `statement ${statement}`;
    write(`\x1b[1m▶ ${vscode.workspace.asRelativePath(uri)} (${what})\x1b[0m\n`);

    const params: RunParams = {
      textDocument: { uri: key },
      statement,
      maxRows: vscode.workspace.getConfiguration('datascript.run').get<number>('maxRows', 100),
      color: true,
      format: 'text',
    };
    const started = Date.now();
    const took = () => `${((Date.now() - started) / 1000).toFixed(2)} s`;
    let record: RunRecord;
    try {
      const result = (await client.sendRequest(
        RUN_METHOD,
        params,
        active.source.token,
      )) as RunResult;
      write(result.output);
      write(
        result.failed
          ? `\x1b[2mFailed after ${took()}.\x1b[0m\n\n`
          : `\x1b[2mDone in ${took()}.\x1b[0m\n\n`,
      );
      record = {
        runId,
        target: 'terminal',
        uri: key,
        statement,
        outcome: result.failed ? 'failed' : 'ok',
        output: result.output,
        terminalText: '',
      };
    } catch (error) {
      if (active.source.token.isCancellationRequested || isCancelled(error)) {
        write(`\x1b[2mCancelled after ${took()}.\x1b[0m\n\n`);
        record = {
          runId,
          target: 'terminal',
          uri: key,
          statement,
          outcome: 'cancelled',
          output: '',
          terminalText: '',
        };
      } else {
        const reason = error instanceof Error ? error.message : String(error);
        write(`\x1b[31merror:\x1b[0m ${reason}\n\n`);
        record = {
          runId,
          target: 'terminal',
          uri: key,
          statement,
          outcome: 'refused',
          output: reason,
          terminalText: '',
        };
      }
    } finally {
      if (this.running.get(key) === active) {
        this.running.delete(key);
      }
      active.source.dispose();
    }
    record.terminalText = text;
    this.recordLast(record);
    return record;
  }

  /** Keeps `this.last` monotonic so an earlier cancelled run settling late never overwrites a newer run. */
  private recordLast(record: RunRecord): void {
    if (!this.last || Number(record.runId) >= Number(this.last.runId)) {
      this.last = record;
    }
  }

  private ensureTerminal(): RunTerminal {
    if (!this.terminal) {
      const created: RunTerminal = new RunTerminal(
        () => this.cancelTerminalRuns(),
        () => {
          if (this.terminal === created) {
            this.terminal = undefined;
          }
          this.cancelTerminalRuns();
        },
      );
      this.terminal = created;
    }
    return this.terminal;
  }
}

function isDataScriptLanguage(languageId: string): boolean {
  return languageId === 'datascript' || languageId === 'datascript-notebook';
}

function isCancelled(error: unknown): boolean {
  return error instanceof ResponseError && error.code === LSPErrorCodes.RequestCancelled;
}
