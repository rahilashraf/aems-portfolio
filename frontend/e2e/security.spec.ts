import { requireBackend, seed, signIn } from "./backend";
import { expect, test } from "./fixtures";

/** Browser-enforced security behaviour against the real backend (ADR-0020 part 2). */
test.beforeEach(() => requireBackend("trusted"));

test("the CSP blocks script injected into the page markup", async ({ page }) => {
  // Simulate stored or reflected XSS: inject markup into the real server response, keeping the
  // real headers (and therefore this response's CSP and nonce).
  await page.route("**/signed-out", async (route) => {
    const response = await route.fetch();
    const html = (await response.text()).replace(
      "<body>",
      '<body><script>window.__injected = true</script><img src="data:," onerror="window.__handler = true">' +
        '<script src="data:text/javascript,window.__external=true"></script>',
    );
    await route.fulfill({ response, body: html });
  });
  const violations: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error" && /Content Security Policy/.test(message.text()))
      violations.push(message.text());
  });
  await page.goto("/signed-out");
  await expect(page.getByRole("heading", { level: 1, name: "You're signed out" })).toBeVisible();
  const flags = await page.evaluate(() => {
    const w = window as unknown as Record<string, unknown>;
    return {
      inline: w.__injected === true,
      handler: w.__handler === true,
      external: w.__external === true,
    };
  });
  expect(flags).toEqual({ inline: false, handler: false, external: false });
  expect(violations.length).toBeGreaterThanOrEqual(3);
  // The page's own nonce-bearing scripts still ran (React hydrated: the theme class is applied).
  await expect(page.locator("html")).toHaveClass(/light|dark/);
});

test("the CSP blocks connections to other origins", async ({ page }) => {
  await page.goto("/signed-out");
  const outcome = await page.evaluate(async () => {
    try {
      await fetch("http://127.0.0.1:18000/api/v1/");
      return "connected";
    } catch {
      return "blocked";
    }
  });
  expect(outcome).toBe("blocked");
});

test("another origin can neither read the API nor use the session", async ({ page, accounts }) => {
  await signIn(page, accounts.multi);
  await page.goto(`/o/${seed().organizations.northwind.id}`);
  await expect(page.getByRole("heading", { level: 1, name: "Overview" })).toBeVisible();
  // An attacker's page on another site, without our CSP: only the browser's same-origin policy,
  // the absent CORS headers and SameSite=Strict protect the API and the session.
  const attacker = await page.context().newPage();
  await attacker.route("http://attacker.test/", (route) =>
    route.fulfill({ contentType: "text/html", body: "<!doctype html><title>attacker</title>" }),
  );
  await attacker.goto("http://attacker.test/");
  const attempts = await attacker.evaluate(async () => {
    const outcomes: string[] = [];
    for (const [path, init] of [
      ["/api/v1/auth/me/", { credentials: "include" }],
      ["/api/v1/auth/token/refresh/", { method: "POST", credentials: "include" }],
    ] as const) {
      try {
        const response = await fetch(`http://localhost:3100${path}`, init as RequestInit);
        outcomes.push(`read ${response.status}`);
      } catch {
        outcomes.push("blocked");
      }
    }
    return outcomes;
  });
  expect(attempts).toEqual(["blocked", "blocked"]);
  // The cross-site refresh carried no cookie: the victim's session is intact (no reuse revocation).
  await page.reload();
  await expect(page.getByRole("heading", { level: 1, name: "Overview" })).toBeVisible();
});

test("a refresh without the CSRF header is rejected even from the application origin", async ({
  page,
  accounts,
}) => {
  await signIn(page, accounts.solo);
  await page.goto("/signed-out");
  const result = await page.evaluate(async () => {
    const response = await fetch("/api/v1/auth/token/refresh/", {
      method: "POST",
      credentials: "same-origin",
    });
    return { status: response.status, code: ((await response.json()) as { code: string }).code };
  });
  expect(result).toEqual({ status: 403, code: "csrf_failed" });
});
