import { getTokenUser } from "@/lib/api/endpoints";
import { ApiError, NetworkError, apiErrorFromResponse } from "@/lib/api/errors";

import { rotateRefreshToken } from "./refresh";

const LOGOUT_PATH = "/api/v1/auth/logout/";

/**
 * Revoke exactly the session an access token belongs to: `POST /api/v1/auth/logout/` with the
 * bearer token and **no cookies** (`credentials: "omit"`). Without the refresh cookie the backend
 * identifies the session by the token's signed `sid` and `sub` alone (no CSRF check applies), and
 * the browser ignores the response's cookie-clearing header, so the browser's refresh cookie, which
 * may belong to another user by now, is neither used nor touched. A token whose session has already
 * ended revokes nothing; the response is 204 either way. Network failures and error responses are
 * thrown: the session may still be valid on the server.
 */
export async function revokeSession(accessToken: string): Promise<void> {
  let response: Response;
  try {
    response = await fetch(LOGOUT_PATH, {
      method: "POST",
      credentials: "omit",
      cache: "no-store",
      headers: { Accept: "application/json", Authorization: `Bearer ${accessToken}` },
    });
  } catch (error) {
    throw new NetworkError("The API could not be reached.", { cause: error });
  }
  if (!response.ok) throw await apiErrorFromResponse(response);
}

/**
 * What a sign-out ended: `"browser"` when the browser's refresh cookie held this tab's user's
 * session (now revoked and cleared, or already over), so every tab of the browser is signed out;
 * `"tab"` when the cookie belongs to another user, whose session is left untouched, so only this
 * tab is signed out and nothing is announced.
 */
export type SignOutScope = "browser" | "tab";

/**
 * Server-side sign-out of a tab bound to `user` (R1b, M1). Must run under the cross-tab refresh
 * lock, so that no other tab of this browser rotates the cookie or signs in meanwhile.
 *
 * The browser has one refresh cookie for every tab, and it may belong to another user who signed
 * in elsewhere since this tab last checked. A cookie-identified logout would revoke whichever
 * session the cookie holds, so it is never used. Instead:
 * 1. The cookie is rotated and the new token's user is verified by the server (`GET /auth/me/`).
 * 2. Only sessions proven to be this tab's user's are revoked, each by its own bearer token:
 *    the cookie's session when its user is `user`, and the tab's own session (`ownToken`). The
 *    revocation names the session by the verified token itself, so a cookie that changes after
 *    the check cannot redirect it to another session.
 * 3. A revoked cookie session is cleared by one more refresh, which the server rejects (and the
 *    rejection clears the cookie). Should the cookie have changed meanwhile, that refresh merely
 *    rotates it: nothing is revoked.
 * Failures before any revocation are thrown and leave everything as it was.
 */
export async function signOutSession({
  ownToken,
  user,
}: {
  /** The tab's own unexpired access token, if it holds one. */
  ownToken: string | null;
  /** The user the tab is bound to. */
  user: string | null;
}): Promise<SignOutScope> {
  const probe = await rotateRefreshToken();
  let owner: string | null = null;
  if (probe) {
    try {
      owner = (await getTokenUser(probe.access_token)).id;
    } catch (error) {
      // Rejected at once: the cookie's session has just ended. Anything else is thrown.
      if (!(error instanceof ApiError && error.status === 401)) throw error;
    }
  }
  const cookieIsOurs = probe !== null && owner !== null && owner === user;
  if (cookieIsOurs) await revokeSession(probe.access_token);
  if (ownToken && !(cookieIsOurs && sameSession(ownToken, probe.access_token))) {
    await revokeSession(ownToken);
  }
  if (cookieIsOurs || (probe !== null && owner === null)) {
    // The cookie now names a revoked session: a refresh is rejected and clears it.
    await rotateRefreshToken().catch(() => null);
  }
  // No session behind the cookie (`probe` null) or ours: the browser is signed out.
  return probe === null || owner === null || cookieIsOurs ? "browser" : "tab";
}

/**
 * Whether two access tokens name the same session (`sid` claim). Read without verification, and
 * used only to skip a redundant revocation: when the claim cannot be read, the tokens are treated
 * as different and both are revoked.
 */
function sameSession(a: string, b: string): boolean {
  if (a === b) return true;
  const first = sessionClaim(a);
  return first !== null && first === sessionClaim(b);
}

function sessionClaim(token: string): string | null {
  const payload = token.split(".")[1];
  if (!payload) return null;
  try {
    const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
    const sid = (JSON.parse(json) as { sid?: unknown }).sid;
    return typeof sid === "string" ? sid : null;
  } catch {
    return null;
  }
}
