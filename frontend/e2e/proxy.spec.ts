import { type APIRequestContext, type APIResponse, expect, request, test } from "@playwright/test";

import {
  TRUSTED_FRONTEND,
  UNTRUSTED_FRONTEND,
  auditRows,
  backendProxyHopPattern,
  requireBackend,
  personas,
  uniqueClientAddress,
} from "./backend";

/**
 * Same-origin proxy verification against the real Django backend (ADR-0020 part 2, section C1).
 * Request-level checks through the Next.js server; the browser-level checks are in the
 * session and security specs. Evidence for the PR comes from this file's results.
 */

async function frontend(baseURL: string, headers: Record<string, string> = {}) {
  return request.newContext({ baseURL, extraHTTPHeaders: headers });
}

function cookieValue(setCookie: string[], name: string): string | null {
  for (const header of setCookie) {
    const [pair] = header.split(";");
    const [key, ...value] = (pair ?? "").split("=");
    if (key?.trim() === name) return value.join("=");
  }
  return null;
}

function setCookies(response: APIResponse): string[] {
  return response
    .headersArray()
    .filter((header) => header.name.toLowerCase() === "set-cookie")
    .map((header) => header.value);
}

async function signInThrough(api: APIRequestContext) {
  const { solo } = personas("proxy", "proxy-solo");
  return api.post("/api/v1/auth/login/", { data: { email: solo.email, password: solo.password } });
}

test.describe("proxy: cookies, CSRF, Host and Origin (C1-1 to C1-4)", () => {
  test.beforeEach(() => requireBackend("untrusted"));

  test("refresh cookie passes through unchanged and CSRF is enforced by Django", async () => {
    const api = await frontend(UNTRUSTED_FRONTEND);
    // C1-1: the refresh cookie keeps every attribute and is stored for the frontend origin.
    const login = await signInThrough(api);
    expect(login.status()).toBe(200);
    const refreshCookie = setCookies(login).find((value) => value.startsWith("aems_refresh="));
    expect(refreshCookie).toMatch(/; HttpOnly/);
    expect(refreshCookie).toMatch(/; Path=\/api\/v1\/auth\//);
    expect(refreshCookie).toMatch(/; SameSite=Strict/);
    expect(refreshCookie).toMatch(/; Max-Age=604800/);
    expect(refreshCookie).not.toMatch(/Domain=/i);
    expect(await login.json()).not.toHaveProperty("refresh_token");
    const stored = (await api.storageState()).cookies;
    const refresh = stored.find((cookie) => cookie.name === "aems_refresh");
    expect(refresh).toMatchObject({
      domain: "localhost",
      path: "/api/v1/auth/",
      httpOnly: true,
      sameSite: "Strict",
    });

    // C1-2: csrftoken is first-party and readable (not HttpOnly).
    const csrfResponse = await api.get("/api/v1/auth/csrf/");
    expect(csrfResponse.status()).toBe(200);
    const csrf = cookieValue(setCookies(csrfResponse), "csrftoken");
    expect(csrf).toBeTruthy();
    const csrfCookie = (await api.storageState()).cookies.find(
      (cookie) => cookie.name === "csrftoken",
    );
    expect(csrfCookie).toMatchObject({
      domain: "localhost",
      path: "/",
      httpOnly: false,
      sameSite: "Strict",
    });

    // C1-3: missing, wrong or foreign-origin CSRF fails in Django with Problem Details.
    const attempts: [string, Record<string, string>][] = [
      ["no header", { Origin: UNTRUSTED_FRONTEND }],
      ["wrong token", { Origin: UNTRUSTED_FRONTEND, "X-CSRFToken": "x".repeat(32) }],
      ["foreign origin", { Origin: "https://attacker.example", "X-CSRFToken": csrf! }],
      ["untrusted frontend origin", { Origin: "http://localhost:3999", "X-CSRFToken": csrf! }],
    ];
    for (const [label, headers] of attempts) {
      const response = await api.post("/api/v1/auth/token/refresh/", { headers });
      expect(response.status(), label).toBe(403);
      expect(response.headers()["content-type"], label).toBe("application/problem+json");
      expect((await response.json()).code, label).toBe("csrf_failed");
    }

    // C1-2 and C1-4: with the frontend origin (the only CSRF setting the proxy needs) refresh
    // works. Django sees its own Host (fetch sets it from AEMS_API_ORIGIN) and the browser Origin.
    const ok = await api.post("/api/v1/auth/token/refresh/", {
      headers: {
        Origin: UNTRUSTED_FRONTEND,
        "X-CSRFToken": csrf!,
        "X-Forwarded-Host": "evil.example",
      },
    });
    expect(ok.status()).toBe(200);
    const body = (await ok.json()) as { access_token: string; expires_in: number };
    expect(body.expires_in).toBe(600);
    const rotated = cookieValue(setCookies(ok), "aems_refresh");
    expect(rotated).toBeTruthy();
    await api.dispose();
  });

  test("reusing a rotated refresh cookie revokes the session (why refreshes are serialised)", async () => {
    const api = await frontend(UNTRUSTED_FRONTEND);
    await signInThrough(api);
    const csrf = cookieValue(setCookies(await api.get("/api/v1/auth/csrf/")), "csrftoken")!;
    const before = await api.storageState();
    const headers = { Origin: UNTRUSTED_FRONTEND, "X-CSRFToken": csrf };
    expect((await api.post("/api/v1/auth/token/refresh/", { headers })).status()).toBe(200);
    // A second client still holding the old cookie (a racing tab without coordination):
    const stale = await request.newContext({ baseURL: UNTRUSTED_FRONTEND, storageState: before });
    expect((await stale.post("/api/v1/auth/token/refresh/", { headers })).status()).toBe(401);
    // ...and the legitimate, rotated cookie is now revoked too.
    expect((await api.post("/api/v1/auth/token/refresh/", { headers })).status()).toBe(401);
    await stale.dispose();
    await api.dispose();
  });
});

test.describe("proxy: paths, methods, bodies and headers (C1-5, C1-6)", () => {
  test.beforeEach(() => requireBackend("untrusted"));

  test("trailing slashes reach Django unchanged; missing slashes get Django's own response", async () => {
    const api = await frontend(UNTRUSTED_FRONTEND);
    const withSlash = await api.get("/api/v1/auth/csrf/", { maxRedirects: 0 });
    expect(withSlash.status()).toBe(200);
    const root = await api.get("/api/v1/", { maxRedirects: 0 });
    expect(root.status()).toBe(200);
    expect(await root.json()).toMatchObject({ api_version: "v1" });
    // Without the slash: Django's APPEND_SLASH redirect (not a Next.js 308), kept same-origin.
    for (const method of ["GET", "POST"] as const) {
      const response = await api.fetch("/api/v1/auth/csrf", { method, maxRedirects: 0 });
      expect(response.status(), method).toBe(301);
      expect(response.headers()["location"], method).toBe("/api/v1/auth/csrf/");
    }
    await api.dispose();
  });

  test("methods, JSON bodies, status codes and Problem Details pass through", async () => {
    const api = await frontend(UNTRUSTED_FRONTEND);
    const invalid = await api.post("/api/v1/auth/login/", { data: { email: "", password: "" } });
    expect(invalid.status()).toBe(400);
    const problem = (await invalid.json()) as {
      code: string;
      request_id: string;
      errors: { pointer: string }[];
    };
    expect(problem.code).toBe("validation_error");
    expect(problem.errors.map((error) => error.pointer).sort()).toEqual(["#/email", "#/password"]);
    expect(invalid.headers()["x-request-id"]).toBe(problem.request_id);

    const unauthenticated = await api.get("/api/v1/auth/me/");
    expect(unauthenticated.status()).toBe(401);
    expect(unauthenticated.headers()["www-authenticate"]).toBe('Bearer realm="api"');

    const wrongMethod = await api.delete("/api/v1/auth/csrf/");
    expect(wrongMethod.status()).toBe(405);
    expect((await wrongMethod.json()).code).toBe("method_not_allowed");

    const unknown = await api.get("/api/v1/no-such-endpoint/");
    expect(unknown.status()).toBe(404);
    expect(unknown.headers()["content-type"]).toBe("application/problem+json");

    const options = await api.fetch("/api/v1/auth/login/", { method: "OPTIONS" });
    expect(options.status()).toBe(200);
    expect(options.headers()["allow"]).toContain("POST");

    // A client-chosen request id is accepted or replaced by Django, never dropped.
    const correlated = await api.get("/api/v1/", {
      headers: { "X-Request-ID": "e2e-correlation-0001" },
    });
    expect(correlated.headers()["x-request-id"]).toBeTruthy();
    await api.dispose();
  });

  test("429 responses keep Retry-After and the throttling problem", async () => {
    const api = await frontend(UNTRUSTED_FRONTEND);
    const email = `throttle-${Date.now()}@aems-e2e.test`;
    let last: APIResponse | null = null;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      last = await api.post("/api/v1/auth/login/", { data: { email, password: "wrong-password" } });
      if (last.status() === 429) break;
    }
    expect(last?.status()).toBe(429);
    expect(Number(last?.headers()["retry-after"])).toBeGreaterThan(0);
    expect((await last!.json()).code).toBe("throttled");
    await api.dispose();
  });

  test("the proxy refuses paths outside the API and oversized bodies itself", async () => {
    const api = await frontend(UNTRUSTED_FRONTEND);
    // Encoded dot segments are resolved by Next.js before routing, so they never reach the API
    // route at all; an encoded slash reaches the proxy, which refuses it. Django never sees
    // either (every Django response carries X-Request-ID).
    for (const path of [
      "/api/v1/%2e%2e/admin/",
      "/api/v1/%2e%2e/%2e%2e/admin/",
      "/api/v1/a%2Fb/",
    ]) {
      const response = await api.get(path, { maxRedirects: 0 });
      expect([404, 308], path).toContain(response.status());
      expect(response.headers()["x-request-id"], path).toBeUndefined();
      if (response.status() === 308) {
        expect(response.headers()["location"], path).not.toMatch(/^\/api\//);
      }
    }
    const encodedSlash = await api.get("/api/v1/a%2Fb/");
    expect(await encodedSlash.json()).toMatchObject({ code: "not_found", request_id: null });
    const large = await api.post("/api/v1/auth/login/", {
      data: { email: "a@b.c", password: "x".repeat(1_100_000) },
    });
    expect(large.status()).toBe(413);
    expect((await large.json()).code).toBe("payload_too_large");
    await api.dispose();
  });

  test("upstream CORS headers never reach the browser", async () => {
    // config.settings.local allows CORS for http://localhost:3000; the proxy strips it.
    const api = await frontend(UNTRUSTED_FRONTEND);
    const response = await api.get("/api/v1/", { headers: { Origin: "http://localhost:3000" } });
    expect(response.status()).toBe(200);
    expect(
      Object.keys(response.headers()).filter((name) => name.startsWith("access-control-")),
    ).toEqual([]);
    await api.dispose();
  });
});

test.describe("proxy: client IP (C1-7, C1-8)", () => {
  async function failedLogin(baseURL: string, headers: Record<string, string>) {
    const api = await frontend(baseURL, headers);
    const response = await api.post("/api/v1/auth/login/", {
      data: {
        email: `ip-${Date.now()}-${Math.random()}@aems-e2e.test`,
        password: "wrong-password",
      },
    });
    expect(response.status()).toBe(401);
    const requestId = response.headers()["x-request-id"]!;
    await api.dispose();
    return requestId;
  }

  const SPOOFED = {
    "X-Forwarded-For": "203.0.113.66",
    "X-Real-IP": "203.0.113.67",
    Forwarded: "for=203.0.113.68",
    "True-Client-IP": "203.0.113.69",
    "CF-Connecting-IP": "203.0.113.70",
  };

  test("without trusted proxies, spoofed forwarding headers are never recorded (C1-7)", async () => {
    requireBackend("untrusted");
    const ids = [
      await failedLogin(UNTRUSTED_FRONTEND, SPOOFED),
      await failedLogin(TRUSTED_FRONTEND, SPOOFED),
    ];
    const rows = await auditRows(ids);
    for (const id of ids) {
      const row = rows.get(id);
      expect(row?.action).toBe("auth.login.failed");
      expect(row?.ip_address).not.toMatch(/^203\.0\.113\./);
      expect(row?.ip_address).toMatch(backendProxyHopPattern());
    }
  });

  test("with the documented trusted configuration each client's address is recorded (C1-8)", async () => {
    requireBackend("trusted");
    const first = uniqueClientAddress();
    const second = uniqueClientAddress();
    // The load balancer appends the address it saw; anything the client wrote before is ignored.
    const ids = {
      first: await failedLogin(TRUSTED_FRONTEND, {
        "X-Forwarded-For": `6.6.6.6, ${first}`,
        "X-Real-IP": "6.6.6.7",
      }),
      second: await failedLogin(TRUSTED_FRONTEND, { "X-Forwarded-For": second }),
      // Django trusts one hop, but this frontend trusts none: it forwards no address at all.
      direct: await failedLogin(UNTRUSTED_FRONTEND, { "X-Forwarded-For": "6.6.6.6" }),
    };
    const rows = await auditRows(Object.values(ids));
    expect(rows.get(ids.first)?.ip_address).toBe(first);
    expect(rows.get(ids.second)?.ip_address).toBe(second);
    expect(rows.get(ids.direct)?.ip_address).not.toBe("6.6.6.6");
    expect(rows.get(ids.direct)?.ip_address).toMatch(backendProxyHopPattern());
  });
});
