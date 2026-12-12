import type {
  CellDiagnostic,
  JsonReport,
  PartialDeleteDetails,
} from "./types.ts";

/**
 * Discriminated error categories produced by `Runtime` implementations so the UI can switch on
 * `err.kind` cleanly without inspecting raw HTTP status codes or transport exceptions.
 */
export type RuntimeErrorKind =
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "payload_too_large"
  | "precondition_required"
  | "bad_request"
  | "server_error"
  | "network"
  | "timeout"
  | "aborted"
  | "disposed"
  | "not_implemented";

export interface RuntimeErrorOptions {
  status?: number;
  diagnostics?: JsonReport;
  cellDiagnostics?: CellDiagnostic[];
  partialDelete?: PartialDeleteDetails;
  cause?: unknown;
}

/**
 * Typed error thrown by `Runtime` methods for HTTP errors, network/timeout failures, and
 * unimplemented capabilities.
 */
export class RuntimeError extends Error {
  readonly kind: RuntimeErrorKind;
  readonly status: number | undefined;
  readonly diagnostics: JsonReport | undefined;
  readonly cellDiagnostics: CellDiagnostic[] | undefined;
  readonly partialDelete: PartialDeleteDetails | undefined;

  constructor(
    kind: RuntimeErrorKind,
    message: string,
    options?: RuntimeErrorOptions,
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "RuntimeError";
    this.kind = kind;
    this.status = options?.status;
    this.diagnostics = options?.diagnostics;
    this.cellDiagnostics = options?.cellDiagnostics;
    this.partialDelete = options?.partialDelete;
  }
}

export function isRuntimeError(value: unknown): value is RuntimeError {
  return value instanceof RuntimeError;
}

/**
 * Maps an HTTP status code from `datascript-server` to a typed {@link RuntimeErrorKind}.
 */
export function statusToErrorKind(status: number): RuntimeErrorKind {
  switch (status) {
    case 401:
      return "unauthorized";
    case 403:
      return "forbidden";
    case 404:
      return "not_found";
    case 408:
      return "timeout";
    case 409:
      return "conflict";
    case 413:
      return "payload_too_large";
    case 428:
      return "precondition_required";
    default:
      if (status >= 400 && status < 500) {
        return "bad_request";
      }
      return "server_error";
  }
}

interface ApiErrorPayload {
  error: string;
}

function isApiErrorPayload(value: unknown): value is ApiErrorPayload {
  return (
    typeof value === "object" &&
    value !== null &&
    "error" in value &&
    typeof (value as Record<string, unknown>).error === "string"
  );
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

function extractPartialDeleteDetails(
  value: unknown,
): PartialDeleteDetails | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const obj = value as Record<string, unknown>;
  if (
    obj.partial === true &&
    isStringArray(obj.deleted) &&
    isStringArray(obj.remaining)
  ) {
    return {
      partial: true,
      deleted: obj.deleted,
      remaining: obj.remaining,
    };
  }
  return undefined;
}

interface CellDiagnosticsReport {
  version: number;
  diagnostics: CellDiagnostic[];
}

function isCellDiagnosticsReport(value: unknown): value is CellDiagnosticsReport {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  if (typeof obj.version !== "number" || !Array.isArray(obj.diagnostics)) {
    return false;
  }
  return (
    obj.diagnostics.length > 0 &&
    obj.diagnostics.every(
      (item) =>
        typeof item === "object" &&
        item !== null &&
        "cellIndex" in item &&
        !("file" in item),
    )
  );
}

function isJsonReport(value: unknown): value is JsonReport {
  return (
    typeof value === "object" &&
    value !== null &&
    "version" in value &&
    typeof (value as Record<string, unknown>).version === "number" &&
    "diagnostics" in value &&
    Array.isArray((value as Record<string, unknown>).diagnostics)
  );
}

function defaultStatusMessage(status: number, statusText: string): string {
  const trimmed = statusText.trim();
  return trimmed.length > 0
    ? `Request failed (HTTP ${status} ${trimmed})`
    : `Request failed (HTTP ${status})`;
}

/**
 * Converts a non-2xx HTTP {@link Response} into a typed {@link RuntimeError}, preserving the
 * server's `ApiError.error` message (or attached `JsonReport` diagnostics from `/api/schema`).
 */
export async function responseToRuntimeError(
  response: Response,
): Promise<RuntimeError> {
  const kind = statusToErrorKind(response.status);
  const fallback = defaultStatusMessage(response.status, response.statusText);

  let rawBody = "";
  try {
    rawBody = await response.text();
  } catch (cause) {
    return new RuntimeError(kind, fallback, { status: response.status, cause });
  }

  const trimmed = rawBody.trim();
  if (trimmed.length === 0) {
    return new RuntimeError(kind, fallback, { status: response.status });
  }

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isApiErrorPayload(parsed) && parsed.error.trim().length > 0) {
      const partialDelete = extractPartialDeleteDetails(parsed);
      return new RuntimeError(kind, parsed.error, {
        status: response.status,
        partialDelete,
      });
    }
    if (isCellDiagnosticsReport(parsed)) {
      const primaryDiag =
        parsed.diagnostics.find((d) => d.severity === "error") ??
        parsed.diagnostics[0];
      const firstMessage = primaryDiag?.message;
      const message =
        typeof firstMessage === "string" && firstMessage.trim().length > 0
          ? firstMessage
          : fallback;
      return new RuntimeError(kind, message, {
        status: response.status,
        cellDiagnostics: parsed.diagnostics,
      });
    }
    if (isJsonReport(parsed)) {
      const primaryDiag =
        parsed.diagnostics.find((d) => d.severity === "error") ??
        parsed.diagnostics[0];
      const firstMessage = primaryDiag?.message;
      const message =
        typeof firstMessage === "string" && firstMessage.trim().length > 0
          ? firstMessage
          : fallback;
      return new RuntimeError(kind, message, {
        status: response.status,
        diagnostics: parsed,
      });
    }
  } catch {
    // Not JSON; fall through to plain-text handling below.
  }

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.startsWith("text/plain") && trimmed.length <= 500) {
    return new RuntimeError(kind, trimmed, { status: response.status });
  }

  return new RuntimeError(kind, fallback, { status: response.status });
}
