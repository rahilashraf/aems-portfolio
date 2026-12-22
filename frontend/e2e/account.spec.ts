import { randomUUID } from "node:crypto";

import { type Browser, type Page } from "@playwright/test";

import {
  type AccountTest,
  dedicatedAccount,
  deliverPasswordResetEmails,
  laneFor,
  passwordResetLink,
  requireBackend,
  revoke,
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

  test("does not sign in when the browser blocks this tab's session storage (L7)", async ({
    context,
    page,
    accounts,
  }) => {
    // As with blocked site data: every use of sessionStorage throws. The sign-in could not keep
    // the record that lets its tab check the restored session, so it must not start at all.
    await page.addInitScript(() => {
      Object.defineProperty(window, "sessionStorage", {
        configurable: true,
        get() {
          throw new DOMException("The operation is insecure.", "SecurityError");
        },
      });
    });
    const logins: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/api/v1/auth/login/")) logins.push(request.url());
    });
    await signInWithForm(page, accounts.solo);
    await expect(
      page.getByRole("alert").filter({ hasText: "AEMS can't sign you in in this browser" }),
    ).toBeVisible();
    await expect(page.getByLabel("Password", { exact: true })).toHaveValue("");
    expect(logins).toEqual([]);
    expect((await context.cookies()).some((cookie) => cookie.name === "aems_refresh")).toBe(false);
    await expectAccessible(page, "sign-in storage unavailable");
  });

  for (const theme of ["light", "dark"] as const) {
    test(`the storage and account-switched messages are accessible (${theme})`, async ({
      page,
      accounts,
    }) => {
      await useTheme(page, theme);
      await page.addInitScript(() => {
        Object.defineProperty(window, "sessionStorage", {
          configurable: true,
          get() {
            throw new DOMException("The operation is insecure.", "SecurityError");
          },
        });
      });
      const refreshes: string[] = [];
      page.on("request", (request) => {
        if (request.url().endsWith("/api/v1/auth/token/refresh/")) refreshes.push(request.url());
      });
      // A signed-in page cannot tell whether this tab has just signed in: it restores nothing.
      await page.goto(lakesidePath());
      await expect(page.getByText("AEMS is unavailable")).toBeVisible();
      await expect(page.getByText(/blocking the site storage AEMS needs/)).toBeVisible();
      expect(refreshes).toEqual([]);
      await expectAccessible(page, `session storage unavailable ${theme}`);
      await signInWithForm(page, accounts.solo);
      await expect(
        page.getByRole("alert").filter({ hasText: "AEMS can't sign you in in this browser" }),
      ).toBeVisible();
      await expectAccessible(page, `sign-in storage unavailable ${theme}`);
      await page.goto("/signed-out?reason=switched");
      await expect(page.getByText(/Another account signed in to AEMS/)).toBeVisible();
      await expectAccessible(page, `signed out, account switched ${theme}`);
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

  test("never leaves the origin through a dot-segment or encoded next", async ({
    context,
    page,
    accounts,
  }) => {
    // Every external host is answered locally, so a regression is observed, not followed.
    const external: string[] = [];
    await context.route(
      (url) => url.hostname !== "localhost",
      async (route) => {
        external.push(route.request().url());
        await route.fulfill({ status: 200, contentType: "text/html", body: "<h1>external</h1>" });
      },
    );
    const navigations: string[] = [];
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) navigations.push(frame.url());
    });
    // Each normalises (WHATWG URL) to "//evil.test/…", a protocol-relative URL: the R1b open
    // redirect. Three real sign-ins stay within the per-address and per-account limits.
    for (const next of ["/.//evil.test/sign-in", "/%2e//evil.test", "/..//evil.test"]) {
      await signInWithForm(page, accounts.solo, `/sign-in?${new URLSearchParams({ next })}`);
      await expect(page).toHaveURL(/^http:\/\/localhost:3100\/(organizations|o\/[0-9a-f-]+)$/);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    }
    expect(external).toEqual([]);
    expect(navigations.every((url) => new URL(url).origin === "http://localhost:3100")).toBe(true);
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
    // The server revokes the session behind the page's back (another device: bearer only, no
    // browser cookie, so no CSRF check; `revoke` fails unless the API answers 204), then the user
    // signs out. Posting from this page's context sent the refresh cookie without a CSRF header:
    // that got 403 and revoked nothing, so the test never ended the session first.
    await revoke(session);
    const menu = await openAccountMenu(page);
    await menu.getByRole("menuitem", { name: "Sign out" }).click();
    await expect(page).toHaveURL("/signed-out");
  });
});

test.describe("cross-tab identity", () => {
  test("a tab never becomes another user who signed in in another tab", async ({
    context,
    page,
    accounts,
  }) => {
    // X (Lakeside only) in tab A; Y (Northwind only) then signs in in tab B of the same browser,
    // which replaces the browser's one refresh cookie with Y's.
    const x = accounts.solo;
    const y = accounts.viewer;
    const northwind = `/o/${seed().organizations.northwind.id}`;
    await page.clock.install();
    await signInWithForm(page, x, `/sign-in?${new URLSearchParams({ next: lakesidePath() })}`);
    await expectOverview(page, "Lakeside University");

    const tabB = await context.newPage();
    await signInWithForm(tabB, y, `/sign-in?${new URLSearchParams({ next: northwind })}`);
    await expectOverview(tabB, "Northwind Academy");

    // Tab A's next refresh rotates Y's cookie. Record what tab A does with the token it gets.
    const rotated: string[] = [];
    const usedTokens: { url: string; token: string }[] = [];
    page.on("response", async (response) => {
      if (response.url().endsWith("/api/v1/auth/token/refresh/") && response.ok()) {
        rotated.push(((await response.json()) as { access_token: string }).access_token);
      }
    });
    page.on("request", (request) => {
      const token = request.headers().authorization?.replace(/^Bearer /, "");
      if (token) usedTokens.push({ url: request.url(), token });
    });
    const renewal = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/v1/auth/token/refresh/") &&
        response.request().method() === "POST",
    );
    // The clock belongs to the whole browser context, so tab B (visible too) renews in the same
    // fast-forward: its rotation of Y's cookie, then its identity check. Both are awaited before
    // tab B is reloaded, so the reload never cuts off a rotation the server has already committed
    // (that would present a superseded refresh token: reuse detection, session revoked).
    expect(await tabB.evaluate(() => document.visibilityState)).toBe("visible");
    const renewalB = tabB.waitForResponse(
      (response) =>
        response.url().endsWith("/api/v1/auth/token/refresh/") &&
        response.request().method() === "POST",
    );
    const verifiedB = tabB.waitForResponse(
      (response) =>
        response.url().endsWith("/api/v1/auth/me/") &&
        response.request().headers().authorization !== undefined,
    );
    // Access tokens live 10 minutes; renewal is due 60 s before expiry.
    await page.clock.fastForward("09:05");
    expect((await renewal).status()).toBe(200);

    // Tab A leaves for the signed-out page (no return to X's page), showing nothing of X or Y.
    await expect(page).toHaveURL("/signed-out?reason=switched");
    await expect(page.getByRole("heading", { level: 1, name: "You're signed out" })).toBeVisible();
    await expect(page.getByText("Lakeside University")).toHaveCount(0);
    await expect(page.getByText("Northwind Academy")).toHaveCount(0);
    // Y's token was only checked (GET /auth/me/), never used for application data.
    expect(rotated.length).toBeGreaterThan(0);
    const misuse = usedTokens.filter(
      ({ url, token }) => rotated.includes(token) && !url.endsWith("/api/v1/auth/me/"),
    );
    expect(misuse).toEqual([]);
    // X's organization hint is gone; Y's session is untouched in tab B, also after a reload.
    expect(await page.evaluate(() => window.localStorage.getItem("aems.lastOrganization"))).toBe(
      null,
    );
    await expect(tabB).toHaveURL(northwind);
    expect((await renewalB).status()).toBe(200);
    const verificationB = await verifiedB;
    expect(verificationB.status()).toBe(200);
    await verificationB.finished();
    await tabB.reload();
    await expectOverview(tabB, "Northwind Academy");
    await expect(tabB.getByText("Lakeside University")).toHaveCount(0);
  });

  test("signing out in a tab that has not noticed another user's sign-in revokes only its own session", async ({
    context,
    page,
    accounts,
  }) => {
    // X (Lakeside) in tab A; Y (Northwind) then signs in in tab B, replacing the browser's one
    // refresh cookie. Tab A has not refreshed since, so it still shows X with X's access token.
    const x = accounts.solo;
    const y = accounts.viewer;
    const northwind = `/o/${seed().organizations.northwind.id}`;
    const tokensOfA: { url: string; token: string }[] = [];
    page.on("request", (request) => {
      const token = request.headers().authorization?.replace(/^Bearer /, "");
      if (token) tokensOfA.push({ url: request.url(), token });
    });
    await signInWithForm(page, x, `/sign-in?${new URLSearchParams({ next: lakesidePath() })}`);
    await expectOverview(page, "Lakeside University");
    const tabB = await context.newPage();
    await signInWithForm(tabB, y, `/sign-in?${new URLSearchParams({ next: northwind })}`);
    await expectOverview(tabB, "Northwind Academy");
    await expect(
      page.getByText("Lakeside University").filter({ visible: true }).first(),
    ).toBeVisible();
    const xToken = tokensOfA.at(-1)!.token;
    expect(xToken).toBeTruthy();
    const usedBefore = tokensOfA.length;

    // Every sign-out request tab A sends, with all its headers (cookies included).
    const logouts: Promise<Record<string, string>>[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/api/v1/auth/logout/")) logouts.push(request.allHeaders());
    });
    // Nothing may reach tab B: it must not navigate on its own.
    const navigationsOfB: string[] = [];
    tabB.on("framenavigated", (frame) => {
      if (frame === tabB.mainFrame()) navigationsOfB.push(frame.url());
    });

    const menu = await openAccountMenu(page);
    await menu.getByRole("menuitem", { name: "Sign out" }).click();
    await expect(page).toHaveURL("/signed-out");
    await expect(page.getByRole("heading", { level: 1, name: "You're signed out" })).toBeVisible();
    await expect(page.getByText("Lakeside University")).toHaveCount(0);
    await expect(page.getByText("Northwind Academy")).toHaveCount(0);

    // Only X's own session was revoked, by X's bearer token, with no cookie (so never Y's).
    const sent = await Promise.all(logouts);
    expect(sent.map((headers) => headers.authorization)).toEqual([`Bearer ${xToken}`]);
    expect(sent.every((headers) => headers.cookie === undefined)).toBe(true);
    // X's session is over on the server: its access token is refused at once.
    const me = await page.request.get("/api/v1/auth/me/", {
      headers: { Authorization: `Bearer ${xToken}` },
    });
    expect(me.status()).toBe(401);
    // From the click on, tab A used a token only to check whose the cookie is (GET /auth/me/) and
    // to revoke X's session: nothing else, and no application data with anyone's token.
    const usedAfter = tokensOfA.slice(usedBefore);
    expect(
      usedAfter.filter(
        ({ url }) => !url.endsWith("/api/v1/auth/me/") && !url.endsWith("/api/v1/auth/logout/"),
      ),
    ).toEqual([]);
    expect(
      usedAfter.filter(({ url }) => url.endsWith("/api/v1/auth/logout/")).map(({ token }) => token),
    ).toEqual([xToken]);

    // Y is untouched: tab B was told nothing, still works, and its session survives a reload.
    expect(navigationsOfB).toEqual([]);
    await expect(tabB).toHaveURL(northwind);
    await expectOverview(tabB, "Northwind Academy");
    await tabB.reload();
    await expectOverview(tabB, "Northwind Academy");
    await expect(tabB.getByText("Lakeside University")).toHaveCount(0);
  });
});

test.describe("simultaneous sign-ins (L7)", () => {
  // Two tabs of one browser sign in as different users at about the same time. The browser has
  // one refresh cookie, so the later sign-in owns it. The tab whose sign-in finished first must
  // not then restore the other user's session as if it were its own.
  //
  // Deterministic order: the first tab's sign-in completes (its login response sets its cookie),
  // but its move to the signed-in page is held at the network until the second tab's sign-in has
  // completed and that tab shows its organization. Only then does the first tab restore its
  // session, from the cookie the second sign-in left. Nothing is mocked: real logins, real cookie,
  // real refresh and /auth/me/.
  //
  // The first tab's move happens in one of three ways: the usual in-app navigation; or Next.js's
  // own fallback to a full page load (a real document navigation, which discards every module's
  // memory) because its router request for the page failed with a server error, or failed at the
  // network. The held router request is answered that way; the page load itself is real.
  const navigations = {
    "in-app navigation": "continue",
    "full page load after a failed router request": "server-error",
    "full page load after a router network failure": "network-error",
  } as const;
  // X is a Lakeside University member, Y a Northwind Academy member, from accounts seeded for these
  // tests only (each case signs in up to three times); the cases alternate between the lane's two
  // accounts of each, so none exceeds its sign-in limit, retries included.
  const cases = [
    ["X first, then Y", "in-app navigation"],
    ["Y first, then X", "in-app navigation"],
    ["X first, then Y", "full page load after a failed router request"],
    ["Y first, then X", "full page load after a failed router request"],
    ["Y first, then X", "full page load after a router network failure"],
  ] as const;
  for (const [index, [order, navigation]] of cases.entries()) {
    const routerRequest = navigations[navigation];
    const fullPageLoad = routerRequest !== "continue";
    test(`the tab whose sign-in lost the shared cookie refuses the other account (${order}, ${navigation})`, async ({
      context,
      page,
    }, testInfo) => {
      const lane = seed().lanes[laneFor(testInfo.project.name)];
      const lakeside = {
        account: lane.simultaneous.lakeside[index % 2]!,
        path: lakesidePath(),
        name: "Lakeside University",
      };
      const northwind = {
        account: lane.simultaneous.northwind[index % 2]!,
        path: `/o/${seed().organizations.northwind.id}`,
        name: "Northwind Academy",
      };
      const tabB = await context.newPage();
      // X signs in in tab A, Y in tab B. `first` finishes first and therefore loses the cookie.
      const tabs = { X: { page, ...lakeside }, Y: { page: tabB, ...northwind } };
      const [first, second] = order === "X first, then Y" ? [tabs.X, tabs.Y] : [tabs.Y, tabs.X];

      // Everything the first tab displays from now on, and every request it makes after its
      // sign-in, to prove nothing of the second account reaches it.
      await first.page.addInitScript(
        (names: string[]) => {
          const seen = new Set<string>();
          (window as unknown as { __seen: Set<string> }).__seen = seen;
          new MutationObserver(() => {
            const text = document.body?.innerText ?? "";
            for (const name of names) if (text.includes(name)) seen.add(name);
          }).observe(document, { childList: true, subtree: true, characterData: true });
        },
        [second.account.fullName, second.name],
      );
      const requestsOfFirst: string[] = [];
      first.page.on("request", (request) => {
        const path = new URL(request.url()).pathname;
        if (path.startsWith("/api/v1/")) requestsOfFirst.push(`${request.method()} ${path}`);
      });
      const logouts: string[] = [];
      for (const tab of [page, tabB]) {
        tab.on("request", (request) => {
          if (request.url().endsWith("/api/v1/auth/logout/")) logouts.push(request.url());
        });
      }

      // Hold the first tab's move to its signed-in page (document or router payload).
      let held!: () => void;
      const reachedPage = new Promise<void>((resolve) => {
        held = resolve;
      });
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const documentLoads: string[] = [];
      first.page.on("request", (request) => {
        if (request.isNavigationRequest() && request.frame() === first.page.mainFrame()) {
          documentLoads.push(new URL(request.url()).pathname);
        }
      });
      await first.page.route(
        (url) => url.pathname === first.path,
        async (route) => {
          held();
          await released;
          const isRouterRequest = route.request().headers()["rsc"] === "1";
          if (isRouterRequest && routerRequest === "server-error") {
            await route.fulfill({ status: 500, contentType: "text/plain", body: "unavailable" });
          } else if (isRouterRequest && routerRequest === "network-error") {
            await route.abort("connectionreset");
          } else {
            await route.continue();
          }
        },
      );

      await first.page.goto(`/sign-in?${new URLSearchParams({ next: first.path })}`);
      await second.page.goto(`/sign-in?${new URLSearchParams({ next: second.path })}`);
      const firstLogin = first.page.waitForResponse((r) => r.url().endsWith("/api/v1/auth/login/"));
      await signInWithForm(first.page, first.account, "");
      const firstLoginResponse = await firstLogin;
      expect(firstLoginResponse.status()).toBe(200);
      const firstUserId = ((await firstLoginResponse.json()) as { user: { id: string } }).user.id;
      await reachedPage;
      const requestsBefore = requestsOfFirst.length;
      // The sign-in left its expectation in this tab's sessionStorage: the user id alone (no
      // token), so that a full page load cannot lose it.
      const record = await first.page.evaluate(() =>
        window.sessionStorage.getItem("aems.expectedSignIn"),
      );
      const parsed = JSON.parse(record ?? "null") as Record<string, unknown>;
      expect(Object.keys(parsed).sort()).toEqual(["attempt", "createdAt", "userId", "v"]);
      expect(parsed.userId).toBe(firstUserId);
      expect(record).not.toContain(".");
      // Marks this document: a full page load discards it with every module's memory.
      await first.page.evaluate(() => {
        (window as unknown as { __signInDocument: boolean }).__signInDocument = true;
      });
      const documentLoadsBefore = documentLoads.length;

      const secondLogin = second.page.waitForResponse((r) =>
        r.url().endsWith("/api/v1/auth/login/"),
      );
      await signInWithForm(second.page, second.account, "");
      expect((await secondLogin).status()).toBe(200);
      await expect(second.page).toHaveURL(second.path);
      await expectOverview(second.page, second.name);
      // The shared cookie is now the second sign-in's.
      expect((await context.cookies()).some((cookie) => cookie.name === "aems_refresh")).toBe(true);

      // The first tab restores its session now, from the second account's cookie.
      const identified = first.page.waitForResponse(
        (r) => r.url().endsWith("/api/v1/auth/me/") && r.request().method() === "GET",
      );
      release();
      const identity = await identified;
      expect(identity.status()).toBe(200);
      // The race really happened: the cookie restored the second account in the first tab.
      expect(((await identity.json()) as { full_name: string }).full_name).toBe(
        second.account.fullName,
      );

      // The first tab refuses it and says why, without naming either account.
      await expect(first.page).toHaveURL("/signed-out?reason=switched");
      await expect(
        first.page.getByRole("heading", { level: 1, name: "You're signed out" }),
      ).toBeVisible();
      await expect(first.page.getByText(/Another account signed in to AEMS/)).toBeVisible();
      if (fullPageLoad) {
        // The page really was loaded afresh: a document request for the signed-in page, and the
        // sign-in's document (and its module memory) is gone.
        expect(documentLoads.slice(documentLoadsBefore)).toContain(first.path);
      }
      expect(
        await first.page.evaluate(
          () => (window as unknown as { __signInDocument?: boolean }).__signInDocument ?? false,
        ),
      ).toBe(!fullPageLoad);
      // The expectation was used up.
      expect(
        await first.page.evaluate(() => window.sessionStorage.getItem("aems.expectedSignIn")),
      ).toBe(null);
      // Nothing of the second account was ever shown, and no protected data was requested: only
      // the session restore and the identity check.
      expect(
        await first.page.evaluate(() => [...(window as unknown as { __seen: Set<string> }).__seen]),
      ).toEqual([]);
      expect(
        requestsOfFirst
          .slice(requestsBefore)
          .filter((r) => !/\/auth\/(csrf|token\/refresh|me)\/$/.test(r)),
      ).toEqual([]);
      expect(
        await first.page.evaluate(() => window.localStorage.getItem("aems.lastOrganization")),
      ).toBe(null);

      // The second account is untouched: nothing was revoked, and its tab works, also reloaded.
      expect(logouts).toEqual([]);
      await expectOverview(second.page, second.name);
      await second.page.reload();
      await expectOverview(second.page, second.name);

      // The first user can sign in again, deliberately, and gets their own account.
      await first.page.unroute((url) => url.pathname === first.path);
      await expect(first.page.getByRole("link", { name: "Sign in" })).toBeVisible();
      await signInWithForm(
        first.page,
        first.account,
        `/sign-in?${new URLSearchParams({ next: first.path })}`,
      );
      await expect(first.page).toHaveURL(first.path);
      await expectOverview(first.page, first.name);
    });
  }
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

    // Keyboard users meet "Skip to main content" first. Following it (#main) moves focus to the
    // main region and must leave the valid link usable: the reset below completes with it.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press("Tab");
    await expect(page.getByRole("link", { name: "Skip to main content" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("#main")).toBeFocused();
    await expect(page).toHaveURL("/reset-password#main");
    await expect(page.getByLabel("New password", { exact: true })).toBeVisible();
    await expect(page.getByText("This reset link can't be used")).toHaveCount(0);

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

  test("a consumed link never comes back: router updates, back and forward, remount", async ({
    page,
  }) => {
    const token = `e2e-fragment-${randomUUID()}`;
    const leaks: string[] = [];
    page.on("request", (request) => {
      const headers = Object.values(request.headers()).join("\n");
      if (`${request.url()}\n${headers}`.includes(token)) leaks.push(request.url());
    });
    page.on("console", (message) => {
      if (message.text().includes(token)) leaks.push(`console: ${message.text()}`);
    });
    const address = () => page.evaluate(() => window.location.href);

    await page.goto(`/reset-password#uid=AAAA&token=${token}`);
    await expect(page.getByLabel("New password", { exact: true })).toBeVisible();
    await expect.poll(address).toBe("http://localhost:3100/reset-password");

    // An ordinary router update (as a server action or router.refresh() makes) used to write the
    // fragment back from the router's own URL. The push after it is processed in order, so once
    // the next page shows, the refresh has been committed to the history entry.
    const refreshed = page.waitForResponse(
      (response) => response.request().headers()["rsc"] === "1",
    );
    await page.evaluate(() => {
      (window as unknown as { next: { router: { refresh(): void } } }).next.router.refresh();
    });
    await refreshed;
    await expect.poll(address).toBe("http://localhost:3100/reset-password");
    await page.evaluate(() => {
      (window as unknown as { next: { router: { push(href: string): void } } }).next.router.push(
        "/forgot-password",
      );
    });
    await expect(
      page.getByRole("heading", { level: 1, name: "Reset your password" }),
    ).toBeVisible();

    // Back and forward: the entry is the clean URL, and the remounted page has no link to use.
    await page.goBack();
    await expect(page).toHaveURL("/reset-password");
    await expect(
      page.getByRole("alert").filter({ hasText: "This reset link can't be used" }),
    ).toBeVisible();
    expect(await address()).toBe("http://localhost:3100/reset-password");
    await page.goForward();
    await expect(page).toHaveURL("/forgot-password");
    await page.goBack();
    await expect(page).toHaveURL("/reset-password");
    await page.reload();
    await expect(
      page.getByRole("alert").filter({ hasText: "This reset link can't be used" }),
    ).toBeVisible();
    expect(await address()).toBe("http://localhost:3100/reset-password");

    // Never sent (URL, query, Referer or any header), logged or stored.
    expect(leaks).toEqual([]);
    const stored = await page.evaluate(() =>
      JSON.stringify([{ ...window.localStorage }, { ...window.sessionStorage }, document.cookie]),
    );
    expect(stored).not.toContain(token);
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
