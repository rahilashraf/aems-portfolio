import { describe, expect, it } from "vitest";

import {
  ApiContractError,
  ApiError,
  NetworkError,
  apiErrorFromResponse,
  errorReference,
  isApiError,
} from "./errors";

function problemResponse(body: unknown, init: ResponseInit = {}) {
  return new Response(JSON.stringify(body), {
    status: 400,
    ...init,
    headers: { "content-type": "application/problem+json", ...(init.headers ?? {}) },
  });
}

describe("apiErrorFromResponse", () => {
  it("maps Problem Details, field errors and the request id", async () => {
    const error = await apiErrorFromResponse(
      problemResponse({
        type: "about:blank",
        title: "Bad Request",
        status: 400,
        detail: "The request contains invalid data.",
        code: "validation_error",
        request_id: "req-1",
        errors: [
          { detail: "Too long.", code: "max_length", pointer: "#/name" },
          { detail: "Must be a positive integer.", code: "invalid", parameter: "page" },
        ],
      }),
    );
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      status: 400,
      code: "validation_error",
      title: "Bad Request",
      detail: "The request contains invalid data.",
      requestId: "req-1",
      retryAfter: null,
      fieldErrors: [
        { detail: "Too long.", code: "max_length", pointer: "#/name" },
        { detail: "Must be a positive integer.", code: "invalid", parameter: "page" },
      ],
    });
  });

  it("reads Retry-After in seconds or as an HTTP date", async () => {
    const body = {
      type: "about:blank",
      title: "Too Many Requests",
      status: 429,
      detail: "Too many requests.",
      code: "throttled",
      request_id: null,
    };
    const seconds = await apiErrorFromResponse(
      problemResponse(body, {
        status: 429,
        headers: { "retry-after": "120", "x-request-id": "h" },
      }),
    );
    expect(seconds.retryAfter).toBe(120);
    expect(seconds.requestId).toBe("h"); // falls back to the header when the body has none
    const date = new Date(Date.now() + 30_000).toUTCString();
    const dated = await apiErrorFromResponse(
      problemResponse(body, { status: 429, headers: { "retry-after": date } }),
    );
    expect(dated.retryAfter).toBeGreaterThan(25);
    expect(dated.retryAfter).toBeLessThanOrEqual(30);
    const invalid = await apiErrorFromResponse(
      problemResponse(body, { status: 429, headers: { "retry-after": "soon" } }),
    );
    expect(invalid.retryAfter).toBeNull();
  });

  it("never exposes a non-Problem body", async () => {
    const error = await apiErrorFromResponse(
      new Response("<html>Traceback: secret</html>", {
        status: 502,
        statusText: "Bad Gateway",
        headers: { "x-request-id": "r" },
      }),
    );
    expect(error).toMatchObject({
      status: 502,
      code: "unexpected_response",
      title: "Bad Gateway",
      detail: "The request could not be completed.",
      requestId: "r",
    });
    expect(JSON.stringify(error)).not.toContain("secret");
    const untitled = await apiErrorFromResponse(new Response("", { status: 500 }));
    expect(untitled.title).toBe("Error");
  });
});

describe("helpers", () => {
  const error = new ApiError({
    status: 404,
    code: "not_found",
    title: "Not Found",
    detail: "x",
    requestId: "q",
  });

  it("isApiError optionally checks the status", () => {
    expect(isApiError(error)).toBe(true);
    expect(isApiError(error, 404)).toBe(true);
    expect(isApiError(error, 403)).toBe(false);
    expect(isApiError(new Error("x"))).toBe(false);
  });

  it("errorReference returns the request id for API and contract errors only", () => {
    expect(errorReference(error)).toBe("q");
    expect(errorReference(new ApiContractError("/x/", "c"))).toBe("c");
    expect(errorReference(new NetworkError("offline"))).toBeNull();
    expect(errorReference("nope")).toBeNull();
  });
});
