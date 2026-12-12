import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { ApiError, NetworkError } from "@/lib/api/errors";
import { problem, setCsrfCookie, setupApiServer } from "@/test/api";

import { logout } from "./logout";

const server = setupApiServer();

describe("logout", () => {
  it("posts with the refresh cookie and the CSRF header, fetching the CSRF cookie if needed", async () => {
    const seen: (string | null)[] = [];
    server.use(
      http.get("/api/v1/auth/csrf/", () => {
        setCsrfCookie("fresh-csrf");
        return HttpResponse.json({ detail: "CSRF cookie set." });
      }),
      http.post("/api/v1/auth/logout/", ({ request }) => {
        seen.push(request.headers.get("x-csrftoken"));
        return new HttpResponse(null, { status: 204 });
      }),
    );
    await expect(logout()).resolves.toBeUndefined();
    expect(seen).toEqual(["fresh-csrf"]);
  });

  it("throws when the server refuses or cannot be reached (the session may still be live)", async () => {
    setCsrfCookie();
    server.use(http.post("/api/v1/auth/logout/", () => problem(403, "csrf_failed")));
    await expect(logout()).rejects.toBeInstanceOf(ApiError);
    server.use(http.post("/api/v1/auth/logout/", () => HttpResponse.error()));
    await expect(logout()).rejects.toBeInstanceOf(NetworkError);
  });
});
