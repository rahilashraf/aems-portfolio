/**
 * Cross-tab notice that the session ended (ADR-0020 part 2). Carries no token or user data:
 * only the fact that every tab must drop its in-memory state and leave the application.
 */
export const SESSION_CHANNEL = "aems-session";
export type SessionMessage = { type: "session-ended" };

export interface SessionChannel {
  announceEnded(): void;
  onEnded(listener: () => void): () => void;
  close(): void;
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
    announceEnded() {
      channel.postMessage({ type: "session-ended" } satisfies SessionMessage);
    },
    onEnded(listener) {
      const handler = (event: MessageEvent<unknown>) => {
        const data = event.data as Partial<SessionMessage> | null;
        if (data?.type === "session-ended") listener();
      };
      channel.addEventListener("message", handler);
      return () => channel.removeEventListener("message", handler);
    },
    close() {
      channel.close();
    },
  };
}
