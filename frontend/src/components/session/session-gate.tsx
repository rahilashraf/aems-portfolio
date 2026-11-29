"use client";

import { useRouter } from "next/navigation";
import { useEffect, type ReactNode } from "react";

import { ErrorState } from "@/components/feedback/error-state";
import { SessionSplash } from "@/components/feedback/session-splash";
import { errorReference } from "@/lib/api/errors";
import { useSession } from "@/lib/auth/session";

export const SIGNED_OUT_PATH = "/signed-out";

/**
 * Renders its children only for an authenticated session. While the session is restored it shows
 * the splash; without a session it goes to /signed-out. The API still authorises every request.
 */
export function SessionGate({ children }: { children: ReactNode }) {
  const { state, retry } = useSession();
  const router = useRouter();

  useEffect(() => {
    if (state.status === "unauthenticated") router.replace(SIGNED_OUT_PATH);
  }, [state.status, router]);

  if (state.status === "authenticated") return children;
  if (state.status === "error") {
    return (
      <main id="main" tabIndex={-1} className="mx-auto flex min-h-svh max-w-md items-center px-4">
        <ErrorState
          title="AEMS is unavailable"
          description="Your session could not be restored. Check your connection and try again."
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
