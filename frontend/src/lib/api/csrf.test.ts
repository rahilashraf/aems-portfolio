import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { setCsrfCookie, setupApiServer } from "@/test/api";

import { ensureCsrfToken, readCsrfCookie } from "./csrf";

const server = setupApiServer();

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

  it("asks the API to set the cookie when it is missing", async () => {
    let calls = 0;
    server.use(
      http.get("/api/v1/auth/csrf/", () => {
        calls += 1;
        setCsrfCookie("issued"); // the browser would store the Set-Cookie header
        return HttpResponse.json({ detail: "CSRF cookie set." });
      }),
    );
    await expect(ensureCsrfToken()).resolves.toBe("issued");
    expect(calls).toBe(1);
  });

  it("returns null when the API does not set it", async () => {
    server.use(http.get("/api/v1/auth/csrf/", () => new HttpResponse(null, { status: 503 })));
    await expect(ensureCsrfToken(new AbortController().signal)).resolves.toBeNull();
  });
});
