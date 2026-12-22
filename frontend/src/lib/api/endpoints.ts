import { apiRequest } from "./http";
import {
  authSessionPageSchema,
  detailSchema,
  loginResponseSchema,
  myOrganizationPageSchema,
  noContentSchema,
  organizationMembershipSchema,
  organizationSchema,
  revokedCountSchema,
  tokenResponseSchema,
  userSchema,
} from "./schemas";

/**
 * The only backend endpoints the frontend calls (all in docs/api/openapi.yaml). The session
 * endpoints (CSRF and token refresh, with the refresh cookie; logout, with a bearer token only)
 * live in `@/lib/auth/refresh` and `@/lib/auth/logout`.
 */

/** Organizations per chooser page; the organization switcher asks for up to 100. */
export const CHOOSER_PAGE_SIZE = 12;
export const SWITCHER_PAGE_SIZE = 100;

export function getCurrentUser(signal?: AbortSignal) {
  return apiRequest("/auth/me/", { schema: userSchema, ...(signal ? { signal } : {}) });
}

/**
 * The user a specific access token belongs to, as the API reports it (`GET /auth/me/` with that
 * token only). The session uses it to verify a rotated token before adopting it.
 */
export function getTokenUser(accessToken: string, signal?: AbortSignal) {
  return apiRequest("/auth/me/", {
    schema: userSchema,
    bearer: accessToken,
    ...(signal ? { signal } : {}),
  });
}

export function listMyOrganizations(page: number, pageSize: number, signal?: AbortSignal) {
  const query = new URLSearchParams({ page: String(page), page_size: String(pageSize) });
  return apiRequest(`/organizations/?${query}`, {
    schema: myOrganizationPageSchema,
    ...(signal ? { signal } : {}),
  });
}

export function getOrganization(organizationId: string, signal?: AbortSignal) {
  return apiRequest(`/organizations/${encodeURIComponent(organizationId)}/`, {
    schema: organizationSchema,
    ...(signal ? { signal } : {}),
  });
}

export function getOrganizationMembership(organizationId: string, signal?: AbortSignal) {
  return apiRequest(`/organizations/${encodeURIComponent(organizationId)}/me/`, {
    schema: organizationMembershipSchema,
    ...(signal ? { signal } : {}),
  });
}

/*
 * Authentication and account endpoints (R1b). Passwords travel only in JSON request bodies to
 * same-origin `/api/v1/` paths; they are never put in URLs, stored or logged. Sign-out is in
 * `@/lib/auth/logout`, which must verify whose session the shared refresh cookie holds first.
 */

/** Sessions per page on the session management page (the API maximum). */
export const SESSIONS_PAGE_SIZE = 100;

/**
 * Sign in. Sets the HttpOnly refresh cookie; the returned access token is not kept, because the
 * signed-in pages restore their session from that cookie (one token holder: SessionProvider).
 */
export function login(credentials: { email: string; password: string }) {
  return apiRequest("/auth/login/", {
    method: "POST",
    body: credentials,
    schema: loginResponseSchema,
    authenticated: false,
  });
}

/** Always 202 with the same text, whether or not the account exists (no enumeration). */
export function requestPasswordReset(email: string) {
  return apiRequest("/auth/password/reset/", {
    method: "POST",
    body: { email },
    schema: detailSchema,
    authenticated: false,
  });
}

/** Completes a reset from the emailed link's `uid` and `token`; revokes every session. */
export function confirmPasswordReset(input: { uid: string; token: string; new_password: string }) {
  return apiRequest("/auth/password/reset/confirm/", {
    method: "POST",
    body: input,
    schema: noContentSchema,
    authenticated: false,
  });
}

/**
 * Change the signed-in user's password. The backend revokes every session (all devices) and
 * returns a new access token and refresh cookie for this browser.
 */
export function changePassword(input: { current_password: string; new_password: string }) {
  return apiRequest("/auth/password/change/", {
    method: "POST",
    body: input,
    schema: tokenResponseSchema,
  });
}

export function listSessions(signal?: AbortSignal) {
  const query = new URLSearchParams({ page_size: String(SESSIONS_PAGE_SIZE) });
  return apiRequest(`/auth/sessions/?${query}`, {
    schema: authSessionPageSchema,
    ...(signal ? { signal } : {}),
  });
}

/** Revoke every other session of the signed-in user; this one stays. */
export function revokeOtherSessions() {
  return apiRequest("/auth/sessions/revoke-others/", {
    method: "POST",
    schema: revokedCountSchema,
  });
}
