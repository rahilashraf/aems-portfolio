import { cookies } from "next/headers";
import { type ReactNode } from "react";

import { OrganizationLayout } from "@/components/organizations/organization-layout";
import { SIDEBAR_COOKIE_NAME, sidebarDefaultOpen } from "@/lib/shell/sidebar-state";

export default async function OrganizationRouteLayout({
  params,
  children,
}: {
  params: Promise<{ orgId: string }>;
  children: ReactNode;
}) {
  const [{ orgId }, store] = await Promise.all([params, cookies()]);
  return (
    <OrganizationLayout
      organizationId={orgId}
      defaultSidebarOpen={sidebarDefaultOpen(store.get(SIDEBAR_COOKIE_NAME)?.value)}
    >
      {children}
    </OrganizationLayout>
  );
}
