/**
 * Post-authentication redirects (R1b). The `next` parameter is attacker-controllable, so only a
 * same-origin application path is ever followed: no scheme, host, protocol-relative (`//`) or
 * backslash form, no control characters, nothing under `/api/` and none of the authentication
 * pages themselves. Anything else falls back to "/".
 *
 * The input is checked before AND after URL normalisation. Dot segments are refused outright
 * (also percent-encoded, e.g. `%2e`): normalisation turns `/.//evil.test` or `/..//evil.test` into
 * the protocol-relative `//evil.test`, which a browser resolves to another origin. Application
 * links never contain dot segments or empty segments, so refusing them costs nothing.
 */
export const DEFAULT_NEXT_PATH = "/";
export const NEXT_PARAM = "next";

const AUTH_PAGES = ["/sign-in", "/signed-out", "/forgot-password", "/reset-password"];
const MAX_NEXT_LENGTH = 2048;
const ORIGIN = "https://aems.invalid";

/** `.`, `..` or any percent-encoded spelling of them (`%2e`, `.%2E`, `%2e%2e`, …). */
const DOT_SEGMENT = /^(?:\.|%2e){1,2}$/i;

/** Encoded backslash, NUL or other control characters, which some layers decode. */
const ENCODED_UNSAFE = /%(?:5c|[01][0-9a-f]|7f)/i;

function hasUnsafePath(value: string): boolean {
  const path = value.split(/[?#]/, 1)[0] ?? "";
  // The first segment is the empty string before the leading "/"; any other empty segment is a
  // doubled slash ("//"), which is a host form once it reaches the start of the path. An encoded
  // slash is refused too, as some layers decode it into one.
  const segments = path.split("/").slice(1);
  return segments.some(
    (segment, index) =>
      DOT_SEGMENT.test(segment) ||
      /%2f/i.test(segment) ||
      (segment === "" && index < segments.length - 1),
  );
}

function isSameOriginPath(path: string): boolean {
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\")) return false;
  try {
    return new URL(path, ORIGIN).origin === ORIGIN;
  } catch {
    return false;
  }
}

export function safeNextPath(raw: string | string[] | null | undefined): string {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value || value.length > MAX_NEXT_LENGTH) return DEFAULT_NEXT_PATH;
  // 1. The raw input: a rooted path, no host forms, no control characters, no dot segments.
  if (!isSameOriginPath(value)) return DEFAULT_NEXT_PATH;
  if (/[\u0000-\u001f\u007f]/.test(value)) return DEFAULT_NEXT_PATH;
  if (ENCODED_UNSAFE.test(value) || hasUnsafePath(value)) return DEFAULT_NEXT_PATH;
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
  const result = `${path}${url.search}`;
  // 2. The normalised output, exactly as it will be navigated to.
  return isSameOriginPath(result) && !hasUnsafePath(result) ? result : DEFAULT_NEXT_PATH;
}

/**
 * The destination to navigate to after sign-in, checked once more against the live origin at the
 * point of use: anything that would leave this origin becomes "/".
 */
export function sameOriginDestination(next: string, origin: string): string {
  const safe = safeNextPath(next);
  try {
    return new URL(safe, origin).origin === origin ? safe : DEFAULT_NEXT_PATH;
  } catch {
    return DEFAULT_NEXT_PATH;
  }
}

/** `base?next=<path>`, or just `base` when the destination is the default. */
export function withNext(base: string, next: string): string {
  const safe = safeNextPath(next);
  if (safe === DEFAULT_NEXT_PATH) return base;
  return `${base}?${new URLSearchParams({ [NEXT_PARAM]: safe })}`;
}
