import { afterEach, describe, expect, it, vi } from "vitest";

import { consumeResetFragment, isResetFragment, parseResetFragment } from "./reset-link";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

describe("password reset link", () => {
  it("parses uid and token from the fragment", () => {
    expect(parseResetFragment("#uid=MQ&token=cbz1k4-0123456789abcdef")).toEqual({
      uid: "MQ",
      token: "cbz1k4-0123456789abcdef",
    });
    expect(parseResetFragment("token=t-1&uid=Ab_9")).toEqual({ uid: "Ab_9", token: "t-1" });
  });

  it.each([
    "",
    "#",
    "#uid=MQ",
    "#token=abc",
    "#uid=&token=abc",
    "#uid=M%20Q&token=abc",
    "#uid=MQ&token=<script>",
    `#uid=${"a".repeat(65)}&token=abc`,
    `#uid=MQ&token=${"a".repeat(129)}`,
  ])("refuses %j", (hash) => {
    expect(parseResetFragment(hash)).toBeNull();
  });

  it.each([
    ["#uid=MQ&token=abc", true],
    ["#uid=MQ&token=<script>", true],
    ["#token=abc", true],
    ["uid=MQ", true],
    ["#main", false],
    ["#", false],
    ["", false],
    ["#section-2", false],
    ["#tokenish=1", false],
  ])("tells whether %j is a reset link at all (%s)", (hash, expected) => {
    expect(isResetFragment(hash)).toBe(expected);
  });

  it("removes the fragment from the address bar without a new history entry", () => {
    window.history.replaceState(null, "", "/reset-password?x=1#uid=MQ&token=abc-def");
    const length = window.history.length;
    expect(consumeResetFragment()).toEqual({ uid: "MQ", token: "abc-def" });
    expect(window.location.hash).toBe("");
    expect(window.location.pathname + window.location.search).toBe("/reset-password?x=1");
    expect(window.history.length).toBe(length);
  });

  it("passes no history state, and repeats the removal once the render's effects have run", () => {
    // Next.js keeps the fragment in its router URL if given its own state (`__NA`), or if the
    // call comes before its History API patch is installed (e2e/account.spec.ts, real browser).
    vi.useFakeTimers();
    window.history.replaceState({ __NA: true }, "", "/reset-password?x=1#uid=MQ&token=abc-def");
    const replace = vi.spyOn(window.history, "replaceState");
    expect(consumeResetFragment()).toEqual({ uid: "MQ", token: "abc-def" });
    expect(replace).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenLastCalledWith(null, "", "/reset-password?x=1");
    vi.runAllTimers();
    expect(replace).toHaveBeenCalledTimes(2);
    expect(replace).toHaveBeenLastCalledWith(null, "", "/reset-password?x=1");
    expect(window.location.hash).toBe("");
  });

  it("does not repeat the removal once the page has moved on", () => {
    vi.useFakeTimers();
    window.history.replaceState(null, "", "/reset-password#uid=MQ&token=abc-def");
    consumeResetFragment();
    window.history.pushState(null, "", "/forgot-password");
    const replace = vi.spyOn(window.history, "replaceState");
    vi.runAllTimers();
    expect(replace).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe("/forgot-password");
  });

  it("removes an invalid fragment too, and reports no link", () => {
    window.history.replaceState(null, "", "/reset-password#uid=MQ&token=<script>");
    expect(consumeResetFragment()).toBeNull();
    expect(window.location.hash).toBe("");
  });

  it("reports a missing link", () => {
    window.history.replaceState(null, "", "/reset-password");
    expect(consumeResetFragment()).toBeNull();
  });
});
