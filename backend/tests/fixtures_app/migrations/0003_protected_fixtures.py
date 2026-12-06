"""Test-only protected fixture tables (ADR-0022 §11.3, §11.5).

Follows the product-table template in one atomic migration: create the tables, the composite
same-organization foreign key, then ``EnableTenantRowLevelSecurity`` for each table. Depends on the
reader-function migration.
"""

import uuid

import django.db.models.deletion
from django.db import migrations, models

from apps.core.db.row_level_security import EnableTenantRowLevelSecurity

COMPOSITE_FOREIGN_KEY = """
ALTER TABLE fixtures_app_protectedchild
    ADD CONSTRAINT fixtures_protectedchild_parent_same_org_fk
    FOREIGN KEY (parent_id, organization_id)
    REFERENCES fixtures_app_protectedparent (id, organization_id)
    DEFERRABLE INITIALLY DEFERRED;
"""
DROP_COMPOSITE_FOREIGN_KEY = """
ALTER TABLE fixtures_app_protectedchild
    DROP CONSTRAINT fixtures_protectedchild_parent_same_org_fk;
"""


class Migration(migrations.Migration):

    dependencies = [
        ("fixtures_app", "0002_tenantnote"),
        ("organizations", "0004_invitation_safeguards"),
        ("core", "0001_tenant_context_function"),
    ]

    operations = [
        migrations.CreateModel(
            name="ProtectedParent",
            fields=[
                (
                    "id",
                    models.UUIDField(
                        default=uuid.uuid4,
                        editable=False,
                        primary_key=True,
                        serialize=False,
                    ),
                ),
                ("created_at", models.DateTimeField(auto_now_add=True, db_index=True)),
                ("updated_at", models.DateTimeField(auto_now=True)),
                ("title", models.CharField(max_length=100)),
                (
                    "organization",
                    models.ForeignKey(
                        editable=False,
                        on_delete=django.db.models.deletion.PROTECT,
                        related_name="+",
                        to="organizations.organization",
                    ),
                ),
            ],
        ),
        migrations.CreateModel(
            name="ProtectedChild",
            fields=[
                (
                    "id",
                    models.UUIDField(
                        default=uuid.uuid4,
                        editable=False,
                        primary_key=True,
                        serialize=False,
                    ),
                ),
                ("created_at", models.DateTimeField(auto_now_add=True, db_index=True)),
                ("updated_at", models.DateTimeField(auto_now=True)),
                ("label", models.CharField(max_length=100)),
                ("position", models.PositiveIntegerField(default=0)),
                (
                    "organization",
                    models.ForeignKey(
                        editable=False,
                        on_delete=django.db.models.deletion.PROTECT,
                        related_name="+",
                        to="organizations.organization",
                    ),
                ),
                (
                    "parent",
                    models.ForeignKey(
                        db_constraint=False,
                        on_delete=django.db.models.deletion.CASCADE,
                        related_name="children",
                        to="fixtures_app.protectedparent",
                    ),
                ),
            ],
        ),
        migrations.AddConstraint(
            model_name="protectedparent",
            constraint=models.UniqueConstraint(
                fields=("id", "organization"),
                name="fixtures_protectedparent_id_org_uniq",
            ),
        ),
        migrations.RunSQL(COMPOSITE_FOREIGN_KEY, DROP_COMPOSITE_FOREIGN_KEY),
        EnableTenantRowLevelSecurity("ProtectedParent"),
        EnableTenantRowLevelSecurity("ProtectedChild"),
    ]
