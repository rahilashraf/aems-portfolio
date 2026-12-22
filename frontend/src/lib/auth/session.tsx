"use client";

import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { getCurrentUser, getTokenUser } from "@/lib/api/endpoints";
import { ApiError } from "@/lib/api/errors";
import { setAuthBridge } from "@/lib/api/http";
import { createQueryClient, queryKeys } from "@/lib/api/query";
import { type TokenResponse, type User } from "@/lib/api/schemas";
import { forgetOrganization } from "@/lib/org/last-organization";

import {
  ExpectedSignInUnavailableError,
  clearExpectedSignIn,
  readExpectedSignIn,
  settleExpectedSignIn,
} from "./expected-sign-in";
import { signOutSession, type SignOutScope } from "./logout";
import { rotateRefreshToken } from "./refresh";
import {
  createRefreshCoordinator,
  withRefreshLock,
  type RefreshCoordinator,
} from "./refresh-coordinator";
import { openSessionChannel, type SessionChannel, type SessionEndReason } from "./session-channel";
import { RENEW_BEFORE_EXPIRY_MS, tokenStore } from "./token-store";

/**
 * Browser session (ADR-0020 part 2). Django is authoritative; this only mirrors whether the
 * HttpOnly refresh cookie still yields access tokens.
 *
 * bootstrapping ──refresh ok + /auth/me/──▶ authenticated
 *       │                                      │ refresh 401, API rejects a fresh token,
 *       │ refresh 401                           │ or "session-ended" from another tab
 *       ▼                                      ▼
 * unauthenticated ◀────────────────────────────┘      (network/5xx while bootstrapping ▶ error)
 *
 * On session end the access token, every cached query and the user are dropped, and the other
 * tabs are told to do the same.
 *
 * Session generations (FE1B-001): bootstrap starts a new generation (`tokenStore.invalidate()`)
 * and session end closes it. Every refresh, bootstrap step and API request records the generation
 * it started in and discards its result if that generation is over, so work still in flight when
 * a session ends can never restore a token, the authenticated state or cached data, and a new
 * session never accepts a result that belongs to the previous one. An ended session makes no
 * further refresh requests until a new bootstrap.
 *
 * Sign-out (R1b): the server revokes the session first; only then is the tab's state dropped. If
 * the server cannot be reached the user stays signed in and is told so, rather than leaving a live
 * session behind a signed-out screen. The shared refresh cookie may belong to another user by now,
 * so sign-out never revokes by cookie: under the refresh lock it verifies whose session the cookie
 * holds and revokes only this user's sessions, each by its own bearer token (`signOutSession`).
 * The other tabs are told only when the browser's session was this user's; otherwise the other
 * user stays signed in and only this tab leaves.
 *
 * Identity binding (R1b): a tab is bound to the user its bootstrap loaded. The browser has one
 * refresh cookie for every tab, so signing in as another user in one tab hands the other tabs that
 * user's cookie. Every later rotation is therefore verified with the server before its token is
 * adopted: the new token's user (`GET /auth/me/` with that token) must be the bound user. If it is
 * not, the token is discarded and the tab drops the previous user's token, cached data and
 * organization hint and leaves for /signed-out: it never silently becomes the other user, and
 * the other user's session is left alone (nothing is announced or revoked).
 *
 * Expected sign-in (R1b correction L7): the bootstrap right after a sign-in in this tab restores
 * the session from the same shared cookie, which another tab's later sign-in may already have
 * replaced. The sign-in leaves the user id the server returned (`expected-sign-in`: in memory,
 * mirrored in this tab's sessionStorage so that a full page load on the way cannot lose it); the
 * bootstrap compares the restored user with it before the session is published, and refuses
 * another user's session the same way (reason "switched"). A restore without a pending sign-in
 * (reload, new tab) has no expectation and binds to the cookie's user as before. If storage cannot
 * be read, the bootstrap cannot tell whether a sign-in is pending and stops with an error.
 *
 * `reason` on the unauthenticated state: "signed-out" (deliberate, here or in another tab),
 * "expired" (ended, revoked or rejected), "missing" (no session when the page loaded) or
 * "switched" (the browser's session now belongs to another user). The gate offers to return to
 * the current page only when the session expired or was missing.
 */
export type UnauthenticatedReason = SessionEndReason | "missing" | "switched";

export type SessionState =
  | { status: "bootstrapping" }
  | { status: "authenticated"; user: User }
  | { status: "unauthenticated"; reason: UnauthenticatedReason }
  | { status: "error"; error: unknown };

export { RENEW_BEFORE_EXPIRY_MS };

export interface SessionActions {
  /** Revoke the session on the server, then end it in every tab. Throws if the server failed. */
  signOut: () => Promise<void>;
  /**
   * Adopt a token the API issued for a new session of this browser (password change: the backend
   * revokes every session and returns a fresh token and refresh cookie for the caller).
   */
  adoptToken: (token: TokenResponse) => void;
}

interface SessionContextValue extends SessionActions {
  state: SessionState;
  /** Retry after a bootstrap error. */
  retry: () => void;
}

const SessionContext = createContext<SessionContextValue | null>(null);

/** One coordinator per tab: every refresh in this tab goes through it. */
let tabCoordinator: RefreshCoordinator | null = null;
function coordinator(): RefreshCoordinator {
  tabCoordinator ??= createRefreshCoordinator(rotateRefreshToken);
  return tabCoordinator;
}

export function SessionProvider({
  children,
  queryClient: providedClient,
}: {
  children: ReactNode;
  /** Tests inject a client; the application creates one per browser session. */
  queryClient?: QueryClient;
}) {
  const [queryClient] = useState(() => providedClient ?? createQueryClient());
  const [state, setState] = useState<SessionState>({ status: "bootstrapping" });
  const [attempt, setAttempt] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const channel = useRef<SessionChannel | null>(null);
  /** True from session end until the next bootstrap: no refresh may revive the session. */
  const ended = useRef(false);
  /** True until the first refresh of a bootstrap settles. */
  const bootstrapping = useRef(true);
  /** The user this tab's session is bound to (set by bootstrap); null until then. */
  const boundUser = useRef<string | null>(null);
  /** This tab's refresh, rotation and verification together (single-flight per generation). */
  const pending = useRef<{ epoch: number; promise: Promise<string | null> } | null>(null);

  const clearTimer = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }, []);

  /** Drop everything this tab knows about the session and close its generation. */
  const drop = useCallback(
    (reason: UnauthenticatedReason = "expired") => {
      ended.current = true;
      clearTimer();
      tokenStore.invalidate();
      // Abort in-flight queries before removing them, so no late response is stored or shown.
      void queryClient.cancelQueries();
      queryClient.clear();
      setState({ status: "unauthenticated", reason });
    },
    [clearTimer, queryClient],
  );

  const end = useCallback(
    (reason: SessionEndReason = "expired") => {
      drop(reason);
      channel.current?.announceEnded(reason);
    },
    [drop],
  );

  // The renewal timer calls the latest `refresh` through this ref.
  const refreshRef = useRef<(() => Promise<string | null>) | null>(null);

  const scheduleRenewal = useCallback(
    (renewAt: number) => {
      clearTimer();
      timer.current = setTimeout(
        () => {
          timer.current = null;
          // Hidden tabs renew when they become visible again (see the visibility listener).
          if (document.visibilityState === "visible") {
            void refreshRef.current?.().catch(() => undefined);
          }
        },
        Math.max(0, renewAt - Date.now()),
      );
    },
    [clearTimer],
  );

  /** The browser's session belongs to another user now: leave without adopting or announcing. */
  const switched = useCallback(() => {
    forgetOrganization();
    drop("switched");
  }, [drop]);

  const rotate = useCallback(async (): Promise<string | null> => {
    const epoch = tokenStore.epoch();
    const result = await coordinator().refresh(epoch);
    // The session ended or restarted while rotating: the result belongs to the old generation.
    // (The rotated refresh cookie stays valid; only this access token is discarded.)
    if (tokenStore.epoch() !== epoch) return null;
    if (!result) {
      // No session when the page loaded, or it ended under us. Other tabs are told either way.
      if (bootstrapping.current) {
        drop("missing");
        channel.current?.announceEnded("expired");
      } else {
        end();
      }
      return null;
    }
    const expected = boundUser.current;
    if (expected !== null) {
      // Verified by the server, not read from the token: whose session did the cookie rotate?
      let owner: string;
      try {
        owner = (await getTokenUser(result.access_token)).id;
      } catch (error) {
        if (tokenStore.epoch() !== epoch) return null;
        // A token the API rejects at once: the session is over. Anything else (network, 5xx)
        // leaves the session as it is; the token is not adopted and the caller sees the error.
        if (error instanceof ApiError && error.status === 401) {
          end();
          return null;
        }
        throw error;
      }
      if (tokenStore.epoch() !== epoch) return null;
      if (owner !== expected) {
        switched();
        return null;
      }
    }
    const token = tokenStore.set(result.access_token, result.expires_in);
    scheduleRenewal(token.renewAt);
    return token.value;
  }, [drop, end, switched, scheduleRenewal]);

  const refresh = useCallback((): Promise<string | null> => {
    if (ended.current) return Promise.resolve(null); // an ended session is never revived
    const epoch = tokenStore.epoch();
    if (pending.current?.epoch === epoch) return pending.current.promise;
    const promise = rotate().finally(() => {
      if (pending.current?.promise === promise) pending.current = null;
    });
    pending.current = { epoch, promise };
    return promise;
  }, [rotate]);

  useEffect(() => {
    refreshRef.current = refresh;
  }, [refresh]);

  const adoptToken = useCallback(
    (response: TokenResponse) => {
      if (ended.current) return;
      const token = tokenStore.set(response.access_token, response.expires_in);
      scheduleRenewal(token.renewAt);
    },
    [scheduleRenewal],
  );

  const signOut = useCallback(async () => {
    // No renewal of this tab may start meanwhile, and one already under way (rotation and
    // identity check) finishes first: the sign-out then sees the cookie as it ends up.
    clearTimer();
    await pending.current?.promise.catch(() => undefined);
    // That renewal may itself have ended the tab (session over, or the cookie now another user's).
    if (ended.current) return;
    const current = tokenStore.get();
    let scope: SignOutScope;
    try {
      scope = await withRefreshLock(() =>
        signOutSession({
          ownToken: current && current.expiresAt > Date.now() ? current.value : null,
          user: boundUser.current,
        }),
      );
    } catch (error) {
      // Nothing was revoked: the session goes on, renewal included.
      const token = tokenStore.get();
      if (token && !ended.current) scheduleRenewal(token.renewAt);
      throw error;
    }
    forgetOrganization();
    clearExpectedSignIn();
    if (scope === "browser") {
      end("signed-out");
    } else {
      // The browser's session belongs to another user, who stays signed in: only this tab
      // leaves, and nothing is announced to the other tabs.
      drop("signed-out");
    }
  }, [clearTimer, drop, end, scheduleRenewal]);

  // The API client reaches the session only through this bridge.
  useEffect(() => {
    setAuthBridge({
      epoch: () => tokenStore.epoch(),
      accessToken: () => {
        const token = tokenStore.get();
        return token && token.expiresAt > Date.now() ? token.value : null;
      },
      refresh,
      sessionRejected: () => end(),
    });
    return () => setAuthBridge(null);
  }, [refresh, end]);

  // Cross-tab session end, visibility-based renewal, and no token left behind on page hide.
  useEffect(() => {
    const opened = openSessionChannel();
    channel.current = opened;
    const unsubscribe = opened.onEnded((reason) => drop(reason));
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      const token = tokenStore.get();
      if (token && Date.now() >= token.renewAt) {
        void refresh().catch(() => undefined);
      }
    };
    const onPageHide = () => tokenStore.clear();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      unsubscribe();
      opened.close();
      channel.current = null;
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pagehide", onPageHide);
      clearTimer();
    };
  }, [drop, refresh, clearTimer]);

  // Bootstrap: start a new session generation, restore it from the refresh cookie, then load the
  // user. Every step is discarded if the generation ends meanwhile (session end, unmount or retry).
  useEffect(() => {
    ended.current = false;
    bootstrapping.current = true;
    boundUser.current = null;
    const epoch = tokenStore.invalidate();
    const stale = () => tokenStore.epoch() !== epoch;
    // The user this tab has just signed in as, if it has (L7); null for an ordinary restore.
    const read = readExpectedSignIn();
    const expectation = read.status === "expected" ? read.expectation : null;
    let unmounted = false;
    // Once this bootstrap has an answer (session established, refused or ended), the expectation
    // is used up. An unmounted bootstrap (StrictMode replay, navigation) leaves it for the next one,
    // and so does a failure the user can retry.
    const settle = () => {
      if (!unmounted) settleExpectedSignIn(expectation);
    };
    void (async () => {
      if (read.status === "unavailable") {
        // Fail closed: without storage it cannot be told whether this tab has just signed in as
        // someone other than the cookie's user. Nothing is requested; the user may retry.
        setState({ status: "error", error: new ExpectedSignInUnavailableError() });
        return;
      }
      try {
        const token = await refresh().finally(() => {
          if (!stale()) bootstrapping.current = false;
        });
        if (!token || stale()) {
          settle();
          return;
        }
        const user = await getCurrentUser();
        if (stale()) {
          settle();
          return;
        }
        settle();
        if (expectation !== null && user.id !== expectation.userId) {
          // Another account signed in in this browser after this tab's sign-in, and the shared
          // cookie is now theirs. Their session is not this tab's: refuse it before anything is
          // shown or cached, revoke nothing and announce nothing (it goes on in their tabs).
          switched();
          return;
        }
        boundUser.current = user.id;
        queryClient.setQueryData(queryKeys.currentUser(), user);
        setState({ status: "authenticated", user });
      } catch (error) {
        // Network, server or contract failure: the session may still be valid, so offer a retry
        // instead of signing the user out. A stale generation reports nothing.
        if (stale()) settle();
        else setState({ status: "error", error });
      }
    })();
    return () => {
      unmounted = true;
      // Unmounted (or bootstrapping again): close this generation without announcing an end.
      if (!stale()) {
        clearTimer();
        tokenStore.invalidate();
      }
    };
  }, [attempt, refresh, queryClient, clearTimer, switched]);

  const value = useMemo<SessionContextValue>(
    () => ({
      state,
      retry: () => {
        setState({ status: "bootstrapping" });
        setAttempt((count) => count + 1);
      },
      signOut,
      adoptToken,
    }),
    [state, signOut, adoptToken],
  );

  return (
    <SessionContext.Provider value={value}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </SessionContext.Provider>
  );
}

export function useSession(): SessionContextValue {
  const context = useContext(SessionContext);
  if (!context) throw new Error("useSession must be used within a SessionProvider.");
  return context;
}

/**
 * Sign-out and token adoption, or null outside a SessionProvider (the development previews render
 * the shell without a session).
 */
export function useSessionActions(): SessionActions | null {
  return useContext(SessionContext);
}

/** The signed-in user; only valid below SessionGate. */
export function useCurrentUser(): User {
  const { state } = useSession();
  if (state.status !== "authenticated")
    throw new Error("useCurrentUser needs an authenticated session.");
  return state.user;
}
