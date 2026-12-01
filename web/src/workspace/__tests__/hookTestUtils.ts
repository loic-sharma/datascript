import type { EditorState } from "@codemirror/state";
import { vi } from "vitest";
import type {
  FileDocument,
  FileDocumentInput,
  FileEntry,
  Runtime,
  WriteFileOptions,
  WriteResult,
} from "../../runtime/index.ts";
import type { CodeMirrorHandle } from "../CodeMirrorEditor.tsx";

export interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (err: unknown) => void;
}

export function makeDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export interface MockRuntimeOverrides {
  listFiles?: Runtime["listFiles"];
  readFile?: Runtime["readFile"];
  writeFile?: Runtime["writeFile"];
  createFile?: Runtime["createFile"];
  check?: Runtime["check"];
  subscribeWorkspace?: Runtime["subscribeWorkspace"];
}

export function createMockRuntime(
  overrides: MockRuntimeOverrides = {},
): Runtime {
  const unconfigured = (name: string) => () => {
    throw new Error(`Unexpected runtime.${name}() call in test`);
  };

  return {
    capabilities: {
      workspaceFiles: true,
      streamingExport: false,
      exportFormats: [],
      hostTables: true,
    },
    getInfo: vi.fn(unconfigured("getInfo")),
    updatePrefs: vi.fn(unconfigured("updatePrefs")),
    check:
      overrides.check ??
      vi.fn(async () => ({
        version: 1,
        cells: [],
      })),
    run: vi.fn(unconfigured("run")),
    complete: vi.fn(unconfigured("complete")),
    hover: vi.fn(unconfigured("hover")),
    signatureHelp: vi.fn(unconfigured("signatureHelp")),
    schemaOf: vi.fn(unconfigured("schemaOf")),
    exportResult: vi.fn(unconfigured("exportResult")),
    listFiles:
      overrides.listFiles ?? vi.fn(async (): Promise<FileEntry[]> => []),
    readFile:
      overrides.readFile ??
      vi.fn(async (path: string): Promise<FileDocument> => ({
        kind: "notebook",
        path,
        version: "v1",
        cells: [{ kind: "datascript", text: "" }],
      })),
    writeFile:
      overrides.writeFile ??
      vi.fn(
        async (
          _path: string,
          _doc: FileDocumentInput,
          _expectedVersion: string,
          _options?: WriteFileOptions,
        ): Promise<WriteResult> => ({ version: "v2" }),
      ),
    createFile:
      overrides.createFile ??
      vi.fn(
        async (path: string): Promise<FileEntry> => ({
          name: path.split("/").pop() ?? path,
          path,
          kind: "notebook",
          isHidden: false,
          version: "v1",
        }),
      ),
    subscribeWorkspace: overrides.subscribeWorkspace,
  };
}

export interface MockEditorHandle extends CodeMirrorHandle {
  readonly insertedSnippets: string[];
  readonly focusMock: ReturnType<typeof vi.fn<() => void>>;
  readonly insertSnippetMock: ReturnType<
    typeof vi.fn<CodeMirrorHandle["insertSnippet"]>
  >;
  readonly replaceDocMock: ReturnType<
    typeof vi.fn<CodeMirrorHandle["replaceDoc"]>
  >;
  getDoc(): string;
}

export function createMockEditorHandle(
  initialDoc = "",
  initialCursorOffset = initialDoc.length,
): MockEditorHandle {
  let doc = initialDoc;
  let cursorOffset = initialCursorOffset;
  const insertedSnippets: string[] = [];

  const focusMock = vi.fn<() => void>();
  const insertSnippetMock = vi.fn<CodeMirrorHandle["insertSnippet"]>(
    (snippetOrFn) => {
      const snippet =
        typeof snippetOrFn === "function"
          ? snippetOrFn(doc, cursorOffset)
          : snippetOrFn;
      insertedSnippets.push(snippet);
      doc = doc.slice(0, cursorOffset) + snippet + doc.slice(cursorOffset);
      cursorOffset += snippet.length;
    },
  );
  const replaceDocMock = vi.fn<CodeMirrorHandle["replaceDoc"]>((text) => {
    doc = text;
    cursorOffset = text.length;
  });

  return {
    insertedSnippets,
    focusMock,
    insertSnippetMock,
    replaceDocMock,
    getDoc: () => doc,
    focus: focusMock,
    insertSnippet: insertSnippetMock,
    replaceDoc: replaceDocMock,
    applyEdits: vi.fn(),
    selectRange: vi.fn(),
    getCursorOffset: () => cursorOffset,
    getState: () => ({}) as EditorState,
  };
}
