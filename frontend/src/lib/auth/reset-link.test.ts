import { afterEach, describe, expect, it } from "vitest";

import { consumeResetFragment, parseResetFragment } from "./reset-link";

afterEach(() => window.history.replaceState(null, "", "/"));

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

  it("removes the fragment from the address bar without a new history entry", () => {
    window.history.replaceState(null, "", "/reset-password?x=1#uid=MQ&token=abc-def");
    const length = window.history.length;
    expect(consumeResetFragment()).toEqual({ uid: "MQ", token: "abc-def" });
    expect(window.location.hash).toBe("");
    expect(window.location.pathname + window.location.search).toBe("/reset-password?x=1");
    expect(window.history.length).toBe(length);
  });

  it("reports a missing link", () => {
    window.history.replaceState(null, "", "/reset-password");
    expect(consumeResetFragment()).toBeNull();
  });
});
