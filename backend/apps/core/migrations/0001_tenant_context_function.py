"""Tenant-context reader function for PostgreSQL row-level security (ADR-0022 §2, §11.5).

``aems_current_organization_id()`` returns the organization of the current transaction's tenant
context, or NULL when none is set:

- ``current_setting(..., true)`` is NULL when the setting was never defined in the session;
- it is ``''`` after a transaction-local value expired, hence ``NULLIF``;
- a malformed value fails the ``uuid`` cast, so the statement fails closed.

It is ``SECURITY INVOKER`` (the default), ``STABLE`` and pins ``search_path`` so that no object in
another schema can shadow ``current_setting``. It is owned by the role running migrations (the
owner role). Policies created by ``EnableTenantRowLevelSecurity`` depend on it, so PostgreSQL
refuses to drop it while any protected table exists: product migrations must be reversed first.

The canonical text is duplicated in ``apps.core.db.row_level_security`` and verified against the
catalog by ``manage.py verify_row_level_security``. Never edit this migration; change the function
in a new migration and update the canonical constants in the same change.
"""

from django.db import migrations

FORWARD = """
CREATE FUNCTION aems_current_organization_id() RETURNS uuid
    LANGUAGE sql STABLE PARALLEL SAFE
    SET search_path = pg_catalog
    AS $$ SELECT NULLIF(current_setting('app.current_organization_id', true), '')::uuid $$;
"""

REVERSE = "DROP FUNCTION aems_current_organization_id();"


class Migration(migrations.Migration):
    initial = True

    dependencies: list[tuple[str, str]] = []

    operations = [migrations.RunSQL(FORWARD, REVERSE)]
