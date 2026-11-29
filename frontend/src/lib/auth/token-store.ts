/**
 * The access token lives only in this module's memory (ADR-0020 part 2): never in Web Storage,
 * cookies, URLs or logs. A reload starts empty and the session is restored from the HttpOnly
 * refresh cookie. Each tab holds its own token.
 */
export interface AccessToken {
  value: string;
  /** Epoch milliseconds at which the API stops accepting the token. */
  expiresAt: number;
  /** Epoch milliseconds from which the session renews it (see RENEW_BEFORE_EXPIRY_MS). */
  renewAt: number;
}

/** Renew this long before expiry, or at half-life for tokens shorter than twice this margin. */
export const RENEW_BEFORE_EXPIRY_MS = 60_000;

let current: AccessToken | null = null;

/**
 * Session generation for this tab (FE1B-001). Every authentication operation records the epoch it
 * started in and discards its result if the epoch has moved on: the session ended, or a new one
 * started, while it was in flight. Results are applied synchronously right after that check.
 */
let epoch = 0;

export const tokenStore = {
  epoch(): number {
    return epoch;
  },
  /** End the current session generation: drop the token and make every pending result stale. */
  invalidate(): number {
    current = null;
    epoch += 1;
    return epoch;
  },
  get(): AccessToken | null {
    return current;
  },
  set(value: string, expiresInSeconds: number, now: number = Date.now()): AccessToken {
    const lifetime = expiresInSeconds * 1000;
    current = {
      value,
      expiresAt: now + lifetime,
      renewAt: now + lifetime - Math.min(RENEW_BEFORE_EXPIRY_MS, lifetime / 2),
    };
    return current;
  },
  /** Forget the token only (page hide); pending work of this generation stays valid. */
  clear(): void {
    current = null;
  },
};
