# ADR-0022: PostgreSQL Row-Level Security for tenant-owned product tables

- **Status:** Proposed (Phase R1a decision checkpoint, pending review). No implementation is
  authorized until this ADR is approved.
- **Date:** 2026-12-01
- **Baseline:** `main` @ `9dd7a8dca1b9da43da2c973694033bfc4d361d44`
- **Resolves:** the RLS gate of ADR-0003 and
  [security and tenancy](../redesign/security-and-tenancy.md) §2 (open decision A-1)

## Context

- **ADR-0003** isolates tenants in a shared schema with application-level controls. It deferred
  PostgreSQL Row-Level Security (RLS) "until a security review … before sensitive student,
  examination, or response records are introduced", and listed six requirements for adopting it.
- **ADR-0021** moved that gate to **R1**, before any question-bank, examination, student, scan or
  result table exists (R2 onward).

### Verified state of the repository

| Area | State |
|---|---|
| Tenant tables | Phase 1 only: memberships, roles, role permissions, membership roles, invitations, invitation roles, invitation outbox, plus the audit log (nullable organization). **No product-domain table exists** |
| Application isolation | `TenantScopedModel` with a fail-closed `for_organization()` queryset; `OrganizationScopedViewMixin` resolves an active membership from the URL in `check_permissions()`; default-deny permissions; composite same-organization foreign keys; isolation matrix and route-coverage meta-tests |
| Database roles | Owner `aems_owner` (owns objects, runs migrations; `NOSUPERUSER NOBYPASSRLS CREATEDB`) and runtime `aems_app` (`NOSUPERUSER NOBYPASSRLS NOCREATEDB`). `verify_runtime_privileges` already fails if the runtime role is a superuser or has `BYPASSRLS` |
| Transactions | `ATOMIC_REQUESTS = False`; services open explicit `transaction.atomic()` blocks. Some Phase 1 flows **must commit before raising**: refresh-token reuse revokes the session and then returns 401 (ADR-0013), and denied tenant access records `tenant.access_denied` and then returns 404. DRF's `set_rollback()` only acts when `ATOMIC_REQUESTS` is on |
| Connections | `CONN_MAX_AGE = 60` (persistent connections reused across requests) and `CONN_HEALTH_CHECKS = True`. A transaction-mode pooler such as PgBouncer may be added at deployment |
| Background work | Management-command outboxes claim rows across organizations with `FOR UPDATE SKIP LOCKED` |
| Tests | Django tests run as the **owner** role (`make test`). The security suite opens separate psycopg connections as the **runtime** role (`AEMS_REQUIRE_RUNTIME_ROLE_TESTS=1` in CI) |

### Phase 1 cross-tenant paths (relevant to retrofitting)

- `memberships_for_user`: list a user's organizations.
- `accept_invitation`: resolve an invitation by token **before** its organization is known.
- `deactivate_user`: Owner-invariant checks under locks across every organization of the user.
- Invitation outbox delivery: across organizations.
- Platform organization administration.
- Platform audit: rows with `organization IS NULL`, read by platform auditors.

## Options

| Criterion | A. Application-level only | **B. RLS on new tenant tables (R2+)** | C. RLS on all tenant tables |
|---|---|---|---|
| Cross-tenant confidentiality of product data | One missing filter, raw query or aggregate leaks exam keys, students and scans | **Database enforces it for every product table**, independently of Django filtering | Same as B, plus Phase 1 tables |
| Defence in depth | None beyond the application | **Two independent layers where the sensitive data lives** | Two layers everywhere |
| Complexity | None | **Moderate**: one context helper, one policy template, one view integration, tests | High: every Phase 1 cross-tenant path above needs a bypass design, and resolution itself reads RLS-protected memberships (chicken and egg) |
| Django ORM compatibility | Native | **Native.** Policies are invisible to the ORM; the existing filter stays | Native for queries, but membership resolution, invitation acceptance and deactivation need `SECURITY DEFINER` functions or a bypass role |
| Transactions | Unchanged | Tenant transaction only around RLS-protected views (opt-in); Phase 1 semantics unchanged | Every tenant request needs a transaction, which changes the verified Phase 1 commit-then-raise flows |
| Connection pooling | Not affected | **Safe**: transaction-local context only | Same mechanism, wider blast radius |
| Background workers | Unchanged | Context per job, derived from the claimed row (R4) | Same, plus every Phase 1 outbox needs per-organization context or a bypass |
| Migration safety | None | **Additive**: new function, new policies on new tables | Policies on populated Phase 1 tables; risk of breaking verified behaviour |
| Audit-log guarantees | Unchanged | **Unchanged** (audit stays append-only and application-scoped) | Audit needs policies for `NULL`-organization platform rows and cross-tenant platform reads; interacts with the append-only triggers |
| Platform administration | Unchanged | **No access to product tables by design**; Phase 1 platform paths unchanged | Every platform path needs an audited bypass |
| Performance | Baseline | One stable function per policy check, evaluated once per statement; indexes lead with `organization_id` | Same cost on more tables, including hot authentication paths (membership resolution on every request) |
| Testing and maintenance | Existing suites | **New proof suite and meta-test, contained to new tables** | Large retrofit of verified Phase 1 suites |

### Assessment

- **Option A** leaves the most sensitive data the product will hold protected only by application
  code. Rejected: it does not satisfy ADR-0003's gate.
- **Option C** retrofits tables whose contents are low-sensitivity organizational metadata
  (names, roles, invitations). Those tables are:
  - already protected by composite foreign keys and verified isolation suites;
  - reached by legitimately cross-tenant flows, each of which would need a privileged bypass.

  Those bypasses add a new, more powerful attack surface to protect data that is less sensitive
  than what B protects. Membership resolution, which every tenant request performs, would itself
  have to run through a bypass. Rejected **for now**, with a re-evaluation trigger (below).
- **Option B** puts database enforcement exactly on the data the threat model cares about, from
  the first table that holds it. It needs no bypass role and does not change any verified Phase 1
  behaviour.

## Decision (proposed)

Adopt **Option B**:
- RLS is **enabled and forced** on every tenant-owned table created from R2 onward;
- one mandatory policy template is used;
- a transaction-scoped tenant context is set only after the organization has been resolved from a
  verified membership;
- existing Phase 1 tables remain application-scoped, unchanged and explicitly listed.

**Re-evaluate Option C** when any of these is true:
- a Phase 1 table starts holding product-sensitive data;
- a security review finds an application-isolation defect in a Phase 1 table;
- R7's security review recommends it.

Retrofitting would be its own reviewed decision.

### 1. Threat model and trust boundaries

| Boundary | Trusted for | Not trusted for |
|---|---|---|
| Browser → Next.js proxy → Django | Nothing (the client is untrusted) | Organization identity, permissions |
| Django (runtime role) → PostgreSQL | Authentication, membership resolution, permissions, setting the tenant context **after** resolution | Correctly filtering every query; RLS catches filtering bugs |
| Worker (runtime role) → PostgreSQL | Setting context from the claimed row's own `organization_id` | Payload data, file contents |
| Owner role (migrations) | Schema changes | Normal data access; FORCE applies to it as well |
| Superuser / DBA | Out of scope | Documented limitation (as for the audit log) |

**What RLS here defends against:** application bugs that omit or mis-scope a filter, including:
- raw SQL;
- aggregates and subqueries;
- forgotten `for_organization()` calls;
- serializers that follow relations;
- admin or management code;
- a worker processing the wrong organization;
- a tenant context leaking between requests or jobs.

**What it does not defend against:**
- **SQL injection.** An attacker who can execute arbitrary SQL as the runtime role can call
  `set_config()` themselves. The mitigation is the existing rule: no raw SQL with untrusted
  input, with parameters always bound.
- **Compromise of the owner or superuser credentials.**
- **Authorization within an organization** (who may see which exam). That stays in Django
  permissions, which remain mandatory.

### 2. Tenant context

- **Setting:** a custom PostgreSQL setting, `app.current_organization_id`, holding a UUID string.
- **Reader function** (created by an R1a migration):

  ```sql
  CREATE FUNCTION aems_current_organization_id() RETURNS uuid
    LANGUAGE sql STABLE PARALLEL SAFE
    SET search_path = pg_catalog
    AS $$ SELECT NULLIF(current_setting('app.current_organization_id', true), '')::uuid $$;
  ```

  - `current_setting(..., true)` returns NULL when the setting was never defined.
  - It returns `''` after a transaction-local value expires in a session where it was once set,
    hence `NULLIF`.
  - A malformed value raises a cast error, which also fails closed.
- **Writer:** only one code path sets it. It uses `SELECT set_config('app.current_organization_id',
  %s, true)`; the third argument (`is_local = true`) makes it equivalent to `SET LOCAL`. The value
  passed is the `organization_id` of the membership resolved by `resolve_active_membership()` (or,
  in workers and commands, the `organization_id` read from the row being processed). It is never a
  value taken directly from a URL, body or header.

#### Transaction boundaries and `SET LOCAL`

- **Not in middleware.** With `ATOMIC_REQUESTS = False`, middleware runs in autocommit, so
  setting the context there cannot work safely:
  - `SET LOCAL` outside a transaction block has no effect, and PostgreSQL only warns.
  - `set_config(..., true)` lasts for that single implicit statement transaction.
  - Either way, every later query sees no context. That fails closed, but breaks the request.
  - A **session-level** `SET` or `set_config(..., false)` would persist on the pooled connection
    into the next request, for another user and another organization. That is a cross-tenant
    leak. It is therefore **forbidden**, and a test greps the code base for it.
- **Outermost transaction only.** The helper `tenant_transaction(organization_id)`:
  1. requires that no transaction is open on the connection;
  2. opens `transaction.atomic()`;
  3. sets the context;
  4. yields.

  When the transaction commits or rolls back, PostgreSQL discards the setting. The context's
  lifetime is therefore exactly one transaction, and pooled connections cannot carry it.
- **Nested `atomic()` blocks.** Services keep using `transaction.atomic()` inside a tenant
  transaction; these become savepoints and inherit the context. GUC changes are transactional at
  savepoint level:
  - a context set **inside** a savepoint that is later rolled back reverts;
  - a context set inside a savepoint that is released persists into the outer transaction.

  The helper therefore refuses to start, or change, a context inside an open transaction. A nested
  call for the **same** organization is a no-op after verifying the current value; a nested call
  for a different organization raises `TenantContextConflict`.
- **Migrations.** `RunPython` operations already run inside the migration's transaction. They use a
  low-level helper that sets the context for one organization at a time inside that transaction,
  iterating organizations explicitly. Migration code is reviewed and sequential, and this helper
  is not importable from views.

#### Fail-closed behaviour

| Situation | Result |
|---|---|
| No context | The policy compares `organization_id = NULL`, which is never true: SELECT returns nothing, UPDATE/DELETE affect nothing, INSERT fails `WITH CHECK` |
| Context for organization A | Only A's rows are visible; inserting or updating a row into B fails `WITH CHECK`; moving a row to B fails |
| Malformed context | The cast raises an error |
| Lazy queryset evaluated after the transaction ended | No context, so empty. A bug is caught as missing data, never as a leak; the view integration materializes responses inside the transaction |

### 3. Database roles and ownership

- **No new roles in R1a.** The runtime role keeps `NOSUPERUSER NOBYPASSRLS`; `verify_runtime_privileges`
  already enforces this.
- **`FORCE ROW LEVEL SECURITY`** on every protected table. Without it, the owner role (which runs
  migrations and, in this repository, the Django test suite) would bypass the policies.
- **Owner caveat.** The owner can still `ALTER TABLE … NO FORCE` or drop policies. The owner
  credential is for migrations only, and this is the same documented limitation as the audit
  triggers.
- **Privileges.** The runtime role keeps its normal table privileges on new tables (granted by the
  existing `post_migrate` hook); RLS restricts which **rows** they reach.
- **No `BYPASSRLS` role in R1a.** If R4 chooses the optional narrow claim function (§6), it would
  introduce one `NOLOGIN` role owning that one function, decided and reviewed in R4.

### 4. Policy template for product tables (R2 onward)

```sql
ALTER TABLE <table> ENABLE ROW LEVEL SECURITY;
ALTER TABLE <table> FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON <table>
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING (organization_id = (SELECT aems_current_organization_id()))
  WITH CHECK (organization_id = (SELECT aems_current_organization_id()));
```

- **`FOR ALL` with both clauses** covers SELECT, INSERT, UPDATE and DELETE, reads and writes.
- **Wrapping the function** in a sub-select makes PostgreSQL evaluate it once per statement (an
  init plan) instead of once per row.
- **A custom migration operation** (`EnableTenantRowLevelSecurity("model")`) emits exactly this,
  together with its reverse. It is the **only** supported way to protect a table.
- **Cross-tenant references.** Foreign-key checks are performed by referential-integrity triggers
  that bypass RLS, so RLS alone does **not** prevent a reference to another tenant's row.
  **Composite foreign keys on `(organization_id, id)` remain mandatory** (the existing Phase 1
  pattern) and are part of the template's checklist.
- **Unique constraints across tenants** can reveal existence through violations. Every product
  unique constraint either includes `organization_id`, or covers a random value with no
  meaningful collision chance (the global QR `form_token`).

### 5. Django integration

- **Application scoping stays mandatory.** `TenantScopedModel.for_organization()` and the existing
  permission checks are not removed; RLS is a second, independent layer.
- **A model-level declaration** (`row_level_security = True` on the model class) marks protected
  models.
  - **Meta-test** (fails CI): every model with the flag must have RLS enabled and forced and the
    template policy, checked through `pg_class` and `pg_policies` on the migrated test database.
  - **Allowlist:** every `TenantScopedModel` **without** the flag must be in an explicit Phase 1
    list, `PHASE1_APPLICATION_SCOPED_MODELS`. A new tenant model can therefore never silently skip
    RLS.
- **View integration (opt-in, by protected model).** `OrganizationScopedViewMixin` opens
  `tenant_transaction(self.organization.id)` only for views whose `tenant_model` is protected:
  - **Before:** authentication, membership resolution and the `tenant.access_denied` audit run
    first, outside the tenant transaction, exactly as today.
  - **Inside:** the handler runs inside the tenant transaction, and the response data is
    materialized there.
  - **Exceptions** roll the transaction back explicitly, because `set_rollback()` does not apply
    with `ATOMIC_REQUESTS = False`. The error response is built afterwards.
  - **Phase 1 views** are not wrapped, so their verified transaction semantics are unchanged.
- **A route meta-test** asserts that every view of a protected model goes through the wrapper.

### 6. Background workers and commands

- **Per job.** A worker processes each job inside `tenant_transaction(row.organization_id)`, using
  the organization read from the claimed row in the database, never from a payload.
- **Claiming across organizations (R4 decision).** The scan queue is RLS-protected, so a worker
  without context sees no rows.
  - **Baseline, no bypass:** iterate active organizations (from the application-scoped
    `organizations` table) and claim within each organization's context. This is fair by
    construction and needs no privilege.
  - **Optional, if R4 measurements need it:** a single `SECURITY DEFINER` function, owned by a
    dedicated `NOLOGIN` role with `BYPASSRLS`. It returns only `(organization_id, row id)` of the
    next due rows, and the worker then claims each row under that organization's context.
- **Retention and maintenance commands** (R6) iterate organizations explicitly and act in each
  organization's context.
- **Phase 1 outboxes** are unchanged; their tables are not protected under this decision.

### 7. Cross-tenant and platform operations

- **Platform administration gets no access to RLS-protected tables.** There is no bypass role in
  the application, and platform endpoints never query product tables. Student, exam and scan data
  is reachable only through a member's organization context.
- **The only planned product path that crosses tenants is resolving a QR form token**, and it runs
  inside the uploader's organization context (ADR-0021). A token from another organization is
  simply not found.
- **Phase 1 cross-tenant paths** stay as they are, because their tables are not protected.

### 8. Migrations and seeding

- **Schema operations** (`CREATE`, `ALTER`, indexes) are unaffected by RLS.
- **Data migrations and seeding on protected tables** use the migration helper (§2), one
  organization at a time.
- **R2's role and permission seeding** touches Phase 1 RBAC tables (not protected) and needs no
  context.
- **The R1a migration** creates the reader function only. It is reversible.

### 9. Audit logging

- **Unchanged.** The audit log keeps its append-only triggers, runtime-role privileges and
  application-scoped reads.
- **Same transaction.** Audit rows for product events are written in the same tenant transaction
  as the change (ADR-0016). The audit table is not RLS-protected, so writes behave exactly as today.
- **No sensitive content.** Audit metadata never contains product-sensitive content (ADR-0021).

### 10. Performance and operations

- **Index access stays efficient.** The policy predicate is an equality on `organization_id`, with
  the context evaluated once per statement, and product indexes lead with `organization_id`
  ([domain model](../redesign/domain-model.md) §5). An EXPLAIN-based test confirms that tenant
  queries on a protected table use an index on `organization_id`.
- **Pooling.** It is safe with Django persistent connections and with transaction-mode PgBouncer,
  because the context is transaction-local. Session-level settings are forbidden.
- **Risks:**
  - a forgotten tenant transaction shows up as empty results or failed writes, never as a leak;
  - long tenant transactions hold locks longer, so views must keep the handler body short;
  - a future change to `ATOMIC_REQUESTS` must be reviewed against this ADR.
- **Operations.**
  - **Command:** a `verify_row_level_security` management command lists protected tables that
    lack FORCE or the template policy.
  - **Where it runs:** CI runs it after migrations, next to `verify_runtime_privileges`.

## Security invariants and how they are verified

| Invariant | Mechanism (B) | Verification |
|---|---|---|
| The runtime role is not a superuser and has no `BYPASSRLS` | Existing roles | `verify_runtime_privileges` (existing) plus a runtime-role test |
| Tenant-owned product rows are unreadable and unwritable outside their organization's context | Template policy, `USING` and `WITH CHECK`, FORCE | Runtime-role proof tests (no context; other context; insert, update and move across tenants) |
| Missing context fails closed | `NULLIF(...)::uuid` makes the predicate NULL | Proof tests on fresh and reused connections |
| Context never leaks across requests, workers or pooled connections | Transaction-local `set_config` only; outermost-transaction helper; no session `SET` | Sequential transactions on one connection; a forbidden-pattern scan; persistent-connection test |
| Reads and writes are both protected | `FOR ALL` with `USING` and `WITH CHECK` | Proof tests per command |
| Cross-tenant foreign keys are impossible | Composite `(organization_id, id)` foreign keys (RLS does not cover foreign-key checks) | Constraint tests on the fixture model |
| Django permission checks remain mandatory | `for_organization()` and `HasOrgPermission` unchanged | Existing isolation matrix extended to fixture endpoints |
| The organization comes from a verified membership | The context is set only after `resolve_active_membership()`, or from the processed row | Tests that a URL or body organization alone cannot set the context |
| Background jobs establish a verified context | Per-job `tenant_transaction(row.organization_id)` | Helper tests now; worker tests in R4 |
| Audit integrity and ownership protections remain | Audit and RBAC untouched | Existing suites unchanged and green |
| Platform administration has no unrestricted access to product data | No bypass role; platform endpoints never touch protected tables | Meta-test: protected models are absent from platform views; route review |
| The database enforces isolation independently of Django filtering | Policies | Tests that disable `for_organization()` filtering and show the database still isolates, through the ORM and through raw SQL |

**Guarantees under Option B, stated precisely:**

- **Protected tables (R2 onward: question bank, exams, students, scans, results):** isolation is
  enforced by PostgreSQL **and** by the application.
- **Phase 1 tables** (memberships, roles, invitations, outbox, audit): isolation is enforced by the
  application (fail-closed querysets, composite foreign keys, verified isolation suites), as
  today. RLS adds nothing there.

## Implementation plan (not authorized until this ADR is approved)

**Backend:**
- `apps/core/tenant_context.py`:
  - `tenant_transaction()` (outermost-only, nesting rules);
  - `current_tenant()`, which reads the setting for assertions;
  - `TenantContextConflict`;
  - the migration-only helper.
- `apps/core/db/row_level_security.py`: the `EnableTenantRowLevelSecurity` migration operation
  (forward and reverse) and the policy SQL.
- `apps/core/migrations/000N_tenant_context_function.py`: creates
  `aems_current_organization_id()` (reversible).
- `apps/organizations/tenancy.py` and `scoping.py`:
  - the `row_level_security` model flag;
  - `PHASE1_APPLICATION_SCOPED_MODELS`;
  - opt-in tenant transaction in `OrganizationScopedViewMixin` (opened after resolution in
    `initial()`, closed in `finalize_response()` / `handle_exception()`, with explicit rollback on
    exceptions).
- `apps/core/management/commands/verify_row_level_security.py`.
- **No product models. No change to Phase 1 models, tables, privileges or authentication.**

**Tests:**
- `tests/fixtures_app` (test settings only): a protected fixture model with composite foreign keys
  and fixture endpoints.
- `tests/security/test_row_level_security.py`:
  - runtime-role proof tests for every invariant above;
  - owner-role FORCE tests;
  - savepoint and nesting behaviour;
  - autocommit/middleware demonstration (fail-closed, no leak);
  - reuse of a pooled connection;
  - EXPLAIN index check.
- Meta-tests: protected models must be protected in the database; unprotected tenant models must
  be allowlisted; views of protected models must use the wrapper.
- A forbidden-pattern scan for session-level settings of `app.current_organization_id`.

**CI:**
- `make check` gains `verify_row_level_security` after migrate.
- Runtime-role tests are already mandatory in CI.
- All 12 checks stay green.

**Rollback:**
- Every migration is reversible: drop policies, disable RLS, drop the function.
- R1a adds no product data, and Phase 1 behaviour is untouched, so reverting the PR fully restores
  today's state.

**Documentation:** ADR-0022 accepted; SECURITY.md (RLS row in known limitations); README;
redesign security document §2.

## Implementation acceptance criteria (R1a)

1. The reader function and the migration operation exist, and the forward and reverse migrations
   are tested.
2. On the protected fixture model, as the **runtime** role and independently of Django filtering:
   - without context: zero rows readable, inserts rejected, updates and deletes affect nothing;
   - with organization A: only A's rows; writes into B rejected; moving a row to B rejected.
3. The same holds as the **owner** role (FORCE).
4. The context is gone after commit and after rollback, on the same persistent connection;
   savepoint rollback reverts it; a nested different-organization call raises; a call inside an
   open transaction raises.
5. The context is set only from a resolved membership or a processed row, never from request input
   alone (tested).
6. Fixture API endpoints pass the isolation matrix. With `for_organization()` disabled in a test,
   PostgreSQL still returns no foreign rows.
7. Meta-tests and `verify_row_level_security` fail on an unprotected or misconfigured tenant table
   (each demonstrated with a deliberately broken fixture).
8. An EXPLAIN test confirms index access on `organization_id` under the policy.
9. Every Phase 1 test, all security suites and all 12 CI checks pass unchanged. No Phase 1 view's
   transaction behaviour changes.
10. No new runtime dependency, role, privilege change or product table.

## Rejected alternatives

| Alternative | Why not |
|---|---|
| Option A (application only) | Fails ADR-0003's gate for the most sensitive data |
| Option C now | Bypass surface and Phase 1 regression risk outweigh protecting low-sensitivity metadata; re-evaluation trigger kept |
| `ATOMIC_REQUESTS = True` to carry the context | Breaks verified commit-then-raise flows (refresh-reuse revocation, access-denied audit); changes every endpoint's semantics |
| Context in middleware | Autocommit makes transaction-local settings ineffective; session settings leak through pooled connections |
| Session-level `SET` plus reset on connection release | A missed reset (crash, exception path, pooler) leaks across tenants; unverifiable |
| One database role per organization | Role explosion; incompatible with pooling and migrations |
| Separate schema or database per organization | Rejected in ADR-0003 (operational cost, cross-organization users) |
| A `BYPASSRLS` runtime or platform role | Defeats the purpose; platform administration must not reach product data |

## Consequences

- **Positive.**
  - Product data gets database-enforced isolation from its first table.
  - No Phase 1 behaviour changes.
  - Pooling-safe by construction.
  - Tests prove enforcement independently of Django.
- **Negative.**
  - Two isolation regimes coexist (documented precisely above).
  - Views of protected models run inside one transaction.
  - Raw SQL and SQL injection remain out of RLS's reach.
  - The owner can still disable FORCE.
- **Decisions this ADR asks the owner to approve:**
  1. Option B, with the Option C re-evaluation trigger.
  2. The setting name `app.current_organization_id` and the reader function.
  3. The outermost-transaction rule and the nesting behaviour.
  4. The opt-in view integration (only protected models' views get a tenant transaction).
  5. FORCE RLS on every protected table, with no `BYPASSRLS` role in R1a.
  6. The model flag plus the Phase 1 allowlist meta-test.
  7. The worker claim strategy deferred to R4: per-organization iteration as the baseline, with
     the optional narrow `SECURITY DEFINER` function only if measured need arises.
  8. The implementation plan and acceptance criteria above.
