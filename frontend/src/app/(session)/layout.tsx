import { type ReactNode } from "react";

import { SessionGate } from "@/components/session/session-gate";
import { SessionProvider } from "@/lib/auth/session";

/**
 * Signed-in routes. The session is restored in the browser from the HttpOnly refresh cookie
 * (access tokens never reach the server render), so protection is a client-side gate; the API
 * authorises every request.
 */
export default function SessionLayout({ children }: { children: ReactNode }) {
  return (
    <SessionProvider>
      <SessionGate>{children}</SessionGate>
    </SessionProvider>
  );
}
