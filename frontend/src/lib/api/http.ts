import { type z } from "zod";

import { ApiContractError, NetworkError, SessionEndedError, apiErrorFromResponse } from "./errors";

/**
 * Centralised API client (ADR-0020 part 2).
 *
 * - Same-origin relative URLs under `/api/v1/` (the Next.js proxy forwards them to Django).
 * - JSON only; every success body is validated with the endpoint's Zod schema.
 * - Authenticated calls take the access token from the in-memory session (never from storage).
 *   On a 401 the session refreshes once and the call is retried once; a second 401 ends the
 *   session.
 * - If the session ends (or a new one starts) while an authenticated call is in flight, its
 *   result is discarded with SessionEndedError, so nothing from the old session is returned,
 *   cached or retried (FE1B-001).
 * - Errors are `ApiError` (Problem Details), `ApiContractError` or `NetworkError`.
 * - Cancellation: an `AbortSignal` is passed through (TanStack Query supplies one per query).
 */

export interface AuthBridge {
  /** Current session generation; a request whose generation ends mid-flight is discarded. */
  epoch(): number;
  /** Current access token, or null when there is none. */
  accessToken(): string | null;
  /** Refresh the session (single-flight); resolves to the new token, or null when it ended. */
  refresh(): Promise<string | null>;
  /** The API rejected a freshly refreshed token: end the session. */
  sessionRejected(): void;
}

let bridge: AuthBridge | null = null;

/** Called by the session provider; the client never stores tokens itself. */
export function setAuthBridge(next: AuthBridge | null): void {
  bridge = next;
}

export interface RequestOptions<T extends z.ZodType> {
  schema: T;
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  signal?: AbortSignal;
  /** Default true: send the bearer token and apply the refresh-and-retry rule. */
  authenticated?: boolean;
  /**
   * Send exactly this access token, without the session's token or the refresh-and-retry rule
   * (the session verifies a freshly rotated token before adopting it). Never stored.
   */
  bearer?: string;
}

const API_BASE = "/api/v1";

function apiPath(path: string): string {
  if (!path.startsWith("/") || path.includes("..") || path.includes("://")) {
    throw new Error(`Invalid API path: ${path}`);
  }
  return `${API_BASE}${path}`;
}

async function send(path: string, options: RequestOptions<z.ZodType>, token: string | null) {
  const url = apiPath(path);
  const headers: Record<string, string> = { Accept: "application/json" };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  try {
    return await fetch(url, {
      method: options.method ?? "GET",
      headers,
      credentials: "same-origin",
      cache: "no-store",
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    if (options.signal?.aborted) throw error; // cancellation is not a network failure
    throw new NetworkError("The API could not be reached.", { cause: error });
  }
}

async function parse<T extends z.ZodType>(
  path: string,
  response: Response,
  schema: T,
): Promise<z.infer<T>> {
  const requestId = response.headers.get("x-request-id");
  const body: unknown =
    response.status === 204 ? null : await response.json().catch(() => undefined);
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new ApiContractError(path, requestId);
  return parsed.data;
}

export async function apiRequest<T extends z.ZodType>(
  path: string,
  options: RequestOptions<T>,
): Promise<z.infer<T>> {
  const authenticated = options.authenticated ?? true;
  if (!authenticated || options.bearer) {
    const response = await send(path, options, options.bearer ?? null);
    if (!response.ok) throw await apiErrorFromResponse(response);
    return parse(path, response, options.schema);
  }
  if (!bridge) throw new Error("No session: apiRequest needs the SessionProvider.");
  const auth = bridge;
  const epoch = auth.epoch();
  const current = () => {
    if (auth.epoch() !== epoch) throw new SessionEndedError();
  };

  let token = auth.accessToken() ?? (await auth.refresh());
  current();
  if (!token) throw await apiErrorFromResponse(unauthenticated());

  let response = await send(path, options, token);
  current();
  if (response.status === 401) {
    token = await auth.refresh();
    current();
    if (!token) throw await apiErrorFromResponse(response);
    response = await send(path, options, token);
    current();
    if (response.status === 401) auth.sessionRejected();
  }
  if (!response.ok) throw await apiErrorFromResponse(response);
  const data = await parse(path, response, options.schema);
  current();
  return data;
}

function unauthenticated(): Response {
  return new Response(
    JSON.stringify({
      type: "about:blank",
      title: "Unauthorized",
      status: 401,
      detail: "Authentication credentials were not provided.",
      code: "not_authenticated",
      request_id: null,
    }),
    { status: 401, headers: { "content-type": "application/problem+json" } },
  );
}
