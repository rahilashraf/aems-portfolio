import { expect, request, test } from "@playwright/test";
import { type z } from "zod";

import {
  authSessionPageSchema,
  csrfResponseSchema,
  loginResponseSchema,
  myOrganizationPageSchema,
  organizationMembershipSchema,
  organizationSchema,
  problemDetailsSchema,
  tokenResponseSchema,
  userSchema,
} from "../src/lib/api/schemas";

import { TRUSTED_FRONTEND, personas, requireBackend, seed, uniqueClientAddress } from "./backend";

/**
 * Live contract: the real Django responses, through the proxy, against the frontend's schemas.
 * Complements src/lib/api/schemas.contract.test.ts (static, against docs/api/openapi.yaml), and
 * covers what the OpenAPI document omits: the pagination envelope of list endpoints.
 */
test.beforeEach(() => requireBackend("trusted"));

function expectSchema(schema: z.ZodType, body: unknown, label: string) {
  const result = schema.safeParse(body);
  expect(result.success ? [] : result.error.issues, label).toEqual([]);
}

test("every consumed endpoint matches the frontend schemas", async () => {
  const { multi } = personas("proxy", "api-contract");
  const { northwind, campuses } = seed().organizations;
  const api = await request.newContext({
    baseURL: TRUSTED_FRONTEND,
    extraHTTPHeaders: { "X-Forwarded-For": uniqueClientAddress() },
  });
  const login = await api.post("/api/v1/auth/login/", {
    data: { email: multi.email, password: multi.password },
  });
  expect(login.status()).toBe(200);
  expectSchema(loginResponseSchema, await login.json(), "POST /auth/login/");

  const csrf = await api.get("/api/v1/auth/csrf/");
  expectSchema(csrfResponseSchema, await csrf.json(), "GET /auth/csrf/");
  expect(csrf.headers()["cache-control"]).toContain("no-store");
  // The returned (masked) token is what the client sends; it is valid with the cookie.
  const csrfToken = ((await csrf.json()) as { csrf_token: string }).csrf_token;
  const csrfCookie = (await api.storageState()).cookies.find(
    (cookie) => cookie.name === "csrftoken",
  )!.value;
  expect(csrfToken).not.toBe(csrfCookie);

  const refresh = await api.post("/api/v1/auth/token/refresh/", {
    headers: { Origin: TRUSTED_FRONTEND, "X-CSRFToken": csrfToken },
  });
  const token = await refresh.json();
  expectSchema(tokenResponseSchema, token, "POST /auth/token/refresh/");
  const auth = { Authorization: `Bearer ${(token as { access_token: string }).access_token}` };

  expectSchema(
    userSchema,
    await (await api.get("/api/v1/auth/me/", { headers: auth })).json(),
    "GET /auth/me/",
  );
  const list = await (
    await api.get("/api/v1/organizations/?page=1&page_size=12", { headers: auth })
  ).json();
  expectSchema(myOrganizationPageSchema, list, "GET /organizations/ (envelope)");
  expect(list).toMatchObject({ count: 2, page: 1, page_size: 12, total_pages: 1 });
  expectSchema(
    organizationSchema,
    await (await api.get(`/api/v1/organizations/${northwind.id}/`, { headers: auth })).json(),
    "GET /organizations/{id}/",
  );
  expectSchema(
    organizationMembershipSchema,
    await (await api.get(`/api/v1/organizations/${northwind.id}/me/`, { headers: auth })).json(),
    "GET /organizations/{id}/me/",
  );

  // R1b: the session list (and its pagination envelope, which the OpenAPI document omits).
  const sessions = await (
    await api.get("/api/v1/auth/sessions/?page_size=100", { headers: auth })
  ).json();
  expectSchema(authSessionPageSchema, sessions, "GET /auth/sessions/ (envelope)");
  expect(
    (sessions as { results: { current: boolean }[] }).results.filter((s) => s.current),
  ).toHaveLength(1);

  // Errors are Problem Details: unknown organization, invalid page, page beyond the last.
  for (const path of [
    `/api/v1/organizations/${campuses[0]}/me/`,
    "/api/v1/organizations/?page=0",
    "/api/v1/organizations/?page=99",
  ]) {
    const response = await api.get(path, { headers: auth });
    expect(response.status(), path).toBeGreaterThanOrEqual(400);
    expect(response.headers()["content-type"], path).toBe("application/problem+json");
    expectSchema(problemDetailsSchema, await response.json(), path);
  }
  await api.post("/api/v1/auth/logout/", {
    headers: { ...auth, Origin: TRUSTED_FRONTEND, "X-CSRFToken": csrfToken },
  });
  await api.dispose();
});
