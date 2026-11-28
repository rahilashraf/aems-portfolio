import { test as base } from "@playwright/test";

import { type Account, type Personas, laneFor, personas, uniqueClientAddress } from "./backend";

/**
 * `test` for real-backend specs: every test gets its lane's accounts (one lane per Playwright
 * project, so projects never share sessions or rate-limit budgets) and its own client address,
 * sent as the trusted load balancer would send it.
 */
export const test = base.extend<{
  accounts: Personas<Account>;
  clientAddress: string;
}>({
  clientAddress: async ({}, use) => {
    await use(uniqueClientAddress());
  },
  extraHTTPHeaders: async ({ extraHTTPHeaders, clientAddress }, use) => {
    await use({ ...extraHTTPHeaders, "X-Forwarded-For": clientAddress });
  },
  accounts: async ({}, use, info) => {
    await use(personas(laneFor(info.project.name), info.titlePath.join(" › ")));
  },
});

export { expect } from "@playwright/test";
