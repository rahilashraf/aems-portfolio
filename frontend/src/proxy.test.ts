// @vitest-environment node
import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";

import { config, proxy } from "./proxy";

describe("request proxy", () => {
  it("sets a fresh CSP nonce on the page request and response", () => {
    const first = proxy(new NextRequest("https://app.example.org/organizations"));
    const second = proxy(new NextRequest("https://app.example.org/organizations"));
    const policy = first.headers.get("content-security-policy") ?? "";
    expect(policy).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]+' 'strict-dynamic'/);
    expect(policy).not.toBe(second.headers.get("content-security-policy"));
    // Next.js reads the nonce from the forwarded request headers.
    const forwarded = first.headers.get("x-middleware-request-content-security-policy");
    expect(forwarded).toBe(policy);
    const nonce = first.headers.get("x-middleware-request-x-nonce");
    expect(policy).toContain(`'nonce-${nonce}'`);
  });

  it("redirects page URLs with a trailing slash to the canonical URL", () => {
    const response = proxy(new NextRequest("https://app.example.org/organizations/?page=2"));
    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe("https://app.example.org/organizations?page=2");
    const nested = proxy(new NextRequest("https://app.example.org/o/abc//"));
    expect(nested.headers.get("location")).toBe("https://app.example.org/o/abc");
  });

  it("does not run for the API, static assets or prefetches", () => {
    const [matcher] = config.matcher;
    const pattern = new RegExp(`^${matcher!.source}$`);
    for (const path of [
      "/api/v1/auth/csrf/",
      "/_next/static/chunk.js",
      "/_next/image",
      "/favicon.ico",
      "/robots.txt",
    ]) {
      expect(pattern.test(path), path).toBe(false);
    }
    for (const path of ["/", "/organizations", "/o/abc", "/signed-out", "/api"]) {
      expect(pattern.test(path), path).toBe(true);
    }
    expect(matcher!.missing.map((rule) => rule.key)).toEqual(["next-router-prefetch", "purpose"]);
  });
});
