# ADR-0022: PostgreSQL Row-Level Security for tenant-owned product tables

- **Status:** Accepted — December 4, 2026 (Phase R1a decision checkpoint). Proposed on
  2026-12-01 and revised after review findings R1A-001 (request transaction boundary, §5.1) and
  R1A-002 (verification of database enforcement, §11). Accepting this ADR does not by itself
  authorize the R1a implementation, which requires its own explicit authorization and must meet
  the acceptance criteria below.
- **Date:** 2026-12-01 (proposed); 2026-12-04 (accepted)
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

## Decision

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
| Lazy queryset evaluated after the transaction ended | No context, so empty. A bug is caught as missing data, never as a leak; the request boundary renders successful responses inside the transaction and refuses streaming responses (§5.1) |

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
- **View integration (opt-in, by protected model).** Views whose `tenant_model` is protected use
  a dedicated mixin, `TenantTransactionViewMixin`, which owns exactly one transaction boundary at
  the `dispatch()` level (§5.1). **Phase 1 views do not use it**, so their verified transaction
  semantics are unchanged.
- **A route meta-test** asserts that every view of a protected model uses the mixin, and that no
  view without a protected model does.

### 5.1 Request transaction boundary (R1A-001)

#### Lifecycle facts this design relies on (verified in the code base)

- `ATOMIC_REQUESTS = False`. DRF's `set_rollback()`, which the problem exception handler calls,
  only acts when `ATOMIC_REQUESTS` is on, so **it is a no-op here**. Rollback must be owned by the
  boundary itself.
- `APIView.dispatch()` runs `initial()` (content negotiation, authentication, `check_permissions()`
  and throttles), then the handler. It converts **every** exception into a response through
  `handle_exception()`, then calls `finalize_response()`. It returns an **unrendered** DRF
  `Response`.
- Django renders that response **after** `dispatch()` returns, in the request handler
  (`response.render()`). Rendering runs the renderer over `response.data`, so a lazy queryset or
  generator placed in `data` is evaluated there.
- `OrganizationScopedViewMixin.check_permissions()` resolves the active membership. On failure it
  records `tenant.access_denied` and raises `NotFound`.
- `audit.record_security_event()` writes in its **own** `transaction.atomic(durable=True)` block.
  A durable block **cannot** run inside another transaction: it raises `RuntimeError`.
- `CONN_MAX_AGE = 60` reuses connections across requests. At the end of each request,
  `close_if_unusable_or_obsolete()` drops a connection that is not back in autocommit.

#### Options evaluated

| Criterion | Lifecycle hooks (previous draft) | **Dispatch-level context manager (proposed)** |
|---|---|---|
| Where the transaction opens and closes | Opens in `initial()`; closes in `finalize_response()` or `handle_exception()` | **Opens and closes in one `with` block inside `dispatch()`** |
| Ownership | Split across three DRF hooks, each of which DRF can call in different orders or skip | **One owner; Python guarantees `__exit__` runs** |
| Exceptions raised in `initial()` after the transaction opened (throttles, body-field rejection) | The transaction is open, but `handle_exception()` must know whether it was opened | **Cannot happen**: `initial()` completes before the transaction opens |
| Exceptions converted to responses | `handle_exception()` must remember to roll back; a handler that **returns** a 4xx bypasses it | **Exceptions roll back by leaving the block; error responses are marked for rollback explicitly** |
| Exceptions inside `handle_exception()` or `finalize_response()` | Can leave the transaction open; it is then dropped at request end | **`__exit__` still rolls back** |
| Rendering | Happens after `finalize_response()`, so after the transaction closed: lazy data is rendered **without** context | **Rendered inside the transaction** before commit |
| Durable audit writes from the handler | Raise `RuntimeError` inside the open transaction | **Same constraint, documented; security events are recorded after the block exits** |
| Phase 1 views | Unaffected only if every hook checks the opt-in | **Unaffected: the mixin is not on their class** |

The lifecycle-hook design is **withdrawn**. The boundary is a dispatch-level context manager.

#### Proposed design

`TenantTransactionViewMixin.dispatch()` replaces DRF's `dispatch()` for protected views only. It
keeps DRF's structure and adds one `with` block. Planning sketch (not code to commit):

```python
def dispatch(self, request, *args, **kwargs):
    # Unchanged DRF preamble: initialize_request(), self.request, self.headers.
    try:
        # (1) Authentication, membership resolution, permission checks, throttles and
        #     tenant-body-field rejection. Autocommit, no tenant context, exactly as today.
        self.initial(request, *args, **kwargs)
        handler = self._resolve_handler(request)
        # (2)-(5) One outermost transaction with the tenant context.
        with tenant_transaction(self.membership.organization_id):
            response = handler(request, *args, **kwargs)
            if response.status_code >= 400 or response.streaming:
                transaction.set_rollback(True)      # (6) returned error: roll back
                if response.streaming:
                    raise StreamingResponseRefused  # (10)
            else:
                response = self.finalize_response(request, response, *args, **kwargs)
                response.render()                   # (5) materialize before commit
            # Leaving the block: commit, or rollback if marked; the context is discarded.
    except Exception as exc:                        # (6)(7) raised errors: already rolled back
        response = self.handle_exception(exc)
    if not getattr(response, "is_rendered", True) or response.status_code >= 400:
        response = self.finalize_response(request, response, *args, **kwargs)
    self.response = response
    return response
```

Step by step, against the required points:

1. **Authentication and membership resolution first.** `initial()` runs before the transaction,
   in autocommit, with no tenant context. 401 (authentication), 404 (membership resolution, with
   its committed `tenant.access_denied` audit), 403 (`HasOrgPermission`), 429 (throttles) and 400
   (tenant body fields) are produced there **exactly as today**, because no transaction exists
   yet. Phase 1 request semantics are unchanged.
2. **Outermost transaction.** `tenant_transaction()` asserts `not connection.in_atomic_block`
   before opening `transaction.atomic()`. If a transaction is already open (a programming error),
   it raises instead of nesting silently. Tests of the boundary therefore run outside Django's
   per-test wrapping transaction (`pytest.mark.django_db(transaction=True)`), so they exercise
   real commits and rollbacks.
3. **Context inside the transaction.** The first statement in the block is
   `SELECT set_config('app.current_organization_id', %s, true)`, with the value taken from the
   resolved membership. The helper then reads the value back and asserts it.
4. **Complete handler inside the context.** The handler, its serializers, services and their
   nested `atomic()` blocks all run inside the block.
5. **Materialization before commit.** Successful responses are finalized and **rendered inside the
   block**. Rendering evaluates any lazy queryset or generator in `response.data` with the tenant
   context. After `render()`, the bytes are fixed (`is_rendered`), and Django does not render
   again. A successful response is therefore never rendered without context.
6. **Rollback on failure.**
   - **Raised exceptions** (DRF validation, `NotFound` from `get_object()`, object-level
     `PermissionDenied`, `DomainError`, `IntegrityError`, unexpected errors) leave the `with`
     block, so `atomic.__exit__` rolls back **before** `handle_exception()` builds the response.
   - **Returned error responses** (status ≥ 400) are marked with `transaction.set_rollback(True)`.
   - The error response is finalized and rendered **after** the block, with no tenant context.
     Problem Details bodies are built from already-materialized data (serializer errors are
     plain dicts), so rendering them needs no database access. Any accidental database access
     there sees no context and fails closed.
7. **Unexpected exceptions and cleanup.**
   - Any exception, including `BaseException` (client disconnect, cancellation), runs
     `atomic.__exit__`, which rolls back.
   - If the rollback itself fails (broken connection), Django marks the connection unusable, and
     it is closed at request end. PostgreSQL rolls back the server side when the connection
     drops.
   - A failure **at commit** (deferred constraint, serialization failure) raises from
     `__exit__`. It is handled like any other exception, outside the block. The success body that
     was rendered is discarded, so the client never receives a success for an uncommitted change.
   - A success over a transaction that will not commit is refused (R1A-007). If a handler catches
     a database error inside the block (Django marks the transaction for rollback, or PostgreSQL
     has aborted it) or calls `transaction.set_rollback(True)`, and still returns 2xx or 3xx,
     leaving the block would roll back silently. After rendering and **before** leaving the block,
     the mixin checks `transaction.get_rollback()` and the server transaction status and raises
     `TenantTransactionRolledBack` inside the block. The transaction rolls back and the client
     receives the generic 500 Problem Details response. The rollback flag is never cleared to
     force a commit.
8. **Nested `atomic()` and savepoints.** Inner `atomic()` blocks are savepoints and inherit the
   context set at the outermost level.
   - A rolled-back savepoint reverts only its own writes; the context was set before it and stays.
   - `tenant_transaction()` inside the block is a no-op for the same organization and raises
     `TenantContextConflict` for another one.
   - `transaction.atomic(durable=True)` (the audit service's security events) raises
     `RuntimeError` inside the block. Security events about a protected operation are therefore
     recorded **after** the block exits, in their own durable transaction, which keeps them
     durable even when the operation rolls back. Ordinary audit events (ADR-0016) use the
     non-durable path and are written in the same tenant transaction, so they commit or roll back
     with the change.
   - `transaction.on_commit()` callbacks run **after** commit, so **without** tenant context. They
     must not query protected tables; anything that needs product data opens its own
     `tenant_transaction()` (for example, an R4 worker wake-up passes only an identifier).
   - **Callback contract (R1A-008).** Protected handlers register callbacks with
     `transaction.on_commit(func, robust=True)`. A robust callback that raises is logged with its
     traceback (`django.db.backends.base`), the remaining callbacks still run, and the committed
     response stands; a non-robust one would turn a committed change into a 500 and invite a retry
     of an operation that already happened. The mixin refuses non-robust callbacks before COMMIT
     (`CommitCallbackRefused`: rollback and 500), so the rule is enforced, not only documented.
     `robust=True` does not retry and does not guarantee the side effect: a callback reports
     nothing to the client, and work that must not be lost (notifications, external calls,
     anything security-critical) belongs in a transactional outbox written inside the transaction
     or an equivalent reviewed design, not in a callback. R1a adds no outbox; the existing ones
     (password reset, invitations) are unchanged.
9. **Persistent connections and transaction pooling.**
   - The context is transaction-local. When the block exits, by commit or rollback, the setting
     is gone and the connection is back in autocommit, so `CONN_MAX_AGE` reuse cannot carry it.
   - A transaction-mode pooler (PgBouncer) assigns a server connection per transaction. The
     context lives exactly as long as that assignment.
   - With transaction pooling, `DISABLE_SERVER_SIDE_CURSORS = True` is required (a Django
     requirement, independent of RLS); `.iterator()` inside the block stays correct.
   - A request-finished check (tests and debug builds) asserts that the connection is not in a
     transaction and that `current_setting('app.current_organization_id', true)` is NULL or empty.
10. **Streaming and lazy rendering.**
    - `StreamingHttpResponse` and `FileResponse` are iterated **after** `dispatch()` returns, so
      outside the transaction. Protected views therefore **refuse them**:
      `StreamingResponseRefused` is raised inside the block, the transaction rolls back, and the
      client gets a 500 Problem Details response. A test proves the refusal.
    - Later file downloads (R3 PDFs, R4 scan images) follow a separate, reviewed pattern: the
      handler authorizes the request and reads the storage key **inside** the tenant transaction,
      and the bytes are streamed afterwards from private storage with **no database access**. That
      pattern is decided in R3 and is not part of R1a.
    - DRF's browsable API renderer is disabled in production; its HTML rendering would also run
      inside the block.

#### Which responses roll back, and why

| Outcome | Where it is produced | Transaction |
|---|---|---|
| 2xx and 3xx returned by the handler | Inside the block | **Committed** after rendering, unless the transaction is marked for rollback or a non-robust `on_commit()` callback is registered: then **rolled back** with a 500 (point 7, point 8) |
| 401, 403 (role permission), 404 (membership), 429, 400 (tenant body fields) | `initial()`, before the block | **None opened**; Phase 1 behaviour, including the committed `tenant.access_denied` audit |
| 400 (validation), 403 (object permission), 404 (object), 409, other 4xx raised **or returned** by the handler | Inside the block | **Rolled back** |
| 5xx, unexpected exceptions, commit failures | Inside the block or at commit | **Rolled back** |

**Every error status from a protected handler rolls back.** Justification:
- A protected operation either completes or has no effect. A 4xx means the request was rejected,
  so any write performed before the rejection (a partly applied import, a counter, a status
  change) must not persist.
- Committing on 4xx would make correctness depend on every handler validating before writing,
  which is the class of bug this ADR exists to contain.
- The only Phase 1 flows that must commit before failing, the refresh-token reuse revocation and
  `tenant.access_denied`, are **not** protected handlers: one is a Phase 1 view and the other
  happens before the block.
- A future protected operation that must record its own failure does so with a security event
  after the block exits (point 8), never by committing a failed transaction.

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
  ([domain model](../redesign/domain-model.md) §5). How this is verified, without depending on
  planner choices for tiny fixtures, is in §11.6.
- **Pooling.** It is safe with Django persistent connections and with transaction-mode PgBouncer,
  because the context is transaction-local. Session-level settings are forbidden.
- **Risks:**
  - a forgotten tenant transaction shows up as empty results or failed writes, never as a leak;
  - long tenant transactions hold locks longer, so views must keep the handler body short;
  - a future change to `ATOMIC_REQUESTS` must be reviewed against this ADR.
- **Operations.** A `verify_row_level_security` management command checks the actual PostgreSQL
  catalog state (§11.2). CI runs it after migrations, next to `verify_runtime_privileges`, and
  deployments run it as a pre-flight check.

### 11. Verification of database enforcement (R1A-002)

A model declaring `row_level_security = True` proves nothing on its own. Verification has three
independent layers:
- an **inventory** that classifies every table in the database;
- **catalog checks** that read what PostgreSQL will actually enforce;
- **enforcement tests** that attack the tables over real connections as the runtime role.

Each layer must be shown to **fail** on a deliberately broken configuration (§11.4).

#### 11.1 Table inventory

- **Source of truth.** A checked-in registry, `apps/core/db/table_inventory.py`, maps every
  relation in the application schema (`public`) to exactly one class. The examples below are
  illustrative; the complete list is generated from the database at implementation and reviewed:

  | Class | Meaning | Examples |
  |---|---|---|
  | `PROTECTED` | Tenant-owned product table; RLS enabled, forced, template policy | R2+ question bank, exams, students, scans, results, and their through tables |
  | `PHASE1_APPLICATION_SCOPED` | Tenant table isolated by the application only (Option B) | memberships, roles, role permissions, membership roles, invitations, invitation roles, invitation outbox |
  | `GLOBAL` | Not tenant-owned | users, organizations, permissions, sessions, password-reset outbox, `django_migrations`, Django contrib tables |
  | `EXEMPT` | Approved exception, with a written reason and the ADR or review that approved it | audit log (nullable organization, append-only, ADR-0016) |

- **The inventory is enumerated from the database, not from models.** The meta-test reads
  `pg_class` for every relation in the schema (`relkind` `r` table, `p` partitioned table, `v`
  view, `m` materialized view, `f` foreign table). It fails if:
  - a relation is missing from the registry, or the registry lists one that does not exist;
  - a model whose table is `PROTECTED` lacks the `row_level_security` flag, or the reverse.

  Tables Django creates implicitly, such as automatic many-to-many tables, therefore cannot be
  missed.
- **Automatic classification rules** (meta-test, so a new table cannot be classified loosely):
  - any table with an `organization_id` column must be `PROTECTED`, or be listed in the frozen
    `PHASE1_APPLICATION_SCOPED` set, or be `EXEMPT` with a reason;
  - the `PHASE1_APPLICATION_SCOPED` set is frozen at the R1a baseline. Adding to it is a
    reviewed change to this ADR, not a code change;
  - a table referencing a `PROTECTED` table by foreign key must be `PROTECTED` itself.
- **Many-to-many.** Protected models must not use implicit many-to-many tables. An implicit table
  has no `organization_id`, so the template policy cannot apply to it, and the meta-test rejects
  it. Relations between protected models use **explicit through models** that carry
  `organization_id`, composite same-organization foreign keys to both sides, and are themselves
  `PROTECTED`.
- **Views, materialized views and partitions.**
  - A view runs with its owner's rights and bypasses the caller's RLS unless it is created with
    `security_invoker = true` (PostgreSQL 15+). Any view over a protected table must set it; the
    catalog check verifies it.
  - Materialized views over protected tables are forbidden: they store rows without policies.
  - Partitioned protected tables need their own review: policies on the parent do not apply when
    a partition is queried directly. None are planned.
- **Functions.** The catalog check lists every `SECURITY DEFINER` function in the schema. The
  allowed list is empty in R1a; R4's optional claim function (§6) would be the first entry, added
  by review.

#### 11.2 Catalog checks

The checks live in a single module, `apps/core/db/row_level_security_checks.py`. It is used by the
`verify_row_level_security` command, by the meta-tests and by the deployment pre-flight. It reads
the catalogs only, works as the runtime role, and returns every problem found, not just the first.

**For every `PROTECTED` table:**

| Check | Catalog source | Required state |
|---|---|---|
| RLS enabled | `pg_class.relrowsecurity` | `true` |
| RLS forced | `pg_class.relforcerowsecurity` | `true` (otherwise the owner bypasses the policy) |
| Relation kind | `pg_class.relkind` | `r`, or `p` with a reviewed exception |
| Exactly one policy | `pg_policy` / `pg_policies` | exactly one policy, named `tenant_isolation`. A **second permissive policy is a failure**: permissive policies are combined with `OR`, so any additional policy can only widen access |
| Permissive | `pg_policy.polpermissive` | `true`. A **restrictive** policy alone denies everything, because restrictive policies only narrow permissive ones; extra restrictive policies need a reviewed exception |
| Command coverage | `pg_policy.polcmd` | `*` (`FOR ALL`): SELECT, INSERT, UPDATE and DELETE |
| Role scope | `pg_policy.polroles` | `{0}` (`PUBLIC`), so it applies to the runtime role, the owner and any future role |
| `USING` expression | `pg_get_expr(polqual, polrelid)` | equal to the canonical template expression |
| `WITH CHECK` expression | `pg_get_expr(polwithcheck, polrelid)` | present (not NULL) and equal to the canonical template expression |
| Tenant column | `pg_attribute` | `organization_id`, type `uuid`, `NOT NULL` |
| Index | `pg_index` | at least one valid index whose leading column is `organization_id` |
| Same-organization foreign keys | `pg_constraint` | every foreign key to another protected table is composite and includes `organization_id` |
| No `TRUNCATE` for the runtime role | `has_table_privilege` | `false`: `TRUNCATE` is **not subject to RLS** |
| No `TRIGGER` or `REFERENCES` for the runtime role | `has_table_privilege` | `false` |
| Owner | `pg_class.relowner` | the owner role, never the runtime role (an owner could disable FORCE) |

- **Canonical expressions.** PostgreSQL stores policy expressions as parsed trees, and
  `pg_get_expr()` deparses them in a normalised form that depends on the major version. The
  canonical strings are constants in the checks module. A test applies the migration operation to
  a scratch table, deparses its policy and asserts that the result equals the constants, so a
  PostgreSQL upgrade or a template change that alters the deparsed form fails loudly instead of
  silently weakening the comparison.

**Database-wide:**

| Check | Required state |
|---|---|
| Runtime role attributes (`pg_roles`) | `rolsuper`, `rolbypassrls`, `rolcreaterole` and `rolcreatedb` are all `false` (extends the existing `verify_runtime_privileges`) |
| Runtime role memberships (`pg_auth_members`) | not a member of the owner role or of any role with `BYPASSRLS`, which would allow `SET ROLE` |
| Schema privileges | the runtime role has no `CREATE` on `public`, so it cannot shadow the reader function or create objects |
| Reader function (`pg_proc`) | `aems_current_organization_id()` exists once; `prosecdef = false`, `provolatile = 's'`, `proconfig` pins `search_path=pg_catalog`, body equals the canonical text, owner is the owner role |
| Views (`pg_class.reloptions`) | every view over a protected table has `security_invoker=true`; no materialized view over a protected table |
| `SECURITY DEFINER` functions | only the reviewed allowlist (empty in R1a) |

#### 11.3 Enforcement tests

They run over real PostgreSQL connections opened with psycopg **as the runtime role**, like the
existing security suite (mandatory in CI through `AEMS_REQUIRE_RUNTIME_ROLE_TESTS=1`). The fixture
is the protected test model from `tests/fixtures_app` with two organizations, A and B, and a
protected child table with a composite foreign key.

| Scenario | Expected |
|---|---|
| No tenant context | SELECT returns 0 rows; INSERT fails `WITH CHECK`; UPDATE and DELETE affect 0 rows |
| Correct context (A) | SELECT returns exactly A's rows; INSERT, UPDATE and DELETE of A's rows succeed |
| Wrong context (B), targeting A's rows | SELECT 0 rows; UPDATE and DELETE affect 0 rows; INSERT with A's `organization_id` fails `WITH CHECK` |
| Cross-tenant SELECT, INSERT, UPDATE, DELETE, each through the ORM with `for_organization()` bypassed **and** through raw SQL | Database isolates in every case |
| Moving a row to another organization (UPDATE of `organization_id`) | Fails `WITH CHECK` |
| Composite foreign key across organizations | A child in A referencing a parent in B is rejected by the composite foreign key even though the referential-integrity check itself bypasses RLS |
| `UPSERT` / `ON CONFLICT` on another tenant's key | Cannot read or update the other row |
| Context after COMMIT, after ROLLBACK, after a rolled-back savepoint | Gone after COMMIT and ROLLBACK; savepoint semantics as in §2 |
| Persistent connection reuse | Sequential transactions for A then B, then none, on one connection: each sees only its own rows; the last sees nothing |
| Session-level `SET` attempt | The forbidden-pattern scan flags it in code; the test demonstrates why (the value survives the transaction) |
| Missing, disabled or misconfigured policy | See §11.4 |
| Owner role with FORCE | The owner sees no rows without context and only A's rows with context A |
| Owner role without FORCE (scratch copy) | Demonstrates the bypass FORCE prevents |
| Runtime role is not bypassing | `SET row_security = off` as the runtime role makes protected queries **raise** rather than return unfiltered rows |
| Malformed context value | The cast raises; nothing is returned |

#### 11.4 Broken-configuration demonstrations

Each check must be shown to fail. The tests apply one fault at a time to the fixture table, inside
a transaction opened as the owner role that is always rolled back. They assert that the catalog
checks report **that** fault, and that the matching enforcement test would see the leak or the
missing denial.

| Fault injected | Catalog check that must fail | Enforcement effect demonstrated |
|---|---|---|
| `ALTER TABLE … DISABLE ROW LEVEL SECURITY` | RLS enabled | Cross-tenant rows visible |
| `ALTER TABLE … NO FORCE ROW LEVEL SECURITY` | RLS forced | Owner sees every row |
| `DROP POLICY tenant_isolation` | exactly one policy | With RLS on and no policy: everything denied (fails closed, still reported) |
| Policy recreated `FOR SELECT` only | command coverage | No policy authorizes writes, so PostgreSQL denies them for every tenant, the current one included: INSERT raises, UPDATE and DELETE affect no row (fails closed, still reported)¹ |
| Policy without `WITH CHECK` (`USING` only) | `WITH CHECK` present | Reported even though PostgreSQL would reuse `USING` (the template must be explicit) |
| Extra permissive policy `USING (true)` | exactly one policy | Cross-tenant rows visible |
| Policy scoped `TO` another role | role scope | No policy applies to the runtime role or the owner, so both are denied by default (fails closed, still reported) |
| Altered expression (for example `organization_id IS NOT NULL`) | `USING` / `WITH CHECK` expression | Cross-tenant rows visible |
| `GRANT TRUNCATE` to the runtime role | no `TRUNCATE` | Runtime role can empty another tenant's rows |
| Implicit many-to-many table, or an unregistered table | inventory | — |
| View over the fixture table without `security_invoker` | views | Rows visible through the view |
| Reader function replaced (for example returning a constant) | reader function | — |

¹ Corrected on 2026-12-07 (review finding R1A-003). The cell previously said that cross-tenant
INSERT, UPDATE and DELETE succeed. That was factually wrong: once RLS is enabled, a command that
no policy covers is denied by default. The requirement is unchanged: a protected table has
exactly the canonical `FOR ALL` policy with both `USING` and `WITH CHECK` (§4), and the catalog
checks reject a `FOR SELECT`-only policy (command coverage and missing `WITH CHECK`).

Faults on **role attributes** (`BYPASSRLS`, `SUPERUSER`, role membership) need a role with
`CREATEROLE`, which the owner does not have. They are demonstrated in CI with the PostgreSQL
bootstrap superuser of the CI service container, reverted in a `finally` block, and additionally
unit-tested against captured catalog rows so they also run locally.

#### 11.5 Migrations

- **Order and dependencies.**
  1. R1a: `apps/core` migration creating `aems_current_organization_id()`.
  2. R2+: each product migration creates its table **and** applies `EnableTenantRowLevelSecurity`
     **in the same migration**, which depends on the function migration.
- **Atomicity.** PostgreSQL DDL is transactional and Django runs each migration in one
  transaction. A protected table is therefore never visible to another session without its
  policy. Migrations that create or alter protected tables must keep `atomic = True`.
  Non-atomic operations (for example `CREATE INDEX CONCURRENTLY`) go in their own migration and
  never touch policies.
- **Forward.** `EnableTenantRowLevelSecurity` runs `ENABLE`, `FORCE` and `CREATE POLICY` (the §4
  template).
- **Reverse.** It runs `DROP POLICY`, `NO FORCE` and `DISABLE`, in that order, before the
  table's own reverse operation. The function migration's reverse (`DROP FUNCTION`) is blocked by
  PostgreSQL while any policy depends on it (policies record dependencies on the functions they
  call). That makes the safe order mandatory: product migrations are reversed before the function.
- **Schema creation for tests.** The test database is built by running the migrations (no
  `--nomigrations`), so tests exercise exactly the production DDL, including the post-migrate
  runtime grants.
- **Seeding and data migrations.** These use the migration-only helper from §2, one organization
  at a time, because FORCE applies to the owner.
- **Failure recovery.**
  - A failed migration rolls back completely, table and policy together.
  - After every `migrate`, `verify_row_level_security` runs. If it fails, deployment stops before
    the application starts serving.
  - Corrections are made by a new migration, never by manual `ALTER` in production.
  - Reversal is tested forward → backward → forward in the migration test suite.

#### 11.6 Performance

- **Deterministic checks (blocking in CI):**
  - every protected table has a valid index leading with `organization_id` (§11.2);
  - the plan of a representative tenant query shows the policy's function call as a one-time
    **InitPlan** rather than a per-row filter;
  - the policy uses only operators the planner can push into index conditions (`uuid =` is
    leakproof).
- **Realistic fixture (blocking for plan shape, not for timing):**
  - fixture data across 50 organizations, with one large organization holding most rows (for
    example 200,000 rows in the fixture table and its child table), then `ANALYZE`;
  - the plans of representative queries (tenant list with ordering and pagination, lookup by
    primary key, a parent-child join) use an index on `organization_id` on this dataset;
  - CI does **not** require index scans on small fixtures, where a sequential scan is the
    correct plan.
- **Regression comparison (reported, not blocking):**
  - `EXPLAIN (ANALYZE, BUFFERS)` timings of the same queries with RLS against an application-only
    baseline (explicit `organization_id` filter, policy disabled on a scratch copy) are recorded
    in the CI job summary;
  - a ratio above an agreed threshold opens a review instead of failing the build, to avoid flaky
    CI.

## Security invariants and how they are verified

| Invariant | Mechanism (B) | Verification |
|---|---|---|
| The runtime role is not a superuser and has no `BYPASSRLS` | Existing roles | `verify_runtime_privileges` (existing) plus a runtime-role test |
| Tenant-owned product rows are unreadable and unwritable outside their organization's context | Template policy, `USING` and `WITH CHECK`, FORCE | Runtime-role proof tests (no context; other context; insert, update and move across tenants) |
| Missing context fails closed | `NULLIF(...)::uuid` makes the predicate NULL | Proof tests on fresh and reused connections |
| Context never leaks across requests, workers or pooled connections | Transaction-local `set_config` only; one dispatch-level boundary per request (§5.1); outermost-transaction helper; no session `SET` | Sequential transactions on one connection; request-finished assertion; a forbidden-pattern scan; persistent-connection test |
| A failed protected operation leaves no partial writes | Every raised exception and every returned status ≥ 400 rolls back (§5.1) | Boundary tests for 400, 403, 404, 409, 500 and commit failures |
| Responses are materialized with the context | Success responses rendered inside the transaction; streaming refused | Lazy-queryset rendering test; streaming refusal test |
| Reads and writes are both protected | `FOR ALL` with `USING` and `WITH CHECK` | Proof tests per command |
| Cross-tenant foreign keys are impossible | Composite `(organization_id, id)` foreign keys (RLS does not cover foreign-key checks) | Constraint tests on the fixture model |
| Django permission checks remain mandatory | `for_organization()` and `HasOrgPermission` unchanged | Existing isolation matrix extended to fixture endpoints |
| The organization comes from a verified membership | The context is set only after `resolve_active_membership()`, or from the processed row | Tests that a URL or body organization alone cannot set the context |
| Background jobs establish a verified context | Per-job `tenant_transaction(row.organization_id)` | Helper tests now; worker tests in R4 |
| Audit integrity and ownership protections remain | Audit and RBAC untouched | Existing suites unchanged and green |
| Platform administration has no unrestricted access to product data | No bypass role; platform endpoints never touch protected tables | Meta-test: protected models are absent from platform views; route review |
| The database enforces isolation independently of Django filtering | Policies | Tests that disable `for_organization()` filtering and show the database still isolates, through the ORM and through raw SQL |
| Every table is classified; none silently bypasses RLS | Database-enumerated inventory (§11.1) | Inventory meta-test; implicit many-to-many rejected |
| PostgreSQL enforces exactly the template | Catalog checks (§11.2) | `verify_row_level_security` in CI and pre-flight; each fault in §11.4 shown to fail |

**Guarantees under Option B, stated precisely:**

- **Protected tables (R2 onward: question bank, exams, students, scans, results):** isolation is
  enforced by PostgreSQL **and** by the application.
- **Phase 1 tables** (memberships, roles, invitations, outbox, audit): isolation is enforced by the
  application (fail-closed querysets, composite foreign keys, verified isolation suites), as
  today. RLS adds nothing there.

## Implementation plan (requires separate authorization to start)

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
  - `TenantTransactionViewMixin`, the dispatch-level boundary of §5.1, used only by views of
    protected models (no change to `OrganizationScopedViewMixin` behaviour for Phase 1 views).
- `apps/core/db/table_inventory.py` (§11.1) and `apps/core/db/row_level_security_checks.py`
  (§11.2).
- `apps/core/management/commands/verify_row_level_security.py`, a thin wrapper around the checks.
- **No product models. No change to Phase 1 models, tables, privileges or authentication.**

**Tests:**
- `tests/fixtures_app` (test settings only): a protected fixture model with composite foreign keys
  and fixture endpoints.
- `tests/security/test_row_level_security.py`: the enforcement tests of §11.3, as the runtime
  role and the owner role.
- `tests/security/test_row_level_security_verification.py`: the catalog checks of §11.2 and every
  broken-configuration demonstration of §11.4.
- `tests/security/test_tenant_transaction_boundary.py` (fixture endpoints, `transaction=True`):
  - successful request: the write is committed and the context is gone afterwards;
  - handled 400 (validation), 401 (no token), 403 (role and object permission) and 404
    (membership and object): 401, role 403 and membership 404 open no transaction and keep the
    committed `tenant.access_denied` audit; the others roll back their writes;
  - a handler that **returns** a 4xx response rolls back;
  - unexpected exception: rolled back, 500 Problem Details, connection back in autocommit;
  - commit failure (deferred constraint): rolled back, error response, no success body sent;
  - nested successful `atomic()` blocks commit with the outer transaction;
  - savepoint rollback reverts only the inner writes and keeps the context;
  - nested `tenant_transaction()` for another organization raises `TenantContextConflict`;
  - a durable security event inside the block raises; recorded after the block, it persists
    even when the operation rolls back;
  - rendering: a response whose `data` holds a lazy queryset is rendered inside the
    transaction with the right rows;
  - `StreamingHttpResponse` and `FileResponse` from a protected view are refused and rolled back;
  - persistent connection reuse: requests for A, then B, then an unauthenticated request, on one
    connection with `CONN_MAX_AGE` set, each see only their own context;
  - after every request the connection is not in a transaction and the setting is NULL or empty;
  - Phase 1 views: their existing transaction tests are unchanged and still pass.
- Meta-tests: the inventory (§11.1); protected models must be protected in the database; views of
  protected models must use `TenantTransactionViewMixin`, and no other view may.
- A forbidden-pattern scan for session-level settings of `app.current_organization_id`.
- Performance checks of §11.6 (plan shape blocking; timing comparison reported).

**CI:**
- `make check` gains `verify_row_level_security` after migrate.
- Runtime-role tests are already mandatory in CI.
- All CI checks stay green.

**Rollback:**
- Every migration is reversible: drop policies, disable RLS, drop the function.
- R1a adds no product data, and Phase 1 behaviour is untouched, so reverting the PR fully restores
  today's state.

**Documentation:** ADR-0022 accepted; SECURITY.md (RLS row in known limitations); README;
redesign security document §2.

## Implementation acceptance criteria (R1a)

1. The reader function and the migration operation exist, and the forward, reverse and
   re-forward migrations are tested (§11.5).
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
7. Every table in the database is classified in the inventory. The catalog checks and
   `verify_row_level_security` report every fault listed in §11.4, each demonstrated by a test.
8. Performance: indexes and InitPlan verified; on the realistic fixture the representative plans
   use the `organization_id` index; the timing comparison is reported (§11.6).
9. The request boundary of §5.1 passes every boundary test listed in the implementation plan,
   including rollback of every error status, rendering inside the transaction and streaming
   refusal.
10. Every Phase 1 test, all security suites and all CI checks pass unchanged. No Phase 1 view's
    transaction behaviour changes.
11. No new runtime dependency, role, privilege change or product table.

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
  - Views of protected models run inside one transaction, and every error status rolls back.
  - Durable security events and `on_commit()` callbacks of protected operations run outside the
    tenant context (§5.1, point 8).
  - Protected views cannot stream responses until R3 defines a database-free download pattern.
  - Raw SQL and SQL injection remain out of RLS's reach.
  - The owner can still disable FORCE.
- **Decisions approved by the owner on acceptance (2026-12-04):**
  1. Option B, with the Option C re-evaluation trigger.
  2. The setting name `app.current_organization_id` and the reader function.
  3. The outermost-transaction rule and the nesting behaviour.
  4. The opt-in, dispatch-level request boundary of §5.1, including rollback of every error
     status from a protected handler and refusal of streaming responses.
  5. FORCE RLS on every protected table, with no `BYPASSRLS` role in R1a.
  6. The model flag plus the Phase 1 allowlist meta-test.
  7. The worker claim strategy deferred to R4: per-organization iteration as the baseline, with
     the optional narrow `SECURITY DEFINER` function only if measured need arises.
  8. The verification strategy of §11: database-enumerated inventory, catalog checks, enforcement
     tests, broken-configuration demonstrations, and the blocking or reported performance checks.
  9. The implementation plan and acceptance criteria above.

## Implementation notes (R1a, 2026-12-06)

Recorded with the R1a backend implementation. They describe how the accepted decisions were
implemented and do not change any of them. The implementation awaits independent security review
before merge authorization.

**Where things are:**

| Item | Location |
|---|---|
| Reader function (§2) | `apps/core/migrations/0001_tenant_context_function.py`; text identical to §2 |
| Tenant context (§2) | `apps/core/tenant_context.py`: `tenant_transaction()`, `current_tenant()`, `TenantContextConflict`, `TenantContextNotOutermostError`, `migration_tenant_context()`, the request-finished check |
| Policy template and operation (§4, §11.5) | `apps/core/db/row_level_security.py`: `EnableTenantRowLevelSecurity`, canonical constants |
| Model flag and frozen Phase 1 list (§5) | `apps/organizations/tenancy.py`: `TenantScopedModel.row_level_security`, `PHASE1_APPLICATION_SCOPED_MODELS` |
| Request boundary (§5.1) | `apps/organizations/scoping.py`: `TenantTransactionViewMixin`, `StreamingResponseRefused`, `ErrorResponseQueryRefused` |
| Inventory (§11.1) | `apps/core/db/table_inventory.py` |
| Catalog checks (§11.2) | `apps/core/db/row_level_security_checks.py`; `manage.py verify_row_level_security`; `make verify-row-level-security` |
| Fixtures | `tests/fixtures_app`: `ProtectedParent`, `ProtectedChild` (migration `0003_protected_fixtures`), protected endpoints, inventory extension |
| Tests | `tests/security/test_row_level_security.py`, `…_verification.py`, `…_migrations.py`, `…_performance.py`, `…_routes.py`, `test_tenant_transaction_boundary.py` |

**Implementation details within the accepted design:**

1. **Composite foreign keys.** The catalog check requires *every* foreign key from a protected
   table to another protected table to be composite and to include `organization_id`. The
   template therefore declares such Django foreign keys with `db_constraint=False` and adds the
   composite key with `RunSQL` (`DEFERRABLE INITIALLY DEFERRED`), so the composite key is the only
   database constraint.
2. **Model flag in migrations.** Historical models in migrations do not carry class attributes,
   so `EnableTenantRowLevelSecurity` cannot read `row_level_security`. The flag is enforced by the
   meta-test and the catalog checks (flag ⇔ `PROTECTED` in the inventory). The operation validates
   everything else it can: PostgreSQL, atomic migration, a non-null `organization` foreign key to
   `organizations.Organization`, no implicit many-to-many, an existing ordinary table with
   `organization_id uuid NOT NULL`, no existing policy, and the reader function. Unmanaged and
   proxy models are skipped, like every Django schema operation.
3. **Owner role.** No setting names the owner role, so the checks take the owner of
   `django_migrations` (the role that runs migrations) as the owner role.
4. **Phase 1 tables.** The frozen set contains `organizations_membership`,
   `organizations_invitation`, `organizations_invitationrole`, `organizations_invitationemail`
   (the invitation outbox, which has no `organization_id`), `rbac_role`, `rbac_role_permissions`
   (the implicit many-to-many of role permissions) and `rbac_membershiprole`. `audit_auditlog` is
   `EXEMPT` (ADR-0016). Everything else in the R1a database is `GLOBAL`.
5. **Test-only relations.** The fixture tables exist only in the test database. They are
   registered through `ROW_LEVEL_SECURITY_INVENTORY_EXTENSIONS` (test settings only). An extension
   cannot reclassify a registered relation or add a Phase 1 table. The existing test-only
   `TenantNote` (ADR-0015 matrix) is `EXEMPT` with a reason.
6. **Request-finished check (§5.1 point 9)** is connected when `TENANT_CONTEXT_REQUEST_CHECK` is
   true (test settings) or, by default, when `DEBUG` is true. It asserts after every request that
   no tenant transaction is open and that the setting is NULL or empty.
7. **Mixin configuration.** `TenantTransactionViewMixin` extends `OrganizationScopedViewMixin`
   and raises `ImproperlyConfigured` at class definition if its `tenant_model` is not protected. A
   route meta-test checks both directions over the production and test URLconfs. No production
   route uses it in R1a.
8. **Commit failures** raise from the end of the block and are converted by the existing Problem
   Details handler into a 500 response; the rendered success body is discarded.
9. **Role-attribute faults (§11.4)** run in CI with the service container's bootstrap superuser
   (`AEMS_SUPERUSER_DATABASE_URL`, mandatory there through `AEMS_REQUIRE_SUPERUSER_TESTS`) and are
   reverted in `finally`. Captured-catalog tests cover the same rules everywhere.
10. **Deployment pre-flight.** The repository has no deployment pipeline. CI runs
    `verify_row_level_security` after `migrate` in the test job and inside the production Docker
    image; operators run it after every `migrate`, with the runtime `DATABASE_URL`, before
    serving traffic (`SECURITY.md`).

**Observations for the record (no design change):**

- **§11.4, "Policy recreated `FOR SELECT` only".** PostgreSQL denies any command that no policy
  covers once RLS is enabled, so writes **fail closed**. The table cell was corrected on
  2026-12-07 (R1A-003, factual correction; see the review corrections below).
- **Views under FORCE.** A view without `security_invoker` runs with its owner's rights. Because
  the owner is bound by FORCE and the policy applies `TO PUBLIC`, such a view is still filtered by
  the caller's tenant context today. It would leak if its owner bypassed RLS (a superuser, or an
  owner without FORCE). The catalog check rejects such views regardless, as specified.
- **Performance (§11.6)**, measured locally on PostgreSQL 16 with 50 organizations and 200,000
  rows per fixture table:
  - every representative query evaluates the reader function once, as an InitPlan;
  - a typical tenant's list query and parent-child join use the `organization_id` index;
  - primary-key lookups use the `(id, organization_id)` unique index.
  Timings (best of three, reported only): list 0.24 ms with RLS against 0.21 ms
  application-only; primary key 0.03 ms against 0.01 ms; parent-child join 4.8 ms against 0.6 ms
  for a small tenant. For the large tenant: list 31 ms against 21 ms; join 30 ms against 73 ms.
  CI records the same table in its job summary. No threshold is enforced, as decided. These
  first figures compared unlike query shapes; R1A-006 below explains them.

### Review corrections (R1a, 2026-12-07)

Findings of the independent security review of the R1a implementation. None changes an accepted
decision; R1A-003 is a factual correction of §11.4.

- **R1A-003, §11.4 `FOR SELECT`-only policy.** The table cell is corrected (footnote there).
  Proven on PostgreSQL 16.15 with a scratch table and in
  `test_select_only_policy_is_reported_and_writes_fail_closed`: with the fault and tenant context
  A, reads return only A's rows, INSERT for A and for B raise `new row violates row-level security
  policy`, and UPDATE and DELETE of A's rows, B's rows or all rows affect no row. The catalog
  checks still reject the policy (command coverage and missing `WITH CHECK`).
- **R1A-004, `filelock`.** The lock moved from 4.2.12 (30 advisories, all fixed in 4.3.0) to
  **4.3.0**, the first fixed release and the newest patch release at least 14 days old (released
  2026-11-22), so no dependency-age exception is needed. An earlier commit of this pull request had
  locked 4.3.3 (released 2026-12-04); it is superseded. `filelock` is a development-only
  transitive dependency (pre-commit through virtualenv and python-discovery; pip-audit's cache).
  Its PyPI files carry Trusted Publishing provenance from `tox-dev/filelock`, and it satisfies every
  dependent's constraint. `pyproject.toml` is unchanged.
- **R1A-005, lazy error responses (§5.1 point 6).** Error responses are rendered after the block,
  without tenant context, as specified. A handler that put lazy data (a queryset, or a generator
  that queries) into an error body would have run that query after the rollback; RLS returned no
  rows, so the body silently claimed an empty result. The mixin now renders error responses itself,
  still after the block, with a database execute-wrapper that refuses every query on every
  connection (`ErrorResponseQueryRefused`). The SQL never runs; the client receives the generic
  500 Problem Details response and the cause is logged server-side. Materialized error bodies,
  including generators that do not query, render unchanged. The transaction boundary, rollback
  rules and Phase 1 views are unchanged.
- **R1A-006, small-tenant join.** Reproduced on PostgreSQL 16.15 (50 organizations; 200,000 rows
  per fixture table, one tenant with 151,000 and 49 with 1,000; default configuration with
  `work_mem` 4 MB and `jit` on) over 40 interleaved repetitions per variant, with no-RLS
  variants run as the bootstrap superuser so they could be interleaved. Medians (p10 to p90):

  | Parent-child join | Small tenant | Large tenant |
  |---|---:|---:|
  | RLS only (benchmark query, no `organization_id` predicate) | 3.51 ms (3.28–4.43) | 30.2 ms |
  | No RLS, `organization_id = (SELECT $1)` on both tables | 3.44 ms (3.24–4.43) | 30.8 ms |
  | RLS + application filter (production shape) | 0.69 ms (0.66–0.78) | 85.0 ms |
  | No RLS, literal filter (previous baseline) | 0.57 ms (0.53–0.64) | 82.3 ms |
  | No RLS, literal filter on both tables | 0.55 ms (0.52–0.61) | 81.5 ms |

  - **Cause: the plan-time row estimate, not RLS.** The policy compares `organization_id` with an
    InitPlan parameter, unknown when the plan is made, so the planner estimates 4,000 rows per
    tenant (rows divided by distinct organizations) instead of using the tenant's statistics.
    For the small tenant (1,000 rows) that estimate selects a parallel Gather Merge, whose worker
    start-up accounts for most of the 3.5 ms, and a nested loop with 51 index probes (227
    buffers). A literal value selects a hash join without workers (31 buffers). A query without
    RLS but with `(SELECT $1)` reproduces the same plan and time exactly.
  - **Policy evaluation is not involved.** In every plan the reader function is an InitPlan
    evaluated once (`loops=1`); index conditions use `organization_id = $0`.
  - **Production queries carry the literal.** `for_organization()` stays mandatory, so ORM queries
    include `organization_id = <value>`, and PostgreSQL combines it with the policy into a one-time
    filter. That shape plans like the baseline: +0.12 ms on the small join.
  - **Remaining RLS cost.** The one-time filter is a `Result` node through which every scanned
    row passes: about 40 ns per row. It is visible only when a query scans a large tenant without
    a selective index, for example the large tenant's ordered list: 30.3 ms against 24.2 ms (the
    same plan and buffers otherwise).
  - **Large-tenant join.** The generic estimate happens to favour a nested loop that stops at
    `LIMIT 50` (30 ms), whereas the literal plan hash-joins the whole tenant (82 ms). This is
    planner behaviour on this fixture, not an RLS effect.
  - **Outcome.** No material RLS regression. Nothing was changed in the policy, indexes or
    configuration. The CI report now shows the production shape (*RLS + application filter*) next
    to *RLS only* and the baseline. Product tables in R2 should index their ordered list queries
    with keys leading with `organization_id`; that is a per-query design decision for R2 and is
    not part of R1a.

### Review corrections (R1a, 2026-12-08)

Findings R1A-007 to R1A-012 of the second security review. None changes an accepted decision:
R1A-007 and R1A-008 enforce §5.1 points 7 and 8 (text added there), and the others extend the
§11.2 role checks.

- **R1A-007, false success after rollback.** Reproduced: a handler that wrote a row, caught the
  `IntegrityError` of a second insert and returned 201 sent `201 {"ok": true}` with nothing
  stored. Fixed as described in §5.1 point 7. Tests (real PostgreSQL, through the request stack):
  swallowed `IntegrityError`, swallowed raw-cursor error (only the server transaction status shows
  it) and `set_rollback(True)` followed by 200 each give a 500 Problem Details response and roll
  back the earlier valid write; the rollback flag is never cleared; a later request on the same
  persistent connection is isolated; no tenant context remains. Returned 400/404/409/500 keep their
  status and roll back, deferred-constraint failures at commit give a 500, and successes commit
  (existing tests, unchanged). Removing the check makes these tests fail.
- **R1A-008, `on_commit()` false failure.** Reproduced: a callback that raised after COMMIT gave
  a 500 although the row was committed (`test_isolated_reproduction_...` keeps this as a test).
  The only callback registered in the code base, `security_events.emit_after_commit()`, now uses
  `robust=True`; `emit()` already caught sink errors, so its behaviour is unchanged. Contract and
  enforcement are in §5.1 point 8. A test pins the Django 5.2 commit-hook tuple
  `(savepoint ids, callable, robust)` that the refusal reads.
- **R1A-009, owner role.** The owner role (owner of `django_migrations`, which must also own the
  protected tables and the reader function, as already checked) must exist and have no
  `SUPERUSER`, `BYPASSRLS`, `CREATEROLE` or `REPLICATION`, and no membership in a superuser,
  bypass, replication or privileged predefined role; missing information fails closed. FORCE binds
  the owner only while this holds. `CREATEDB` stays allowed: the documented role setup grants it so
  the test runner can create its database. Fault tests assign each attribute and membership with
  the bootstrap superuser and restore the role in `finally`. Production role grants and ownership
  are unchanged.
- **R1A-010, runtime-role privileges.** Added: `REPLICATION`, and membership in any role with
  `REPLICATION` or in `pg_read_server_files`, `pg_write_server_files`,
  `pg_execute_server_program`, `pg_read_all_data`, `pg_write_all_data` or
  `pg_create_subscription`, next to the existing owner, superuser and `BYPASSRLS` memberships.
  Role attributes are never inherited, so they are checked on the role itself; memberships are
  checked transitively (`pg_has_role(..., 'MEMBER')`), and the report says whether the role
  inherits the privileges (`USAGE`) or can activate them with `SET ROLE` (`SET`, PostgreSQL 16;
  before 16 every member can). Every such membership is refused, even one with neither INHERIT
  nor SET. The existing SUPERUSER, BYPASSRLS, CREATEROLE, CREATEDB, TRUNCATE/TRIGGER/REFERENCES
  and schema-CREATE checks are unchanged.
- **R1A-011, connection identity.** The command now requires the connection it reads the catalog
  on to be the runtime role: `session_user` and `current_user` must both equal
  `DJANGO_DB_RUNTIME_ROLE`. A superuser session that `SET ROLE`s to the runtime role, or the owner's
  connection, fails. Owner and runtime connections stay separate (`DATABASE_OWNER_URL` for
  migrations, `DATABASE_URL` for the application); no credentials are hard-coded. CI already runs
  the command on the runtime connection (tests job and Docker job). Deployment pre-flight: run
  migrations with the owner URL, then `manage.py verify_row_level_security` with exactly the
  runtime `DATABASE_URL` the application will use.
- **R1A-012, schema and database privileges.** Assessed on the documented role setup
  (`docker/postgres/init/01-create-app-role.sh`, PostgreSQL 16.15):
  - the only application schema is `public`, owned by the owner role; the runtime role has `USAGE`
    only and no `CREATE` on the database (database ACL `aems_app=c`);
  - no `SECURITY DEFINER` function exists in any non-system schema, and no view exists outside
    `public`; the only extension is `plpgsql`;
  - no role other than the bootstrap superuser has `SUPERUSER`, `BYPASSRLS` or `REPLICATION`, and
    neither application role belongs to a privileged predefined role;
  - `search_path`: the reader function pins `search_path=pg_catalog`, and policies reference it by
    OID, so objects on another schema cannot replace it; the runtime role cannot create schemas or
    objects to shadow anything.
  No exploitable path was found. The checks are extended so the assumptions are enforced: `CREATE`
  on the database and on every non-system schema, `SECURITY DEFINER` functions in every
  non-system schema, and views outside `public` that read from `public`. `TEMPORARY` is not
  checked: databases grant it to `PUBLIC` by default (Django's test database keeps it), and
  temporary tables are visible only to the session that creates them and are not exempt from
  row-level security. No database privilege was changed.
- **Deferred findings (no R1a invariant is violated; each fails closed or cannot occur yet):**
  - *Inventory freeze.* The Phase 1 allowlist is a frozen set and settings extensions cannot add
    to it; tables with another tenant column name (for example `org_id`) are not recognised as
    tenant tables. Risk: a future table could bypass classification by naming. Mitigation today:
    review, and the model flag check. Proposed for R2: pin the allowlist by hash and recognise
    foreign keys to `organizations_organization` regardless of column name.
  - *Migration context nesting.* A nested `migration_tenant_context()` clears the setting to `''`
    on exit; the outer block then sees no tenant (fails closed, no cross-tenant access).
  - *Request-finished open-transaction detection* runs in debug and test builds only; production
    relies on the transaction-local setting, which cannot outlive the transaction.
  - *Protected-table cascades.* `ON DELETE CASCADE` between protected tables runs as the table
    owner without row-level security on the cascaded rows; composite same-organization keys keep
    them in one organization. Only relevant once R2 adds product tables.
