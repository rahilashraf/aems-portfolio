import { csrfResponseSchema } from "./schemas";

export const CSRF_COOKIE = "csrftoken";
export const CSRF_HEADER = "X-CSRFToken";

/** The first-party `csrftoken` cookie (readable by design: double-submit, ADR-0004). */
export function readCsrfCookie(cookie: string = document.cookie): string | null {
  for (const part of cookie.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === CSRF_COOKIE) return decodeURIComponent(rest.join("=")) || null;
  }
  return null;
}

/**
 * The CSRF token for cookie-authenticated calls (refresh, and logout in FE-2). If the cookie is
 * missing, `GET /api/v1/auth/csrf/` sets it first.
 */
export async function ensureCsrfToken(signal?: AbortSignal): Promise<string | null> {
  const existing = readCsrfCookie();
  if (existing) return existing;
  const response = await fetch("/api/v1/auth/csrf/", {
    credentials: "same-origin",
    headers: { Accept: "application/json" },
    cache: "no-store",
    ...(signal ? { signal } : {}),
  });
  if (response.ok) csrfResponseSchema.safeParse(await response.json().catch(() => null));
  return readCsrfCookie();
}
