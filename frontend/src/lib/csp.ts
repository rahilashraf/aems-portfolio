/**
 * Content Security Policy (ADR-0020 part 2), applied per request by `src/proxy.ts`.
 *
 * Scripts run only with this request's nonce ('strict-dynamic' lets those scripts load the
 * application chunks); nothing is fetched or framed cross-origin. Because XSS is what would
 * expose the in-memory access token, the policy is part of the session design.
 * `'unsafe-inline'` for styles is the approved trade-off: Radix and the sidebar set inline style
 * attributes; style injection cannot run script.
 */
export function contentSecurityPolicy(nonce: string, development = false): string {
  const directives: Record<string, string[]> = {
    "default-src": ["'self'"],
    "script-src": [
      "'self'",
      `'nonce-${nonce}'`,
      "'strict-dynamic'",
      ...(development ? ["'unsafe-eval'"] : []),
    ],
    "style-src": ["'self'", "'unsafe-inline'"],
    "img-src": ["'self'", "data:", "blob:"],
    "font-src": ["'self'"],
    "connect-src": ["'self'"],
    "frame-ancestors": ["'none'"],
    "base-uri": ["'self'"],
    "form-action": ["'self'"],
    "object-src": ["'none'"],
  };
  return Object.entries(directives)
    .map(([name, values]) => `${name} ${values.join(" ")}`)
    .join("; ");
}

/** 128 random bits, base64: a fresh nonce for every response. */
export function createNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes));
}
