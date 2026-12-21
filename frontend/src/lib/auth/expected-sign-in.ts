/**
 * The user a completed sign-in in this tab expects the session to belong to (R1b correction L7).
 *
 * Sign-in does not keep the login response's access token: the signed-in pages restore the
 * session from the browser's one refresh cookie. Another tab can sign in as someone else between
 * this tab's sign-in and that restore, and the cookie is then theirs. The sign-in therefore leaves
 * the user id the server returned for these credentials here, and the session bootstrap refuses a
 * session that belongs to anyone else instead of silently adopting it.
 *
 * Held only in this module's memory: it survives the in-app navigation from /sign-in to the
 * signed-in pages (which mounts a new SessionProvider) but not a reload, and it is never written
 * to storage, a cookie, a URL or a cross-tab message. It is a user id, not a credential.
 */
let expected: string | null = null;

/** Called by the sign-in form before each attempt, so a failed attempt leaves nothing behind. */
export function clearExpectedSignIn(): void {
  expected = null;
}

/** Called by the sign-in form with the user id from the successful login response. */
export function expectSignIn(userId: string): void {
  expected = userId;
}

/** The expectation a bootstrap starting now must check, or null (an ordinary restore). */
export function expectedSignIn(): string | null {
  return expected;
}

/**
 * Called by the bootstrap once it has settled the expectation it read (session established,
 * refused or absent). A newer expectation set meanwhile is kept.
 */
export function settleExpectedSignIn(userId: string | null): void {
  if (userId !== null && expected === userId) expected = null;
}
