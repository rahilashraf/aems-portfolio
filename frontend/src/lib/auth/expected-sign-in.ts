/**
 * The user a completed sign-in in this tab expects the session to belong to (R1b correction L7).
 *
 * Sign-in does not keep the login response's access token: the signed-in pages restore the
 * session from the browser's one refresh cookie. Another tab can sign in as someone else between
 * this tab's sign-in and that restore, and the cookie is then theirs. The sign-in therefore leaves
 * the user id the server returned for these credentials here, and the session bootstrap refuses a
 * session that belongs to anyone else instead of silently adopting it.
 *
 * The move from /sign-in to the signed-in pages is normally an in-app navigation, but Next.js
 * falls back to a full page load when the router's request fails or is not a router payload, when
 * the deployment changed, or when the server asks for one; the user may also reload a page that is
 * slow to appear. A full page load discards this module's memory, so the expectation is mirrored
 * in this tab's `sessionStorage` until the bootstrap settles it (security review L7, full-page
 * navigation; an explicitly authorised exception to "no browser storage", ADR-0020).
 *
 * What is stored, under one key: the user id from the login response, a random attempt id (so an
 * older sign-in or bootstrap can never clear or overwrite a newer one) and the time it was written.
 * No token, password, CSRF value, profile or organization is ever stored. The id is not a
 * credential and grants nothing: the bootstrap only compares it with the user the server verified
 * for the cookie's session, so a forged or stale record can at worst refuse a session, never
 * select or authorise one.
 *
 * Lifetime: written once the login succeeded, removed when a bootstrap settles it (session
 * matched, refused or absent), when a new sign-in begins, and on sign-out. A record left in
 * storage is honoured for {@link EXPECTED_SIGN_IN_TTL_MS} only and removed when read after that;
 * there is no timer. Within one page load the in-memory copy is used and does not expire, so
 * retrying a bootstrap that failed (network, server) still checks it.
 *
 * Storage failures fail closed: a sign-in does not start unless the record can be written (and for
 * a login whose record then cannot be written, revocation is attempted, best effort), and a
 * bootstrap that cannot read storage reports an error instead of restoring an unchecked session.
 */

const STORAGE_KEY = "aems.expectedSignIn";
const RECORD_VERSION = 1;

/**
 * How long a stored expectation is honoured after the login succeeded. The move to the signed-in
 * page and its bootstrap take seconds; five minutes covers a slow network, a fallback full page
 * load and a reload of a stalled page, while a record that was never settled (sign-in abandoned
 * before any signed-in page loaded, or copied into a tab opened from this one) stops affecting
 * restores soon after.
 */
export const EXPECTED_SIGN_IN_TTL_MS = 5 * 60_000;
/** A record written up to this far "in the future" (clock adjusted) is still accepted. */
const CLOCK_SKEW_MS = 60_000;

export interface ExpectedSignIn {
  /** The id of the user the login response named. */
  readonly userId: string;
  /** Identifies the sign-in attempt that wrote it. */
  readonly attempt: string;
}

export type ExpectedSignInRead =
  | { status: "none" }
  | { status: "expected"; expectation: ExpectedSignIn }
  /** Storage could not be read and this page load holds no expectation: nothing can be checked. */
  | { status: "unavailable" };

export type ExpectSignInResult = "recorded" | "superseded" | "unavailable";

/** The bootstrap cannot tell whether this tab has just signed in (its storage is unavailable). */
export class ExpectedSignInUnavailableError extends Error {
  constructor() {
    super("The browser's session storage is unavailable.");
    this.name = "ExpectedSignInUnavailableError";
  }
}

/** This page load's copy of the expectation. */
let current: ExpectedSignIn | null = null;
/** The sign-in attempt under way, if any: only it may record an expectation. */
let pendingAttempt: string | null = null;

function storage(): Storage {
  // Throws where site data is blocked (SecurityError) or storage is disabled.
  return window.sessionStorage;
}

function newAttemptId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

interface StoredRecord extends ExpectedSignIn {
  readonly createdAt: number;
}

function parse(raw: string | null): StoredRecord | null {
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const { v, userId, attempt, createdAt } = value as Record<string, unknown>;
  if (v !== RECORD_VERSION) return null;
  if (typeof userId !== "string" || userId.length === 0 || userId.length > 64) return null;
  if (typeof attempt !== "string" || !/^[0-9a-f]{32}$/.test(attempt)) return null;
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) return null;
  return { userId, attempt, createdAt };
}

function fresh(record: StoredRecord, now: number): boolean {
  return (
    record.createdAt <= now + CLOCK_SKEW_MS && now - record.createdAt <= EXPECTED_SIGN_IN_TTL_MS
  );
}

/** Remove the stored record (only `attempt`'s, if given). Storage failures are ignored. */
function removeStored(attempt?: string): void {
  try {
    const store = storage();
    if (attempt !== undefined && parse(store.getItem(STORAGE_KEY))?.attempt !== attempt) return;
    store.removeItem(STORAGE_KEY);
  } catch {
    // Unavailable: nothing can have been stored there either.
  }
}

/**
 * Called by the sign-in form before each attempt: forgets any earlier expectation and checks that
 * one can be stored. Returns the new attempt's id, or null if storage is unavailable (the sign-in
 * must then not start).
 */
export function beginSignIn(): string | null {
  current = null;
  pendingAttempt = null;
  try {
    const store = storage();
    store.removeItem(STORAGE_KEY);
    // Writable? Blocked site data, disabled storage and a full quota fail here, before any login.
    store.setItem(STORAGE_KEY, "");
    store.removeItem(STORAGE_KEY);
  } catch {
    return null;
  }
  pendingAttempt = newAttemptId();
  return pendingAttempt;
}

/**
 * Called by the sign-in form with the user id from the successful login response of `attempt`.
 * "superseded": a newer attempt began meanwhile and owns the expectation (nothing is recorded).
 * "unavailable": it could not be stored, and nothing is kept.
 */
export function expectSignIn(attempt: string, userId: string): ExpectSignInResult {
  if (attempt !== pendingAttempt) return "superseded";
  pendingAttempt = null;
  const record: StoredRecord = { userId, attempt, createdAt: Date.now() };
  try {
    storage().setItem(STORAGE_KEY, JSON.stringify({ v: RECORD_VERSION, ...record }));
  } catch {
    current = null;
    removeStored();
    return "unavailable";
  }
  current = { userId, attempt };
  return "recorded";
}

/** Called by the sign-in form when `attempt` failed: it leaves nothing behind. */
export function abandonSignIn(attempt: string): void {
  if (attempt === pendingAttempt) pendingAttempt = null;
}

/** Forget every expectation of this tab (sign-out). */
export function clearExpectedSignIn(): void {
  current = null;
  pendingAttempt = null;
  removeStored();
}

/**
 * The expectation a bootstrap starting now must check. This page load's copy comes first;
 * otherwise a fresh, well-formed stored record (left by a sign-in before a full page load) is
 * adopted. Stale and malformed records are removed and ignored.
 */
export function readExpectedSignIn(now: number = Date.now()): ExpectedSignInRead {
  if (current) return { status: "expected", expectation: current };
  let raw: string | null;
  try {
    raw = storage().getItem(STORAGE_KEY);
  } catch {
    return { status: "unavailable" };
  }
  if (raw === null) return { status: "none" };
  const record = parse(raw);
  if (!record || !fresh(record, now)) {
    removeStored();
    return { status: "none" };
  }
  current = { userId: record.userId, attempt: record.attempt };
  return { status: "expected", expectation: current };
}

/**
 * Called by the bootstrap once it has settled the expectation it read (session established,
 * refused or absent). An expectation of a newer attempt, set meanwhile, is kept.
 */
export function settleExpectedSignIn(expectation: ExpectedSignIn | null): void {
  if (expectation === null) return;
  if (current?.attempt === expectation.attempt) current = null;
  removeStored(expectation.attempt);
}
