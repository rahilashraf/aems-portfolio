import { http, HttpResponse, type RequestHandler } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll } from "vitest";

/** One MSW server per test file; unhandled requests fail the test. */
export function setupApiServer(...defaults: RequestHandler[]) {
  const server = setupServer(...defaults);
  beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
  afterEach(() => server.resetHandlers());
  afterAll(() => server.close());
  return server;
}

/** An RFC 9457 response in the backend's shape. */
export function problem(
  status: number,
  code: string,
  init: {
    detail?: string;
    requestId?: string;
    headers?: Record<string, string>;
    errors?: unknown[];
  } = {},
) {
  const requestId = init.requestId ?? `req-${code}`;
  return HttpResponse.json(
    {
      type: "about:blank",
      title: String(status),
      status,
      detail: init.detail ?? `Problem ${code}`,
      code,
      request_id: requestId,
      ...(init.errors ? { errors: init.errors } : {}),
    },
    {
      status,
      headers: {
        "content-type": "application/problem+json",
        "x-request-id": requestId,
        ...init.headers,
      },
    },
  );
}

/** The refresh endpoint issuing a token (and counting calls). */
export function refreshHandler(tokens: string[] = ["access-1"], expiresIn = 600) {
  const calls = { count: 0, csrf: [] as (string | null)[] };
  const handler = http.post("/api/v1/auth/token/refresh/", ({ request }) => {
    calls.csrf.push(request.headers.get("x-csrftoken"));
    const token = tokens[Math.min(calls.count, tokens.length - 1)];
    calls.count += 1;
    if (!token) return problem(401, "authentication_failed");
    return HttpResponse.json({ access_token: token, token_type: "Bearer", expires_in: expiresIn });
  });
  return { handler, calls };
}

/** A masked token as `GET /auth/csrf/` returns it (Django `get_token()`: 64 alphanumerics). */
export function csrfToken(seed: string): string {
  return seed
    .replace(/[^A-Za-z0-9]/g, "")
    .padEnd(64, "0")
    .slice(0, 64);
}

/** `GET /auth/csrf/`: the browser stores the cookie; the body carries the masked token. */
export function csrfBootstrapResponse(token: string, cookie: string | null = "cookie-secret") {
  if (cookie) setCsrfCookie(cookie);
  return HttpResponse.json(
    { detail: "CSRF cookie set.", csrf_token: token },
    { headers: { "cache-control": "max-age=0, no-cache, no-store, must-revalidate, private" } },
  );
}

export function setCsrfCookie(value = "csrf-cookie-value") {
  document.cookie = `csrftoken=${value}; path=/`;
}
