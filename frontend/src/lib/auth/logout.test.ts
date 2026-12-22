/**
 * Sign-out (R1b, M1): the browser's one refresh cookie may belong to another user, so sign-out
 * verifies whose session it holds and revokes only the tab user's sessions, each by bearer token
 * with no cookie sent. Tokens here are JWT-shaped: `token(user, session)`.
 */
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError, NetworkError } from "@/lib/api/errors";
import { type User } from "@/lib/api/schemas";
import { USER } from "@/test/fixtures";
import { problem, setCsrfCookie, setupApiServer } from "@/test/api";

import { revokeSession, signOutSession } from "./logout";

const server = setupApiServer();

const X = USER;
const Y: User = { ...USER, id: "3c1d2e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f", email: "y@example.org" };

function token(user: User, session: string, n = 1): string {
  const part = (value: object) => btoa(JSON.stringify(value)).replace(/=+$/, "");
  return `${part({ alg: "HS256" })}.${part({ sub: user.id, sid: session, n })}.signature`;
}

function owner(bearer: string | null): User | null {
  const payload = bearer?.split(".")[1];
  if (!payload) return null;
  const sub = (JSON.parse(atob(payload)) as { sub: string }).sub;
  return sub === X.id ? X : sub === Y.id ? Y : null;
}

interface Backend {
  /** Access tokens the cookie yields on each refresh; null: 401 (and the cookie is cleared). */
  refreshes: (string | null)[];
  refreshCalls: number;
  /** Bearer tokens /auth/me/ was asked about. */
  verified: string[];
  /** Each logout: its bearer token, CSRF header and credentials mode (as passed to fetch). */
  logouts: { bearer: string | null; csrf: string | null; credentials: string }[];
}

function backend(refreshes: (string | null)[], options: { me?: () => Response } = {}): Backend {
  const state: Backend = { refreshes, refreshCalls: 0, verified: [], logouts: [] };
  server.use(
    http.post("/api/v1/auth/token/refresh/", () => {
      const next = state.refreshes[Math.min(state.refreshCalls, state.refreshes.length - 1)];
      state.refreshCalls += 1;
      if (!next) return problem(401, "authentication_failed");
      return HttpResponse.json({ access_token: next, token_type: "Bearer", expires_in: 600 });
    }),
    http.get("/api/v1/auth/me/", ({ request }) => {
      const bearer = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? null;
      state.verified.push(bearer ?? "");
      if (options.me) return options.me();
      const user = owner(bearer);
      return user ? HttpResponse.json(user) : problem(401, "not_authenticated");
    }),
    http.post("/api/v1/auth/logout/", ({ request }) => {
      state.logouts.push({
        bearer: request.headers.get("authorization")?.replace(/^Bearer /, "") ?? null,
        csrf: request.headers.get("x-csrftoken"),
        credentials: credentialsOf.shift() ?? "unknown",
      });
      return new HttpResponse(null, { status: 204 });
    }),
  );
  return state;
}

/** MSW rebuilds requests without their credentials mode, so it is read from the fetch call. */
const credentialsOf: string[] = [];

beforeEach(() => {
  setCsrfCookie();
  credentialsOf.length = 0;
  const original = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    if (String(input).endsWith("/auth/logout/")) credentialsOf.push(init?.credentials ?? "unset");
    return original(input, init);
  });
});

afterEach(() => vi.restoreAllMocks());

describe("revokeSession", () => {
  it("revokes by bearer token alone: no cookie is sent and no CSRF header is needed", async () => {
    const api = backend([]);
    await expect(revokeSession("access-x")).resolves.toBeUndefined();
    expect(api.logouts).toEqual([{ bearer: "access-x", csrf: null, credentials: "omit" }]);
  });

  it("throws when the server refuses or cannot be reached (the session may still be live)", async () => {
    server.use(http.post("/api/v1/auth/logout/", () => problem(500, "server_error")));
    await expect(revokeSession("access-x")).rejects.toBeInstanceOf(ApiError);
    server.use(http.post("/api/v1/auth/logout/", () => HttpResponse.error()));
    await expect(revokeSession("access-x")).rejects.toBeInstanceOf(NetworkError);
  });
});

describe("signOutSession", () => {
  it("same user, same session: revokes it once by bearer, clears the cookie, signs out the browser", async () => {
    const rotated = token(X, "s1", 2);
    const api = backend([rotated, null]);
    const scope = await signOutSession({ ownToken: token(X, "s1"), user: X.id });
    expect(scope).toBe("browser");
    expect(api.verified).toEqual([rotated]);
    expect(api.logouts).toEqual([{ bearer: rotated, csrf: null, credentials: "omit" }]);
    // The second refresh presents the revoked cookie: rejected, and the server clears it.
    expect(api.refreshCalls).toBe(2);
  });

  it("same user, another session of theirs in the cookie: both of the user's sessions are revoked", async () => {
    const cookieSession = token(X, "s2");
    const api = backend([cookieSession, null]);
    const scope = await signOutSession({ ownToken: token(X, "s1"), user: X.id });
    expect(scope).toBe("browser");
    expect(api.logouts.map((logout) => logout.bearer)).toEqual([cookieSession, token(X, "s1")]);
  });

  it("the cookie belongs to another user: only this tab's own session is revoked, never theirs", async () => {
    const theirs = token(Y, "s9");
    const api = backend([theirs]);
    const scope = await signOutSession({ ownToken: token(X, "s1"), user: X.id });
    expect(scope).toBe("tab");
    expect(api.verified).toEqual([theirs]);
    expect(api.logouts).toEqual([{ bearer: token(X, "s1"), csrf: null, credentials: "omit" }]);
    // No logout ever carries their token or the cookie, and their cookie is not cleared.
    expect(api.logouts.some((logout) => owner(logout.bearer) === Y)).toBe(false);
    expect(api.refreshCalls).toBe(1);
  });

  it("the cookie belongs to another user and this tab has no token left: nothing is revoked", async () => {
    const api = backend([token(Y, "s9")]);
    await expect(signOutSession({ ownToken: null, user: X.id })).resolves.toBe("tab");
    expect(api.logouts).toEqual([]);
  });

  it("an unbound tab never revokes the cookie's session", async () => {
    const api = backend([token(X, "s1")]);
    await expect(signOutSession({ ownToken: null, user: null })).resolves.toBe("tab");
    expect(api.logouts).toEqual([]);
  });

  it("no token left in this tab: the cookie's session is revoked once verified as the user's", async () => {
    const rotated = token(X, "s1", 2);
    const api = backend([rotated, null]);
    await expect(signOutSession({ ownToken: null, user: X.id })).resolves.toBe("browser");
    expect(api.logouts.map((logout) => logout.bearer)).toEqual([rotated]);
  });

  it("the cookie's session has already ended or there is no cookie: revokes the tab's own session", async () => {
    const api = backend([null]);
    await expect(signOutSession({ ownToken: token(X, "s1"), user: X.id })).resolves.toBe("browser");
    expect(api.verified).toEqual([]);
    expect(api.logouts.map((logout) => logout.bearer)).toEqual([token(X, "s1")]);
    expect(api.refreshCalls).toBe(1);
  });

  it("the rotated token is rejected at once: the cookie's session ended; it is cleared", async () => {
    const api = backend([token(X, "s1", 2), null], {
      me: () => problem(401, "not_authenticated"),
    });
    await expect(signOutSession({ ownToken: token(X, "s1"), user: X.id })).resolves.toBe("browser");
    expect(api.logouts.map((logout) => logout.bearer)).toEqual([token(X, "s1")]);
    expect(api.refreshCalls).toBe(2);
  });

  it("revokes nothing when the cookie cannot be checked (refresh or verification fails)", async () => {
    const api = backend([]);
    server.use(http.post("/api/v1/auth/token/refresh/", () => HttpResponse.error()));
    await expect(signOutSession({ ownToken: token(X, "s1"), user: X.id })).rejects.toBeInstanceOf(
      NetworkError,
    );
    expect(api.logouts).toEqual([]);

    const verifying = backend([token(X, "s1", 2)], { me: () => problem(503, "unavailable") });
    await expect(signOutSession({ ownToken: token(X, "s1"), user: X.id })).rejects.toBeInstanceOf(
      ApiError,
    );
    expect(verifying.logouts).toEqual([]);
  });

  it("throws when the revocation itself fails", async () => {
    backend([token(X, "s1", 2)]);
    server.use(http.post("/api/v1/auth/logout/", () => HttpResponse.error()));
    await expect(signOutSession({ ownToken: token(X, "s1"), user: X.id })).rejects.toBeInstanceOf(
      NetworkError,
    );
  });

  it("treats tokens whose session cannot be read as different sessions (both revoked)", async () => {
    const api = backend(["opaque-cookie-token", null], { me: () => HttpResponse.json(X) });
    await expect(signOutSession({ ownToken: "opaque-own", user: X.id })).resolves.toBe("browser");
    expect(api.logouts.map((logout) => logout.bearer)).toEqual([
      "opaque-cookie-token",
      "opaque-own",
    ]);
  });
});
