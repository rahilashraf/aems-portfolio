import { http, HttpResponse } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { problem, setupApiServer } from "@/test/api";

import { ApiContractError, ApiError, NetworkError, SessionEndedError } from "./errors";
import { apiRequest, setAuthBridge, type AuthBridge } from "./http";

const server = setupApiServer();
const schema = z.object({ ok: z.boolean() });

function bridge(overrides: Partial<AuthBridge> = {}): AuthBridge {
  const value: AuthBridge = {
    epoch: () => 0,
    accessToken: vi.fn(() => "token-1"),
    refresh: vi.fn(async () => "token-2"),
    sessionRejected: vi.fn(),
    ...overrides,
  };
  setAuthBridge(value);
  return value;
}

afterEach(() => setAuthBridge(null));

describe("apiRequest", () => {
  it("sends unauthenticated JSON requests to the same-origin API", async () => {
    let seen: Request | null = null;
    server.use(
      http.post("/api/v1/thing/", ({ request }) => {
        seen = request;
        return HttpResponse.json({ ok: true });
      }),
    );
    const result = await apiRequest("/thing/", {
      schema,
      method: "POST",
      body: { a: 1 },
      authenticated: false,
    });
    expect(result).toEqual({ ok: true });
    const request = seen as unknown as Request;
    expect(request.headers.get("authorization")).toBeNull();
    expect(request.headers.get("content-type")).toBe("application/json");
    expect(request.headers.get("accept")).toBe("application/json");
    expect(await request.json()).toEqual({ a: 1 });
  });

  it("raises ApiError for error responses and ApiContractError for unexpected bodies", async () => {
    server.use(
      http.get("/api/v1/bad/", () => problem(400, "validation_error")),
      http.get("/api/v1/drift/", () =>
        HttpResponse.json({ ok: "yes" }, { headers: { "x-request-id": "d" } }),
      ),
    );
    await expect(apiRequest("/bad/", { schema, authenticated: false })).rejects.toMatchObject({
      status: 400,
      code: "validation_error",
    });
    const drift = apiRequest("/drift/", { schema, authenticated: false });
    await expect(drift).rejects.toBeInstanceOf(ApiContractError);
    await expect(drift).rejects.toMatchObject({ path: "/drift/", requestId: "d" });
  });

  it("parses empty 204 bodies with a null schema", async () => {
    server.use(http.post("/api/v1/empty/", () => new HttpResponse(null, { status: 204 })));
    await expect(
      apiRequest("/empty/", { schema: z.null(), method: "POST", authenticated: false }),
    ).resolves.toBeNull();
  });

  it("reports network failures as NetworkError but lets cancellation through", async () => {
    server.use(http.get("/api/v1/down/", () => HttpResponse.error()));
    await expect(apiRequest("/down/", { schema, authenticated: false })).rejects.toBeInstanceOf(
      NetworkError,
    );
    const controller = new AbortController();
    server.use(
      http.get("/api/v1/slow/", async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return HttpResponse.json({ ok: true });
      }),
    );
    const pending = apiRequest("/slow/", {
      schema,
      signal: controller.signal,
      authenticated: false,
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("refuses paths that could leave the API", async () => {
    for (const path of ["thing/", "/../admin/", "https://evil.example/"]) {
      await expect(apiRequest(path, { schema, authenticated: false })).rejects.toThrow(
        "Invalid API path",
      );
    }
  });

  it("needs the session bridge for authenticated requests", async () => {
    await expect(apiRequest("/thing/", { schema })).rejects.toThrow("No session");
  });

  it("sends the in-memory access token", async () => {
    bridge();
    server.use(
      http.get("/api/v1/me/", ({ request }) =>
        HttpResponse.json({ ok: request.headers.get("authorization") === "Bearer token-1" }),
      ),
    );
    await expect(apiRequest("/me/", { schema })).resolves.toEqual({ ok: true });
  });

  it("sends exactly the given bearer token, without the session or a retry", async () => {
    const seen: (string | null)[] = [];
    server.use(
      http.get("/api/v1/me/", ({ request }) => {
        seen.push(request.headers.get("authorization"));
        return request.headers.get("authorization") === "Bearer given-1"
          ? HttpResponse.json({ ok: true })
          : HttpResponse.json({}, { status: 401 });
      }),
    );
    // No session bridge is needed, and a 401 is reported as it is (no refresh-and-retry).
    await expect(apiRequest("/me/", { schema, bearer: "given-1" })).resolves.toEqual({ ok: true });
    await expect(apiRequest("/me/", { schema, bearer: "other" })).rejects.toMatchObject({
      status: 401,
    });
    expect(seen).toEqual(["Bearer given-1", "Bearer other"]);
  });

  it("refreshes first when no token is held", async () => {
    const auth = bridge({ accessToken: vi.fn(() => null) });
    server.use(
      http.get("/api/v1/me/", ({ request }) =>
        HttpResponse.json({ ok: request.headers.get("authorization") === "Bearer token-2" }),
      ),
    );
    await expect(apiRequest("/me/", { schema })).resolves.toEqual({ ok: true });
    expect(auth.refresh).toHaveBeenCalledTimes(1);
  });

  it("fails with 401 without calling the API when no session can be restored", async () => {
    bridge({ accessToken: vi.fn(() => null), refresh: vi.fn(async () => null) });
    await expect(apiRequest("/me/", { schema })).rejects.toMatchObject({
      status: 401,
      code: "not_authenticated",
    });
  });

  it("on 401 refreshes once and retries once", async () => {
    const auth = bridge();
    const seen: (string | null)[] = [];
    server.use(
      http.get("/api/v1/me/", ({ request }) => {
        seen.push(request.headers.get("authorization"));
        return seen.length === 1 ? problem(401, "token_expired") : HttpResponse.json({ ok: true });
      }),
    );
    await expect(apiRequest("/me/", { schema })).resolves.toEqual({ ok: true });
    expect(seen).toEqual(["Bearer token-1", "Bearer token-2"]);
    expect(auth.refresh).toHaveBeenCalledTimes(1);
    expect(auth.sessionRejected).not.toHaveBeenCalled();
  });

  it("ends the session when a freshly refreshed token is rejected too", async () => {
    const auth = bridge();
    let calls = 0;
    server.use(
      http.get("/api/v1/me/", () => {
        calls += 1;
        return problem(401, "authentication_failed");
      }),
    );
    const error = await apiRequest("/me/", { schema }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect(calls).toBe(2);
    expect(auth.refresh).toHaveBeenCalledTimes(1);
    expect(auth.sessionRejected).toHaveBeenCalledTimes(1);
  });

  it("does not retry when the refresh ended the session", async () => {
    bridge({ refresh: vi.fn(async () => null) });
    let calls = 0;
    server.use(
      http.get("/api/v1/me/", () => {
        calls += 1;
        return problem(401, "authentication_failed");
      }),
    );
    await expect(apiRequest("/me/", { schema })).rejects.toMatchObject({ status: 401 });
    expect(calls).toBe(1);
  });

  it("does not refresh on 403", async () => {
    const auth = bridge();
    server.use(http.get("/api/v1/me/", () => problem(403, "permission_denied")));
    await expect(apiRequest("/me/", { schema })).rejects.toMatchObject({ status: 403 });
    expect(auth.refresh).not.toHaveBeenCalled();
  });

  describe("session generations (FE1B-001)", () => {
    function generations() {
      let epoch = 0;
      return { end: () => (epoch += 1), current: () => epoch };
    }

    it("discards a response that arrives after the session ended", async () => {
      const session = generations();
      bridge({ epoch: session.current });
      server.use(
        http.get("/api/v1/me/", () => {
          session.end(); // the session ends while the response is on its way
          return HttpResponse.json({ ok: true });
        }),
      );
      await expect(apiRequest("/me/", { schema })).rejects.toBeInstanceOf(SessionEndedError);
    });

    it("does not retry with a token refreshed for a session that ended meanwhile", async () => {
      const session = generations();
      const seen: (string | null)[] = [];
      const auth = bridge({
        epoch: session.current,
        refresh: vi.fn(async () => {
          session.end();
          return "token-from-ended-session";
        }),
      });
      server.use(
        http.get("/api/v1/me/", ({ request }) => {
          seen.push(request.headers.get("authorization"));
          return problem(401, "token_expired");
        }),
      );
      await expect(apiRequest("/me/", { schema })).rejects.toBeInstanceOf(SessionEndedError);
      expect(seen).toEqual(["Bearer token-1"]);
      expect(auth.sessionRejected).not.toHaveBeenCalled();
    });

    it("a stale 401 never ends the newer session", async () => {
      const session = generations();
      const auth = bridge({ epoch: session.current });
      let calls = 0;
      server.use(
        http.get("/api/v1/me/", () => {
          calls += 1;
          if (calls === 2) session.end(); // a new generation began before the retry answered
          return problem(401, "authentication_failed");
        }),
      );
      await expect(apiRequest("/me/", { schema })).rejects.toBeInstanceOf(SessionEndedError);
      expect(auth.sessionRejected).not.toHaveBeenCalled();
    });

    it("discards a refresh that completes after the session ended before any request", async () => {
      const session = generations();
      let requests = 0;
      bridge({
        epoch: session.current,
        accessToken: vi.fn(() => null),
        refresh: vi.fn(async () => {
          session.end();
          return "late-token";
        }),
      });
      server.use(
        http.get("/api/v1/me/", () => {
          requests += 1;
          return HttpResponse.json({ ok: true });
        }),
      );
      await expect(apiRequest("/me/", { schema })).rejects.toBeInstanceOf(SessionEndedError);
      expect(requests).toBe(0);
    });
  });
});
