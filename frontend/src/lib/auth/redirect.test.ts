import { describe, expect, it } from "vitest";

import { DEFAULT_NEXT_PATH, safeNextPath, withNext } from "./redirect";

describe("safeNextPath (open-redirect protection)", () => {
  it("keeps same-origin application paths with their query", () => {
    expect(safeNextPath("/o/1f0e/members?page=2")).toBe("/o/1f0e/members?page=2");
    expect(safeNextPath("/account/sessions")).toBe("/account/sessions");
    expect(safeNextPath(["/organizations", "/ignored"])).toBe("/organizations");
    // Percent-encoded input is never decoded into control characters.
    expect(safeNextPath("/%0d%0aSet-Cookie:x")).toBe("/%0d%0aSet-Cookie:x");
  });

  it.each([
    undefined,
    null,
    "",
    "https://evil.example/",
    "http:/evil.example",
    "javascript:alert(1)",
    "//evil.example/path",
    "/\\evil.example",
    "\\\\evil.example",
    "/ok\u0000",
    "/ok\nnext",
    "evil.example",
    "/api/v1/auth/logout/",
    "/api",
    "/sign-in",
    "/sign-in?next=/x",
    "/signed-out",
    "/forgot-password",
    "/reset-password",
    `/${"a".repeat(2100)}`,
  ])("refuses %j", (value) => {
    expect(safeNextPath(value as string | undefined)).toBe(DEFAULT_NEXT_PATH);
  });

  it("drops fragments and normalises dot segments within the origin", () => {
    expect(safeNextPath("/organizations#token=x")).toBe("/organizations");
    expect(safeNextPath("/o/../organizations")).toBe("/organizations");
    expect(safeNextPath("/o/../api/v1/")).toBe(DEFAULT_NEXT_PATH);
  });

  it("builds ?next= only for a non-default destination", () => {
    expect(withNext("/sign-in", "/")).toBe("/sign-in");
    expect(withNext("/sign-in", "https://evil.example")).toBe("/sign-in");
    expect(withNext("/sign-in", "/o/1?tab=a")).toBe("/sign-in?next=%2Fo%2F1%3Ftab%3Da");
  });
});
