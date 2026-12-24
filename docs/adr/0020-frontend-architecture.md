# ADR-0020: Frontend architecture (Phase 1 Frontend)

- **Status:** Part 1 (FE-1A) accepted (merged in PR #11); Part 2 (FE-1B) accepted (merged in
  PR #12); Part 3 (R1b account UI) accepted (merged in PR #22)
- **Date:** 2026-11-26 (Part 1), 2026-11-28 (Part 2)

## Context

The Phase 1 backend foundation is complete (ADR-0001 to ADR-0019). Phase 1 Frontend delivers the
web application in two independently reviewed checkpoints:

- **FE-1A** (this part): Next.js foundation, design system, shared components, a responsive
  application shell, environment configuration and CI. It has no API integration.
- **FE-1B**: same-origin API proxy, session bootstrap, organization context, the organization chooser
  and read-only overview, the nonce-based Content Security Policy and real-backend end-to-end tests.
- **FE-2** (later): sign-in, sign-out and password-management UI.

The interface follows the owner's established administrative style: clean, minimal and dense,
responsive and interactive, without gradients, dashboard filler or non-functional controls. It is
reproduced as a design philosophy only; no code from other projects was used.

## Decision (Part 1: FE-1A)

### Stack and versions

Dependencies were revalidated against the npm registry on 2026-11-26.

- **Pinning policy:** exact versions; the newest patch of each approved major that was at least
  14 days old; installed with `strict-peer-dependencies`, so any peer conflict fails the install.

| Area | Packages (exact pins) | Notes |
|---|---|---|
| Runtime | Node.js 24 LTS (`engines >=22.12 <25`), pnpm 10.28.0 (`packageManager`) | |
| Framework | `next` 16.4.6, `react`/`react-dom` 19.3.1 | App Router, Turbopack builds |
| Language | `typescript` 6.0.3 | **Not 7.x:** `typescript-eslint` 8.72 (used by `eslint-config-next`) requires `<6.1.0` |
| Styling | `tailwindcss`/`@tailwindcss/postcss` 4.3.5, `tw-animate-css` 1.4.0, `class-variance-authority` 0.7.1, `clsx` 2.1.1, `tailwind-merge` 3.7.0 | |
| Components | `radix-ui` 1.8.1; shadcn/ui primitives vendored from tag `shadcn@4.23.0`; `lucide-react` 1.72.0; `next-themes` 0.4.6; `sonner` 2.0.8 | See "Vendored primitives" |
| Forms | `react-hook-form` 7.92.0, `zod` 4.6.7, `@hookform/resolvers` 7.0.6 | |
| Tests | `vitest`/`@vitest/coverage-v8` 5.1.0, `vite` 8.3.8, `@vitejs/plugin-react` 6.3.0, `jsdom` 31.0.0, Testing Library, `axe-core` 4.14.0, `@playwright/test` 1.65.0, `@axe-core/playwright` 4.14.0 | |
| Lint and format | `eslint` **9.39.5**, `eslint-config-next` 16.4.6, `prettier` 3.10.1, `prettier-plugin-tailwindcss` 0.8.1 | **Not ESLint 10:** the newest `eslint-plugin-react` 7.37.5, `jsx-a11y` 6.10.2 and `import` 2.32.0 do not declare ESLint 10 support. ESLint 9 is end-of-life upstream; it is development tooling only (no runtime exposure). Revisit when the plugins support 10 |

- **Deferred to FE-1B, with the API layer:** TanStack Query.
- **Rejected:** `vitest-axe` (unmaintained since 2022; `axe-core` is used directly) and
  `openapi-typescript` (its peer is TypeScript 5 only; FE-1B uses hand-written Zod schemas with an
  OpenAPI contract test).
- **Dependabot** ignores the TypeScript, ESLint and `@types/node` majors until these constraints
  change.

### Structure

```
frontend/
├── src/app/            routes: holding page `/`, not-found, error boundaries, robots;
│                       dev/ (review routes, build-flagged)
├── src/components/ui/  vendored shadcn/ui primitives (MIT)
├── src/components/{brand,feedback,page,form,data,shell}/   AEMS components
├── src/hooks/          use-mobile (vendored), use-delayed-visibility
├── src/lib/            env, permissions, navigation, shell types/format, security headers
├── src/styles/         globals.css (design tokens) + contrast test
└── e2e/                Playwright suite
```

### Design system

- **Tokens** are CSS variables in `src/styles/globals.css`, the single source of truth, exposed to
  Tailwind with `@theme inline`.
  - Colours are OKLCH with light and dark values: surfaces, a neutral indigo-slate `primary`,
    semantic `destructive`/`success`/`warning`/`info`, and sidebar tokens.
  - Also defined: radius scale (0.5 rem base), motion (120/180 ms).
  - A unit test parses this file and enforces WCAG AA contrast for every foreground/background
    pair in both themes (≥ 4.5:1 for text, ≥ 3:1 for the focus ring).
- **Typography:** Geist and Geist Mono via `next/font/google`, downloaded at build time and
  self-hosted. Body text is 14 px for administrative density; page titles are 24 px semibold.
- **Themes:** Light, Dark and System through `next-themes` (`class` strategy), persisted per
  browser, with no flash on load.
- **Motion:** opacity and transform only. `prefers-reduced-motion` disables every transition and
  animation (browser-tested). Loading skeletons appear only after 150 ms, so fast responses never
  flash.
- **Future organization branding** may override only `--primary`, `--primary-foreground`, `--ring`
  and `--sidebar-primary*` under a scoped `[data-org-theme]` attribute. No branding code exists yet.

### Vendored primitives

shadcn/ui components are copied into `src/components/ui` (MIT, `THIRD_PARTY_NOTICES.md`) rather
than generated by the shadcn CLI, because the registry host is not reachable from the build
environment. They come from the same tag the CLI version would use, with import aliases rewritten.

Local modifications are listed in `src/components/ui/README.md`. Notable ones:

- the `lg` breakpoint for the off-canvas sidebar;
- the `aems_sidebar` preference cookie, with `SameSite=Lax`;
- React Compiler lint fixes;
- returning focus to the sidebar trigger when the mobile sheet closes (upstream left focus on
  `body`).

### Application shell

- **`AppShell`** is presentational. It renders the user, organizations and navigation it is given
  (typed `ShellUser`, `ShellOrganization`, `NavGroup`); FE-1B supplies them from the API.
- **Sidebar:**
  - collapses to an icon rail (Ctrl/⌘+B, persisted);
  - becomes a modal sheet below `lg` that traps focus, closes on navigation or Escape and returns
    focus to its trigger;
  - holds the organization switcher at the top and the account menu at the bottom.
- **Header:** sidebar trigger, breadcrumbs (only the current page below `md`), and the account menu
  below `lg`.
- **Navigation registry** (`organizationNavigation`): only shipped destinations are listed. FE-1 has
  **Overview** only; later batches add entries with `requires`. `filterNavigation` removes items
  whose permissions are not all held, so they are absent, not disabled. Permission codes are typed
  over the backend catalog, and a test fails if `backend/apps/rbac/catalog.py` and the frontend
  diverge. Permissions only affect presentation; the API enforces them.
- **Account menu:** identity plus Light/Dark/System. Sign-out and password management arrive in
  FE-2; no inactive entries are shown before then.
- **Accessibility:**
  - Skip link, `header`/`nav`/`main` landmarks, `aria-current`, visible focus rings.
  - Label-in-name compliance (WCAG 2.5.3) for the switcher and account buttons, whose visible text
    is their accessible name.
  - Tooltips mount only on the collapsed desktop rail. A hidden tooltip that opens on focus
    otherwise captured Escape and kept the mobile sheet open, a defect found and fixed in browser
    testing.

### Production surface and review routes

- **FE-1A production build** exposed only the following. FE-1B replaced the holding page with the
  session-aware pages (Part 2).
  - a neutral holding page with no controls;
  - not-found and error boundaries (with a digest reference, never error details);
  - `robots.txt`, which disallows everything (all pages are `noindex`).
- **Review routes** `/dev/ui` (component gallery) and `/dev/shell` (shell preview with fictional
  fixture data and permission and state toggles) exist only when the build sets
  `AEMS_ENABLE_DEV_ROUTES=true`.
  - `next.config.ts` inlines the validated flag at build time, so `next start` cannot enable them
    at runtime.
  - Production builds answer 404; CI verifies this with `curl`.
  - The flag is refused when `VERCEL_ENV=production`.

### Configuration and headers

- **Environment:** `src/lib/env.ts` (Zod) validates the environment when `next.config.ts` loads,
  so invalid values stop `dev`, `build` and `start`. There are no `NEXT_PUBLIC_*` variables;
  nothing is exposed to the browser.
- **Baseline headers** on every response:
  - `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`;
  - `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy`;
  - `Cross-Origin-Opener-Policy` and `Cross-Origin-Resource-Policy: same-origin`;
  - `X-DNS-Prefetch-Control: off`;
  - HSTS (two years) in production;
  - no `X-Powered-By`.

  The nonce-based CSP is FE-1B (it needs the request proxy).

### Testing and CI

- **Unit and component tests** (Vitest, jsdom): library modules, hooks, feedback/page/form/data
  components and the shell (keyboard, theme, sidebar persistence, mobile sheet), with axe checks
  on rendered markup.
  - Coverage gates: 85 % overall, 90 % for `src/lib/**`.
  - Excluded from coverage: vendored primitives and route files, which the browser suite covers.
- **Browser tests** (Playwright with axe, WCAG 2.2 A/AA): desktop Chromium, mobile Chromium
  (Pixel 7) and desktop WebKit. They cover:
  - the production surface;
  - review routes in both themes and every page state;
  - keyboard paths, focus trapping and restoration, menus, form errors, table search and
    pagination;
  - reduced motion;
  - review screenshots (desktop and mobile, light and dark), uploaded as CI artifacts.
- **`Frontend CI`** (`.github/workflows/frontend-ci.yml`): no path filters, read-only token,
  SHA-pinned actions.

  | Job | Contents |
  |---|---|
  | Frontend lint & type check | Prettier check, ESLint, strict TypeScript |
  | Frontend unit & component tests | Vitest with coverage gates |
  | Frontend production build | Invalid-config refusal, build, production-surface and header smoke checks |
  | Frontend browser & accessibility tests | Playwright across browsers with axe, screenshots |
  | Frontend dependency audit | `pnpm audit` |
  | Frontend CI result | Aggregator; recommending it as a required check is the owner's decision |

### Not in FE-1A

TanStack Query and the API client, the proxy, sessions, organization data, CSP, real-backend E2E
(FE-1B); authentication UI (FE-2); any Phase 2 feature.

## Decision (Part 2: FE-1B)

FE-1B connects the frontend to the Django API. It adds:
- the same-origin proxy;
- the API client, session foundation and organization context;
- the session-aware pages;
- the nonce CSP;
- a real-backend end-to-end suite.

**The backend is unchanged.** Django remains authoritative for authentication, tenancy and permissions.

### Dependencies

Revalidated on 2026-11-28 with the same pinning policy as Part 1. The cutoff date was 2026-11-14.

| Package | Pin | Use |
|---|---|---|
| `@tanstack/react-query` | 5.107.1 | Query cache, cancellation, retry policy |
| `msw` (dev) | 3.0.5 | API mocking in unit and component tests |
| `yaml` (dev) | 2.9.1 | Parses `docs/api/openapi.yaml` in the contract test |

Every Part 1 pin is still the newest eligible release.

### Same-origin API proxy

`src/app/api/v1/[[...path]]/route.ts` forwards `/api/v1/*` to `AEMS_API_ORIGIN`. The rules live in `src/lib/proxy/forward.ts` and are unit-tested.

- **Paths:**
  - Only `/api/v1/` paths are forwarded, and only to the configured origin.
  - The path, query and trailing slash are kept unchanged. `skipTrailingSlashRedirect` stops Next's 308, and page URLs are canonicalised in `src/proxy.ts` instead.
  - Encoded slashes and dot segments are refused.
- **Request headers** are allowlisted:
  - `Accept`, `Accept-Language`, `Authorization`, `Content-Type`, `If-Match`, `If-None-Match`, `Origin`, `Referer`, `User-Agent`, `X-CSRFToken` and `X-Request-ID`;
  - only the `csrftoken` and `aems_refresh` cookies.
- **Client-supplied forwarding headers are always dropped:** `X-Forwarded-*`, `Forwarded`, `X-Real-IP`, `True-Client-IP`, `CF-Connecting-IP` and similar.
- **Request bodies** are buffered, with a cap of 1 MiB, then sent with a length. Django's WSGI servers do not accept chunked uploads.
- **Responses:**
  - Status, body and every `Set-Cookie` pass through unchanged, so the refresh and CSRF cookies become first-party.
  - Hop-by-hop, encoding and `Access-Control-*` headers are dropped. The browser never makes a cross-origin API call.
  - Redirects that point at the API origin are rewritten to same-origin paths.
- **Errors generated by the proxy itself** use Problem Details in the backend's shape, with `request_id: null`:
  - `api_not_configured` (503);
  - `not_found` (404);
  - `payload_too_large` (413);
  - `upstream_unavailable` (502);
  - `upstream_timeout` (504, after 30 s).

#### Client address

A self-hosted `next start` keeps a client-supplied `X-Forwarded-For` rather than replacing it (`base-server.js` uses `??=`). The proxy therefore never trusts that header by default.

| Setting | Behaviour |
|---|---|
| `AEMS_TRUSTED_PROXY_HOPS=0` (default) | Forwards no `X-Forwarded-For`. Django records the proxy's own address. |
| `AEMS_TRUSTED_PROXY_HOPS=N` | Sends exactly one value: the N-th entry from the right of the incoming header, which is the address appended by the outermost trusted proxy. It must be a valid IP; otherwise nothing is sent. |

#### Verification against the real backend

The spike ran first and was then automated in `e2e/proxy.spec.ts`. CI runs both phases.

| # | Check | Result |
|---|---|---|
| C1-1 | `aems_refresh` keeps `HttpOnly; SameSite=Strict; Path=/api/v1/auth/; Max-Age=604800`, has no `Domain`, and is stored for the frontend host | Pass |
| C1-2 | `csrftoken` (`Path=/`, `SameSite=Strict`, readable) is accepted as `X-CSRFToken`; refresh returns 200 and rotates the cookie | Pass |
| C1-3 | A missing header, a wrong token, a foreign `Origin` or an untrusted frontend origin each get `403 csrf_failed` | Pass |
| C1-4 | Django sees its own `Host` (from `AEMS_API_ORIGIN`) and the browser's `Origin`. The only CSRF setting needed is the frontend origin in `DJANGO_CSRF_TRUSTED_ORIGINS`. A client-supplied `X-Forwarded-Host` has no effect | Pass |
| C1-5 | `…/login/` and `…/csrf/` reach Django unchanged, with no Next 308. A slash-less path gets Django's own 301, with a same-origin `Location`, for both GET and POST | Pass |
| C1-6 | JSON bodies; statuses 400, 401, 404, 405 and 429; `WWW-Authenticate`, `Retry-After`, `X-Request-ID` and the Problem Details content type all pass through | Pass |
| C1-7 | With `DJANGO_TRUSTED_PROXY_COUNT=0`, spoofed `X-Forwarded-For`, `X-Real-IP`, `Forwarded`, `True-Client-IP` and `CF-Connecting-IP` are never recorded. Audit rows hold the proxy hop's address | Pass |
| C1-8 | With `=1` behind a simulated load balancer: each client's address is recorded, and forged left-hand entries are ignored. A frontend with `AEMS_TRUSTED_PROXY_HOPS=0` forwards nothing, so a forged value cannot reach Django even when Django trusts one hop | Pass |

Also verified:
- Reusing a rotated refresh cookie revokes the session (the reason refreshes are serialised).
- Upstream CORS headers never reach the browser.
- The proxy refuses encoded traversal and oversized bodies itself.

### API client

| Module | Role |
|---|---|
| `src/lib/api/http.ts` | Same-origin, JSON-only `apiRequest`; a Zod schema is required for every response; `AbortSignal` passed through |
| `src/lib/api/errors.ts` | `ApiError` (RFC 9457: `code`, `detail`, field errors with pointer or parameter, `requestId`, `retryAfter`), `ApiContractError`, `NetworkError`. Non-Problem bodies are never shown |
| `src/lib/api/schemas.ts` | Per-endpoint Zod schemas. Objects are non-strict: added backend fields are tolerated, but missing or retyped fields are not |
| `src/lib/api/query.ts` | TanStack Query client and query key factory |

**Retry policy:**
- **Queries:**
  - `staleTime` is 30 s.
  - Network errors and 5xx responses are retried at most twice, with exponential backoff.
  - 4xx (including 429), contract errors and render errors are never retried.
- **Mutations** never retry.

**Endpoints called:** these are the only ones, and all are listed in `docs/api/openapi.yaml`:
- `GET /auth/csrf/`
- `POST /auth/token/refresh/`
- `GET /auth/me/`
- `GET /organizations/`
- `GET /organizations/{id}/`
- `GET /organizations/{id}/me/`

**Contract tests:**
- **Static:** `schemas.contract.test.ts` compares each schema with its OpenAPI component: properties, types, formats, enums, nullability and required fields. A deliberate mismatch is proven to fail.
- **Live:** `e2e/api-contract.spec.ts` validates real responses, including the pagination envelope. The OpenAPI document omits that envelope for every list endpoint, a pre-existing backend schema-generation gap.

**Zod and the CSP:** Zod 4 probes `Function("")` to compile faster parsers. The CSP blocks that probe and reports a violation, which the E2E suite caught. `z.config({ jitless: true })` (`src/lib/zod-config.ts`) disables it.

### Session foundation

**Token handling:**
- `src/lib/auth/token-store.ts` keeps the access token in module memory only: never Web Storage, cookies, URLs or logs.
- The token is cleared on session end and on `pagehide`.
- A reload restores the session from the HttpOnly refresh cookie.

**Refresh** (`refresh.ts`):
- `POST /auth/token/refresh/` with the double-submit `X-CSRFToken`. If the cookie is missing, `GET /auth/csrf/` runs first.
  - **R1b correction:** the client uses the `csrf_token` returned by `GET /auth/csrf/` directly,
    held in memory for that call only. WebKit exposed the new cookie to `document.cookie` only
    after a delay, so the first refresh after an API sign-in or first visit was sometimes sent
    without the header (403 "CSRF token missing."; CI webkit-desktop).
  - Bootstraps are single-flight in a tab and serialised across tabs (Web Lock `aems-csrf`,
    re-checking the cookie inside the lock). Two first-visit bootstraps in flight at once would
    each create a different secret, and the token of the one whose cookie lost would be refused.
  - When the cookie is readable it is used as before. (Sign-out no longer sends the cookie; see
    "Sign-out and session end".)
- **401** means the session ended.
- **Other failures**, network errors and contract errors are thrown. They do not prove the session ended.

**Coordination** (`refresh-coordinator.ts`):
- **Within a tab,** concurrent callers share one refresh (single-flight).
- **Across tabs,** each refresh runs under the Web Lock `aems-refresh`. The browser updates the shared cookie after every rotation, so the next tab sends the new token, and tabs never exchange tokens.
- **Without Web Locks,** only in-tab single-flight applies. Simultaneous refreshes in two tabs can then trigger the backend's reuse revocation, which fails safe: the user is signed out.
- **Deviation from the backend plan:** the backend plan (§4.2) suggested re-checking over `BroadcastChannel` after acquiring the lock, plus a `localStorage` mutex fallback. The approved FE-1B specification chose per-tab rotation under the lock instead. That needs neither token sharing nor a storage-based mutex.

**Cross-tab end:** `BroadcastChannel("aems-session")` carries only `{type: "session-ended"}`.

**State machine** (`session.tsx`):

| From | To | When |
|---|---|---|
| `bootstrapping` | `authenticated` | Refresh succeeds and `/auth/me/` loads |
| `bootstrapping` | `unauthenticated` | Refresh returns 401 |
| `bootstrapping` | `error` | A network failure or 5xx. A retry is offered; the user is not signed out |
| `authenticated` | `unauthenticated` | A refresh returns 401, the API rejects a freshly refreshed token, or another tab announces the end |

Ending the session clears the token and every cached query.

**Session generations (review finding FE1B-001).** Work can still be in flight when a session ends: a refresh, the bootstrap `/auth/me/`, or an authenticated query.
- Each bootstrap starts a new generation (`tokenStore.invalidate()`), and ending the session closes it.
- Every refresh, bootstrap step and API request records its generation. A result that arrives after its generation closed is discarded; `apiRequest` throws `SessionEndedError`.
- The coordinator shares an in-flight rotation only within one generation, so a new session never accepts the previous session's result.
- An ended session makes no further refresh requests until the next bootstrap.
- Session end aborts in-flight queries before clearing the cache.
- Web Locks serialisation, rotation and the retry offered after temporary failures are unchanged.

**Renewal:**
- **Proactive:** 60 s before expiry, or at half-life for tokens shorter than two minutes. A unit test found that short tokens otherwise caused a hot refresh loop. Hidden tabs renew when they become visible again.
- **Reactive:** on 401, refresh once and retry once. A second 401 ends the session.

**SessionGate** shows `SessionSplash` while restoring, an error with a retry, or redirects to `/signed-out`.

No sign-in, sign-out or password UI exists; that is FE-2. The E2E suite signs in through `POST /api/v1/auth/login/` on the frontend origin, as the FE-2 form will.

### Organization context and pages

**Routes:**

| Route | Behaviour |
|---|---|
| `(session)` layout | `SessionProvider` and `SessionGate`, client-side: tokens never reach the server render |
| `/` | Goes to the last organization opened, held in `localStorage` as a UUID only, or to `/organizations` |
| `/organizations` | Chooser over `GET /organizations/`, 12 per page with the API's real pagination; empty, page-not-found and error states |
| `/o/[orgId]` | `OrganizationLayout`, then the overview (below) |
| `/signed-out` | Neutral page with no actions |

**`/o/[orgId]` layout:**
- Validates the UUID before any request, then loads `GET /organizations/{id}/me/`.
- **Malformed, unknown, closed and other tenants' organizations,** and any 403 or 404, render the identical not-found view. E2E tests compare the markup byte for byte.
- Provides `{organization, membership, roles, permissions, can}`.
- Renders the FE-1A `AppShell`:
  - the switcher lists up to 100 organizations, plus "All organizations" when there are more;
  - navigation is filtered by permission.

**Overview** (read-only):
- **Organization profile:** shown only with `organization.view`. It is not even requested without that permission, and an API 403 still shows permission-denied.
- **Your access:** membership date, roles and permissions.

**Removed:** the FE-1A holding page.

**Navigation** still lists only Overview, so no non-functional destinations exist.

### Content Security Policy

`src/proxy.ts` applies the approved policy to every page response with a fresh 128-bit nonce:

```
default-src 'self'; script-src 'self' 'nonce-…' 'strict-dynamic'; style-src 'self' 'unsafe-inline';
img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; frame-ancestors 'none';
base-uri 'self'; form-action 'self'; object-src 'none'
```

- `'unsafe-eval'` is added only for `next dev`.
- The root layout reads the nonce, which makes every page render per request, and passes it to the theme script.
- **E2E verification:**
  - every script carries the response's nonce;
  - injected inline `<script>`, `onerror` handlers and `data:` scripts in the served HTML are blocked;
  - connections to other origins are blocked;
  - normal use produces no violations.

### Testing and CI

**Unit and component tests** (Vitest, MSW 3, jsdom):
- error mapping;
- the client's refresh-and-retry rule;
- CSRF handling;
- the retry policy;
- token store, rotation and coordinator, including Web Locks serialisation across simulated tabs and the fallback;
- session channel;
- the provider state machine with proactive, visibility-based and reactive renewal;
- organization helpers and context;
- CSP and proxy matcher;
- chooser, organization route and overview, with axe.

**Real-backend E2E** (Playwright):

| Element | Detail |
|---|---|
| Stack | `e2e/stack/`: PostgreSQL 17, the docker-compose dev image of the unchanged backend, and Mailpit |
| Seeding | `seed.ts` uses only `createsuperuser`, the platform and tenant APIs, the invitation outbox command and the e-mailed invitation links |
| Next.js servers | :3100 trusts one hop; :3101 trusts none |
| Projects | Desktop Chromium, mobile Chromium (Pixel 7) and desktop WebKit, plus a request-level `proxy` project |
| Phase 1 | Django trusts no forwarded header: C1-1 to C1-7 |
| Phase 2 | Django trusts the proxy's value: C1-8, the live contract, and every browser spec, with axe in both themes |
| Rate limits | Each test gets its own client address (playing the trusted load balancer), and accounts are spread per lane. This is necessary because Django's per-IP and per-account limits apply exactly as in production |

**Browser specs cover:**
- session restore and token hygiene (storage, URLs, console, IndexedDB);
- proactive renewal, using Playwright's clock;
- revocation discovered at renewal, on reload and reactively during client navigation;
- two tabs restoring concurrently without reuse revocation;
- cross-tab session end;
- chooser pagination;
- switching organization;
- permission-aware presentation;
- indistinguishable not-found views;
- the root redirect;
- the CSP;
- cross-site requests from another origin;
- CSRF rejection;
- screenshots.

**Frontend CI:**
- The browser job keeps its name and runs both phases.
- The production build job also checks:
  - that a missing, insecure or path-bearing `AEMS_API_ORIGIN` and an invalid hop count are refused;
  - that the nonce CSP header is present;
  - that the proxy answers `502 upstream_unavailable` when Django is unreachable.

### Production networking requirements (deployment gate)

These are configuration, not code. Nothing is deployed in Phase 1. Each item must be verified on the real deployment before production use.

1. **Frontend:**
   - `AEMS_API_ORIGIN=https://<api host>`.
   - `AEMS_TRUSTED_PROXY_HOPS` equal to the number of load balancers you control that append to `X-Forwarded-For` in front of Next.js.
     - On Vercel, which overwrites `X-Forwarded-For` with the client address, the value is `1`. This must be confirmed on the actual project.
     - When Next.js is directly exposed, the value is `0`.
2. **Django:**
   - `DJANGO_CSRF_TRUSTED_ORIGINS=https://<frontend origin>`;
   - `AEMS_FRONTEND_BASE_URL` set to the same origin;
   - `DJANGO_ALLOWED_HOSTS` set to the API host;
   - CORS empty;
   - `DJANGO_BEHIND_TLS_PROXY` per SECURITY.md.
3. **Origin lock-down:** Django must be reachable only through the frontend proxy, plus internal health probes. Without this, a direct caller can forge `X-Forwarded-For` whenever Django trusts a hop. Use either:
   - private networking or an egress allowlist; or
   - an origin-authentication header added by the frontend and enforced in front of Django (needs a separate change).
4. **Hop count:** `DJANGO_TRUSTED_PROXY_COUNT` must equal the `X-Forwarded-For` entries that trusted hops produce *after* the frontend.
   - Example: the frontend sends `client`, then a load balancer in front of Django appends the frontend's address, giving `client, frontend`. Set the count to `2`.
   - In the E2E stack nothing sits in front of Django, so the count is `1`.
   - Recount after any infrastructure change.
5. **Until items 3 and 4 are in place,** keep both counts at `0`. Then every user shares Django's per-IP rate-limit buckets (for example `login_ip`, 30 per 5 minutes). That is an availability risk, not a bypass; per-account limits are unaffected.

### Not in FE-1B

- Sign-in, sign-out, password and session-management UI (FE-2).
- Any member, role, invitation or audit page.
- Any Phase 2 feature.
- Deployment.
- The Phase 2 PostgreSQL RLS prerequisite is unchanged (ADR-0003).

## Decision (Part 3: R1b, account UI)

R1b (roadmap R1, authorized under ADR-0021 and ADR-0022) adds the authentication and account
pages on top of FE-1A and FE-1B without replacing either. It uses no new dependency, no new
session mechanism and no backend change: every endpoint already existed in
`docs/api/openapi.yaml` and is now in the frontend contract test.

### Pages and routes

| Route | Access | API |
|---|---|---|
| `/sign-in?next=` | public | `POST /auth/login/` |
| `/signed-out?next=` | public | none; links to sign-in, carrying `next` |
| `/forgot-password` | public | `POST /auth/password/reset/` (202, same text always) |
| `/reset-password#uid=…&token=…` | public | `POST /auth/password/reset/confirm/` (204) |
| `/account/password` | signed in | `POST /auth/password/change/` |
| `/account/sessions` | signed in | `GET /auth/sessions/?page_size=100`, `POST /auth/sessions/revoke-others/` |
| account menu → Sign out | signed in | `POST /auth/token/refresh/`, `GET /auth/me/`, `POST /auth/logout/` (bearer only, no cookie) |

The account pages use the organization-less chooser frame with account navigation and a link
back to `/`. The account menu (sidebar and header) gains Change password, Sessions and Sign out.

### Sign-in

- The form posts JSON; the password is never in a URL, storage or log, and is cleared after a
  failed attempt.
- Django sets the HttpOnly refresh cookie. **The login response's access token is not kept**:
  the signed-in pages restore the session from the cookie through the FE-1B bootstrap, so
  `SessionProvider` stays the only token holder.
- Every 401 shows one message ("The email address or password is incorrect."), as the backend
  returns one 401 for unknown, wrong and inactive accounts.
- A 429 disables submission for `Retry-After` seconds, with a countdown on the button.
- `next` is followed only through `safeNextPath`. It accepts a same-origin, rooted path. It refuses:
  - a scheme or host;
  - `//` and backslashes, also percent-encoded (`%5c`, `%2f` in the path);
  - dot segments (`.`, `..`), also percent-encoded (`%2e`), and empty segments;
  - control characters, also percent-encoded;
  - `/api/`;
  - the authentication pages.
  Anything else goes to `/`. The input is checked before and after URL normalisation, and the
  sign-in form checks the result once more against the live origin before navigating
  (`sameOriginDestination`).
  - **Correction (security review):** the first version checked only the raw input for `//`.
    WHATWG normalisation turns `/.//evil.test`, `/%2e//evil.test` or `/..//evil.test` into the
    protocol-relative `//evil.test`, which the browser followed to another origin after a
    successful sign-in. Dot segments never occur in application links, so they are now refused
    outright, and the normalised result is validated again.

- **No native submission.** Every credential form renders through `CredentialForm`:
  `method="post"`, `noValidate`, and a `<fieldset>` that stays disabled until hydration. Before
  this, the server-rendered form could be submitted natively as a GET (credentials in the URL and
  history), and values typed before hydration were reset by it (seen as WebKit-only E2E failures
  in CI). The disabled state lasts only until hydration; the app requires JavaScript anyway.

### Sign-out and session end

- `signOut()` revokes on the server first. Only then does it drop the tab's state, forget the
  last-organization hint and, if the browser's session ended, broadcast the end. If the server
  cannot be reached, the user stays signed in and is told so. A live session is never left
  behind a signed-out screen.
- **Only sessions verified as this tab's own are revoked** (`signOutSession`, R1b correction M1).
  The whole sequence runs under the `aems-refresh` Web Lock, after any renewal in flight has
  finished:
  1. The cookie is rotated once (`POST /auth/token/refresh/`) and the owner of the new token is
     asked of the server (`GET /auth/me/` with exactly that token).
  2. Each revocation is `POST /auth/logout/` with `credentials: "omit"` and that session's access
     token as bearer. With no cookie in the request, the backend revokes the bearer's own
     session, the one just verified, and nothing else. A cookie that changes meanwhile cannot be
     revoked by mistake (no check-then-use gap), and the response's cookie-clearing header is
     ignored. No CSRF token is needed: no cookie authenticates the request.
  3. If the cookie belongs to the tab's user, its session is revoked, and the tab's own token is
     revoked as well when it names another session. One more rotation then gets the 401 that
     clears the dead cookie. The browser's session has ended: every tab is told (`signed-out`).
  4. If the cookie belongs to another user (Y signed in elsewhere and this tab has not noticed
     yet), only the tab's own token is revoked; Y's cookie and tabs are untouched. This tab drops
     its token, cached queries and organization hint, and goes to `/signed-out` without telling
     other tabs.
  5. If the cookie has already ended, the tab's own token is revoked and the end is announced.
  A failed rotation, verification or revocation (other than a 401 meaning "already ended")
  revokes nothing further and keeps the tab signed in, with the error shown.
- The cross-tab message gains an optional `reason` (`signed-out` or `expired`), still with no
  token or user data.
- An unauthenticated tab goes to `/signed-out?next=<current path>`, so signing in returns there.
  A deliberate sign-out, in this tab or another, goes to plain `/signed-out`.

### Cross-tab identity

All tabs share the browser's one HttpOnly refresh cookie. If user Y signs in in tab B while tab A
shows user X, tab A's next rotation sends Y's cookie and receives a token for Y. The first
version adopted it, so tab A silently became Y with X's page and cached data still on screen.

- Each tab's session is bound to the user its bootstrap loaded (`/auth/me/`).
- Every later rotation is verified with the server before its token is adopted: `GET /auth/me/`
  with exactly that token (`getTokenUser`, `apiRequest({bearer})`). This is the API's own
  answer, not a claim decoded in the browser. Rotation and verification are one single-flight
  operation per tab and generation.
- On a different user, the token is discarded. The tab drops X's token, every cached query and
  the last-organization hint, and goes to `/signed-out?reason=switched` (no `next`, since that
  page was X's), which says that another account signed in in this browser without naming either
  account. Nothing is announced to other tabs and nothing is revoked, so Y's session in tab B
  continues. Signing in again is explicit.
- If the verification fails with a 401, the session ends as for any rejected token. A network
  or server failure adopts nothing and leaves the tab as it was; the caller sees the error.
- Sign-in runs under the `aems-refresh` Web Lock. A rotation of the previous session that another
  tab started earlier can then never complete after the sign-in and put the old cookie back.
- No protocol change: the same endpoints, cookies and CSRF handling as before, and no token,
  user id or credential in storage or cross-tab messages.
- Sign-out in a tab that has not yet noticed the switch revokes only that tab's own session
  (see "Sign-out and session end").
  - **Correction (security review M1):** the first version sent the cookie, so the backend
    revoked whichever session the cookie held, Y's, and every tab of Y was signed out. This was
    reproduced against the real backend (the revoked session belonged to Y).

**Simultaneous sign-ins (security review L7).** Invariant: a tab that signed in as X never
initialises or shows a session of any other user as if it were its own sign-in.

- Root cause: sign-in runs under the refresh lock but keeps no token; the signed-in page restores
  its session from the cookie afterwards, in a separate step. If tab B signs in as Y between tab
  A's sign-in as X and tab A's restore, the cookie is Y's and tab A bound itself to Y (it showed
  Y's identity on X's page; reproduced against the real backend, both orders).
- Correction: a successful sign-in keeps the user id from the login response (the server's
  answer for those credentials, never the typed email) as the tab's *expected sign-in*
  (`expected-sign-in`). Nothing is put in a URL or sent to other tabs, and each attempt clears it
  first, so a failed attempt leaves none behind. The first version kept it in module memory only;
  see "Full page loads" below for why it is now also mirrored in the tab's `sessionStorage`.
- The bootstrap compares the restored user (`GET /auth/me/`) with it before the session is
  published: before the gate renders anything, the user is cached or the tab is bound. A
  different user is refused like a switch: no token, no cached data, no organization hint,
  `/signed-out?reason=switched`, nothing revoked or announced, so the other account goes on in
  its tabs. The expectation is used up once a bootstrap settles; one that unmounts first
  (StrictMode, navigation) or fails with a retryable error keeps it for the next attempt.
- An ordinary restore (reload, new tab, link) has no expectation and binds to the cookie's user
  as before, then every rotation is verified as above.
- Limits: one browser profile has one refresh cookie, so two accounts cannot stay signed in side
  by side; the later sign-in wins and the other tab must sign in again.
- Evidence: a real-backend browser test holds the first tab's navigation until the second tab's
  sign-in has completed, in both orders. It fails on the previous implementation (the first tab
  stayed on its organization URL as the other account) and passes with the correction.

**Full page loads between sign-in and restore (security review L7, follow-up).** The final
independent review confirmed that a module-memory expectation was not enough. The move from
`/sign-in` to the signed-in page is normally an in-app navigation, but Next.js 16.4.6
(`fetch-server-response.js`) replaces it with a full document load when the router's request
for the page fails at the network, answers with an error status or with something other than a
router payload, when the client's build or deployment id differs from the server's (a deployment
in between), or when the server asks for a document navigation; the user may also reload a page
that is slow to appear. A full page load discards every module's memory, so the bootstrap saw no
expectation and bound the tab to whoever owned the cookie: a tab where X had just entered X's
credentials could come up as Y.

- Decision (owner-approved exception to "no browser storage" for this purpose only): the
  expectation is mirrored in the tab's `sessionStorage` under `aems.expectedSignIn`, as
  `{v: 1, userId, attempt, createdAt}`: the login response's user id, a random 128-bit attempt id
  and the time it was written. No token (access or refresh), password, CSRF value, reset token,
  profile, email or organization is ever stored, and nothing in `localStorage` or a cookie.
  `localStorage` was rejected because it is shared by every tab of the origin: one tab's sign-in
  would constrain the others. Token persistence was not considered.
- Not a credential: the bootstrap still restores the session from the HttpOnly cookie and asks
  the server whose it is (`GET /auth/me/`). The record is only a constraint the answer must
  meet. A forged, stale or copied record can make a tab refuse a session (fail-safe), never
  select one, authenticate anyone, change permissions, revoke a session or notify other tabs.
- Lifecycle: `beginSignIn` clears any expectation and checks that storage is writable before the
  login is sent; `expectSignIn(attempt, userId)` records it once the login succeeded, only for the
  attempt still under way (an older attempt completing late records nothing and does not
  navigate); a failed attempt leaves nothing. A bootstrap reads the page load's own copy first,
  otherwise the stored record, and removes it once settled (matched, refused or no session) only
  if it is still the same attempt, so an older bootstrap cannot clear a newer sign-in's record.
  Sign-out clears it. A bootstrap that unmounts first (StrictMode, navigation) or fails with a
  retryable error keeps it.
- Expiry: a stored record is honoured for five minutes after the login (and up to one minute
  "in the future", for clock adjustments), then removed when read; there is no timer. The move to
  the signed-in page and its bootstrap normally take seconds; five minutes covers a slow network,
  the fallback page load and a reload of a stalled page, while limiting how long a record that was
  never settled (sign-in abandoned before a signed-in page loaded, or copied into another tab) can
  affect restores. Within one page load the in-memory copy does not expire, so a retried bootstrap
  still checks it. Malformed records (not JSON, wrong version, bad attempt id, missing fields) are
  removed and ignored.
- Storage failures fail closed: if storage cannot be written, the sign-in is not sent ("AEMS can't
  sign you in in this browser"); if the record cannot be written after a successful login, AEMS
  attempts at once to revoke that new session by its own bearer token (`credentials: "omit"`, as
  in M1) and shows the same message. Revocation is best effort: if that request fails, the session
  is not ended by this step and stays valid until it expires or is revoked another way. If a
  bootstrap without an in-memory expectation cannot read storage, it requests nothing and shows a
  retryable error naming blocked site data, rather than restore a session it cannot check. Where
  storage is blocked, cookies normally are too, so no working session is lost by this.
- Browser behaviour: `sessionStorage` is per tab and per origin; it survives reloads and full page
  loads in the same tab, and is cleared when the tab closes. Browsers copy it into a tab opened
  from this one with an opener, or a duplicated tab; such a copy is checked like the original (it
  matches the cookie's user and is used up, or the copy's tab refuses another user's session and
  asks for a sign-in). It is not a security boundary between tabs or against script running in
  the page; it only needs to carry a non-secret id across one navigation.
- Remaining limits: a record that has expired (a stalled bootstrap or error screen left for more
  than five minutes and then reloaded) no longer constrains the restore, which then binds to the
  cookie's user and shows that user's identity, as a new tab does. One browser profile still has
  one refresh cookie (above).
- Evidence: the real-backend browser test runs both completion orders with the usual in-app
  navigation and both orders with a genuine full page load triggered by Next.js's own fallback
  after the held router request is answered with a server error. The fallback after a router
  request that fails at the network is covered in one order only ("Y first, then X"). In every
  full-page case the document load is real. The full page load cases fail on the module-memory
  implementation (`8218d8c`) and pass with this one.
  Another browser test blocks `sessionStorage` and checks that no login is sent.

### Password reset

- The link's `uid` and `token` are read from the fragment after hydration, validated against the
  documented charset and lengths, and kept only in component state.
- A later `hashchange` is read only when the new fragment is a reset link (`uid` or `token`
  present): a newer valid link replaces the current one, a malformed one is refused and
  removed. Other fragments, such as the skip link's `#main`, leave the form as it is. A repeated
  effect with no fragment (React StrictMode) keeps an accepted link.
  - **Correction (security review M2):** the first version re-read on every `hashchange`, so
    activating "Skip to main content" turned a valid link into "can't be used".
- The fragment is removed at once with `history.replaceState`, so no history entry keeps it.
  - **Correction (security review):** Next.js 16.4 patches `history.replaceState` so that its
    router adopts the new URL, unless the state passed is its own (`__NA`). The first version
    passed `history.state`, and it ran in a child effect, before the router (a parent) installed
    the patch. Either way the router kept `#uid=…&token=…` as its canonical URL and wrote it back
    to the address bar on the next router update. This was reproduced in Chromium with
    `router.refresh()`. Passing `null` alone did not fix it. The removal now passes `null` and is
    repeated once the render's effects have run, unless the page has moved on. A real-browser
    test covers a router update, back and forward, remount and reload.
- The page also sets `Referrer-Policy: no-referrer` through metadata.
- A completed reset broadcasts session end to this browser's other tabs, because the backend
  revoked every session.
- Invalid, expired, used and malformed links all show one "can't be used" state with a link to
  request a new one.

### Change password

- The backend revokes every session and returns a new access token and refresh cookie for the
  caller. The page adopts the token through `adoptToken()`, so this browser stays signed in and
  other devices are signed out.
- **Masked field errors.** The backend replaces messages on sensitive fields (`SENSITIVE_FIELD_MESSAGE`,
  "This value is invalid."), so the forms map the field to their own wording:
  - `current_password` → "The current password is incorrect."
  - `new_password` → the backend's validator rules in plain language (no new policy; the
    configurable minimum length is not shown because no API exposes it).
- Confirmation matching is the only rule checked client-side.

### Sessions

- The list shows only what the API returns:
  - sign-in time;
  - last refresh;
  - expiry;
  - the IP address and raw user agent recorded at sign-in;
  - "This browser" for `current`.
  Nothing is derived (no device names or locations) and no token is part of the response.
- "Sign out other sessions" needs confirmation in an alert dialog. Afterwards it shows the count
  and refreshes the list.

### Testing

- Unit and component tests (Vitest, MSW, axe) cover:
  - validation;
  - loading;
  - API and network errors;
  - rate limiting;
  - password visibility;
  - generic anti-enumeration answers;
  - the fragment handling;
  - the session list and confirmation dialog;
  - sign-out success and failure;
  - the redirect validation.
- `e2e/account.spec.ts` drives the UI against the real backend: sign-in (valid, invalid, unknown,
  open redirects, organization context), sign-out across tabs, Mailpit-driven reset, change
  password, and sessions with revoke-others. It runs on desktop Chromium, mobile Chromium and
  WebKit, with axe in both themes.
- Tests that change an account use a dedicated seeded account per lane and retry attempt.
- The seed waits for `Retry-After` when the backend's invitation limit is reached; no limit is
  relaxed for tests.

### Not in R1b

- Product rename and metadata (R1c); R2 and later features.
- Revoking a single other session (the API exists; the approved scope is "sign out other sessions").
- MFA, SSO and self-service registration.

### R1c: product name in metadata

- The root layout's metadata description is "Automated Examination & Marking System"
  (ADR-0021). The title (`AEMS`, template `%s · AEMS`), application name, `noindex` policy and
  CSP nonce handling are unchanged.
- `e2e/production.spec.ts` checks the rendered head of the production build (description,
  application name and the title template) in every browser project. Route files are tested in
  the browser rather than in unit tests, as for the rest of `src/app`.
- Other end-to-end specs keep establishing their signed-in state through the API helper
  (`e2e/backend.ts`), while the sign-in form itself is tested in `e2e/account.spec.ts`; see the
  R1 integration note in the [development roadmap](../redesign/development-roadmap.md).

## Alternatives considered

- **shadcn CLI generation:** not possible from the build environment; vendoring from the tagged
  source is equivalent and auditable.
- **TypeScript 7, ESLint 10:** blocked by peer ranges in `typescript-eslint` and the
  `eslint-config-next` plugins (verified with strict peer installation).
- **Runtime flag for review routes:** rejected; a build-time decision cannot be flipped on a
  production server.
- **`next.config` rewrites for the proxy:** rejected after the spike; rewrites cannot drop
  client-supplied forwarding headers or set exactly one trusted `X-Forwarded-For`.
- **Sharing access tokens between tabs:** rejected; each tab rotates under the Web Lock instead,
  so no token ever crosses a tab boundary.
- **Server-side session handling in Next.js (BFF tokens):** out of scope; the approved design keeps
  tokens in browser memory with Django authoritative.
- **A CSS-in-JS or component library with its own theme system:** rejected in favour of Tailwind
  tokens plus unstyled Radix primitives, which keep the bundle small and the design in one place.

## Consequences

- FE-1B built on the typed, presentational shell interfaces without restructuring.
- Production use is gated on the networking requirements above; until then per-IP rate limits
  are shared by all users behind the proxy.
- The CSP forbids eval: dependencies that need it must be configured not to (as with Zod).
- The design tokens and contrast test constrain future colour changes to accessible values.
- Two tooling pins (TypeScript 6, ESLint 9) need revisiting when upstream support lands.
