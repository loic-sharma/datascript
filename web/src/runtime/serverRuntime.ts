import { RuntimeError, responseToRuntimeError } from "./errors.ts";
import {
  MAX_CACHE_ENTRY_BYTES,
  decodeLookupBatchFrame,
  encodeCachedCellFrame,
} from "./outputCache.ts";
import type {
  CachedOutputClearResult,
  CachedOutputClearTarget,
  CachedOutputLookupRequest,
  CachedOutputMatch,
  CachedOutputPutRequest,
  CheckRequest,
  CheckResponse,
  CompletionResponse,
  DeleteResult,
  ExportFailedEvent,
  ExportRequest,
  ExportResultOptions,
  ExportTicketResponse,
  FileDocument,
  FileDocumentInput,
  FileEntry,
  FileListResponse,
  HoverResponse,
  IdeRequest,
  IdeRequestOptions,
  ListFilesOptions,
  RunEvent,
  RunHandle,
  RunRequest,
  Runtime,
  RuntimeCapabilities,
  SchemaResponse,
  SignatureHelpResponse,
  SubscribeWorkspaceOptions,
  WorkspaceEvent,
  WorkspaceInfo,
  WorkspacePrefs,
  WriteFileOptions,
  WriteResult,
} from "./types.ts";

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/**
 * HTTP request header identifying this browser window on mutating `/api/file` and `/api/dir`
 * requests so `WS /api/ws` suppresses self-echoes while broadcasting changes to other windows
 * (WEB_UI_WIRE.md §2, §3; M4-35).
 */
export const CLIENT_ID_HEADER = "X-DataScript-Client-Id";

function generateClientId(): string {
  if (
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.randomUUID === "function"
  ) {
    return globalThis.crypto.randomUUID();
  }
  return `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Browser `fetch(..., { keepalive: true })` enforces a 64 KiB body limit. Payloads larger than
 * this fall back to a regular request so `pagehide` unload flushes never throw `TypeError`.
 */
export const MAX_KEEPALIVE_BODY_BYTES = 64 * 1024;

const WS_CONNECTING = 0;
const WS_OPEN = 1;
const MAX_PENDING_EXPORT_LISTENERS = 128;
const PENDING_EXPORT_LISTENER_TTL_MS = 30 * 60 * 1_000;
const DEFAULT_WS_OPEN_TIMEOUT_MS = 1_500;
const VALID_EXPORT_URL_RE = /^\/api\/export\/[A-Za-z0-9_-]+$/;

export type DownloadTrigger = (url: string, filename: string) => void;

function defaultTriggerDownload(url: string, filename: string): void {
  if (typeof document === "undefined") {
    return;
  }
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
  }
}

/** Minimal WebSocket interface needed by `ServerRuntime` (compatible with DOM & mock sockets). */
export interface WebSocketLike {
  readonly readyState: number;
  binaryType: string;
  onopen: ((event: any) => void) | null;
  onmessage: ((event: any) => void) | null;
  onerror: ((event: any) => void) | null;
  onclose: ((event: any) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface WsBatchHeader {
  readonly type: "batch";
  readonly runId: string;
  readonly statementIndex: number;
  readonly batchIndex: number;
  readonly rows: number;
}

export interface DecodedWsBatchFrame {
  readonly header: WsBatchHeader;
  readonly payload: Uint8Array;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Decodes a multiplexed `WS /api/ws` binary Arrow IPC batch frame:
 * `[header_len: u32 big-endian][header: UTF-8 JSON (header_len B)][payload: Arrow IPC Stream]`.
 */
export function decodeWsBatchFrame(buf: ArrayBuffer): DecodedWsBatchFrame {
  if (buf.byteLength < 4) {
    throw new Error(
      `Malformed WS binary frame: expected at least 4 bytes, got ${buf.byteLength}`,
    );
  }
  const view = new DataView(buf);
  const headerLen = view.getUint32(0, false);
  if (4 + headerLen > buf.byteLength) {
    throw new Error(
      `Malformed WS binary frame: header length ${headerLen} exceeds frame size ${buf.byteLength}`,
    );
  }
  const headerBytes = new Uint8Array(buf, 4, headerLen);
  const header = JSON.parse(textDecoder.decode(headerBytes)) as WsBatchHeader;
  if (
    typeof header !== "object" ||
    header === null ||
    header.type !== "batch" ||
    typeof header.runId !== "string"
  ) {
    throw new Error("Malformed WS binary batch header");
  }
  // Slice a standalone view over the Arrow IPC Stream bytes.
  const payload = new Uint8Array(buf, 4 + headerLen);
  return { header, payload };
}

function defaultWsReconnectDelayMs(attempt: number): number {
  return Math.min(250 * 2 ** (attempt - 1), 5_000);
}

export interface ServerRuntimeOptions {
  /**
   * Optional base URL prefix (e.g. `"http://127.0.0.1:7777"` in tests). Defaults to `""` so
   * browser requests hit same-origin `/api/*` routes with the `HttpOnly` session cookie.
   */
  baseUrl?: string;
  /** Optional `fetch` implementation for dependency injection in tests. */
  fetch?: typeof globalThis.fetch;
  /** Optional WebSocket factory for dependency injection in tests. */
  createWebSocket?: WebSocketFactory;
  /** Optional download trigger for dependency injection in tests (defaults to programmatic `<a download>`). */
  triggerDownload?: DownloadTrigger;
  /** Per-request timeout in milliseconds. Defaults to 30,000 ms; pass `0` to disable. */
  timeoutMs?: number;
  /** Bounded wait for `WS /api/ws` to open before starting an export download (defaults to 1,500 ms). */
  wsOpenTimeoutMs?: number;
  /** Reconnect delay (ms or backoff fn) when `WS /api/ws` drops with active workspace subscribers. */
  wsReconnectDelayMs?: number | ((attempt: number) => number);
  /** Optional per-window client identifier (defaults to a random UUID) for multi-window WS sync. */
  clientId?: string;
}

interface ActiveRunEntry {
  readonly runId: string;
  readonly onEvent: (ev: RunEvent) => void;
  /** The WebSocket instance that owns (or will send) this run. */
  socket: WebSocketLike | null;
  /** Serialized client `run` payload if still queued waiting for socket `open`, else `null`. */
  pendingPayload: string | null;
  cancelRequested: boolean;
  terminated: boolean;
}

interface WorkspaceListenerEntry {
  readonly onEvent: (ev: WorkspaceEvent) => void;
  readonly onOpen?: () => void;
  notifiedOpen: boolean;
}

interface PendingExportListenerEntry {
  readonly onFailed: (ev: ExportFailedEvent) => void;
  readonly expiresAt: number;
}

/**
 * {@link Runtime} implementation backed by the local `datascript-server` (`ds ui`) HTTP/WS API.
 */
export class ServerRuntime implements Runtime {
  /** Stable per-window client id sent via `?clientId=` on WS and `X-DataScript-Client-Id` on mutations. */
  readonly clientId: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly createWebSocketImpl: WebSocketFactory;
  private readonly triggerDownloadImpl: DownloadTrigger;
  private readonly timeoutMs: number;
  private readonly wsOpenTimeoutMs: number;
  private readonly wsReconnectDelay: (attempt: number) => number;
  private currentCapabilities: RuntimeCapabilities = {
    workspaceFiles: true,
    streamingExport: false,
    exportFormats: [],
    hostTables: true,
    outputCache: false,
  };

  private ws: WebSocketLike | null = null;
  private wsHasConnectedOnce = false;
  private wsNeedsRescanOnOpen = false;
  private wsReconnectAttempt = 0;
  private wsReconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private runSeq = 0;
  private readonly activeRuns = new Map<string, ActiveRunEntry>();
  private readonly workspaceListeners = new Set<WorkspaceListenerEntry>();
  private readonly pendingExportListeners = new Map<
    string,
    PendingExportListenerEntry
  >();
  private inFlightExportRequests = 0;
  private readonly wsOpenWaiters = new Set<() => void>();
  private inFlightKeepaliveBytes = 0;
  private outputCacheDisabledByInfo = false;
  private disposed = false;

  constructor(options: ServerRuntimeOptions = {}) {
    this.clientId = options.clientId ?? generateClientId();
    this.baseUrl = (options.baseUrl ?? "").replace(/\/+$/, "");
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.createWebSocketImpl =
      options.createWebSocket ?? ((url: string) => new globalThis.WebSocket(url));
    this.triggerDownloadImpl =
      options.triggerDownload ?? defaultTriggerDownload;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.wsOpenTimeoutMs =
      options.wsOpenTimeoutMs ?? DEFAULT_WS_OPEN_TIMEOUT_MS;
    this.wsReconnectDelay =
      typeof options.wsReconnectDelayMs === "function"
        ? options.wsReconnectDelayMs
        : options.wsReconnectDelayMs !== undefined
          ? () => Math.max(0, options.wsReconnectDelayMs as number)
          : defaultWsReconnectDelayMs;
  }

  get capabilities(): RuntimeCapabilities {
    return this.currentCapabilities;
  }

  async getInfo(): Promise<WorkspaceInfo> {
    const info = await this.requestJson<WorkspaceInfo>("/api/info", {
      method: "GET",
    });
    this.outputCacheDisabledByInfo = info.capabilities.outputCache === false;
    this.currentCapabilities = {
      workspaceFiles: info.capabilities.workspaceFiles,
      streamingExport: info.capabilities.streamingExport,
      exportFormats: [...info.capabilities.exportFormats],
      hostTables: info.capabilities.hostTables,
      ...(info.capabilities.outputCache !== undefined
        ? { outputCache: info.capabilities.outputCache }
        : {}),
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
    options?: WriteFileOptions,
  ): Promise<WriteResult> {
    return this.requestJson<WriteResult>("/api/file", {
      method: "PUT",
      headers: { [CLIENT_ID_HEADER]: this.clientId },
      body: {
        ...doc,
        path,
        expectedVersion,
      },
      keepalive: options?.keepalive,
    });
  }

  async createFile(
    path: string,
    doc?: FileDocumentInput,
  ): Promise<FileEntry> {
    return this.requestJson<FileEntry>("/api/file", {
      method: "POST",
      headers: { [CLIENT_ID_HEADER]: this.clientId },
      body: doc ? { ...doc, path } : { path },
    });
  }

  async createDir(path: string): Promise<FileEntry> {
    return this.requestJson<FileEntry>("/api/dir", {
      method: "POST",
      headers: { [CLIENT_ID_HEADER]: this.clientId },
      body: { path },
    });
  }

  async renameFile(from: string, to: string): Promise<FileEntry> {
    return this.requestJson<FileEntry>("/api/file", {
      method: "PATCH",
      headers: { [CLIENT_ID_HEADER]: this.clientId },
      body: { from, to },
    });
  }

  async deleteFile(path: string): Promise<DeleteResult> {
    const params = new URLSearchParams({ path });
    return this.requestJson<DeleteResult>(`/api/file?${params.toString()}`, {
      method: "DELETE",
      headers: { [CLIENT_ID_HEADER]: this.clientId },
    });
  }

  run(req: RunRequest, onEvent: (ev: RunEvent) => void): RunHandle {
    this.runSeq += 1;
    const runId = `r-${this.runSeq}`;

    if (this.disposed) {
      queueMicrotask(() => {
        onEvent({
          type: "error",
          runId,
          error: "Runtime has been disposed",
        });
      });
      return { runId, cancel() {} };
    }

    const wirePayload: Record<string, unknown> = {
      type: "run",
      runId,
      cells: req.cells,
      targetCellIndex: req.targetCellIndex,
      mode: req.mode,
    };
    if (req.path !== undefined && req.path !== null) {
      wirePayload.path = req.path;
    }
    if (req.statementIndex !== undefined) {
      wirePayload.statementIndex = req.statementIndex;
    }
    if (req.nowMicros !== undefined) {
      wirePayload.nowMicros = req.nowMicros;
    }
    if (req.rowLimit !== undefined) {
      wirePayload.rowLimit = req.rowLimit;
    }

    const serialized = JSON.stringify(wirePayload);
    const entry: ActiveRunEntry = {
      runId,
      onEvent,
      socket: null,
      pendingPayload: serialized,
      cancelRequested: false,
      terminated: false,
    };
    this.activeRuns.set(runId, entry);

    const ws = this.ensureSocket();
    if (!ws) {
      queueMicrotask(() => {
        this.terminateRun(entry, {
          type: "error",
          runId,
          error: "WebSocket is not available in this environment",
        });
      });
      return { runId, cancel() {} };
    }
    entry.socket = ws;

    if (ws.readyState === WS_OPEN) {
      entry.pendingPayload = null;
      try {
        ws.send(serialized);
      } catch (err) {
        const message =
          err instanceof Error
            ? err.message
            : "Failed to send run request over WebSocket";
        queueMicrotask(() => {
          this.terminateRun(entry, {
            type: "error",
            runId,
            error: message,
          });
        });
      }
    }

    return {
      runId,
      cancel: () => {
        this.cancelRun(runId);
      },
    };
  }

  subscribeWorkspace(
    onEvent: (ev: WorkspaceEvent) => void,
    options?: SubscribeWorkspaceOptions,
  ): () => void {
    if (this.disposed) {
      return () => {};
    }
    const entry: WorkspaceListenerEntry = {
      onEvent,
      onOpen: options?.onOpen,
      notifiedOpen: false,
    };
    this.workspaceListeners.add(entry);
    const socket = this.ensureSocket();
    if (socket && socket.readyState === WS_OPEN && entry.onOpen) {
      queueMicrotask(() => {
        if (
          !this.disposed &&
          this.workspaceListeners.has(entry) &&
          !entry.notifiedOpen
        ) {
          entry.notifiedOpen = true;
          entry.onOpen?.();
        }
      });
    }
    return () => {
      this.workspaceListeners.delete(entry);
      if (
        this.workspaceListeners.size === 0 &&
        this.activeRuns.size === 0 &&
        !this.hasActiveExportListeners()
      ) {
        this.closeSocketCleanly();
      }
    };
  }

  async putCachedOutput(entry: CachedOutputPutRequest): Promise<void> {
    if (this.disposed || this.outputCacheDisabledByInfo) {
      return;
    }
    const frame = encodeCachedCellFrame(entry);
    if (frame.byteLength > MAX_CACHE_ENTRY_BYTES) {
      return;
    }
    const body = new Uint8Array(frame);
    await this.requestRaw(
      "/api/output-cache",
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          Accept: "application/json",
        },
        body,
      },
      async (response) => {
        await response.body?.cancel().catch(() => {});
      },
    );
  }

  async lookupCachedOutputs(
    req: CachedOutputLookupRequest,
  ): Promise<CachedOutputMatch[]> {
    if (
      this.disposed ||
      this.outputCacheDisabledByInfo ||
      req.cells.length === 0
    ) {
      return [];
    }
    const buf = await this.requestRaw(
      "/api/output-cache/lookup",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/octet-stream",
        },
        body: JSON.stringify(req),
      },
      (response) => response.arrayBuffer(),
    );
    return decodeLookupBatchFrame(buf);
  }

  async clearCachedOutputs(
    target?: CachedOutputClearTarget,
  ): Promise<CachedOutputClearResult> {
    if (this.disposed || this.outputCacheDisabledByInfo) {
      return { clearedEntries: 0, clearedBytes: 0 };
    }
    const params = new URLSearchParams();
    if (target?.path !== undefined) {
      params.set("path", target.path);
    }
    if (target?.fingerprintHash !== undefined) {
      params.set("fingerprintHash", target.fingerprintHash);
    }
    if (target?.cellIndex !== undefined) {
      params.set("cellIndex", String(target.cellIndex));
    }
    const query = params.toString();
    const urlPath =
      query.length > 0 ? `/api/output-cache?${query}` : "/api/output-cache";
    return this.requestJson<CachedOutputClearResult>(urlPath, {
      method: "DELETE",
    });
  }

  /** Closes the multiplexed WebSocket and stops reconnect timers (primarily for tests/teardown). */
  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.workspaceListeners.clear();
    this.pendingExportListeners.clear();
    this.flushWsOpenWaiters();
    const runs = [...this.activeRuns.values()];
    this.activeRuns.clear();
    for (const run of runs) {
      if (!run.terminated) {
        run.terminated = true;
        run.onEvent(
          run.cancelRequested
            ? { type: "cancelled", runId: run.runId }
            : { type: "error", runId: run.runId, error: "Runtime disposed" },
        );
      }
    }
    this.closeSocketCleanly();
  }

  async complete(
    req: IdeRequest,
    options?: IdeRequestOptions,
  ): Promise<CompletionResponse> {
    return this.requestJson<CompletionResponse>("/api/complete", {
      method: "POST",
      body: req,
      signal: options?.signal,
    });
  }

  async hover(
    req: IdeRequest,
    options?: IdeRequestOptions,
  ): Promise<HoverResponse | null> {
    return this.requestJson<HoverResponse | null>("/api/hover", {
      method: "POST",
      body: req,
      signal: options?.signal,
    });
  }

  async signatureHelp(
    req: IdeRequest,
    options?: IdeRequestOptions,
  ): Promise<SignatureHelpResponse | null> {
    return this.requestJson<SignatureHelpResponse | null>(
      "/api/signature-help",
      {
        method: "POST",
        body: req,
        signal: options?.signal,
      },
    );
  }

  async exportResult(
    req: ExportRequest,
    options?: ExportResultOptions,
  ): Promise<void> {
    if (this.disposed) {
      throw new RuntimeError("disposed", "Runtime has been disposed");
    }

    const body: Record<string, unknown> = {
      cells: req.cells,
      targetCellIndex: req.targetCellIndex,
      statementIndex: req.statementIndex,
      format: req.format,
    };
    if (req.path !== undefined && req.path !== null) {
      body.path = req.path;
    }
    if (req.nowMicros !== undefined) {
      body.nowMicros = req.nowMicros;
    }

    const openedForExport = Boolean(options?.onFailed);
    if (openedForExport) {
      this.inFlightExportRequests += 1;
      this.ensureSocket();
    }

    let listenerRegistered = false;
    try {
      const ticket = await this.requestJson<ExportTicketResponse>("/api/export", {
        method: "POST",
        body,
      });

      if (this.disposed) {
        throw new RuntimeError("disposed", "Runtime has been disposed");
      }

      if (
        typeof ticket.url !== "string" ||
        !VALID_EXPORT_URL_RE.test(ticket.url)
      ) {
        throw new RuntimeError(
          "server_error",
          "Server returned an invalid export download URL",
        );
      }

      if (
        options?.onFailed &&
        typeof ticket.exportId === "string" &&
        ticket.exportId.length > 0
      ) {
        // Re-ensure the socket in case it dropped while `POST /api/export` was in flight,
        // then wait (bounded) for the WS handshake so `ws.rs` subscribes to `export_events`
        // before the browser starts `GET /api/export/<ticket>`.
        const activeSocket = this.ensureSocket();
        if (activeSocket && activeSocket.readyState === WS_CONNECTING) {
          await this.waitForSocketOpen(activeSocket);
        }
        if (this.disposed) {
          throw new RuntimeError("disposed", "Runtime has been disposed");
        }
        this.pruneExpiredExportListeners();
        if (this.pendingExportListeners.size >= MAX_PENDING_EXPORT_LISTENERS) {
          const oldest = this.pendingExportListeners.keys().next().value;
          if (oldest !== undefined) {
            this.pendingExportListeners.delete(oldest);
          }
        }
        this.pendingExportListeners.set(ticket.exportId, {
          onFailed: options.onFailed,
          expiresAt: Date.now() + PENDING_EXPORT_LISTENER_TTL_MS,
        });
        listenerRegistered = true;
      }

      const downloadUrl =
        this.baseUrl.length > 0 ? `${this.baseUrl}${ticket.url}` : ticket.url;
      const filename =
        typeof ticket.filename === "string" && ticket.filename.length > 0
          ? ticket.filename
          : `result.${req.format}`;
      this.triggerDownloadImpl(downloadUrl, filename);
    } finally {
      if (openedForExport) {
        this.inFlightExportRequests = Math.max(
          0,
          this.inFlightExportRequests - 1,
        );
        if (
          !listenerRegistered &&
          !this.disposed &&
          this.inFlightExportRequests === 0 &&
          this.activeRuns.size === 0 &&
          this.workspaceListeners.size === 0 &&
          !this.hasActiveExportListeners()
        ) {
          this.closeSocketCleanly();
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Multiplexed WebSocket (`WS /api/ws`)
  // ---------------------------------------------------------------------------

  private resolveWsUrl(): string {
    const query = `?clientId=${encodeURIComponent(this.clientId)}`;
    if (this.baseUrl.length > 0) {
      const wsBase = this.baseUrl.replace(/^http(?=:)/i, "ws");
      return `${wsBase}/api/ws${query}`;
    }
    if (typeof globalThis.location !== "undefined" && globalThis.location.host) {
      const proto = globalThis.location.protocol === "https:" ? "wss:" : "ws:";
      return `${proto}//${globalThis.location.host}/api/ws${query}`;
    }
    return `ws://127.0.0.1/api/ws${query}`;
  }

  private ensureSocket(): WebSocketLike | null {
    if (this.disposed) {
      return null;
    }
    if (
      this.ws &&
      (this.ws.readyState === WS_CONNECTING || this.ws.readyState === WS_OPEN)
    ) {
      return this.ws;
    }
    this.clearReconnectTimer();

    if (this.ws && this.wsHasConnectedOnce) {
      // Replacing a closing/closed socket: emit `rescan: true` when the replacement opens.
      this.wsNeedsRescanOnOpen = true;
    }

    let socket: WebSocketLike;
    try {
      socket = this.createWebSocketImpl(this.resolveWsUrl());
    } catch {
      return null;
    }

    socket.binaryType = "arraybuffer";
    this.ws = socket;

    socket.onopen = () => {
      if (this.ws !== socket || this.disposed) {
        return;
      }
      const isReconnect = this.wsHasConnectedOnce && this.wsNeedsRescanOnOpen;
      this.wsHasConnectedOnce = true;
      this.wsNeedsRescanOnOpen = false;
      this.wsReconnectAttempt = 0;
      this.flushWsOpenWaiters();

      // Flush any `run` requests queued for this socket while it was connecting.
      for (const entry of [...this.activeRuns.values()]) {
        if (
          entry.terminated ||
          entry.socket !== socket ||
          entry.pendingPayload === null
        ) {
          continue;
        }
        const payload = entry.pendingPayload;
        entry.pendingPayload = null;
        try {
          socket.send(payload);
        } catch (err) {
          this.terminateRun(entry, {
            type: "error",
            runId: entry.runId,
            error:
              err instanceof Error
                ? err.message
                : "Failed to send queued run request",
          });
        }
      }

      // Notify workspace subscribers of the initial socket open (closing the cold-start race where
      // an initial GET /api/files scan completed before WS /api/ws opened), or trigger a full
      // rescan after a reconnect so nothing missed during disconnection goes stale.
      if (isReconnect && this.workspaceListeners.size > 0) {
        for (const listener of [...this.workspaceListeners]) {
          listener.notifiedOpen = true;
        }
        this.emitWorkspaceEvent({
          type: "workspaceChanged",
          changes: [],
          rescan: true,
        });
      } else if (!isReconnect && this.workspaceListeners.size > 0) {
        for (const listener of [...this.workspaceListeners]) {
          if (!listener.notifiedOpen) {
            listener.notifiedOpen = true;
            listener.onOpen?.();
          }
        }
      }
    };

    socket.onmessage = (event) => {
      if (this.ws !== socket || this.disposed) {
        return;
      }
      this.handleWsMessage(socket, event.data);
    };

    socket.onerror = () => {
      // Browser WebSockets always fire `onclose` after `onerror`; cleanup & reconnect happen there.
    };

    socket.onclose = () => {
      const isCurrentSocket = this.ws === socket;
      if (isCurrentSocket) {
        this.ws = null;
        this.flushWsOpenWaiters();
      }

      // Fail or cancel every active run owned by THIS socket (even if a replacement socket has
      // already taken `this.ws` while this socket was in the CLOSING state).
      const droppedRuns = [...this.activeRuns.values()].filter(
        (entry) => entry.socket === socket,
      );
      for (const entry of droppedRuns) {
        this.terminateRun(
          entry,
          entry.cancelRequested
            ? { type: "cancelled", runId: entry.runId }
            : {
                type: "error",
                runId: entry.runId,
                error: "Connection to ds ui closed before query finished",
              },
        );
      }

      const needsKeepAlive =
        this.workspaceListeners.size > 0 || this.hasActiveExportListeners();
      if (isCurrentSocket && !this.disposed && needsKeepAlive) {
        this.wsNeedsRescanOnOpen = this.workspaceListeners.size > 0;
        this.wsReconnectAttempt += 1;
        const delay = this.wsReconnectDelay(this.wsReconnectAttempt);
        this.wsReconnectTimer = setTimeout(() => {
          this.wsReconnectTimer = undefined;
          if (
            !this.disposed &&
            (this.workspaceListeners.size > 0 || this.hasActiveExportListeners())
          ) {
            this.ensureSocket();
          }
        }, delay);
      }
    };

    return socket;
  }

  private cancelRun(runId: string): void {
    const entry = this.activeRuns.get(runId);
    if (!entry || entry.terminated || entry.cancelRequested) {
      return;
    }
    entry.cancelRequested = true;

    // If the `run` frame has not been sent yet (socket still connecting), cancel locally at once.
    if (entry.pendingPayload !== null) {
      entry.pendingPayload = null;
      this.terminateRun(entry, { type: "cancelled", runId });
      return;
    }

    const ownerSocket = entry.socket;
    if (ownerSocket && ownerSocket.readyState === WS_OPEN) {
      try {
        ownerSocket.send(JSON.stringify({ type: "cancel", runId }));
      } catch {
        this.terminateRun(entry, { type: "cancelled", runId });
      }
    } else {
      this.terminateRun(entry, { type: "cancelled", runId });
    }
  }

  private terminateRun(entry: ActiveRunEntry, event: RunEvent): void {
    if (entry.terminated) {
      return;
    }
    entry.terminated = true;
    this.activeRuns.delete(entry.runId);
    entry.onEvent(event);
    if (
      this.activeRuns.size === 0 &&
      this.workspaceListeners.size === 0 &&
      this.inFlightExportRequests === 0 &&
      !this.hasActiveExportListeners()
    ) {
      this.closeSocketCleanly();
    }
  }

  private handleWsMessage(socket: WebSocketLike, data: unknown): void {
    if (typeof data === "string") {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(data) as Record<string, unknown>;
      } catch {
        return;
      }
      if (typeof msg !== "object" || msg === null || typeof msg.type !== "string") {
        return;
      }
      if (msg.type === "workspaceChanged") {
        this.emitWorkspaceEvent(msg as unknown as WorkspaceEvent);
        return;
      }
      if (msg.type === "exportFailed") {
        this.pruneExpiredExportListeners();
        const ev = msg as unknown as ExportFailedEvent;
        if (typeof ev.exportId === "string") {
          const entry = this.pendingExportListeners.get(ev.exportId);
          if (entry) {
            this.pendingExportListeners.delete(ev.exportId);
            entry.onFailed(ev);
          }
        }
        return;
      }

      const runId = typeof msg.runId === "string" ? msg.runId : undefined;
      if (!runId) {
        // Protocol-level error without a runId (e.g. duplicate runId rejection); never kill
        // healthy active runs (WEB_UI_WIRE.md §3.2).
        return;
      }
      const entry = this.activeRuns.get(runId);
      if (!entry || entry.terminated) {
        return;
      }

      const ev = msg as unknown as RunEvent;
      if (
        ev.type === "done" ||
        ev.type === "cancelled" ||
        ev.type === "error"
      ) {
        this.terminateRun(entry, ev);
      } else {
        entry.onEvent(ev);
      }
      return;
    }

    if (data instanceof ArrayBuffer) {
      this.handleBinaryFrame(socket, data);
      return;
    }

    if (ArrayBuffer.isView(data)) {
      const copied = data.buffer.slice(
        data.byteOffset,
        data.byteOffset + data.byteLength,
      );
      if (copied instanceof ArrayBuffer) {
        this.handleBinaryFrame(socket, copied);
      }
      return;
    }

    if (typeof Blob !== "undefined" && data instanceof Blob) {
      void data.arrayBuffer().then((buf) => {
        if (!this.disposed && this.ws === socket) {
          this.handleBinaryFrame(socket, buf);
        }
      });
    }
  }

  private handleBinaryFrame(socket: WebSocketLike, buf: ArrayBuffer): void {
    let decoded: DecodedWsBatchFrame;
    try {
      decoded = decodeWsBatchFrame(buf);
    } catch {
      // Cannot identify which run owned the corrupted binary frame, so fail every active run on
      // this socket rather than silently dropping rows.
      const affected = [...this.activeRuns.values()].filter(
        (entry) => entry.socket === socket,
      );
      for (const entry of affected) {
        this.terminateRun(entry, {
          type: "error",
          runId: entry.runId,
          error: "Malformed result batch from ds ui",
        });
      }
      return;
    }
    const entry = this.activeRuns.get(decoded.header.runId);
    if (!entry || entry.terminated) {
      return;
    }
    entry.onEvent({
      type: "batch",
      runId: decoded.header.runId,
      statementIndex: decoded.header.statementIndex,
      batchIndex: decoded.header.batchIndex,
      rows: decoded.header.rows,
      payload: decoded.payload,
    });
  }

  private pruneExpiredExportListeners(): void {
    const now = Date.now();
    for (const [id, entry] of this.pendingExportListeners) {
      if (now >= entry.expiresAt) {
        this.pendingExportListeners.delete(id);
      }
    }
  }

  private hasActiveExportListeners(): boolean {
    this.pruneExpiredExportListeners();
    return this.pendingExportListeners.size > 0;
  }

  private flushWsOpenWaiters(): void {
    const waiters = [...this.wsOpenWaiters];
    this.wsOpenWaiters.clear();
    for (const resolve of waiters) {
      resolve();
    }
  }

  private waitForSocketOpen(socket: WebSocketLike): Promise<void> {
    if (
      this.disposed ||
      this.ws !== socket ||
      socket.readyState !== WS_CONNECTING ||
      this.wsOpenTimeoutMs <= 0
    ) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        this.wsOpenWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, this.wsOpenTimeoutMs);
      this.wsOpenWaiters.add(done);
    });
  }

  private emitWorkspaceEvent(ev: WorkspaceEvent): void {
    for (const listener of [...this.workspaceListeners]) {
      listener.onEvent(ev);
    }
  }

  private clearReconnectTimer(): void {
    if (this.wsReconnectTimer !== undefined) {
      clearTimeout(this.wsReconnectTimer);
      this.wsReconnectTimer = undefined;
    }
  }

  private closeSocketCleanly(): void {
    this.clearReconnectTimer();
    const socket = this.ws;
    this.ws = null;
    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      try {
        socket.close();
      } catch {
        // Ignore close errors on already-closed sockets.
      }
    }
  }

  // ---------------------------------------------------------------------------
  // HTTP JSON helper
  // ---------------------------------------------------------------------------

  private async requestJson<T>(
    path: string,
    options: {
      method: string;
      headers?: Record<string, string>;
      body?: unknown;
      keepalive?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<T> {
    if (options.signal?.aborted) {
      throw new RuntimeError("aborted", `Request to ${path} was aborted`);
    }

    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      Accept: "application/json",
      ...options.headers,
    };

    const init: RequestInit = {
      method: options.method,
      credentials: "same-origin",
      headers,
    };

    let serializedBody: string | undefined;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      serializedBody = JSON.stringify(options.body);
      init.body = serializedBody;
    }

    let reservedKeepaliveBytes = 0;
    if (options.keepalive) {
      const bodyBytes =
        serializedBody !== undefined
          ? textEncoder.encode(serializedBody).byteLength
          : 0;
      if (this.inFlightKeepaliveBytes + bodyBytes <= MAX_KEEPALIVE_BODY_BYTES) {
        init.keepalive = true;
        reservedKeepaliveBytes = bodyBytes;
        this.inFlightKeepaliveBytes += reservedKeepaliveBytes;
      }
    }

    let controller: AbortController | undefined;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let callerAborted = false;
    let onCallerAbort: (() => void) | undefined;

    const hasTimeout = this.timeoutMs > 0 && Number.isFinite(this.timeoutMs);
    if (hasTimeout || options.signal) {
      controller = new AbortController();
      init.signal = controller.signal;
      if (hasTimeout) {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          controller?.abort();
        }, this.timeoutMs);
      }
      if (options.signal) {
        onCallerAbort = () => {
          callerAborted = true;
          controller?.abort();
        };
        options.signal.addEventListener("abort", onCallerAbort, { once: true });
      }
    }

    try {
      let response: Response;
      try {
        response = await this.fetchImpl(url, init);
      } catch (cause) {
        if (callerAborted) {
          throw new RuntimeError("aborted", `Request to ${path} was aborted`, {
            cause,
          });
        }
        throw this.classifyTransportError(path, timedOut, cause);
      }

      if (!response.ok) {
        const err = await responseToRuntimeError(response);
        if (callerAborted) {
          throw new RuntimeError("aborted", `Request to ${path} was aborted`, {
            cause: err,
          });
        }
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
        if (callerAborted) {
          throw new RuntimeError("aborted", `Request to ${path} was aborted`, {
            cause,
          });
        }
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
      if (reservedKeepaliveBytes > 0) {
        this.inFlightKeepaliveBytes = Math.max(
          0,
          this.inFlightKeepaliveBytes - reservedKeepaliveBytes,
        );
      }
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
      }
      if (options.signal && onCallerAbort) {
        options.signal.removeEventListener("abort", onCallerAbort);
      }
    }
  }

  private async requestRaw<T>(
    path: string,
    options: {
      method: string;
      headers?: Record<string, string>;
      body?: BodyInit;
      signal?: AbortSignal;
    },
    readBody: (response: Response) => Promise<T>,
  ): Promise<T> {
    if (options.signal?.aborted) {
      throw new RuntimeError("aborted", `Request to ${path} was aborted`);
    }

    const url = `${this.baseUrl}${path}`;
    const init: RequestInit = {
      method: options.method,
      credentials: "same-origin",
      headers: options.headers,
      body: options.body,
    };

    let controller: AbortController | undefined;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let callerAborted = false;
    let onCallerAbort: (() => void) | undefined;

    const hasTimeout = this.timeoutMs > 0 && Number.isFinite(this.timeoutMs);
    if (hasTimeout || options.signal) {
      controller = new AbortController();
      init.signal = controller.signal;
      if (hasTimeout) {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          controller?.abort();
        }, this.timeoutMs);
      }
      if (options.signal) {
        onCallerAbort = () => {
          callerAborted = true;
          controller?.abort();
        };
        options.signal.addEventListener("abort", onCallerAbort, { once: true });
      }
    }

    try {
      let response: Response;
      try {
        response = await this.fetchImpl(url, init);
      } catch (cause) {
        if (callerAborted) {
          throw new RuntimeError("aborted", `Request to ${path} was aborted`, {
            cause,
          });
        }
        throw this.classifyTransportError(path, timedOut, cause);
      }

      if (!response.ok) {
        const err = await responseToRuntimeError(response);
        if (callerAborted) {
          throw new RuntimeError("aborted", `Request to ${path} was aborted`, {
            cause: err,
          });
        }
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
        return await readBody(response);
      } catch (cause) {
        if (callerAborted) {
          throw new RuntimeError("aborted", `Request to ${path} was aborted`, {
            cause,
          });
        }
        throw this.classifyTransportError(path, timedOut, cause);
      }
    } finally {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
      }
      if (options.signal && onCallerAbort) {
        options.signal.removeEventListener("abort", onCallerAbort);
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
