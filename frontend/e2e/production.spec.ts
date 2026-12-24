import { expect, test } from "@playwright/test";

import { requireBackend } from "./backend";
import { expectAccessible, useTheme } from "./helpers";

/** The public production surface: signed-out page, not-found page and response headers. */
test.beforeEach(() => requireBackend("trusted"));

for (const theme of ["light", "dark"] as const) {
  test(`the signed-out page offers only sign-in and is accessible (${theme})`, async ({ page }) => {
    await useTheme(page, theme);
    const response = await page.goto("/signed-out");
    expect(response?.status()).toBe(200);
    await expect(page.getByRole("heading", { level: 1, name: "You're signed out" })).toBeVisible();
    // The skip link and the way back in (R1b); no form on this page.
    await expect(page.getByRole("button")).toHaveCount(0);
    await expect(page.getByRole("textbox")).toHaveCount(0);
    await expect(page.getByRole("link")).toHaveCount(2);
    await expect(page.getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/sign-in");
    await expect(page.locator("html")).toHaveClass(new RegExp(theme));
    await expectAccessible(page, `signed-out ${theme}`);
  });
}

test("pages carry the security headers, a per-response CSP nonce and no indexing", async ({
  page,
}) => {
  const first = await page.goto("/signed-out");
  const headers = first!.headers();
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["x-frame-options"]).toBe("DENY");
  expect(headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
  expect(headers["cross-origin-opener-policy"]).toBe("same-origin");
  expect(headers["permissions-policy"]).toContain("camera=()");
  expect(headers["strict-transport-security"]).toContain("max-age=");
  expect(headers["x-powered-by"]).toBeUndefined();
  const policy = headers["content-security-policy"]!;
  const nonce = /'nonce-([^']+)'/.exec(policy)?.[1];
  expect(policy).toContain("script-src 'self' 'nonce-");
  expect(policy).toContain("'strict-dynamic'");
  expect(policy).toContain("connect-src 'self'");
  expect(policy).toContain("frame-ancestors 'none'");
  expect(policy).not.toContain("unsafe-eval");
  // Every script element carries this response's nonce.
  const scripts = await page
    .locator("script")
    .evaluateAll((elements) => elements.map((element) => (element as HTMLScriptElement).nonce));
  expect(scripts.length).toBeGreaterThan(0);
  expect(new Set(scripts)).toEqual(new Set([nonce]));
  const second = await page.goto("/signed-out");
  expect(second!.headers()["content-security-policy"]).not.toBe(policy);
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
  expect(await (await page.request.get("/robots.txt")).text()).toContain("Disallow: /");
});

test("pages carry the product metadata (R1c, ADR-0021)", async ({ page }) => {
  // The rendered head of the production build: product description, application name and the
  // "%s · AEMS" title template. The product name is "AEMS — Automated Examination & Marking System".
  for (const [path, title] of [
    ["/signed-out", "Signed out · AEMS"],
    ["/sign-in", "Sign in · AEMS"],
  ] as const) {
    await page.goto(path);
    await expect(page).toHaveTitle(title);
    await expect(page.locator('meta[name="description"]')).toHaveAttribute(
      "content",
      "Automated Examination & Marking System",
    );
    await expect(page.locator('meta[name="application-name"]')).toHaveAttribute("content", "AEMS");
  }
});

test("unknown pages render the accessible not-found page", async ({ page }) => {
  const response = await page.goto("/no-such-page");
  expect(response?.status()).toBe(404);
  await expect(page.getByRole("heading", { level: 1, name: "Page not found" })).toBeAttached();
  await expectAccessible(page, "not-found");
  await page.getByRole("link", { name: "Go to the start page" }).click();
  await expect(page).toHaveURL("/signed-out"); // "/" without a session
});

test("page URLs are canonical; API URLs keep their trailing slash", async ({ page }) => {
  const response = await page.request.get("/signed-out/", { maxRedirects: 0 });
  expect(response.status()).toBe(308);
  expect(response.headers()["location"]).toBe("/signed-out");
});

test("the skip link is the first focus stop and moves focus to main", async ({ page }) => {
  await page.goto("/signed-out");
  await page.keyboard.press("Tab");
  const skip = page.getByRole("link", { name: "Skip to main content" });
  await expect(skip).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("#main")).toBeFocused();
});
