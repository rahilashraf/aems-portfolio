"""PostgreSQL row-level security enforcement (ADR-0022 §11.3; acceptance criteria 2-6).

Attacks the protected fixture tables over real connections:

- as the **runtime role** (psycopg, the role the application serves requests as), with raw SQL;
- as the **owner role** (the Django test connection), through the ORM with ``for_organization()``
  bypassed, proving that ``FORCE ROW LEVEL SECURITY`` also binds the table owner.

The database isolates in every case, independently of Django filtering.
"""

import re
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import psycopg
import pytest
from django.conf import settings
from django.db import ProgrammingError, connection, transaction
from psycopg import errors

from apps.core.tenant_context import SETTING_NAME, tenant_transaction
from apps.organizations.models import Organization
from tests.fixtures_app.models import ProtectedChild, ProtectedParent

pytestmark = pytest.mark.django_db(transaction=True)

PARENT = "fixtures_app_protectedparent"
CHILD = "fixtures_app_protectedchild"
INSERT_PARENT = (
    f"INSERT INTO {PARENT} (id, organization_id, title, created_at, updated_at) "  # noqa: S608
    "VALUES (%s, %s, %s, now(), now())"
)


@dataclass
class Rows:
    org_a: Organization
    org_b: Organization
    parent_a: ProtectedParent
    parent_b: ProtectedParent


@pytest.fixture
def rows(make_org: Any) -> Rows:
    org_a, org_b = make_org(slug="rls-a"), make_org(slug="rls-b")
    with tenant_transaction(org_a.pk):
        parent_a = ProtectedParent.objects.create(organization=org_a, title="a-1")
        ProtectedParent.objects.create(organization=org_a, title="a-2")
        ProtectedChild.objects.create(organization=org_a, parent=parent_a, label="a-child")
    with tenant_transaction(org_b.pk):
        parent_b = ProtectedParent.objects.create(organization=org_b, title="b-1")
        ProtectedChild.objects.create(organization=org_b, parent=parent_b, label="b-child")
    return Rows(org_a, org_b, parent_a, parent_b)


@pytest.fixture
def runtime(runtime_dsn: str) -> Iterator[psycopg.Connection[Any]]:
    with psycopg.connect(runtime_dsn, autocommit=True) as conn:
        yield conn


@contextmanager
def context(conn: psycopg.Connection[Any], organization: Any) -> Iterator[None]:
    """One transaction with a transaction-local tenant context (the production mechanism)."""
    with conn.transaction():
        if organization is not None:
            conn.execute("SELECT set_config(%s, %s, true)", [SETTING_NAME, str(organization)])
        yield


def titles(conn: psycopg.Connection[Any], table: str = PARENT) -> set[str]:
    column = "title" if table == PARENT else "label"
    return {row[0] for row in conn.execute(f"SELECT {column} FROM {table}").fetchall()}  # noqa: S608


def setting(conn: psycopg.Connection[Any]) -> str | None:
    row = conn.execute("SELECT current_setting(%s, true)", [SETTING_NAME]).fetchone()
    assert row is not None
    value: str | None = row[0]
    return value


# ---------------------------------------------------------------------- runtime role, raw SQL
def test_runtime_role_is_not_privileged(runtime: psycopg.Connection[Any]) -> None:
    row = runtime.execute(
        "SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user"
    ).fetchone()
    assert row == (False, False)


def test_without_context_nothing_is_readable_or_writable(
    rows: Rows, runtime: psycopg.Connection[Any]
) -> None:
    with context(runtime, None):
        assert titles(runtime) == set()
        assert titles(runtime, CHILD) == set()
        assert runtime.execute(f"UPDATE {PARENT} SET title = 'x'").rowcount == 0  # noqa: S608
        assert runtime.execute(f"DELETE FROM {CHILD}").rowcount == 0  # noqa: S608
        assert runtime.execute(f"DELETE FROM {PARENT}").rowcount == 0  # noqa: S608
    with (
        pytest.raises(errors.InsufficientPrivilege, match="row-level security"),
        context(runtime, None),
    ):
        runtime.execute(INSERT_PARENT, [uuid.uuid4(), rows.org_a.pk, "no-context"])
    with tenant_transaction(rows.org_a.pk):
        assert ProtectedParent.objects.count() == 2  # nothing was changed


def test_correct_context_reads_and_writes_only_its_rows(
    rows: Rows, runtime: psycopg.Connection[Any]
) -> None:
    with context(runtime, rows.org_a.pk):
        assert titles(runtime) == {"a-1", "a-2"}
        assert titles(runtime, CHILD) == {"a-child"}
        runtime.execute(INSERT_PARENT, [uuid.uuid4(), rows.org_a.pk, "a-3"])
        updated = runtime.execute(
            f"UPDATE {PARENT} SET title = 'a-2b' WHERE title = 'a-2'"  # noqa: S608
        ).rowcount
        assert updated == 1
        assert runtime.execute(f"DELETE FROM {PARENT} WHERE title = 'a-3'").rowcount == 1  # noqa: S608
        assert titles(runtime) == {"a-1", "a-2b"}


def test_wrong_context_cannot_reach_the_other_tenant(
    rows: Rows, runtime: psycopg.Connection[Any]
) -> None:
    a_id = rows.parent_a.pk
    with context(runtime, rows.org_b.pk):
        assert titles(runtime) == {"b-1"}
        assert runtime.execute(f"SELECT 1 FROM {PARENT} WHERE id = %s", [a_id]).fetchall() == []  # noqa: S608
        assert (
            runtime.execute(f"UPDATE {PARENT} SET title = 'x' WHERE id = %s", [a_id]).rowcount  # noqa: S608
            == 0
        )
        assert runtime.execute(f"DELETE FROM {PARENT} WHERE id = %s", [a_id]).rowcount == 0  # noqa: S608
    with (
        pytest.raises(errors.InsufficientPrivilege, match="row-level security"),
        context(runtime, rows.org_b.pk),
    ):
        runtime.execute(INSERT_PARENT, [uuid.uuid4(), rows.org_a.pk, "planted"])
    with context(runtime, rows.org_a.pk):
        assert titles(runtime) == {"a-1", "a-2"}


def test_moving_a_row_to_another_organization_fails_with_check(
    rows: Rows, runtime: psycopg.Connection[Any]
) -> None:
    with (
        pytest.raises(errors.InsufficientPrivilege, match="row-level security"),
        context(runtime, rows.org_a.pk),
    ):
        runtime.execute(
            f"UPDATE {PARENT} SET organization_id = %s WHERE id = %s",  # noqa: S608
            [rows.org_b.pk, rows.parent_a.pk],
        )
    with context(runtime, rows.org_a.pk):
        assert titles(runtime) == {"a-1", "a-2"}


def test_composite_foreign_key_rejects_a_cross_tenant_parent(
    rows: Rows, runtime: psycopg.Connection[Any]
) -> None:
    # The referential-integrity check itself bypasses RLS; the composite key still rejects it.
    with pytest.raises(errors.ForeignKeyViolation), context(runtime, rows.org_a.pk):  # noqa: PT012 - the fault spans the whole transaction
        runtime.execute("SET CONSTRAINTS ALL IMMEDIATE")
        runtime.execute(
            f"INSERT INTO {CHILD} (id, organization_id, parent_id, label, position, "  # noqa: S608
            "created_at, updated_at) VALUES (%s, %s, %s, 'x', 0, now(), now())",
            [uuid.uuid4(), rows.org_a.pk, rows.parent_b.pk],
        )


def test_upsert_cannot_read_or_update_another_tenants_row(
    rows: Rows, runtime: psycopg.Connection[Any]
) -> None:
    upsert = (
        f"INSERT INTO {PARENT} (id, organization_id, title, created_at, updated_at) "  # noqa: S608
        "VALUES (%s, %s, 'hijack', now(), now()) ON CONFLICT (id) DO "
    )
    with (
        pytest.raises(errors.InsufficientPrivilege, match="row-level security"),
        context(runtime, rows.org_b.pk),
    ):
        runtime.execute(
            upsert + "UPDATE SET title = EXCLUDED.title RETURNING title",
            [rows.parent_a.pk, rows.org_b.pk],
        )
    with context(runtime, rows.org_b.pk):
        cursor = runtime.execute(
            upsert + "NOTHING RETURNING title", [rows.parent_a.pk, rows.org_b.pk]
        )
        assert cursor.fetchall() == []
    with context(runtime, rows.org_a.pk):
        assert titles(runtime) == {"a-1", "a-2"}


def test_context_ends_with_commit_rollback_and_savepoint(
    rows: Rows, runtime: psycopg.Connection[Any]
) -> None:
    with context(runtime, rows.org_a.pk):
        assert setting(runtime) == str(rows.org_a.pk)
    assert not setting(runtime)
    assert titles(runtime) == set()

    with pytest.raises(RuntimeError), context(runtime, rows.org_a.pk):
        raise RuntimeError
    assert not setting(runtime)

    with runtime.transaction():
        # A savepoint rolled back by the error.
        with pytest.raises(RuntimeError), runtime.transaction():  # noqa: PT012 - fault spans the block
            runtime.execute("SELECT set_config(%s, %s, true)", [SETTING_NAME, str(rows.org_a.pk)])
            raise RuntimeError
        assert not setting(runtime)
        assert titles(runtime) == set()
        with runtime.transaction():  # savepoint, released: the value persists to the outer one
            runtime.execute("SELECT set_config(%s, %s, true)", [SETTING_NAME, str(rows.org_b.pk)])
        assert setting(runtime) == str(rows.org_b.pk)
    assert not setting(runtime)


def test_one_persistent_connection_serves_sequential_tenants(
    rows: Rows, runtime: psycopg.Connection[Any]
) -> None:
    with context(runtime, rows.org_a.pk):
        assert titles(runtime) == {"a-1", "a-2"}
    with context(runtime, rows.org_b.pk):
        assert titles(runtime) == {"b-1"}
    with context(runtime, None):
        assert titles(runtime) == set()
    assert titles(runtime) == set()  # autocommit statement, no context


def test_session_level_setting_would_leak_which_is_why_it_is_forbidden(
    rows: Rows, runtime: psycopg.Connection[Any]
) -> None:
    runtime.execute("SELECT set_config(%s, %s, false)", [SETTING_NAME, str(rows.org_a.pk)])
    try:
        with context(runtime, None):  # a "later request" that set nothing
            assert titles(runtime) == {"a-1", "a-2"}
    finally:
        runtime.execute("RESET app.current_organization_id")
    assert titles(runtime) == set()


def test_runtime_role_cannot_switch_row_security_off(
    rows: Rows, runtime: psycopg.Connection[Any]
) -> None:
    with (  # noqa: PT012 - the setting and the query share one transaction
        pytest.raises(errors.InsufficientPrivilege, match="row-level security"),
        context(runtime, rows.org_a.pk),
    ):
        runtime.execute("SET LOCAL row_security = off")
        runtime.execute(f"SELECT * FROM {PARENT}")  # noqa: S608


def test_malformed_context_raises_instead_of_returning_rows(
    rows: Rows, runtime: psycopg.Connection[Any]
) -> None:
    with pytest.raises(errors.InvalidTextRepresentation), context(runtime, "not-a-uuid"):
        runtime.execute(f"SELECT * FROM {PARENT}")  # noqa: S608


def test_runtime_role_cannot_truncate_or_alter_protected_tables(
    rows: Rows, runtime: psycopg.Connection[Any]
) -> None:
    for statement in (
        f"TRUNCATE {CHILD}",
        f"ALTER TABLE {PARENT} NO FORCE ROW LEVEL SECURITY",
        f"ALTER TABLE {PARENT} DISABLE ROW LEVEL SECURITY",
        f"DROP POLICY tenant_isolation ON {PARENT}",
    ):
        with pytest.raises(errors.InsufficientPrivilege):
            runtime.execute(statement)


# ---------------------------------------------------------------------- owner role, ORM
def test_owner_is_bound_by_force(rows: Rows) -> None:
    with connection.cursor() as cursor:
        cursor.execute(f"SELECT count(*) FROM {PARENT}")  # noqa: S608
        assert cursor.fetchone()[0] == 0
    assert ProtectedParent.objects.count() == 0
    with tenant_transaction(rows.org_a.pk):
        assert set(ProtectedParent.objects.values_list("title", flat=True)) == {"a-1", "a-2"}


def test_owner_without_force_bypasses_rls(rows: Rows) -> None:
    """Demonstrates the bypass FORCE prevents (on the fixture table, always rolled back)."""
    with transaction.atomic():
        with connection.cursor() as cursor:
            cursor.execute(f"ALTER TABLE {PARENT} NO FORCE ROW LEVEL SECURITY")
            cursor.execute(f"SELECT count(*) FROM {PARENT}")  # noqa: S608
            assert cursor.fetchone()[0] == 3
        transaction.set_rollback(True)
    assert ProtectedParent.objects.count() == 0  # FORCE is back


def test_orm_without_application_scoping_is_still_isolated(rows: Rows) -> None:
    """``for_organization()`` bypassed entirely: PostgreSQL alone isolates (criterion 6)."""
    with tenant_transaction(rows.org_a.pk):
        assert set(ProtectedParent.objects.values_list("title", flat=True)) == {"a-1", "a-2"}
        assert not ProtectedParent.objects.filter(organization=rows.org_b).exists()
        assert not ProtectedParent.objects.filter(pk=rows.parent_b.pk).exists()
        assert set(ProtectedChild.objects.values_list("label", flat=True)) == {"a-child"}
        assert ProtectedParent.objects.filter(pk=rows.parent_b.pk).update(title="x") == 0
        assert ProtectedChild.objects.filter(organization=rows.org_b).delete()[0] == 0
        with connection.cursor() as cursor:
            cursor.execute(f"SELECT title FROM {PARENT} ORDER BY title")  # noqa: S608
            assert [r[0] for r in cursor.fetchall()] == ["a-1", "a-2"]
        with pytest.raises(ProgrammingError, match="row-level security"), transaction.atomic():
            ProtectedParent.objects.create(organization=rows.org_b, title="planted")
        with pytest.raises(ProgrammingError, match="row-level security"), transaction.atomic():
            ProtectedParent.objects.raw(  # moving a row: bypasses the model's reassignment guard
                f"UPDATE {PARENT} SET organization_id = %s WHERE id = %s RETURNING id",  # noqa: S608
                [rows.org_b.pk, rows.parent_a.pk],
            )[0]
    with tenant_transaction(rows.org_b.pk):
        assert set(ProtectedParent.objects.values_list("title", flat=True)) == {"b-1"}


# ---------------------------------------------------------------------- forbidden patterns
SOURCE_ROOTS = ("apps", "config", "tests")
SESSION_SETTING = re.compile(
    r"set_config\([^)]*,\s*false\s*\)|\bSET\s+(SESSION\s+)?app\.current_organization_id",
    re.IGNORECASE,
)


def _sources() -> Iterator[Path]:
    base = Path(settings.BASE_DIR)
    for root in SOURCE_ROOTS:
        yield from (base / root).rglob("*.py")


# Deliberate session-level writes, each a negative test that proves a detector fires.
# Every entry names the file and the exact number of occurrences it may contain.
SESSION_SETTING_ALLOWLIST = {
    # test_request_finished_check_detects_a_leaked_context leaks the setting on purpose
    # and resets it in ``finally``.
    "tests/security/test_tenant_transaction_boundary.py": 1,
}


def test_no_session_level_tenant_settings_in_the_code_base() -> None:
    base = Path(settings.BASE_DIR).resolve()
    this_file = Path(__file__).resolve()
    found: dict[str, int] = {}
    for path in _sources():
        if path.resolve() == this_file:
            continue
        count = len(SESSION_SETTING.findall(path.read_text()))
        if count:
            found[str(path.resolve().relative_to(base))] = count
    assert found == SESSION_SETTING_ALLOWLIST


def test_only_the_tenant_context_module_writes_the_setting() -> None:
    writers = {
        path.relative_to(settings.BASE_DIR).as_posix()
        for path in _sources()
        if "set_config(" in path.read_text() and "tests" not in path.parts
    }
    assert writers == {"apps/core/tenant_context.py"}


def test_migration_helper_is_not_used_by_application_code() -> None:
    users = {
        path.relative_to(settings.BASE_DIR).as_posix()
        for path in _sources()
        if "migration_tenant_context" in path.read_text()
        and "tests" not in path.parts
        and "migrations" not in path.parts
    }
    assert users == {"apps/core/tenant_context.py"}
