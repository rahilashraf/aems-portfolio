import { NextResponse, type NextRequest } from "next/server";

import { contentSecurityPolicy, createNonce } from "@/lib/csp";

/**
 * Next.js request proxy (formerly middleware), for pages only:
 * - a fresh CSP nonce on every page response (Next.js applies it to its own scripts);
 * - canonical page URLs without a trailing slash. API paths keep theirs (see next.config.ts)
 *   and are excluded below, as are static assets.
 */
export function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  if (pathname.length > 1 && pathname.endsWith("/")) {
    // A plain URL: NextURL would re-apply the trailing slash it parsed.
    const canonical = new URL((pathname.replace(/\/+$/, "") || "/") + search, request.url);
    return NextResponse.redirect(canonical, 308);
  }

  const nonce = createNonce();
  const policy = contentSecurityPolicy(nonce, process.env.NODE_ENV === "development");
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("content-security-policy", policy);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("content-security-policy", policy);
  return response;
}

export const config = {
  matcher: [
    {
      source: "/((?!api/|_next/static|_next/image|favicon.ico|robots.txt).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
