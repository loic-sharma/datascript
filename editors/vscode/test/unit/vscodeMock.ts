// Lightweight in-memory mock of `vscode` and `vscode-languageclient/node` for Mocha unit tests.
//
// Intercepts `Module._load` once so `editors/vscode/src/*.ts` can be tested directly under Node
// without launching Electron. Tests call `resetMock()` in `beforeEach` to restore clean state.

import Module = require('node:module');
import * as path from 'node:path';

export interface MockDisposable {
  dispose(): void;
}

export class MockEventEmitter<T> {
  private readonly listeners = new Set<(event: T) => void>();

  readonly event = (listener: (event: T) => void): MockDisposable => {
    this.listeners.add(listener);
    return {
      dispose: () => {
        this.listeners.delete(listener);
      },
    };
  };

  fire(value: T): void {
    for (const listener of [...this.listeners]) {
      listener(value);
    }
  }

  dispose(): void {
    this.listeners.clear();
  }
}

export class MockUri {
  readonly scheme: string;
  readonly path: string;
  readonly fsPath: string;

  private constructor(scheme: string, uriPath: string, fsPath: string) {
    this.scheme = scheme;
    this.path = uriPath;
    this.fsPath = fsPath;
  }

  static file(filePath: string): MockUri {
    const resolved = path.resolve(filePath);
    const posix = resolved.split(path.sep).join('/');
    return new MockUri('file', posix.startsWith('/') ? posix : `/${posix}`, resolved);
  }

  static parse(value: string): MockUri {
    if (value.startsWith('file://')) {
      const rest = decodeURIComponent(value.slice('file://'.length));
      return new MockUri('file', rest, rest);
    }
    const colon = value.indexOf(':');
    if (colon > 0) {
      const scheme = value.slice(0, colon);
      const rest = value.slice(colon + 1);
      return new MockUri(scheme, rest, rest);
    }
    return MockUri.file(value);
  }

  static joinPath(base: MockUri, ...segments: string[]): MockUri {
    const joinedFs = path.join(base.fsPath, ...segments);
    const joinedPosix = path.posix.join(base.path, ...segments);
    return new MockUri(base.scheme, joinedPosix, joinedFs);
  }

  toString(): string {
    if (this.scheme === 'file') {
      return `file://${this.path}`;
    }
    return `${this.scheme}:${this.path}`;
  }
}

export class MockPosition {
  constructor(
    readonly line: number,
    readonly character: number,
  ) {}
}

export class MockRange {
  constructor(
    readonly start: MockPosition,
    readonly end: MockPosition,
  ) {}
}

export interface MockTextDocument {
  readonly uri: MockUri;
  readonly languageId: string;
  getText(): string;
}

export interface MockTextEditor {
  readonly document: MockTextDocument;
  readonly viewColumn: number | undefined;
  selection: { active: MockPosition };
  revealedRanges: Array<{ range: MockRange; revealType: number | undefined }>;
  revealRange(range: MockRange, revealType?: number): void;
}

export interface MockWebviewPanel {
  readonly viewType: string;
  readonly title: string;
  readonly showOptions: unknown;
  readonly options: unknown;
  readonly webview: {
    cspSource: string;
    html: string;
    postedMessages: unknown[];
    postMessage(message: unknown): Promise<boolean>;
    asWebviewUri(uri: MockUri): MockUri;
    onDidReceiveMessage(listener: (message: unknown) => void): MockDisposable;
    emitMessage(message: unknown): void;
  };
  revealed: Array<{ viewColumn?: number; preserveFocus?: boolean }>;
  disposed: boolean;
  reveal(viewColumn?: number, preserveFocus?: boolean): void;
  onDidDispose(listener: () => void): MockDisposable;
  dispose(): void;
}

export interface MockTerminal {
  readonly name: string;
  readonly pty: {
    open(): void;
    close(): void;
    handleInput?(data: string): void;
    onDidWrite: (listener: (data: string) => void) => MockDisposable;
  };
  shown: boolean[];
  written: string[];
  disposed: boolean;
  show(preserveFocus?: boolean): void;
  dispose(): void;
}

export interface MockOutputChannel {
  readonly name: string;
  readonly lines: string[];
  showCount: number;
  disposed: boolean;
  appendLine(line: string): void;
  show(): void;
  dispose(): void;
}

export class MockCancellationTokenSource {
  private readonly emitter = new MockEventEmitter<void>();
  private cancelled = false;
  disposed = false;

  readonly token = {
    get isCancellationRequested(): boolean {
      return this._parent.cancelled;
    },
    onCancellationRequested: (listener: () => void): MockDisposable => this.emitter.event(listener),
    _parent: this,
  };

  cancel(): void {
    if (!this.cancelled) {
      this.cancelled = true;
      this.emitter.fire();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.emitter.dispose();
  }
}

export const MockLSPErrorCodes = {
  RequestCancelled: -32800,
} as const;

export class MockResponseError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

export interface MockLanguageClientInstance {
  readonly id: string;
  readonly name: string;
  readonly serverOptions: { command: string; args?: string[]; options?: { cwd?: string } };
  readonly clientOptions: {
    initializationOptions?: unknown;
    middleware?: {
      provideCodeLenses?: (
        document: unknown,
        token: unknown,
        next: (doc: unknown, tok: unknown) => unknown,
      ) => unknown;
    };
  };
  started: boolean;
  disposed: boolean;
  start(): Promise<void>;
  dispose(): Promise<void>;
  sendRequest(method: string, params?: unknown, token?: unknown): Promise<unknown>;
}

export interface MockNotificationCall {
  kind: 'info' | 'warning' | 'error';
  message: string;
  items: string[];
}

export interface MockConfigUpdateCall {
  section: string;
  key: string;
  value: unknown;
  target: number | undefined;
}

export interface MockVscodeState {
  isTrusted: boolean;
  workspaceFolders: Array<{ uri: MockUri }> | undefined;
  configValues: Map<string, unknown>;
  configUpdateImpl: ((section: string, key: string, value: unknown, target?: number) => Promise<void>) | undefined;
  configUpdates: MockConfigUpdateCall[];
  activeTextEditor: MockTextEditor | undefined;
  visibleTextEditors: MockTextEditor[];
  documents: Map<string, MockTextDocument>;
  openTextDocumentError: Error | undefined;
  showTextDocumentCalls: Array<{ document: MockTextDocument; options?: unknown }>;
  saveDialogCalls: Array<{ defaultUri?: MockUri; filters?: Record<string, string[]> }>;
  saveDialogResult: MockUri | undefined;
  writtenFiles: Array<{ uri: MockUri; bytes: Uint8Array }>;
  writeFileError: Error | undefined;
  notifications: MockNotificationCall[];
  notificationResponses: Map<string, string | undefined>;
  registeredCommands: Map<string, (...args: unknown[]) => unknown>;
  executedCommands: Array<{ command: string; args: unknown[] }>;
  createdPanels: MockWebviewPanel[];
  createdTerminals: MockTerminal[];
  outputChannels: MockOutputChannel[];
  createdClients: MockLanguageClientInstance[];
  clientLifecycleEvents: string[];
  nextClientStartError: Error | undefined;
  nextClientSendRequest:
    | ((method: string, params?: unknown, token?: { isCancellationRequested: boolean; onCancellationRequested: (cb: () => void) => MockDisposable }) => Promise<unknown>)
    | undefined;
  trustEmitter: MockEventEmitter<void>;
  configChangeEmitter: MockEventEmitter<{ affectsConfiguration(section: string): boolean }>;
}

function createInitialState(): MockVscodeState {
  return {
    isTrusted: true,
    workspaceFolders: [{ uri: MockUri.file('/workspace') }],
    configValues: new Map<string, unknown>(),
    configUpdateImpl: undefined,
    configUpdates: [],
    activeTextEditor: undefined,
    visibleTextEditors: [],
    documents: new Map<string, MockTextDocument>(),
    openTextDocumentError: undefined,
    showTextDocumentCalls: [],
    saveDialogCalls: [],
    saveDialogResult: undefined,
    writtenFiles: [],
    writeFileError: undefined,
    notifications: [],
    notificationResponses: new Map<string, string | undefined>(),
    registeredCommands: new Map<string, (...args: unknown[]) => unknown>(),
    executedCommands: [],
    createdPanels: [],
    createdTerminals: [],
    outputChannels: [],
    createdClients: [],
    clientLifecycleEvents: [],
    nextClientStartError: undefined,
    nextClientSendRequest: undefined,
    trustEmitter: new MockEventEmitter<void>(),
    configChangeEmitter: new MockEventEmitter<{ affectsConfiguration(section: string): boolean }>(),
  };
}

export let mockState: MockVscodeState = createInitialState();

export function resetMock(): MockVscodeState {
  mockState = createInitialState();
  return mockState;
}

export function makeDocument(
  uriStr: string,
  text = '',
  languageId = 'datascript',
): MockTextDocument {
  const uri = MockUri.parse(uriStr);
  const doc: MockTextDocument = {
    uri,
    languageId,
    getText: () => text,
  };
  mockState.documents.set(uri.toString(), doc);
  return doc;
}

export function makeEditor(
  document: MockTextDocument,
  cursor: { line: number; character: number } = { line: 0, character: 0 },
  viewColumn?: number,
): MockTextEditor {
  const editor: MockTextEditor = {
    document,
    viewColumn,
    selection: { active: new MockPosition(cursor.line, cursor.character) },
    revealedRanges: [],
    revealRange(range: MockRange, revealType?: number) {
      this.revealedRanges.push({ range, revealType });
    },
  };
  return editor;
}

function recordNotification(
  kind: 'info' | 'warning' | 'error',
  message: string,
  items: unknown[],
): Promise<string | undefined> {
  const stringItems = items.filter((item): item is string => typeof item === 'string');
  mockState.notifications.push({ kind, message, items: stringItems });
  const response = mockState.notificationResponses.get(kind);
  return Promise.resolve(response);
}

const mockVscode = {
  Uri: MockUri,
  Position: MockPosition,
  Range: MockRange,
  EventEmitter: MockEventEmitter,
  ViewColumn: {
    Active: -1,
    Beside: -2,
    One: 1,
    Two: 2,
    Three: 3,
  },
  ConfigurationTarget: {
    Global: 1,
    Workspace: 2,
    WorkspaceFolder: 3,
  },
  TextEditorRevealType: {
    Default: 0,
    InCenter: 1,
    InCenterIfOutsideViewport: 2,
    AtTop: 3,
  },
  commands: {
    registerCommand(command: string, callback: (...args: unknown[]) => unknown): MockDisposable {
      mockState.registeredCommands.set(command, callback);
      return {
        dispose: () => {
          if (mockState.registeredCommands.get(command) === callback) {
            mockState.registeredCommands.delete(command);
          }
        },
      };
    },
    executeCommand(command: string, ...args: unknown[]): Promise<unknown> {
      mockState.executedCommands.push({ command, args });
      const handler = mockState.registeredCommands.get(command);
      return Promise.resolve(handler ? handler(...args) : undefined);
    },
  },
  window: {
    get activeTextEditor(): MockTextEditor | undefined {
      return mockState.activeTextEditor;
    },
    get visibleTextEditors(): MockTextEditor[] {
      return mockState.visibleTextEditors;
    },
    createOutputChannel(name: string): MockOutputChannel {
      const channel: MockOutputChannel = {
        name,
        lines: [],
        showCount: 0,
        disposed: false,
        appendLine(line: string) {
          this.lines.push(line);
        },
        show() {
          this.showCount += 1;
        },
        dispose() {
          this.disposed = true;
        },
      };
      mockState.outputChannels.push(channel);
      return channel;
    },
    createWebviewPanel(
      viewType: string,
      title: string,
      showOptions: unknown,
      options: unknown,
    ): MockWebviewPanel {
      const messageEmitter = new MockEventEmitter<unknown>();
      const disposeEmitter = new MockEventEmitter<void>();
      const postedMessages: unknown[] = [];
      const panel: MockWebviewPanel = {
        viewType,
        title,
        showOptions,
        options,
        revealed: [],
        disposed: false,
        webview: {
          cspSource: 'vscode-webview://mock',
          html: '',
          postedMessages,
          postMessage(message: unknown): Promise<boolean> {
            postedMessages.push(message);
            return Promise.resolve(true);
          },
          asWebviewUri(uri: MockUri): MockUri {
            return MockUri.parse(`vscode-webview-resource:${uri.path}`);
          },
          onDidReceiveMessage(listener: (message: unknown) => void): MockDisposable {
            return messageEmitter.event(listener);
          },
          emitMessage(message: unknown): void {
            messageEmitter.fire(message);
          },
        },
        reveal(viewColumn?: number, preserveFocus?: boolean) {
          this.revealed.push({ viewColumn, preserveFocus });
        },
        onDidDispose(listener: () => void): MockDisposable {
          return disposeEmitter.event(listener);
        },
        dispose() {
          if (!this.disposed) {
            this.disposed = true;
            disposeEmitter.fire();
          }
          messageEmitter.dispose();
          disposeEmitter.dispose();
        },
      };
      mockState.createdPanels.push(panel);
      return panel;
    },
    createTerminal(options: { name: string; pty: MockTerminal['pty'] }): MockTerminal {
      const written: string[] = [];
      const terminal: MockTerminal = {
        name: options.name,
        pty: options.pty,
        shown: [],
        written,
        disposed: false,
        show(preserveFocus?: boolean) {
          this.shown.push(Boolean(preserveFocus));
        },
        dispose() {
          if (!this.disposed) {
            this.disposed = true;
            options.pty.close();
          }
        },
      };
      options.pty.onDidWrite((chunk) => written.push(chunk));
      options.pty.open();
      mockState.createdTerminals.push(terminal);
      return terminal;
    },
    showSaveDialog(options: {
      defaultUri?: MockUri;
      filters?: Record<string, string[]>;
    }): Promise<MockUri | undefined> {
      mockState.saveDialogCalls.push(options);
      return Promise.resolve(mockState.saveDialogResult);
    },
    showTextDocument(
      document: MockTextDocument,
      options?: { viewColumn?: number; selection?: MockRange },
    ): Promise<MockTextEditor> {
      mockState.showTextDocumentCalls.push({ document, options });
      const existing = mockState.visibleTextEditors.find(
        (e) => e.document.uri.toString() === document.uri.toString(),
      );
      if (existing) {
        return Promise.resolve(existing);
      }
      const editor = makeEditor(document, { line: 0, character: 0 }, options?.viewColumn);
      mockState.visibleTextEditors.push(editor);
      return Promise.resolve(editor);
    },
    showInformationMessage(message: string, ...items: unknown[]): Promise<string | undefined> {
      return recordNotification('info', message, items);
    },
    showWarningMessage(message: string, ...items: unknown[]): Promise<string | undefined> {
      return recordNotification('warning', message, items);
    },
    showErrorMessage(message: string, ...items: unknown[]): Promise<string | undefined> {
      return recordNotification('error', message, items);
    },
  },
  workspace: {
    get isTrusted(): boolean {
      return mockState.isTrusted;
    },
    get workspaceFolders(): Array<{ uri: MockUri }> | undefined {
      return mockState.workspaceFolders;
    },
    onDidGrantWorkspaceTrust(listener: () => void): MockDisposable {
      return mockState.trustEmitter.event(listener);
    },
    onDidChangeConfiguration(
      listener: (event: { affectsConfiguration(section: string): boolean }) => void,
    ): MockDisposable {
      return mockState.configChangeEmitter.event(listener);
    },
    getConfiguration(section = '') {
      return {
        get<T>(key: string, defaultValue?: T): T {
          const fullKey = section ? `${section}.${key}` : key;
          if (mockState.configValues.has(fullKey)) {
            return mockState.configValues.get(fullKey) as T;
          }
          return defaultValue as T;
        },
        async update(key: string, value: unknown, target?: number): Promise<void> {
          mockState.configUpdates.push({ section, key, value, target });
          if (mockState.configUpdateImpl) {
            await mockState.configUpdateImpl(section, key, value, target);
            return;
          }
          const fullKey = section ? `${section}.${key}` : key;
          if (value === undefined) {
            mockState.configValues.delete(fullKey);
          } else {
            mockState.configValues.set(fullKey, value);
          }
        },
      };
    },
    openTextDocument(uri: MockUri): Promise<MockTextDocument> {
      if (mockState.openTextDocumentError) {
        return Promise.reject(mockState.openTextDocumentError);
      }
      const existing = mockState.documents.get(uri.toString());
      if (existing) {
        return Promise.resolve(existing);
      }
      const doc = makeDocument(uri.toString());
      return Promise.resolve(doc);
    },
    asRelativePath(uriOrPath: MockUri | string): string {
      const fsPath = typeof uriOrPath === 'string' ? uriOrPath : uriOrPath.fsPath;
      const folder = mockState.workspaceFolders?.[0]?.uri.fsPath;
      if (folder) {
        const rel = path.relative(folder, fsPath);
        if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
          return rel.split(path.sep).join('/');
        }
      }
      return path.basename(fsPath);
    },
    fs: {
      writeFile(uri: MockUri, bytes: Uint8Array): Promise<void> {
        if (mockState.writeFileError) {
          return Promise.reject(mockState.writeFileError);
        }
        mockState.writtenFiles.push({ uri, bytes: new Uint8Array(bytes) });
        return Promise.resolve();
      },
    },
  },
};

class MockLanguageClient implements MockLanguageClientInstance {
  started = false;
  disposed = false;
  private readonly clientIndex: number;

  constructor(
    readonly id: string,
    readonly name: string,
    readonly serverOptions: { command: string; args?: string[]; options?: { cwd?: string } },
    readonly clientOptions: MockLanguageClientInstance['clientOptions'],
  ) {
    this.clientIndex = mockState.createdClients.length;
    mockState.createdClients.push(this);
  }

  async start(): Promise<void> {
    mockState.clientLifecycleEvents.push(`start:${this.clientIndex}`);
    if (mockState.nextClientStartError) {
      const err = mockState.nextClientStartError;
      mockState.nextClientStartError = undefined;
      throw err;
    }
    this.started = true;
  }

  async dispose(): Promise<void> {
    mockState.clientLifecycleEvents.push(`dispose:${this.clientIndex}`);
    this.disposed = true;
  }

  sendRequest(method: string, params?: unknown, token?: unknown): Promise<unknown> {
    if (mockState.nextClientSendRequest) {
      return mockState.nextClientSendRequest(
        method,
        params,
        token as {
          isCancellationRequested: boolean;
          onCancellationRequested: (cb: () => void) => MockDisposable;
        },
      );
    }
    return Promise.resolve(null);
  }
}

const mockLanguageClientModule = {
  LanguageClient: MockLanguageClient,
  CancellationTokenSource: MockCancellationTokenSource,
  LSPErrorCodes: MockLSPErrorCodes,
  ResponseError: MockResponseError,
};

let installed = false;

/** Installs the `vscode` and `vscode-languageclient/node` module mocks once per test process. */
export function installVscodeMock(): void {
  if (installed) {
    return;
  }
  installed = true;
  const mod = Module as unknown as {
    _load: (request: string, parent: NodeModule | null, isMain: boolean) => unknown;
  };
  const originalLoad = mod._load;
  mod._load = function (request: string, parent: NodeModule | null, isMain: boolean): unknown {
    if (request === 'vscode') {
      return mockVscode;
    }
    if (request === 'vscode-languageclient/node') {
      return mockLanguageClientModule;
    }
    return originalLoad.call(this, request, parent, isMain);
  };
}
