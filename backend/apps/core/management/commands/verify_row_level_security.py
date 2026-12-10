"""Verify PostgreSQL row-level security against the catalog (ADR-0022 §10, §11.2).

Run after every ``migrate`` (CI, deployment pre-flight) with the application's runtime
``DATABASE_URL``: the connection it reads the catalog on must *be* the runtime role
(``session_user`` and ``current_user``), so it fails closed when run with the owner's or another
role's credentials, and cannot pass while the application connects as a more privileged role. It
reads the catalogs only and fails, listing every problem, if:

- a relation of the application schema is missing from the table inventory, or classified unsafely;
- a protected table lacks enabled or forced row-level security, the single canonical
  ``tenant_isolation`` policy, its ``organization_id`` index or composite same-organization
  foreign keys, is owned by the wrong role, or grants the runtime role ``TRUNCATE``, ``TRIGGER``
  or ``REFERENCES``;
- a view over a protected table lacks ``security_invoker``, or a materialized view covers one;
- the runtime role is a superuser, has ``BYPASSRLS``, ``CREATEROLE``, ``CREATEDB`` or
  ``REPLICATION``, belongs (inherited or through ``SET ROLE``) to the owner, a superuser, bypass or
  replication role or a privileged predefined role, has ``CREATE`` on the database (it could create
  schemas) or ``CREATE`` on any application schema (``TEMPORARY`` is deliberately not checked; see
  ADR-0022, R1A-012);
- the owner role is missing, a superuser, has ``BYPASSRLS``, ``CREATEROLE`` or ``REPLICATION``, or
  belongs to such a role;
- the reader function ``aems_current_organization_id()`` differs from the canonical definition, an
  unreviewed ``SECURITY DEFINER`` function exists in any application schema, or a view outside
  ``public`` reads from it.

``--runtime-role`` overrides ``DJANGO_DB_RUNTIME_ROLE`` (the role whose privileges are checked).
"""

from typing import Any

from django.core.management.base import BaseCommand, CommandError, CommandParser

from apps.core.db.row_level_security_checks import collect_catalog, evaluate
from apps.core.db.table_inventory import protected_tables, registered_relations


class Command(BaseCommand):
    help = "Verify row-level security, the table inventory and runtime-role safety."

    def add_arguments(self, parser: CommandParser) -> None:
        parser.add_argument("--database", default="default")
        parser.add_argument("--runtime-role", default=None)

    def handle(self, *args: Any, **options: Any) -> None:
        relations = registered_relations()
        snapshot = collect_catalog(options["database"], options["runtime_role"])
        problems = evaluate(snapshot, relations, require_runtime_connection=True)
        if problems:
            raise CommandError("Row-level security is unsafe:\n- " + "\n- ".join(problems))
        self.stdout.write(
            f"OK: {len(snapshot.relations)} relations classified; "
            f"{len(protected_tables(relations))} protected tables match the canonical policy; "
            f"connected as runtime role {snapshot.runtime_role_name}, which cannot bypass "
            "row-level security."
        )
