import { type BrowserContext, type Page } from "@playwright/test";

import { revoke, requireBackend, seed, signIn, signInWithForm } from "./backend";
import { expect, test } from "./fixtures";

/**
 * CSRF bootstrap (R1b). WebKit exposes a cookie set by a fetch response to `document.cookie` only
 * some time later. The client read the new `csrftoken` back at once, found nothing and sent the
 * refresh without `X-CSRFToken`: Django answered 403 "CSRF token missing." and the session was
 * never restored (CI, webkit-desktop). `GET /auth/csrf/` now returns the masked token, which the
 * client uses directly.
 *
 * These tests reproduce that browser behaviour in every engine: an init script hides `csrftoken`
 * from scripts (always, or for the page's first moments), while the browser keeps sending the
 * cookie with requests, exactly as WebKit did. Nothing else about the page is changed.
 */
test.beforeEach(() => requireBackend("trusted"));

const LAKESIDE = () => `/o/${seed().organizations.lakeside.id}`;

/** Hide `csrftoken` from `document.cookie` for scripts: for good, or for the first `ms`. */
async function hideCsrfCookieFromScripts(context: BrowserContext, ms: number | null) {
  await context.addInitScript((hideForMs) => {
    let proto: object | null = Document.prototype;
    let descriptor: PropertyDescriptor | undefined;
    while (proto && !(descriptor = Object.getOwnPropertyDescriptor(proto, "cookie"))) {
      proto = Object.getPrototypeOf(proto) as object | null;
    }
    if (!proto || !descriptor?.get || !descriptor.set) throw new Error("document.cookie");
    const { get, set } = descriptor;
    const hidden = () => hideForMs === null || performance.now() < hideForMs;
    Object.defineProperty(proto, "cookie", {
      configurable: true,
      get(this: Document) {
        const value = get.call(this) as string;
        if (!hidden()) return value;
        return value
          .split("; ")
          .filter((part) => !part.startsWith("csrftoken="))
          .join("; ");
      },
      set(this: Document, value: string) {
        set.call(this, value);
      },
    });
  }, ms);
}

/** Every auth response status, and every token the CSRF endpoint handed out. */
function watchAuth(page: Page) {
  const refreshes: number[] = [];
  const csrfFailures: string[] = [];
  const issued: string[] = [];
  const urls: string[] = [];
  page.on("request", (request) => urls.push(request.url()));
  page.on("response", async (response) => {
    const url = response.url();
    if (url.endsWith("/api/v1/auth/token/refresh/")) refreshes.push(response.status());
    if (url.endsWith("/api/v1/auth/csrf/") && response.ok()) {
      issued.push(((await response.json()) as { csrf_token: string }).csrf_token);
      expect(response.headers()["cache-control"]).toContain("no-store");
    }
    if (response.status() === 403 && url.includes("/api/v1/auth/")) {
      csrfFailures.push(`${response.request().method()} ${url}`);
    }
  });
  return { refreshes, csrfFailures, issued, urls };
}

async function expectOverview(page: Page) {
  await expect(page.getByRole("heading", { level: 1, name: "Overview" })).toBeVisible();
}

async function expectNoTokenLeak(page: Page, issued: string[], urls: string[]) {
  expect(issued.length).toBeGreaterThan(0);
  const stored = await page.evaluate(() =>
    JSON.stringify([{ ...window.localStorage }, { ...window.sessionStorage }]),
  );
  for (const token of issued) {
    expect(urls.some((url) => url.includes(token))).toBe(false);
    expect(stored).not.toContain(token);
  }
}

test("first-visit sign-in, renewal, a second tab and sign-out with an unreadable CSRF cookie", async ({
  context,
  page,
  accounts,
}) => {
  await hideCsrfCookieFromScripts(context, null);
  await page.clock.install();
  const watched = watchAuth(page);

  // First visit: no cookies at all. Sign in through the form; the session restores at once.
  await signInWithForm(
    page,
    accounts.solo,
    `/sign-in?${new URLSearchParams({ next: LAKESIDE() })}`,
  );
  await expect(page).toHaveURL(LAKESIDE());
  await expectOverview(page);
  expect(await page.evaluate(() => document.cookie.includes("csrftoken="))).toBe(false);

  // Token refresh after sign-in (renewal is due 60 s before the 10-minute expiry).
  const renewal = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/v1/auth/token/refresh/") &&
      response.request().method() === "POST",
  );
  await page.clock.fastForward("09:05");
  expect((await renewal).status()).toBe(200);
  await expectOverview(page);

  // A second tab restores the same session.
  const second = await context.newPage();
  const secondWatched = watchAuth(second);
  await second.goto(LAKESIDE());
  await expectOverview(second);

  // Sign-out checks whose session the cookie holds (a refresh, which needs the CSRF header),
  // revokes it by bearer token, then clears the cookie with a refresh the server rejects.
  const refreshesBeforeSignOut = watched.refreshes.length;
  const logout = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/v1/auth/logout/") && response.request().method() === "POST",
  );
  await page
    .getByRole("button", { name: /Account menu$/ })
    .filter({ visible: true })
    .first()
    .click();
  await page.getByRole("menu").getByRole("menuitem", { name: "Sign out" }).click();
  expect((await logout).status()).toBe(204);
  await expect(page).toHaveURL("/signed-out");
  await expect(second).toHaveURL("/signed-out");

  expect(watched.csrfFailures).toEqual([]);
  expect(secondWatched.csrfFailures).toEqual([]);
  const beforeSignOut = watched.refreshes.slice(0, refreshesBeforeSignOut);
  expect(beforeSignOut.length).toBeGreaterThan(0);
  expect(beforeSignOut.every((status) => status === 200)).toBe(true);
  await expect.poll(() => watched.refreshes.slice(refreshesBeforeSignOut)).toEqual([200, 401]);
  expect(secondWatched.refreshes).toEqual([200]);
  await expectNoTokenLeak(
    page,
    [...watched.issued, ...secondWatched.issued],
    [...watched.urls, ...secondWatched.urls],
  );
});

test("two tabs restoring at the same moment with an unreadable CSRF cookie", async ({
  context,
  page,
  accounts,
}) => {
  await hideCsrfCookieFromScripts(context, null);
  await signIn(page, accounts.solo); // API sign-in: no csrftoken cookie in the browser yet
  const second = await context.newPage();
  const watched = [watchAuth(page), watchAuth(second)];

  await Promise.all([page.goto(LAKESIDE()), second.goto(LAKESIDE())]);
  await expectOverview(page);
  await expectOverview(second);

  // Both bootstraps ran one after the other (Web Lock), so both tokens match the one cookie.
  expect(watched.flatMap((tab) => tab.csrfFailures)).toEqual([]);
  expect(watched.flatMap((tab) => tab.refreshes)).toEqual([200, 200]);
  const cookies = (await context.cookies()).filter((cookie) => cookie.name === "csrftoken");
  expect(cookies).toHaveLength(1);
});

test("restoring right after an API sign-in while the new CSRF cookie is not yet visible (the CI failure)", async ({
  context,
  page,
  accounts,
}) => {
  // The webkit-desktop failure: API sign-in, then the first page load. The cookie becomes
  // readable only after the page's first moments, as in WebKit.
  await hideCsrfCookieFromScripts(context, 3_000);
  const session = await signIn(page, accounts.solo);
  const watched = watchAuth(page);
  await page.goto(LAKESIDE());
  await expectOverview(page);
  expect(watched.csrfFailures).toEqual([]);
  expect(watched.refreshes).toEqual([200]);

  // Revocation still ends the session on reload.
  await revoke(session);
  await page.reload();
  await expect(page).toHaveURL(`/signed-out?${new URLSearchParams({ next: LAKESIDE() })}`);
  expect(watched.csrfFailures).toEqual([]);
  await expectNoTokenLeak(page, watched.issued, watched.urls);
});
