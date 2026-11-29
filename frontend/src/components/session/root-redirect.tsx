"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

import { SessionSplash } from "@/components/feedback/session-splash";
import { organizationPath } from "@/lib/org/ids";
import { readLastOrganization } from "@/lib/org/last-organization";

/** "/": return to the last organization opened in this browser, otherwise the chooser. */
export function RootRedirect() {
  const router = useRouter();
  useEffect(() => {
    const last = readLastOrganization();
    router.replace(last ? organizationPath(last) : "/organizations");
  }, [router]);
  return <SessionSplash label="Opening AEMS" />;
}
