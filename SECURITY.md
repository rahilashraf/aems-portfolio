# Security

AEMS (Automated Examination & Marking System; formerly planned as an "Assessment & Examination
Management System", see [ADR-0021](docs/adr/0021-product-redesign-automated-examination-and-marking.md))
is a multi-tenant backend and web frontend built as a portfolio project. This document describes how to report vulnerabilities, the security model
implemented in Phase 1, the configuration a deployment must provide, how to operate the
security-relevant background commands, and the known limitations.

> **Status.** Phase 1 (backend foundation) has been implemented and reviewed in eight batches. The
> Phase 1 frontend (FE-1A shell, FE-1B API integration and session foundation) connects to it
> through a same-origin proxy; R1a adds the PostgreSQL row-level security foundation for future
> product tables and R1b adds the sign-in, sign-out, password and session pages. Security
> requirements for the redesigned product (question banks, exams, scans, results) are in
> [docs/redesign/security-and-tenancy.md](docs/redesign/security-and-tenancy.md).
> AEMS has **not** been deployed, penetration-tested by a third party or certified against any
> standard. Passing the automated checks described here is evidence of the implemented controls,
> not a production certification.

## Supported versions

| Version | Supported |
|---|---|
| `main` (Phase 1 backend) | Yes: security fixes are made on `main` |
| Any other branch or fork | No |

There are no tagged releases yet.

## Reporting a vulnerability

Please **do not open a public issue, pull request or discussion** for a suspected vulnerability.

- **Preferred:** use GitHub's private vulnerability reporting on this repository (**Security** tab →
  **Report a vulnerability**). It is available only if the repository owner has enabled it in
  *Settings → Code security*. Enabling it is an owner configuration step that this repository
  cannot verify for you.
- **Otherwise:** contact the repository owner, GitHub account `rahilashraf`, privately through
  GitHub, and ask for a private channel before sharing details.

No dedicated security mailbox, bug bounty or response-time commitment exists. Include the affected
commit, the endpoint or component, reproduction steps and the impact you observed. Do not access
data that is not yours, do not degrade availability, and do not test against any deployment
without its operator's written permission.

Coordinated disclosure: please allow the owner reasonable time to investigate and fix before
publishing. Fixed vulnerabilities are recorded as review findings (`AEMS-NNN`) in the ADRs.

## Security architecture

Phase 1 is a Django 5.2 LTS / Django REST Framework / PostgreSQL backend. Every boundary is
enforced in the backend and, where possible, again in the database.

| Area | Control | Reference |
|---|---|---|
| Authentication | Short-lived JWT access tokens (10 min, HS256, dedicated key), each checked against a server-side session on **every** request; rotating refresh token in an `HttpOnly; Secure; SameSite=Strict` cookie; replay revokes the whole session | ADR-0004, ADR-0013 |
| Tenant isolation | Shared schema with `organization_id` on every tenant row; the organization comes only from the URL; one query resolves an active membership in an active organization; everything else is the same 404 | ADR-0003, ADR-0015 |
| Authorization | Per-action declarations with default deny; organization RBAC with fresh permission checks inside locked transactions; platform authority is separate and never implies tenant access | ADR-0012, ADR-0017 |
| Ownership | Every active organization keeps at least one active Owner, enforced under row locks against every reducing operation, including global deactivation | ADR-0005, ADR-0017 |
| Invitations | 256-bit single-use tokens, stored only as SHA-256 digests, issued when the email is sent, expiring after 7 days; acceptance revalidates identity and the inviter's authority under locks | ADR-0018 |
| Audit | Mutations and their audit records commit atomically; allowlisted, redacted metadata; append-only by trigger and by privileges | ADR-0006, ADR-0016 |
| Database | Separate owner (migrations) and runtime (application) roles; composite foreign keys and triggers protect tenancy, the permission catalog, invitations and audit rows | ADR-0016, ADR-0017, ADR-0018 |
| Abuse | Atomic PostgreSQL rate limiter and per-account backoff; generic responses for login, password reset and invitation tokens | ADR-0004, ADR-0013 |
| API | JSON only; 2.5 MiB body cap (413); nesting limit (400); RFC 9457 errors with stable codes and request ids; no internal details | ADR-0007, ADR-0009, ADR-0019 |
| Hardening review | Batch 8 findings AEMS-019 to AEMS-028 and the cross-cutting security suites | ADR-0019 |
| Frontend | Same-origin `/api/v1` proxy with allowlisted headers; access tokens in memory only; refreshes serialised across tabs; nonce-based CSP; presentation-only permission checks | ADR-0020 |

### Authentication and token handling

- Access tokens are returned in the response body and must be kept **in memory only** by clients:
  never in `localStorage` or `sessionStorage`.
- Refresh tokens exist only in the `aems_refresh` cookie (`Path=/api/v1/auth/`). Refresh and
  logout with the cookie require a matching `X-CSRFToken` header and an allowed `Origin`.
- Logout, revoking a session, revoking other sessions, password change, password reset and
  deactivation take effect **immediately** for every token of the affected sessions.
- Login failures, unknown accounts and inactive accounts are indistinguishable. Accounts back off
  exponentially after repeated failures, whether or not the account exists.
- Password-reset links carry the token in the URL fragment. Reset tokens are single-use and
  expire after `DJANGO_PASSWORD_RESET_TIMEOUT` seconds. The request endpoint always answers 202
  and never sends mail itself.
- MFA, SSO and self-service signup are out of scope for Phase 1.

### Frontend (web application)

- **Same-origin proxy.** The browser calls only its own origin. `/api/v1/*` is forwarded to Django
  by a Next.js Route Handler. It:
  - forwards an allowlist of request headers and only the `csrftoken` and `aems_refresh` cookies;
  - always drops client-supplied `X-Forwarded-*`, `Forwarded`, `X-Real-IP` and similar headers;
  - strips upstream CORS headers.
- **Cookies stay first-party** and unchanged, so refresh and CSRF work without CORS.
- **Tokens.**
  - Access tokens are held in JavaScript memory per tab and cleared on session end and on page
    hide. They are never written to Web Storage, cookies, IndexedDB, URLs or logs; E2E tests
    check each of these.
  - The refresh token is only ever the HttpOnly cookie.
- **Refresh coordination.** Refreshes are single-flight within a tab and serialised across tabs
  with the Web Lock `aems-refresh`, so rotation never trips the backend's reuse revocation.
  Session end is broadcast to every tab (no token data) and clears all cached API data.
- **Authorization stays in Django.**
  - Route protection and permission-aware navigation are presentation only.
  - Unknown, closed, malformed and other tenants' organizations render one identical view.
- **Content Security Policy.**
  - A per-response nonce, with `script-src 'self' 'nonce-…' 'strict-dynamic'`,
    `connect-src 'self'` and `frame-ancestors 'none'`. There is no `eval`.
  - Injected inline scripts and event handlers are blocked (E2E-verified).
- **Headers.** `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy`, COOP
  and CORP `same-origin`; HSTS in production; every page `noindex`.
- **Account pages (R1b, ADR-0020 part 3).**
  - Sign-in posts JSON and never keeps the returned access token: the session is restored from the
    HttpOnly cookie as on any page load.
  - One generic message for every failed sign-in; reset requests always show the API's single
    202 text (no account enumeration).
  - `?next=` is followed only for same-origin application paths (open redirects refused). The
    input is checked before and after URL normalisation; dot segments, empty segments and
    percent-encoded slashes, backslashes and control characters are refused.
  - A tab is bound to the user it restored. Every later token rotation is verified with the API
    (`/auth/me/` with the new token) before it is adopted. If another user has since signed in
    in this browser, the tab discards the token, drops the previous user's cached data and
    organization hint, and requires sign-in. It never switches identity silently.
  - The CSRF bootstrap (`GET /auth/csrf/`) returns Django's masked token as well as setting the
    cookie, so the client never depends on reading a just-set cookie (WebKit delay). The
    double-submit and Origin/Referer checks are unchanged; the response is `no-store`; the token
    is kept only in memory, never logged, and is not a credential.
  - Sign-out revokes on the server before any tab drops its state; failure keeps the user
    signed in and says so. It revokes only sessions verified as the tab's own: under the refresh
    lock it rotates the cookie, asks `/auth/me/` who owns the new token, and revokes by bearer
    token with no cookie sent (`credentials: "omit"`), so the backend revokes exactly the verified
    session. If another user has since signed in in this browser, only the tab's own session is
    revoked and that user's session and tabs continue. The final cookie-clearing rotation
    is answered 401 and recorded as an `auth.refresh.rejected` security event; this is expected.
  - The session restored right after a sign-in must belong to the user that sign-in returned. If
    another tab's later sign-in already replaced the shared cookie, the tab refuses that session
    before showing anything, revokes and announces nothing, and asks for a new sign-in
    (`/signed-out?reason=switched`). The expected user id is kept in memory and mirrored in the
    tab's `sessionStorage` (`aems.expectedSignIn`: user id, random attempt id and time only; no
    token or other credential), so a full page load that Next.js substitutes for the in-app
    navigation (failed router request, deployment change, server request) cannot lose it. It is
    honoured for five minutes, removed once the restore settles and on sign-out, and is not a
    credential: it can only make a tab refuse a session. If the tab's storage is unavailable the
    sign-in is not started, or revocation of the new session is attempted (best effort), and a
    restore that cannot read it stops with an error (ADR-0020, "Full page loads between sign-in
    and restore").
  - A reset link survives in-page navigation (the skip link's `#main`, other fragments and
    StrictMode effect replays); only a new reset fragment replaces or invalidates it.
  - The reset `uid` and token are read from the URL fragment, removed from the address bar,
    history and the router's own URL at once, held only in memory, and the page sends no Referer.
  - The session list shows only backend-recorded metadata; revoking other sessions requires
    confirmation.
  - Credential forms (`CredentialForm`) are `method="post"` and keep their controls disabled
    until hydration: the browser can never submit them natively, which would put the email and
    password in the URL, and input typed before hydration cannot be silently wiped.

### Organization and tenant isolation

- Tenant routes live under `/api/v1/organizations/{org_id}/`. Every route is classified, and a
  CI meta-test fails if a new route is unclassified (`backend/tests/security/test_route_policy.py`).
- Non-members, suspended members, inactive accounts, provisioning or suspended organizations and
  unknown ids all receive the same 404. Platform staff and superusers have no tenant access
  through the tenant API.
- References to other tenants' objects, in URLs or in request bodies, behave exactly like ids
  that do not exist. Composite foreign keys make cross-tenant role assignments impossible even with
  raw SQL.

### PostgreSQL row-level security (ADR-0022)

- **Scope (Option B).** Tenant-owned product tables (R2 onward) are isolated by PostgreSQL **and**
  by the application. Phase 1 tables (memberships, roles, invitations, audit) keep
  application-only isolation. R1a adds the infrastructure; no product table exists yet.
- **Policy.** Each protected table has RLS enabled and **forced** (the owner role is bound too)
  and exactly one permissive policy, `tenant_isolation`, `FOR ALL TO PUBLIC`, with `USING` and
  `WITH CHECK` on `organization_id = (SELECT aems_current_organization_id())`. Without a tenant
  context nothing is readable or writable; a malformed context raises.
- **Context.** Set only with `set_config(..., true)` inside the outermost transaction, from the
  resolved membership (views) or the processed row (workers), never from request input.
  Session-level settings are forbidden and scanned for. The context ends with the transaction,
  so pooled or persistent connections cannot carry it.
- **Request boundary.** Protected views run their handler in one transaction, render successful
  responses before commit, roll back every error status and refuse streaming responses. Error
  responses are rendered after the rollback with every database query refused, so lazy data in
  an error body becomes a generic 500 instead of a query outside the transaction. A success
  returned over a transaction that will not commit (a caught database error, `set_rollback(True)`)
  is replaced by a generic 500, never sent.
- **`on_commit()` contract.** Protected handlers register callbacks with
  `transaction.on_commit(func, robust=True)`; non-robust callbacks are refused before commit (500,
  rolled back). A failing robust callback is logged with its traceback and the committed response
  stands, so a committed change is never reported as failed. `robust=True` neither retries nor
  guarantees the side effect: work that must not be lost (notifications, external calls,
  security-critical actions) belongs in a transactional outbox, not in a callback. Callbacks run
  without tenant context and must not query protected tables.
- **Verification.** `python manage.py verify_row_level_security` (CI, and as a deployment
  pre-flight after `migrate`) must run with exactly the runtime `DATABASE_URL` the application
  uses: it fails unless `session_user` and `current_user` are the runtime role, so it cannot pass
  while the application connects as the owner or a superuser. It fails on any unclassified table,
  missing or altered policy, missing FORCE, unsafe runtime privilege (`TRUNCATE` is not subject
  to RLS), runtime role with `SUPERUSER`/`BYPASSRLS`/`CREATEROLE`/`CREATEDB`/`REPLICATION`,
  membership (inherited or activatable with `SET ROLE`) of the owner, a superuser, bypass or
  replication role or a privileged predefined role (`pg_read_server_files`,
  `pg_write_server_files`, `pg_execute_server_program`, `pg_read_all_data`, `pg_write_all_data`,
  `pg_create_subscription`), `CREATE` on the database or any application schema, an owner role
  that is missing or has `SUPERUSER`/`BYPASSRLS`/`CREATEROLE`/`REPLICATION` or such a membership,
  a changed reader function, an unsafe view or a view outside `public` over it, or an unreviewed
  `SECURITY DEFINER` function in any application schema.

### RBAC and Owner protection

- Eight catalog permissions. Owner (all permissions), Admin and Member are seeded per organization,
  and custom roles are supported.
- No self-promotion, and no self-modification of one's own membership. Granting anything requires
  holding it; only Owners grant or remove Owner.
- Ownership-reducing operations lock the organization and recount active Owners. The last active
  Owner cannot be removed, suspended, demoted or deactivated (`409 last_owner`).
- Lock order: user → organizations (ascending id) → memberships (ascending id) → roles. User and
  organization rows are locked `FOR NO KEY UPDATE` (AEMS-027).

### Audit integrity

- Mutations write their audit record in the same transaction: if the record cannot be written,
  the change rolls back. Independent security events (failed logins, rate limits, CSRF failures,
  rejected tokens) are written in their own transaction.
- Audit rows cannot be updated or deleted: a trigger blocks it for every role, and the runtime role
  holds only `SELECT` and `INSERT` on the table.
- Metadata keys are allowlisted and typed; passwords, hashes, tokens (raw or hashed), cookies and
  request bodies never reach the table.
- Repeated refusals are recorded durably once per rate-limit window and logged thereafter
  (AEMS-025). This applies to the API and to the Django admin sign-in.

### Database-role separation

| Role | Used by | Privileges |
|---|---|---|
| Owner (`aems_owner`) | `migrate`, the test suite | Owns every table, the triggers and the migrations |
| Runtime (`aems_app`) | The application | Data privileges only; audit table `SELECT, INSERT`; not superuser, no `BYPASSRLS`/`CREATEROLE`/`CREATEDB`; cannot alter, drop or disable triggers |

Run `migrate` as the owner with `DJANGO_DB_RUNTIME_ROLE` set (grants are re-applied after every
migration). Verify with `python manage.py verify_runtime_privileges` and
`python manage.py verify_row_level_security` using the runtime role's `DATABASE_URL` (the second
refuses any other connection identity). Database superusers and the owner role remain able to bypass application-level
controls; protect those credentials accordingly.

## Production configuration requirements

`config.settings.production` refuses to start unless all of the following hold:

| Setting | Requirement |
|---|---|
| `DJANGO_DEBUG` | false |
| `DJANGO_SECRET_KEY` | ≥ 50 random characters, not a placeholder |
| `DJANGO_JWT_SIGNING_KEY` | ≥ 50 random characters, different from `DJANGO_SECRET_KEY` |
| `DJANGO_ALLOWED_HOSTS` | Explicit hosts, no `*` |
| `DJANGO_CORS_ALLOWED_ORIGINS` | Explicit `https://` origins only (or none) |
| `DJANGO_CSRF_TRUSTED_ORIGINS` | Explicit `https://` origins only, no wildcards (AEMS-026) |
| `AEMS_FRONTEND_BASE_URL` | `https://` origin (emailed links carry one-time tokens) |
| `EMAIL_URL` | `smtp+tls://` or `smtps://` (AEMS-023); plain `smtp://` only with `AEMS_EMAIL_ALLOW_UNENCRYPTED_SMTP=true` on an isolated test network |
| `DJANGO_API_DOCS_ENABLED` | false |
| `DJANGO_PASSWORD_MIN_LENGTH` | ≥ 12 |
| Refresh cookie | `Secure` |
| `DATABASE_URL` | PostgreSQL, using the runtime role |

Production also enables:

- HTTPS redirect;
- HSTS for one year, with subdomains and preload;
- `Secure`, `SameSite=Strict` session and CSRF cookies;
- `X-Frame-Options: DENY` and `nosniff`;
- `Referrer-Policy: strict-origin-when-cross-origin`;
- `Cross-Origin-Opener-Policy: same-origin`.

`manage.py check --deploy --fail-level WARNING` must pass. It fails, for example, when HSTS or the
HTTPS redirect is disabled.

Behind a reverse proxy:

- Set `DJANGO_BEHIND_TLS_PROXY=true` only when the proxy strips and overwrites
  `X-Forwarded-Proto`.
- Set `DJANGO_TRUSTED_PROXY_COUNT` to the exact number of proxies that append to
  `X-Forwarded-For`.

With both unset, forwarded headers are ignored.

### Frontend deployment gate (ADR-0020 part 2)

The proxy was verified against the real backend in CI. Production use additionally requires the
following, which must be **verified on the actual deployment** (nothing is deployed in Phase 1):

| Setting | Requirement |
|---|---|
| `AEMS_API_ORIGIN` (frontend) | `https://` API origin; a production build refuses anything else except loopback |
| `AEMS_TRUSTED_PROXY_HOPS` (frontend) | Exact number of load balancers you control in front of Next.js that append to `X-Forwarded-For` (`0` if Next.js is directly exposed) |
| `DJANGO_CSRF_TRUSTED_ORIGINS` | The frontend's `https://` origin (the only CSRF setting the proxy needs) |
| `DJANGO_ALLOWED_HOSTS` | The API host the proxy connects to |
| `DJANGO_CORS_ALLOWED_ORIGINS` | Empty: the browser never calls the API cross-origin |
| Origin lock-down | Django reachable **only** through the frontend proxy, plus health probes (private networking, egress allowlist, or an origin-authentication header enforced in front of Django) |
| `DJANGO_TRUSTED_PROXY_COUNT` | The `X-Forwarded-For` entries produced by trusted hops after the frontend (for example `2` when a load balancer in front of Django appends the frontend's address); `0` until origin lock-down is in place |

Until origin lock-down and the hop counts are in place, keep both counts at `0`. All users then
share Django's per-IP rate-limit buckets, which is an availability risk, not a bypass.

## Secret management

- All secrets come from the environment. Nothing secret is committed; `detect-secrets` runs in CI
  with a reviewed baseline.
- Generate `DJANGO_SECRET_KEY` and `DJANGO_JWT_SIGNING_KEY` independently, for example with
  `python -c "import secrets; print(secrets.token_urlsafe(64))"`, and store them in the
  platform's secret store.
- **Rotating `DJANGO_JWT_SIGNING_KEY`** invalidates every access and refresh token: all users must
  sign in again.
- **Rotating `DJANGO_SECRET_KEY`** invalidates outstanding password-reset links and changes the
  rate-limiter digests: counters effectively reset.
- Database, SMTP and secret-store credentials should be scoped to the application. The owner
  role's credentials belong only to the migration job.

## Secure email configuration

Invitation and password-reset emails contain one-time links. Deployments must:

1. Use an SMTP provider over TLS (`smtp+tls://user:password@host:587` or `smtps://...:465`), with
   credentials supplied through `EMAIL_URL` in the secret store.
2. Send from a domain they control (`DEFAULT_FROM_EMAIL`) and authenticate it:
   - **SPF:** a TXT record authorizing only the provider's sending hosts, ending in `-all` once
     verified (start with `~all` while testing).
   - **DKIM:** signing enabled at the provider, with the published selector record (2048-bit keys
     where supported).
   - **DMARC:** a `_dmarc` TXT record. Start with `p=none` and aggregate reporting (`rua=`), then
     move to `p=quarantine` or `p=reject` once SPF and DKIM pass consistently.
3. Keep `AEMS_FRONTEND_BASE_URL` on HTTPS: tokens travel in the URL fragment, which is never sent
   to servers or in `Referer`, but the page itself must be served securely.

No real email infrastructure is configured by this repository. Local development and CI use
Mailpit.

## Outbox delivery commands

Requests only **queue** emails; two management commands deliver them. Neither command sends mail
during a web request. Both are safe to run concurrently, because rows are claimed with
`SELECT … FOR UPDATE SKIP LOCKED` under a lease.

| Command | Delivers | Notes |
|---|---|---|
| `python manage.py deliver_password_reset_emails` | Password-reset emails (ADR-0014) | Rows expire after `AEMS_PASSWORD_RESET_EMAIL_TTL_SECONDS` (15 min); finished rows are purged after 7 days |
| `python manage.py deliver_invitation_emails` | Invitation emails (ADR-0018) | A fresh token is issued at send time; every send rotates it, so only the latest link works |

Operational guidance:

- **Schedule both every minute**, with the same image and environment as the web process, as
  short-lived jobs (cron, a Kubernetes `CronJob`, or a platform scheduler). Each run is bounded by
  `--batch-size` (default 100, maximum 1000).
- **Time limits:**
  - Give each job a timeout comfortably above `batch-size × EMAIL_TIMEOUT` (10 s per SMTP
    operation).
  - A killed run is safe: its claims expire after the 120 s lease and are retried.
  - A row claimed more than `max_attempts` times without an outcome is failed as `abandoned`
    instead of being resent (AEMS-024).
- **Retries:**
  - Transient failures are retried with exponential backoff (60 s base, 15 min cap), up to
    `AEMS_*_EMAIL_MAX_ATTEMPTS` (5).
  - A refused recipient fails immediately.
- **Monitoring:**
  - `--status` prints queue counts as JSON, and never addresses or tokens. Alert when the oldest
    pending row grows older than a few minutes, or when `failed` counts rise.
  - Audit events `invitation.delivery_failed`, `auth.password_reset.delivery_failed` and
    `invitation.delivery_lease_lost` carry sanitized failure categories only.
- **Diagnostics:**
  - Command output contains counts only.
  - SMTP error messages are never stored, because they can contain addresses.
  - To investigate, use the provider's logs.
- Delivery is at least once: a crash after the SMTP server accepted a message can cause a
  duplicate. For invitations, only the latest link works.

## Log and audit review

- **Request logs:**
  - Logs are structured JSON with a request id, which also appears in every error response.
  - Request logs record the route pattern, never the raw path or query string.
  - Sensitive keys, bearer and basic credentials, and JWT-shaped values are redacted.
- **Security events** worth alerting on:

  | Event | Action |
  |---|---|
  | `auth.refresh.reuse_detected` | Investigate as possible token theft |
  | `auth.session.owner_mismatch` | Investigate as a possible signing-key compromise or defect |
  | `auth.rate_limited`, `auth.login.locked`, `auth.admin_login.rate_limited`, `auth.admin_login.failed` | Watch for spikes (repeated refusals appear in the log stream with `repeated: true`) |
  | `auth.csrf.failed` | Watch for spikes |
  | `tenant.access_denied` | Watch for enumeration attempts by an account |
  | `invitation.accept_rejected` | Watch for spikes |
  | `security.public_access_blocked`, `security.public_endpoint_not_allowlisted` | Treat as a configuration defect |

- **Audit history:**
  - Tenants read their organization's history at `GET /api/v1/organizations/{id}/audit-logs/`
    (`audit.view`).
  - Platform events need `GET /api/v1/platform/audit-logs/` and the `audit.view_auditlog` model
    permission.
  - Review platform administrator actions: organization creation and suspension, initial Owner
    invitations, admin account changes (`auth.account.updated`, including email changes) and
    `auth.password.changed_by_admin`.

## Incident response considerations

| Situation | Response |
|---|---|
| Suspected token theft | Revoke the user's sessions (admin action, or have the user revoke other sessions or change their password). Refresh-token replay already revokes the affected session automatically. |
| Suspected account compromise | Deactivate the account (`deactivate_user`, via the admin). Deactivation is refused if the account is the last active Owner of an organization: assign another Owner first. |
| Signing-key exposure | Rotate `DJANGO_JWT_SIGNING_KEY`, which invalidates all tokens. If `DJANGO_SECRET_KEY` was exposed, rotate it as well. |
| Database credential exposure | Rotate the role's password. If the owner role was exposed, assume the audit trail and triggers may have been tampered with, and compare against backups. |
| Email account compromise | Rotate SMTP credentials, revoke pending invitations and reissue them. Pending password-reset rows expire within 15 minutes. |
| Evidence | Audit rows are append-only. Preserve database backups and logs before remediation. |

## Data retention (current behaviour and recommendations)

No destructive cleanup of invitations or audit rows exists. Phase 1 does not introduce one: it
would conflict with the invitation terminal-state trigger and the append-only audit design.

| Data | Current behaviour | Recommendation (requires a decision) |
|---|---|---|
| Expired pending invitations | Remain `pending` until replaced (then marked `expired`); unusable after expiry | Periodically mark expired, without deleting |
| Accepted and revoked invitations | Kept indefinitely; rows are immutable | Retain for the organization's lifetime; consider archival in a later phase |
| Invitation email outbox | Kept indefinitely; no address, token or body stored | Purge finished rows after 30-90 days |
| Password-reset outbox | Finished rows purged after 7 days by the delivery command | Keep |
| Rate-limit counters and backoff | Purge with `purge_auth_rate_limits` | Schedule daily |
| Authentication security events | Durable audit rows, bounded per window for refusals | Retain 1 year (organization policy) |
| Durable audit log | Append-only, kept indefinitely | Define retention and archival together with legal requirements before Phase 2 data |

Approved decisions retained from Batch 7:

- Historical invitation role links may disappear after a custom role is deleted, while the audit
  records keep the role ids.
- Immutable historical role snapshots are deferred.
- Invitation tokens are issued at delivery time.
- Existing users must authenticate to accept an invitation.
- Acceptance does not issue a session.

## Known security limitations

These are deliberate Phase 1 scope limits or residual risks, not open defects. Low-severity
maintenance items and review follow-ups are tracked in the
[maintenance backlog](docs/maintenance-backlog.md); report suspected vulnerabilities privately as
described above, never in that file or a public issue.

| Limitation | Notes |
|---|---|
| No row-level security on Phase 1 tables | ADR-0022 (Option B) protects product tables only. Memberships, roles, invitations and the audit log keep application-level isolation plus composite foreign keys. Option C (retrofitting them) remains a re-evaluation trigger. |
| Row-level security limits | The owner role (migrations) can still alter or drop policies and disable FORCE; `verify_row_level_security` detects it but cannot prevent it. RLS does not cover foreign-key checks (composite keys do) or `TRUNCATE` (the runtime role must not hold it). Security events and `on_commit()` callbacks of protected operations run outside the tenant context; callbacks are best-effort (`robust=True`: logged, not retried), so durable side effects need an outbox. |
| Tenant reassignment of unreferenced rows | Application-level only; raw SQL by a privileged database role could move a row that nothing references. |
| Database superuser and owner role | Can bypass triggers and privileges. The audit log is tamper-resistant against the application, not against database administrators; hash chaining and external archival are deferred. |
| No MFA, SSO or account lockout notifications | Out of scope for Phase 1. |
| Platform RBAC administration | Platform authority uses Django model permissions managed by superusers in the admin. |
| Organization reactivation | `suspended → active` is unavailable. |
| Authenticated audit growth | Signed-in users can generate audit events (for example `tenant.access_denied`) at the rate of their requests. Rate limiting covers only the public endpoints. |
| Fixed-window rate limits | A burst at a window boundary can reach twice the per-window limit. Limits are per IP and per account, not global. |
| Timing | Responses avoid observable differences such as SMTP calls, but the endpoints are not constant time. |
| Email delivery | At least once; deliverability depends on SPF, DKIM and DMARC configured by the operator. |
| No deployment | No WAF, TLS termination, backups or monitoring are provided by this repository. |
| Shared per-IP limits behind the proxy | Until the frontend deployment gate is met, Django sees the proxy's address for every user, so per-IP rate limits are shared (one client can exhaust `login_ip` for everyone). Per-account limits are unaffected. |
| Browsers without Web Locks | Refreshes are then serialised only within a tab; two tabs refreshing at the same moment make the backend revoke the session (the user is signed out, nothing is exposed). |
| Client-side route protection | Pages are protected in the browser because access tokens never reach the server render; the API authorises every request. |
| `style-src 'unsafe-inline'` | Approved CSP trade-off for UI-library inline styles; scripts remain nonce-only. |
| Password feedback is generic | The API masks messages on password fields by design, so the UI cannot say which rule a rejected password broke; it lists the rules in plain language. |
| Password change racing another tab's refresh | If another tab of the same browser rotates the old refresh cookie while a password change is in flight, the backend may reject it and every tab of that browser signs out (fails safe; nothing is exposed). |
| One refresh cookie per browser profile | Two accounts cannot stay signed in side by side in one browser profile: the later sign-in owns the cookie, and other tabs are signed out (never switched) when they notice. A restore more than five minutes after the sign-in (an error or stalled page left open, then reloaded) no longer has the sign-in's expectation and binds to whoever owns the cookie, showing that account's identity, as a new tab does. |
| Last-organization hint across users | The hint is cleared on deliberate sign-out. After an expired session, a different user signing in on the same browser may first see the organization not-found view (the API denies access; the hint is then cleared). |
