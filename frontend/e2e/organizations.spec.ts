import { type Page } from "@playwright/test";

import { requireBackend, seed, signIn } from "./backend";
import { expect, test } from "./fixtures";
import { expectAccessible, isMobile, useTheme } from "./helpers";

/** Organization context and pages against the real backend (ADR-0020 part 2). */
test.beforeEach(() => requireBackend("trusted"));

/** Below `lg` the sidebar (organization switcher) is a sheet opened from the header. */
async function openSidebar(page: Page) {
  if (isMobile(page)) await page.getByRole("button", { name: "Toggle navigation" }).click();
}

test("the chooser lists the caller's organizations and opens one", async ({ page, accounts }) => {
  await signIn(page, accounts.multi);
  await page.goto("/organizations");
  const list = page.getByRole("list", { name: "Your organizations" });
  await expect(list.getByRole("link")).toHaveText([/Lakeside University/, /Northwind Academy/]);
  await expect(page.getByRole("navigation", { name: "Pagination" })).toHaveCount(0);
  await list.getByRole("link", { name: /Northwind Academy/ }).click();
  await expect(page).toHaveURL(`/o/${seed().organizations.northwind.id}`);
  await expect(page.getByRole("heading", { level: 1, name: "Overview" })).toBeVisible();
  await expect(page).toHaveTitle("Overview · Northwind Academy · AEMS");
});

test("the chooser paginates with the API", async ({ page }) => {
  await signIn(page, seed().accounts.many);
  await page.goto("/organizations");
  const list = page.getByRole("list", { name: "Your organizations" });
  await expect(list.getByRole("link")).toHaveCount(12);
  const pagination = page.getByRole("navigation", { name: "Pagination" });
  await expect(pagination).toContainText("Page 1 of 2 · 14 organizations");
  await pagination.getByRole("link", { name: "Next" }).click();
  await expect(page).toHaveURL("/organizations?page=2");
  await expect(list.getByRole("link")).toHaveText([/Campus 13/, /Campus 14/]);
  await expect(pagination.getByRole("button", { name: "Next" })).toBeDisabled();
  await pagination.getByRole("link", { name: "Previous" }).click();
  await expect(page).toHaveURL("/organizations");
  await page.goto("/organizations?page=9");
  await expect(page.getByText("This page doesn't exist")).toBeVisible();
});

test("switching organization, permission-aware navigation and the overview", async ({
  page,
  accounts,
}) => {
  const { northwind, lakeside } = seed().organizations;
  const violations: string[] = [];
  await page.exposeFunction("reportViolation", (directive: string) => violations.push(directive));
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) =>
      (window as unknown as { reportViolation(d: string): void }).reportViolation(
        event.violatedDirective,
      ),
    );
  });
  await signIn(page, accounts.multi);
  await page.goto(`/o/${northwind.id}`);
  // Admin in Northwind: profile visible, every permission listed.
  await expect(page.getByText("northwind-academy")).toBeVisible();
  await expect(page.getByRole("list", { name: "Permissions" }).getByRole("listitem")).toHaveCount(
    8,
  );
  await expect(page.getByRole("list", { name: "Roles" })).toHaveText("Admin");

  await openSidebar(page);
  const nav = page.getByRole("navigation", { name: "Main navigation" });
  await expect(nav.getByRole("link", { name: "Overview" })).toHaveAttribute("aria-current", "page");
  await page.getByRole("button", { name: /Switch organization/ }).click();
  await page.getByRole("menuitem", { name: /Lakeside University/ }).click();
  await expect(page).toHaveURL(`/o/${lakeside.id}`);
  // Member in Lakeside: the profile is visible, fewer permissions.
  await expect(page.getByText("lakeside-university")).toBeVisible();
  await expect(page.getByRole("list", { name: "Roles" })).toHaveText("Member");
  await expect(page.getByRole("list", { name: "Permissions" })).not.toContainText("members.manage");
  await expect(page).toHaveTitle("Overview · Lakeside University · AEMS");
  expect(violations).toEqual([]); // the nonce CSP allowed everything the application needs
});

test("a member without permissions sees the overview without the profile", async ({
  page,
  accounts,
}) => {
  let profileRequests = 0;
  page.on("request", (request) => {
    if (request.url().endsWith(`/api/v1/organizations/${seed().organizations.northwind.id}/`))
      profileRequests += 1;
  });
  await signIn(page, accounts.viewer);
  await page.goto(`/o/${seed().organizations.northwind.id}`);
  await expect(page.getByText("You can't view the organization profile")).toBeVisible();
  await expect(page.getByRole("list", { name: "Roles" })).toHaveText("Observer");
  await expect(page.getByText("No permissions")).toBeVisible();
  expect(profileRequests).toBe(0);
  // The API remains the authority: asking anyway is refused.
  const direct = await page.evaluate(
    async (id) => (await fetch(`/api/v1/organizations/${id}/`)).status,
    seed().organizations.northwind.id,
  );
  expect(direct).toBe(401); // no bearer token outside the application's client
});

test("unknown, malformed, closed and other tenants' organizations are indistinguishable", async ({
  page,
  accounts,
}) => {
  const { northwind, provisioning } = seed().organizations;
  await signIn(page, accounts.solo); // member of Lakeside only
  const html: string[] = [];
  for (const id of [
    northwind.id,
    provisioning.id,
    "11111111-2222-4333-8444-555555555555",
    "not-a-uuid",
  ]) {
    const response = await page.goto(`/o/${id}`);
    expect(response?.status()).toBe(200); // the page itself reveals nothing
    const heading = page.getByRole("heading", { level: 1, name: "Organization not found" });
    await expect(heading).toBeVisible();
    html.push(await page.locator("main").evaluate((main) => main.outerHTML));
    await expect(page.getByText("Northwind Academy")).toHaveCount(0);
  }
  expect(new Set(html).size).toBe(1);
  await page.getByRole("link", { name: "View your organizations" }).click();
  await expect(page.getByRole("list", { name: "Your organizations" }).getByRole("link")).toHaveText(
    [/Lakeside University/],
  );
});

test("/ returns to the last organization opened", async ({ page, accounts }) => {
  await signIn(page, accounts.multi);
  await page.goto("/");
  await expect(page).toHaveURL("/organizations");
  await page.goto(`/o/${seed().organizations.lakeside.id}`);
  await expect(page.getByRole("heading", { level: 1, name: "Overview" })).toBeVisible();
  await page.goto("/");
  await expect(page).toHaveURL(`/o/${seed().organizations.lakeside.id}`);
});

for (const theme of ["light", "dark"] as const) {
  test(`every page is accessible (${theme})`, async ({ page, accounts }) => {
    await useTheme(page, theme);
    await signIn(page, accounts.solo);
    await page.goto("/organizations");
    await expect(page.getByRole("list", { name: "Your organizations" })).toBeVisible();
    await expectAccessible(page, `chooser ${theme}`);
    await page.goto(`/o/${seed().organizations.lakeside.id}`);
    await expect(page.getByText("lakeside-university")).toBeVisible();
    await expectAccessible(page, `overview ${theme}`);
    await page.goto(`/o/${seed().organizations.northwind.id}`);
    await expect(
      page.getByRole("heading", { level: 1, name: "Organization not found" }),
    ).toBeVisible();
    await expectAccessible(page, `organization not found ${theme}`);
  });
}

test("keyboard users reach the organization switcher and account menu", async ({
  page,
  accounts,
}) => {
  test.skip(isMobile(page), "Desktop keyboard path");
  await signIn(page, accounts.multi);
  await page.goto(`/o/${seed().organizations.northwind.id}`);
  await expect(page.getByText("northwind-academy")).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Skip to main content" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: /Switch organization/ })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: /Switch organization/ })).toBeFocused();
});
