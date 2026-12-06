"""Test-only relations of ``tests.fixtures_app`` for the table inventory (ADR-0022 §11.1).

Registered through ``ROW_LEVEL_SECURITY_INVENTORY_EXTENSIONS`` in ``config.settings.test`` only.
"""

from apps.core.db.table_inventory import GLOBAL, PROTECTED, exempt

_TENANT_NOTE_REASON = (
    "Test-only fixture for the application-level isolation matrix (ADR-0015); exercises Phase 1 "
    "tenancy primitives without row-level security."
)

RELATIONS = {
    "fixtures_app_widget": GLOBAL,
    "fixtures_app_tenantnote": exempt(_TENANT_NOTE_REASON, "ADR-0015; ADR-0022 §11.3 (test only)"),
    "fixtures_app_protectedparent": PROTECTED,
    "fixtures_app_protectedchild": PROTECTED,
}

EXEMPT_TENANT_MODELS = {"fixtures_app.TenantNote": _TENANT_NOTE_REASON}
