import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import * as vscode from 'vscode';
import type { LanguageClient } from 'vscode-languageclient/node';
import type { DataScriptApi } from '../../../src/extension';

/** Activates the extension and waits for its server to start. */
export async function activate(): Promise<DataScriptApi> {
  const extension = vscode.extensions.getExtension<DataScriptApi>('datascript.datascript');
  assert.ok(extension, 'the extension is installed');
  const api = await extension.activate();
  await api.ready();
  assert.ok(api.client(), 'the language server started');
  return api;
}

export function workspaceFile(name: string): vscode.Uri {
  const folder = vscode.workspace.workspaceFolders?.[0];
  assert.ok(folder, 'a workspace folder is open');
  return vscode.Uri.joinPath(folder.uri, name);
}

/** Writes `text` to `name` in the workspace folder. */
export function write(name: string, text: string): vscode.Uri {
  const uri = workspaceFile(name);
  fs.mkdirSync(path.dirname(uri.fsPath), { recursive: true });
  fs.writeFileSync(uri.fsPath, text);
  return uri;
}

/** Writes and opens a script. */
export async function open(name: string, text: string): Promise<vscode.TextDocument> {
  const document = await vscode.workspace.openTextDocument(write(name, text));
  await vscode.window.showTextDocument(document);
  assert.equal(document.languageId, 'datascript');
  return document;
}

/** The diagnostic codes of `uri`, in order. */
export function codes(uri: vscode.Uri): string[] {
  return vscode.languages.getDiagnostics(uri).map((d) => {
    const code = d.code;
    return typeof code === 'object' ? String(code.value) : String(code);
  });
}

/** Waits until the codes of `uri` are `expected`, failing after `timeoutMs`. */
export function waitForCodes(
  uri: vscode.Uri,
  expected: string[],
  timeoutMs = 20_000,
): Promise<vscode.Diagnostic[]> {
  return new Promise((resolve, reject) => {
    const matches = () => JSON.stringify(codes(uri)) === JSON.stringify(expected);
    const finish = () => {
      clearTimeout(timer);
      subscription.dispose();
      resolve(vscode.languages.getDiagnostics(uri));
    };
    const timer = setTimeout(() => {
      subscription.dispose();
      const name = uri.scheme === 'file' ? path.basename(uri.fsPath) : uri.toString();
      reject(
        new Error(`${name} has [${codes(uri).join(', ')}], expected [${expected.join(', ')}]`),
      );
    }, timeoutMs);
    const subscription = vscode.languages.onDidChangeDiagnostics(() => {
      if (matches()) {
        finish();
      }
    });
    if (matches()) {
      finish();
    }
  });
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The CodeLenses VS Code shows for `uri`, resolved. */
export async function codeLenses(uri: vscode.Uri): Promise<vscode.CodeLens[]> {
  const lenses = await vscode.commands.executeCommand<vscode.CodeLens[]>(
    'vscode.executeCodeLensProvider',
    uri,
  );
  return lenses ?? [];
}

/** The open terminal named `name`, waiting via `onDidOpenTerminal` for it to appear. */
export function terminalNamed(name: string, timeoutMs = 10_000): Promise<vscode.Terminal> {
  const existing = vscode.window.terminals.find((t) => t.name === name);
  if (existing) {
    return Promise.resolve(existing);
  }
  return new Promise((resolve, reject) => {
    const finish = (terminal: vscode.Terminal) => {
      clearTimeout(timer);
      subscription.dispose();
      resolve(terminal);
    };
    const timer = setTimeout(() => {
      subscription.dispose();
      reject(new Error(`no terminal named ${name}`));
    }, timeoutMs);
    const subscription = vscode.window.onDidOpenTerminal((terminal) => {
      if (terminal.name === name) {
        finish(terminal);
      }
    });
    const found = vscode.window.terminals.find((t) => t.name === name);
    if (found) {
      finish(found);
    }
  });
}

/** Shows `terminal` and waits until VS Code reports it as `vscode.window.activeTerminal`. */
export async function focusTerminal(
  terminal: vscode.Terminal,
  timeoutMs = 10_000,
): Promise<void> {
  if (vscode.window.activeTerminal === terminal) {
    terminal.show(false);
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer);
      subscription.dispose();
      resolve();
    };
    const timer = setTimeout(() => {
      subscription.dispose();
      reject(new Error(`timed out waiting for terminal "${terminal.name}" to become active`));
    }, timeoutMs);
    const subscription = vscode.window.onDidChangeActiveTerminal((active) => {
      if (active === terminal) {
        finish();
      }
    });
    terminal.show(false);
    if (vscode.window.activeTerminal === terminal) {
      finish();
    }
  });
}

/** Waits until `terminal` is closed and removed from `vscode.window.terminals`. */
export function waitForTerminalClosed(
  terminal: vscode.Terminal,
  timeoutMs = 10_000,
): Promise<void> {
  if (!vscode.window.terminals.includes(terminal)) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer);
      subscription.dispose();
      resolve();
    };
    const timer = setTimeout(() => {
      subscription.dispose();
      reject(new Error(`timed out waiting for terminal "${terminal.name}" to close`));
    }, timeoutMs);
    const subscription = vscode.window.onDidCloseTerminal((closed) => {
      if (closed === terminal) {
        finish();
      }
    });
    if (!vscode.window.terminals.includes(terminal)) {
      finish();
    }
  });
}

interface WorkspaceFeatureLike {
  getState(): { kind: string; registrations?: boolean };
}

/** Whether the LSP server has dynamically registered `workspace/didChangeWatchedFiles`. */
export function isFileWatcherRegistered(client: LanguageClient): boolean {
  const getFeature = (
    client as unknown as { getFeature(method: string): WorkspaceFeatureLike | undefined }
  ).getFeature.bind(client);
  const state = getFeature('workspace/didChangeWatchedFiles')?.getState();
  return Boolean(state?.registrations);
}

/**
 * Waits until the server's asynchronous `initialized` handler finishes dynamically registering
 * `workspace/didChangeWatchedFiles` with the client.
 */
export async function waitForFileWatcherRegistered(
  api: DataScriptApi,
  timeoutMs = 10_000,
): Promise<void> {
  const client = api.client();
  assert.ok(client, 'language client is running');
  const deadline = Date.now() + timeoutMs;
  while (!isFileWatcherRegistered(client)) {
    if (Date.now() >= deadline) {
      throw new Error(
        `timed out waiting for workspace/didChangeWatchedFiles registration after ${timeoutMs}ms`,
      );
    }
    await sleep(25);
  }
}

/**
 * Invokes `trigger` to start a `datascript/run` request for `uri` and resolves once `Runner.run`
 * has registered the active run, opened/revealed the panel or terminal, and `vscode-languageclient`
 * has registered the cancellation listener and queued the request on stdio.
 */
export async function startRunAndWaitUntilDispatched<T>(
  api: DataScriptApi,
  uri: vscode.Uri,
  trigger: () => Thenable<T>,
  timeoutMs = 15_000,
): Promise<{ run: Thenable<T> }> {
  const client = api.client();
  assert.ok(client, 'language client is running');
  const targetUri = uri.toString();

  type SendRequestFn = (...args: unknown[]) => Promise<unknown>;
  const patchedClient = client as unknown as { sendRequest: SendRequestFn };
  const hadOwn = Object.prototype.hasOwnProperty.call(client, 'sendRequest');
  const savedSendRequest = patchedClient.sendRequest;

  let restored = false;
  const restore = () => {
    if (restored) {
      return;
    }
    restored = true;
    if (hadOwn) {
      patchedClient.sendRequest = savedSendRequest;
    } else {
      delete (patchedClient as { sendRequest?: SendRequestFn }).sendRequest;
    }
  };

  let resolveDispatched!: () => void;
  let timer: NodeJS.Timeout | undefined;
  const dispatched = new Promise<void>((resolve, reject) => {
    resolveDispatched = resolve;
    timer = setTimeout(
      () =>
        reject(
          new Error(
            `timed out waiting for datascript/run dispatch for ${targetUri} after ${timeoutMs}ms`,
          ),
        ),
      timeoutMs,
    );
  });

  patchedClient.sendRequest = (...args: unknown[]) => {
    const [method, params] = args;
    const paramUri =
      typeof params === 'object' &&
      params !== null &&
      'textDocument' in params &&
      typeof (params as { textDocument?: { uri?: unknown } }).textDocument?.uri === 'string'
        ? (params as { textDocument: { uri: string } }).textDocument.uri
        : undefined;
    const promise = savedSendRequest.apply(client, args);
    if (method === 'datascript/run' && paramUri === targetUri) {
      restore();
      // Drain microtasks (`LanguageClient.sendRequest`'s `await this.$start()`,
      // `token.onCancellationRequested(...)`, and `messageWriter.write(...)`) before returning.
      setImmediate(resolveDispatched);
    }
    return promise;
  };

  const run = trigger();
  let completed = false;
  const earlyExit = Promise.resolve(run).then(
    (value) => {
      if (!completed) {
        throw new Error(
          `run for ${targetUri} settled before datascript/run was dispatched: ${JSON.stringify(value)}`,
        );
      }
    },
    (err) => {
      if (!completed) {
        throw err;
      }
    },
  );
  // Prevent unhandled rejection if `dispatched` settles first and `run` later rejects.
  earlyExit.catch(() => undefined);

  try {
    await Promise.race([dispatched, earlyExit]);
    completed = true;
  } finally {
    completed = true;
    clearTimeout(timer);
    restore();
  }
  // Wrap in a plain object so JS `async` does not assimilate/await the in-flight `run` Thenable.
  return { run };
}

/** A notification shown through `vscode.window.show*Message`. */
export interface ShownMessage {
  message: string;
  items: string[];
}

/** The `vscode.window` notification methods `captureMessages` can intercept. */
export type MessageKind = 'showInformationMessage' | 'showWarningMessage' | 'showErrorMessage';

/**
 * Intercepts `vscode.window.showInformationMessage`, `showWarningMessage` or `showErrorMessage`
 * while `body` runs, returning what was shown and always restoring the original method.
 */
export async function captureMessages(
  kind: MessageKind,
  body: (captured: ShownMessage[]) => Promise<void>,
): Promise<ShownMessage[]> {
  const captured: ShownMessage[] = [];
  const win = vscode.window as unknown as Record<
    MessageKind,
    (...args: unknown[]) => Thenable<unknown>
  >;
  const original = win[kind];
  win[kind] = (message: unknown, ...rest: unknown[]) => {
    const items = rest
      .filter((arg) => typeof arg === 'string' || (typeof arg === 'object' && arg !== null && 'title' in arg))
      .map((arg) => (typeof arg === 'string' ? arg : String((arg as { title: unknown }).title)));
    captured.push({ message: String(message), items });
    return Promise.resolve(undefined);
  };
  try {
    await body(captured);
  } finally {
    win[kind] = original;
  }
  return captured;
}

/** Updates a `datascript.server.*` workspace setting and waits for the restart it triggers. */
export async function updateServerSetting(
  api: DataScriptApi,
  key: string,
  value: unknown,
  timeoutMs = 10_000,
): Promise<void> {
  const config = vscode.workspace.getConfiguration('datascript.server');
  if (isDeepStrictEqual(config.inspect(key)?.workspaceValue, value)) {
    await api.ready();
    return;
  }
  const fullKey = `datascript.server.${key}`;
  let resolveChanged!: () => void;
  let timer: NodeJS.Timeout | undefined;
  const changed = new Promise<void>((resolve, reject) => {
    resolveChanged = resolve;
    timer = setTimeout(
      () =>
        reject(
          new Error(`timed out waiting for ${fullKey} configuration change after ${timeoutMs}ms`),
        ),
      timeoutMs,
    );
  });
  const subscription = vscode.workspace.onDidChangeConfiguration((event) => {
    if (
      event.affectsConfiguration(fullKey) &&
      isDeepStrictEqual(
        vscode.workspace.getConfiguration('datascript.server').inspect(key)?.workspaceValue,
        value,
      )
    ) {
      resolveChanged();
    }
  });
  try {
    await config.update(key, value, vscode.ConfigurationTarget.Workspace);
    await changed;
  } finally {
    clearTimeout(timer);
    subscription.dispose();
  }
  await api.ready();
}
