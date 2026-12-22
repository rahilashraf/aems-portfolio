import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { csrfBootstrapResponse, csrfToken, setCsrfCookie, setupApiServer } from "@/test/api";

import { CSRF_LOCK, ensureCsrfToken, readCsrfCookie } from "./csrf";

const server = setupApiServer();

function clearCsrfCookie() {
  document.cookie = "csrftoken=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT";
}

/** Counts bootstrap requests; `respond` builds each response. */
function bootstrapEndpoint(respond: (call: number) => Response | Promise<Response>) {
  const calls = { count: 0 };
  const handler = http.get("/api/v1/auth/csrf/", () => {
    calls.count += 1;
    return respond(calls.count);
  });
  return { handler, calls };
}

beforeEach(clearCsrfCookie);
afterEach(() => {
  clearCsrfCookie();
  vi.unstubAllGlobals();
});

describe("readCsrfCookie", () => {
  it("reads only the csrftoken cookie", () => {
    expect(readCsrfCookie("a=1; csrftoken=abc%3D; aems_sidebar=true")).toBe("abc=");
    expect(readCsrfCookie("csrftokenx=1; a=2")).toBeNull();
    expect(readCsrfCookie("csrftoken=")).toBeNull();
    expect(readCsrfCookie("")).toBeNull();
  });
});

describe("ensureCsrfToken", () => {
  it("uses the existing cookie without a request", async () => {
    setCsrfCookie("existing");
    await expect(ensureCsrfToken()).resolves.toBe("existing");
  });

  it("asks the API when the cookie is missing and uses the token it returns", async () => {
    const token = csrfToken("issued");
    const { handler, calls } = bootstrapEndpoint(() => csrfBootstrapResponse(token, "secret"));
    server.use(handler);
    await expect(ensureCsrfToken()).resolves.toBe(token);
    expect(calls.count).toBe(1);
    // Later calls use the cookie the browser now exposes: no further request.
    await expect(ensureCsrfToken()).resolves.toBe("secret");
    expect(calls.count).toBe(1);
  });

  // The WebKit failure: the response set the cookie, but document.cookie did not show it yet.
  // Reading it back returned null and the refresh went out without X-CSRFToken (403 "CSRF token
  // missing."). The returned token does not depend on document.cookie at all.
  it("does not depend on document.cookie showing the new cookie (unreadable)", async () => {
    const token = csrfToken("unreadable");
    server.use(bootstrapEndpoint(() => csrfBootstrapResponse(token, null)).handler);
    await expect(ensureCsrfToken()).resolves.toBe(token);
    expect(readCsrfCookie()).toBeNull();
  });

  it("does not depend on document.cookie showing the new cookie (delayed)", async () => {
    const token = csrfToken("delayed");
    server.use(
      bootstrapEndpoint(() => {
        setTimeout(() => setCsrfCookie("late-secret"), 20); // exposed only after the response
        return csrfBootstrapResponse(token, null);
      }).handler,
    );
    await expect(ensureCsrfToken()).resolves.toBe(token);
    await new Promise((resolve) => setTimeout(resolve, 40));
    await expect(ensureCsrfToken()).resolves.toBe("late-secret");
  });

  it("shares one bootstrap between concurrent callers in a tab", async () => {
    const token = csrfToken("shared");
    const { handler, calls } = bootstrapEndpoint(() => csrfBootstrapResponse(token, null));
    server.use(handler);
    const results = await Promise.all([ensureCsrfToken(), ensureCsrfToken(), ensureCsrfToken()]);
    expect(results).toEqual([token, token, token]);
    expect(calls.count).toBe(1);
  });

  it("bootstraps under the cross-tab lock and uses another tab's cookie set meanwhile", async () => {
    const names: string[] = [];
    vi.stubGlobal("navigator", {
      locks: {
        request: async (name: string, callback: () => Promise<unknown>) => {
          names.push(name);
          // Another tab held the lock and completed its bootstrap first.
          setCsrfCookie("other-tab-secret");
          return callback();
        },
      },
    });
    const { handler, calls } = bootstrapEndpoint(() => csrfBootstrapResponse(csrfToken("x")));
    server.use(handler);
    await expect(ensureCsrfToken()).resolves.toBe("other-tab-secret");
    expect(names).toEqual([CSRF_LOCK]);
    expect(calls.count).toBe(0);
  });

  it("starts a new bootstrap after a finished one when the cookie is still unreadable", async () => {
    const { handler, calls } = bootstrapEndpoint((call) =>
      csrfBootstrapResponse(csrfToken(`call${call}`), null),
    );
    server.use(handler);
    await expect(ensureCsrfToken()).resolves.toBe(csrfToken("call1"));
    await expect(ensureCsrfToken()).resolves.toBe(csrfToken("call2"));
    expect(calls.count).toBe(2);
  });

  it.each([
    ["a failed request", () => new HttpResponse(null, { status: 503 })],
    ["a body without a token", () => HttpResponse.json({ detail: "CSRF cookie set." })],
    ["a malformed token", () => csrfBootstrapResponse("not a token!", null)],
    ["a non-JSON body", () => new HttpResponse("<html>", { status: 200 })],
  ])("resolves null after %s", async (_label, respond) => {
    server.use(bootstrapEndpoint(respond).handler);
    await expect(ensureCsrfToken()).resolves.toBeNull();
  });

  it("reports network failures to the caller", async () => {
    server.use(http.get("/api/v1/auth/csrf/", () => HttpResponse.error()));
    await expect(ensureCsrfToken()).rejects.toThrow();
  });

  it("keeps the token in memory only: no storage, cookie write or URL", async () => {
    const token = csrfToken("memory");
    const requested: string[] = [];
    server.use(
      http.get("/api/v1/auth/csrf/", ({ request }) => {
        requested.push(request.url);
        return csrfBootstrapResponse(token, null);
      }),
    );
    await ensureCsrfToken();
    expect(window.localStorage.length + window.sessionStorage.length).toBe(0);
    expect(document.cookie).not.toContain(token);
    expect(requested).toEqual(["http://localhost:3000/api/v1/auth/csrf/"]);
  });
});
