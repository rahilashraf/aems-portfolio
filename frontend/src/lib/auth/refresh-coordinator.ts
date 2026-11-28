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
  refresh(): Promise<TokenResponse | null>;
}

export function createRefreshCoordinator(
  rotate: () => Promise<TokenResponse | null>,
  locks: LockManagerLike | null = browserLocks(),
): RefreshCoordinator {
  let inFlight: Promise<TokenResponse | null> | null = null;
  return {
    refresh() {
      inFlight ??= (locks ? locks.request(REFRESH_LOCK, rotate) : rotate()).finally(() => {
        inFlight = null;
      });
      return inFlight;
    },
  };
}

function browserLocks(): LockManagerLike | null {
  if (typeof navigator === "undefined" || !("locks" in navigator) || !navigator.locks) return null;
  const locks = navigator.locks;
  return { request: (name, callback) => locks.request(name, callback) };
}
