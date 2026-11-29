import { SearchX } from "lucide-react";
import Link from "next/link";

import { EmptyState } from "@/components/feedback/empty-state";
import { Button } from "@/components/ui/button";

/**
 * The single view for an organization the caller cannot open. A malformed id, an unknown
 * organization, one the caller is not a member of and a closed one all render exactly this, so
 * the page reveals nothing about which organizations exist.
 */
export function OrganizationNotFound() {
  return (
    <main
      id="main"
      tabIndex={-1}
      className="mx-auto flex min-h-svh max-w-lg items-center px-4 outline-none"
    >
      <div className="w-full">
        <EmptyState
          icon={SearchX}
          title="Organization not found"
          headingLevel="h1"
          description="This organization doesn't exist or you don't have access to it."
          action={
            <Button asChild variant="outline">
              <Link href="/organizations">View your organizations</Link>
            </Button>
          }
        />
      </div>
    </main>
  );
}
