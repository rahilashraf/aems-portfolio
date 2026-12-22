import { describe, expect, it } from "vitest";

import { DEFAULT_NEXT_PATH, safeNextPath, sameOriginDestination, withNext } from "./redirect";

const ORIGIN = "http://localhost:3100";

/** Where a browser on ORIGIN would actually end up for this `next`. */
function landsOn(next: string): string {
  return new URL(safeNextPath(next), ORIGIN).origin;
}

describe("safeNextPath (open-redirect protection)", () => {
  it("keeps same-origin application paths with their query", () => {
    expect(safeNextPath("/o/1f0e/members?page=2")).toBe("/o/1f0e/members?page=2");
    expect(safeNextPath("/account/sessions")).toBe("/account/sessions");
    expect(safeNextPath("/account/")).toBe("/account/");
    expect(safeNextPath("/organizations")).toBe("/organizations");
    expect(safeNextPath("/o/0b6b6c1e-3f7e-4a43-9d55-0c1f8a2d7e11")).toBe(
      "/o/0b6b6c1e-3f7e-4a43-9d55-0c1f8a2d7e11",
    );
    expect(safeNextPath("/o/1/members?q=a%2Fb&page=2")).toBe("/o/1/members?q=a%2Fb&page=2");
    expect(safeNextPath(["/organizations", "/ignored"])).toBe("/organizations");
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

  // Each of these normalises (WHATWG URL) to a protocol-relative "//evil.test…" path, which a
  // browser resolves to https://evil.test: the R1b review's open redirect.
  it.each([
    "/.//evil.test",
    "/.//evil.test/sign-in",
    "/..//evil.test",
    "/a/..//evil.test",
    "/a/b/../..//evil.test",
    "/%2e//evil.test",
    "/%2E//evil.test",
    "/%2e%2e//evil.test",
    "/%2E%2e//evil.test",
    "/.%2e//evil.test",
    "/%2e.//evil.test",
    "/a/%2e%2e//evil.test",
    "/%2e//evil.test/x?y=1",
    "/./%2e//evil.test",
    "/.///evil.test",
    "/%2e/%2fevil.test",
    "/%2e%2e/%2Fevil.test",
    "/%2f%2fevil.test",
    "/%2F/evil.test",
  ])("refuses the dot-segment / encoded host form %j", (value) => {
    expect(safeNextPath(value)).toBe(DEFAULT_NEXT_PATH);
    expect(landsOn(value)).toBe(ORIGIN);
  });

  it.each([
    "//evil.test",
    "///evil.test",
    "//evil.test/o/1",
    "/\\/evil.test",
    "/\\\\evil.test",
    "\\/evil.test",
    "/%5cevil.test",
    "/%5C%5Cevil.test",
    "/\t/evil.test",
    "/%09/evil.test",
    "/\r\n/evil.test",
    "/%00/evil.test",
    "https://evil.test/",
    "HTTPS://evil.test/",
    "http://localhost:3100.evil.test/",
    "ftp://evil.test/",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    " /evil",
    "evil.test/x",
  ])("refuses the protocol-relative, backslash or external form %j", (value) => {
    expect(safeNextPath(value)).toBe(DEFAULT_NEXT_PATH);
    expect(landsOn(value)).toBe(ORIGIN);
  });

  it("refuses dot segments and doubled slashes even when they stay within the origin", () => {
    // Application links never contain them, so the stricter rule costs nothing.
    expect(safeNextPath("/o/../organizations")).toBe(DEFAULT_NEXT_PATH);
    expect(safeNextPath("/o/./1")).toBe(DEFAULT_NEXT_PATH);
    expect(safeNextPath("/o//1")).toBe(DEFAULT_NEXT_PATH);
    expect(safeNextPath("/o/../api/v1/")).toBe(DEFAULT_NEXT_PATH);
    expect(safeNextPath("/o/%2e%2e/api/v1/")).toBe(DEFAULT_NEXT_PATH);
  });

  it("refuses percent-encoded control characters", () => {
    expect(safeNextPath("/%0d%0aSet-Cookie:x")).toBe(DEFAULT_NEXT_PATH);
    expect(safeNextPath("/ok%7f")).toBe(DEFAULT_NEXT_PATH);
  });

  it("drops fragments", () => {
    expect(safeNextPath("/organizations#token=x")).toBe("/organizations");
    expect(safeNextPath("/organizations#//evil.test")).toBe("/organizations");
  });

  it("only ever returns a rooted, single-slash path on this origin", () => {
    const samples = ["/o/1", "/.//evil.test", "/%2e//evil.test", "//evil.test", "/a?b=//c"];
    for (const sample of samples) {
      const result = safeNextPath(sample);
      expect(result.startsWith("/")).toBe(true);
      expect(result.startsWith("//")).toBe(false);
      expect(landsOn(sample)).toBe(ORIGIN);
    }
  });

  it("builds ?next= only for a non-default destination", () => {
    expect(withNext("/sign-in", "/")).toBe("/sign-in");
    expect(withNext("/sign-in", "https://evil.example")).toBe("/sign-in");
    expect(withNext("/sign-in", "/.//evil.test")).toBe("/sign-in");
    expect(withNext("/sign-in", "/o/1?tab=a")).toBe("/sign-in?next=%2Fo%2F1%3Ftab%3Da");
  });
});

describe("sameOriginDestination", () => {
  it("keeps a safe same-origin path", () => {
    expect(sameOriginDestination("/o/1?tab=a", ORIGIN)).toBe("/o/1?tab=a");
  });

  it.each([
    "/.//evil.test",
    "/%2e//evil.test",
    "/..//evil.test",
    "//evil.test",
    "https://evil.test",
  ])("falls back to the default for %j", (value) => {
    expect(sameOriginDestination(value, ORIGIN)).toBe(DEFAULT_NEXT_PATH);
  });

  it("falls back to the default for a malformed origin", () => {
    expect(sameOriginDestination("/o/1", "not a url")).toBe(DEFAULT_NEXT_PATH);
  });
});
