from typing import Any, ClassVar

from django.db import models

from apps.core.models import BaseModel
from apps.organizations.tenancy import TenantScopedModel


class Widget(BaseModel):
    """Concrete model built on the shared abstract base (UUIDv4 PK + timestamps)."""

    name = models.CharField(max_length=100)
    category = models.CharField(max_length=50)
    quantity = models.PositiveIntegerField(default=0)

    class Meta:
        app_label = "fixtures_app"

    def __str__(self) -> str:
        return self.name


class TenantNote(TenantScopedModel):
    """Test-only tenant resource for the isolation matrix (nested references, writes)."""

    title = models.CharField(max_length=100)
    # Must reference a note of the same organization (validated by the scoped serializer field).
    parent = models.ForeignKey("self", null=True, blank=True, on_delete=models.PROTECT)

    class Meta:
        app_label = "fixtures_app"

    def __str__(self) -> str:
        return self.title


class ProtectedParent(TenantScopedModel):
    """Test-only model protected by PostgreSQL row-level security (ADR-0022 §11.3).

    Follows the product-table template: ``row_level_security = True``, the policy created by
    ``EnableTenantRowLevelSecurity`` in the same migration, the ``organization_id`` index (from the
    tenant foreign key) and a ``(id, organization)`` unique constraint as the target of composite
    same-organization foreign keys.
    """

    row_level_security = True

    title = models.CharField(max_length=100)

    class Meta:
        app_label = "fixtures_app"
        constraints: ClassVar[list[Any]] = [
            models.UniqueConstraint(
                fields=["id", "organization"], name="fixtures_protectedparent_id_org_uniq"
            ),
        ]

    def __str__(self) -> str:
        return self.title


class ProtectedChild(TenantScopedModel):
    """Protected child of :class:`ProtectedParent`.

    The Django foreign key has no database constraint (``db_constraint=False``); the database
    enforces the reference with the composite ``(parent_id, organization_id)`` foreign key created
    in the migration, so a child can never reference another organization's parent, even though
    referential-integrity checks bypass row-level security.
    """

    row_level_security = True

    parent = models.ForeignKey(
        ProtectedParent, on_delete=models.CASCADE, related_name="children", db_constraint=False
    )
    label = models.CharField(max_length=100)
    position = models.PositiveIntegerField(default=0)

    class Meta:
        app_label = "fixtures_app"

    def __str__(self) -> str:
        return self.label
