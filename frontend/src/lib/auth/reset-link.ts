/**
 * The password reset link is `/reset-password#uid=<uid>&token=<token>` (backend
 * `PASSWORD_RESET_URL_TEMPLATE`). The credentials travel in the fragment, which browsers never
 * send to servers or in Referer headers. The page reads them once, removes the fragment from the
 * address bar and history entry, and keeps them only in memory (never in storage or the query).
 */
export interface ResetLink {
  uid: string;
  token: string;
}

// The backend's documented limits (PasswordResetConfirmRequest): uid ≤ 64, token ≤ 128.
const UID = /^[A-Za-z0-9_-]{1,64}$/;
const TOKEN = /^[A-Za-z0-9_-]{1,128}$/;

export function parseResetFragment(hash: string): ResetLink | null {
  const fragment = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!fragment || fragment.length > 512) return null;
  const params = new URLSearchParams(fragment);
  const uid = params.get("uid");
  const token = params.get("token");
  if (!uid || !token || !UID.test(uid) || !TOKEN.test(token)) return null;
  return { uid, token };
}

/** Read the link from the current URL and remove the fragment without adding a history entry. */
export function consumeResetFragment(): ResetLink | null {
  const link = parseResetFragment(window.location.hash);
  if (window.location.hash) {
    window.history.replaceState(
      window.history.state,
      "",
      `${window.location.pathname}${window.location.search}`,
    );
  }
  return link;
}
