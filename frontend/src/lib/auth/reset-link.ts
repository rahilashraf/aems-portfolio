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

/**
 * Whether a fragment is a reset link at all, valid or not (it names a `uid` or a `token`). Other
 * fragments are in-page navigation, such as the skip link's `#main`, and never replace a link the
 * page has already accepted.
 */
export function isResetFragment(hash: string): boolean {
  const fragment = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!fragment) return false;
  const params = new URLSearchParams(fragment);
  return params.has("uid") || params.has("token");
}

/**
 * Read the link from the current URL and remove the fragment without adding a history entry.
 *
 * Next.js (16.4) patches `history.replaceState` so that the router adopts the new URL as its own
 * (canonical) URL, unless the state passed is the router's own (`__NA`). The router writes its
 * canonical URL back to the address bar on every later update (`router.refresh()`, a server
 * action), so a fragment it still holds comes back. Two things are needed, and both were verified
 * in a real browser (e2e/account.spec.ts):
 * - the state passed is `null`, never `history.state` (which carries `__NA`);
 * - the call is repeated once the current render's effects have run: on the first load this
 *   runs in a child effect, before the router (a parent) has patched the History API, and the
 *   unpatched call clears only the address bar. The repeat is skipped if the page moved on.
 */
export function consumeResetFragment(): ResetLink | null {
  const link = parseResetFragment(window.location.hash);
  if (window.location.hash) {
    const clean = `${window.location.pathname}${window.location.search}`;
    window.history.replaceState(null, "", clean);
    setTimeout(() => {
      if (`${window.location.pathname}${window.location.search}` === clean) {
        window.history.replaceState(null, "", clean);
      }
    }, 0);
  }
  return link;
}
