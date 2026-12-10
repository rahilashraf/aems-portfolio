"""The row-level security template and its migration operation (ADR-0022 §4, §11.5).

:class:`EnableTenantRowLevelSecurity` is the **only** supported way to protect a table. Use it in
the same (atomic) migration that creates the table, after the table's own operations::

    operations = [
        migrations.CreateModel(name="Thing", fields=[...]),
        EnableTenantRowLevelSecurity("Thing"),
    ]

with ``("core", "0001_tenant_context_function")`` among the migration's dependencies.

Forward, it runs ``ENABLE`` and ``FORCE ROW LEVEL SECURITY`` and creates the single canonical
``tenant_isolation`` policy (``FOR ALL TO PUBLIC`` with both ``USING`` and ``WITH CHECK``). Reverse,
it drops the policy, then ``NO FORCE``, then ``DISABLE``. It refuses configurations that cannot be
protected safely: non-PostgreSQL databases, non-atomic migrations, models without the
``organization`` tenant field (non-null, referencing ``organizations.Organization``), implicit
many-to-many fields, missing tables, tables whose tenant column is not ``uuid NOT NULL``,
partitioned tables or views, tables that already have policies, and databases without the reader
function. Unmanaged and proxy models are skipped, like every Django schema operation.

The model must also carry the companion safeguards that RLS does not provide (checked by
``verify_row_level_security``): an index leading with ``organization_id`` and composite
``(id, organization_id)`` foreign keys for every reference to another protected table.
"""

from typing import Any

from django.core.exceptions import FieldDoesNotExist
from django.db import migrations
from django.db.backends.base.schema import BaseDatabaseSchemaEditor
from django.db.migrations.state import ProjectState

POLICY_NAME = "tenant_isolation"
TENANT_COLUMN = "organization_id"
TENANT_FIELD = "organization"
READER_FUNCTION = "aems_current_organization_id"
MODEL_FLAG = "row_level_security"

# The policy predicate as written in the template. The sub-select makes PostgreSQL evaluate the
# reader function once per statement (an InitPlan) instead of once per row.
POLICY_PREDICATE_SQL = f"{TENANT_COLUMN} = (SELECT {READER_FUNCTION}())"

# The same predicate as PostgreSQL deparses it (pg_get_expr). Verified against a freshly created
# policy by the test suite, so a PostgreSQL upgrade that changes the normalised form fails loudly.
CANONICAL_POLICY_EXPRESSION = (
    f"({TENANT_COLUMN} = ( SELECT {READER_FUNCTION}() AS {READER_FUNCTION}))"
)

# The reader function as created by core.0001_tenant_context_function.
READER_FUNCTION_BODY = (
    " SELECT NULLIF(current_setting('app.current_organization_id', true), '')::uuid "
)
READER_FUNCTION_CONFIG = ("search_path=pg_catalog",)


class RowLevelSecurityConfigurationError(ValueError):
    """The table cannot be protected with the canonical template."""


def forward_statements(quoted_table: str) -> list[str]:
    return [
        f"ALTER TABLE {quoted_table} ENABLE ROW LEVEL SECURITY",
        f"ALTER TABLE {quoted_table} FORCE ROW LEVEL SECURITY",
        (
            f"CREATE POLICY {POLICY_NAME} ON {quoted_table} AS PERMISSIVE FOR ALL TO PUBLIC "
            f"USING ({POLICY_PREDICATE_SQL}) WITH CHECK ({POLICY_PREDICATE_SQL})"
        ),
    ]


def reverse_statements(quoted_table: str) -> list[str]:
    return [
        f"DROP POLICY {POLICY_NAME} ON {quoted_table}",
        f"ALTER TABLE {quoted_table} NO FORCE ROW LEVEL SECURITY",
        f"ALTER TABLE {quoted_table} DISABLE ROW LEVEL SECURITY",
    ]


class EnableTenantRowLevelSecurity(migrations.operations.base.Operation):
    """Protect a tenant model's table with the canonical policy (reversible)."""

    reversible = True
    reduces_to_sql = True
    # The operation must run in the same transaction as the table it protects.
    atomic = True

    def __init__(self, model_name: str) -> None:
        self.model_name = model_name

    def deconstruct(self) -> tuple[str, list[Any], dict[str, Any]]:
        return (type(self).__qualname__, [self.model_name], {})

    def state_forwards(self, app_label: str, state: ProjectState) -> None:
        """Database-only operation: the model state is unchanged."""

    def database_forwards(
        self,
        app_label: str,
        schema_editor: BaseDatabaseSchemaEditor,
        from_state: ProjectState,
        to_state: ProjectState,
    ) -> None:
        model = to_state.apps.get_model(app_label, self.model_name)
        if not self.allow_migrate_model(schema_editor.connection.alias, model):
            return
        table = self._validated_table(schema_editor, model, require_no_policies=True)
        for statement in forward_statements(schema_editor.quote_name(table)):
            schema_editor.execute(statement)

    def database_backwards(
        self,
        app_label: str,
        schema_editor: BaseDatabaseSchemaEditor,
        from_state: ProjectState,
        to_state: ProjectState,
    ) -> None:
        model = from_state.apps.get_model(app_label, self.model_name)
        if not self.allow_migrate_model(schema_editor.connection.alias, model):
            return
        table = self._validated_table(schema_editor, model, require_no_policies=False)
        for statement in reverse_statements(schema_editor.quote_name(table)):
            schema_editor.execute(statement)

    def describe(self) -> str:
        return f"Enable tenant row-level security on {self.model_name}"

    @property
    def migration_name_fragment(self) -> str:
        return f"{self.model_name.lower()}_row_level_security"

    # ------------------------------------------------------------------ validation
    def _validated_table(
        self, schema_editor: BaseDatabaseSchemaEditor, model: Any, *, require_no_policies: bool
    ) -> str:
        connection = schema_editor.connection
        name = f"{model._meta.label}"
        if connection.vendor != "postgresql":
            msg = f"{name}: row-level security requires PostgreSQL."
            raise RowLevelSecurityConfigurationError(msg)
        if not getattr(schema_editor, "atomic_migration", False):
            msg = f"{name}: EnableTenantRowLevelSecurity must run in an atomic migration."
            raise RowLevelSecurityConfigurationError(msg)
        # Unmanaged and proxy models never reach this point: allow_migrate_model() skips them.
        self._check_model_declaration(model)
        table: str = model._meta.db_table
        if not schema_editor.collect_sql:
            self._check_catalog(connection, table, require_no_policies=require_no_policies)
        return table

    def _check_model_declaration(self, model: Any) -> None:
        name = model._meta.label
        try:
            field = model._meta.get_field(TENANT_FIELD)
        except FieldDoesNotExist as exc:
            msg = f"{name}: protected models need the {TENANT_FIELD!r} tenant field."
            raise RowLevelSecurityConfigurationError(msg) from exc
        if getattr(field, "column", None) != TENANT_COLUMN or getattr(field, "null", True):
            msg = f"{name}: the tenant column must be a non-null {TENANT_COLUMN!r}."
            raise RowLevelSecurityConfigurationError(msg)
        related = getattr(field, "related_model", None)
        if related is None or getattr(related._meta, "label_lower", "") != (
            "organizations.organization"
        ):
            msg = f"{name}: {TENANT_FIELD!r} must reference organizations.Organization."
            raise RowLevelSecurityConfigurationError(msg)
        for m2m in model._meta.local_many_to_many:
            if m2m.remote_field.through._meta.auto_created:
                msg = (
                    f"{name}.{m2m.name}: protected models cannot use implicit many-to-many "
                    "tables; declare an explicit, protected through model."
                )
                raise RowLevelSecurityConfigurationError(msg)

    def _check_catalog(self, connection: Any, table: str, *, require_no_policies: bool) -> None:
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT c.oid, c.relkind FROM pg_class c "
                "JOIN pg_namespace n ON n.oid = c.relnamespace "
                "WHERE n.nspname = current_schema() AND c.relname = %s",
                [table],
            )
            row = cursor.fetchone()
            if row is None:
                msg = f"{table}: the table does not exist."
                raise RowLevelSecurityConfigurationError(msg)
            oid, relkind = row
            if relkind != "r":
                msg = f"{table}: only ordinary tables can be protected (relkind {relkind!r})."
                raise RowLevelSecurityConfigurationError(msg)
            cursor.execute(
                "SELECT format_type(atttypid, atttypmod), attnotnull FROM pg_attribute "
                "WHERE attrelid = %s AND attname = %s AND NOT attisdropped",
                [oid, TENANT_COLUMN],
            )
            column = cursor.fetchone()
            if column is None or column[0] != "uuid" or not column[1]:
                msg = f"{table}: {TENANT_COLUMN} must be a uuid NOT NULL column."
                raise RowLevelSecurityConfigurationError(msg)
            if require_no_policies:
                cursor.execute("SELECT count(*) FROM pg_policy WHERE polrelid = %s", [oid])
                if cursor.fetchone()[0]:
                    msg = f"{table}: the table already has policies; refusing to add another."
                    raise RowLevelSecurityConfigurationError(msg)
            cursor.execute(
                "SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace "
                "WHERE p.proname = %s AND n.nspname = current_schema() AND p.pronargs = 0",
                [READER_FUNCTION],
            )
            if cursor.fetchone()[0] != 1:
                msg = (
                    f"{table}: {READER_FUNCTION}() is missing; depend on "
                    "core.0001_tenant_context_function."
                )
                raise RowLevelSecurityConfigurationError(msg)


__all__ = [
    "CANONICAL_POLICY_EXPRESSION",
    "MODEL_FLAG",
    "POLICY_NAME",
    "POLICY_PREDICATE_SQL",
    "READER_FUNCTION",
    "READER_FUNCTION_BODY",
    "READER_FUNCTION_CONFIG",
    "TENANT_COLUMN",
    "EnableTenantRowLevelSecurity",
    "RowLevelSecurityConfigurationError",
    "forward_statements",
    "reverse_statements",
]
