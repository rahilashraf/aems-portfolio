import { apiRequest } from "./http";
import {
  myOrganizationPageSchema,
  organizationMembershipSchema,
  organizationSchema,
  userSchema,
} from "./schemas";

/**
 * The only backend endpoints the FE-1B pages call (all in docs/api/openapi.yaml). Session
 * endpoints (CSRF and token refresh) live in `@/lib/auth/refresh`.
 */

/** Organizations per chooser page; the organization switcher asks for up to 100. */
export const CHOOSER_PAGE_SIZE = 12;
export const SWITCHER_PAGE_SIZE = 100;

export function getCurrentUser(signal?: AbortSignal) {
  return apiRequest("/auth/me/", { schema: userSchema, ...(signal ? { signal } : {}) });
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
