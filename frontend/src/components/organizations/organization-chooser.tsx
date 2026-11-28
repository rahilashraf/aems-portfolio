"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Building2, ChevronLeft, ChevronRight, ChevronRight as Open } from "lucide-react";
import Link from "next/link";
import { useEffect } from "react";

import { EmptyState } from "@/components/feedback/empty-state";
import { ErrorState } from "@/components/feedback/error-state";
import { LoadingState } from "@/components/feedback/loading-state";
import { PageHeader } from "@/components/page/page-header";
import { ChooserFrame } from "@/components/shell/chooser-frame";
import { Button } from "@/components/ui/button";
import { CHOOSER_PAGE_SIZE, listMyOrganizations } from "@/lib/api/endpoints";
import { errorReference, isApiError } from "@/lib/api/errors";
import { queryKeys } from "@/lib/api/query";
import { type MyOrganization } from "@/lib/api/schemas";
import { useCurrentUser } from "@/lib/auth/session";
import { documentTitle } from "@/lib/navigation/breadcrumbs";
import { organizationPath } from "@/lib/org/ids";
import { organizationTypeLabel } from "@/lib/shell/format";
import { shellUser } from "@/lib/shell/from-api";

const joined = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

/** `/organizations`: the caller's organizations, paginated by the API. */
export function OrganizationChooser({ page }: { page: number }) {
  const user = useCurrentUser();
  const query = useQuery({
    queryKey: queryKeys.organizations(page, CHOOSER_PAGE_SIZE),
    queryFn: ({ signal }) => listMyOrganizations(page, CHOOSER_PAGE_SIZE, signal),
    placeholderData: keepPreviousData,
  });

  useEffect(() => {
    document.title = documentTitle("Organizations");
  }, []);

  return (
    <ChooserFrame user={shellUser(user)}>
      <PageHeader title="Organizations" description="Choose an organization to open." />
      <ChooserBody query={query} page={page} />
    </ChooserFrame>
  );
}

function ChooserBody({
  query,
  page,
}: {
  query: ReturnType<typeof useQuery<Awaited<ReturnType<typeof listMyOrganizations>>>>;
  page: number;
}) {
  if (query.isPending) return <LoadingState variant="card" label="Loading organizations" />;
  if (query.isError) {
    if (isApiError(query.error, 404)) {
      return (
        <EmptyState
          icon={Building2}
          title="This page doesn't exist"
          description="There are fewer organizations than this page number."
          action={
            <Button asChild variant="outline">
              <Link href="/organizations">Go to the first page</Link>
            </Button>
          }
        />
      );
    }
    return (
      <ErrorState
        description="Your organizations could not be loaded."
        requestId={errorReference(query.error)}
        onRetry={() => void query.refetch()}
      />
    );
  }
  const data = query.data;
  if (data.count === 0) {
    return (
      <EmptyState
        icon={Building2}
        title="No organizations yet"
        description="When an administrator adds you to an organization, it appears here."
      />
    );
  }
  return (
    <div className="space-y-6">
      <ul className="grid gap-3 sm:grid-cols-2" aria-label="Your organizations">
        {data.results.map((entry) => (
          <OrganizationCard key={entry.organization.id} entry={entry} />
        ))}
      </ul>
      {data.total_pages > 1 ? (
        <nav aria-label="Pagination" className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-muted-foreground">
            Page {data.page} of {data.total_pages} · {data.count} organizations
          </p>
          <div className="flex gap-2">
            <PageLink page={page - 1} disabled={!data.previous} label="Previous" icon="previous" />
            <PageLink page={page + 1} disabled={!data.next} label="Next" icon="next" />
          </div>
        </nav>
      ) : null}
    </div>
  );
}

function OrganizationCard({ entry }: { entry: MyOrganization }) {
  const { organization, membership } = entry;
  return (
    <li>
      <Link
        href={organizationPath(organization.id)}
        className="group flex items-center gap-3 rounded-lg border bg-card p-4 transition-colors hover:bg-accent focus-visible:bg-accent"
      >
        <span
          aria-hidden="true"
          className="flex size-10 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary"
        >
          <Building2 className="size-5" />
        </span>
        <span className="grid min-w-0 flex-1 leading-tight">
          <span className="truncate font-medium">{organization.name}</span>{" "}
          <span className="truncate text-xs text-muted-foreground">
            {organizationTypeLabel(organization.organization_type)} · Member since{" "}
            {joined.format(new Date(membership.joined_at))}
          </span>
        </span>
        <Open
          aria-hidden="true"
          className="size-4 text-muted-foreground transition-transform group-hover:translate-x-0.5 motion-reduce:transition-none"
        />
      </Link>
    </li>
  );
}

function PageLink({
  page,
  disabled,
  label,
  icon,
}: {
  page: number;
  disabled: boolean;
  label: string;
  icon: "previous" | "next";
}) {
  const content = (
    <>
      {icon === "previous" ? <ChevronLeft aria-hidden="true" /> : null}
      {label}
      {icon === "next" ? <ChevronRight aria-hidden="true" /> : null}
    </>
  );
  if (disabled) {
    return (
      <Button variant="outline" size="sm" disabled>
        {content}
      </Button>
    );
  }
  return (
    <Button asChild variant="outline" size="sm">
      <Link href={page > 1 ? `/organizations?page=${page}` : "/organizations"}>{content}</Link>
    </Button>
  );
}
