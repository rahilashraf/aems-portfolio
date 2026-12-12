import { randomUUID } from "node:crypto";

import { type Browser, type Page } from "@playwright/test";

import {
  type AccountTest,
  dedicatedAccount,
  deliverPasswordResetEmails,
  laneFor,
  passwordResetLink,
  requireBackend,
  seed,
  signIn,
  signInWithForm,
  uniqueClientAddress,
} from "./backend";
import { expect, test } from "./fixtures";
import { arrowTo, expectAccessible, useTheme } from "./helpers";

/**
 * R1b: sign-in, sign-out, password reset and change, and session management in real browsers,
 * through the UI, against the real backend. Tests that change an account (password, sessions,
 * failed sign-ins) use a dedicated account per lane and retry attempt (stack/seed.ts).
 */
test.beforeEach(() => requireBackend("trusted"));

const INVALID = "The email address or password is incorrect.";

function lakesidePath() {
  return `/o/${seed().organizations.lakeside.id}`;
}

function account(testInfo: { project: { name: string }; retry: number }, name: AccountTest) {
  return dedicatedAccount(laneFor(testInfo.project.name), name, testInfo.retry);
}

/** A second browser (another device): its own cookies and client address. */
async function otherDevice(browser: Browser) {
  const context = await browser.newContext({
    baseURL: "http://localhost:3100",
    extraHTTPHeaders: { "X-Forwarded-For": uniqueClientAddress() },
  });
  return { context, page: await context.newPage() };
}

async function expectOverview(page: Page, organization: string) {
  await expect(page.getByRole("heading", { level: 1, name: "Overview" })).toBeVisible();
  await expect(page.getByText(organization).filter({ visible: true }).first()).toBeVisible();
}

/** Open the account menu (sidebar on desktop, header in the mobile and chooser layouts). */
async function openAccountMenu(page: Page) {
  await page
    .getByRole("button", { name: /Account menu$/ })
    .filter({ visible: true })
    .first()
    .click();
  return page.getByRole("menu");
}

test.describe("sign-in", () => {
  for (const theme of ["light", "dark"] as const) {
    test(`the sign-in page is accessible and keyboard operable (${theme})`, async ({ page }) => {
      await useTheme(page, theme);
      await page.goto("/sign-in");
      await expect(page.getByRole("heading", { level: 1, name: "Sign in to AEMS" })).toBeVisible();
      await expect(page.locator("html")).toHaveClass(new RegExp(theme));
      // Empty submission: client-side validation, announced and linked to the fields.
      await page.getByRole("button", { name: "Sign in" }).click();
      await expect(page.getByText("Enter your email address.")).toBeVisible();
      await expect(page.getByLabel("Email")).toHaveAttribute("aria-invalid", "true");
      await expect(page.getByLabel("Email")).toBeFocused();
      // Show/hide the password without losing it.
      const password = page.getByLabel("Password", { exact: true });
      await password.fill("not-a-real-password");
      const toggle = page.getByRole("button", { name: "Show password" });
      await expect(password).toHaveAttribute("type", "password");
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-pressed", "true");
      await expect(password).toHaveAttribute("type", "text");
      await toggle.press("Enter");
      await expect(password).toHaveAttribute("type", "password");
      await expectAccessible(page, `sign-in ${theme}`);
    });
  }

  test("signs in through the form and returns to the page the session ended on", async ({
    page,
  }, testInfo) => {
    const owner = account(testInfo, "signin");
    const urls: string[] = [];
    page.on("request", (request) => urls.push(request.url()));

    // Anonymous on a protected page: signed-out, carrying the destination, then sign-in.
    await page.goto(lakesidePath());
    await expect(page).toHaveURL(`/signed-out?${new URLSearchParams({ next: lakesidePath() })}`);
    await page.getByRole("link", { name: "Sign in" }).click();
    await expect(page).toHaveURL(`/sign-in?${new URLSearchParams({ next: lakesidePath() })}`);

    // Unknown account and wrong password: the same generic message, and nothing kept.
    await signInWithForm(page, { ...owner, email: `nobody.${Date.now()}@aems-e2e.test` }, "");
    await expect(page.getByRole("alert").filter({ hasText: INVALID })).toBeVisible();
    await expect(page.getByLabel("Password", { exact: true })).toHaveValue("");
    const unknownAccount = await page.getByRole("alert").filter({ hasText: INVALID }).innerText();
    await signInWithForm(page, { ...owner, password: `${owner.password}-wrong` }, "");
    await expect(page.getByRole("alert").filter({ hasText: INVALID })).toBeVisible();
    expect(await page.getByRole("alert").filter({ hasText: INVALID }).innerText()).toBe(
      unknownAccount,
    );

    // Success: lands on the requested organization, in its context.
    await signInWithForm(page, owner, "");
    await expect(page).toHaveURL(lakesidePath());
    await expectOverview(page, "Lakeside University");
    // Credentials never appear in a URL (form posts JSON; no GET with the password).
    expect(urls.some((url) => url.includes(encodeURIComponent(owner.password)))).toBe(false);
    expect(urls.some((url) => url.includes(owner.password))).toBe(false);
    expect(await page.evaluate(() => JSON.stringify({ ...window.sessionStorage }))).toBe("{}");

    // No cross-organization access after sign-in: not a member of Northwind.
    await page.goto(`/o/${seed().organizations.northwind.id}`);
    await expect(
      page.getByRole("heading", { level: 1, name: "Organization not found" }),
    ).toBeVisible();
  });

  test("the form cannot be used before hydration, so input is never lost or put in the URL", async ({
    page,
  }) => {
    // Hold the client scripts: the server-rendered form is all there is.
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    await page.route(/\/_next\/static\/chunks\/.+\.js$/, async (route) => {
      await released;
      await route.continue();
    });
    await page.goto("/sign-in", { waitUntil: "commit" });
    const email = page.getByLabel("Email");
    const password = page.getByLabel("Password", { exact: true });
    await expect(email).toBeDisabled();
    await expect(password).toBeDisabled();
    await expect(page.getByRole("button", { name: "Sign in" })).toBeDisabled();
    expect(await page.locator("form").getAttribute("method")).toBe("post");

    release();
    await expect(password).toBeEnabled();
    const unknown = `nobody-${randomUUID()}@example.com`;
    await email.fill(unknown);
    await password.fill("not-the-password");
    await password.press("Enter");
    await expect(page.getByRole("alert").filter({ hasText: INVALID })).toBeVisible();
    await expect(email).toHaveValue(unknown);
    await expect(page).toHaveURL("/sign-in");
  });

  test("refuses open redirects after sign-in", async ({ page, accounts }) => {
    for (const next of ["https://evil.example/", "//evil.example/x", "/\\evil.example"]) {
      await page.goto(`/sign-in?${new URLSearchParams({ next })}`);
      await expect(page.getByRole("heading", { level: 1, name: "Sign in to AEMS" })).toBeVisible();
    }
    await signInWithForm(page, accounts.solo, "");
    // "/" goes to the last organization or the chooser: always this origin.
    await expect(page).toHaveURL(/^http:\/\/localhost:3100\/(organizations|o\/[0-9a-f-]+)$/);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  });
});

test.describe("sign-out", () => {
  test("signing out ends the session on the server and in every tab", async ({
    context,
    page,
  }, testInfo) => {
    const owner = account(testInfo, "signin");
    await signInWithForm(page, owner, `/sign-in?${new URLSearchParams({ next: lakesidePath() })}`);
    await expectOverview(page, "Lakeside University");
    const second = await context.newPage();
    await second.goto("/organizations");
    await expect(second.getByRole("heading", { level: 1, name: "Organizations" })).toBeVisible();

    const logout = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/v1/auth/logout/") && response.request().method() === "POST",
    );
    const menu = await openAccountMenu(page);
    await menu.getByRole("menuitem", { name: "Sign out" }).click();
    expect((await logout).status()).toBe(204);
    // A deliberate sign-out does not offer to return to the page.
    await expect(page).toHaveURL("/signed-out");
    await expect(second).toHaveURL("/signed-out");
    await expect(second.getByText("Lakeside University")).toHaveCount(0);

    // The refresh cookie is gone and the session is revoked: nothing comes back.
    expect((await context.cookies()).some((cookie) => cookie.name === "aems_refresh")).toBe(false);
    await page.goto(lakesidePath());
    await expect(page).toHaveURL(/\/signed-out\?next=/);
    // The last organization is forgotten on deliberate sign-out.
    expect(await page.evaluate(() => window.localStorage.getItem("aems.lastOrganization"))).toBe(
      null,
    );
  });

  test("signing out with an already-ended session still signs out cleanly", async ({
    page,
    accounts,
  }) => {
    const session = await signIn(page, accounts.viewer);
    await page.goto(`/o/${seed().organizations.northwind.id}`);
    await expect(page.getByRole("heading", { level: 1, name: "Overview" })).toBeVisible();
    // The server revokes the session behind the page's back, then the user signs out.
    const context = page.context();
    await context.request.post("/api/v1/auth/logout/", {
      headers: { Authorization: `Bearer ${session.accessToken}` },
    });
    const menu = await openAccountMenu(page);
    await menu.getByRole("menuitem", { name: "Sign out" }).click();
    await expect(page).toHaveURL("/signed-out");
  });
});

test.describe("password reset", () => {
  test("requests a link, resets through the e-mailed link and signs in with it", async ({
    page,
  }, testInfo) => {
    const owner = account(testInfo, "reset");
    await page.goto("/sign-in");
    await page.getByRole("link", { name: "Forgot your password?" }).click();
    await expect(page).toHaveURL("/forgot-password");
    await expect(
      page.getByRole("heading", { level: 1, name: "Reset your password" }),
    ).toBeVisible();
    await expectAccessible(page, "forgot-password");

    // The same answer for an unknown address (no account enumeration).
    await page.getByLabel("Email").fill(`nobody.${Date.now()}@aems-e2e.test`);
    await page.getByRole("button", { name: "Send reset link" }).click();
    const generic = page.getByRole("alert").filter({ hasText: "Check your email" });
    await expect(generic).toBeVisible();
    const unknownText = await generic.innerText();
    await page.reload();
    await page.getByLabel("Email").fill(owner.email);
    await page.getByRole("button", { name: "Send reset link" }).click();
    await expect(generic).toBeVisible();
    expect(await generic.innerText()).toBe(unknownText);

    deliverPasswordResetEmails();
    const link = await passwordResetLink(owner.email);
    expect(link).toMatch(/^\/reset-password#uid=/);

    const referers: string[] = [];
    page.on("request", (request) => {
      const referer = request.headers()["referer"];
      if (referer) referers.push(referer);
    });
    await page.goto(link);
    await expect(
      page.getByRole("heading", { level: 1, name: "Choose a new password" }),
    ).toBeVisible();
    await expect(page.getByLabel("New password", { exact: true })).toBeVisible();
    // The fragment is consumed and removed from the address bar, never sent anywhere.
    await expect.poll(() => page.evaluate(() => window.location.hash)).toBe("");
    expect(page.url()).toBe("http://localhost:3100/reset-password");
    expect(referers.some((referer) => referer.includes("token="))).toBe(false);
    await expectAccessible(page, "reset-password");

    // Mismatch is caught here; the backend's rules apply to the password itself.
    const fresh = `E2e-reset-${Date.now()}-Pass`;
    await page.getByLabel("New password", { exact: true }).fill(fresh);
    await page.getByLabel("Confirm new password", { exact: true }).fill(`${fresh}x`);
    await page.getByRole("button", { name: "Reset password" }).click();
    await expect(page.getByText("The passwords don't match.")).toBeVisible();
    await page.getByLabel("New password", { exact: true }).fill("password1234");
    await page.getByLabel("Confirm new password", { exact: true }).fill("password1234");
    await page.getByRole("button", { name: "Reset password" }).click();
    await expect(page.getByText(/^This password can.t be used\./)).toBeVisible();

    await page.getByLabel("New password", { exact: true }).fill(fresh);
    await page.getByLabel("Confirm new password", { exact: true }).fill(fresh);
    await page.getByRole("button", { name: "Reset password" }).click();
    await expect(
      page.getByRole("alert").filter({ hasText: "Your password has been reset" }),
    ).toBeVisible();

    // The link is single use.
    await page.goto(link);
    await page.getByLabel("New password", { exact: true }).fill(`${fresh}-again`);
    await page.getByLabel("Confirm new password", { exact: true }).fill(`${fresh}-again`);
    await page.getByRole("button", { name: "Reset password" }).click();
    await expect(
      page.getByRole("alert").filter({ hasText: "This reset link can't be used" }),
    ).toBeVisible();

    // The new password works through the sign-in form; the old one does not.
    await signInWithForm(page, owner);
    await expect(page.getByRole("alert").filter({ hasText: INVALID })).toBeVisible();
    await signInWithForm(page, { ...owner, password: fresh }, "");
    await expect(page).not.toHaveURL(/sign-in/);
    await expect(page.getByRole("heading", { level: 1 })).not.toHaveText("Sign in to AEMS");
  });

  test("an incomplete or forged link cannot be used", async ({ page }) => {
    await page.goto("/reset-password");
    await expect(
      page.getByRole("alert").filter({ hasText: "This reset link can't be used" }),
    ).toBeVisible();
    await page.goto("/reset-password#uid=AAAA&token=forged-token");
    await expect.poll(() => page.evaluate(() => window.location.hash)).toBe("");
    await page.getByLabel("New password", { exact: true }).fill("E2e-forged-Password-1");
    await page.getByLabel("Confirm new password", { exact: true }).fill("E2e-forged-Password-1");
    await page.getByRole("button", { name: "Reset password" }).click();
    await expect(
      page.getByRole("alert").filter({ hasText: "This reset link can't be used" }),
    ).toBeVisible();
    await page.getByRole("link", { name: "Request a new link" }).click();
    await expect(page).toHaveURL("/forgot-password");
  });
});

test.describe("account pages", () => {
  test("changes the password: field errors, then other devices are signed out", async ({
    page,
    browser,
  }, testInfo) => {
    const owner = account(testInfo, "password");
    const other = await otherDevice(browser);
    await signIn(other.page, owner);
    await other.page.goto(lakesidePath());
    await expectOverview(other.page, "Lakeside University");

    await signInWithForm(page, owner, `/sign-in?${new URLSearchParams({ next: lakesidePath() })}`);
    await expectOverview(page, "Lakeside University");
    const menu = await openAccountMenu(page);
    await menu.getByRole("menuitem", { name: "Change password" }).click();
    await expect(page).toHaveURL("/account/password");
    await expect(page.getByRole("heading", { level: 1, name: "Password" })).toBeVisible();
    await expect(
      page.getByRole("navigation", { name: "Account" }).getByRole("link", { name: "Password" }),
    ).toHaveAttribute("aria-current", "page");
    await expectAccessible(page, "change password");

    const fresh = `E2e-change-${Date.now()}-Pass`;
    const current = page.getByLabel("Current password", { exact: true });
    await current.fill(`${owner.password}-wrong`);
    await page.getByLabel("New password", { exact: true }).fill(fresh);
    await page.getByLabel("Confirm new password", { exact: true }).fill(fresh);
    await page.getByRole("button", { name: "Change password" }).click();
    await expect(page.getByText("The current password is incorrect.")).toBeVisible();
    await expect(current).toHaveAttribute("aria-invalid", "true");
    await expect(current).toBeFocused();

    await current.fill(owner.password);
    await page.getByRole("button", { name: "Change password" }).click();
    await expect(
      page.getByRole("alert").filter({ hasText: "Your password has been changed" }),
    ).toBeVisible();
    await expect(current).toHaveValue("");

    // This browser keeps working with its new session, including after a reload...
    await page.goto(lakesidePath());
    await expectOverview(page, "Lakeside University");
    await page.reload();
    await expectOverview(page, "Lakeside University");
    // ...while the other device was signed out.
    await other.page.reload();
    await expect(other.page).toHaveURL(/\/signed-out\?next=/);
    await other.context.close();

    // The new password signs in; the old one no longer does.
    const check = await otherDevice(browser);
    await signInWithForm(check.page, owner);
    await expect(check.page.getByRole("alert").filter({ hasText: INVALID })).toBeVisible();
    await signInWithForm(check.page, { ...owner, password: fresh }, "");
    await expect(check.page).not.toHaveURL(/sign-in/);
    await check.context.close();
  });

  test("lists the sessions and signs out the other ones after confirmation", async ({
    page,
    browser,
  }, testInfo) => {
    const owner = account(testInfo, "sessions");
    const other = await otherDevice(browser);
    await signIn(other.page, owner);
    await other.page.goto(lakesidePath());
    await expectOverview(other.page, "Lakeside University");

    await signInWithForm(
      page,
      owner,
      `/sign-in?${new URLSearchParams({ next: "/account/sessions" })}`,
    );
    await expect(page).toHaveURL("/account/sessions");
    await expect(page.getByRole("heading", { level: 1, name: "Sessions" })).toBeVisible();
    const list = page.getByRole("list", { name: "Active sessions" });
    await expect(list.getByRole("listitem")).toHaveCount(2);
    const current = list.getByRole("listitem").filter({ hasText: "This browser" });
    await expect(current).toHaveCount(1);
    await expect(current).toHaveAttribute("aria-current", "true");
    await expect(current.getByText("Current session")).toBeVisible();
    // Only what the backend recorded: no secrets, no invented device names.
    const text = await list.innerText();
    expect(text).not.toMatch(/token|refresh_|Bearer/i);
    await expectAccessible(page, "sessions");

    // Cancel first: nothing happens.
    await page.getByRole("button", { name: "Sign out other sessions" }).click();
    const dialog = page.getByRole("alertdialog", { name: "Sign out other sessions?" });
    await expect(dialog).toBeVisible();
    await expectAccessible(page, "sessions confirmation");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("button", { name: "Sign out other sessions" })).toBeFocused();
    await expect(list.getByRole("listitem")).toHaveCount(2);

    await page.getByRole("button", { name: "Sign out other sessions" }).click();
    await dialog.getByRole("button", { name: "Sign out other sessions" }).click();
    await expect(page.getByText("Signed out 1 other session.")).toBeVisible();
    await expect(list.getByRole("listitem")).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Sign out other sessions" })).toBeDisabled();

    await other.page.reload();
    await expect(other.page).toHaveURL(/\/signed-out\?next=/);
    await other.context.close();
  });

  test("account pages are reachable from the menu by keyboard", async ({ page, accounts }) => {
    await signIn(page, accounts.multi);
    await page.goto("/organizations");
    await expect(page.getByRole("heading", { level: 1, name: "Organizations" })).toBeVisible();
    const trigger = page.getByRole("button", { name: "Account menu" });
    await trigger.focus();
    await page.keyboard.press("Enter");
    const sessions = page.getByRole("menuitem", { name: "Sessions" });
    await arrowTo(page, sessions);
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL("/account/sessions");
    await page.getByRole("link", { name: "Back to AEMS" }).click();
    await expect(page).toHaveURL(/\/(organizations|o\/[0-9a-f-]+)$/);
  });
});
