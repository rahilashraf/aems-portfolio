"use client";

import { useQuery } from "@tanstack/react-query";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useMemo, type ReactNode } from "react";

import { ErrorState } from "@/components/feedback/error-state";
import { SessionSplash } from "@/components/feedback/session-splash";
import { AppShell } from "@/components/shell/app-shell";
import {
  SWITCHER_PAGE_SIZE,
  getOrganizationMembership,
  listMyOrganizations,
} from "@/lib/api/endpoints";
import { errorReference, isApiError } from "@/lib/api/errors";
import { queryKeys } from "@/lib/api/query";
import { useCurrentUser } from "@/lib/auth/session";
import { filterNavigation, organizationNavigation } from "@/lib/navigation/nav";
import { type BreadcrumbItem } from "@/lib/navigation/types";
import { isOrganizationId, organizationPath } from "@/lib/org/ids";
import { forgetOrganization, rememberOrganization } from "@/lib/org/last-organization";
import { OrganizationProvider } from "@/lib/org/organization-context";
import { createPermissionChecker } from "@/lib/permissions";
import { shellOrganization, shellUser } from "@/lib/shell/from-api";

import { OrganizationNotFound } from "./organization-not-found";

/** Pages inside an organization, by path suffix (FE-1B ships the overview only). */
const PAGE_TITLES: Record<string, string> = { "": "Overview" };

/**
 * `/o/[orgId]/*`. Validates the id, loads the caller's membership (`/me/`) and renders the
 * application shell around the page. Every way of not being allowed in renders the same
 * not-found view.
 */
export function OrganizationLayout({
  organizationId,
  defaultSidebarOpen,
  children,
}: {
  organizationId: string;
  defaultSidebarOpen: boolean;
  children: ReactNode;
}) {
  const valid = isOrganizationId(organizationId);
  if (!valid) return <OrganizationNotFound />;
  return (
    <OrganizationScope organizationId={organizationId} defaultSidebarOpen={defaultSidebarOpen}>
      {children}
    </OrganizationScope>
  );
}

function OrganizationScope({
  organizationId,
  defaultSidebarOpen,
  children,
}: {
  organizationId: string;
  defaultSidebarOpen: boolean;
  children: ReactNode;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const user = useCurrentUser();
  const membership = useQuery({
    queryKey: queryKeys.organizationMembership(organizationId),
    queryFn: ({ signal }) => getOrganizationMembership(organizationId, signal),
  });
  const organizations = useQuery({
    queryKey: queryKeys.organizations(1, SWITCHER_PAGE_SIZE),
    queryFn: ({ signal }) => listMyOrganizations(1, SWITCHER_PAGE_SIZE, signal),
    enabled: membership.isSuccess,
  });

  const denied =
    membership.isError && (isApiError(membership.error, 404) || isApiError(membership.error, 403));

  useEffect(() => {
    if (membership.isSuccess) rememberOrganization(organizationId);
    if (denied) forgetOrganization(organizationId);
  }, [membership.isSuccess, denied, organizationId]);

  const basePath = organizationPath(organizationId);
  const pageTitle = PAGE_TITLES[pathname.slice(basePath.length).replace(/\/$/, "")] ?? "Overview";
  const navigation = useMemo(
    () =>
      filterNavigation(
        organizationNavigation(basePath),
        createPermissionChecker(membership.data?.permissions ?? []),
      ),
    [basePath, membership.data?.permissions],
  );

  if (membership.isPending) return <SessionSplash label="Opening organization" />;
  if (denied) return <OrganizationNotFound />;
  if (membership.isError) {
    return (
      <main id="main" tabIndex={-1} className="mx-auto flex min-h-svh max-w-md items-center px-4">
        <ErrorState
          description="This organization could not be loaded."
          requestId={errorReference(membership.error)}
          onRetry={() => void membership.refetch()}
          className="w-full"
        />
      </main>
    );
  }

  const current = shellOrganization(membership.data.organization);
  const listed = organizations.data?.results.map((entry) => shellOrganization(entry.organization));
  const switcherOrganizations = listed?.some((entry) => entry.id === current.id)
    ? listed
    : [current, ...(listed ?? [])];
  const breadcrumbs: BreadcrumbItem[] = [
    { label: current.name, href: basePath },
    { label: pageTitle },
  ];
  const more = organizations.data
    ? organizations.data.count > organizations.data.results.length
    : false;

  return (
    <OrganizationProvider membership={membership.data}>
      <AppShell
        user={shellUser(user)}
        organization={current}
        organizations={switcherOrganizations}
        navigation={navigation}
        onSelectOrganization={(id) => {
          if (id !== organizationId) router.push(organizationPath(id));
        }}
        {...(more ? { allOrganizationsHref: "/organizations" } : {})}
        breadcrumbs={breadcrumbs}
        defaultSidebarOpen={defaultSidebarOpen}
      >
        {children}
      </AppShell>
    </OrganizationProvider>
  );
}
