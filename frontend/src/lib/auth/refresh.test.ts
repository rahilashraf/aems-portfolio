import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { ApiContractError, ApiError, NetworkError } from "@/lib/api/errors";
import { problem, refreshHandler, setCsrfCookie, setupApiServer } from "@/test/api";

import { rotateRefreshToken } from "./refresh";

const server = setupApiServer();

describe("rotateRefreshToken", () => {
  it("sends the double-submit CSRF header with the cookie request", async () => {
    setCsrfCookie("csrf-1");
    let credentials: RequestCredentials | null = null;
    server.use(
      http.post("/api/v1/auth/token/refresh/", ({ request }) => {
        credentials = request.credentials;
        return request.headers.get("x-csrftoken") === "csrf-1"
          ? HttpResponse.json({ access_token: "a", token_type: "Bearer", expires_in: 600 })
          : problem(403, "csrf_failed");
      }),
    );
    await expect(rotateRefreshToken()).resolves.toEqual({
      access_token: "a",
      token_type: "Bearer",
      expires_in: 600,
    });
    expect(credentials).toBe("same-origin");
  });

  it("obtains the CSRF cookie first when it is missing", async () => {
    const { handler, calls } = refreshHandler(["a"]);
    server.use(
      http.get("/api/v1/auth/csrf/", () => {
        setCsrfCookie("fresh");
        return HttpResponse.json({ detail: "CSRF cookie set." });
      }),
      handler,
    );
    await rotateRefreshToken();
    expect(calls.csrf).toEqual(["fresh"]);
  });

  it("resolves null when the session has ended (401)", async () => {
    setCsrfCookie();
    server.use(
      http.post("/api/v1/auth/token/refresh/", () => problem(401, "authentication_failed")),
    );
    await expect(rotateRefreshToken()).resolves.toBeNull();
  });

  it("throws for other failures, which do not prove the session ended", async () => {
    setCsrfCookie();
    server.use(http.post("/api/v1/auth/token/refresh/", () => problem(403, "csrf_failed")));
    await expect(rotateRefreshToken()).rejects.toBeInstanceOf(ApiError);
    server.use(http.post("/api/v1/auth/token/refresh/", () => HttpResponse.error()));
    await expect(rotateRefreshToken()).rejects.toBeInstanceOf(NetworkError);
    server.use(http.post("/api/v1/auth/token/refresh/", () => HttpResponse.json({ token: "x" })));
    await expect(rotateRefreshToken()).rejects.toBeInstanceOf(ApiContractError);
  });
});
