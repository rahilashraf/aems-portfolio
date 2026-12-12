/**
 * Cross-tab notice that the session ended (ADR-0020 part 2). Carries no token or user data:
 * only the fact that every tab must drop its in-memory state and leave the application, and
 * whether the user signed out deliberately (R1b), so other tabs do not offer to return.
 */
export const SESSION_CHANNEL = "aems-session";
export type SessionEndReason = "signed-out" | "expired";
export type SessionMessage = { type: "session-ended"; reason?: SessionEndReason };

export interface SessionChannel {
  announceEnded(reason?: SessionEndReason): void;
  onEnded(listener: (reason: SessionEndReason) => void): () => void;
  close(): void;
}

/**
 * Tell every tab of this browser that its session ended, from a page without a SessionProvider
 * (a completed password reset revokes every session of the account).
 */
export function announceSessionEnded(reason: SessionEndReason): void {
  const channel = openSessionChannel();
  channel.announceEnded(reason);
  channel.close();
}

export function openSessionChannel(): SessionChannel {
  if (typeof BroadcastChannel === "undefined") {
    return {
      announceEnded: () => undefined,
      onEnded: () => () => undefined,
      close: () => undefined,
    };
  }
  const channel = new BroadcastChannel(SESSION_CHANNEL);
  return {
    announceEnded(reason = "expired") {
      channel.postMessage({ type: "session-ended", reason } satisfies SessionMessage);
    },
    onEnded(listener) {
      const handler = (event: MessageEvent<unknown>) => {
        const data = event.data as Partial<SessionMessage> | null;
        if (data?.type === "session-ended") {
          listener(data.reason === "signed-out" ? "signed-out" : "expired");
        }
      };
      channel.addEventListener("message", handler);
      return () => channel.removeEventListener("message", handler);
    },
    close() {
      channel.close();
    },
  };
}
