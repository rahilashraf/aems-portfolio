import { type TokenResponse } from "@/lib/api/schemas";

/**
 * Serialises refresh-token rotations (ADR-0020 part 2).
 *
 * The backend rotates the refresh cookie on every refresh and treats the reuse of an already
 * rotated token as theft, revoking the whole session. Two concurrent refreshes from the same
 * browser would do exactly that, so:
 * - within a tab, concurrent callers share one in-flight refresh (single-flight);
 * - across tabs, refreshes run one at a time under the Web Lock "aems-refresh". The browser
 *   updates the shared cookie after each rotation, so the next tab sends the new token. Tabs
 *   never exchange tokens.
 * Without Web Locks only in-tab single-flight applies; a simultaneous refresh in two tabs can
 * then end the session (fails safe, documented).
 */
export const REFRESH_LOCK = "aems-refresh";

export interface LockManagerLike {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>;
}

export interface RefreshCoordinator {
  /**
   * Rotate the refresh token. Callers in the same session generation (`epoch`) share one
   * in-flight rotation; a caller from a newer generation never joins an older one's (FE1B-001).
   */
  refresh(epoch?: number): Promise<TokenResponse | null>;
}

export function createRefreshCoordinator(
  rotate: () => Promise<TokenResponse | null>,
  locks: LockManagerLike | null = browserLocks(),
): RefreshCoordinator {
  let inFlight: { epoch: number; promise: Promise<TokenResponse | null> } | null = null;
  return {
    refresh(epoch = 0) {
      if (inFlight?.epoch === epoch) return inFlight.promise;
      const promise = (locks ? locks.request(REFRESH_LOCK, rotate) : rotate()).finally(() => {
        if (inFlight?.promise === promise) inFlight = null;
      });
      inFlight = { epoch, promise };
      return promise;
    },
  };
}

function browserLocks(): LockManagerLike | null {
  if (typeof navigator === "undefined" || !("locks" in navigator) || !navigator.locks) return null;
  const locks = navigator.locks;
  return { request: (name, callback) => locks.request(name, callback) };
}

/**
 * Run `operation` under the cross-tab refresh lock. Sign-in uses it so that a new session's
 * refresh cookie is never overwritten by a rotation of the previous session that another tab
 * started earlier and that completes afterwards (R1b cross-tab identity).
 */
export function withRefreshLock<T>(
  operation: () => Promise<T>,
  locks: LockManagerLike | null = browserLocks(),
): Promise<T> {
  return locks ? locks.request(REFRESH_LOCK, operation) : operation();
}
