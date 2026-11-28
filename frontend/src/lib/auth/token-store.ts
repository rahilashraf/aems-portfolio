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

export const tokenStore = {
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
  clear(): void {
    current = null;
  },
};
