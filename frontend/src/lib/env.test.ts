import { describe, expect, it } from "vitest";

import { devRoutesEnabled, parseServerEnv } from "./env";

describe("parseServerEnv", () => {
  it("defaults to development with review routes disabled", () => {
    expect(parseServerEnv({})).toEqual({
      NODE_ENV: "development",
      AEMS_ENABLE_DEV_ROUTES: false,
      AEMS_TRUSTED_PROXY_HOPS: 0,
    });
  });

  it.each([
    ["true", true],
    ["false", false],
  ])("accepts AEMS_ENABLE_DEV_ROUTES=%s", (value, expected) => {
    expect(parseServerEnv({ AEMS_ENABLE_DEV_ROUTES: value }).AEMS_ENABLE_DEV_ROUTES).toBe(expected);
  });

  it.each(["1", "yes", "TRUE", ""])("rejects AEMS_ENABLE_DEV_ROUTES=%j", (value) => {
    expect(() => parseServerEnv({ AEMS_ENABLE_DEV_ROUTES: value })).toThrow(
      /AEMS_ENABLE_DEV_ROUTES/,
    );
  });

  it("refuses review routes in a Vercel production deployment", () => {
    expect(() =>
      parseServerEnv({ AEMS_ENABLE_DEV_ROUTES: "true", VERCEL_ENV: "production" }),
    ).toThrow(/must not be enabled in a production deployment/);
    expect(
      parseServerEnv({ AEMS_ENABLE_DEV_ROUTES: "true", VERCEL_ENV: "preview" })
        .AEMS_ENABLE_DEV_ROUTES,
    ).toBe(true);
  });

  it("rejects unknown NODE_ENV values and lists every problem", () => {
    expect(() => parseServerEnv({ NODE_ENV: "staging", AEMS_ENABLE_DEV_ROUTES: "maybe" })).toThrow(
      /NODE_ENV[\s\S]*AEMS_ENABLE_DEV_ROUTES|AEMS_ENABLE_DEV_ROUTES[\s\S]*NODE_ENV/,
    );
  });
});

describe("AEMS_API_ORIGIN", () => {
  const production = { NODE_ENV: "production" };

  it("is optional in development and normalised to an origin", () => {
    expect(parseServerEnv({}).AEMS_API_ORIGIN).toBeUndefined();
    expect(parseServerEnv({ AEMS_API_ORIGIN: "http://localhost:8000/" }).AEMS_API_ORIGIN).toBe(
      "http://localhost:8000",
    );
  });

  it("is required in production", () => {
    expect(() => parseServerEnv(production)).toThrow(/AEMS_API_ORIGIN is required in production/);
  });

  it("must be https in production unless the host is loopback", () => {
    expect(() =>
      parseServerEnv({ ...production, AEMS_API_ORIGIN: "http://api.example.org" }),
    ).toThrow(/must use https in production/);
    expect(
      parseServerEnv({ ...production, AEMS_API_ORIGIN: "https://api.example.org" }).AEMS_API_ORIGIN,
    ).toBe("https://api.example.org");
    for (const local of ["http://localhost:18000", "http://127.0.0.1:8000", "http://[::1]:8000"]) {
      expect(parseServerEnv({ ...production, AEMS_API_ORIGIN: local }).AEMS_API_ORIGIN).toBe(local);
    }
  });

  it.each([
    "api.example.org",
    "ftp://api.example.org",
    "https://api.example.org/api/v1",
    "https://api.example.org/?x=1",
    "https://api.example.org/#x",
    "https://user:secret@api.example.org",
  ])("rejects %j", (value) => {
    expect(() => parseServerEnv({ AEMS_API_ORIGIN: value })).toThrow(/AEMS_API_ORIGIN/);
  });
});

describe("AEMS_TRUSTED_PROXY_HOPS", () => {
  it("defaults to 0 and accepts 0 to 5", () => {
    expect(parseServerEnv({}).AEMS_TRUSTED_PROXY_HOPS).toBe(0);
    expect(parseServerEnv({ AEMS_TRUSTED_PROXY_HOPS: "2" }).AEMS_TRUSTED_PROXY_HOPS).toBe(2);
  });

  it.each(["-1", "6", "1.5", "one", " 1"])("rejects %j", (value) => {
    expect(() => parseServerEnv({ AEMS_TRUSTED_PROXY_HOPS: value })).toThrow(
      /AEMS_TRUSTED_PROXY_HOPS/,
    );
  });
});

describe("devRoutesEnabled", () => {
  it("is true only for the inlined build flag 'true'", () => {
    expect(devRoutesEnabled("true")).toBe(true);
    expect(devRoutesEnabled("false")).toBe(false);
    expect(devRoutesEnabled(undefined)).toBe(false);
    expect(devRoutesEnabled("TRUE")).toBe(false);
  });
});
