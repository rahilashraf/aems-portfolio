"""Inventory of every relation in the application schema (ADR-0022 §11.1).

Every relation PostgreSQL holds in ``public`` (tables, partitioned tables, views, materialized
views, foreign tables) must be listed here with exactly one class:

- ``PROTECTED``: tenant-owned product table. Row-level security is enabled and forced, with the
  canonical policy (``EnableTenantRowLevelSecurity``). None exist in R1a; R2 adds the first.
- ``PHASE1_APPLICATION_SCOPED``: tenant table isolated by the application only (ADR-0022 Option
  B). The set is **frozen** at the R1a baseline: adding to it is a reviewed change to ADR-0022.
- ``GLOBAL``: not tenant-owned (users, organizations, the permission catalog, Django tables).
- ``EXEMPT``: an approved exception, with a written reason and the decision that approved it.

The inventory is checked against the **database**, not against models
(``apps.core.db.row_level_security_checks``), so tables Django creates implicitly, such as
automatic many-to-many tables, cannot be missed. A new table fails ``verify_row_level_security``
and the test suite until it is classified here.

Test-only apps register their relations through ``settings.ROW_LEVEL_SECURITY_INVENTORY_EXTENSIONS``
(dotted module paths, test settings only). An extension may add ``PROTECTED``, ``GLOBAL`` and
``EXEMPT`` relations, never ``PHASE1_APPLICATION_SCOPED`` ones, and may not reclassify a relation
listed here.
"""

from collections.abc import Mapping
from dataclasses import dataclass
from enum import StrEnum
from importlib import import_module
from typing import Any

from django.conf import settings
from django.core.exceptions import ImproperlyConfigured


class TableClass(StrEnum):
    PROTECTED = "protected"
    PHASE1_APPLICATION_SCOPED = "phase1_application_scoped"
    GLOBAL = "global"
    EXEMPT = "exempt"


@dataclass(frozen=True)
class Classification:
    table_class: TableClass
    reason: str = ""
    approved_by: str = ""


PROTECTED = Classification(TableClass.PROTECTED)
PHASE1 = Classification(TableClass.PHASE1_APPLICATION_SCOPED)
GLOBAL = Classification(TableClass.GLOBAL)


def exempt(reason: str, approved_by: str) -> Classification:
    return Classification(TableClass.EXEMPT, reason=reason, approved_by=approved_by)


# Frozen at the R1a baseline (ADR-0022 §11.1). Tenant tables isolated by the application only.
PHASE1_APPLICATION_SCOPED_TABLES = frozenset(
    {
        "organizations_membership",
        "organizations_invitation",
        "organizations_invitationrole",
        # Invitation email outbox: no organization column; reached only through its invitation.
        "organizations_invitationemail",
        "rbac_role",
        # Implicit many-to-many of rbac.Role.permissions (a role's permission set).
        "rbac_role_permissions",
        "rbac_membershiprole",
    }
)

# Reviewed SECURITY DEFINER functions in ``public`` (signature as ``regprocedure`` text). Empty in
# R1a; ADR-0022 §6 names the only planned candidate (R4, optional).
SECURITY_DEFINER_ALLOWLIST: frozenset[str] = frozenset()

RELATIONS: Mapping[str, Classification] = {
    # accounts: platform identities and authentication state.
    "accounts_user": GLOBAL,
    "accounts_user_groups": GLOBAL,
    "accounts_user_user_permissions": GLOBAL,
    "accounts_authsession": GLOBAL,
    "accounts_authbackoff": GLOBAL,
    "accounts_authratelimit": GLOBAL,
    "accounts_passwordresetoutbox": GLOBAL,
    # audit: nullable organization (platform and tenant events), append-only.
    "audit_auditlog": exempt(
        "Nullable organization for platform events; append-only with runtime-role privileges "
        "and application-scoped tenant reads.",
        "ADR-0016; ADR-0022 §9 and §11.1",
    ),
    # Django contrib (platform staff only, ADR-0005).
    "auth_group": GLOBAL,
    "auth_group_permissions": GLOBAL,
    "auth_permission": GLOBAL,
    "django_admin_log": GLOBAL,
    "django_content_type": GLOBAL,
    "django_migrations": GLOBAL,
    "django_session": GLOBAL,
    # organizations
    "organizations_organization": GLOBAL,
    "organizations_membership": PHASE1,
    "organizations_invitation": PHASE1,
    "organizations_invitationrole": PHASE1,
    "organizations_invitationemail": PHASE1,
    # rbac
    "rbac_permission": GLOBAL,
    "rbac_role": PHASE1,
    "rbac_role_permissions": PHASE1,
    "rbac_membershiprole": PHASE1,
}

EXTENSIONS_SETTING = "ROW_LEVEL_SECURITY_INVENTORY_EXTENSIONS"


def _extensions() -> list[Any]:
    paths = getattr(settings, EXTENSIONS_SETTING, ())
    return [import_module(path) for path in paths]


def registered_relations() -> dict[str, Classification]:
    """The inventory, including test-only extensions. Raises on an invalid extension."""
    relations = dict(RELATIONS)
    for module in _extensions():
        for name, classification in getattr(module, "RELATIONS", {}).items():
            if name in relations:
                msg = f"Inventory extension {module.__name__} reclassifies {name!r}."
                raise ImproperlyConfigured(msg)
            if classification.table_class is TableClass.PHASE1_APPLICATION_SCOPED:
                msg = f"Inventory extension {module.__name__} adds a Phase 1 table {name!r}."
                raise ImproperlyConfigured(msg)
            relations[name] = classification
    return relations


def exempt_tenant_models() -> dict[str, str]:
    """Test-only tenant models without row-level security (label -> reason), from extensions."""
    models: dict[str, str] = {}
    for module in _extensions():
        models.update(getattr(module, "EXEMPT_TENANT_MODELS", {}))
    return models


def protected_tables(relations: Mapping[str, Classification] | None = None) -> frozenset[str]:
    relations = registered_relations() if relations is None else relations
    return frozenset(
        name for name, item in relations.items() if item.table_class is TableClass.PROTECTED
    )


__all__ = [
    "PHASE1_APPLICATION_SCOPED_TABLES",
    "RELATIONS",
    "SECURITY_DEFINER_ALLOWLIST",
    "Classification",
    "TableClass",
    "exempt",
    "exempt_tenant_models",
    "protected_tables",
    "registered_relations",
]
