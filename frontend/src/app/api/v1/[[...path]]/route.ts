import { type NextRequest } from "next/server";

import { parseServerEnv } from "@/lib/env";
import {
  MAX_REQUEST_BODY_BYTES,
  UPSTREAM_TIMEOUT_MS,
  downstreamResponseHeaders,
  proxyProblem,
  trustedClientAddress,
  upstreamRequestHeaders,
  upstreamUrl,
} from "@/lib/proxy/forward";

/**
 * Same-origin proxy for the Django API (ADR-0020 part 2): `/api/v1/*` on the frontend origin is
 * forwarded to `AEMS_API_ORIGIN` with the path, query, status, body and every Set-Cookie
 * preserved, so the refresh and CSRF cookies are first-party. Header rules live in
 * `@/lib/proxy/forward`.
 */
export const dynamic = "force-dynamic";

const env = parseServerEnv();

async function readBody(request: NextRequest): Promise<ArrayBuffer | null | "too-large"> {
  if (request.method === "GET" || request.method === "HEAD") return null;
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_REQUEST_BODY_BYTES) return "too-large";
  const body = await request.arrayBuffer();
  if (body.byteLength > MAX_REQUEST_BODY_BYTES) return "too-large";
  return body.byteLength ? body : null;
}

async function forward(request: NextRequest): Promise<Response> {
  const apiOrigin = env.AEMS_API_ORIGIN;
  if (!apiOrigin) {
    return proxyProblem(
      503,
      "api_not_configured",
      "Service Unavailable",
      "The API is not configured.",
    );
  }
  const target = upstreamUrl(apiOrigin, request.url);
  if (!target) return proxyProblem(404, "not_found", "Not Found", "Not found.");

  const body = await readBody(request);
  if (body === "too-large") {
    return proxyProblem(
      413,
      "payload_too_large",
      "Payload Too Large",
      "The request body is too large.",
    );
  }

  const headers = upstreamRequestHeaders(
    request.headers,
    trustedClientAddress(request.headers, env.AEMS_TRUSTED_PROXY_HOPS),
  );
  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method: request.method,
      headers,
      body,
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)]),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "TimeoutError") {
      return proxyProblem(
        504,
        "upstream_timeout",
        "Gateway Timeout",
        "The API did not respond in time.",
      );
    }
    return proxyProblem(502, "upstream_unavailable", "Bad Gateway", "The API is unavailable.");
  }
  return new Response(request.method === "HEAD" ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: downstreamResponseHeaders(upstream.headers, apiOrigin),
  });
}

export const GET = forward;
export const HEAD = forward;
export const POST = forward;
export const PUT = forward;
export const PATCH = forward;
export const DELETE = forward;
export const OPTIONS = forward;
