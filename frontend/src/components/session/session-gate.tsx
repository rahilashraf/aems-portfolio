"use client";

import { useRouter } from "next/navigation";
import { useEffect, type ReactNode } from "react";

import { ErrorState } from "@/components/feedback/error-state";
import { SessionSplash } from "@/components/feedback/session-splash";
import { errorReference } from "@/lib/api/errors";
import { ExpectedSignInUnavailableError } from "@/lib/auth/expected-sign-in";
import { withNext } from "@/lib/auth/redirect";
import { useSession, type UnauthenticatedReason } from "@/lib/auth/session";

export const SIGNED_OUT_PATH = "/signed-out";

/**
 * Where an unauthenticated tab goes: /signed-out, carrying the page it was on (`?next=`) so that
 * signing in returns there, unless the user signed out deliberately or the browser's session now
 * belongs to another account (that page was the previous user's; the page then says why, with
 * `reason=switched` and nothing about either account). The path is validated again wherever it is
 * read (`safeNextPath`).
 */
export function signedOutDestination(reason: UnauthenticatedReason, currentPath: string): string {
  if (reason === "switched") return `${SIGNED_OUT_PATH}?reason=switched`;
  return reason === "signed-out" ? SIGNED_OUT_PATH : withNext(SIGNED_OUT_PATH, currentPath);
}

/**
 * Renders its children only for an authenticated session. While the session is restored it shows
 * the splash; without a session it goes to /signed-out. The API still authorises every request.
 */
export function SessionGate({ children }: { children: ReactNode }) {
  const { state, retry } = useSession();
  const router = useRouter();
  const reason = state.status === "unauthenticated" ? state.reason : null;

  useEffect(() => {
    if (!reason) return;
    const { pathname, search } = window.location;
    router.replace(signedOutDestination(reason, `${pathname}${search}`));
  }, [reason, router]);

  if (state.status === "authenticated") return children;
  if (state.status === "error") {
    return (
      <main id="main" tabIndex={-1} className="mx-auto flex min-h-svh max-w-md items-center px-4">
        <ErrorState
          title="AEMS is unavailable"
          description={
            state.error instanceof ExpectedSignInUnavailableError
              ? "Your session could not be restored because this browser is blocking the site storage AEMS needs. Allow site data for AEMS and try again."
              : "Your session could not be restored. Check your connection and try again."
          }
          requestId={errorReference(state.error)}
          onRetry={retry}
          className="w-full"
        />
      </main>
    );
  }
  return (
    <SessionSplash
      label={state.status === "bootstrapping" ? "Restoring your session" : "Signing out"}
    />
  );
}
