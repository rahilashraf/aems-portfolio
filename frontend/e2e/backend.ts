import { randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  type APIRequestContext,
  type Page,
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
  lanes: Record<Lane, Personas<Account[]>>;
}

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
 * Sign in exactly as FE-2's form will: POST /api/v1/auth/login/ on the frontend origin, so the
 * browser stores the first-party HttpOnly refresh cookie.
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
