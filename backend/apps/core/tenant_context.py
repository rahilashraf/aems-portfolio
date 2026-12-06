"""Transaction-scoped tenant context for PostgreSQL row-level security (ADR-0022 §2, §5.1).

Protected tables carry the policy ``organization_id = (SELECT aems_current_organization_id())``.
The function reads the custom setting ``app.current_organization_id``, which this module is the
**only** code path allowed to write:

- :func:`tenant_transaction` opens the **outermost** transaction on a connection, sets the setting
  transaction-locally (``set_config(..., true)``, equivalent to ``SET LOCAL``), reads it back and
  yields. PostgreSQL discards the value when the transaction commits or rolls back, so a pooled or
  persistent connection can never carry it into another request.
- Session-level settings (plain ``SET``, or ``set_config`` with ``is_local`` off) are
  **forbidden**: they would survive the transaction and leak one tenant's context into the next
  request. A test scans the code base for them.
- Nesting: inside a tenant transaction, a call for the **same** organization is a no-op (after
  verifying the current value); a call for **another** organization raises
  :class:`TenantContextConflict`. Opening a tenant transaction inside any other open transaction
  raises :class:`TenantContextNotOutermostError`: setting the context inside a savepoint would be
  reverted or kept depending on how the savepoint ends.
- The organization id passed in must come from a verified source: the membership resolved by
  ``resolve_active_membership()`` (``TenantTransactionViewMixin``), or the row being processed in
  a worker or command. Never a URL, body or header value on its own.

Migrations use :func:`migration_tenant_context` instead (``RunPython`` already runs inside the
migration transaction). It is only for migration code and must not be imported by views or services
(checked by a test).
"""

import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

from django.db import connections, transaction
from django.db.backends.base.base import BaseDatabaseWrapper

SETTING_NAME = "app.current_organization_id"

# Per-connection marker of the tenant transaction this module opened (the wrapper object is
# thread-local, so the attribute is too).
_ACTIVE_ATTRIBUTE = "_aems_tenant_context"


class TenantContextError(RuntimeError):
    """The tenant context could not be established safely."""


class TenantContextNotOutermostError(TenantContextError):
    """A tenant transaction was requested inside a transaction that it does not own."""


class TenantContextConflict(TenantContextError):  # noqa: N818 - name fixed by ADR-0022
    """A tenant transaction for another organization was requested inside a tenant transaction."""


def normalize_organization_id(organization_id: Any) -> uuid.UUID:
    """The organization id as a UUID. Anything else (including None) is refused."""
    if isinstance(organization_id, uuid.UUID):
        return organization_id
    if organization_id is None or isinstance(organization_id, bool):
        msg = "A tenant context requires an organization id."
        raise TenantContextError(msg)
    try:
        return uuid.UUID(str(organization_id))
    except (TypeError, ValueError, AttributeError) as exc:
        msg = "A tenant context requires a valid organization id."
        raise TenantContextError(msg) from exc


def current_tenant(using: str = "default") -> uuid.UUID | None:
    """The organization of the current transaction's tenant context, as PostgreSQL sees it.

    For assertions and diagnostics only; authorization never reads it back from the database.
    """
    with connections[using].cursor() as cursor:
        cursor.execute("SELECT current_setting(%s, true)", [SETTING_NAME])
        value = cursor.fetchone()[0]
    return uuid.UUID(value) if value else None


def active_tenant(using: str = "default") -> uuid.UUID | None:
    """The organization of the tenant transaction open on this connection (no query), or None."""
    active: uuid.UUID | None = getattr(connections[using], _ACTIVE_ATTRIBUTE, None)
    return active


def _set_local(connection: BaseDatabaseWrapper, value: str) -> None:
    with connection.cursor() as cursor:
        # is_local = true: the value lasts until the end of the current transaction only.
        cursor.execute("SELECT set_config(%s, %s, true)", [SETTING_NAME, value])
        cursor.execute("SELECT current_setting(%s, true)", [SETTING_NAME])
        stored = cursor.fetchone()[0]
    if (stored or "") != value:
        msg = "The tenant context could not be verified after it was set."
        raise TenantContextError(msg)


@contextmanager
def tenant_transaction(organization_id: Any, *, using: str = "default") -> Iterator[uuid.UUID]:
    """Run the block in the outermost transaction with the tenant context of ``organization_id``.

    Commits when the block exits normally (unless marked for rollback) and rolls back when it
    raises; the context ends with the transaction either way.
    """
    organization = normalize_organization_id(organization_id)
    connection = connections[using]
    active = getattr(connection, _ACTIVE_ATTRIBUTE, None)
    if active is not None:
        if not connection.in_atomic_block:  # pragma: no cover - defensive, marker is cleared
            msg = "A stale tenant context marker was found outside a transaction."
            raise TenantContextError(msg)
        if active != organization:
            msg = "A tenant transaction for another organization is already open."
            raise TenantContextConflict(msg)
        if current_tenant(using) != organization:
            msg = "The open tenant transaction no longer carries its tenant context."
            raise TenantContextError(msg)
        yield organization
        return
    if connection.in_atomic_block:
        msg = "tenant_transaction() must open the outermost transaction on the connection."
        raise TenantContextNotOutermostError(msg)
    with transaction.atomic(using=using):
        _set_local(connection, str(organization))
        setattr(connection, _ACTIVE_ATTRIBUTE, organization)
        try:
            yield organization
        finally:
            setattr(connection, _ACTIVE_ATTRIBUTE, None)


@contextmanager
def migration_tenant_context(schema_editor: Any, organization_id: Any) -> Iterator[uuid.UUID]:
    """Migration-only: the tenant context of one organization inside the migration transaction.

    For ``RunPython`` data migrations and seeding of protected tables (FORCE applies to the owner
    role). Iterate organizations explicitly and enter this once per organization. The context is
    cleared when the block exits; the migration transaction discards it in any case.
    """
    organization = normalize_organization_id(organization_id)
    connection = schema_editor.connection
    if not (getattr(schema_editor, "atomic_migration", False) and connection.in_atomic_block):
        msg = "migration_tenant_context() requires an atomic migration."
        raise TenantContextNotOutermostError(msg)
    if getattr(connection, _ACTIVE_ATTRIBUTE, None) is not None:
        msg = "migration_tenant_context() cannot run inside a tenant transaction."
        raise TenantContextConflict(msg)
    _set_local(connection, str(organization))
    try:
        yield organization
    finally:
        if not connection.needs_rollback:
            _set_local(connection, "")


def check_no_tenant_context_on_request_finished(**kwargs: Any) -> None:
    """Request-finished assertion (tests and debug builds, ADR-0022 §5.1 point 9).

    After every request: no tenant transaction is open, and the connection's setting is NULL or
    empty. Raises ``AssertionError`` on a leak. Skips connections that are closed or in a failed
    transaction (nothing can be read there, and nothing can leak from them).
    """
    for connection in connections.all(initialized_only=True):
        if getattr(connection, _ACTIVE_ATTRIBUTE, None) is not None:
            msg = f"A tenant transaction is still open on {connection.alias!r} after the request."
            raise AssertionError(msg)
        if connection.vendor != "postgresql" or connection.connection is None:
            continue
        if connection.needs_rollback or not connection.is_usable():
            continue
        with connection.cursor() as cursor:
            cursor.execute("SELECT current_setting(%s, true)", [SETTING_NAME])
            value = cursor.fetchone()[0]
        if value:
            msg = f"The tenant context is still set on {connection.alias!r} after the request."
            raise AssertionError(msg)


__all__ = [
    "SETTING_NAME",
    "TenantContextConflict",
    "TenantContextError",
    "TenantContextNotOutermostError",
    "active_tenant",
    "check_no_tenant_context_on_request_finished",
    "current_tenant",
    "migration_tenant_context",
    "normalize_organization_id",
    "tenant_transaction",
]
