import { afterEach, describe, expect, it } from "vitest";

import { tokenStore } from "./token-store";

afterEach(() => tokenStore.clear());

describe("tokenStore", () => {
  it("renews 60 s before expiry, or at half-life for short-lived tokens", () => {
    expect(tokenStore.set("a", 600, 0).renewAt).toBe(540_000);
    expect(tokenStore.set("b", 30, 0).renewAt).toBe(15_000);
  });

  it("holds the token and its expiry in memory only", () => {
    expect(tokenStore.get()).toBeNull();
    const token = tokenStore.set("secret-access-token", 600, 1_000);
    expect(token).toEqual({ value: "secret-access-token", expiresAt: 601_000, renewAt: 541_000 });
    expect(tokenStore.get()).toBe(token);
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
    expect(document.cookie).not.toContain("secret-access-token");
    tokenStore.clear();
    expect(tokenStore.get()).toBeNull();
  });

  it("invalidate drops the token and starts a new session generation; clear keeps it", () => {
    const before = tokenStore.epoch();
    tokenStore.set("a", 600);
    tokenStore.clear();
    expect(tokenStore.epoch()).toBe(before);
    tokenStore.set("b", 600);
    expect(tokenStore.invalidate()).toBe(before + 1);
    expect(tokenStore.get()).toBeNull();
    expect(tokenStore.epoch()).toBe(before + 1);
  });
});
