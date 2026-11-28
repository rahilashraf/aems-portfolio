import { problemDetailsSchema } from "./schemas";

export interface FieldError {
  detail: string;
  code: string;
  pointer?: string;
  parameter?: string;
}

/**
 * An API error response (RFC 9457 Problem Details). `code` is the stable identifier to branch on;
 * `detail` is safe to show. `requestId` correlates with server logs (shown as a reference only).
 */
export class ApiError extends Error {
  override readonly name = "ApiError";
  readonly status: number;
  readonly code: string;
  readonly title: string;
  readonly detail: string;
  readonly requestId: string | null;
  readonly fieldErrors: readonly FieldError[];
  /** Seconds from `Retry-After` on 429/503 responses, when present. */
  readonly retryAfter: number | null;

  constructor(init: {
    status: number;
    code: string;
    title: string;
    detail: string;
    requestId: string | null;
    fieldErrors?: readonly FieldError[];
    retryAfter?: number | null;
  }) {
    super(`${init.status} ${init.code}`);
    this.status = init.status;
    this.code = init.code;
    this.title = init.title;
    this.detail = init.detail;
    this.requestId = init.requestId;
    this.fieldErrors = init.fieldErrors ?? [];
    this.retryAfter = init.retryAfter ?? null;
  }
}

/** A successful response whose body does not match the expected schema (backend contract drift). */
export class ApiContractError extends Error {
  override readonly name = "ApiContractError";
  readonly path: string;
  readonly requestId: string | null;

  constructor(path: string, requestId: string | null) {
    super(`Unexpected response from ${path}`);
    this.path = path;
    this.requestId = requestId;
  }
}

/**
 * The session ended (or a new one started) while the request was in flight. Its result belongs to
 * the old session and is discarded (FE1B-001).
 */
export class SessionEndedError extends Error {
  override readonly name = "SessionEndedError";

  constructor() {
    super("The session ended while the request was in flight.");
  }
}

/** The API could not be reached (offline, DNS, connection reset). */
export class NetworkError extends Error {
  override readonly name = "NetworkError";
}

function retryAfterSeconds(response: Response): number | null {
  const value = response.headers.get("retry-after");
  if (!value) return null;
  if (/^\d+$/.test(value)) return Number(value);
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, Math.ceil((date - Date.now()) / 1000));
}

/** Build an ApiError from any error response; non-Problem bodies get a generic, safe error. */
export async function apiErrorFromResponse(response: Response): Promise<ApiError> {
  const requestIdHeader = response.headers.get("x-request-id");
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  const parsed = problemDetailsSchema.safeParse(body);
  if (parsed.success) {
    const problem = parsed.data;
    return new ApiError({
      status: response.status,
      code: problem.code,
      title: problem.title,
      detail: problem.detail,
      requestId: problem.request_id ?? requestIdHeader,
      fieldErrors: (problem.errors ?? []).map((error) => ({
        detail: error.detail,
        code: error.code,
        ...(error.pointer !== undefined ? { pointer: error.pointer } : {}),
        ...(error.parameter !== undefined ? { parameter: error.parameter } : {}),
      })),
      retryAfter: retryAfterSeconds(response),
    });
  }
  return new ApiError({
    status: response.status,
    code: "unexpected_response",
    title: response.statusText || "Error",
    detail: "The request could not be completed.",
    requestId: requestIdHeader,
    retryAfter: retryAfterSeconds(response),
  });
}

export function isApiError(error: unknown, status?: number): error is ApiError {
  return error instanceof ApiError && (status === undefined || error.status === status);
}

/** The reference to show users for a failed request, if any. */
export function errorReference(error: unknown): string | null {
  if (error instanceof ApiError || error instanceof ApiContractError) return error.requestId;
  return null;
}
