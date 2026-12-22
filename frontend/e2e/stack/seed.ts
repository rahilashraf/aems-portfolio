/**
 * Seeds the real-backend E2E stack (FE-1B) using only what production already offers:
 * `createsuperuser`, the platform and tenant APIs, the invitation e-mail outbox command and the
 * e-mailed invitation links (read from Mailpit). No database writes, fixtures or backend changes.
 *
 * Run with Node 24 (type stripping):  node e2e/stack/seed.ts
 * Writes e2e/.state/seed.json (gitignored): generated passwords and the created ids.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const API = process.env.E2E_BACKEND_URL ?? "http://localhost:18000";
const MAILPIT = process.env.E2E_MAILPIT_URL ?? "http://localhost:18025";
const DOMAIN = "aems-e2e.test";

/** Browser lanes (one per Playwright project) get their own accounts: no shared sessions or limits. */
export const LANES = ["desktop", "mobile", "webkit", "proxy"] as const;
/**
 * R1b account tests sign in through the form (failed attempts count towards per-account limits),
 * change passwords and revoke sessions, so each gets its own account per lane
 * and attempt (CI retries once): ACCOUNT_TESTS × 2 accounts, Members of Lakeside University.
 * Sign-in and sign-out share one (neither changes the account). The proxy lane has no browser.
 */
export const ACCOUNT_TESTS = ["signin", "password", "reset", "sessions"] as const;
/**
 * The simultaneous sign-in tests (L7) sign two accounts in several times per lane, more than the
 * shared personas' per-account sign-in limits allow alongside the other tests, so they get their
 * own: two Lakeside University members and two Northwind Academy members per browser lane.
 */
const SIMULTANEOUS_ACCOUNTS = 2;
/** The chooser lists 12 organizations per page; "many" belongs to more, so pagination is real. */
const MANY_ORGANIZATIONS = 14;

type Json = Record<string, unknown>;

function password(): string {
  return `E2e-${randomBytes(12).toString("base64url")}-Pass`;
}

async function call(
  method: string,
  path: string,
  options: { body?: Json; token?: string; expect?: number[] } = {},
): Promise<Json> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (options.body) headers["Content-Type"] = "application/json";
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  const send = () =>
    fetch(`${API}${path}`, {
      method,
      headers,
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    });
  let response = await send();
  // The seed is one client: honour the backend's own rate limits (e.g. invitation_ip) by waiting
  // for Retry-After instead of failing. Production limits are never relaxed for the tests.
  for (let attempt = 0; response.status === 429 && attempt < 3; attempt += 1) {
    const wait = Number(response.headers.get("retry-after") ?? "60");
    process.stdout.write(`Rate limited on ${path}; waiting ${wait} s\n`);
    await new Promise((resolve) => setTimeout(resolve, (wait + 1) * 1000));
    response = await send();
  }
  const expected = options.expect ?? [200, 201];
  const text = await response.text();
  if (!expected.includes(response.status)) {
    throw new Error(`${method} ${path} -> ${response.status}: ${text}`);
  }
  return text ? (JSON.parse(text) as Json) : {};
}

async function login(email: string, secret: string): Promise<string> {
  const body = await call("POST", "/api/v1/auth/login/", { body: { email, password: secret } });
  return String(body.access_token);
}

/** `stack.sh` by default; E2E_STACK_SCRIPT points at an equivalent wrapper for a local stack. */
const STACK = process.env.E2E_STACK_SCRIPT ?? join(here, "stack.sh");

function stack(...args: string[]): string {
  return execFileSync(STACK, args, { encoding: "utf8", env: process.env });
}

async function invitationToken(email: string): Promise<string> {
  const search = (await fetch(
    `${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}&limit=5`,
  ).then((r) => r.json())) as { messages: { ID: string }[] };
  const [latest] = search.messages;
  if (!latest) throw new Error(`No invitation e-mail for ${email}`);
  const message = (await fetch(`${MAILPIT}/api/v1/message/${latest.ID}`).then((r) => r.json())) as {
    Text: string;
  };
  const match = /\/invitations\/accept#token=([A-Za-z0-9_-]{43})/.exec(message.Text);
  if (!match?.[1]) throw new Error(`No invitation link for ${email}`);
  return match[1];
}

async function deliver(): Promise<void> {
  const out = stack("manage", "deliver_invitation_emails");
  if (!/delivered=\d+/.test(out)) throw new Error(`Unexpected delivery output: ${out}`);
}

/** Accept as a new account (full name and password) or as a signed-in existing account. */
async function accept(
  email: string,
  account: { fullName: string; password: string; token?: string },
) {
  const token = await invitationToken(email);
  const body = account.token ? {} : { full_name: account.fullName, password: account.password };
  return call("POST", `/api/v1/invitations/${token}/accept/`, {
    body,
    ...(account.token ? { token: account.token } : {}),
  });
}

async function roleIds(orgId: string, token: string): Promise<Record<string, string>> {
  const page = await call("GET", `/api/v1/organizations/${orgId}/roles/?page_size=100`, { token });
  const roles = page.results as { id: string; system_key: string | null; name: string }[];
  return Object.fromEntries(roles.map((role) => [role.system_key ?? role.name, role.id]));
}

async function createOrganization(
  platformToken: string,
  org: { name: string; slug: string; type: string; owner: string },
): Promise<string> {
  const created = await call("POST", "/api/v1/platform/organizations/", {
    token: platformToken,
    body: {
      name: org.name,
      slug: org.slug,
      organization_type: org.type,
      timezone: "Europe/London",
      initial_owner_email: org.owner,
    },
  });
  return String(created.id);
}

interface Account {
  email: string;
  password: string;
  fullName: string;
}

function account(local: string, fullName: string): Account {
  return { email: `${local}@${DOMAIN}`, password: password(), fullName };
}

async function main() {
  // Platform administrator: the only account created outside the API, exactly as in production.
  const platform = account("platform", "Platform Administrator");
  process.env.DJANGO_SUPERUSER_PASSWORD = platform.password;
  process.env.DJANGO_SUPERUSER_FULL_NAME = platform.fullName;
  stack("manage", "createsuperuser", "--noinput", "--email", platform.email);
  delete process.env.DJANGO_SUPERUSER_PASSWORD;
  const platformToken = await login(platform.email, platform.password);

  const ownerA = account("owner.northwind", "Grace Hopper");
  const ownerB = account("owner.lakeside", "Katherine Johnson");
  const many = account("many", "Ada Lovelace");
  const northwind = await createOrganization(platformToken, {
    name: "Northwind Academy",
    slug: "northwind-academy",
    type: "school",
    owner: ownerA.email,
  });
  const lakeside = await createOrganization(platformToken, {
    name: "Lakeside University",
    slug: "lakeside-university",
    type: "university",
    owner: ownerB.email,
  });
  // Never activated: its initial Owner never accepts, so it stays closed to everyone.
  const provisioning = await createOrganization(platformToken, {
    name: "Harbor Training Institute",
    slug: "harbor-training",
    type: "training",
    owner: `owner.harbor@${DOMAIN}`,
  });
  const manyIds: string[] = [];
  for (let index = 1; index <= MANY_ORGANIZATIONS; index += 1) {
    const number = String(index).padStart(2, "0");
    manyIds.push(
      await createOrganization(platformToken, {
        name: `Campus ${number}`,
        slug: `campus-${number}`,
        type: index % 2 ? "training" : "other",
        owner: many.email,
      }),
    );
  }
  await deliver();
  await accept(ownerA.email, ownerA);
  await accept(ownerB.email, ownerB);
  await accept(many.email, many); // newest invitation: creates the account
  const manyToken = await login(many.email, many.password);
  for (let index = 1; index < MANY_ORGANIZATIONS; index += 1) {
    // Each organization queued its own invitation (newest first); accept the remaining ones.
    const search = (await fetch(
      `${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:"${many.email}"`)}&limit=50`,
    ).then((r) => r.json())) as { messages: { ID: string }[] };
    const message = search.messages[index];
    if (!message) throw new Error("Missing Campus invitation");
    const text = (
      (await fetch(`${MAILPIT}/api/v1/message/${message.ID}`).then((r) => r.json())) as {
        Text: string;
      }
    ).Text;
    const token = /\/invitations\/accept#token=([A-Za-z0-9_-]{43})/.exec(text)?.[1];
    await call("POST", `/api/v1/invitations/${token}/accept/`, { body: {}, token: manyToken });
  }

  const tokenA = await login(ownerA.email, ownerA.password);
  const tokenB = await login(ownerB.email, ownerB.password);
  const rolesA = await roleIds(northwind, tokenA);
  const rolesB = await roleIds(lakeside, tokenB);
  // A custom role with no permissions: membership without organization.view.
  const observer = await call("POST", `/api/v1/organizations/${northwind}/roles/`, {
    token: tokenA,
    body: { name: "Observer", description: "No permissions (E2E)", permissions: [] },
  });

  // Two accounts per persona and lane: tests spread over them (per-account login limits).
  type LaneAccounts = {
    multi: Account[];
    viewer: Account[];
    solo: Account[];
    account: Record<string, Account[]>;
    simultaneous: { lakeside: Account[]; northwind: Account[] };
  };
  const lanes: Record<string, LaneAccounts> = {};
  const invite = (orgId: string, token: string, email: string, roles: string[]) =>
    call("POST", `/api/v1/organizations/${orgId}/invitations/`, {
      token,
      body: { email, role_ids: roles },
    });
  for (const lane of LANES) {
    const personas: LaneAccounts = {
      multi: [],
      viewer: [],
      solo: [],
      account: {},
      simultaneous: { lakeside: [], northwind: [] },
    };
    for (const index of [1, 2]) {
      const multi = account(`multi${index}.${lane}`, "Alan Turing");
      const viewer = account(`viewer${index}.${lane}`, "Mary Jackson");
      const solo = account(`solo${index}.${lane}`, "Dorothy Vaughan");
      personas.multi.push(multi);
      personas.viewer.push(viewer);
      personas.solo.push(solo);
      await invite(northwind, tokenA, multi.email, [rolesA.admin!]);
      await invite(northwind, tokenA, viewer.email, [String(observer.id)]);
      await invite(lakeside, tokenB, solo.email, [rolesB.member!]);
    }
    for (const test of lane === "proxy" ? [] : ACCOUNT_TESTS) {
      personas.account[test] = [];
      for (const attempt of [0, 1]) {
        const owner = account(`${test}${attempt}.${lane}`, "Katherine Johnson");
        personas.account[test].push(owner);
        await invite(lakeside, tokenB, owner.email, [rolesB.member!]);
      }
    }
    for (let index = 1; lane !== "proxy" && index <= SIMULTANEOUS_ACCOUNTS; index += 1) {
      const lakesideMember = account(`simultaneous-l${index}.${lane}`, "Annie Easley");
      const northwindMember = account(`simultaneous-n${index}.${lane}`, "Evelyn Granville");
      personas.simultaneous.lakeside.push(lakesideMember);
      personas.simultaneous.northwind.push(northwindMember);
      await invite(lakeside, tokenB, lakesideMember.email, [rolesB.member!]);
      await invite(northwind, tokenA, northwindMember.email, [String(observer.id)]);
    }
    lanes[lane] = personas;
  }
  await deliver();
  const everyone = (key: "multi" | "viewer" | "solo") => LANES.flatMap((lane) => lanes[lane]![key]);
  const accountOwners = LANES.flatMap((lane) => [
    ...Object.values(lanes[lane]!.account).flat(),
    ...lanes[lane]!.simultaneous.lakeside,
    ...lanes[lane]!.simultaneous.northwind,
  ]);
  for (const person of [
    ...everyone("multi"),
    ...everyone("viewer"),
    ...everyone("solo"),
    ...accountOwners,
  ]) {
    await accept(person.email, person);
  }
  // multi also joins Lakeside as a Member, accepting as the existing, signed-in account.
  for (const multi of everyone("multi")) {
    await invite(lakeside, tokenB, multi.email, [rolesB.member!]);
  }
  await deliver();
  for (const multi of everyone("multi")) {
    const multiToken = await login(multi.email, multi.password);
    await accept(multi.email, { ...multi, token: multiToken });
    await call("POST", "/api/v1/auth/logout/", { token: multiToken, expect: [204] });
  }
  for (const token of [platformToken, manyToken, tokenA, tokenB]) {
    await call("POST", "/api/v1/auth/logout/", { token, expect: [204] });
  }

  const state = {
    organizations: {
      northwind: { id: northwind, name: "Northwind Academy" },
      lakeside: { id: lakeside, name: "Lakeside University" },
      provisioning: { id: provisioning, name: "Harbor Training Institute" },
      campuses: manyIds,
    },
    accounts: { platform, ownerA, ownerB, many },
    lanes,
  };
  const out = join(here, "..", ".state", "seed.json");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(state, null, 2), { mode: 0o600 });
  process.stdout.write(
    `Seeded ${Object.keys(lanes).length} lanes and ${3 + MANY_ORGANIZATIONS} organizations\n`,
  );
}

await main();
