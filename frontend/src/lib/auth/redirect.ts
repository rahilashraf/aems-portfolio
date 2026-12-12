/**
 * Post-authentication redirects (R1b). The `next` parameter is attacker-controllable, so only a
 * same-origin application path is ever followed: no scheme, host, protocol-relative (`//`) or
 * backslash form, no control characters, nothing under `/api/` and none of the authentication
 * pages themselves. Anything else falls back to "/".
 */
export const DEFAULT_NEXT_PATH = "/";
export const NEXT_PARAM = "next";

const AUTH_PAGES = ["/sign-in", "/signed-out", "/forgot-password", "/reset-password"];
const MAX_NEXT_LENGTH = 2048;
const ORIGIN = "https://aems.invalid";

export function safeNextPath(raw: string | string[] | null | undefined): string {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value || value.length > MAX_NEXT_LENGTH) return DEFAULT_NEXT_PATH;
  // Must be a rooted path; "//host", "/\host" and any backslash are browser-specific host forms.
  if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\")) {
    return DEFAULT_NEXT_PATH;
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) return DEFAULT_NEXT_PATH;
  let url: URL;
  try {
    url = new URL(value, ORIGIN);
  } catch {
    return DEFAULT_NEXT_PATH;
  }
  if (url.origin !== ORIGIN) return DEFAULT_NEXT_PATH;
  const path = url.pathname;
  if (path === "/api" || path.startsWith("/api/")) return DEFAULT_NEXT_PATH;
  if (AUTH_PAGES.some((page) => path === page || path.startsWith(`${page}/`))) {
    return DEFAULT_NEXT_PATH;
  }
  return `${path}${url.search}`;
}

/** `base?next=<path>`, or just `base` when the destination is the default. */
export function withNext(base: string, next: string): string {
  const safe = safeNextPath(next);
  if (safe === DEFAULT_NEXT_PATH) return base;
  return `${base}?${new URLSearchParams({ [NEXT_PARAM]: safe })}`;
}
