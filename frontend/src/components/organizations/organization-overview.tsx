"use client";

import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";

import { ErrorState } from "@/components/feedback/error-state";
import { LoadingState } from "@/components/feedback/loading-state";
import { PermissionDenied } from "@/components/feedback/permission-denied";
import { PageHeader } from "@/components/page/page-header";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { getOrganization } from "@/lib/api/endpoints";
import { errorReference, isApiError } from "@/lib/api/errors";
import { queryKeys } from "@/lib/api/query";
import { documentTitle } from "@/lib/navigation/breadcrumbs";
import { useOrganization } from "@/lib/org/organization-context";
import { organizationTypeLabel } from "@/lib/shell/format";

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "long" });

/** `/o/[orgId]`: read-only organization overview (profile and the caller's access). */
export function OrganizationOverview() {
  const { organization } = useOrganization();
  useEffect(() => {
    document.title = documentTitle("Overview", organization.name);
  }, [organization.name]);

  return (
    <>
      <PageHeader title="Overview" description={organization.name} />
      <div className="grid gap-6 lg:grid-cols-2">
        <ProfileCard />
        <AccessCard />
      </div>
    </>
  );
}

function ProfileCard() {
  const { organization, can } = useOrganization();
  const allowed = can("organization.view");
  const profile = useQuery({
    queryKey: queryKeys.organization(organization.id),
    queryFn: ({ signal }) => getOrganization(organization.id, signal),
    enabled: allowed,
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2 className="text-base">Organization profile</h2>
        </CardTitle>
        <CardDescription>
          Details maintained by your organization&apos;s administrators.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {!allowed || (profile.isError && isApiError(profile.error, 403)) ? (
          <PermissionDenied
            title="You can't view the organization profile"
            description="Viewing it requires the organization.view permission."
          />
        ) : profile.isPending ? (
          <LoadingState label="Loading organization profile" variant="card" />
        ) : profile.isError ? (
          <ErrorState
            description="The organization profile could not be loaded."
            requestId={errorReference(profile.error)}
            onRetry={() => void profile.refetch()}
          />
        ) : (
          <dl className="grid gap-x-6 gap-y-4 sm:grid-cols-[max-content_1fr]">
            <Detail term="Name">{profile.data.name}</Detail>
            <Detail term="Type">{organizationTypeLabel(profile.data.organization_type)}</Detail>
            <Detail term="Identifier">
              <span className="font-mono text-xs">{profile.data.slug}</span>
            </Detail>
            <Detail term="Time zone">{profile.data.timezone}</Detail>
          </dl>
        )}
      </CardContent>
    </Card>
  );
}

function AccessCard() {
  const { membership, roles, permissions } = useOrganization();
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2 className="text-base">Your access</h2>
        </CardTitle>
        <CardDescription>Your membership, roles and the permissions they grant.</CardDescription>
      </CardHeader>
      <CardContent>
        <dl className="grid gap-x-6 gap-y-4 sm:grid-cols-[max-content_1fr]">
          <Detail term="Member since">{dateFormat.format(new Date(membership.joined_at))}</Detail>
          <Detail term="Roles">
            {roles.length ? (
              <ul className="flex flex-wrap gap-1.5" aria-label="Roles">
                {roles.map((role) => (
                  <li key={role.id}>
                    <Badge variant="secondary">{role.name}</Badge>
                  </li>
                ))}
              </ul>
            ) : (
              <span className="text-muted-foreground">No roles</span>
            )}
          </Detail>
          <Detail term="Permissions">
            {permissions.length ? (
              <ul className="flex flex-wrap gap-1.5" aria-label="Permissions">
                {[...permissions].sort().map((code) => (
                  <li key={code}>
                    <Badge variant="outline" className="font-mono text-[11px]">
                      {code}
                    </Badge>
                  </li>
                ))}
              </ul>
            ) : (
              <span className="text-muted-foreground">No permissions</span>
            )}
          </Detail>
        </dl>
      </CardContent>
    </Card>
  );
}

function Detail({ term, children }: { term: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-sm text-muted-foreground">{term}</dt>
      <dd className="min-w-0 text-sm">{children}</dd>
    </>
  );
}
