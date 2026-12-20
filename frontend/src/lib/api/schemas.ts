import { z } from "zod";

import "@/lib/zod-config";
import { ORGANIZATION_TYPES } from "@/lib/shell/types";

/**
 * Response schemas for the endpoints the frontend consumes (ADR-0020 part 2). Each mirrors a
 * component of `docs/api/openapi.yaml`; `schemas.contract.test.ts` fails when they drift apart.
 * Objects are not strict: additive backend fields are tolerated, missing or mistyped ones are not.
 */

const uuid = z.uuid();
const dateTime = z.iso.datetime({ offset: true });

export const problemFieldErrorSchema = z.object({
  detail: z.string(),
  code: z.string(),
  pointer: z.string().optional(),
  parameter: z.string().optional(),
});

export const problemDetailsSchema = z.object({
  type: z.string(),
  title: z.string(),
  status: z.number().int(),
  detail: z.string(),
  code: z.string(),
  request_id: z.string().nullable(),
  errors: z.array(problemFieldErrorSchema).optional(),
});

export const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().optional(),
  expires_in: z.number().int().positive(),
});

/** `GET /auth/csrf/`: Django's masked CSRF token (64 alphanumerics) for the X-CSRFToken header. */
export const csrfResponseSchema = z.object({
  detail: z.string(),
  csrf_token: z.string().regex(/^[A-Za-z0-9]{64}$/),
});

export const userSchema = z.object({
  id: uuid,
  email: z.string(),
  full_name: z.string(),
  is_staff: z.boolean(),
  date_joined: dateTime,
  last_login: dateTime.nullable(),
});

export const organizationSchema = z.object({
  id: uuid,
  name: z.string(),
  slug: z.string(),
  organization_type: z.enum(ORGANIZATION_TYPES),
  timezone: z.string(),
});

export const membershipSummarySchema = z.object({
  id: uuid,
  status: z.enum(["active", "suspended"]),
  joined_at: dateTime,
});

export const myOrganizationSchema = z.object({
  organization: organizationSchema,
  membership: membershipSummarySchema,
});

export const myRoleSchema = z.object({
  id: uuid,
  name: z.string(),
  system_key: z.string().nullable(),
});

export const organizationMembershipSchema = z.object({
  organization: organizationSchema,
  membership: membershipSummarySchema,
  roles: z.array(myRoleSchema),
  permissions: z.array(z.string()),
});

/** Standard page-number pagination envelope (backend `StandardPagination`). */
export function pageSchema<T extends z.ZodType>(item: T) {
  return z.object({
    count: z.number().int().nonnegative(),
    page: z.number().int().positive(),
    page_size: z.number().int().positive(),
    total_pages: z.number().int().nonnegative(),
    next: z.string().nullable(),
    previous: z.string().nullable(),
    results: z.array(item),
  });
}

export const myOrganizationPageSchema = pageSchema(myOrganizationSchema);

/** `POST /auth/login/`: the access token is discarded; the session restores from the cookie. */
export const loginResponseSchema = tokenResponseSchema.extend({ user: userSchema });

/** Generic acknowledgement (`POST /auth/password/reset/` answers 202 with the same text always). */
export const detailSchema = z.object({ detail: z.string() });

/**
 * One of the caller's active sessions (`GET /auth/sessions/`). `user_agent` and `created_ip` are
 * what the backend recorded at sign-in; the frontend shows them as recorded and derives nothing.
 */
export const authSessionSchema = z.object({
  id: uuid,
  created_at: dateTime,
  last_rotated_at: dateTime,
  expires_at: dateTime,
  created_ip: z.string().nullable(),
  user_agent: z.string(),
  current: z.boolean(),
});

export const authSessionPageSchema = pageSchema(authSessionSchema);

export const revokedCountSchema = z.object({ revoked: z.number().int().nonnegative() });

/** 204 No Content. */
export const noContentSchema = z.null();

export type ProblemDetails = z.infer<typeof problemDetailsSchema>;
export type TokenResponse = z.infer<typeof tokenResponseSchema>;
export type User = z.infer<typeof userSchema>;
export type Organization = z.infer<typeof organizationSchema>;
export type MyOrganization = z.infer<typeof myOrganizationSchema>;
export type MyOrganizationPage = z.infer<typeof myOrganizationPageSchema>;
export type OrganizationMembership = z.infer<typeof organizationMembershipSchema>;
export type LoginResponse = z.infer<typeof loginResponseSchema>;
export type AuthSession = z.infer<typeof authSessionSchema>;
export type AuthSessionPage = z.infer<typeof authSessionPageSchema>;
