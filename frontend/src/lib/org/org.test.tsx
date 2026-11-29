import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ORG_A, membership } from "@/test/fixtures";

import { isOrganizationId, organizationPath } from "./ids";
import {
  LAST_ORGANIZATION_KEY,
  forgetOrganization,
  readLastOrganization,
  rememberOrganization,
} from "./last-organization";
import { OrganizationProvider, useOrganization } from "./organization-context";

describe("organization ids", () => {
  it("accepts UUIDs only", () => {
    expect(isOrganizationId(ORG_A)).toBe(true);
    expect(isOrganizationId(ORG_A.toUpperCase())).toBe(true);
    for (const value of ["", "not-a-uuid", `${ORG_A}x`, "../admin", "1", null, 42]) {
      expect(isOrganizationId(value)).toBe(false);
    }
    expect(organizationPath(ORG_A)).toBe(`/o/${ORG_A}`);
  });
});

describe("last organization", () => {
  it("stores only a well-formed id and reads nothing else back", () => {
    expect(readLastOrganization()).toBeNull();
    rememberOrganization(ORG_A);
    expect(window.localStorage.getItem(LAST_ORGANIZATION_KEY)).toBe(ORG_A);
    expect(readLastOrganization()).toBe(ORG_A);
    window.localStorage.setItem(LAST_ORGANIZATION_KEY, "javascript:alert(1)");
    expect(readLastOrganization()).toBeNull();
  });

  it("forgets only the matching organization, or any when none is given", () => {
    rememberOrganization(ORG_A);
    forgetOrganization("11111111-2222-4333-8444-555555555555");
    expect(readLastOrganization()).toBe(ORG_A);
    forgetOrganization(ORG_A);
    expect(readLastOrganization()).toBeNull();
    rememberOrganization(ORG_A);
    forgetOrganization();
    expect(readLastOrganization()).toBeNull();
  });

  it("tolerates unavailable storage", () => {
    const failing = () => {
      throw new DOMException("denied", "SecurityError");
    };
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(failing);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(failing);
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(failing);
    expect(readLastOrganization()).toBeNull();
    expect(() => rememberOrganization(ORG_A)).not.toThrow();
    expect(() => forgetOrganization()).not.toThrow();
  });
});

describe("OrganizationProvider", () => {
  it("exposes the membership and a permission checker over known codes", () => {
    function Probe() {
      const { organization, roles, permissions, can } = useOrganization();
      return (
        <p>
          {organization.name} {roles.map((role) => role.name).join(",")} {permissions.length}{" "}
          {String(can("organization.view"))} {String(can("members.manage"))}
        </p>
      );
    }
    render(
      <OrganizationProvider
        membership={membership(ORG_A, "Northwind Academy", ["organization.view", "future.code"])}
      >
        <Probe />
      </OrganizationProvider>,
    );
    expect(screen.getByText("Northwind Academy Admin 2 true false")).toBeInTheDocument();
  });

  it("is required by useOrganization", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    function Bare() {
      useOrganization();
      return null;
    }
    expect(() => render(<Bare />)).toThrow(
      "useOrganization must be used within an organization route.",
    );
    spy.mockRestore();
  });
});
