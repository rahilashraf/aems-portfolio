"use client";

import { createContext, useContext, useMemo, type ReactNode } from "react";

import { type OrganizationMembership } from "@/lib/api/schemas";
import { createPermissionChecker, type PermissionChecker } from "@/lib/permissions";

/**
 * The current organization and the caller's membership, roles and effective permissions, from
 * `GET /api/v1/organizations/{id}/me/`. `can` drives presentation only; the API authorises.
 */
export interface OrganizationContextValue {
  organization: OrganizationMembership["organization"];
  membership: OrganizationMembership["membership"];
  roles: OrganizationMembership["roles"];
  permissions: readonly string[];
  can: PermissionChecker;
}

const OrganizationContext = createContext<OrganizationContextValue | null>(null);

export function OrganizationProvider({
  membership,
  children,
}: {
  membership: OrganizationMembership;
  children: ReactNode;
}) {
  const value = useMemo<OrganizationContextValue>(
    () => ({
      organization: membership.organization,
      membership: membership.membership,
      roles: membership.roles,
      permissions: membership.permissions,
      can: createPermissionChecker(membership.permissions),
    }),
    [membership],
  );
  return <OrganizationContext.Provider value={value}>{children}</OrganizationContext.Provider>;
}

export function useOrganization(): OrganizationContextValue {
  const context = useContext(OrganizationContext);
  if (!context) throw new Error("useOrganization must be used within an organization route.");
  return context;
}
