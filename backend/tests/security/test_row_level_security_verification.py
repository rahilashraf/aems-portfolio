"""Catalog verification of row-level security (ADR-0022 §11.1, §11.2, §11.4; criterion 7).

Every check is shown to **fail** on a deliberately broken configuration:

- faults on the fixture tables are injected by the owner role inside a transaction that is always
  rolled back, and the matching enforcement effect is shown in the same transaction (the owner is
  bound by FORCE, so it sees what the policy allows);
- privilege faults that must be visible to the runtime role are committed and reverted in
  ``finally``;
- role-attribute faults are injected with the PostgreSQL bootstrap superuser when available (CI)
  and, everywhere, by evaluating altered copies of the real catalog snapshot.
"""

import dataclasses
import os
import sys
import types
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any
from urllib.parse import urlsplit, urlunsplit

import psycopg
import pytest
from django.core.exceptions import ImproperlyConfigured
from django.core.management import CommandError, call_command
from django.db import InternalError, ProgrammingError, connection, models, transaction
from django.test.utils import isolate_apps

from apps.core.db import row_level_security_checks as checks
from apps.core.db.row_level_security import (
    CANONICAL_POLICY_EXPRESSION,
    POLICY_NAME,
    forward_statements,
)
from apps.core.db.row_level_security_checks import (
    CatalogSnapshot,
    FunctionInfo,
    Policy,
    Relation,
    collect_catalog,
    collect_catalog_from,
    evaluate,
    model_declaration_problems,
)
from apps.core.db.table_inventory import (
    GLOBAL,
    PHASE1,
    PROTECTED,
    TableClass,
    exempt,
    registered_relations,
)
from apps.core.tenant_context import SETTING_NAME, tenant_transaction
from apps.organizations.tenancy import TenantScopedModel
from tests.fixtures_app.models import ProtectedChild, ProtectedParent

pytestmark = pytest.mark.django_db(transaction=True)

PARENT = "fixtures_app_protectedparent"
CHILD = "fixtures_app_protectedchild"
SUPERUSER_URL_ENV = "AEMS_SUPERUSER_DATABASE_URL"


@dataclasses.dataclass
class Data:
    org_a: Any
    org_b: Any


@pytest.fixture
def data(make_org: Any) -> Data:
    org_a, org_b = make_org(slug="verify-a"), make_org(slug="verify-b")
    with tenant_transaction(org_a.pk):
        parent = ProtectedParent.objects.create(organization=org_a, title="a-1")
        ProtectedChild.objects.create(organization=org_a, parent=parent, label="a-child")
    with tenant_transaction(org_b.pk):
        ProtectedParent.objects.create(organization=org_b, title="b-1")
    return Data(org_a, org_b)


def problems() -> list[str]:
    return evaluate(collect_catalog())


def reported(fragment: str) -> list[str]:
    return [problem for problem in problems() if fragment in problem]


@contextmanager
def fault(*statements: str) -> Iterator[None]:
    """Apply DDL as the owner in a transaction that is always rolled back."""
    with transaction.atomic():
        with connection.cursor() as cursor:
            for statement in statements:
                cursor.execute(statement)
        yield
        transaction.set_rollback(True)


def owner_titles(organization: Any = None) -> set[str]:
    """Titles the owner sees in the current transaction, with or without a tenant context."""
    with connection.cursor() as cursor:
        value = "" if organization is None else str(organization)
        cursor.execute("SELECT set_config(%s, %s, true)", [SETTING_NAME, value])
        cursor.execute(f"SELECT title FROM {PARENT}")  # noqa: S608
        return {row[0] for row in cursor.fetchall()}


# ---------------------------------------------------------------------- clean state
def test_migrated_database_is_compliant() -> None:
    assert problems() == []


def test_compliant_when_read_as_the_runtime_role(runtime_dsn: str) -> None:
    with psycopg.connect(runtime_dsn) as conn, conn.cursor() as cursor:
        cursor.execute("SELECT current_user")
        row = cursor.fetchone()
        assert row is not None
        role = row[0]
        snapshot = collect_catalog_from(cursor, role)
    assert snapshot.runtime_role is not None
    assert evaluate(snapshot, require_runtime_connection=True) == []
    assert snapshot.session_user == snapshot.current_user == role
    assert {PARENT, CHILD} <= snapshot.relations.keys()


def test_owner_connection_is_distinguished_from_the_runtime_role() -> None:
    snapshot = collect_catalog()
    assert snapshot.session_user == snapshot.owner_role
    assert snapshot.session_user != snapshot.runtime_role_name
    assert evaluate(snapshot) == []  # rules hold; only the connection is wrong
    found = evaluate(snapshot, require_runtime_connection=True)
    assert len(found) == 1
    assert "not the runtime role" in found[0]


# R1A-012: database and schema privileges, objects outside public (injected as the owner)
def test_runtime_role_create_on_the_database_is_reported() -> None:
    role = checks.configured_runtime_role()
    with fault(f'GRANT CREATE ON DATABASE "{connection.settings_dict["NAME"]}" TO "{role}"'):
        assert reported(f"The runtime role {role} has CREATE on the database")
    assert problems() == []


def test_runtime_role_create_on_another_schema_is_reported() -> None:
    role = checks.configured_runtime_role()
    with fault(
        "CREATE SCHEMA aems_test_other", f'GRANT CREATE ON SCHEMA aems_test_other TO "{role}"'
    ):
        assert reported(f"The runtime role {role} has CREATE on schema aems_test_other")
    assert problems() == []


def test_security_definer_function_outside_public_is_reported() -> None:
    with fault(
        "CREATE SCHEMA aems_test_other",
        "CREATE FUNCTION aems_test_other.escalate() RETURNS integer "
        "LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'",
    ):
        assert reported("aems_test_other.escalate(): SECURITY DEFINER function is not in")
    assert problems() == []


def test_view_outside_public_over_public_is_reported() -> None:
    with fault(
        "CREATE SCHEMA aems_test_other",
        f"CREATE VIEW aems_test_other.parents AS SELECT * FROM public.{PARENT}",  # noqa: S608
    ):
        assert reported("aems_test_other.parents: view outside public reads from public")
    assert problems() == []


def test_canonical_expressions_match_a_freshly_created_policy() -> None:
    """Drift test: a PostgreSQL upgrade that changes the deparsed form fails here."""
    with transaction.atomic():
        with connection.cursor() as cursor:
            cursor.execute(
                "CREATE TABLE scratch_rls_drift "
                "(id uuid PRIMARY KEY, organization_id uuid NOT NULL)"
            )
            for statement in forward_statements("scratch_rls_drift"):
                cursor.execute(statement)
            cursor.execute(
                "SELECT polname, polpermissive, polcmd, polroles::oid[], "
                "pg_get_expr(polqual, polrelid), pg_get_expr(polwithcheck, polrelid) "
                "FROM pg_policy WHERE polrelid = 'scratch_rls_drift'::regclass"
            )
            rows = cursor.fetchall()
        transaction.set_rollback(True)
    assert rows == [
        (POLICY_NAME, True, "*", [0], CANONICAL_POLICY_EXPRESSION, CANONICAL_POLICY_EXPRESSION)
    ]


@pytest.fixture
def command_on_runtime_connection(
    runtime_dsn: str, monkeypatch: pytest.MonkeyPatch
) -> Iterator[None]:
    """Make the command read the catalog on a real runtime-role connection (tests run as owner)."""
    from apps.core.management.commands import verify_row_level_security as command  # noqa: PLC0415

    with psycopg.connect(runtime_dsn) as runtime:

        def collect(_using: str, runtime_role: str | None) -> CatalogSnapshot:
            with runtime.cursor() as cursor:
                return collect_catalog_from(cursor, runtime_role)

        monkeypatch.setattr(command, "collect_catalog", collect)
        yield


def test_command_reports_ok(
    command_on_runtime_connection: None, capsys: pytest.CaptureFixture[str]
) -> None:
    call_command("verify_row_level_security")
    output = capsys.readouterr().out
    assert output.startswith("OK:")
    assert "2 protected tables" in output
    assert f"connected as runtime role {checks.configured_runtime_role()}" in output


def test_command_refuses_a_connection_that_is_not_the_runtime_role() -> None:
    """R1A-011: run as the owner (or any other role), the verifier fails closed."""
    owner = collect_catalog().owner_role
    with pytest.raises(CommandError) as excinfo:
        call_command("verify_row_level_security")
    message = str(excinfo.value)
    assert f"session_user {owner} / current_user {owner}" in message
    assert f"not the runtime role {checks.configured_runtime_role()}" in message


def test_command_fails_and_lists_every_problem() -> None:
    with (
        fault(
            f"ALTER TABLE {PARENT} NO FORCE ROW LEVEL SECURITY",
            f"ALTER TABLE {CHILD} DISABLE ROW LEVEL SECURITY",
        ),
        pytest.raises(CommandError) as excinfo,
    ):
        call_command("verify_row_level_security")
    message = str(excinfo.value)
    assert f"{PARENT}: row-level security is not forced" in message
    assert f"{CHILD}: row-level security is not enabled" in message


# ---------------------------------------------------------------------- §11.4 faults
def test_disabled_rls_is_reported_and_leaks(data: Data) -> None:
    with fault(f"ALTER TABLE {PARENT} DISABLE ROW LEVEL SECURITY"):
        assert reported(f"{PARENT}: row-level security is not enabled")
        assert owner_titles(data.org_a.pk) == {"a-1", "b-1"}


def test_missing_force_is_reported_and_the_owner_bypasses(data: Data) -> None:
    with fault(f"ALTER TABLE {PARENT} NO FORCE ROW LEVEL SECURITY"):
        assert reported(f"{PARENT}: row-level security is not forced")
        assert owner_titles() == {"a-1", "b-1"}


def test_dropped_policy_is_reported_and_fails_closed(data: Data) -> None:
    with fault(f"DROP POLICY {POLICY_NAME} ON {PARENT}"):
        assert reported(f"{PARENT}: expected exactly one policy ({POLICY_NAME}), found 0")
        assert owner_titles(data.org_a.pk) == set()


def test_select_only_policy_is_reported_and_writes_fail_closed(data: Data) -> None:
    """R1A-003 (ADR-0022 §11.4): a ``FOR SELECT``-only policy authorizes no write.

    Once RLS is enabled, a command that no policy covers is denied by default. With only a
    ``FOR SELECT`` policy and tenant context A, reads are filtered, and INSERT (for A or for B)
    raises while UPDATE and DELETE (of A's or B's rows) affect no row. The verifier still rejects
    the configuration, because it is not the canonical ``FOR ALL`` policy with ``WITH CHECK``.
    """
    with fault(
        f"DROP POLICY {POLICY_NAME} ON {PARENT}",
        f"CREATE POLICY {POLICY_NAME} ON {PARENT} FOR SELECT "
        "USING (organization_id = (SELECT aems_current_organization_id()))",
    ):
        assert reported(f"{PARENT}: {POLICY_NAME} covers command 'r' only")
        assert reported(f"{PARENT}: {POLICY_NAME} has no WITH CHECK expression")
        assert owner_titles(data.org_a.pk) == {"a-1"}  # sets context A; reads are filtered
        update = f"UPDATE {PARENT} SET title = 'x'"  # noqa: S608 - constant table name
        delete = f"DELETE FROM {PARENT}"  # noqa: S608 - constant table name
        with connection.cursor() as cursor:
            for command in (update, delete):
                for organization in (data.org_a.pk, data.org_b.pk, None):
                    if organization is None:  # every row, both tenants
                        cursor.execute(command)
                    else:
                        cursor.execute(command + " WHERE organization_id = %s", [organization])
                    assert cursor.rowcount == 0, (command, organization)
        for organization in (data.org_a, data.org_b):
            with (
                pytest.raises(ProgrammingError, match="row-level security"),
                transaction.atomic(),
            ):
                ProtectedParent.objects.create(organization=organization, title="planted")
        assert owner_titles(data.org_a.pk) == {"a-1"}
        assert owner_titles(data.org_b.pk) == {"b-1"}
    assert problems() == []  # the fault was rolled back


def test_policy_without_with_check_is_reported(data: Data) -> None:
    with fault(
        f"DROP POLICY {POLICY_NAME} ON {PARENT}",
        f"CREATE POLICY {POLICY_NAME} ON {PARENT} "
        "USING (organization_id = (SELECT aems_current_organization_id()))",
    ):
        assert reported(f"{PARENT}: {POLICY_NAME} has no WITH CHECK expression")
        assert owner_titles(data.org_a.pk) == {"a-1"}


def test_extra_permissive_policy_is_reported_and_leaks(data: Data) -> None:
    with fault(f"CREATE POLICY wide_open ON {PARENT} USING (true)"):
        assert reported("found 2")
        assert reported("unexpected permissive (widens access) policy wide_open")
        assert owner_titles(data.org_a.pk) == {"a-1", "b-1"}


def test_extra_restrictive_policy_is_reported(data: Data) -> None:
    with fault(f"CREATE POLICY narrowing ON {PARENT} AS RESTRICTIVE USING (true)"):
        assert reported("unexpected restrictive policy narrowing")


def test_restrictive_template_policy_is_reported(data: Data) -> None:
    with fault(
        f"DROP POLICY {POLICY_NAME} ON {PARENT}",
        f"CREATE POLICY {POLICY_NAME} ON {PARENT} AS RESTRICTIVE "
        "USING (organization_id = (SELECT aems_current_organization_id())) "
        "WITH CHECK (organization_id = (SELECT aems_current_organization_id()))",
    ):
        assert reported(f"{POLICY_NAME} is restrictive")
        assert owner_titles(data.org_a.pk) == set()  # restrictive alone denies everything


def test_policy_scoped_to_another_role_is_reported_and_fails_closed(data: Data) -> None:
    with fault(
        f"DROP POLICY {POLICY_NAME} ON {PARENT}",
        f"CREATE POLICY {POLICY_NAME} ON {PARENT} TO pg_monitor "
        "USING (organization_id = (SELECT aems_current_organization_id())) "
        "WITH CHECK (organization_id = (SELECT aems_current_organization_id()))",
    ):
        assert reported(f"{PARENT}: {POLICY_NAME} must apply TO PUBLIC")
        assert owner_titles(data.org_a.pk) == set()


def test_altered_expression_is_reported_and_leaks(data: Data) -> None:
    with fault(
        f"DROP POLICY {POLICY_NAME} ON {PARENT}",
        f"CREATE POLICY {POLICY_NAME} ON {PARENT} "
        "USING (organization_id IS NOT NULL) WITH CHECK (organization_id IS NOT NULL)",
    ):
        assert reported("USING expression is not canonical")
        assert reported("WITH CHECK expression is not canonical")
        assert owner_titles(data.org_a.pk) == {"a-1", "b-1"}


def test_unsafe_runtime_privileges_are_reported_and_truncate_bypasses_rls(
    data: Data, runtime_dsn: str
) -> None:
    role = checks.configured_runtime_role()
    assert role
    with connection.cursor() as cursor:
        cursor.execute(f'GRANT TRUNCATE, TRIGGER, REFERENCES ON {CHILD} TO "{role}"')
    try:
        assert reported(f"{CHILD}: the runtime role {role} holds TRUNCATE")
        assert reported(f"{CHILD}: the runtime role {role} holds TRIGGER")
        assert reported(f"{CHILD}: the runtime role {role} holds REFERENCES")
        with psycopg.connect(runtime_dsn) as runtime:  # rolled back on exit (no commit)
            runtime.execute("SELECT set_config(%s, %s, true)", [SETTING_NAME, str(data.org_b.pk)])
            runtime.execute(f"TRUNCATE {CHILD}")  # organization B empties A's rows
            runtime.execute("SELECT set_config(%s, %s, true)", [SETTING_NAME, str(data.org_a.pk)])
            count = runtime.execute(f"SELECT count(*) FROM {CHILD}").fetchone()  # noqa: S608
            assert count == (0,)
            runtime.rollback()
    finally:
        with connection.cursor() as cursor:
            cursor.execute(f'REVOKE TRUNCATE, TRIGGER, REFERENCES ON {CHILD} FROM "{role}"')
    assert problems() == []
    with tenant_transaction(data.org_a.pk):
        assert ProtectedChild.objects.count() == 1


def test_missing_tenant_index_is_reported() -> None:
    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT indexrelid::regclass::text FROM pg_index i JOIN pg_attribute a "
            "ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0] "
            "WHERE i.indrelid = %s::regclass AND a.attname = 'organization_id'",
            [CHILD],
        )
        indexes = [row[0] for row in cursor.fetchall()]
    assert indexes
    with fault(*(f"DROP INDEX {index}" for index in indexes)):
        assert reported(f"{CHILD}: no valid, non-partial index leads with organization_id")


def test_non_composite_foreign_key_is_reported() -> None:
    with fault(
        f"ALTER TABLE {CHILD} DROP CONSTRAINT fixtures_protectedchild_parent_same_org_fk",
        f"ALTER TABLE {CHILD} ADD CONSTRAINT simple_fk FOREIGN KEY (parent_id) "
        f"REFERENCES {PARENT} (id)",
    ):
        assert reported(f"{CHILD}: foreign key simple_fk to protected table {PARENT} is not")


def test_unregistered_tables_and_implicit_many_to_many_are_reported() -> None:
    with fault(
        "CREATE TABLE scratch_unregistered (id integer PRIMARY KEY)",
        "CREATE TABLE scratch_parent_tags (id serial PRIMARY KEY, "
        f"protectedparent_id uuid REFERENCES {PARENT} (id))",
    ):
        assert reported("scratch_unregistered: relation is not registered")
        assert reported("scratch_parent_tags: references the protected table")


def test_unregistered_tenant_table_is_reported() -> None:
    with fault("CREATE TABLE scratch_tenant (id uuid PRIMARY KEY, organization_id uuid NOT NULL)"):
        assert reported("scratch_tenant: relation is not registered")
        relations = {**registered_relations(), "scratch_tenant": GLOBAL}
        found = evaluate(collect_catalog(), relations)
        assert any("scratch_tenant: has an organization_id column" in p for p in found)


def test_view_without_security_invoker_is_reported() -> None:
    with fault(
        f"CREATE VIEW scratch_titles AS SELECT title FROM {PARENT}",  # noqa: S608
        "CREATE VIEW scratch_titles_nested AS SELECT * FROM scratch_titles",
    ):
        found = problems()
        assert any("scratch_titles: view over protected tables" in p for p in found)
        assert any("scratch_titles_nested: view over protected tables" in p for p in found)


def test_view_with_security_invoker_is_accepted() -> None:
    with fault(
        f"CREATE VIEW scratch_safe WITH (security_invoker = true) AS SELECT title FROM {PARENT}"  # noqa: S608
    ):
        relations = {**registered_relations(), "scratch_safe": PROTECTED}
        found = evaluate(collect_catalog(), relations)
        assert not any("scratch_safe: view over" in p for p in found)


def test_materialized_view_over_protected_tables_is_reported() -> None:
    with fault(f"CREATE MATERIALIZED VIEW scratch_snapshot AS SELECT title FROM {PARENT}"):  # noqa: S608
        assert reported("scratch_snapshot: materialized view over protected tables")


def test_replaced_reader_function_is_reported_and_leaks(data: Data) -> None:
    with fault(
        "CREATE OR REPLACE FUNCTION aems_current_organization_id() RETURNS uuid "
        "LANGUAGE sql STABLE PARALLEL SAFE SET search_path = pg_catalog "
        f"AS $$ SELECT '{data.org_b.pk}'::uuid $$"
    ):
        assert reported("aems_current_organization_id(): body is not canonical")
        assert owner_titles() == {"b-1"}


def test_security_definer_function_is_reported() -> None:
    with fault(
        "CREATE FUNCTION scratch_definer() RETURNS integer LANGUAGE sql SECURITY DEFINER "
        "AS $$ SELECT 1 $$"
    ):
        assert reported("scratch_definer(): SECURITY DEFINER function is not in the reviewed")


def test_function_dependency_blocks_dropping_the_reader_function() -> None:
    with (
        pytest.raises(InternalError, match="depend"),
        fault("DROP FUNCTION aems_current_organization_id()"),
    ):
        pass  # pragma: no cover


# ---------------------------------------------------------------------- role attributes
@pytest.fixture
def superuser_dsn() -> str:
    raw = os.environ.get(SUPERUSER_URL_ENV, "")
    if not raw:
        if os.environ.get("AEMS_REQUIRE_SUPERUSER_TESTS"):
            pytest.fail(f"{SUPERUSER_URL_ENV} is required for the role-attribute fault tests.")
        pytest.skip(f"{SUPERUSER_URL_ENV} not set (CI provides the bootstrap superuser).")
    parts = urlsplit(raw)
    return urlunsplit(parts._replace(path="/" + connection.settings_dict["NAME"]))


@pytest.mark.parametrize(
    ("attribute", "reverse", "expected"),
    [
        ("BYPASSRLS", "NOBYPASSRLS", "has BYPASSRLS"),
        ("SUPERUSER", "NOSUPERUSER", "has SUPERUSER"),
        ("CREATEROLE", "NOCREATEROLE", "has CREATEROLE"),
        ("CREATEDB", "NOCREATEDB", "has CREATEDB"),
    ],
)
def test_runtime_role_attributes_are_reported(
    superuser_dsn: str, attribute: str, reverse: str, expected: str
) -> None:
    role = checks.configured_runtime_role()
    with psycopg.connect(superuser_dsn, autocommit=True) as admin:
        admin.execute(f'ALTER ROLE "{role}" {attribute}')
        try:
            assert reported(expected)
        finally:
            admin.execute(f'ALTER ROLE "{role}" {reverse}')
    assert problems() == []


def test_runtime_role_membership_of_the_owner_is_reported(superuser_dsn: str) -> None:
    role = checks.configured_runtime_role()
    owner = collect_catalog().owner_role
    with psycopg.connect(superuser_dsn, autocommit=True) as admin:
        admin.execute(f'GRANT "{owner}" TO "{role}"')
        try:
            assert reported(f"is a member of {owner}")
        finally:
            admin.execute(f'REVOKE "{owner}" FROM "{role}"')
    assert problems() == []


def test_runtime_role_create_on_public_is_reported(superuser_dsn: str) -> None:
    role = checks.configured_runtime_role()
    with psycopg.connect(superuser_dsn, autocommit=True) as admin:
        admin.execute(f'GRANT CREATE ON SCHEMA public TO "{role}"')
        try:
            assert reported("has CREATE on schema public")
        finally:
            admin.execute(f'REVOKE CREATE ON SCHEMA public FROM "{role}"')
    assert problems() == []


# R1A-010: runtime privileges that are not plain attributes
def test_runtime_role_replication_is_reported(superuser_dsn: str) -> None:
    role = checks.configured_runtime_role()
    with psycopg.connect(superuser_dsn, autocommit=True) as admin:
        admin.execute(f'ALTER ROLE "{role}" REPLICATION')
        try:
            assert reported(f"The runtime role {role} has REPLICATION")
        finally:
            admin.execute(f'ALTER ROLE "{role}" NOREPLICATION')
    assert problems() == []


def _server_version(admin: Any) -> int:
    row = admin.execute("SHOW server_version_num").fetchone()
    return int(row[0])


@pytest.mark.parametrize("predefined", checks.PRIVILEGED_PREDEFINED_ROLES)
def test_runtime_role_privileged_predefined_membership_is_reported(
    superuser_dsn: str, predefined: str
) -> None:
    role = checks.configured_runtime_role()
    with psycopg.connect(superuser_dsn, autocommit=True) as admin:
        if (
            admin.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", [predefined]).fetchone()
            is None
        ):
            pytest.skip(f"{predefined} does not exist in this PostgreSQL version")
        admin.execute(f'GRANT "{predefined}" TO "{role}"')
        try:
            found = reported(f"is a member of {predefined} (privileged predefined role;")
            assert found
            assert "inherits its privileges and can SET ROLE to it" in found[0]
        finally:
            admin.execute(f'REVOKE "{predefined}" FROM "{role}"')
    assert problems() == []


@pytest.mark.parametrize(
    ("options", "access"),
    [
        ("INHERIT FALSE, SET TRUE", "; can SET ROLE to it)"),
        ("INHERIT TRUE, SET FALSE", "; inherits its privileges)"),
        ("INHERIT FALSE, SET FALSE", "; membership without INHERIT or SET, still refused)"),
    ],
)
def test_runtime_role_membership_modes_are_distinguished(
    superuser_dsn: str, options: str, access: str
) -> None:
    """A membership is refused however it grants access; the report says which access it gives."""
    role = checks.configured_runtime_role()
    with psycopg.connect(superuser_dsn, autocommit=True) as admin:
        if _server_version(admin) < 160000:
            pytest.skip("GRANT ... WITH INHERIT/SET needs PostgreSQL 16")
        admin.execute(f'GRANT pg_execute_server_program TO "{role}" WITH {options}')
        try:
            found = reported("is a member of pg_execute_server_program")
            assert len(found) == 1
            assert access in found[0]
        finally:
            admin.execute(f'REVOKE pg_execute_server_program FROM "{role}"')
    assert problems() == []


def test_runtime_role_indirect_membership_of_a_bypassing_role_is_reported(
    superuser_dsn: str,
) -> None:
    """Membership through an intermediate role still counts."""
    role = checks.configured_runtime_role()
    with psycopg.connect(superuser_dsn, autocommit=True) as admin:
        admin.execute("CREATE ROLE aems_test_bypass NOLOGIN BYPASSRLS")
        admin.execute("CREATE ROLE aems_test_middle NOLOGIN")
        try:
            admin.execute("GRANT aems_test_bypass TO aems_test_middle")
            admin.execute(f'GRANT aems_test_middle TO "{role}"')
            assert reported("is a member of aems_test_bypass (BYPASSRLS;")
        finally:
            admin.execute("DROP ROLE aems_test_middle")
            admin.execute("DROP ROLE aems_test_bypass")
    assert problems() == []


# R1A-009: the owner role (FORCE binds it only while it cannot bypass row-level security)
@pytest.mark.parametrize(
    ("attribute", "reverse"),
    [
        ("SUPERUSER", "NOSUPERUSER"),
        ("BYPASSRLS", "NOBYPASSRLS"),
        ("CREATEROLE", "NOCREATEROLE"),
        ("REPLICATION", "NOREPLICATION"),
    ],
)
def test_owner_role_attributes_are_reported(
    superuser_dsn: str, attribute: str, reverse: str
) -> None:
    owner = collect_catalog().owner_role
    with psycopg.connect(superuser_dsn, autocommit=True) as admin:
        admin.execute(f'ALTER ROLE "{owner}" {attribute}')
        try:
            assert reported(f"The owner role {owner} has {attribute}")
        finally:
            admin.execute(f'ALTER ROLE "{owner}" {reverse}')
    assert problems() == []


@pytest.mark.parametrize("granted", ["pg_execute_server_program", "pg_write_all_data", "bypass"])
def test_owner_role_privileged_memberships_are_reported(superuser_dsn: str, granted: str) -> None:
    owner = collect_catalog().owner_role
    with psycopg.connect(superuser_dsn, autocommit=True) as admin:
        if granted == "bypass":
            admin.execute("CREATE ROLE aems_test_bypass NOLOGIN BYPASSRLS")
            granted = "aems_test_bypass"
        try:
            admin.execute(f'GRANT "{granted}" TO "{owner}"')
            assert reported(f"The owner role {owner} is a member of {granted}")
        finally:
            admin.execute(f'REVOKE "{granted}" FROM "{owner}"')
            admin.execute("DROP ROLE IF EXISTS aems_test_bypass")
    assert problems() == []


# R1A-011: the identity of the verified connection
def test_privileged_session_behind_set_role_is_not_accepted(superuser_dsn: str) -> None:
    """A superuser session that SET ROLEs to the runtime role is not the runtime connection."""
    role = checks.configured_runtime_role()
    with psycopg.connect(superuser_dsn) as admin, admin.cursor() as cursor:
        cursor.execute(f'SET ROLE "{role}"')
        snapshot = collect_catalog_from(cursor, role)
    assert snapshot.current_user == role
    assert snapshot.session_user != role
    found = checks.connection_identity_problems(snapshot)
    assert len(found) == 1
    assert f"current_user {role}, not the runtime role {role}" in found[0]


# ---------------------------------------------------------------------- captured catalog rows
@pytest.fixture
def snapshot() -> CatalogSnapshot:
    captured = collect_catalog()
    assert evaluate(captured) == []
    return captured


def _role(snapshot: CatalogSnapshot, **changes: Any) -> CatalogSnapshot:
    assert snapshot.runtime_role is not None
    return dataclasses.replace(
        snapshot, runtime_role=dataclasses.replace(snapshot.runtime_role, **changes)
    )


@pytest.mark.parametrize(
    ("changes", "expected"),
    [
        ({"superuser": True}, "has SUPERUSER"),
        ({"bypass_rls": True}, "has BYPASSRLS"),
        ({"create_role": True}, "has CREATEROLE"),
        ({"create_db": True}, "has CREATEDB"),
        ({"replication": True}, "has REPLICATION"),
        (
            {"memberships": (checks.Membership("aems_owner", "owner role", True, True),)},
            "is a member of aems_owner (owner role; inherits its privileges and can SET ROLE",
        ),
        (
            {"memberships": (checks.Membership("pg_read_server_files", "x", False, True),)},
            "is a member of pg_read_server_files (x; can SET ROLE to it)",
        ),
        ({"creatable_schemas": ("public",)}, "has CREATE on schema public"),
        ({"creatable_schemas": ("other",)}, "has CREATE on schema other"),
        ({"can_create_in_database": True}, "has CREATE on the database"),
    ],
)
def test_captured_role_attribute_faults(
    snapshot: CatalogSnapshot, changes: dict[str, Any], expected: str
) -> None:
    assert any(expected in p for p in evaluate(_role(snapshot, **changes)))


@pytest.mark.parametrize(
    ("changes", "expected"),
    [
        ({"superuser": True}, "has SUPERUSER"),
        ({"bypass_rls": True}, "has BYPASSRLS"),
        ({"create_role": True}, "has CREATEROLE"),
        ({"replication": True}, "has REPLICATION"),
        (
            {"memberships": (checks.Membership("pg_execute_server_program", "x", True, True),)},
            "is a member of pg_execute_server_program",
        ),
    ],
)
def test_captured_owner_role_faults(
    snapshot: CatalogSnapshot, changes: dict[str, Any], expected: str
) -> None:
    assert snapshot.owner_role_info is not None
    owner = dataclasses.replace(snapshot.owner_role_info, **changes)
    found = evaluate(dataclasses.replace(snapshot, owner_role_info=owner))
    assert any(f"The owner role {owner.name} {expected}" in p for p in found)


def test_owner_role_create_db_is_allowed(snapshot: CatalogSnapshot) -> None:
    """The documented owner role has CREATEDB (the test runner creates its database)."""
    assert snapshot.owner_role_info is not None
    owner = dataclasses.replace(snapshot.owner_role_info, create_db=True)
    assert evaluate(dataclasses.replace(snapshot, owner_role_info=owner)) == []


def test_missing_owner_role_information_fails_closed(snapshot: CatalogSnapshot) -> None:
    unreadable = dataclasses.replace(snapshot, owner_role_info=None)
    assert any("could not be read from pg_roles" in p for p in evaluate(unreadable))


@pytest.mark.parametrize(
    ("session_user", "current_user", "expected"),
    [
        ("aems_owner", "aems_owner", "session_user aems_owner / current_user aems_owner"),
        ("postgres", "aems_app", "session_user postgres / current_user aems_app"),
        ("aems_app", "aems_owner", "session_user aems_app / current_user aems_owner"),
        (None, None, "could not be read"),
    ],
)
def test_captured_connection_identity_mismatch(
    snapshot: CatalogSnapshot, session_user: Any, current_user: Any, expected: str
) -> None:
    changed = dataclasses.replace(
        snapshot, runtime_role_name="aems_app", session_user=session_user, current_user=current_user
    )
    assert any(expected in p for p in checks.connection_identity_problems(changed))
    matching = dataclasses.replace(
        snapshot, runtime_role_name="aems_app", session_user="aems_app", current_user="aems_app"
    )
    assert checks.connection_identity_problems(matching) == []


def test_missing_or_unconfigured_runtime_role(snapshot: CatalogSnapshot) -> None:
    missing = dataclasses.replace(snapshot, runtime_role=None)
    assert any("does not exist" in p for p in evaluate(missing))
    unconfigured = dataclasses.replace(snapshot, runtime_role=None, runtime_role_name=None)
    assert any("not configured" in p for p in evaluate(unconfigured))


def test_runtime_role_owning_objects_is_reported(snapshot: CatalogSnapshot) -> None:
    assert snapshot.runtime_role is not None
    name = snapshot.runtime_role.name
    relations = dict(snapshot.relations)
    relations[PARENT] = dataclasses.replace(relations[PARENT], owner=name)
    owned = dataclasses.replace(snapshot, relations=relations)
    found = evaluate(owned)
    assert any(f"{PARENT}: owned by {name}, not by the owner role" in p for p in found)
    assert any(f"{PARENT}: owned by the runtime role" in p for p in found)
    as_owner = dataclasses.replace(snapshot, owner_role=name)
    assert any("owns the schema objects" in p for p in evaluate(as_owner))
    unknown_owner = dataclasses.replace(snapshot, owner_role=None)
    assert any("owner role could not be determined" in p for p in evaluate(unknown_owner))


@pytest.mark.parametrize(
    ("changes", "expected"),
    [
        ({"schema": "other"}, "is in schema other"),
        ({"arguments": 1}, "must take no arguments"),
        ({"returns": "text"}, "must return uuid"),
        ({"security_definer": True}, "must not be SECURITY DEFINER"),
        ({"volatility": "v"}, "must be STABLE"),
        ({"parallel": "u"}, "must be PARALLEL SAFE"),
        ({"language": "plpgsql"}, "must be LANGUAGE sql"),
        ({"config": ()}, "must pin search_path"),
        ({"owner": "someone"}, "is owned by someone"),
    ],
)
def test_captured_reader_function_faults(
    snapshot: CatalogSnapshot, changes: dict[str, Any], expected: str
) -> None:
    function: FunctionInfo = dataclasses.replace(snapshot.reader_functions[0], **changes)
    altered = dataclasses.replace(snapshot, reader_functions=[function])
    assert any(expected in p for p in evaluate(altered))


def test_reader_function_must_exist_exactly_once(snapshot: CatalogSnapshot) -> None:
    for functions in ([], snapshot.reader_functions * 2):
        altered = dataclasses.replace(snapshot, reader_functions=functions)
        assert any("expected exactly one function" in p for p in evaluate(altered))


def test_partitioned_protected_relation_is_reported(snapshot: CatalogSnapshot) -> None:
    relations = dict(snapshot.relations)
    relations[PARENT] = dataclasses.replace(relations[PARENT], kind="p")
    relations[CHILD] = dataclasses.replace(relations[CHILD], is_partition=True)
    found = evaluate(dataclasses.replace(snapshot, relations=relations))
    assert any(f"{PARENT}: protected relations must be ordinary" in p for p in found)
    assert any(f"{CHILD}: protected relations must be ordinary" in p for p in found)


def test_wrong_tenant_column_is_reported(snapshot: CatalogSnapshot) -> None:
    columns = dict(snapshot.tenant_columns)
    columns[PARENT] = dataclasses.replace(columns[PARENT], type="text")
    del columns[CHILD]
    found = evaluate(dataclasses.replace(snapshot, tenant_columns=columns))
    assert any(f"{PARENT}: organization_id must be a uuid NOT NULL" in p for p in found)
    assert any(f"{CHILD}: organization_id must be a uuid NOT NULL" in p for p in found)


def test_security_invoker_option_parsing() -> None:
    def relation(*options: str) -> Relation:
        return Relation("v", "v", False, False, "o", False, options)

    assert relation("security_invoker=true").security_invoker
    assert relation("check_option=local", "security_invoker=on").security_invoker
    assert not relation("security_invoker=false").security_invoker
    assert not relation().security_invoker


def test_policy_widening_is_detected_on_captured_rows(snapshot: CatalogSnapshot) -> None:
    policies = dict(snapshot.policies)
    policies[PARENT] = [
        *policies[PARENT],
        Policy("debug", True, "*", (0,), "true", None),
    ]
    found = evaluate(dataclasses.replace(snapshot, policies=policies))
    assert any("unexpected permissive (widens access) policy debug" in p for p in found)


# ---------------------------------------------------------------------- inventory rules
def test_inventory_classifications_are_validated(snapshot: CatalogSnapshot) -> None:
    relations = registered_relations()
    relations["audit_auditlog"] = exempt("", "")
    relations["accounts_user"] = PHASE1  # not in the frozen Phase 1 set
    relations["organizations_membership"] = GLOBAL  # has organization_id
    relations["scratch_ghost"] = GLOBAL  # does not exist
    found = evaluate(snapshot, relations)
    assert any("audit_auditlog: exemption without a reason" in p for p in found)
    assert any("accounts_user: not in the frozen Phase 1" in p for p in found)
    assert any("organizations_membership: has an organization_id column" in p for p in found)
    assert any(
        "scratch_ghost: registered in the table inventory but does not exist" in p for p in found
    )


def test_every_relation_is_classified_exactly_once(snapshot: CatalogSnapshot) -> None:
    relations = registered_relations()
    assert set(relations) == set(snapshot.relations)
    assert {name for name, c in relations.items() if c.table_class is TableClass.PROTECTED} == {
        PARENT,
        CHILD,
    }


def _extension(name: str, **attributes: Any) -> types.ModuleType:
    module = types.ModuleType(name)
    for key, value in attributes.items():
        setattr(module, key, value)
    return module


@pytest.mark.parametrize(
    ("relations", "message"),
    [
        ({"accounts_user": PROTECTED}, "reclassifies"),
        ({"scratch_new": PHASE1}, "adds a Phase 1 table"),
    ],
)
def test_inventory_extensions_cannot_weaken_the_registry(
    settings: Any, monkeypatch: pytest.MonkeyPatch, relations: dict[str, Any], message: str
) -> None:
    monkeypatch.setitem(
        sys.modules, "scratch_inventory", _extension("scratch_inventory", RELATIONS=relations)
    )
    settings.ROW_LEVEL_SECURITY_INVENTORY_EXTENSIONS = ("scratch_inventory",)
    with pytest.raises(ImproperlyConfigured, match=message):
        registered_relations()


# ---------------------------------------------------------------------- model declarations
def test_models_agree_with_the_inventory() -> None:
    assert model_declaration_problems({PARENT, CHILD}) == []


def test_model_flag_without_protection_and_protection_without_flag() -> None:
    found = model_declaration_problems({"fixtures_app_tenantnote"})
    assert any("fixtures_app.ProtectedParent: declares row_level_security" in p for p in found)
    assert any("fixtures_app.TenantNote: fixtures_app_tenantnote is protected" in p for p in found)


def test_tenant_model_without_flag_must_be_frozen_phase1(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(checks, "exempt_tenant_models", dict)
    found = model_declaration_problems({PARENT, CHILD})
    assert found == [
        "fixtures_app.TenantNote: tenant model without row_level_security that is not in the "
        "frozen PHASE1_APPLICATION_SCOPED_MODELS."
    ]


@isolate_apps("tests.fixtures_app")
def test_protected_model_with_implicit_many_to_many_is_reported(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class Tag(models.Model):
        class Meta:
            app_label = "fixtures_app"

        def __str__(self) -> str:
            return "tag"

    class Tagged(TenantScopedModel):
        row_level_security = True
        tags = models.ManyToManyField(Tag)

        class Meta:
            app_label = "fixtures_app"

        def __str__(self) -> str:
            return "tagged"

    from django.apps import apps as global_apps  # noqa: PLC0415

    isolated = Tagged._meta.apps
    monkeypatch.setattr(checks, "django_apps", isolated)
    assert isolated is not global_apps
    found = model_declaration_problems({Tagged._meta.db_table})
    assert any("fixtures_app.Tagged.tags: protected models cannot use implicit" in p for p in found)
