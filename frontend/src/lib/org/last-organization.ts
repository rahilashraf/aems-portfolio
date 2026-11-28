import { isOrganizationId } from "./ids";

/**
 * The last organization opened in this browser, so "/" can return to it. Only the id is kept
 * (never a token or organization data), and only a well-formed UUID is ever read back.
 */
export const LAST_ORGANIZATION_KEY = "aems.lastOrganization";

export function readLastOrganization(): string | null {
  try {
    const value = window.localStorage.getItem(LAST_ORGANIZATION_KEY);
    return isOrganizationId(value) ? value : null;
  } catch {
    return null;
  }
}

export function rememberOrganization(organizationId: string): void {
  try {
    window.localStorage.setItem(LAST_ORGANIZATION_KEY, organizationId);
  } catch {
    // Storage unavailable (private mode, quota): "/" falls back to the chooser.
  }
}

export function forgetOrganization(organizationId?: string): void {
  try {
    if (!organizationId || window.localStorage.getItem(LAST_ORGANIZATION_KEY) === organizationId) {
      window.localStorage.removeItem(LAST_ORGANIZATION_KEY);
    }
  } catch {
    // Nothing to forget.
  }
}
