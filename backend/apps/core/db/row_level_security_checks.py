"""Catalog verification of PostgreSQL row-level security (ADR-0022 §11.1, §11.2).

A model flag proves nothing on its own: these checks read what PostgreSQL will actually enforce.
They are used by ``manage.py verify_row_level_security`` (CI and deployment pre-flight) and by the
test suite. They only read the catalogs, work as the runtime role, and return **every** problem
found (an empty list means compliant).

Two steps keep the rules testable without a database:

1. :func:`collect_catalog` reads a :class:`CatalogSnapshot` from the connected database;
2. :func:`evaluate` applies the rules to a snapshot and the inventory. Tests feed it captured or
   altered snapshots for faults that cannot be injected without a superuser (role attributes).

Checks:

- **Inventory** (§11.1): every relation of ``public`` is registered and vice versa; tables with an
  ``organization_id`` column are ``PROTECTED``, frozen Phase 1, or ``EXEMPT`` with a reason; a table
  referencing a protected table is protected; protected tables are ordinary, non-partition
  tables; views over protected tables use ``security_invoker``; materialized views over them are
  forbidden; model flags match the inventory and no tenant model silently skips RLS.
- **Each protected table** (§11.2): RLS enabled and forced; exactly one policy, the canonical
  permissive ``tenant_isolation`` ``FOR ALL TO PUBLIC`` with canonical ``USING`` and ``WITH
  CHECK``; ``organization_id uuid NOT NULL`` with a valid index leading with it; composite
  same-organization foreign keys to protected tables; no ``TRUNCATE``, ``TRIGGER`` or
  ``REFERENCES`` for the runtime role; owned by the owner role.
- **Runtime role**: not a superuser and no ``BYPASSRLS``, ``CREATEROLE``, ``CREATEDB`` or
  ``REPLICATION``; no membership, inherited or activatable with ``SET ROLE``, in the owner role,
  in any superuser, bypass or replication role, or in a privileged predefined role
  (:data:`PRIVILEGED_PREDEFINED_ROLES`); no ``CREATE`` on the database (new schemas) and no
  ``CREATE`` on any application schema.
- **Owner role** (it owns the protected tables, and ``FORCE`` binds it only while it cannot bypass
  row-level security): it exists, is not a superuser, has no ``BYPASSRLS``, ``CREATEROLE`` or
  ``REPLICATION`` and no membership in a superuser, bypass, replication or privileged predefined
  role. ``CREATEDB`` is allowed (the test runner creates its database).
- **Connection identity** (``require_runtime_connection``, used by the command): the connection
  the checks ran on must be the runtime role itself (``session_user`` and ``current_user``), so
  the verifier cannot pass while the application connects as a more privileged role.
- **Database-wide**: the reader function is the canonical one; ``SECURITY DEFINER`` functions in
  every non-system schema are limited to the reviewed allowlist (empty); no view or materialized
  view outside ``public`` reads from ``public``.

The owner role is the owner of ``django_migrations`` (the role that runs migrations).
"""

from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from typing import Any

from django.apps import apps as django_apps
from django.conf import settings
from django.db import connections

from .row_level_security import (
    CANONICAL_POLICY_EXPRESSION,
    MODEL_FLAG,
    POLICY_NAME,
    READER_FUNCTION,
    READER_FUNCTION_BODY,
    READER_FUNCTION_CONFIG,
    TENANT_COLUMN,
)
from .table_inventory import (
    PHASE1_APPLICATION_SCOPED_TABLES,
    SECURITY_DEFINER_ALLOWLIST,
    Classification,
    TableClass,
    exempt_tenant_models,
    registered_relations,
)

SCHEMA = "public"
RELATION_KINDS = ("r", "p", "v", "m", "f")
FORBIDDEN_RUNTIME_PRIVILEGES = ("TRUNCATE", "TRIGGER", "REFERENCES")
_TRUE_OPTIONS = frozenset({"true", "on", "yes", "1"})
# Predefined roles whose privileges override table grants or reach the server (files, programs,
# logical replication). None of them is needed by the application or its migrations.
PRIVILEGED_PREDEFINED_ROLES = (
    "pg_create_subscription",
    "pg_execute_server_program",
    "pg_read_all_data",
    "pg_read_server_files",
    "pg_write_all_data",
    "pg_write_server_files",
)
# Schemas that are not application schemas (``pg_temp_N``/``pg_toast_temp_N`` match by prefix).


# Application schemas, written into each query literally: every schema except the system ones
# (pg_temp_N and pg_toast_temp_N are per-session temporary schemas).
_SYSTEM_SCHEMAS_REGEX = (
    "^(pg_catalog|information_schema|pg_toast|pg_temp_[0-9]+|pg_toast_temp_[0-9]+)$"
)


@dataclass(frozen=True)
class Relation:
    name: str
    kind: str
    rls_enabled: bool
    rls_forced: bool
    owner: str
    is_partition: bool
    options: tuple[str, ...] = ()

    @property
    def security_invoker(self) -> bool:
        for option in self.options:
            key, _, value = option.partition("=")
            if key.strip().lower() == "security_invoker":
                return value.strip().lower() in _TRUE_OPTIONS
        return False


@dataclass(frozen=True)
class Column:
    type: str
    not_null: bool


@dataclass(frozen=True)
class Policy:
    name: str
    permissive: bool
    command: str
    roles: tuple[int, ...]
    using: str | None
    with_check: str | None


@dataclass(frozen=True)
class ForeignKey:
    name: str
    table: str
    target: str
    columns: tuple[str, ...]
    target_columns: tuple[str, ...]


@dataclass(frozen=True)
class Index:
    name: str
    leading_column: str | None
    valid: bool
    partial: bool


@dataclass(frozen=True)
class Membership:
    """A role another role belongs to (directly or through other roles)."""

    role: str
    reason: str
    inherits: bool  # its privileges apply without SET ROLE (pg_has_role USAGE)
    can_set: bool  # SET ROLE to it is allowed (pg_has_role SET; any membership before PG 16)

    @property
    def access(self) -> str:
        if self.inherits and self.can_set:
            return "inherits its privileges and can SET ROLE to it"
        if self.inherits:
            return "inherits its privileges"
        if self.can_set:
            return "can SET ROLE to it"
        return "membership without INHERIT or SET, still refused"


@dataclass(frozen=True)
class RoleInfo:
    name: str
    superuser: bool
    bypass_rls: bool
    create_role: bool
    create_db: bool
    memberships: tuple[Membership, ...] = ()
    creatable_schemas: tuple[str, ...] = ()
    replication: bool = False
    can_create_in_database: bool = False


@dataclass(frozen=True)
class FunctionInfo:
    schema: str
    arguments: int
    returns: str
    security_definer: bool
    volatility: str
    parallel: str
    config: tuple[str, ...]
    body: str
    owner: str
    language: str


@dataclass
class CatalogSnapshot:
    relations: dict[str, Relation] = field(default_factory=dict)
    tenant_columns: dict[str, Column] = field(default_factory=dict)
    policies: dict[str, list[Policy]] = field(default_factory=dict)
    foreign_keys: list[ForeignKey] = field(default_factory=list)
    indexes: dict[str, list[Index]] = field(default_factory=dict)
    # view or materialized view -> relations of ``public`` its rewrite rules reference directly
    view_dependencies: dict[str, set[str]] = field(default_factory=dict)
    # table -> forbidden privileges the runtime role holds on it
    runtime_privileges: dict[str, set[str]] = field(default_factory=dict)
    runtime_role_name: str | None = None
    runtime_role: RoleInfo | None = None
    owner_role: str | None = None
    owner_role_info: RoleInfo | None = None
    # the identity of the connection the catalog was read on
    session_user: str | None = None
    current_user: str | None = None
    reader_functions: list[FunctionInfo] = field(default_factory=list)
    security_definer_functions: list[str] = field(default_factory=list)
    # views/materialized views outside ``public`` that read from ``public``
    foreign_schema_views: list[str] = field(default_factory=list)


# ---------------------------------------------------------------------- collection
def configured_runtime_role() -> str | None:
    role = getattr(settings, "DATABASE_RUNTIME_ROLE", None)
    return role or None


def collect_catalog(using: str = "default", runtime_role: str | None = None) -> CatalogSnapshot:
    """Read everything the rules need from the catalogs of a Django database connection."""
    with connections[using].cursor() as cursor:
        return collect_catalog_from(cursor, runtime_role)


def collect_catalog_from(cursor: Any, runtime_role: str | None = None) -> CatalogSnapshot:
    """Read the catalogs through any DB-API cursor (read-only; works as the runtime role).

    ``runtime_role`` defaults to ``settings.DATABASE_RUNTIME_ROLE``.
    """
    role = runtime_role if runtime_role is not None else configured_runtime_role()
    snapshot = CatalogSnapshot(runtime_role_name=role)
    _collect_relations(cursor, snapshot)
    _collect_policies_and_keys(cursor, snapshot)
    _collect_views(cursor, snapshot)
    _collect_functions(cursor, snapshot)
    cursor.execute(
        "SELECT pg_get_userbyid(c.relowner) FROM pg_class c "
        "JOIN pg_namespace n ON n.oid = c.relnamespace "
        "WHERE n.nspname = %s AND c.relname = 'django_migrations'",
        [SCHEMA],
    )
    row = cursor.fetchone()
    snapshot.owner_role = row[0] if row else None
    cursor.execute("SELECT session_user, current_user")
    snapshot.session_user, snapshot.current_user = cursor.fetchone()
    if snapshot.owner_role is not None:
        snapshot.owner_role_info = _collect_role(cursor, snapshot.owner_role, owner=None)
    if role is not None:
        _collect_runtime_role(cursor, snapshot, role)
    return snapshot


def _collect_relations(cursor: Any, snapshot: CatalogSnapshot) -> None:
    cursor.execute(
        "SELECT c.relname, c.relkind, c.relrowsecurity, c.relforcerowsecurity, "
        "pg_get_userbyid(c.relowner), c.relispartition, coalesce(c.reloptions, '{}') "
        "FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
        "WHERE n.nspname = %s AND c.relkind = ANY(%s)",
        [SCHEMA, list(RELATION_KINDS)],
    )
    for name, kind, enabled, forced, owner, partition, options in cursor.fetchall():
        snapshot.relations[name] = Relation(
            name, kind, enabled, forced, owner, partition, tuple(options)
        )
    cursor.execute(
        "SELECT c.relname, format_type(a.atttypid, a.atttypmod), a.attnotnull "
        "FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid "
        "JOIN pg_namespace n ON n.oid = c.relnamespace "
        "WHERE n.nspname = %s AND c.relkind = ANY(%s) AND a.attname = %s "
        "AND NOT a.attisdropped AND a.attnum > 0",
        [SCHEMA, list(RELATION_KINDS), TENANT_COLUMN],
    )
    for name, type_, not_null in cursor.fetchall():
        snapshot.tenant_columns[name] = Column(type_, not_null)
    cursor.execute(
        "SELECT t.relname, ic.relname, a.attname, i.indisvalid, i.indpred IS NOT NULL "
        "FROM pg_index i JOIN pg_class t ON t.oid = i.indrelid "
        "JOIN pg_class ic ON ic.oid = i.indexrelid "
        "JOIN pg_namespace n ON n.oid = t.relnamespace "
        "LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0] "
        "WHERE n.nspname = %s",
        [SCHEMA],
    )
    for table, index, leading, valid, partial in cursor.fetchall():
        snapshot.indexes.setdefault(table, []).append(Index(index, leading, valid, partial))


def _collect_policies_and_keys(cursor: Any, snapshot: CatalogSnapshot) -> None:
    cursor.execute(
        "SELECT c.relname, p.polname, p.polpermissive, p.polcmd, p.polroles::oid[], "
        "pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid) "
        "FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid "
        "JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = %s",
        [SCHEMA],
    )
    for table, name, permissive, command, roles, using, check in cursor.fetchall():
        snapshot.policies.setdefault(table, []).append(
            Policy(name, permissive, command, tuple(int(r) for r in roles), using, check)
        )
    cursor.execute(
        "SELECT con.conname, cl.relname, ref.relname, "
        "ARRAY(SELECT a.attname::text FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord) "
        "      JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum "
        "      ORDER BY k.ord), "
        "ARRAY(SELECT a.attname::text FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord) "
        "      JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum "
        "      ORDER BY k.ord) "
        "FROM pg_constraint con JOIN pg_class cl ON cl.oid = con.conrelid "
        "JOIN pg_namespace n ON n.oid = cl.relnamespace "
        "JOIN pg_class ref ON ref.oid = con.confrelid "
        "WHERE con.contype = 'f' AND n.nspname = %s",
        [SCHEMA],
    )
    for name, table, target, columns, target_columns in cursor.fetchall():
        snapshot.foreign_keys.append(
            ForeignKey(name, table, target, tuple(columns), tuple(target_columns))
        )


def _collect_views(cursor: Any, snapshot: CatalogSnapshot) -> None:
    cursor.execute(
        "SELECT DISTINCT v.relname, ref.relname FROM pg_class v "
        "JOIN pg_namespace vn ON vn.oid = v.relnamespace "
        "JOIN pg_rewrite r ON r.ev_class = v.oid "
        "JOIN pg_depend d ON d.classid = 'pg_rewrite'::regclass AND d.objid = r.oid "
        "  AND d.refclassid = 'pg_class'::regclass "
        "JOIN pg_class ref ON ref.oid = d.refobjid "
        "JOIN pg_namespace rn ON rn.oid = ref.relnamespace "
        "WHERE vn.nspname = %s AND v.relkind IN ('v', 'm') AND ref.oid <> v.oid "
        "AND rn.nspname = %s",
        [SCHEMA, SCHEMA],
    )
    for view, referenced in cursor.fetchall():
        snapshot.view_dependencies.setdefault(view, set()).add(referenced)
    cursor.execute(
        "SELECT DISTINCT format('%%I.%%I', vn.nspname, v.relname) FROM pg_class v "
        "JOIN pg_namespace vn ON vn.oid = v.relnamespace "
        "JOIN pg_rewrite r ON r.ev_class = v.oid "
        "JOIN pg_depend d ON d.classid = 'pg_rewrite'::regclass AND d.objid = r.oid "
        "  AND d.refclassid = 'pg_class'::regclass "
        "JOIN pg_class ref ON ref.oid = d.refobjid "
        "JOIN pg_namespace rn ON rn.oid = ref.relnamespace "
        "WHERE vn.nspname <> %s AND vn.nspname !~ %s "
        "AND v.relkind IN ('v', 'm') AND rn.nspname = %s ORDER BY 1",
        [SCHEMA, _SYSTEM_SCHEMAS_REGEX, SCHEMA],
    )
    snapshot.foreign_schema_views = [row[0] for row in cursor.fetchall()]


def _collect_functions(cursor: Any, snapshot: CatalogSnapshot) -> None:
    cursor.execute(
        "SELECT n.nspname, p.pronargs, format_type(p.prorettype, NULL), p.prosecdef, "
        "p.provolatile, p.proparallel, coalesce(p.proconfig, '{}'), p.prosrc, "
        "pg_get_userbyid(p.proowner), l.lanname "
        "FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace "
        "JOIN pg_language l ON l.oid = p.prolang WHERE p.proname = %s",
        [READER_FUNCTION],
    )
    for row in cursor.fetchall():
        schema, nargs, returns, secdef, volatility, parallel, config, body, owner, lang = row
        snapshot.reader_functions.append(
            FunctionInfo(
                schema,
                nargs,
                returns,
                secdef,
                volatility,
                parallel,
                tuple(config),
                body,
                owner,
                lang,
            )
        )
    cursor.execute(
        "SELECT p.oid::regprocedure::text FROM pg_proc p "
        "JOIN pg_namespace n ON n.oid = p.pronamespace "
        "WHERE n.nspname !~ %s AND p.prosecdef ORDER BY 1",
        [_SYSTEM_SCHEMAS_REGEX],
    )
    snapshot.security_definer_functions = [row[0] for row in cursor.fetchall()]


def _collect_role(cursor: Any, role: str, owner: str | None) -> RoleInfo | None:
    """Attributes, privileged memberships and creation rights of ``role`` (None if missing).

    ``owner``: the owner role, counted as a privileged membership (for the runtime role).
    """
    cursor.execute(
        "SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication "
        "FROM pg_roles WHERE rolname = %s",
        [role],
    )
    row = cursor.fetchone()
    if row is None:
        return None
    superuser, bypass_rls, create_role, create_db, replication = row
    predefined = list(PRIVILEGED_PREDEFINED_ROLES)
    # pg_has_role(..., 'SET') exists from PostgreSQL 16; before, every member can SET ROLE.
    cursor.execute(
        "SELECT m.rolname, m.rolsuper, m.rolbypassrls, m.rolreplication, "
        "m.rolname = ANY(%s), pg_has_role(%s, m.oid, 'USAGE'), "
        "CASE WHEN current_setting('server_version_num')::int >= 160000 "
        "THEN pg_has_role(%s, m.oid, 'SET') ELSE true END "
        "FROM pg_roles m WHERE m.rolname <> %s AND pg_has_role(%s, m.oid, 'MEMBER') "
        "AND (m.rolsuper OR m.rolbypassrls OR m.rolreplication OR m.rolname = ANY(%s) "
        "     OR m.rolname = %s) ORDER BY m.rolname",
        [predefined, role, role, role, role, predefined, owner or ""],
    )
    memberships = []
    for (
        name,
        m_super,
        m_bypass,
        m_replication,
        m_predefined,
        inherits,
        can_set,
    ) in cursor.fetchall():
        reasons = [
            label
            for flag, label in (
                (name == owner, "owner role"),
                (m_super, "superuser"),
                (m_bypass, "BYPASSRLS"),
                (m_replication, "REPLICATION"),
                (m_predefined, "privileged predefined role"),
            )
            if flag
        ]
        memberships.append(Membership(name, ", ".join(reasons), bool(inherits), bool(can_set)))
    cursor.execute(
        "SELECT nspname FROM pg_namespace "
        "WHERE nspname !~ %s AND has_schema_privilege(%s, oid, 'CREATE') ORDER BY 1",
        [_SYSTEM_SCHEMAS_REGEX, role],
    )
    schemas = tuple(r[0] for r in cursor.fetchall())
    cursor.execute("SELECT has_database_privilege(%s, current_database(), 'CREATE')", [role])
    db_create = cursor.fetchone()[0]
    return RoleInfo(
        role,
        superuser,
        bypass_rls,
        create_role,
        create_db,
        tuple(memberships),
        schemas,
        replication,
        bool(db_create),
    )


def _collect_runtime_role(cursor: Any, snapshot: CatalogSnapshot, role: str) -> None:
    snapshot.runtime_role = _collect_role(cursor, role, owner=snapshot.owner_role)
    if snapshot.runtime_role is None:
        return
    cursor.execute(
        "SELECT c.relname, p.privilege FROM pg_class c "
        "JOIN pg_namespace n ON n.oid = c.relnamespace "
        "CROSS JOIN unnest(%s::text[]) AS p(privilege) "
        "WHERE n.nspname = %s AND c.relkind IN ('r', 'p') "
        "AND has_table_privilege(%s, c.oid, p.privilege)",
        [list(FORBIDDEN_RUNTIME_PRIVILEGES), SCHEMA, role],
    )
    for table, privilege in cursor.fetchall():
        snapshot.runtime_privileges.setdefault(table, set()).add(privilege)


# ---------------------------------------------------------------------- evaluation
def evaluate(
    snapshot: CatalogSnapshot,
    relations: Mapping[str, Classification] | None = None,
    *,
    check_models: bool = True,
    require_runtime_connection: bool = False,
) -> list[str]:
    """Every problem of ``snapshot`` against the inventory (empty list means compliant).

    ``require_runtime_connection``: the snapshot must have been read on a connection that *is*
    the runtime role (the command sets it; tests read the catalog as the owner).
    """
    inventory = registered_relations() if relations is None else dict(relations)
    protected = {n for n, c in inventory.items() if c.table_class is TableClass.PROTECTED}
    problems: list[str] = []
    problems += _inventory_problems(snapshot, inventory, protected)
    for table in sorted(protected & snapshot.relations.keys()):
        problems += _protected_table_problems(snapshot, table, protected)
    problems += _view_problems(snapshot, protected)
    problems += _database_problems(snapshot)
    if require_runtime_connection:
        problems += connection_identity_problems(snapshot)
    if check_models:
        problems += model_declaration_problems(protected)
    return problems


def _inventory_problems(
    snapshot: CatalogSnapshot, inventory: Mapping[str, Classification], protected: set[str]
) -> list[str]:
    problems: list[str] = []
    for name in sorted(snapshot.relations.keys() - inventory.keys()):
        problems.append(f"{name}: relation is not registered in the table inventory.")
    for name in sorted(inventory.keys() - snapshot.relations.keys()):
        problems.append(f"{name}: registered in the table inventory but does not exist.")
    for name, item in sorted(inventory.items()):
        relation = snapshot.relations.get(name)
        if relation is None:
            continue
        has_tenant_column = name in snapshot.tenant_columns
        if item.table_class is TableClass.PHASE1_APPLICATION_SCOPED:
            if name not in PHASE1_APPLICATION_SCOPED_TABLES:
                problems.append(f"{name}: not in the frozen Phase 1 application-scoped set.")
        elif item.table_class is TableClass.EXEMPT:
            if not (item.reason.strip() and item.approved_by.strip()):
                problems.append(f"{name}: exemption without a reason and an approving decision.")
        elif item.table_class is TableClass.GLOBAL and has_tenant_column:
            problems.append(
                f"{name}: has an {TENANT_COLUMN} column but is classified global; it must be "
                "protected, frozen Phase 1, or an approved exemption."
            )
        if item.table_class is TableClass.PROTECTED and (
            relation.kind != "r" or relation.is_partition
        ):
            problems.append(
                f"{name}: protected relations must be ordinary, non-partition tables "
                f"(relkind {relation.kind!r}); partitioned tables need a reviewed exception."
            )
    for key in snapshot.foreign_keys:
        if key.target in protected and key.table not in protected:
            problems.append(
                f"{key.table}: references the protected table {key.target} ({key.name}) but is "
                "not protected (implicit many-to-many tables are not allowed)."
            )
    return problems


def _protected_table_problems(
    snapshot: CatalogSnapshot, table: str, protected: set[str]
) -> list[str]:
    problems: list[str] = []
    relation = snapshot.relations[table]
    if not relation.rls_enabled:
        problems.append(f"{table}: row-level security is not enabled.")
    if not relation.rls_forced:
        problems.append(f"{table}: row-level security is not forced (the owner bypasses it).")
    problems += _policy_problems(table, snapshot.policies.get(table, []))

    column = snapshot.tenant_columns.get(table)
    if column is None or column.type != "uuid" or not column.not_null:
        problems.append(f"{table}: {TENANT_COLUMN} must be a uuid NOT NULL column.")
    if not any(
        index.leading_column == TENANT_COLUMN and index.valid and not index.partial
        for index in snapshot.indexes.get(table, [])
    ):
        problems.append(f"{table}: no valid, non-partial index leads with {TENANT_COLUMN}.")
    for key in snapshot.foreign_keys:
        if key.table == table and key.target in protected and not _same_organization_key(key):
            problems.append(
                f"{table}: foreign key {key.name} to protected table {key.target} is not a "
                f"composite same-organization key including {TENANT_COLUMN}."
            )
    for privilege in sorted(snapshot.runtime_privileges.get(table, set())):
        problems.append(
            f"{table}: the runtime role {snapshot.runtime_role_name} holds {privilege}"
            + (
                " (TRUNCATE is not subject to row-level security)."
                if privilege == "TRUNCATE"
                else "."
            )
        )
    if snapshot.owner_role is None or relation.owner != snapshot.owner_role:
        problems.append(
            f"{table}: owned by {relation.owner}, not by the owner role {snapshot.owner_role}."
        )
    if snapshot.runtime_role_name and relation.owner == snapshot.runtime_role_name:
        problems.append(f"{table}: owned by the runtime role, which could disable FORCE.")
    return problems


def _policy_problems(table: str, policies: list[Policy]) -> list[str]:
    problems: list[str] = []
    if len(policies) != 1:
        names = ", ".join(sorted(p.name for p in policies)) or "none"
        problems.append(
            f"{table}: expected exactly one policy ({POLICY_NAME}), found {len(policies)}: {names}."
        )
    for policy in policies:
        if policy.name != POLICY_NAME:
            kind = "permissive (widens access)" if policy.permissive else "restrictive"
            problems.append(f"{table}: unexpected {kind} policy {policy.name}.")
            continue
        if not policy.permissive:
            problems.append(f"{table}: {POLICY_NAME} is restrictive; it must be permissive.")
        if policy.command != "*":
            problems.append(
                f"{table}: {POLICY_NAME} covers command {policy.command!r} only; it must be "
                "FOR ALL (SELECT, INSERT, UPDATE and DELETE)."
            )
        if policy.roles != (0,):
            problems.append(f"{table}: {POLICY_NAME} must apply TO PUBLIC.")
        if policy.using != CANONICAL_POLICY_EXPRESSION:
            problems.append(f"{table}: {POLICY_NAME} USING expression is not canonical.")
        if policy.with_check is None:
            problems.append(f"{table}: {POLICY_NAME} has no WITH CHECK expression.")
        elif policy.with_check != CANONICAL_POLICY_EXPRESSION:
            problems.append(f"{table}: {POLICY_NAME} WITH CHECK expression is not canonical.")
    return problems


def _same_organization_key(key: ForeignKey) -> bool:
    pairs = dict(zip(key.columns, key.target_columns, strict=False))
    return len(key.columns) > 1 and pairs.get(TENANT_COLUMN) == TENANT_COLUMN


def _view_problems(snapshot: CatalogSnapshot, protected: set[str]) -> list[str]:
    problems: list[str] = []
    for view in sorted(snapshot.view_dependencies):
        relation = snapshot.relations.get(view)
        if relation is None:  # pragma: no cover - dependencies are read from the same schema
            continue
        reached = _reaches(view, snapshot.view_dependencies) & protected
        if not reached:
            continue
        tables = ", ".join(sorted(reached))
        if relation.kind == "m":
            problems.append(
                f"{view}: materialized view over protected tables ({tables}) is forbidden."
            )
        elif not relation.security_invoker:
            problems.append(
                f"{view}: view over protected tables ({tables}) must set security_invoker=true."
            )
    return problems


def _reaches(view: str, dependencies: Mapping[str, set[str]]) -> set[str]:
    seen: set[str] = set()
    pending = list(dependencies.get(view, set()))
    while pending:
        name = pending.pop()
        if name in seen:
            continue
        seen.add(name)
        pending.extend(dependencies.get(name, set()))
    return seen


def _database_problems(snapshot: CatalogSnapshot) -> list[str]:
    problems: list[str] = []
    role = snapshot.runtime_role
    if snapshot.runtime_role_name is None:
        problems.append("The runtime role is not configured (DJANGO_DB_RUNTIME_ROLE).")
    elif role is None:
        problems.append(f"The runtime role {snapshot.runtime_role_name} does not exist.")
    else:
        problems += _role_problems("runtime", role, forbid_create_db=True)
        for schema in role.creatable_schemas:
            problems.append(f"The runtime role {role.name} has CREATE on schema {schema}.")
        if role.can_create_in_database:
            problems.append(
                f"The runtime role {role.name} has CREATE on the database (it can create schemas)."
            )
        if snapshot.owner_role == role.name:
            problems.append(f"The runtime role {role.name} owns the schema objects.")
    if snapshot.owner_role is None:
        problems.append("The owner role could not be determined (django_migrations is missing).")
    elif snapshot.owner_role_info is None:
        problems.append(f"The owner role {snapshot.owner_role} could not be read from pg_roles.")
    else:
        problems += _role_problems("owner", snapshot.owner_role_info, forbid_create_db=False)
    problems += _reader_function_problems(snapshot)
    for signature in sorted(set(snapshot.security_definer_functions) - SECURITY_DEFINER_ALLOWLIST):
        problems.append(f"{signature}: SECURITY DEFINER function is not in the reviewed allowlist.")
    for view in snapshot.foreign_schema_views:
        problems.append(
            f"{view}: view outside {SCHEMA} reads from {SCHEMA}; it escapes the table inventory "
            "and its checks."
        )
    return problems


def _role_problems(kind: str, role: RoleInfo, *, forbid_create_db: bool) -> list[str]:
    """Attribute and membership problems of the runtime or the owner role."""
    problems: list[str] = []
    for flag, label in (
        (role.superuser, "SUPERUSER"),
        (role.bypass_rls, "BYPASSRLS"),
        (role.create_role, "CREATEROLE"),
        (role.create_db and forbid_create_db, "CREATEDB"),
        (role.replication, "REPLICATION"),
    ):
        if flag:
            problems.append(f"The {kind} role {role.name} has {label}.")
    for membership in role.memberships:
        problems.append(
            f"The {kind} role {role.name} is a member of {membership.role} ({membership.reason}; "
            f"{membership.access}), so it could act around row-level security."
        )
    return problems


def connection_identity_problems(snapshot: CatalogSnapshot) -> list[str]:
    """The catalog must have been read on a connection that is the runtime role itself."""
    expected = snapshot.runtime_role_name
    if expected is None:
        return []  # reported as an unconfigured runtime role
    if snapshot.session_user is None or snapshot.current_user is None:
        return ["The identity of the verified connection could not be read."]
    if snapshot.session_user == expected and snapshot.current_user == expected:
        return []
    return [
        f"The verified connection is session_user {snapshot.session_user} / current_user "
        f"{snapshot.current_user}, not the runtime role {expected}: run the verifier with the "
        "application's runtime DATABASE_URL, so a more privileged application connection cannot "
        "pass unnoticed."
    ]


def _reader_function_problems(snapshot: CatalogSnapshot) -> list[str]:
    name = f"{READER_FUNCTION}()"
    functions = snapshot.reader_functions
    if len(functions) != 1:
        return [f"{name}: expected exactly one function, found {len(functions)}."]
    function = functions[0]
    expected: list[tuple[bool, str]] = [
        (function.schema == SCHEMA, f"is in schema {function.schema}, not {SCHEMA}"),
        (function.arguments == 0, "must take no arguments"),
        (function.returns == "uuid", "must return uuid"),
        (not function.security_definer, "must not be SECURITY DEFINER"),
        (function.volatility == "s", "must be STABLE"),
        (function.parallel == "s", "must be PARALLEL SAFE"),
        (function.language == "sql", "must be LANGUAGE sql"),
        (function.config == READER_FUNCTION_CONFIG, "must pin search_path=pg_catalog"),
        (function.body == READER_FUNCTION_BODY, "body is not canonical"),
        (
            snapshot.owner_role is not None and function.owner == snapshot.owner_role,
            f"is owned by {function.owner}, not by the owner role",
        ),
    ]
    return [f"{name}: {message}." for ok, message in expected if not ok]


def model_declaration_problems(protected: Iterable[str]) -> list[str]:
    """Model flags agree with the inventory; no tenant model silently skips RLS (ADR-0022 §5)."""
    from apps.organizations.tenancy import (  # noqa: PLC0415 - core must not import domain apps at load
        PHASE1_APPLICATION_SCOPED_MODELS,
        TenantScopedModel,
    )

    protected_tables = set(protected)
    exempt_models = exempt_tenant_models()
    problems: list[str] = []
    for model in django_apps.get_models(include_auto_created=False):
        meta = model._meta
        flagged = bool(getattr(model, MODEL_FLAG, False))
        if flagged and meta.db_table not in protected_tables:
            problems.append(
                f"{meta.label}: declares {MODEL_FLAG} but {meta.db_table} is not protected."
            )
        if not flagged and meta.db_table in protected_tables:
            problems.append(
                f"{meta.label}: {meta.db_table} is protected but the model lacks {MODEL_FLAG}."
            )
        if flagged:
            for m2m in meta.local_many_to_many:
                through: Any = m2m.remote_field.through
                if through._meta.auto_created:
                    problems.append(
                        f"{meta.label}.{m2m.name}: protected models cannot use implicit "
                        "many-to-many tables."
                    )
        if (
            issubclass(model, TenantScopedModel)
            and not flagged
            and meta.label not in PHASE1_APPLICATION_SCOPED_MODELS
            and meta.label not in exempt_models
        ):
            problems.append(
                f"{meta.label}: tenant model without {MODEL_FLAG} that is not in the frozen "
                "PHASE1_APPLICATION_SCOPED_MODELS."
            )
    return problems


def row_level_security_problems(
    using: str = "default", runtime_role: str | None = None
) -> list[str]:
    """Collect the catalog and evaluate it against the inventory."""
    return evaluate(collect_catalog(using, runtime_role))


__all__ = [
    "CatalogSnapshot",
    "collect_catalog",
    "collect_catalog_from",
    "configured_runtime_role",
    "connection_identity_problems",
    "evaluate",
    "model_declaration_problems",
    "row_level_security_problems",
]
