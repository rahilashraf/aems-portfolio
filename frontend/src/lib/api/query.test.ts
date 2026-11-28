import { describe, expect, it } from "vitest";

import { ApiContractError, ApiError, NetworkError } from "./errors";
import { MAX_QUERY_RETRIES, createQueryClient, queryKeys, retryDelay, shouldRetry } from "./query";

const apiError = (status: number) =>
  new ApiError({ status, code: "x", title: "x", detail: "x", requestId: null });

describe("retry policy", () => {
  it("retries network errors and 5xx at most twice", () => {
    expect(shouldRetry(0, new NetworkError("offline"))).toBe(true);
    expect(shouldRetry(1, apiError(503))).toBe(true);
    expect(shouldRetry(MAX_QUERY_RETRIES, apiError(500))).toBe(false);
  });

  it("never retries client errors, throttling or contract errors", () => {
    for (const status of [400, 401, 403, 404, 429])
      expect(shouldRetry(0, apiError(status))).toBe(false);
    expect(shouldRetry(0, new ApiContractError("/x/", null))).toBe(false);
    expect(shouldRetry(0, new Error("render"))).toBe(false);
  });

  it("backs off exponentially, capped", () => {
    expect([0, 1, 2, 5].map(retryDelay)).toEqual([1000, 2000, 4000, 8000]);
  });

  it("configures queries and never retries mutations", () => {
    const defaults = createQueryClient().getDefaultOptions();
    expect(defaults.queries?.staleTime).toBe(30_000);
    expect(defaults.queries?.retry).toBe(shouldRetry);
    expect(defaults.queries?.refetchOnWindowFocus).toBe(false);
    expect(defaults.mutations?.retry).toBe(false);
  });
});

describe("queryKeys", () => {
  it("keys every resource the pages cache", () => {
    expect(queryKeys.currentUser()).toEqual(["me"]);
    expect(queryKeys.organizations(2, 12)).toEqual(["organizations", { page: 2, pageSize: 12 }]);
    expect(queryKeys.organization("o")).toEqual(["organization", "o"]);
    expect(queryKeys.organizationMembership("o")).toEqual(["organization", "o", "me"]);
  });
});
