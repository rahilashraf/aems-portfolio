import { execFileSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  type APIRequestContext,
  type Page,
  expect,
  request as playwrightRequest,
  test,
} from "@playwright/test";

/**
 * Real-backend E2E support (FE-1B). The stack (e2e/stack) runs the unchanged Django backend;
 * e2e/stack/seed.ts creates the accounts through public and platform APIs only.
 *
 * Phases (ADR-0020 part 2):
 * - "untrusted": Django trusts no forwarded header (DJANGO_TRUSTED_PROXY_COUNT=0).
 * - "trusted": Django trusts the frontend proxy's single X-Forwarded-For value (=1), as the
 *   documented production configuration does.
 */
export const BACKEND = process.env.E2E_BACKEND === "true";
export const PHASE = (process.env.E2E_PHASE ?? "trusted") as "trusted" | "untrusted";
export const BACKEND_URL = process.env.E2E_BACKEND_URL ?? "http://localhost:18000";
export const MAILPIT_URL = process.env.E2E_MAILPIT_URL ?? "http://localhost:18025";
/** Frontend that trusts one proxy hop (simulated load balancer in front of it). */
export const TRUSTED_FRONTEND = "http://localhost:3100";
/** Frontend that trusts no forwarded header (directly exposed). */
export const UNTRUSTED_FRONTEND = "http://localhost:3101";

export function requireBackend(phase?: "trusted" | "untrusted") {
  test.skip(!BACKEND, "Requires the real-backend stack (E2E_BACKEND=true)");
  if (phase) test.skip(PHASE !== phase, `Runs in the ${phase} phase`);
}

export interface Account {
  email: string;
  password: string;
  fullName: string;
}

interface SeedState {
  organizations: {
    northwind: { id: string; name: string };
    lakeside: { id: string; name: string };
    provisioning: { id: string; name: string };
    campuses: string[];
  };
  accounts: { platform: Account; ownerA: Account; ownerB: Account; many: Account };
  lanes: Record<
    Lane,
    Personas<Account[]> & {
      account: Record<AccountTest, Account[]>;
      /** Dedicated to the simultaneous sign-in tests (L7); none in the proxy lane. */
      simultaneous: { lakeside: Account[]; northwind: Account[] };
    }
  >;
}

/** Tests that change an account (password, sessions) get a dedicated account (stack/seed.ts). */
export type AccountTest = "signin" | "password" | "reset" | "sessions";

export type Lane = "desktop" | "mobile" | "webkit" | "proxy";
export interface Personas<T> {
  /** Admin in Northwind Academy and Member in Lakeside University. */
  multi: T;
  /** Northwind Academy member whose only role has no permissions. */
  viewer: T;
  /** Member of Lakeside University only. */
  solo: T;
}

/** One account per persona, chosen deterministically from `key` (spreads per-account limits). */
export function personas(lane: Lane, key: string): Personas<Account> {
  const all = seed().lanes[lane];
  let hash = 0;
  for (const char of key) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const pick = (list: Account[]) => list[hash % list.length]!;
  return { multi: pick(all.multi), viewer: pick(all.viewer), solo: pick(all.solo) };
}

/** The dedicated account for an account-changing test: one per lane, test and retry attempt. */
export function dedicatedAccount(lane: Lane, test: AccountTest, retry: number): Account {
  const accounts = seed().lanes[lane].account[test];
  const account = accounts[retry];
  if (!account) throw new Error(`No dedicated ${test} account for retry ${retry} in ${lane}`);
  return account;
}

let cached: SeedState | null = null;
export function seed(): SeedState {
  // Playwright loads specs as CommonJS: resolve relative to this directory, not import.meta.
  cached ??= JSON.parse(readFileSync(join(__dirname, ".state", "seed.json"), "utf8")) as SeedState;
  return cached;
}

export function laneFor(projectName: string): Lane {
  if (projectName.includes("mobile")) return "mobile";
  if (projectName.includes("webkit")) return "webkit";
  if (projectName === "proxy") return "proxy";
  return "desktop";
}

/**
 * A distinct client address per test (TEST-NET-2 range). In the trusted phase the frontend
 * trusts one hop, so this header plays the load balancer's role and each test gets its own
 * per-IP rate-limit budget, as separate users behind a real load balancer would.
 */
export function uniqueClientAddress(): string {
  return `198.18.${randomInt(0, 256)}.${randomInt(1, 255)}`;
}

export interface SignedIn {
  /** Used only to revoke the session server-side from the test, never by the application. */
  accessToken: string;
}

/**
 * Sign in through the API exactly as the sign-in form does (POST /api/v1/auth/login/ on the
 * frontend origin), so the browser stores the first-party HttpOnly refresh cookie. Tests of other
 * features use this; the sign-in form itself is exercised by `signInWithForm` (account specs).
 */
export async function signIn(page: Page, account: Account): Promise<SignedIn> {
  const response = await page.request.post("/api/v1/auth/login/", {
    data: { email: account.email, password: account.password },
  });
  if (response.status() !== 200) {
    throw new Error(
      `Sign-in failed for ${account.email}: ${response.status()} ${await response.text()}`,
    );
  }
  const body = (await response.json()) as { access_token: string };
  return { accessToken: body.access_token };
}

/** Revoke the session server-side (as another device would), using its bearer token. */
export async function revoke(session: SignedIn): Promise<void> {
  const context = await playwrightRequest.newContext({ baseURL: BACKEND_URL });
  const response = await context.post("/api/v1/auth/logout/", {
    headers: { Authorization: `Bearer ${session.accessToken}` },
  });
  await context.dispose();
  if (response.status() !== 204) throw new Error(`Revocation failed: ${response.status()}`);
}

export interface AuditRow {
  action: string;
  ip_address: string | null;
  request_id: string;
}

/** Audit rows for the given request ids, read as the platform administrator. */
export async function auditRows(requestIds: string[]): Promise<Map<string, AuditRow>> {
  const { platform } = seed().accounts;
  const api: APIRequestContext = await playwrightRequest.newContext({ baseURL: BACKEND_URL });
  try {
    const login = await api.post("/api/v1/auth/login/", {
      data: { email: platform.email, password: platform.password },
    });
    const token = ((await login.json()) as { access_token: string }).access_token;
    const headers = { Authorization: `Bearer ${token}` };
    const found = new Map<string, AuditRow>();
    let url: string | null = "/api/v1/platform/audit-logs/?page_size=100";
    for (let pages = 0; url && pages < 10 && found.size < requestIds.length; pages += 1) {
      const page = (await (await api.get(url, { headers })).json()) as {
        results: AuditRow[];
        next: string | null;
      };
      for (const row of page.results)
        if (requestIds.includes(row.request_id)) found.set(row.request_id, row);
      url = page.next ? new URL(page.next).pathname + new URL(page.next).search : null;
    }
    await api.post("/api/v1/auth/logout/", { headers });
    return found;
  } finally {
    await api.dispose();
  }
}

/** Address Django records for requests that carry no trusted forwarded value (the proxy hop). */
export function backendProxyHopPattern(): RegExp {
  // Docker publishes the backend port through the bridge gateway (e.g. 172.19.0.1).
  return /^(172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|127\.0\.0\.1|::1|::ffff:.*)$/;
}

/**
 * Sign in through the sign-in page as a user does (R1b): fill the form and submit. The caller
 * asserts where the application lands.
 */
export async function signInWithForm(page: Page, account: Account, path = "/sign-in") {
  if (path) await page.goto(path);
  await page.getByLabel("Email").fill(account.email);
  await page.getByLabel("Password", { exact: true }).fill(account.password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

/** Deliver queued password reset e-mails (the backend's own outbox command) to Mailpit. */
export function deliverPasswordResetEmails(): void {
  const script = process.env.E2E_STACK_SCRIPT ?? join(__dirname, "stack", "stack.sh");
  const out = execFileSync(script, ["manage", "deliver_password_reset_emails"], {
    encoding: "utf8",
    env: process.env,
  });
  if (!/delivered=\d+/.test(out)) throw new Error(`Unexpected delivery output: ${out}`);
}

/**
 * The newest password reset link e-mailed to `email`, as a path on the frontend under test
 * (`/reset-password#uid=…&token=…`). Polls Mailpit briefly: delivery is asynchronous SMTP.
 */
export async function passwordResetLink(email: string): Promise<string> {
  let link: string | null = null;
  await expect
    .poll(
      async () => {
        const search = (await (
          await fetch(
            `${MAILPIT_URL}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}&limit=5`,
          )
        ).json()) as { messages: { ID: string; Subject: string }[] };
        for (const summary of search.messages) {
          const message = (await (
            await fetch(`${MAILPIT_URL}/api/v1/message/${summary.ID}`)
          ).json()) as { Text: string };
          const match = /https?:\/\/[^\s/]+(\/reset-password#uid=[\w-]+&token=[\w-]+)/.exec(
            message.Text,
          );
          if (match?.[1]) {
            link = match[1];
            return true;
          }
        }
        return false;
      },
      { message: `password reset e-mail for ${email}`, timeout: 10_000 },
    )
    .toBe(true);
  return link!;
}
