/** Organization ids are UUIDs; anything else is rejected before any request is made. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isOrganizationId(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

export function organizationPath(organizationId: string): string {
  return `/o/${organizationId}`;
}
