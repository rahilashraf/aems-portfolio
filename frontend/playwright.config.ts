import { defineConfig, devices } from "@playwright/test";

/**
 * Browser and proxy verification (ADR-0020). The servers are production builds (`pnpm build`
 * first); review routes require AEMS_ENABLE_DEV_ROUTES=true at build time.
 *
 * Real-backend specs need the E2E stack (e2e/stack/stack.sh) and E2E_BACKEND=true. Two Next.js
 * servers proxy to it:
 * - :3100 trusts one proxy hop (AEMS_TRUSTED_PROXY_HOPS=1): tests act as the load balancer and
 *   send each test's client address in X-Forwarded-For;
 * - :3101 trusts none (the secure default): every forwarded header from the client is dropped.
 *
 * PW_CHROMIUM_EXECUTABLE lets a local environment use a pre-installed Chromium; CI installs the
 * browsers that match this Playwright version.
 */
const API_ORIGIN = process.env.AEMS_API_ORIGIN ?? "http://localhost:18000";
const chromiumPath = process.env.PW_CHROMIUM_EXECUTABLE;
const chromiumLaunch = chromiumPath ? { launchOptions: { executablePath: chromiumPath } } : {};
const REQUEST_SPECS = /(proxy|api-contract)\.spec\.ts/;

function server(port: number, hops: number) {
  return {
    command: `pnpm start -p ${port}`,
    url: `http://localhost:${port}/robots.txt`,
    env: { AEMS_API_ORIGIN: API_ORIGIN, AEMS_TRUSTED_PROXY_HOPS: String(hops) },
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  };
}

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : [["list"]],
  timeout: 45_000,
  use: {
    baseURL: "http://localhost:3100",
    trace: "off",
  },
  projects: [
    {
      name: "chromium-desktop",
      testIgnore: REQUEST_SPECS,
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1440, height: 900 },
        ...chromiumLaunch,
      },
    },
    {
      name: "chromium-mobile",
      testIgnore: REQUEST_SPECS,
      use: { ...devices["Pixel 7"], ...chromiumLaunch },
    },
    {
      name: "webkit-desktop",
      testIgnore: REQUEST_SPECS,
      use: { ...devices["Desktop Safari"], viewport: { width: 1440, height: 900 } },
    },
    // HTTP-level proxy verification and the live API contract (no browser).
    { name: "proxy", testMatch: REQUEST_SPECS },
  ],
  webServer: [server(3100, 1), server(3101, 0)],
});
