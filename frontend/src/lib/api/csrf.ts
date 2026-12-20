import { csrfResponseSchema } from "./schemas";

export const CSRF_COOKIE = "csrftoken";
export const CSRF_HEADER = "X-CSRFToken";
/** Serialises CSRF bootstraps across this browser's tabs (see `ensureCsrfToken`). */
export const CSRF_LOCK = "aems-csrf";

/** The first-party `csrftoken` cookie (readable by design: double-submit, ADR-0004). */
export function readCsrfCookie(cookie: string = document.cookie): string | null {
  for (const part of cookie.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === CSRF_COOKIE) return decodeURIComponent(rest.join("=")) || null;
  }
  return null;
}

let pending: Promise<string | null> | null = null;

/**
 * The CSRF token for cookie-authenticated calls (refresh, logout). If the cookie is readable it
 * is used as before. Otherwise `GET /api/v1/auth/csrf/` sets it and returns a masked token for
 * the same secret, which is used directly: some browsers (WebKit) expose the new cookie to
 * `document.cookie` only after a delay, and reading it back at once sent no header at all.
 *
 * The token lives only in memory for the call that asked for it; the cookie stays the source of
 * truth on the server. Bootstraps are single-flight within a tab and serialised across tabs (Web
 * Lock "aems-csrf"): two first-visit bootstraps in flight at once would each create a different
 * secret, and the token of the one whose cookie lost would be refused. Under the lock, a later
 * bootstrap already carries the first one's cookie, so Django keeps that secret.
 */
export function ensureCsrfToken(): Promise<string | null> {
  const existing = readCsrfCookie();
  if (existing) return Promise.resolve(existing);
  pending ??= withCsrfLock(bootstrap).finally(() => {
    pending = null;
  });
  return pending;
}

async function bootstrap(): Promise<string | null> {
  // Another tab may have completed a bootstrap while this one waited for the lock.
  const existing = readCsrfCookie();
  if (existing) return existing;
  const response = await fetch("/api/v1/auth/csrf/", {
    credentials: "same-origin",
    headers: { Accept: "application/json" },
    cache: "no-store",
  });
  if (!response.ok) return null;
  const parsed = csrfResponseSchema.safeParse(await response.json().catch(() => null));
  return parsed.success ? parsed.data.csrf_token : null;
}

function withCsrfLock<T>(operation: () => Promise<T>): Promise<T> {
  if (typeof navigator === "undefined" || !("locks" in navigator) || !navigator.locks) {
    return operation();
  }
  return navigator.locks.request(CSRF_LOCK, operation);
}
