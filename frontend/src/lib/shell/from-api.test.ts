import { describe, expect, it } from "vitest";

import { ORG_A, USER, organization } from "@/test/fixtures";

import { shellOrganization, shellUser } from "./from-api";

describe("API to shell mapping", () => {
  it("maps the user, falling back to the e-mail without a name", () => {
    expect(shellUser(USER)).toEqual({ fullName: "Ada Lovelace", email: "ada@example.org" });
    expect(shellUser({ ...USER, full_name: "  " }).fullName).toBe("ada@example.org");
  });

  it("maps an organization", () => {
    expect(shellOrganization(organization(ORG_A, "Northwind Academy", "university"))).toEqual({
      id: ORG_A,
      name: "Northwind Academy",
      type: "university",
    });
  });
});
