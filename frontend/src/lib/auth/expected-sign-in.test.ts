/**
 * The sign-in expectation (R1b L7) and its per-tab sessionStorage mirror, which keeps it across a
 * full page load between the sign-in and the session bootstrap.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  abandonSignIn,
  beginSignIn,
  clearExpectedSignIn,
  EXPECTED_SIGN_IN_TTL_MS,
  expectSignIn,
  readExpectedSignIn,
  settleExpectedSignIn,
} from "./expected-sign-in";

const KEY = "aems.expectedSignIn";
const X = "8f14e45f-ceea-4672-9a0f-6c1d3e1f2a3b";
const Y = "3c1d2e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";

function signedIn(userId: string): string {
  const attempt = beginSignIn()!;
  expect(expectSignIn(attempt, userId)).toBe("recorded");
  return attempt;
}

function stored(): Record<string, unknown> | null {
  return JSON.parse(window.sessionStorage.getItem(KEY) ?? "null") as Record<string, unknown> | null;
}

/** Load the module afresh, as a full page load does (its memory is gone, storage is kept). */
async function reloaded() {
  vi.resetModules();
  return import("./expected-sign-in");
}

beforeEach(() => clearExpectedSignIn());
afterEach(() => window.sessionStorage.clear());

describe("expected sign-in", () => {
  it("records only the user id, a random attempt id and the time, under one key", () => {
    const before = Date.now();
    const attempt = signedIn(X);
    expect(attempt).toMatch(/^[0-9a-f]{32}$/);
    const record = stored()!;
    expect(record).toEqual({ v: 1, userId: X, attempt, createdAt: expect.any(Number) as number });
    expect(record.createdAt as number).toBeGreaterThanOrEqual(before);
    expect(window.sessionStorage).toHaveLength(1);
    expect(window.localStorage).toHaveLength(0);
    expect(readExpectedSignIn()).toEqual({
      status: "expected",
      expectation: { userId: X, attempt },
    });
  });

  it("uses a different attempt id for every sign-in", () => {
    expect(signedIn(X)).not.toBe(signedIn(X));
  });

  it("is read back from storage after the module is loaded afresh (full page load)", async () => {
    const attempt = signedIn(X);
    const fresh = await reloaded();
    expect(fresh.readExpectedSignIn()).toEqual({
      status: "expected",
      expectation: { userId: X, attempt },
    });
    fresh.settleExpectedSignIn({ userId: X, attempt });
    expect(stored()).toBeNull();
    expect(fresh.readExpectedSignIn()).toEqual({ status: "none" });
  });

  it("is honoured for its lifetime only, then removed when read", async () => {
    signedIn(X);
    const writtenAt = (stored()!.createdAt as number) + 0;
    let fresh = await reloaded();
    expect(fresh.readExpectedSignIn(writtenAt + EXPECTED_SIGN_IN_TTL_MS).status).toBe("expected");
    fresh = await reloaded();
    expect(fresh.readExpectedSignIn(writtenAt + EXPECTED_SIGN_IN_TTL_MS + 1)).toEqual({
      status: "none",
    });
    expect(stored()).toBeNull();
  });

  it("accepts a slightly adjusted clock but not a record from the far future", async () => {
    signedIn(X);
    const writtenAt = stored()!.createdAt as number;
    let fresh = await reloaded();
    expect(fresh.readExpectedSignIn(writtenAt - 30_000).status).toBe("expected");
    fresh = await reloaded();
    expect(fresh.readExpectedSignIn(writtenAt - 120_000)).toEqual({ status: "none" });
    expect(stored()).toBeNull();
  });

  it("does not expire within the page load that holds it (a retried bootstrap still checks it)", () => {
    signedIn(X);
    expect(readExpectedSignIn(Date.now() + 10 * EXPECTED_SIGN_IN_TTL_MS).status).toBe("expected");
  });

  it("a new sign-in clears the previous expectation at once", () => {
    signedIn(X);
    expect(beginSignIn()).not.toBeNull();
    expect(readExpectedSignIn()).toEqual({ status: "none" });
    expect(stored()).toBeNull();
  });

  it("an older attempt that completes after a newer one began records nothing", () => {
    const older = beginSignIn()!;
    const newer = beginSignIn()!;
    expect(expectSignIn(older, Y)).toBe("superseded");
    expect(readExpectedSignIn()).toEqual({ status: "none" });
    expect(expectSignIn(newer, X)).toBe("recorded");
    expect(stored()!.userId).toBe(X);
    // And an attempt records once only.
    expect(expectSignIn(newer, Y)).toBe("superseded");
    expect(stored()!.userId).toBe(X);
  });

  it("a failed attempt leaves nothing, and cannot record later", () => {
    const attempt = beginSignIn()!;
    abandonSignIn(attempt);
    expect(expectSignIn(attempt, X)).toBe("superseded");
    expect(readExpectedSignIn()).toEqual({ status: "none" });
    // Abandoning an older attempt does not affect a newer one.
    const newer = beginSignIn()!;
    abandonSignIn(attempt);
    expect(expectSignIn(newer, X)).toBe("recorded");
  });

  it("settling clears only the attempt that was settled", () => {
    const first = signedIn(X);
    const second = signedIn(X);
    settleExpectedSignIn({ userId: X, attempt: first });
    expect(readExpectedSignIn()).toEqual({
      status: "expected",
      expectation: { userId: X, attempt: second },
    });
    expect(stored()!.attempt).toBe(second);
    settleExpectedSignIn(null);
    expect(stored()!.attempt).toBe(second);
    settleExpectedSignIn({ userId: X, attempt: second });
    expect(stored()).toBeNull();
  });

  it("clearing (sign-out) removes the stored record and any pending attempt", () => {
    const pending = beginSignIn()!;
    window.sessionStorage.setItem(
      KEY,
      JSON.stringify({ v: 1, userId: X, attempt: "d".repeat(32), createdAt: Date.now() }),
    );
    clearExpectedSignIn();
    expect(stored()).toBeNull();
    expect(expectSignIn(pending, X)).toBe("superseded");
  });

  describe("when storage fails", () => {
    it("does not begin a sign-in if storage cannot be written", () => {
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new DOMException("Quota exceeded.", "QuotaExceededError");
      });
      expect(beginSignIn()).toBeNull();
    });

    it("does not begin a sign-in if storage cannot be reached at all", () => {
      const original = Object.getOwnPropertyDescriptor(window, "sessionStorage")!;
      Object.defineProperty(window, "sessionStorage", {
        configurable: true,
        get() {
          throw new DOMException("The operation is insecure.", "SecurityError");
        },
      });
      try {
        expect(beginSignIn()).toBeNull();
        expect(readExpectedSignIn()).toEqual({ status: "unavailable" });
        expect(() => clearExpectedSignIn()).not.toThrow();
        expect(() => settleExpectedSignIn({ userId: X, attempt: "e".repeat(32) })).not.toThrow();
      } finally {
        Object.defineProperty(window, "sessionStorage", original);
      }
    });

    it("keeps nothing if the record cannot be written after the login", () => {
      const attempt = beginSignIn()!;
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new DOMException("Quota exceeded.", "QuotaExceededError");
      });
      expect(expectSignIn(attempt, X)).toBe("unavailable");
      expect(readExpectedSignIn()).toEqual({ status: "none" });
    });

    it("reports a failed read as unavailable (the bootstrap then fails closed)", () => {
      vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
        throw new DOMException("The operation is insecure.", "SecurityError");
      });
      expect(readExpectedSignIn()).toEqual({ status: "unavailable" });
    });

    it("prefers this page load's copy, so a later read failure cannot lose it", () => {
      const attempt = signedIn(X);
      vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
        throw new DOMException("The operation is insecure.", "SecurityError");
      });
      expect(readExpectedSignIn()).toEqual({
        status: "expected",
        expectation: { userId: X, attempt },
      });
    });
  });
});
