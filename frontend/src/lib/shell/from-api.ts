import { type Organization, type User } from "@/lib/api/schemas";

import { type ShellOrganization, type ShellUser } from "./types";

/** API resources mapped onto the presentational shell types (FE-1A). */
export function shellUser(user: User): ShellUser {
  return { fullName: user.full_name.trim() || user.email, email: user.email };
}

export function shellOrganization(organization: Organization): ShellOrganization {
  return { id: organization.id, name: organization.name, type: organization.organization_type };
}
