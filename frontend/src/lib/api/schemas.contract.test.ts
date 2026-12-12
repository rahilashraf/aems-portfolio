// @vitest-environment node
/**
 * API contract test: the frontend's Zod schemas against `docs/api/openapi.yaml`, the backend's
 * committed and CI-verified OpenAPI document (backend `make schema-check`). If the backend
 * changes a consumed field (removed, renamed, retyped, made optional or nullable, enum changed),
 * this test fails in Frontend CI.
 *
 * Known gap (backend, pre-existing): list endpoints document their item schema but not the
 * pagination envelope. The envelope is verified against the live API in e2e/api-contract.spec.ts.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import * as schemas from "./schemas";

type JsonSchema = {
  $ref?: string;
  allOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  anyOf?: JsonSchema[];
  type?: string | string[];
  format?: string;
  enum?: unknown[];
  nullable?: boolean;
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  required?: string[];
};

const openapi = parse(
  readFileSync(
    fileURLToPath(new URL("../../../../docs/api/openapi.yaml", import.meta.url)),
    "utf8",
  ),
) as {
  paths: Record<string, Record<string, unknown>>;
  components: { schemas: Record<string, JsonSchema> };
};

function resolve(schema: JsonSchema): JsonSchema {
  if (schema.$ref) {
    const name = schema.$ref.replace("#/components/schemas/", "");
    const target = openapi.components.schemas[name];
    if (!target) throw new Error(`Unresolved $ref ${schema.$ref}`);
    return resolve({ ...target, ...(schema.nullable ? { nullable: true } : {}) });
  }
  if (schema.allOf?.length === 1) {
    return resolve({ ...schema.allOf[0], ...(schema.nullable ? { nullable: true } : {}) });
  }
  return schema;
}

/** Simplified shape of a JSON schema node: the parts a client depends on. */
interface Shape {
  type: string;
  nullable: boolean;
  format?: string;
  enum?: string[];
  items?: Shape;
  properties?: Record<string, Shape>;
  required?: string[];
}

function openapiShape(input: JsonSchema): Shape {
  const schema = resolve(input);
  const shape: Shape = {
    type: String(schema.type ?? "object"),
    nullable: schema.nullable === true,
  };
  if (schema.format && ["uuid", "date-time"].includes(schema.format)) shape.format = schema.format;
  if (schema.enum) shape.enum = schema.enum.map(String).sort();
  if (schema.items) shape.items = openapiShape(schema.items);
  if (schema.properties) {
    shape.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([key, value]) => [key, openapiShape(value)]),
    );
    shape.required = [...(schema.required ?? [])].sort();
  }
  return shape;
}

function zodShape(input: JsonSchema): Shape {
  // z.toJSONSchema renders nullable values as anyOf [X, null] and integers as "integer".
  const variants = input.anyOf;
  if (variants && variants.some((variant) => variant.type === "null")) {
    const [inner] = variants.filter((variant) => variant.type !== "null");
    return { ...zodShape(inner ?? {}), nullable: true };
  }
  if (Array.isArray(input.type) && input.type.includes("null")) {
    const [type] = input.type.filter((name) => name !== "null");
    return { ...zodShape({ ...input, ...(type ? { type } : {}) }), nullable: true };
  }
  const shape: Shape = { type: String(input.type ?? "object"), nullable: false };
  if (input.format && ["uuid", "date-time"].includes(input.format)) shape.format = input.format;
  if (input.enum) shape.enum = input.enum.map(String).sort();
  if (input.items) shape.items = zodShape(input.items);
  if (input.properties) {
    shape.properties = Object.fromEntries(
      Object.entries(input.properties).map(([key, value]) => [key, zodShape(value)]),
    );
    shape.required = [...(input.required ?? [])].sort();
  }
  return shape;
}

function jsonSchemaOf(schema: z.ZodType): JsonSchema {
  return z.toJSONSchema(schema, { io: "output", unrepresentable: "any" }) as JsonSchema;
}

/**
 * Every property the frontend reads must exist in the API with the same type, format, enum and
 * nullability, and be required by the API exactly when the frontend requires it.
 */
function compare(frontend: Shape, api: Shape, path: string, problems: string[]) {
  const type = (shape: Shape) => (shape.type === "integer" ? "integer" : shape.type);
  if (type(frontend) !== type(api))
    problems.push(`${path}: type ${frontend.type} vs API ${api.type}`);
  if (frontend.nullable !== api.nullable) {
    problems.push(`${path}: nullable ${frontend.nullable} vs API ${api.nullable}`);
  }
  if (frontend.format !== api.format)
    problems.push(`${path}: format ${frontend.format} vs API ${api.format}`);
  if (JSON.stringify(frontend.enum) !== JSON.stringify(api.enum)) {
    problems.push(`${path}: enum ${frontend.enum} vs API ${api.enum}`);
  }
  if (frontend.items && api.items) compare(frontend.items, api.items, `${path}[]`, problems);
  if (frontend.properties) {
    for (const [key, value] of Object.entries(frontend.properties)) {
      const counterpart = api.properties?.[key];
      if (!counterpart) {
        problems.push(`${path}.${key}: not in the API`);
        continue;
      }
      compare(value, counterpart, `${path}.${key}`, problems);
      const required = frontend.required?.includes(key) ?? false;
      const apiRequired = api.required?.includes(key) ?? false;
      if (required && !apiRequired)
        problems.push(`${path}.${key}: required here, optional in the API`);
    }
    for (const key of api.required ?? []) {
      if (!frontend.properties[key] && key !== "password") {
        problems.push(`${path}.${key}: required by the API, missing from the frontend schema`);
      }
    }
  }
}

function contractProblems(schema: z.ZodType, component: string): string[] {
  const api = openapi.components.schemas[component];
  if (!api) return [`${component}: not in the OpenAPI document`];
  const problems: string[] = [];
  compare(zodShape(jsonSchemaOf(schema)), openapiShape(api), component, problems);
  return problems;
}

const CONTRACTS: [string, z.ZodType][] = [
  ["ProblemDetails", schemas.problemDetailsSchema],
  ["ProblemFieldError", schemas.problemFieldErrorSchema],
  ["TokenResponse", schemas.tokenResponseSchema],
  ["CsrfResponse", schemas.csrfResponseSchema],
  ["User", schemas.userSchema],
  ["Organization", schemas.organizationSchema],
  ["MembershipSummary", schemas.membershipSummarySchema],
  ["MyOrganization", schemas.myOrganizationSchema],
  ["MyRole", schemas.myRoleSchema],
  ["OrganizationMembership", schemas.organizationMembershipSchema],
  // R1b: authentication and account management.
  ["LoginResponse", schemas.loginResponseSchema],
  ["Detail", schemas.detailSchema],
  ["AuthSession", schemas.authSessionSchema],
  ["RevokedCount", schemas.revokedCountSchema],
];

describe("frontend schemas match the backend OpenAPI contract", () => {
  it.each(CONTRACTS)("%s", (component, schema) => {
    expect(contractProblems(schema, component)).toEqual([]);
  });

  it("consumes only documented endpoints, with the documented response schema", () => {
    const consumed: [string, string, string][] = [
      ["/api/v1/auth/csrf/", "get", "CsrfResponse"],
      ["/api/v1/auth/token/refresh/", "post", "TokenResponse"],
      ["/api/v1/auth/me/", "get", "User"],
      ["/api/v1/organizations/", "get", "MyOrganization"],
      ["/api/v1/organizations/{org_id}/", "get", "Organization"],
      ["/api/v1/organizations/{org_id}/me/", "get", "OrganizationMembership"],
    ];
    const consumedR1b: [string, string, string, string][] = [
      ["/api/v1/auth/login/", "post", "LoginResponse", "200"],
      ["/api/v1/auth/password/change/", "post", "TokenResponse", "200"],
      ["/api/v1/auth/password/reset/", "post", "Detail", "202"],
      ["/api/v1/auth/sessions/", "get", "AuthSession", "200"],
      ["/api/v1/auth/sessions/revoke-others/", "post", "RevokedCount", "200"],
    ];
    for (const [path, method, component, status] of [
      ...consumed.map(([p, m, c]) => [p, m, c, "200"] as [string, string, string, string]),
      ...consumedR1b,
    ]) {
      const operation = openapi.paths[path]?.[method] as
        | { responses: Record<string, { content?: Record<string, { schema: JsonSchema }> }> }
        | undefined;
      expect(operation, `${method.toUpperCase()} ${path}`).toBeDefined();
      const schema = operation?.responses[status]?.content?.["application/json"]?.schema;
      expect(schema?.$ref, `${method.toUpperCase()} ${path}`).toBe(
        `#/components/schemas/${component}`,
      );
    }
  });

  it("refresh requires the CSRF header, the refresh cookie path and returns Problem Details", () => {
    const refresh = openapi.paths["/api/v1/auth/token/refresh/"]?.post as {
      parameters: { in: string; name: string; description?: string }[];
      responses: Record<string, { content?: Record<string, unknown> }>;
    };
    expect(refresh.parameters.map((parameter) => `${parameter.in}:${parameter.name}`)).toEqual(
      expect.arrayContaining(["header:X-CSRFToken", "cookie:aems_refresh"]),
    );
    expect(refresh.parameters.find((p) => p.name === "aems_refresh")?.description).toContain(
      "Path=/api/v1/auth/",
    );
    expect(Object.keys(refresh.responses["401"]?.content ?? {})).toEqual([
      "application/problem+json",
    ]);
  });

  it("R1b: request bodies and empty responses match what the frontend sends and expects", () => {
    const body = (path: string) => {
      const operation = openapi.paths[path]?.post as {
        requestBody?: { content: Record<string, { schema: JsonSchema }> };
      };
      const schema = operation.requestBody?.content["application/json"]?.schema;
      return schema ? resolve(schema) : null;
    };
    expect(body("/api/v1/auth/login/")?.required?.sort()).toEqual(["email", "password"]);
    expect(body("/api/v1/auth/password/change/")?.required?.sort()).toEqual([
      "current_password",
      "new_password",
    ]);
    expect(body("/api/v1/auth/password/reset/")?.required).toEqual(["email"]);
    expect(body("/api/v1/auth/password/reset/confirm/")?.required?.sort()).toEqual([
      "new_password",
      "token",
      "uid",
    ]);
    const responses = (path: string, method: string) =>
      (openapi.paths[path]?.[method] as { responses: Record<string, unknown> }).responses;
    expect(Object.keys(responses("/api/v1/auth/password/reset/confirm/", "post"))).toContain("204");
    expect(Object.keys(responses("/api/v1/auth/logout/", "post"))).toContain("204");
    // Logout authenticates with the refresh cookie and the CSRF header, like refresh.
    const logout = openapi.paths["/api/v1/auth/logout/"]?.post as {
      parameters: { in: string; name: string }[];
    };
    expect(logout.parameters.map((parameter) => `${parameter.in}:${parameter.name}`)).toEqual(
      expect.arrayContaining(["header:X-CSRFToken", "cookie:aems_refresh"]),
    );
  });

  it("detects a deliberate contract mismatch", () => {
    const drifted = schemas.organizationSchema.extend({
      organization_type: z.enum(["school", "college"]),
      slug: z.number(),
      region: z.string(),
    });
    expect(contractProblems(drifted, "Organization")).toEqual([
      "Organization.slug: type number vs API string",
      "Organization.organization_type: enum college,school vs API other,school,training,university",
      "Organization.region: not in the API",
    ]);
    const optionalized = schemas.userSchema.extend({
      last_login: z.iso.datetime({ offset: true }),
    });
    expect(contractProblems(optionalized, "User")).toEqual([
      "User.last_login: nullable false vs API true",
    ]);
  });
});
