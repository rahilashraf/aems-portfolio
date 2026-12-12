import { CSRF_HEADER, ensureCsrfToken } from "@/lib/api/csrf";
import { NetworkError, apiErrorFromResponse } from "@/lib/api/errors";

const LOGOUT_PATH = "/api/v1/auth/logout/";

/**
 * Server-side sign-out: `POST /api/v1/auth/logout/` with the HttpOnly refresh cookie (sent by the
 * browser) and the double-submit CSRF header. Django revokes the session and clears the cookie.
 * The response is always 204, also when the session had already expired or been revoked, so an
 * ended session signs out cleanly. Network failures and error responses are thrown: the session
 * may still be valid on the server, so the caller must not pretend it ended.
 */
export async function logout(): Promise<void> {
  const csrf = await ensureCsrfToken();
  let response: Response;
  try {
    response = await fetch(LOGOUT_PATH, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json", ...(csrf ? { [CSRF_HEADER]: csrf } : {}) },
    });
  } catch (error) {
    throw new NetworkError("The API could not be reached.", { cause: error });
  }
  if (!response.ok) throw await apiErrorFromResponse(response);
}
