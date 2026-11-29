import { describe, expect, it, vi } from "vitest";
import {
  RuntimeError,
  ServerRuntime,
  isRuntimeError,
  type CheckResponse,
  type FileDocument,
  type FileEntry,
  type JsonReport,
  type SchemaResponse,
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

describe("ServerRuntime — unimplemented future methods", () => {
  it("throws clear 'not implemented yet' errors for run, complete, hover, signatureHelp, and exportResult", async () => {
    const runtime = new ServerRuntime({
      fetch: vi.fn<typeof fetch>(),
    });

    expect(() =>
      runtime.run(
        {
          cells: [{ kind: "datascript", text: "print 1" }],
          targetCellIndex: 0,
          mode: "cell",
        },
        () => {},
      ),
    ).toThrowError(RuntimeError);

    try {
      runtime.run(
        {
          cells: [{ kind: "datascript", text: "print 1" }],
          targetCellIndex: 0,
          mode: "cell",
        },
        () => {},
      );
    } catch (err) {
      expect(isRuntimeError(err)).toBe(true);
      expect((err as RuntimeError).kind).toBe("not_implemented");
      expect((err as RuntimeError).message).toContain("not implemented yet");
    }

    const ideReq = {
      cells: [{ kind: "datascript" as const, text: "print 1" }],
      targetCellIndex: 0,
      offset: 5,
    };

    for (const pending of [
      runtime.complete(ideReq),
      runtime.hover(ideReq),
      runtime.signatureHelp(ideReq),
      runtime.exportResult({
        cells: [{ kind: "datascript", text: "print 1" }],
        targetCellIndex: 0,
        statementIndex: 0,
        format: "csv",
      }),
    ]) {
      await expect(pending).rejects.toMatchObject({
        kind: "not_implemented",
        message: expect.stringContaining("not implemented yet"),
      });
    }
  });
});
