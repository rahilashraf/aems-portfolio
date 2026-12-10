"""Migrations of row-level security (ADR-0022 §11.5; acceptance criterion 1).

- forward, reverse and re-forward of the reader function and of protected tables, with the
  verifier clean afterwards and the runtime grants and ownership restored;
- the ``EnableTenantRowLevelSecurity`` operation: exact forward and reverse effect, refusal of
  unsafe configurations, atomic rollback when it fails, ``sqlmigrate`` output;
- the migration-only tenant-context helper.
"""

import io
from collections.abc import Iterator
from types import SimpleNamespace
from typing import Any

import pytest
from django.core.management import call_command
from django.db import connection, models, transaction
from django.db.migrations.loader import MigrationLoader
from django.db.migrations.state import ModelState, ProjectState

from apps.core.db.row_level_security import (
    CANONICAL_POLICY_EXPRESSION,
    POLICY_NAME,
    EnableTenantRowLevelSecurity,
    RowLevelSecurityConfigurationError,
)
from apps.core.db.row_level_security_checks import (
    collect_catalog,
    configured_runtime_role,
    evaluate,
)
from apps.core.tenant_context import (
    TenantContextConflict,
    TenantContextNotOutermostError,
    current_tenant,
    migration_tenant_context,
    tenant_transaction,
)
from tests.fixtures_app.models import ProtectedParent

pytestmark = pytest.mark.django_db(transaction=True)

PARENT = "fixtures_app_protectedparent"
CHILD = "fixtures_app_protectedchild"
PROTECTED = (PARENT, CHILD)


def migrate(*args: str) -> None:
    call_command("migrate", *args, verbosity=0, stdout=io.StringIO())


def table_state(table: str) -> tuple[Any, ...] | None:
    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT c.relrowsecurity, c.relforcerowsecurity, "
            "(SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid) "
            "FROM pg_class c WHERE c.relname = %s AND c.relnamespace = 'public'::regnamespace",
            [table],
        )
        row = cursor.fetchone()
    return tuple(row) if row else None


def reader_function_count() -> int:
    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT count(*) FROM pg_proc WHERE proname = 'aems_current_organization_id'"
        )
        count: int = cursor.fetchone()[0]
    return count


@pytest.fixture
def restore_schema() -> Iterator[None]:
    yield
    migrate()  # back to the leaf nodes whatever the test did
    assert evaluate(collect_catalog()) == []


# ---------------------------------------------------------------------- forward / reverse
def test_forward_reverse_and_reforward_of_protected_tables(restore_schema: None) -> None:
    assert all(table_state(t) == (True, True, 1) for t in PROTECTED)

    migrate("fixtures_app", "0002_tenantnote")  # reverses EnableTenantRowLevelSecurity first
    assert all(table_state(t) is None for t in PROTECTED)
    assert reader_function_count() == 1

    migrate("fixtures_app")
    assert all(table_state(t) == (True, True, 1) for t in PROTECTED)
    migrate("fixtures_app")  # repeated forward is a no-op
    assert evaluate(collect_catalog()) == []


def test_reverse_of_the_reader_function_follows_its_dependents(restore_schema: None) -> None:
    migrate("core", "zero")  # Django unapplies the dependent protected-table migration first
    assert reader_function_count() == 0
    assert all(table_state(t) is None for t in PROTECTED)
    found = evaluate(collect_catalog())
    assert any("expected exactly one function, found 0" in p for p in found)

    migrate()
    assert reader_function_count() == 1
    assert all(table_state(t) == (True, True, 1) for t in PROTECTED)


def test_reforward_restores_runtime_grants_and_ownership(restore_schema: None) -> None:
    migrate("fixtures_app", "0002_tenantnote")
    migrate()
    role = configured_runtime_role()
    owner = collect_catalog().owner_role
    with connection.cursor() as cursor:
        for table in PROTECTED:
            cursor.execute(
                "SELECT pg_get_userbyid(relowner), "
                "has_table_privilege(%s, oid, 'SELECT, INSERT, UPDATE, DELETE'), "
                "has_table_privilege(%s, oid, 'TRUNCATE') FROM pg_class WHERE relname = %s",
                [role, role, table],
            )
            assert cursor.fetchone() == (owner, True, False)


def test_reader_function_cannot_be_dropped_while_policies_depend_on_it() -> None:
    from django.db import InternalError  # noqa: PLC0415

    with (
        pytest.raises(InternalError, match="depend"),
        transaction.atomic(),
        connection.cursor() as cursor,
    ):
        cursor.execute("DROP FUNCTION aems_current_organization_id()")
    assert reader_function_count() == 1


# ---------------------------------------------------------------------- the operation
def leaf_state() -> ProjectState:
    loader = MigrationLoader(connection)
    return loader.project_state()


def run_forwards(operation: EnableTenantRowLevelSecurity, state: ProjectState) -> None:
    with connection.schema_editor(atomic=True) as editor:
        operation.database_forwards("fixtures_app", editor, state, state)


def test_operation_reverse_then_forward_on_an_existing_table() -> None:
    state = leaf_state()
    operation = EnableTenantRowLevelSecurity("ProtectedParent")
    with transaction.atomic():
        with connection.schema_editor(atomic=True) as editor:
            operation.database_backwards("fixtures_app", editor, state, state)
        assert table_state(PARENT) == (False, False, 0)
        run_forwards(operation, state)
        assert table_state(PARENT) == (True, True, 1)
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT polname, pg_get_expr(polqual, polrelid), "
                "pg_get_expr(polwithcheck, polrelid) FROM pg_policy "
                "WHERE polrelid = %s::regclass",
                [PARENT],
            )
            assert cursor.fetchall() == [
                (POLICY_NAME, CANONICAL_POLICY_EXPRESSION, CANONICAL_POLICY_EXPRESSION)
            ]
        transaction.set_rollback(True)


def test_failed_operation_rolls_back_the_whole_migration() -> None:
    state = leaf_state()
    with (  # noqa: PT012 - the table and the failing operation share one migration transaction
        pytest.raises(RowLevelSecurityConfigurationError, match="already has policies"),
        connection.schema_editor(atomic=True) as editor,
    ):
        editor.execute("CREATE TABLE scratch_created_before_failure (id integer)")
        EnableTenantRowLevelSecurity("ProtectedParent").database_forwards(
            "fixtures_app", editor, state, state
        )
    assert "scratch_created_before_failure" not in connection.introspection.table_names()
    assert table_state(PARENT) == (True, True, 1)


def test_non_atomic_migrations_are_refused() -> None:
    state = leaf_state()
    with (
        pytest.raises(RowLevelSecurityConfigurationError, match="atomic migration"),
        connection.schema_editor(atomic=False) as editor,
    ):
        EnableTenantRowLevelSecurity("ProtectedParent").database_forwards(
            "fixtures_app", editor, state, state
        )


def test_non_postgresql_databases_are_refused() -> None:
    editor = SimpleNamespace(connection=SimpleNamespace(vendor="sqlite"), atomic_migration=True)
    with pytest.raises(RowLevelSecurityConfigurationError, match="requires PostgreSQL"):
        EnableTenantRowLevelSecurity("ProtectedParent")._validated_table(
            editor,  # type: ignore[arg-type]
            ProtectedParent,
            require_no_policies=True,
        )


def _state_with(name: str, fields: list[tuple[str, Any]], **options: Any) -> ProjectState:
    state = leaf_state()
    state.add_model(
        ModelState(
            "fixtures_app",
            name,
            [("id", models.UUIDField(primary_key=True)), *fields],
            options={"db_table": f"scratch_{name.lower()}", **options},
        )
    )
    return state


def _organization(**kwargs: Any) -> models.ForeignKey[Any, Any]:
    return models.ForeignKey("organizations.Organization", on_delete=models.PROTECT, **kwargs)


@pytest.mark.parametrize(
    ("fields", "message"),
    [
        ([("title", models.CharField(max_length=10))], "need the 'organization' tenant field"),
        ([("organization", _organization(null=True))], "must be a non-null 'organization_id'"),
        (
            [("organization", models.ForeignKey("fixtures_app.Widget", on_delete=models.PROTECT))],
            "must reference organizations.Organization",
        ),
        (
            [
                ("organization", _organization()),
                ("widgets", models.ManyToManyField("fixtures_app.Widget")),
            ],
            "implicit many-to-many",
        ),
    ],
)
def test_model_declarations_are_validated(fields: list[tuple[str, Any]], message: str) -> None:
    state = _state_with("Scratch", fields)
    with pytest.raises(RowLevelSecurityConfigurationError, match=message):
        run_forwards(EnableTenantRowLevelSecurity("Scratch"), state)


@pytest.mark.parametrize(
    ("ddl", "message"),
    [
        (None, "does not exist"),
        ("CREATE TABLE scratch_scratch (id uuid, organization_id text NOT NULL)", "uuid NOT NULL"),
        ("CREATE TABLE scratch_scratch (id uuid, organization_id uuid)", "uuid NOT NULL"),
        (
            "CREATE TABLE scratch_scratch (id uuid, organization_id uuid NOT NULL) "
            "PARTITION BY HASH (organization_id)",
            "only ordinary tables",
        ),
        (
            f"CREATE VIEW scratch_scratch AS SELECT id, organization_id FROM {PARENT}",  # noqa: S608
            "only ordinary tables",
        ),
    ],
)
def test_catalog_state_is_validated(ddl: str | None, message: str) -> None:
    state = _state_with("Scratch", [("organization", _organization())])
    with transaction.atomic():
        if ddl:
            with connection.cursor() as cursor:
                cursor.execute(ddl)
        with pytest.raises(RowLevelSecurityConfigurationError, match=message):
            run_forwards(EnableTenantRowLevelSecurity("Scratch"), state)
        transaction.set_rollback(True)


def test_missing_reader_function_is_refused() -> None:
    state = leaf_state()
    operation = EnableTenantRowLevelSecurity("ProtectedParent")
    with transaction.atomic():
        with connection.cursor() as cursor:
            cursor.execute("DROP FUNCTION aems_current_organization_id() CASCADE")
        with pytest.raises(RowLevelSecurityConfigurationError, match="is missing"):
            run_forwards(operation, state)
        transaction.set_rollback(True)
    assert reader_function_count() == 1
    assert table_state(PARENT) == (True, True, 1)


def test_unmanaged_models_are_skipped() -> None:
    state = _state_with("Scratch", [("organization", _organization())], managed=False)
    run_forwards(EnableTenantRowLevelSecurity("Scratch"), state)  # no table, no error


def test_operation_metadata() -> None:
    operation = EnableTenantRowLevelSecurity("ProtectedParent")
    assert operation.describe() == "Enable tenant row-level security on ProtectedParent"
    assert operation.migration_name_fragment == "protectedparent_row_level_security"
    assert operation.deconstruct() == ("EnableTenantRowLevelSecurity", ["ProtectedParent"], {})
    assert operation.reversible
    assert operation.atomic
    state = leaf_state()
    before = state.clone()
    operation.state_forwards("fixtures_app", state)
    assert state.models.keys() == before.models.keys()


def test_sqlmigrate_shows_the_template_forwards_and_backwards() -> None:
    forwards = io.StringIO()
    call_command("sqlmigrate", "fixtures_app", "0003", stdout=forwards)
    text = forwards.getvalue()
    for table in PROTECTED:
        assert f'ALTER TABLE "{table}" ENABLE ROW LEVEL SECURITY' in text
        assert f'ALTER TABLE "{table}" FORCE ROW LEVEL SECURITY' in text
        assert (
            f'CREATE POLICY tenant_isolation ON "{table}" AS PERMISSIVE FOR ALL TO PUBLIC '
            "USING (organization_id = (SELECT aems_current_organization_id())) "
            "WITH CHECK (organization_id = (SELECT aems_current_organization_id()))"
        ) in text
    backwards = io.StringIO()
    call_command("sqlmigrate", "fixtures_app", "0003", backwards=True, stdout=backwards)
    reverse = backwards.getvalue()
    drop = reverse.index(f'DROP POLICY tenant_isolation ON "{CHILD}"')
    no_force = reverse.index(f'ALTER TABLE "{CHILD}" NO FORCE ROW LEVEL SECURITY')
    disable = reverse.index(f'ALTER TABLE "{CHILD}" DISABLE ROW LEVEL SECURITY')
    assert drop < no_force < disable


# ---------------------------------------------------------------------- migration helper
def test_migration_helper_sets_one_organization_at_a_time(make_org: Any) -> None:
    org_a, org_b = make_org(slug="mig-a"), make_org(slug="mig-b")
    with connection.schema_editor(atomic=True) as editor:
        for organization in (org_a, org_b):
            with migration_tenant_context(editor, organization.pk):
                assert current_tenant() == organization.pk
                ProtectedParent.objects.create(organization=organization, title=organization.slug)
            assert current_tenant() is None
    assert current_tenant() is None
    with tenant_transaction(org_a.pk):
        assert list(ProtectedParent.objects.values_list("title", flat=True)) == ["mig-a"]


def test_migration_helper_requires_an_atomic_migration(make_org: Any) -> None:
    organization = make_org(slug="mig-c")
    with (
        connection.schema_editor(atomic=False) as editor,
        pytest.raises(TenantContextNotOutermostError),
        migration_tenant_context(editor, organization.pk),
    ):
        pass  # pragma: no cover


def test_migration_helper_refuses_to_run_inside_a_tenant_transaction(make_org: Any) -> None:
    org_a, org_b = make_org(slug="mig-d"), make_org(slug="mig-e")
    editor = SimpleNamespace(connection=connection, atomic_migration=True)
    with (
        tenant_transaction(org_a.pk),
        pytest.raises(TenantContextConflict),
        migration_tenant_context(editor, org_b.pk),
    ):
        pass  # pragma: no cover
