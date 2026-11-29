import { CSRF_HEADER, ensureCsrfToken } from "@/lib/api/csrf";
import { NetworkError, apiErrorFromResponse } from "@/lib/api/errors";
import { tokenResponseSchema, type TokenResponse } from "@/lib/api/schemas";
import { ApiContractError } from "@/lib/api/errors";

const REFRESH_PATH = "/api/v1/auth/token/refresh/";

/**
 * One refresh-token rotation: `POST /api/v1/auth/token/refresh/` with the HttpOnly refresh cookie
 * (sent by the browser) and the double-submit CSRF header. Resolves to the new access token, or
 * null when the session has ended (401: expired, revoked or reused). Network failures and other
 * errors are thrown, because they do not prove the session ended.
 */
export async function rotateRefreshToken(): Promise<TokenResponse | null> {
  const csrf = await ensureCsrfToken();
  let response: Response;
  try {
    response = await fetch(REFRESH_PATH, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json", ...(csrf ? { [CSRF_HEADER]: csrf } : {}) },
    });
  } catch (error) {
    throw new NetworkError("The API could not be reached.", { cause: error });
  }
  if (response.status === 401) return null;
  if (!response.ok) throw await apiErrorFromResponse(response);
  const parsed = tokenResponseSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success)
    throw new ApiContractError(REFRESH_PATH, response.headers.get("x-request-id"));
  return parsed.data;
}
