import { type Page } from "@playwright/test";

import { requireBackend, revoke, seed, signIn } from "./backend";
import { expect, test } from "./fixtures";

/** Session lifecycle in real browsers against the real backend (ADR-0020 part 2). */
test.beforeEach(() => requireBackend("trusted"));

function overviewPath() {
  return `/o/${seed().organizations.northwind.id}`;
}

/** Where a tab goes when its session ends on `path` (R1b: sign-in returns there). */
function signedOutFrom(path: string) {
  return `/signed-out?${new URLSearchParams({ next: path })}`;
}

async function openOverview(page: Page) {
  await page.goto(overviewPath());
  await expect(page.getByRole("heading", { level: 1, name: "Overview" })).toBeVisible();
}

/** Every access token the browser received from the refresh endpoint. */
function collectAccessTokens(page: Page): string[] {
  const tokens: string[] = [];
  page.on("response", async (response) => {
    if (response.url().endsWith("/api/v1/auth/token/refresh/") && response.status() === 200) {
      tokens.push(((await response.json()) as { access_token: string }).access_token);
    }
  });
  return tokens;
}

test("an anonymous visitor lands on the signed-out page", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveURL("/signed-out");
  await expect(page.getByRole("heading", { level: 1, name: "You're signed out" })).toBeVisible();
  await page.goto(overviewPath());
  await expect(page).toHaveURL(signedOutFrom(overviewPath()));
});

test("the session is restored on reload, and tokens never leave memory", async ({
  page,
  context,
  accounts,
}) => {
  const tokens = collectAccessTokens(page);
  const urls: string[] = [];
  const console: string[] = [];
  page.on("request", (request) => urls.push(request.url()));
  page.on("console", (message) => console.push(message.text()));
  const signedIn = await signIn(page, accounts.multi);

  await openOverview(page);
  await page.reload();
  await expect(page.getByRole("heading", { level: 2, name: "Organization profile" })).toBeVisible();
  await expect(page.getByText("northwind-academy")).toBeVisible();
  expect(tokens.length).toBeGreaterThanOrEqual(2); // one restore per page load

  const secrets = [...tokens, signedIn.accessToken];
  const storage = await page.evaluate(() => ({
    local: JSON.stringify({ ...window.localStorage }),
    session: JSON.stringify({ ...window.sessionStorage }),
    cookie: document.cookie,
    url: window.location.href,
  }));
  for (const secret of secrets) {
    expect(storage.local).not.toContain(secret);
    expect(storage.session).not.toContain(secret);
    expect(storage.cookie).not.toContain(secret);
    expect(urls.some((url) => url.includes(secret))).toBe(false);
    expect(console.some((line) => line.includes(secret))).toBe(false);
  }
  // Web Storage holds only the last organization id; the refresh cookie is HttpOnly.
  expect(Object.keys(JSON.parse(storage.local))).toEqual(
    expect.arrayContaining(["aems.lastOrganization"]),
  );
  expect(storage.cookie).not.toContain("aems_refresh");
  const refresh = (await context.cookies()).find((cookie) => cookie.name === "aems_refresh");
  expect(refresh).toMatchObject({ httpOnly: true, sameSite: "Strict", path: "/api/v1/auth/" });
  // No IndexedDB databases are created by the application.
  expect(await page.evaluate(async () => (await indexedDB.databases()).length)).toBe(0);
});

test("the access token is renewed before it expires", async ({ page, accounts }) => {
  await page.clock.install();
  await signIn(page, accounts.viewer);
  await openOverview(page);
  const renewal = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/v1/auth/token/refresh/") &&
      response.request().method() === "POST",
  );
  // Access tokens live 10 minutes; renewal is due 60 s before expiry.
  await page.clock.fastForward("09:05");
  expect((await renewal).status()).toBe(200);
  await expect(page.getByRole("heading", { level: 1, name: "Overview" })).toBeVisible();
});

test("a revoked session ends at the next renewal", async ({ page, accounts }) => {
  await page.clock.install();
  const session = await signIn(page, accounts.viewer);
  await openOverview(page);
  await revoke(session);
  await page.clock.fastForward("09:05");
  await expect(page).toHaveURL(signedOutFrom(overviewPath()));
});

test("a revoked session ends on the next API call (reactive refresh)", async ({
  page,
  accounts,
}) => {
  const session = await signIn(page, accounts.viewer);
  await openOverview(page);
  await revoke(session);
  const refreshes: number[] = [];
  page.on("response", (response) => {
    if (response.url().endsWith("/api/v1/auth/token/refresh/")) refreshes.push(response.status());
  });
  // A client-side navigation (no reload): the in-memory token is rejected (401), the single
  // refresh fails, and the session ends.
  await page.evaluate(() => {
    (window as unknown as { next: { router: { push(href: string): void } } }).next.router.push(
      "/organizations",
    );
  });
  await expect(page).toHaveURL(signedOutFrom("/organizations"));
  expect(refreshes).toEqual([401]);
});

test("a revoked session ends on reload", async ({ page, accounts }) => {
  const session = await signIn(page, accounts.viewer);
  await openOverview(page);
  await revoke(session);
  await page.reload();
  await expect(page).toHaveURL(signedOutFrom(overviewPath()));
  await expect(page.getByRole("heading", { level: 1, name: "You're signed out" })).toBeVisible();
});

test("two tabs restoring at the same moment keep the session (Web Locks)", async ({
  context,
  page,
  accounts,
}) => {
  await signIn(page, accounts.solo);
  const second = await context.newPage();
  const statuses: number[] = [];
  for (const tab of [page, second]) {
    tab.on("response", (response) => {
      if (response.url().endsWith("/api/v1/auth/token/refresh/")) statuses.push(response.status());
    });
  }
  const lakeside = `/o/${seed().organizations.lakeside.id}`;
  await Promise.all([page.goto(lakeside), second.goto(lakeside)]);
  for (const tab of [page, second]) {
    await expect(tab.getByRole("heading", { level: 1, name: "Overview" })).toBeVisible();
  }
  // Both rotations succeeded one after the other: no reuse, no revocation.
  expect(statuses).toEqual([200, 200]);
  await page.reload();
  await expect(page.getByRole("heading", { level: 1, name: "Overview" })).toBeVisible();
});

test("ending the session in one tab ends it in every tab", async ({ context, page, accounts }) => {
  const session = await signIn(page, accounts.solo);
  const second = await context.newPage();
  const lakeside = `/o/${seed().organizations.lakeside.id}`;
  await page.goto(lakeside);
  await expect(page.getByRole("heading", { level: 1, name: "Overview" })).toBeVisible();
  await second.goto(lakeside);
  await expect(second.getByRole("heading", { level: 1, name: "Overview" })).toBeVisible();
  await revoke(session);
  await page.reload(); // this tab discovers the revocation...
  await expect(page).toHaveURL(signedOutFrom(lakeside));
  await expect(second).toHaveURL(signedOutFrom(lakeside)); // ...and tells the other one
  await expect(second.getByText("northwind-academy")).toHaveCount(0);
});
