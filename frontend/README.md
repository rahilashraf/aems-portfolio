# AEMS frontend

Next.js web application for AEMS. **Phase 1 Frontend:**

- **FE-1A:** foundation, design system and application shell.
- **FE-1B:** same-origin API proxy, session foundation, organization context and the read-only
  pages.
- **R1b:** sign-in, sign-out, password reset and change, and session management.

Architecture and decisions:
[ADR-0020](../docs/adr/0020-frontend-architecture.md). Security model and deployment gate:
[SECURITY.md](../SECURITY.md).

## Requirements

- Node.js 24 LTS (`.nvmrc`; `>=22.12` works).
- pnpm 10.28 via corepack: `corepack enable`.
- Docker with Compose v2.24 or newer, for the real-backend E2E stack.

## Commands

Run these inside `frontend/`, or use the `make fe-*` targets from the repository root.

| Command                                                                      | Purpose                                                                                          |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `pnpm install --frozen-lockfile`                                             | Install exact pinned versions (strict peer dependencies)                                         |
| `AEMS_API_ORIGIN=http://localhost:8000 AEMS_ENABLE_DEV_ROUTES=true pnpm dev` | Dev server proxying to the compose backend, with the review routes (`make fe-dev`)               |
| `pnpm format:check` · `pnpm lint` · `pnpm typecheck`                         | Prettier, ESLint (zero warnings), strict TypeScript                                              |
| `pnpm test` · `pnpm test:coverage`                                           | Vitest unit, component and OpenAPI contract tests (coverage gates: 85 % overall, 90 % `src/lib`) |
| `AEMS_API_ORIGIN=https://… pnpm build` · `pnpm start`                        | Production build and server (`AEMS_API_ORIGIN` is required in production)                        |
| `make fe-browser`                                                            | The full real-backend Playwright suite, as CI runs it (below)                                    |

## Real-backend end-to-end tests

`e2e/stack/` runs the **unchanged** Django backend (the docker-compose dev image) with PostgreSQL
17 and Mailpit. It uses ports 15432, 18000 and 18025, separate from the development stack.
`e2e/stack/seed.ts` creates the test data the way production would: `createsuperuser`, the
platform and tenant APIs, and the e-mailed invitation links. Passwords are generated per run and
written to the gitignored `e2e/.state/seed.json`.

The steps CI runs:

```bash
./e2e/stack/stack.sh up 0
```

```bash
node e2e/stack/seed.ts
```

```bash
AEMS_ENABLE_DEV_ROUTES=true AEMS_API_ORIGIN=http://localhost:18000 pnpm build
```

```bash
E2E_BACKEND=true E2E_PHASE=untrusted pnpm test:browser --project=proxy
```

```bash
./e2e/stack/stack.sh trust 1
```

```bash
E2E_BACKEND=true E2E_DEV_ROUTES=true E2E_PHASE=trusted SCREENSHOTS=1 pnpm test:browser
```

```bash
./e2e/stack/stack.sh down
```

Notes:

- **Phase 1 (`untrusted`):** Django trusts no forwarded header. It verifies cookies, CSRF, Host
  and Origin, trailing slashes, bodies and headers, and spoofing resistance.
- **Phase 2 (`trusted`):** Django trusts the proxy's single forwarded address. It runs every
  browser spec on desktop Chromium, mobile Chromium and desktop WebKit, plus the live API
  contract.
- **Two Next.js servers:**
  - `:3100` trusts one proxy hop; tests act as the load balancer and send each test's own client
    address.
  - `:3101` trusts none.
- **Rate limits are real.** Django's per-IP and per-account limits apply as in production. Re-run
  against a fresh stack (`stack.sh down`, then `up` and seed again) rather than repeatedly
  against the same one within 15 minutes.
- **Account tests** (`e2e/account.spec.ts`) sign in through the UI and change passwords and
  sessions, so the seed gives each a dedicated account per lane and retry attempt. The password
  reset test runs the backend's `deliver_password_reset_emails` command through
  `stack.sh manage` (`E2E_STACK_SCRIPT` can point at an equivalent wrapper) and reads the link
  from Mailpit. Seeding waits for `Retry-After` if the backend's invitation limit is reached.
- **Browsers:** install them with `pnpm exec playwright install chromium webkit`, or point
  `PW_CHROMIUM_EXECUTABLE` at an existing Chromium. Set `E2E_NO_BUILD=1` to reuse an
  already-built backend image.

## Routes

| Route                   | Content                                                                                     |
| ----------------------- | ------------------------------------------------------------------------------------------- |
| `/`                     | Restores the session, then opens the last organization or the chooser                       |
| `/organizations`        | Organization chooser (`GET /api/v1/organizations/`, 12 per page)                            |
| `/o/[orgId]`            | Read-only overview: organization profile (with `organization.view`) and the caller's access |
| `/signed-out`           | Where ended or missing sessions land; links to sign-in, keeping `?next=`                    |
| `/sign-in`              | Sign-in form (`POST /api/v1/auth/login/`); `?next=` accepts same-origin paths only          |
| `/forgot-password`      | Password reset request (one generic answer for every address)                               |
| `/reset-password`       | Reset confirmation from the e-mailed link (`#uid=…&token=…`, fragment removed on read)      |
| `/account/password`     | Change password (signs out other devices)                                                   |
| `/account/sessions`     | Active sessions and "Sign out other sessions"                                               |
| `/api/v1/*`             | Same-origin proxy to `AEMS_API_ORIGIN`                                                      |
| `/dev/ui`, `/dev/shell` | Review routes, only in builds with `AEMS_ENABLE_DEV_ROUTES=true`                            |

Organizations you cannot open (unknown, closed, another tenant's, or a malformed id) all show the
same not-found view.

## Configuration

See [`.env.example`](.env.example). Values are validated when `next.config.ts` loads; invalid
values stop the build or server. No variable is exposed to the browser.

| Variable                  | Default                       | Purpose                                                                                             |
| ------------------------- | ----------------------------- | --------------------------------------------------------------------------------------------------- |
| `AEMS_API_ORIGIN`         | none (required in production) | Django origin for the proxy. Must be `https` in production, except for a loopback host              |
| `AEMS_TRUSTED_PROXY_HOPS` | `0`                           | Load balancers in front of Next.js that append to `X-Forwarded-For`. `0` forwards no client address |
| `AEMS_ENABLE_DEV_ROUTES`  | `false`                       | Build the review routes; refused when `VERCEL_ENV=production`                                       |

**Production networking**, needed before any deployment (details in ADR-0020 and SECURITY.md):

- Django has the frontend origin in `DJANGO_CSRF_TRUSTED_ORIGINS`.
- Django is reachable only through this proxy.
- `DJANGO_TRUSTED_PROXY_COUNT` and `AEMS_TRUSTED_PROXY_HOPS` match the real load balancers.

## Structure

| Path                                      | Contents                                                                                                                                    |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/app/api/v1/[[...path]]/route.ts`     | The API proxy; its rules are in `src/lib/proxy/forward.ts`                                                                                  |
| `src/proxy.ts`                            | Per-response CSP nonce, and canonical page URLs                                                                                             |
| `src/lib/api/`                            | Typed HTTP client, Problem Details errors, Zod schemas (checked against `docs/api/openapi.yaml`), CSRF helper, TanStack Query configuration |
| `src/lib/auth/`                           | In-memory token store, refresh rotation, cross-tab coordinator (Web Locks), session channel, `SessionProvider`                              |
| `src/lib/org/`                            | Organization id validation, last-organization memory (id only), `OrganizationProvider` and `can()`                                          |
| `src/components/{session,organizations}/` | `SessionGate`, root redirect, chooser, organization layout and overview                                                                     |
| `src/styles/globals.css`                  | Design tokens (light and dark, OKLCH); `tokens.test.ts` enforces WCAG AA contrast                                                           |
| `src/components/ui/`                      | Vendored shadcn/ui primitives (MIT; see [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md))                                                 |

## Licence

Proprietary; see the repository [`LICENSE`](../LICENSE). Third-party code: [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
