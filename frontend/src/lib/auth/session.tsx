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

import { getCurrentUser } from "@/lib/api/endpoints";
import { setAuthBridge } from "@/lib/api/http";
import { createQueryClient, queryKeys } from "@/lib/api/query";
import { type User } from "@/lib/api/schemas";

import { rotateRefreshToken } from "./refresh";
import { createRefreshCoordinator, type RefreshCoordinator } from "./refresh-coordinator";
import { openSessionChannel, type SessionChannel } from "./session-channel";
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
 */
export type SessionState =
  | { status: "bootstrapping" }
  | { status: "authenticated"; user: User }
  | { status: "unauthenticated" }
  | { status: "error"; error: unknown };

export { RENEW_BEFORE_EXPIRY_MS };

interface SessionContextValue {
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

  const clearTimer = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }, []);

  /** Drop everything this tab knows about the session and close its generation. */
  const drop = useCallback(() => {
    ended.current = true;
    clearTimer();
    tokenStore.invalidate();
    // Abort in-flight queries before removing them, so no late response is stored or shown.
    void queryClient.cancelQueries();
    queryClient.clear();
    setState({ status: "unauthenticated" });
  }, [clearTimer, queryClient]);

  const end = useCallback(() => {
    drop();
    channel.current?.announceEnded();
  }, [drop]);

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

  const refresh = useCallback(async (): Promise<string | null> => {
    if (ended.current) return null; // an ended session is never revived by a refresh
    const epoch = tokenStore.epoch();
    const result = await coordinator().refresh(epoch);
    // The session ended or restarted while rotating: the result belongs to the old generation.
    // (The rotated refresh cookie stays valid; only this access token is discarded.)
    if (tokenStore.epoch() !== epoch) return null;
    if (!result) {
      end();
      return null;
    }
    const token = tokenStore.set(result.access_token, result.expires_in);
    scheduleRenewal(token.renewAt);
    return token.value;
  }, [end, scheduleRenewal]);

  useEffect(() => {
    refreshRef.current = refresh;
  }, [refresh]);

  // The API client reaches the session only through this bridge.
  useEffect(() => {
    setAuthBridge({
      epoch: () => tokenStore.epoch(),
      accessToken: () => {
        const token = tokenStore.get();
        return token && token.expiresAt > Date.now() ? token.value : null;
      },
      refresh,
      sessionRejected: end,
    });
    return () => setAuthBridge(null);
  }, [refresh, end]);

  // Cross-tab session end, visibility-based renewal, and no token left behind on page hide.
  useEffect(() => {
    const opened = openSessionChannel();
    channel.current = opened;
    const unsubscribe = opened.onEnded(drop);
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
    const epoch = tokenStore.invalidate();
    const stale = () => tokenStore.epoch() !== epoch;
    void (async () => {
      try {
        const token = await refresh();
        if (!token || stale()) return;
        const user = await getCurrentUser();
        if (stale()) return;
        queryClient.setQueryData(queryKeys.currentUser(), user);
        setState({ status: "authenticated", user });
      } catch (error) {
        // Network, server or contract failure: the session may still be valid, so offer a retry
        // instead of signing the user out. A stale generation reports nothing.
        if (!stale()) setState({ status: "error", error });
      }
    })();
    return () => {
      // Unmounted (or bootstrapping again): close this generation without announcing an end.
      if (!stale()) {
        clearTimer();
        tokenStore.invalidate();
      }
    };
  }, [attempt, refresh, queryClient, clearTimer]);

  const value = useMemo<SessionContextValue>(
    () => ({
      state,
      retry: () => {
        setState({ status: "bootstrapping" });
        setAttempt((count) => count + 1);
      },
    }),
    [state],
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

/** The signed-in user; only valid below SessionGate. */
export function useCurrentUser(): User {
  const { state } = useSession();
  if (state.status !== "authenticated")
    throw new Error("useCurrentUser needs an authenticated session.");
  return state.user;
}
