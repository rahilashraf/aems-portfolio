import {
  type MyOrganization,
  type MyOrganizationPage,
  type OrganizationMembership,
  type User,
} from "@/lib/api/schemas";

export const ORG_A = "6744f961-0644-4952-aece-d02440d244d1";
export const ORG_B = "0f2d6a3e-5b7c-4d1e-9a8b-1c2d3e4f5a6b";
export const ORG_UNKNOWN = "11111111-2222-4333-8444-555555555555";

export const USER: User = {
  id: "9b1f0c4e-2a3d-4e5f-8a7b-6c5d4e3f2a1b",
  email: "ada@example.org",
  full_name: "Ada Lovelace",
  is_staff: false,
  date_joined: "2026-11-01T10:00:00Z",
  last_login: null,
};

export function organization(
  id: string,
  name: string,
  type: MyOrganization["organization"]["organization_type"] = "school",
) {
  return {
    id,
    name,
    slug: name.toLowerCase().replace(/\s+/g, "-"),
    organization_type: type,
    timezone: "Europe/London",
  };
}

export function myOrganization(id: string, name: string): MyOrganization {
  return {
    organization: organization(id, name),
    membership: {
      id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      status: "active",
      joined_at: "2026-11-02T09:00:00Z",
    },
  };
}

export function page(
  results: MyOrganization[],
  overrides: Partial<MyOrganizationPage> = {},
): MyOrganizationPage {
  return {
    count: results.length,
    page: 1,
    page_size: 12,
    total_pages: results.length ? 1 : 0,
    next: null,
    previous: null,
    results,
    ...overrides,
  };
}

export function membership(
  id: string,
  name: string,
  permissions: string[],
  roles: { name: string; system_key: string | null }[] = [{ name: "Admin", system_key: "admin" }],
): OrganizationMembership {
  return {
    organization: organization(id, name),
    membership: {
      id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      status: "active",
      joined_at: "2026-11-02T09:00:00Z",
    },
    roles: roles.map((role, index) => ({
      id: `0000000${index}-0000-4000-8000-000000000000`,
      ...role,
    })),
    permissions,
  };
}
