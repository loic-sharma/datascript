import { RuntimeError, responseToRuntimeError } from "./errors.ts";
import type {
  CheckRequest,
  CheckResponse,
  CompletionResponse,
  ExportRequest,
  FileDocument,
  FileDocumentInput,
  FileEntry,
  FileListResponse,
  HoverResponse,
  IdeRequest,
  ListFilesOptions,
  RunEvent,
  RunHandle,
  RunRequest,
  Runtime,
  RuntimeCapabilities,
  SchemaResponse,
  SignatureHelpResponse,
  WorkspaceInfo,
  WorkspacePrefs,
  WriteResult,
} from "./types.ts";

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export interface ServerRuntimeOptions {
  /**
   * Optional base URL prefix (e.g. `"http://127.0.0.1:7777"` in tests). Defaults to `""` so
   * browser requests hit same-origin `/api/*` routes with the `HttpOnly` session cookie.
   */
  baseUrl?: string;
  /** Optional `fetch` implementation for dependency injection in tests. */
  fetch?: typeof globalThis.fetch;
  /** Per-request timeout in milliseconds. Defaults to 30,000 ms; pass `0` to disable. */
  timeoutMs?: number;
}

/**
 * {@link Runtime} implementation backed by the local `datascript-server` (`ds ui`) HTTP/WS API.
 */
export class ServerRuntime implements Runtime {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly timeoutMs: number;
  private currentCapabilities: RuntimeCapabilities = {
    workspaceFiles: true,
    streamingExport: false,
    exportFormats: [],
    hostTables: true,
  };

  constructor(options: ServerRuntimeOptions = {}) {
    this.baseUrl = (options.baseUrl ?? "").replace(/\/+$/, "");
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  get capabilities(): RuntimeCapabilities {
    return this.currentCapabilities;
  }

  async getInfo(): Promise<WorkspaceInfo> {
    const info = await this.requestJson<WorkspaceInfo>("/api/info", {
      method: "GET",
    });
    this.currentCapabilities = {
      workspaceFiles: info.capabilities.workspaceFiles,
      streamingExport: info.capabilities.streamingExport,
      exportFormats: [...info.capabilities.exportFormats],
      hostTables: info.capabilities.hostTables,
    };
    return info;
  }

  async updatePrefs(patch: Partial<WorkspacePrefs>): Promise<WorkspacePrefs> {
    return this.requestJson<WorkspacePrefs>("/api/prefs", {
      method: "PATCH",
      body: patch,
    });
  }

  async check(req: CheckRequest): Promise<CheckResponse> {
    return this.requestJson<CheckResponse>("/api/check", {
      method: "POST",
      body: req,
    });
  }

  async schemaOf(source: string): Promise<SchemaResponse> {
    const params = new URLSearchParams({ source });
    return this.requestJson<SchemaResponse>(`/api/schema?${params.toString()}`, {
      method: "GET",
    });
  }

  async listFiles(
    dir?: string,
    options?: ListFilesOptions,
  ): Promise<FileEntry[]> {
    const params = new URLSearchParams();
    if (dir !== undefined && dir.length > 0) {
      params.set("dir", dir);
    }
    if (options?.includeHidden) {
      params.set("includeHidden", "true");
    }
    const query = params.toString();
    const path = query.length > 0 ? `/api/files?${query}` : "/api/files";
    const result = await this.requestJson<FileListResponse>(path, {
      method: "GET",
    });
    return result.entries;
  }

  async readFile(path: string): Promise<FileDocument> {
    const params = new URLSearchParams({ path });
    return this.requestJson<FileDocument>(`/api/file?${params.toString()}`, {
      method: "GET",
    });
  }

  async writeFile(
    path: string,
    doc: FileDocumentInput,
    expectedVersion: string,
  ): Promise<WriteResult> {
    return this.requestJson<WriteResult>("/api/file", {
      method: "PUT",
      body: {
        ...doc,
        path,
        expectedVersion,
      },
    });
  }

  async createFile(
    path: string,
    doc?: FileDocumentInput,
  ): Promise<FileEntry> {
    return this.requestJson<FileEntry>("/api/file", {
      method: "POST",
      body: doc ? { ...doc, path } : { path },
    });
  }

  run(_req: RunRequest, _onEvent: (ev: RunEvent) => void): RunHandle {
    throw new RuntimeError(
      "not_implemented",
      "ServerRuntime.run is not implemented yet (lands in M4-09)",
    );
  }

  complete(_req: IdeRequest): Promise<CompletionResponse> {
    return Promise.reject(
      new RuntimeError(
        "not_implemented",
        "ServerRuntime.complete is not implemented yet (lands in M4-04)",
      ),
    );
  }

  hover(_req: IdeRequest): Promise<HoverResponse | null> {
    return Promise.reject(
      new RuntimeError(
        "not_implemented",
        "ServerRuntime.hover is not implemented yet (lands in M4-04)",
      ),
    );
  }

  signatureHelp(_req: IdeRequest): Promise<SignatureHelpResponse | null> {
    return Promise.reject(
      new RuntimeError(
        "not_implemented",
        "ServerRuntime.signatureHelp is not implemented yet (lands in M4-04)",
      ),
    );
  }

  exportResult(_req: ExportRequest): Promise<void> {
    return Promise.reject(
      new RuntimeError(
        "not_implemented",
        "ServerRuntime.exportResult is not implemented yet (lands in M4-14)",
      ),
    );
  }

  private async requestJson<T>(
    path: string,
    options: { method: string; body?: unknown },
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      Accept: "application/json",
    };

    const init: RequestInit = {
      method: options.method,
      credentials: "same-origin",
      headers,
    };

    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }

    let controller: AbortController | undefined;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;

    if (this.timeoutMs > 0 && Number.isFinite(this.timeoutMs)) {
      controller = new AbortController();
      init.signal = controller.signal;
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        controller?.abort();
      }, this.timeoutMs);
    }

    try {
      let response: Response;
      try {
        response = await this.fetchImpl(url, init);
      } catch (cause) {
        throw this.classifyTransportError(path, timedOut, cause);
      }

      if (!response.ok) {
        const err = await responseToRuntimeError(response);
        if (timedOut) {
          throw new RuntimeError(
            "timeout",
            `Request to ${path} timed out after ${this.timeoutMs}ms`,
            { cause: err },
          );
        }
        throw err;
      }

      try {
        return (await response.json()) as T;
      } catch (cause) {
        if (timedOut || isTimeoutError(cause)) {
          throw this.classifyTransportError(path, timedOut, cause);
        }
        if (cause instanceof SyntaxError) {
          throw new RuntimeError(
            "server_error",
            `Invalid JSON response from ${path}`,
            { status: response.status, cause },
          );
        }
        throw this.classifyTransportError(path, false, cause);
      }
    } finally {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
      }
    }
  }

  private classifyTransportError(
    path: string,
    timedOut: boolean,
    cause: unknown,
  ): RuntimeError {
    if (timedOut || isTimeoutError(cause)) {
      const msg = timedOut
        ? `Request to ${path} timed out after ${this.timeoutMs}ms`
        : `Request to ${path} timed out`;
      return new RuntimeError("timeout", msg, { cause });
    }
    const detail =
      cause instanceof Error && cause.message.trim().length > 0
        ? cause.message
        : "network request failed";
    return new RuntimeError("network", `Network error: ${detail}`, { cause });
  }
}

function isTimeoutError(err: unknown): boolean {
  if (typeof err !== "object" || err === null || !("name" in err)) {
    return false;
  }
  const name = (err as { name: unknown }).name;
  return name === "TimeoutError" || name === "AbortError";
}
