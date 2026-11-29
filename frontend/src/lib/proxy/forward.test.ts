// @vitest-environment node
import { describe, expect, it } from "vitest";

import {
  downstreamResponseHeaders,
  proxyProblem,
  trustedClientAddress,
  upstreamRequestHeaders,
  upstreamUrl,
} from "./forward";

const API = "https://api.example.org";

describe("upstreamUrl", () => {
  it("keeps the path, its trailing slash and the query", () => {
    expect(upstreamUrl(API, "https://app.example.org/api/v1/auth/login/")?.href).toBe(
      "https://api.example.org/api/v1/auth/login/",
    );
    expect(upstreamUrl(API, "https://app.example.org/api/v1/auth/csrf")?.href).toBe(
      "https://api.example.org/api/v1/auth/csrf",
    );
    expect(upstreamUrl(API, "https://app.example.org/api/v1/organizations/?page=2")?.href).toBe(
      "https://api.example.org/api/v1/organizations/?page=2",
    );
    expect(upstreamUrl(API, "https://app.example.org/api/v1")?.href).toBe(
      "https://api.example.org/api/v1",
    );
  });

  it.each([
    "https://app.example.org/api/v2/x/",
    "https://app.example.org/admin/",
    "https://app.example.org/api/v1/../../admin/",
    "https://app.example.org/api/v1/%2e%2e/admin/",
    "https://app.example.org/api/v1/a%2Fb/",
    "https://app.example.org/api/v1/a%5Cb/",
    "https://app.example.org/api/v10/",
  ])("refuses %s", (url) => {
    expect(upstreamUrl(API, url)).toBeNull();
  });

  it("never leaves the configured origin", () => {
    expect(upstreamUrl(API, "https://app.example.org/api/v1//evil.example/x/")?.origin).toBe(API);
  });
});

describe("trustedClientAddress", () => {
  const headers = (xff: string) => new Headers({ "x-forwarded-for": xff });

  it("forwards nothing when no proxy is trusted", () => {
    expect(trustedClientAddress(headers("198.51.100.1"), 0)).toBeNull();
  });

  it("takes the entry appended by the outermost trusted proxy", () => {
    expect(trustedClientAddress(headers("6.6.6.6, 198.51.100.23"), 1)).toBe("198.51.100.23");
    expect(trustedClientAddress(headers("6.6.6.6, 198.51.100.23, 10.0.0.2"), 2)).toBe(
      "198.51.100.23",
    );
    expect(trustedClientAddress(headers("2001:db8::1"), 1)).toBe("2001:db8::1");
  });

  it("returns null when there are fewer entries than trusted hops or the entry is invalid", () => {
    expect(trustedClientAddress(headers("198.51.100.1"), 2)).toBeNull();
    expect(trustedClientAddress(new Headers(), 1)).toBeNull();
    expect(trustedClientAddress(headers("not-an-ip"), 1)).toBeNull();
    expect(trustedClientAddress(headers("198.51.100.1, "), 1)).toBe("198.51.100.1");
  });
});

describe("upstreamRequestHeaders", () => {
  const incoming = new Headers({
    accept: "application/json",
    authorization: "Bearer token",
    "content-type": "application/json",
    origin: "https://app.example.org",
    "x-csrftoken": "csrf",
    "user-agent": "Browser/1.0",
    cookie: "aems_sidebar=true; csrftoken=abc; theme=dark; aems_refresh=xyz",
    host: "app.example.org",
    "x-forwarded-for": "6.6.6.6",
    "x-forwarded-host": "evil.example",
    "x-forwarded-proto": "https",
    forwarded: "for=6.6.6.6",
    "x-real-ip": "6.6.6.7",
    "true-client-ip": "6.6.6.8",
    "cf-connecting-ip": "6.6.6.9",
    "x-middleware-subrequest": "middleware",
  });

  it("forwards allowlisted headers and only the API cookies", () => {
    const out = upstreamRequestHeaders(incoming, null);
    expect(Object.fromEntries(out)).toEqual({
      accept: "application/json",
      "accept-encoding": "identity",
      authorization: "Bearer token",
      "content-type": "application/json",
      cookie: "csrftoken=abc; aems_refresh=xyz",
      origin: "https://app.example.org",
      "user-agent": "Browser/1.0",
      "x-csrftoken": "csrf",
    });
  });

  it("drops every client-supplied forwarding header and sets one trusted value", () => {
    const out = upstreamRequestHeaders(incoming, "198.51.100.23");
    expect(out.get("x-forwarded-for")).toBe("198.51.100.23");
    for (const name of [
      "host",
      "x-forwarded-host",
      "x-forwarded-proto",
      "forwarded",
      "x-real-ip",
      "true-client-ip",
      "cf-connecting-ip",
      "x-middleware-subrequest",
    ]) {
      expect(out.has(name)).toBe(false);
    }
  });

  it("omits the cookie header when no API cookie is present", () => {
    expect(
      upstreamRequestHeaders(new Headers({ cookie: "aems_sidebar=false" }), null).has("cookie"),
    ).toBe(false);
  });
});

describe("downstreamResponseHeaders", () => {
  it("keeps API headers and every Set-Cookie, drops transport and CORS headers", () => {
    const upstream = new Headers([
      ["content-type", "application/problem+json"],
      ["retry-after", "60"],
      ["x-request-id", "abc"],
      ["www-authenticate", 'Bearer realm="api"'],
      ["content-length", "10"],
      ["content-encoding", "gzip"],
      ["transfer-encoding", "chunked"],
      ["connection", "keep-alive"],
      ["server", "WSGIServer"],
      ["access-control-allow-origin", "https://evil.example"],
      ["access-control-allow-credentials", "true"],
      ["set-cookie", "aems_refresh=a; HttpOnly; Path=/api/v1/auth/; SameSite=Strict"],
      ["set-cookie", "csrftoken=b; Path=/; SameSite=Strict"],
    ]);
    const out = downstreamResponseHeaders(upstream, API);
    expect(out.get("content-type")).toBe("application/problem+json");
    expect(out.get("retry-after")).toBe("60");
    expect(out.get("x-request-id")).toBe("abc");
    expect(out.get("www-authenticate")).toBe('Bearer realm="api"');
    for (const name of [
      "content-length",
      "content-encoding",
      "transfer-encoding",
      "connection",
      "server",
      "access-control-allow-origin",
      "access-control-allow-credentials",
    ]) {
      expect(out.has(name)).toBe(false);
    }
    expect(out.getSetCookie()).toEqual([
      "aems_refresh=a; HttpOnly; Path=/api/v1/auth/; SameSite=Strict",
      "csrftoken=b; Path=/; SameSite=Strict",
    ]);
  });

  it("rewrites redirects to the API origin into same-origin paths only", () => {
    const local = downstreamResponseHeaders(
      new Headers({ location: "https://api.example.org/api/v1/auth/csrf/?a=1" }),
      API,
    );
    expect(local.get("location")).toBe("/api/v1/auth/csrf/?a=1");
    expect(
      downstreamResponseHeaders(new Headers({ location: "/api/v1/x/" }), API).get("location"),
    ).toBe("/api/v1/x/");
    expect(
      downstreamResponseHeaders(new Headers({ location: "https://other.example/x" }), API).get(
        "location",
      ),
    ).toBe("https://other.example/x");
  });
});

describe("proxyProblem", () => {
  it("returns RFC 9457 Problem Details in the backend's shape", async () => {
    const response = proxyProblem(
      502,
      "upstream_unavailable",
      "Bad Gateway",
      "The API is unavailable.",
    );
    expect(response.status).toBe(502);
    expect(response.headers.get("content-type")).toBe("application/problem+json");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      type: "about:blank",
      title: "Bad Gateway",
      status: 502,
      detail: "The API is unavailable.",
      code: "upstream_unavailable",
      request_id: null,
    });
  });
});
