import { describe, expect, it, vi } from "vitest";
import {
  CLIENT_ID_HEADER,
  MAX_CACHE_ENTRY_BYTES,
  MAX_KEEPALIVE_BODY_BYTES,
  RuntimeError,
  ServerRuntime,
  decodeWsBatchFrame,
  isRuntimeError,
  sha256Hex,
  type CheckResponse,
  type ExportFailedEvent,
  type FileDocument,
  type FileEntry,
  type JsonReport,
  type RunEvent,
  type SchemaResponse,
  type WebSocketLike,
  type WorkspaceEvent,
  type WorkspaceInfo,
  type WorkspacePrefs,
} from "../index.ts";

function jsonResponse(
  body: unknown,
  status = 200,
  statusText = "OK",
): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { "content-type": "application/json" },
  });
}

describe("ServerRuntime — HTTP routes", () => {
  it("getInfo fetches /api/info with same-origin credentials and refreshes capabilities", async () => {
    const payload: WorkspaceInfo = {
      rootName: "analytics",
      capabilities: {
        workspaceFiles: true,
        streamingExport: true,
        exportFormats: ["csv", "ndjson"],
        hostTables: true,
      },
      prefs: { rowLimit: 5000, theme: "light" },
      hostTables: ["orders"],
    };

    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(payload));
    const runtime = new ServerRuntime({ fetch: mockFetch });

    const info = await runtime.getInfo();
    expect(info).toEqual(payload);
    expect(runtime.capabilities).toEqual(payload.capabilities);
    expect(mockFetch).toHaveBeenCalledWith(
      "/api/info",
      expect.objectContaining({
        method: "GET",
        credentials: "same-origin",
      }),
    );
  });

  it("updatePrefs sends PATCH /api/prefs with JSON body", async () => {
    const updated: WorkspacePrefs = { rowLimit: 2500, theme: "dark" };
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(updated));
    const runtime = new ServerRuntime({ fetch: mockFetch });

    const result = await runtime.updatePrefs({ rowLimit: 2500 });
    expect(result).toEqual(updated);
    expect(mockFetch).toHaveBeenCalledWith(
      "/api/prefs",
      expect.objectContaining({
        method: "PATCH",
        credentials: "same-origin",
        body: JSON.stringify({ rowLimit: 2500 }),
      }),
    );
  });

  it("check sends POST /api/check", async () => {
    const responseBody: CheckResponse = {
      version: 1,
      cells: [{ cellIndex: 0, diagnostics: [], inScopeLets: [] }],
    };
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse(responseBody));
    const runtime = new ServerRuntime({ fetch: mockFetch });

    const req = {
      path: "notebooks/sales.dsnb",
      cells: [{ kind: "datascript" as const, text: "from 'orders.csv'" }],
    };
    const result = await runtime.check(req);
    expect(result).toEqual(responseBody);
    expect(mockFetch).toHaveBeenCalledWith(
      "/api/check",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify(req),
      }),
    );
  });

  it("schemaOf sends GET /api/schema with URL-encoded source", async () => {
    const schema: SchemaResponse = {
      source: "data/my orders.csv",
      kind: "file",
      format: "csv",
      sizeBytes: 1234,
      columns: [{ name: "amount", type: "real" }],
    };
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(schema));
    const runtime = new ServerRuntime({ fetch: mockFetch });

    const result = await runtime.schemaOf("data/my orders.csv");
    expect(result).toEqual(schema);
    expect(mockFetch).toHaveBeenCalledWith(
      "/api/schema?source=data%2Fmy+orders.csv",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("listFiles sends GET /api/files with optional dir and includeHidden and unwraps entries", async () => {
    const entries: FileEntry[] = [
      {
        name: "sales.dsnb",
        path: "notebooks/sales.dsnb",
        kind: "notebook",
        sizeBytes: 42,
        isHidden: false,
      },
    ];
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ dir: "", entries: [] }))
      .mockResolvedValueOnce(jsonResponse({ dir: "notebooks", entries }));
    const runtime = new ServerRuntime({ fetch: mockFetch });

    expect(await runtime.listFiles()).toEqual([]);
    expect(mockFetch).toHaveBeenNthCalledWith(
      1,
      "/api/files",
      expect.objectContaining({ method: "GET" }),
    );

    expect(
      await runtime.listFiles("notebooks", { includeHidden: true }),
    ).toEqual(entries);
    expect(mockFetch).toHaveBeenNthCalledWith(
      2,
      "/api/files?dir=notebooks&includeHidden=true",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("readFile, writeFile, and createFile call /api/file with the expected verbs and payloads", async () => {
    const doc: FileDocument = {
      path: "sales.dsnb",
      kind: "notebook",
      version: "v1:1:abc",
      cells: [{ kind: "datascript", text: "print 1" }],
    };
    const created: FileEntry = {
      name: "new.ds",
      path: "new.ds",
      kind: "script",
      sizeBytes: 7,
      isHidden: false,
      version: "v1:2:def",
    };
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(doc))
      .mockResolvedValueOnce(jsonResponse({ version: "v1:3:ghi" }))
      .mockResolvedValueOnce(jsonResponse(created, 201, "Created"));

    const runtime = new ServerRuntime({ fetch: mockFetch });

    expect(await runtime.readFile("sales.dsnb")).toEqual(doc);
    expect(mockFetch).toHaveBeenNthCalledWith(
      1,
      "/api/file?path=sales.dsnb",
      expect.objectContaining({ method: "GET" }),
    );

    const writeRes = await runtime.writeFile(
      "sales.dsnb",
      { cells: [{ kind: "datascript", text: "print 2" }] },
      "v1:1:abc",
    );
    expect(writeRes).toEqual({ version: "v1:3:ghi" });
    expect(mockFetch).toHaveBeenNthCalledWith(
      2,
      "/api/file",
      expect.objectContaining({ method: "PUT" }),
    );
    expect(JSON.parse(String(mockFetch.mock.calls[1]![1]?.body))).toEqual({
      path: "sales.dsnb",
      expectedVersion: "v1:1:abc",
      cells: [{ kind: "datascript", text: "print 2" }],
    });

    expect(await runtime.createFile("new.ds", { text: "print 1" })).toEqual(
      created,
    );
    expect(mockFetch).toHaveBeenNthCalledWith(
      3,
      "/api/file",
      expect.objectContaining({ method: "POST" }),
    );
    expect(JSON.parse(String(mockFetch.mock.calls[2]![1]?.body))).toEqual({
      path: "new.ds",
      text: "print 1",
    });
  });
});

describe("ServerRuntime — HTTP and transport error mapping", () => {
  const statusCases: Array<{
    status: number;
    expectedKind: RuntimeError["kind"];
    serverMessage: string;
  }> = [
    {
      status: 401,
      expectedKind: "unauthorized",
      serverMessage:
        "authentication required; open the launch URL printed by `ds ui`",
    },
    {
      status: 403,
      expectedKind: "forbidden",
      serverMessage: "invalid or missing Origin header",
    },
    {
      status: 404,
      expectedKind: "not_found",
      serverMessage: "file `missing.dsnb` does not exist",
    },
    {
      status: 409,
      expectedKind: "conflict",
      serverMessage:
        "file `sales.dsnb` has changed on disk since version `v1:1:abc`",
    },
    {
      status: 413,
      expectedKind: "payload_too_large",
      serverMessage:
        "file `huge.log` exceeds the 16 MiB editable file size limit",
    },
    {
      status: 428,
      expectedKind: "precondition_required",
      serverMessage:
        "`expectedVersion` is required when saving an existing file",
    },
    {
      status: 400,
      expectedKind: "bad_request",
      serverMessage: "`rowLimit` must be at least 1",
    },
    {
      status: 405,
      expectedKind: "bad_request",
      serverMessage: "method not allowed",
    },
    {
      status: 408,
      expectedKind: "timeout",
      serverMessage: "request timeout",
    },
    {
      status: 500,
      expectedKind: "server_error",
      serverMessage: "filesystem error: disk full",
    },
  ];

  for (const { status, expectedKind, serverMessage } of statusCases) {
    it(`maps HTTP ${status} to RuntimeError("${expectedKind}") and preserves ApiError message`, async () => {
      const mockFetch = vi
        .fn<typeof fetch>()
        .mockResolvedValue(jsonResponse({ error: serverMessage }, status));
      const runtime = new ServerRuntime({ fetch: mockFetch });

      let caught: unknown;
      try {
        await runtime.getInfo();
      } catch (err) {
        caught = err;
      }

      expect(isRuntimeError(caught)).toBe(true);
      const runtimeErr = caught as RuntimeError;
      expect(runtimeErr.kind).toBe(expectedKind);
      expect(runtimeErr.status).toBe(status);
      expect(runtimeErr.message).toBe(serverMessage);
    });
  }

  it("maps /api/schema JsonReport errors while preserving diagnostics", async () => {
    const report: JsonReport = {
      version: 1,
      diagnostics: [
        {
          code: "DS3007",
          severity: "error",
          message: "path `../secret.csv` escapes the workspace sandbox",
          file: "<schema>",
          primary: null,
          secondary: [],
          help: [],
          notes: [],
        },
      ],
    };
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse(report, 403, "Forbidden"));
    const runtime = new ServerRuntime({ fetch: mockFetch });

    let caught: unknown;
    try {
      await runtime.schemaOf("../secret.csv");
    } catch (err) {
      caught = err;
    }

    expect(isRuntimeError(caught)).toBe(true);
    const runtimeErr = caught as RuntimeError;
    expect(runtimeErr.kind).toBe("forbidden");
    expect(runtimeErr.status).toBe(403);
    expect(runtimeErr.message).toBe(
      "path `../secret.csv` escapes the workspace sandbox",
    );
    expect(runtimeErr.diagnostics).toEqual(report);
  });

  it("falls back cleanly when an error response has no JSON body", async () => {
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response("<html>502 Bad Gateway</html>", {
          status: 502,
          statusText: "Bad Gateway",
          headers: { "content-type": "text/html" },
        }),
      );
    const runtime = new ServerRuntime({ fetch: mockFetch });

    await expect(runtime.getInfo()).rejects.toMatchObject({
      kind: "server_error",
      status: 502,
      message: "Request failed (HTTP 502 Bad Gateway)",
    });
  });

  it("maps fetch rejection to RuntimeError('network')", async () => {
    const cause = new TypeError("Failed to fetch");
    const mockFetch = vi.fn<typeof fetch>().mockRejectedValue(cause);
    const runtime = new ServerRuntime({ fetch: mockFetch });

    let caught: unknown;
    try {
      await runtime.getInfo();
    } catch (err) {
      caught = err;
    }

    expect(isRuntimeError(caught)).toBe(true);
    const runtimeErr = caught as RuntimeError;
    expect(runtimeErr.kind).toBe("network");
    expect(runtimeErr.status).toBeUndefined();
    expect(runtimeErr.message).toContain("Failed to fetch");
    expect(runtimeErr.cause).toBe(cause);
  });

  it("aborts slow requests and maps them to RuntimeError('timeout')", async () => {
    vi.useFakeTimers();
    try {
      const mockFetch = vi.fn<typeof fetch>().mockImplementation(
        (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const abortErr = new Error("The operation was aborted");
              abortErr.name = "AbortError";
              reject(abortErr);
            });
          }),
      );
      const runtime = new ServerRuntime({
        fetch: mockFetch,
        timeoutMs: 250,
      });

      const promise = runtime.getInfo();
      const caughtPromise = promise.catch((err: unknown) => err);

      await vi.advanceTimersByTimeAsync(250);
      const caught = await caughtPromise;

      expect(isRuntimeError(caught)).toBe(true);
      const runtimeErr = caught as RuntimeError;
      expect(runtimeErr.kind).toBe("timeout");
      expect(runtimeErr.message).toContain("timed out");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the timeout active while reading the response body and classifies body transport errors", async () => {
    vi.useFakeTimers();
    try {
      const mockFetch = vi.fn<typeof fetch>().mockImplementation(
        async (_input, init) => {
          return {
            ok: true,
            status: 200,
            statusText: "OK",
            headers: new Headers({ "content-type": "application/json" }),
            json: () =>
              new Promise((_resolve, reject) => {
                init?.signal?.addEventListener("abort", () => {
                  reject({ name: "AbortError" });
                });
              }),
          } as unknown as Response;
        },
      );

      const runtime = new ServerRuntime({
        fetch: mockFetch,
        timeoutMs: 200,
      });

      const caughtPromise = runtime.getInfo().catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(200);
      const caught = await caughtPromise;

      expect(isRuntimeError(caught)).toBe(true);
      expect((caught as RuntimeError).kind).toBe("timeout");
    } finally {
      vi.useRealTimers();
    }

    // Invalid JSON syntax maps to server_error, whereas a body stream disconnect maps to network.
    const badJsonFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("{not-json", { status: 200 }));
    const badJsonRuntime = new ServerRuntime({ fetch: badJsonFetch });
    await expect(badJsonRuntime.getInfo()).rejects.toMatchObject({
      kind: "server_error",
      status: 200,
    });

    const brokenBodyFetch = vi.fn<typeof fetch>().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
      headers: new Headers(),
      json: () => Promise.reject(new TypeError("network stream closed")),
    } as unknown as Response);
    const brokenBodyRuntime = new ServerRuntime({ fetch: brokenBodyFetch });
    await expect(brokenBodyRuntime.getInfo()).rejects.toMatchObject({
      kind: "network",
    });
  });

  it("prefers the first error-severity diagnostic in a JsonReport error response", async () => {
    const report: JsonReport = {
      version: 1,
      diagnostics: [
        {
          code: "DS2101",
          severity: "warning",
          message: "minor warning",
          file: "<schema>",
          primary: null,
          secondary: [],
          help: [],
          notes: [],
        },
        {
          code: "DS3001",
          severity: "error",
          message: "cannot find file `missing.csv`",
          file: "<schema>",
          primary: null,
          secondary: [],
          help: [],
          notes: [],
        },
      ],
    };
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse(report, 404, "Not Found"));
    const runtime = new ServerRuntime({ fetch: mockFetch });

    await expect(runtime.schemaOf("missing.csv")).rejects.toMatchObject({
      kind: "not_found",
      status: 404,
      message: "cannot find file `missing.csv`",
      diagnostics: report,
    });
  });
});

describe("ServerRuntime — IDE endpoints (POST /api/complete, /api/hover, /api/signature-help)", () => {
  it("POSTs to /api/complete, /api/hover, and /api/signature-help and parses responses", async () => {
    const completionResp = {
      from: 24,
      to: 26,
      items: [
        { label: "amount", kind: "column", detail: "real" },
        {
          label: "length",
          kind: "function",
          detail: "length(source: string) -> long",
          insertText: "length($0)",
          snippet: true,
        },
      ],
    };
    const hoverResp = {
      contents: "```ds\namount: real\n```\ncolumn",
      span: {
        cellIndex: 0,
        start: 24,
        end: 30,
        line: 1,
        column: 25,
        endLine: 1,
        endColumn: 31,
      },
    };
    const sigResp = {
      signatures: [
        {
          label: "substring(source: string, start: integer[, length: integer]) -> string",
          documentation: "Returns a substring.",
          parameters: [
            { label: "source: string", start: 10, end: 24 },
            { label: "start: integer", start: 26, end: 40 },
            { label: "length: integer", start: 43, end: 58 },
          ],
          activeParameter: 1,
        },
      ],
      activeSignature: 0,
      activeParameter: 1,
    };

    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      calls.push({
        url,
        method: init?.method,
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      if (url.endsWith("/api/complete")) {
        return new Response(JSON.stringify(completionResp), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/hover")) {
        return new Response(JSON.stringify(hoverResp), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/signature-help")) {
        return new Response(JSON.stringify(sigResp), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`unexpected URL ${url}`);
    });

    const runtime = new ServerRuntime({ fetch: mockFetch });
    const req = {
      path: "notebooks/sales.dsnb",
      cells: [{ kind: "datascript" as const, text: "from 'orders.csv' | where am" }],
      targetCellIndex: 0,
      offset: 28,
    };

    await expect(runtime.complete(req)).resolves.toEqual(completionResp);
    await expect(runtime.hover(req)).resolves.toEqual(hoverResp);
    await expect(runtime.signatureHelp(req)).resolves.toEqual(sigResp);

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST /api/complete",
      "POST /api/hover",
      "POST /api/signature-help",
    ]);
    expect(JSON.parse(calls[0]!.body!)).toEqual(req);
  });

  it("handles null hover/signatureHelp responses and caller AbortSignal cancellation", async () => {
    const mockFetch = vi.fn<typeof fetch>(async (_input, init) => {
      if (init?.signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      return new Response("null", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const runtime = new ServerRuntime({ fetch: mockFetch });
    const req = {
      cells: [{ kind: "datascript" as const, text: "from 'orders.csv'" }],
      targetCellIndex: 0,
      offset: 0,
    };

    await expect(runtime.hover(req)).resolves.toBeNull();
    await expect(runtime.signatureHelp(req)).resolves.toBeNull();

    const controller = new AbortController();
    controller.abort();
    await expect(
      runtime.complete(req, { signal: controller.signal }),
    ).rejects.toMatchObject({ kind: "aborted" });

    // Mid-flight cancellation also maps to `kind: "aborted"` (not `"timeout"`).
    const midFlightController = new AbortController();
    const slowFetch = vi.fn<typeof fetch>(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        }),
    );
    const slowRuntime = new ServerRuntime({ fetch: slowFetch });
    const pending = slowRuntime.hover(req, {
      signal: midFlightController.signal,
    });
    midFlightController.abort();
    await expect(pending).rejects.toMatchObject({ kind: "aborted" });
  });
});

describe("ServerRuntime — streaming export (POST /api/export + WS exportFailed, M4-14)", () => {
  it("POSTs the run-time snapshot to /api/export, triggers download via ticket URL, and routes WS exportFailed by exportId", async () => {
    const sockets: FakeWebSocket[] = [];
    const downloads: Array<{ url: string; filename: string }> = [];
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        exportId: "exp-42",
        url: "/api/export/ticket-abc",
        format: "csv",
        filename: "sales-2.csv",
      }),
    );

    const runtime = new ServerRuntime({
      baseUrl: "http://127.0.0.1:8888",
      fetch: fetchMock,
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      triggerDownload: (url, filename) => {
        downloads.push({ url, filename });
      },
    });

    const failedEvents: unknown[] = [];
    const exportPromise = runtime.exportResult(
      {
        path: "notebooks/sales.dsnb",
        cells: [
          { kind: "datascript", text: "let orders = from '../data/orders.csv';" },
          { kind: "datascript", text: "from orders | sort by id asc" },
        ],
        targetCellIndex: 1,
        statementIndex: 1,
        nowMicros: 1_705_276_800_000_000,
        format: "csv",
      },
      {
        onFailed: (ev) => failedEvents.push(ev),
      },
    );

    // Wait one tick so POST /api/export resolves and ServerRuntime awaits the WS handshake before
    // triggering the download.
    await Promise.resolve();
    await Promise.resolve();
    expect(sockets).toHaveLength(1);
    const ws = sockets[0]!;
    expect(downloads).toHaveLength(0);

    // Opening the WS unblocks the download trigger immediately.
    ws.open();
    await exportPromise;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("http://127.0.0.1:8888/api/export");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({
      path: "notebooks/sales.dsnb",
      cells: [
        { kind: "datascript", text: "let orders = from '../data/orders.csv';" },
        { kind: "datascript", text: "from orders | sort by id asc" },
      ],
      targetCellIndex: 1,
      statementIndex: 1,
      nowMicros: 1_705_276_800_000_000,
      format: "csv",
    });

    expect(downloads).toEqual([
      {
        url: "http://127.0.0.1:8888/api/export/ticket-abc",
        filename: "sales-2.csv",
      },
    ]);

    // Unrelated exportId is ignored.
    ws.receiveText({
      type: "exportFailed",
      exportId: "exp-other",
      cellIndex: 1,
      statementIndex: 1,
      format: "csv",
      diagnostic: {
        code: "DS4003",
        severity: "error",
        message: "ignored",
        cellIndex: 1,
        primary: null,
        secondary: [],
        help: [],
        notes: [],
      },
    });
    expect(failedEvents).toHaveLength(0);

    // Matching exportId invokes `onFailed` once.
    const matchingDiag = {
      code: "DS4003",
      severity: "error",
      message: "integer division by zero",
      cellIndex: 1,
      primary: null,
      secondary: [],
      help: [],
      notes: [],
    };
    ws.receiveText({
      type: "exportFailed",
      exportId: "exp-42",
      path: "notebooks/sales.dsnb",
      cellIndex: 1,
      statementIndex: 1,
      format: "csv",
      diagnostic: matchingDiag,
    });
    expect(failedEvents).toHaveLength(1);
    expect(failedEvents[0]).toMatchObject({
      type: "exportFailed",
      exportId: "exp-42",
      cellIndex: 1,
      statementIndex: 1,
      format: "csv",
      diagnostic: matchingDiag,
    });

    runtime.dispose();
  });

  it("attaches cellDiagnostics on RuntimeError when POST /api/export returns check diagnostics", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse(
        {
          version: 1,
          diagnostics: [
            {
              code: "DS3001",
              severity: "error",
              message: "file not found: `orders.csv`",
              cellIndex: 0,
              primary: null,
              secondary: [],
              help: [],
              notes: [],
            },
          ],
        },
        404,
      ),
    );
    const downloads: string[] = [];
    const runtime = new ServerRuntime({
      fetch: fetchMock,
      triggerDownload: (url) => downloads.push(url),
    });

    let caught: unknown;
    try {
      await runtime.exportResult({
        cells: [{ kind: "datascript", text: "from 'orders.csv'" }],
        targetCellIndex: 0,
        statementIndex: 0,
        format: "csv",
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(RuntimeError);
    const err = caught as RuntimeError;
    expect(err.kind).toBe("not_found");
    expect(err.status).toBe(404);
    expect(err.message).toBe("file not found: `orders.csv`");
    expect(err.cellDiagnostics).toHaveLength(1);
    expect(err.cellDiagnostics?.[0]?.code).toBe("DS3001");
    expect(downloads).toHaveLength(0);
  });

  it("rejects malformed or path-traversing download URLs from the server", async () => {
    for (const badUrl of [
      "https://evil.example/payload.csv",
      "/api/export/",
      "/api/export/../../etc/passwd",
      "/api/export/abc?next=evil",
    ]) {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
        jsonResponse({
          exportId: "exp-bad",
          url: badUrl,
          format: "csv",
          filename: "payload.csv",
        }),
      );
      const downloads: string[] = [];
      const runtime = new ServerRuntime({
        fetch: fetchMock,
        triggerDownload: (url) => downloads.push(url),
      });

      await expect(
        runtime.exportResult({
          cells: [{ kind: "datascript", text: "from 'orders.csv'" }],
          targetCellIndex: 0,
          statementIndex: 0,
          format: "csv",
        }),
      ).rejects.toMatchObject({ kind: "server_error" });
      expect(downloads).toHaveLength(0);
    }
  });

  it("reopens WS if it drops during POST /api/export and still delivers exportFailed", async () => {
    let resolvePost!: (res: Response) => void;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolvePost = resolve;
        }),
    );
    const sockets: FakeWebSocket[] = [];
    const downloads: string[] = [];
    const runtime = new ServerRuntime({
      baseUrl: "http://127.0.0.1:7777",
      fetch: fetchMock,
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      triggerDownload: (url) => downloads.push(url),
    });

    const failedEvents: ExportFailedEvent[] = [];
    const exportPromise = runtime.exportResult(
      {
        cells: [{ kind: "datascript", text: "from 'orders.csv'" }],
        targetCellIndex: 0,
        statementIndex: 0,
        format: "csv",
      },
      { onFailed: (ev) => failedEvents.push(ev) },
    );

    // First socket warms up before POST, then drops while POST is in flight.
    expect(sockets).toHaveLength(1);
    sockets[0]!.drop();

    resolvePost(
      jsonResponse({
        exportId: "exp-reopen",
        url: "/api/export/ticket-reopen",
        format: "csv",
        filename: "orders.csv",
      }),
    );

    // Wait for POST to resolve and reopen a replacement socket.
    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    expect(downloads).toHaveLength(0);

    // Opening the replacement socket unblocks the download and receives `exportFailed`.
    sockets[1]!.open();
    await exportPromise;
    expect(downloads).toEqual(["http://127.0.0.1:7777/api/export/ticket-reopen"]);

    sockets[1]!.receiveText({
      type: "exportFailed",
      exportId: "exp-reopen",
      cellIndex: 0,
      statementIndex: 0,
      format: "csv",
      diagnostic: {
        code: "DS4003",
        severity: "error",
        message: "division by zero",
        cellIndex: 0,
        primary: null,
        secondary: [],
        help: [],
        notes: [],
      },
    });
    expect(failedEvents).toHaveLength(1);
    expect(failedEvents[0]?.exportId).toBe("exp-reopen");

    runtime.dispose();
  });

  it("aborts exportResult cleanly without triggering a download when disposed mid-POST", async () => {
    let resolvePost!: (res: Response) => void;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolvePost = resolve;
        }),
    );
    const sockets: FakeWebSocket[] = [];
    const downloads: string[] = [];
    const runtime = new ServerRuntime({
      baseUrl: "http://127.0.0.1:7777",
      fetch: fetchMock,
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      triggerDownload: (url) => downloads.push(url),
    });

    const onFailed = vi.fn();
    const exportPromise = runtime.exportResult(
      {
        cells: [{ kind: "datascript", text: "from 'orders.csv'" }],
        targetCellIndex: 0,
        statementIndex: 0,
        format: "csv",
      },
      { onFailed },
    );
    sockets[0]!.open();
    runtime.dispose();

    resolvePost(
      jsonResponse({
        exportId: "exp-disposed",
        url: "/api/export/ticket-disposed",
        format: "csv",
        filename: "orders.csv",
      }),
    );

    await expect(exportPromise).rejects.toMatchObject({ kind: "disposed" });
    expect(downloads).toHaveLength(0);
    expect(sockets[0]!.closed).toBe(true);
  });

  it("closes idle WS opened for export when POST /api/export fails", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse(
        {
          version: 1,
          diagnostics: [
            {
              code: "DS3001",
              severity: "error",
              message: "file not found",
              cellIndex: 0,
              primary: null,
              secondary: [],
              help: [],
              notes: [],
            },
          ],
        },
        404,
      ),
    );
    const sockets: FakeWebSocket[] = [];
    const runtime = new ServerRuntime({
      baseUrl: "http://127.0.0.1:7777",
      fetch: fetchMock,
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      triggerDownload: vi.fn(),
    });

    await expect(
      runtime.exportResult(
        {
          cells: [{ kind: "datascript", text: "from 'missing.csv'" }],
          targetCellIndex: 0,
          statementIndex: 0,
          format: "csv",
        },
        { onFailed: vi.fn() },
      ),
    ).rejects.toMatchObject({ kind: "not_found" });

    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.closed).toBe(true);
  });
});

class FakeWebSocket implements WebSocketLike {
  readyState = 0; // CONNECTING
  binaryType = "blob";
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  readonly sent: string[] = [];
  closed = false;

  readonly url: string;
  constructor(url: string) {
    this.url = url;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  receiveText(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  receiveBinary(buf: ArrayBuffer): void {
    this.onmessage?.({ data: buf });
  }

  drop(): void {
    this.readyState = 3;
    this.onclose?.({});
  }
}

function encodeTestBatchFrame(
  header: Record<string, unknown>,
  payload: Uint8Array,
): ArrayBuffer {
  const headerBytes = new TextEncoder().encode(JSON.stringify(header));
  const buf = new ArrayBuffer(4 + headerBytes.byteLength + payload.byteLength);
  const view = new DataView(buf);
  view.setUint32(0, headerBytes.byteLength, false);
  new Uint8Array(buf, 4, headerBytes.byteLength).set(headerBytes);
  new Uint8Array(buf, 4 + headerBytes.byteLength).set(payload);
  return buf;
}

describe("ServerRuntime — writeFile keepalive (M4-02 carry-over)", () => {
  it("sets fetch keepalive: true when serialized body <= 64 KiB and omits it when > 64 KiB", async () => {
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => jsonResponse({ version: "v2" }));
    const runtime = new ServerRuntime({ fetch: mockFetch });

    await runtime.writeFile(
      "small.ds",
      { text: "from 'orders.csv'" },
      "v1",
      { keepalive: true },
    );
    expect(mockFetch).toHaveBeenNthCalledWith(
      1,
      "/api/file",
      expect.objectContaining({ keepalive: true }),
    );

    const largeText = "x".repeat(MAX_KEEPALIVE_BODY_BYTES + 1024);
    await runtime.writeFile(
      "large.ds",
      { text: largeText },
      "v2",
      { keepalive: true },
    );
    const secondInit = mockFetch.mock.calls[1]![1] as RequestInit;
    expect(secondInit.keepalive).toBeUndefined();
  });

  it("enforces the 64 KiB keepalive budget cumulatively across concurrent in-flight writes", async () => {
    const resolvers: Array<() => void> = [];
    const mockFetch = vi.fn<typeof fetch>().mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push(() => resolve(jsonResponse({ version: "v2" })));
        }),
    );
    const runtime = new ServerRuntime({ fetch: mockFetch });

    // Two 40 KiB writes: each fits 64 KiB on its own, but together (80 KiB) they exceed the cap.
    const chunk = "a".repeat(40 * 1024);
    const p1 = runtime.writeFile("a.ds", { text: chunk }, "v1", {
      keepalive: true,
    });
    const p2 = runtime.writeFile("b.ds", { text: chunk }, "v1", {
      keepalive: true,
    });

    expect((mockFetch.mock.calls[0]![1] as RequestInit).keepalive).toBe(true);
    expect(
      (mockFetch.mock.calls[1]![1] as RequestInit).keepalive,
    ).toBeUndefined();

    // Once the first request settles, its budget is released for subsequent keepalive writes.
    resolvers[0]!();
    await p1;

    const p3 = runtime.writeFile("c.ds", { text: chunk }, "v1", {
      keepalive: true,
    });
    expect((mockFetch.mock.calls[2]![1] as RequestInit).keepalive).toBe(true);

    resolvers[1]!();
    resolvers[2]!();
    await Promise.all([p2, p3]);
  });
});

describe("ServerRuntime — WS /api/ws streaming runs & workspace sync (M4-09)", () => {
  it("streams text and binary Arrow IPC frames and supports cancel before & after open", () => {
    const sockets: FakeWebSocket[] = [];
    const runtime = new ServerRuntime({
      baseUrl: "http://127.0.0.1:7777",
      fetch: vi.fn<typeof fetch>(),
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    const events1: RunEvent[] = [];
    const handle1 = runtime.run(
      {
        path: "sales.dsnb",
        cells: [{ kind: "datascript", text: "from 'orders.csv'" }],
        targetCellIndex: 0,
        mode: "cell",
      },
      (ev) => events1.push(ev),
    );
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.url).toBe(
      `ws://127.0.0.1:7777/api/ws?clientId=${encodeURIComponent(runtime.clientId)}`,
    );
    expect(sockets[0]!.binaryType).toBe("arraybuffer");
    expect(sockets[0]!.sent).toHaveLength(0);

    // Queue a second run and cancel it BEFORE socket opens -> cancelled locally, never sent.
    const events2: RunEvent[] = [];
    const handle2 = runtime.run(
      {
        cells: [{ kind: "datascript", text: "from 'orders.csv'" }],
        targetCellIndex: 0,
        mode: "cell",
      },
      (ev) => events2.push(ev),
    );
    handle2.cancel();
    expect(events2).toEqual([{ type: "cancelled", runId: handle2.runId }]);

    // Socket opens -> only run 1 is flushed.
    sockets[0]!.open();
    expect(sockets[0]!.sent).toHaveLength(1);
    expect(JSON.parse(sockets[0]!.sent[0]!)).toMatchObject({
      type: "run",
      runId: handle1.runId,
      path: "sales.dsnb",
      mode: "cell",
    });

    // Receive started -> resultStarted -> binary batch -> resultDone -> done.
    sockets[0]!.receiveText({
      type: "started",
      runId: handle1.runId,
      nowMicros: 123456,
      rowLimit: 10000,
    });
    sockets[0]!.receiveText({
      type: "resultStarted",
      runId: handle1.runId,
      statementIndex: 0,
      sourceCount: 1,
      columns: [{ name: "a", type: "long" }],
    });
    const ipcPayload = Uint8Array.from([1, 2, 3, 4]);
    sockets[0]!.receiveBinary(
      encodeTestBatchFrame(
        {
          type: "batch",
          runId: handle1.runId,
          statementIndex: 0,
          batchIndex: 0,
          rows: 2,
        },
        ipcPayload,
      ),
    );
    sockets[0]!.receiveText({
      type: "resultDone",
      runId: handle1.runId,
      statementIndex: 0,
      rows: 2,
      truncated: false,
      durationMs: 7,
      diagnostics: [],
    });
    sockets[0]!.receiveText({
      type: "done",
      runId: handle1.runId,
      ok: true,
      durationMs: 9,
      resultCount: 1,
      bindingsCount: 0,
      version: 1,
      diagnostics: [],
    });

    expect(events1.map((e) => e.type)).toEqual([
      "started",
      "resultStarted",
      "batch",
      "resultDone",
      "done",
    ]);
    const batchEv = events1[2]!;
    expect(batchEv.type === "batch" && Array.from(batchEv.payload)).toEqual([
      1, 2, 3, 4,
    ]);

    // With no workspace listeners, the idle socket closed when run 1 finished.
    expect(sockets[0]!.closed).toBe(true);

    // Active run cancelled after open sends `{ type: "cancel", runId }`.
    const events3: RunEvent[] = [];
    const handle3 = runtime.run(
      {
        cells: [{ kind: "datascript", text: "from 'orders.csv'" }],
        targetCellIndex: 0,
        mode: "cell",
      },
      (ev) => events3.push(ev),
    );
    expect(sockets).toHaveLength(2);
    sockets[1]!.open();
    handle3.cancel();
    expect(JSON.parse(sockets[1]!.sent.at(-1)!)).toEqual({
      type: "cancel",
      runId: handle3.runId,
    });
    sockets[1]!.receiveText({ type: "cancelled", runId: handle3.runId });
    expect(events3).toEqual([{ type: "cancelled", runId: handle3.runId }]);

    runtime.dispose();
  });

  it("delivers workspaceChanged events and emits rescan on reconnect", () => {
    vi.useFakeTimers();
    try {
      const sockets: FakeWebSocket[] = [];
      const runtime = new ServerRuntime({
        baseUrl: "http://127.0.0.1:7777",
        fetch: vi.fn<typeof fetch>(),
        wsReconnectDelayMs: 100,
        createWebSocket: (url) => {
          const ws = new FakeWebSocket(url);
          sockets.push(ws);
          return ws;
        },
      });

      const wsEvents: WorkspaceEvent[] = [];
      const unsub = runtime.subscribeWorkspace((ev) => wsEvents.push(ev));
      expect(sockets).toHaveLength(1);
      sockets[0]!.open();

      sockets[0]!.receiveText({
        type: "workspaceChanged",
        changes: [{ path: "new.csv", kind: "created" }],
      });
      expect(wsEvents).toEqual([
        {
          type: "workspaceChanged",
          changes: [{ path: "new.csv", kind: "created" }],
        },
      ]);

      // Drop connection -> reconnects after 100ms -> emits rescan: true on open.
      sockets[0]!.drop();
      vi.advanceTimersByTime(100);
      expect(sockets).toHaveLength(2);
      sockets[1]!.open();
      expect(wsEvents.at(-1)).toEqual({
        type: "workspaceChanged",
        changes: [],
        rescan: true,
      });

      unsub();
      expect(sockets[1]!.closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects malformed binary batch frames in decodeWsBatchFrame", () => {
    expect(() => decodeWsBatchFrame(new ArrayBuffer(2))).toThrow(
      /Malformed WS binary frame/,
    );
  });

  it("defers transport error events asynchronously when ws.send throws during run()", async () => {
    const sockets: FakeWebSocket[] = [];
    const runtime = new ServerRuntime({
      baseUrl: "http://127.0.0.1:7777",
      fetch: vi.fn<typeof fetch>(),
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        ws.send = () => {
          throw new Error("socket write failed");
        };
        sockets.push(ws);
        return ws;
      },
    });

    // Open socket first via workspace subscription so run() attempts ws.send synchronously.
    const unsub = runtime.subscribeWorkspace(() => {});
    sockets[0]!.open();

    const events: RunEvent[] = [];
    let handleAssigned = false;
    const handle = runtime.run(
      {
        cells: [{ kind: "datascript", text: "from 'orders.csv'" }],
        targetCellIndex: 0,
        mode: "cell",
      },
      (ev) => {
        expect(handleAssigned).toBe(true);
        events.push(ev);
      },
    );
    handleAssigned = true;

    // Not fired synchronously before run() returned.
    expect(events).toHaveLength(0);

    // Delivered asynchronously on microtask with the returned runId.
    await Promise.resolve();
    expect(events).toEqual([
      {
        type: "error",
        runId: handle.runId,
        error: "socket write failed",
      },
    ]);

    unsub();
    runtime.dispose();
  });

  it("terminates runs owned by a CLOSING socket when a replacement socket is opened", () => {
    const sockets: FakeWebSocket[] = [];
    const runtime = new ServerRuntime({
      baseUrl: "http://127.0.0.1:7777",
      fetch: vi.fn<typeof fetch>(),
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    // Run 1 starts on socket 0.
    const events1: RunEvent[] = [];
    const handle1 = runtime.run(
      {
        cells: [{ kind: "datascript", text: "from 'orders.csv'" }],
        targetCellIndex: 0,
        mode: "cell",
      },
      (ev) => events1.push(ev),
    );
    sockets[0]!.open();
    expect(sockets[0]!.sent).toHaveLength(1);

    // Server initiates close handshake (readyState = CLOSING = 2) before `onclose` fires.
    sockets[0]!.readyState = 2;

    // Starting run 2 opens a replacement socket (sockets[1]).
    const events2: RunEvent[] = [];
    const handle2 = runtime.run(
      {
        cells: [{ kind: "datascript", text: "from 'customers.csv'" }],
        targetCellIndex: 0,
        mode: "cell",
      },
      (ev) => events2.push(ev),
    );
    expect(sockets).toHaveLength(2);

    // When the old socket finishes closing, run 1 MUST receive an error (never hang),
    // while run 2 stays healthy on the replacement socket.
    sockets[0]!.drop();
    expect(events1).toEqual([
      {
        type: "error",
        runId: handle1.runId,
        error: expect.stringContaining("closed"),
      },
    ]);
    expect(events2).toEqual([]);

    sockets[1]!.open();
    expect(sockets[1]!.sent).toHaveLength(1);
    sockets[1]!.receiveText({
      type: "done",
      runId: handle2.runId,
      ok: true,
      durationMs: 2,
      resultCount: 0,
      bindingsCount: 0,
      version: 1,
      diagnostics: [],
    });
    expect(events2).toHaveLength(1);
    expect(events2[0]!.type).toBe("done");

    runtime.dispose();
  });

  it("closes the WebSocket once the last active run ends after workspace sync unsubscribed", () => {
    const sockets: FakeWebSocket[] = [];
    const runtime = new ServerRuntime({
      baseUrl: "http://127.0.0.1:7777",
      fetch: vi.fn<typeof fetch>(),
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    const unsub = runtime.subscribeWorkspace(() => {});
    sockets[0]!.open();

    const events: RunEvent[] = [];
    const handle = runtime.run(
      {
        cells: [{ kind: "datascript", text: "from 'orders.csv'" }],
        targetCellIndex: 0,
        mode: "cell",
      },
      (ev) => events.push(ev),
    );

    // Unsubscribe while the run is active -> socket must stay open until the run finishes.
    unsub();
    expect(sockets[0]!.closed).toBe(false);

    // Once the last run ends with no workspace listeners left, the socket closes cleanly.
    sockets[0]!.receiveText({
      type: "done",
      runId: handle.runId,
      ok: true,
      durationMs: 1,
      resultCount: 0,
      bindingsCount: 0,
      version: 1,
      diagnostics: [],
    });
    expect(events).toHaveLength(1);
    expect(sockets[0]!.closed).toBe(true);
  });

  it("fails active runs on a socket when a malformed binary batch frame arrives", () => {
    const sockets: FakeWebSocket[] = [];
    const runtime = new ServerRuntime({
      baseUrl: "http://127.0.0.1:7777",
      fetch: vi.fn<typeof fetch>(),
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    const events: RunEvent[] = [];
    const handle = runtime.run(
      {
        cells: [{ kind: "datascript", text: "from 'orders.csv'" }],
        targetCellIndex: 0,
        mode: "cell",
      },
      (ev) => events.push(ev),
    );
    sockets[0]!.open();
    sockets[0]!.receiveText({
      type: "resultStarted",
      runId: handle.runId,
      statementIndex: 0,
      sourceCount: 1,
      columns: [{ name: "a", type: "long" }],
    });

    // Deliver a binary frame whose header_len (999) exceeds the buffer length.
    const malformed = new ArrayBuffer(8);
    new DataView(malformed).setUint32(0, 999, false);
    sockets[0]!.receiveBinary(malformed);

    // Later resultDone / done frames for the failed run must be ignored.
    sockets[0]!.receiveText({
      type: "resultDone",
      runId: handle.runId,
      statementIndex: 0,
      rows: 5,
      truncated: false,
      durationMs: 2,
      diagnostics: [],
    });
    sockets[0]!.receiveText({
      type: "done",
      runId: handle.runId,
      ok: true,
      durationMs: 3,
      resultCount: 1,
      bindingsCount: 0,
      version: 1,
      diagnostics: [],
    });

    expect(events).toEqual([
      {
        type: "resultStarted",
        runId: handle.runId,
        statementIndex: 0,
        sourceCount: 1,
        columns: [{ name: "a", type: "long" }],
      },
      {
        type: "error",
        runId: handle.runId,
        error: "Malformed result batch from ds ui",
      },
    ]);

    runtime.dispose();
  });

  it("createDir, renameFile, and deleteFile call /api/dir and /api/file and parse partialDelete errors (M4-16)", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse(
          {
            name: "reports",
            path: "reports",
            kind: "directory",
            isHidden: false,
          },
          201,
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse(
          {
            name: "revenue.dsnb",
            path: "reports/revenue.dsnb",
            kind: "notebook",
            sizeBytes: 42,
            isHidden: false,
            version: "v2",
          },
          200,
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse({ deleted: ["reports/revenue.dsnb"] }, 200),
      )
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error: "folder `work` was only partially deleted",
            partial: true,
            deleted: ["work/a.dsnb"],
            remaining: ["work", "work/new.csv"],
          },
          409,
        ),
      );

    const runtime = new ServerRuntime({
      baseUrl: "http://127.0.0.1:7777",
      fetch: fetchMock,
    });

    const dir = await runtime.createDir("reports");
    expect(dir).toMatchObject({ path: "reports", kind: "directory" });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("http://127.0.0.1:7777/api/dir");
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: "POST",
      body: JSON.stringify({ path: "reports" }),
    });

    const renamed = await runtime.renameFile(
      "notebooks/sales.dsnb",
      "reports/revenue.dsnb",
    );
    expect(renamed).toMatchObject({
      path: "reports/revenue.dsnb",
      version: "v2",
    });
    expect(fetchMock.mock.calls[1]?.[0]).toBe("http://127.0.0.1:7777/api/file");
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
      method: "PATCH",
      body: JSON.stringify({
        from: "notebooks/sales.dsnb",
        to: "reports/revenue.dsnb",
      }),
    });

    const deleted = await runtime.deleteFile("reports/revenue.dsnb");
    expect(deleted).toEqual({ deleted: ["reports/revenue.dsnb"] });
    expect(fetchMock.mock.calls[2]?.[0]).toBe(
      "http://127.0.0.1:7777/api/file?path=reports%2Frevenue.dsnb",
    );
    expect(fetchMock.mock.calls[2]?.[1]).toMatchObject({ method: "DELETE" });

    let caught: unknown;
    try {
      await runtime.deleteFile("work");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(RuntimeError);
    const rErr = caught as RuntimeError;
    expect(rErr.kind).toBe("conflict");
    expect(rErr.status).toBe(409);
    expect(rErr.partialDelete).toEqual({
      partial: true,
      deleted: ["work/a.dsnb"],
      remaining: ["work", "work/new.csv"],
    });
  });

  it("invokes subscribeWorkspace onOpen once on initial socket open without emitting rescan, and emits rescan on reconnect (M4-09 carry-over)", async () => {
    vi.useFakeTimers();
    try {
      const sockets: FakeWebSocket[] = [];
      const runtime = new ServerRuntime({
        baseUrl: "http://127.0.0.1:7777",
        fetch: vi.fn<typeof fetch>(),
        wsReconnectDelayMs: 50,
        createWebSocket: (url) => {
          const ws = new FakeWebSocket(url);
          sockets.push(ws);
          return ws;
        },
      });

      const events: WorkspaceEvent[] = [];
      const onOpen = vi.fn();
      const unsub = runtime.subscribeWorkspace((ev) => events.push(ev), {
        onOpen,
      });

      expect(onOpen).not.toHaveBeenCalled();
      sockets[0]!.open();
      expect(onOpen).toHaveBeenCalledTimes(1);
      expect(events).toEqual([]);

      // Late subscriber attaching to an already-open socket receives onOpen on microtask.
      const lateOnOpen = vi.fn();
      const unsubLate = runtime.subscribeWorkspace(() => {}, {
        onOpen: lateOnOpen,
      });
      await Promise.resolve();
      expect(lateOnOpen).toHaveBeenCalledTimes(1);
      unsubLate();

      // Drop and reconnect -> emits rescan: true without re-firing onOpen.
      sockets[0]!.drop();
      await vi.advanceTimersByTimeAsync(50);
      expect(sockets).toHaveLength(2);
      sockets[1]!.open();
      expect(onOpen).toHaveBeenCalledTimes(1);
      expect(events).toEqual([
        { type: "workspaceChanged", changes: [], rescan: true },
      ]);

      unsub();
      runtime.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends a consistent per-instance clientId on WS /api/ws and mutating file/dir HTTP requests (M4-35)", async () => {
    const sockets: FakeWebSocket[] = [];
    const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (init?.method === "POST" && url.endsWith("/api/dir")) {
        return jsonResponse(
          { name: "sub", path: "sub", kind: "directory", isHidden: false },
          201,
        );
      }
      if (init?.method === "POST" && url.endsWith("/api/file")) {
        return jsonResponse(
          {
            name: "a.dsnb",
            path: "sub/a.dsnb",
            kind: "notebook",
            sizeBytes: 10,
            isHidden: false,
            version: "v1",
          },
          201,
        );
      }
      if (init?.method === "PUT") {
        return jsonResponse({ version: "v2" });
      }
      if (init?.method === "PATCH") {
        return jsonResponse({
          name: "b.dsnb",
          path: "sub/b.dsnb",
          kind: "notebook",
          sizeBytes: 10,
          isHidden: false,
          version: "v2",
        });
      }
      if (init?.method === "DELETE") {
        return jsonResponse({ deleted: ["sub/b.dsnb"] });
      }
      return jsonResponse({ dir: "", entries: [] });
    });

    const runtime = new ServerRuntime({
      baseUrl: "http://127.0.0.1:7777",
      clientId: "win-test-42",
      fetch: mockFetch,
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    const unsub = runtime.subscribeWorkspace(() => {});
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.url).toBe("ws://127.0.0.1:7777/api/ws?clientId=win-test-42");

    await runtime.createDir("sub");
    await runtime.createFile("sub/a.dsnb", { cells: [] });
    await runtime.writeFile("sub/a.dsnb", { cells: [] }, "v1");
    await runtime.renameFile("sub/a.dsnb", "sub/b.dsnb");
    await runtime.deleteFile("sub/b.dsnb");
    await runtime.listFiles();

    // All 5 mutating file/dir requests carry `X-DataScript-Client-Id: win-test-42`; GET /api/files does not.
    for (let i = 0; i < 5; i += 1) {
      const headers = mockFetch.mock.calls[i]![1]?.headers as Record<
        string,
        string
      >;
      expect(headers[CLIENT_ID_HEADER]).toBe("win-test-42");
    }
    const listHeaders = mockFetch.mock.calls[5]![1]?.headers as Record<
      string,
      string
    >;
    expect(listHeaders[CLIENT_ID_HEADER]).toBeUndefined();

    unsub();
    runtime.dispose();
  });

  it("decodes Uint8Array (non-zero byteOffset) and Blob binary WS batch frames (M4-40)", async () => {
    const sockets: FakeWebSocket[] = [];
    const runtime = new ServerRuntime({
      baseUrl: "http://127.0.0.1:7777",
      fetch: vi.fn<typeof fetch>(),
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    const events: RunEvent[] = [];
    const handle = runtime.run(
      {
        cells: [{ kind: "datascript", text: "from 'orders.csv'" }],
        targetCellIndex: 0,
        mode: "cell",
      },
      (ev) => events.push(ev),
    );
    sockets[0]!.open();

    // 1. Uint8Array view with non-zero byteOffset inside a larger padded ArrayBuffer.
    const frame1 = encodeTestBatchFrame(
      {
        type: "batch",
        runId: handle.runId,
        statementIndex: 0,
        batchIndex: 0,
        rows: 1,
      },
      Uint8Array.from([10, 20, 30]),
    );
    const padded = new Uint8Array(frame1.byteLength + 16);
    padded.set(new Uint8Array(frame1), 7);
    const slicedView = padded.subarray(7, 7 + frame1.byteLength);
    sockets[0]!.onmessage?.({ data: slicedView });

    expect(events).toHaveLength(1);
    expect(events[0]!.type === "batch" && Array.from(events[0]!.payload)).toEqual([
      10, 20, 30,
    ]);

    // 2. Blob binary frame decoded asynchronously via blob.arrayBuffer().
    const frame2 = encodeTestBatchFrame(
      {
        type: "batch",
        runId: handle.runId,
        statementIndex: 0,
        batchIndex: 1,
        rows: 2,
      },
      Uint8Array.from([40, 50, 60, 70]),
    );
    sockets[0]!.onmessage?.({ data: new Blob([frame2]) });

    await vi.waitFor(() => {
      expect(events).toHaveLength(2);
    });
    expect(events[1]!.type === "batch" && Array.from(events[1]!.payload)).toEqual([
      40, 50, 60, 70,
    ]);

    runtime.dispose();
  });

  it("prunes expired pending export listeners after TTL elapses (M4-40)", async () => {
    vi.useFakeTimers();
    try {
      const sockets: FakeWebSocket[] = [];
      let exportSeq = 0;
      const mockFetch = vi.fn<typeof fetch>(async () => {
        exportSeq += 1;
        return jsonResponse({
          exportId: `exp-${exportSeq}`,
          url: `/api/export/ticket_${exportSeq}`,
          filename: `out_${exportSeq}.csv`,
        });
      });

      const runtime = new ServerRuntime({
        baseUrl: "http://127.0.0.1:7777",
        fetch: mockFetch,
        triggerDownload: vi.fn(),
        createWebSocket: (url) => {
          const ws = new FakeWebSocket(url);
          sockets.push(ws);
          return ws;
        },
      });

      const unsub = runtime.subscribeWorkspace(() => {});
      sockets[0]!.open();

      const onFailedExpired = vi.fn();
      await runtime.exportResult(
        {
          cells: [{ kind: "datascript", text: "from 'orders.csv'" }],
          targetCellIndex: 0,
          statementIndex: 0,
          format: "csv",
        },
        { onFailed: onFailedExpired },
      );

      // Advance past the 30-minute listener TTL so `exp-1` expires.
      vi.advanceTimersByTime(30 * 60 * 1_000 + 1);

      sockets[0]!.receiveText({
        type: "exportFailed",
        exportId: "exp-1",
        cellIndex: 0,
        statementIndex: 0,
        format: "csv",
        diagnostic: {
          code: "DS4002",
          severity: "error",
          message: "too late",
          cellIndex: 0,
          primary: null,
          secondary: [],
          help: [],
          notes: [],
        },
      });
      expect(onFailedExpired).not.toHaveBeenCalled();

      // A fresh export listener within TTL still receives exportFailed.
      const onFailedFresh = vi.fn();
      await runtime.exportResult(
        {
          cells: [{ kind: "datascript", text: "from 'orders.csv'" }],
          targetCellIndex: 0,
          statementIndex: 0,
          format: "csv",
        },
        { onFailed: onFailedFresh },
      );
      vi.advanceTimersByTime(5 * 60 * 1_000);
      sockets[0]!.receiveText({
        type: "exportFailed",
        exportId: "exp-2",
        cellIndex: 0,
        statementIndex: 0,
        format: "csv",
        diagnostic: {
          code: "DS4002",
          severity: "error",
          message: "mid-stream error",
          cellIndex: 0,
          primary: null,
          secondary: [],
          help: [],
          notes: [],
        },
      });
      expect(onFailedFresh).toHaveBeenCalledTimes(1);

      unsub();
      runtime.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("dispose() terminates active runs and rejects subsequent run() and exportResult() calls (M4-40)", async () => {
    const sockets: FakeWebSocket[] = [];
    const mockFetch = vi.fn<typeof fetch>();
    const runtime = new ServerRuntime({
      baseUrl: "http://127.0.0.1:7777",
      fetch: mockFetch,
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    const activeEvents: RunEvent[] = [];
    const activeHandle = runtime.run(
      {
        cells: [{ kind: "datascript", text: "from 'orders.csv'" }],
        targetCellIndex: 0,
        mode: "cell",
      },
      (ev) => activeEvents.push(ev),
    );
    const cancellingEvents: RunEvent[] = [];
    const cancellingHandle = runtime.run(
      {
        cells: [{ kind: "datascript", text: "from 'customers.csv'" }],
        targetCellIndex: 0,
        mode: "cell",
      },
      (ev) => cancellingEvents.push(ev),
    );
    sockets[0]!.open();
    cancellingHandle.cancel();

    // Disposing terminates both active runs and closes the socket.
    runtime.dispose();
    expect(sockets[0]!.closed).toBe(true);
    expect(activeEvents).toEqual([
      {
        type: "error",
        runId: activeHandle.runId,
        error: "Runtime disposed",
      },
    ]);
    expect(cancellingEvents).toEqual([
      { type: "cancelled", runId: cancellingHandle.runId },
    ]);

    // Subsequent run() delivers `{ type: "error", error: "Runtime has been disposed" }` via onEvent.
    const postDisposeEvents: RunEvent[] = [];
    const postHandle = runtime.run(
      {
        cells: [{ kind: "datascript", text: "from 'orders.csv'" }],
        targetCellIndex: 0,
        mode: "cell",
      },
      (ev) => postDisposeEvents.push(ev),
    );
    await Promise.resolve();
    expect(postDisposeEvents).toEqual([
      {
        type: "error",
        runId: postHandle.runId,
        error: "Runtime has been disposed",
      },
    ]);
    expect(sockets).toHaveLength(1);

    // Subsequent exportResult() rejects with RuntimeError("disposed", ...).
    let caught: unknown;
    try {
      await runtime.exportResult({
        cells: [{ kind: "datascript", text: "from 'orders.csv'" }],
        targetCellIndex: 0,
        statementIndex: 0,
        format: "csv",
      });
    } catch (err) {
      caught = err;
    }
    expect(isRuntimeError(caught)).toBe(true);
    expect((caught as RuntimeError).kind).toBe("disposed");
    expect((caught as RuntimeError).message).toBe("Runtime has been disposed");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("skips PUT /api/output-cache when encoded frame exceeds MAX_CACHE_ENTRY_BYTES (>8 MiB) (M4-40)", async () => {
    const mockFetch = vi.fn<typeof fetch>();
    const runtime = new ServerRuntime({
      baseUrl: "http://127.0.0.1:7777",
      fetch: mockFetch,
    });

    const oversizedBatch = new Uint8Array(MAX_CACHE_ENTRY_BYTES + 1);
    await runtime.putCachedOutput({
      path: "notebooks/big.dsnb",
      fingerprintHash: sha256Hex("big-cell"),
      cellIndex: 0,
      cachedAtMs: Date.now(),
      mode: "cell",
      nowMicros: 0,
      rowLimit: 10_000,
      durationMs: 10,
      bindingsCount: 0,
      diagnostics: [],
      results: [
        {
          statementIndex: 0,
          sourceCount: 1,
          columns: [{ name: "x", type: "string" }],
          rows: 1,
          truncated: false,
          durationMs: 10,
          diagnostics: [],
          batches: [oversizedBatch],
        },
      ],
    });

    expect(mockFetch).not.toHaveBeenCalled();
  });
});
