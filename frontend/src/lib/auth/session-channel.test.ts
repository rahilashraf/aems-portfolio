import { describe, expect, it, vi } from "vitest";

import { SESSION_CHANNEL, openSessionChannel } from "./session-channel";

describe("session channel", () => {
  it("tells other tabs that the session ended, without any token or user data", async () => {
    const tabA = openSessionChannel();
    const tabB = openSessionChannel();
    const spy = new BroadcastChannel(SESSION_CHANNEL);
    const messages: unknown[] = [];
    spy.onmessage = (event) => messages.push(event.data);
    const listener = vi.fn();
    const unsubscribe = tabB.onEnded(listener);
    tabA.announceEnded();
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1));
    expect(messages).toEqual([{ type: "session-ended", reason: "expired" }]);
    unsubscribe();
    tabA.announceEnded();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(listener).toHaveBeenCalledTimes(1);
    for (const channel of [tabA, tabB]) channel.close();
    spy.close();
  });

  it("ignores unrelated messages", async () => {
    const tab = openSessionChannel();
    const listener = vi.fn();
    tab.onEnded(listener);
    const other = new BroadcastChannel(SESSION_CHANNEL);
    other.postMessage({ type: "something-else" });
    other.postMessage(null);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(listener).not.toHaveBeenCalled();
    tab.close();
    other.close();
  });

  it("degrades to a no-op without BroadcastChannel", () => {
    const original = globalThis.BroadcastChannel;
    // @ts-expect-error simulate an old browser
    delete globalThis.BroadcastChannel;
    try {
      const channel = openSessionChannel();
      expect(() => channel.announceEnded()).not.toThrow();
      const unsubscribe = channel.onEnded(() => undefined);
      unsubscribe();
      channel.close();
    } finally {
      globalThis.BroadcastChannel = original;
    }
  });
});
