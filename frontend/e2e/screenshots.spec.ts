import { mkdirSync } from "node:fs";

import { type Page } from "@playwright/test";

import { BACKEND, seed, signIn } from "./backend";
import { expect, test } from "./fixtures";
import { DEV_ROUTES, useTheme } from "./helpers";

/**
 * Review screenshots (desktop and mobile, light and dark). Opt-in: SCREENSHOTS=1. Saved to
 * `screenshots/` and uploaded as a CI artifact; not compared (no visual-regression baseline).
 */
test.skip(process.env.SCREENSHOTS !== "1", "Set SCREENSHOTS=1 to capture review screenshots");
test.skip(({ browserName }) => browserName !== "chromium", "Captured once, with Chromium");
test.use({ deviceScaleFactor: 2 });

async function capture(page: Page, name: string, theme: string, device: string, fullPage = false) {
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() =>
    Promise.allSettled(
      document
        .getAnimations()
        .filter((a) => a.effect?.getComputedTiming().iterations !== Infinity)
        .map((a) => a.finished),
    ),
  );
  mkdirSync("screenshots", { recursive: true });
  await page.screenshot({ path: `screenshots/${name}-${device}-${theme}.png`, fullPage });
}

for (const theme of ["light", "dark"] as const) {
  test(`application pages (${theme})`, async ({ page }, info) => {
    test.skip(!BACKEND, "Requires the real-backend stack");
    const device = info.project.name.includes("mobile") ? "mobile" : "desktop";
    await useTheme(page, theme);
    await page.goto("/signed-out");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await capture(page, "signed-out", theme, device);

    // R1b: the public authentication pages.
    await page.getByRole("link", { name: "Sign in" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Sign in to AEMS" })).toBeVisible();
    await capture(page, "sign-in", theme, device);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByText("Enter your email address.")).toBeVisible();
    await capture(page, "sign-in-validation", theme, device);
    await page.goto("/forgot-password");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await capture(page, "forgot-password", theme, device);
    await page.goto("/reset-password#uid=MQ&token=screenshot-only");
    await expect(page.getByLabel("New password", { exact: true })).toBeVisible();
    await capture(page, "reset-password", theme, device);

    // The overview as the Owner of Northwind Academy.
    await signIn(page, seed().accounts.ownerA);
    await page.goto(`/o/${seed().organizations.northwind.id}`);
    await expect(page.getByText("northwind-academy")).toBeVisible();
    await capture(page, "overview", theme, device);
    if (device === "mobile") {
      await page.getByRole("button", { name: "Toggle navigation" }).click();
      await expect(page.getByRole("navigation", { name: "Main navigation" })).toBeVisible();
      await capture(page, "overview-navigation", theme, device);
    }

    // The chooser for an account with two pages of organizations (signing in replaces the
    // refresh cookie, so the next page load restores this account's session).
    await signIn(page, seed().accounts.many);
    await page.goto("/organizations");
    await expect(page.getByRole("navigation", { name: "Pagination" })).toBeVisible();
    await capture(page, "organizations", theme, device, true);

    // R1b: the account menu and the account pages.
    await page
      .getByRole("button", { name: /Account menu$/ })
      .filter({ visible: true })
      .first()
      .click();
    await expect(page.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
    await capture(page, "account-menu", theme, device);
    await page.keyboard.press("Escape");
    await page.goto("/account/password");
    await expect(page.getByLabel("Current password", { exact: true })).toBeVisible();
    await capture(page, "account-password", theme, device, true);
    await page.goto("/account/sessions");
    await expect(page.getByRole("list", { name: "Active sessions" })).toBeVisible();
    await capture(page, "account-sessions", theme, device, true);
    await page.getByRole("button", { name: "Sign out other sessions" }).click();
    await expect(page.getByRole("alertdialog")).toBeVisible();
    await capture(page, "account-sessions-confirm", theme, device);
    await page.getByRole("button", { name: "Cancel" }).click();
  });

  for (const target of [
    { path: "/dev/shell", name: "dev-shell", fullPage: false },
    { path: "/dev/ui", name: "dev-gallery", fullPage: true },
  ]) {
    test(`${target.name} (${theme})`, async ({ page }, info) => {
      test.skip(!DEV_ROUTES, "Requires review routes");
      await useTheme(page, theme);
      await page.goto(target.path);
      await expect(page.locator("h1").first()).toBeVisible();
      const device = info.project.name.includes("mobile") ? "mobile" : "desktop";
      await capture(page, target.name, theme, device, target.fullPage);
    });
  }
}
