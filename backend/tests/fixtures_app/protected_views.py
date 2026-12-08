"""Test-only endpoints of row-level-security protected models (ADR-0022 §5.1, §11.3).

They exercise :class:`~apps.organizations.scoping.TenantTransactionViewMixin` end to end: the
transaction boundary, rollback of every error outcome, rendering inside the transaction, streaming
refusal, nested ``atomic()`` blocks and ``on_commit`` callbacks.
"""

import contextlib
import io
from typing import Any

from django.db import DatabaseError, IntegrityError, connection, transaction
from django.http import FileResponse, StreamingHttpResponse
from rest_framework import exceptions, serializers, status
from rest_framework.request import Request
from rest_framework.response import Response

from apps.audit import services as audit
from apps.core.api.exceptions import ConflictError
from apps.core.api.views import AemsGenericAPIView
from apps.core.tenant_context import current_tenant, tenant_transaction
from apps.organizations.permissions import HasOrgPermission
from apps.organizations.scoping import TenantTransactionViewMixin, get_scoped_object_or_404

from .models import ProtectedChild, ProtectedParent
from .tenant_views import TestOnlyAnyMember

# Observations recorded by scenarios, read by the tests (reset by each test).
OBSERVED: dict[str, Any] = {}


class ProtectedParentSerializer(serializers.ModelSerializer[ProtectedParent]):
    class Meta:
        model = ProtectedParent
        fields = ("id", "title")
        read_only_fields = ("id",)


class ProtectedParentListView(TenantTransactionViewMixin, AemsGenericAPIView):
    tenant_model = ProtectedParent
    permission_classes = [TestOnlyAnyMember]
    serializer_class = ProtectedParentSerializer
    ordering_fields = ["title"]
    ordering = "title"

    def get(self, request: Request, org_id: Any) -> Response:
        page = self.paginate_queryset(self.filter_queryset(self.get_queryset()))
        return self.get_paginated_response(self.get_serializer(page, many=True).data)

    def post(self, request: Request, org_id: Any) -> Response:
        serializer = ProtectedParentSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        parent = ProtectedParent.objects.create(
            organization=self.organization, **serializer.validated_data
        )
        return Response(ProtectedParentSerializer(parent).data, status=status.HTTP_201_CREATED)


class ProtectedParentDetailView(TenantTransactionViewMixin, AemsGenericAPIView):
    tenant_model = ProtectedParent
    permission_classes = [TestOnlyAnyMember]
    serializer_class = ProtectedParentSerializer

    def get(self, request: Request, org_id: Any, parent_id: Any) -> Response:
        parent = get_scoped_object_or_404(ProtectedParent, self.organization, pk=parent_id)
        return Response(ProtectedParentSerializer(parent).data)

    def patch(self, request: Request, org_id: Any, parent_id: Any) -> Response:
        parent = get_scoped_object_or_404(ProtectedParent, self.organization, pk=parent_id)
        serializer = ProtectedParentSerializer(parent, data=request.data, partial=True)
        serializer.is_valid(raise_exception=True)
        serializer.save()
        return Response(serializer.data)


class ProtectedRoleRestrictedView(TenantTransactionViewMixin, AemsGenericAPIView):
    """Requires a role permission (403 from ``initial()``, before any transaction)."""

    tenant_model = ProtectedParent
    permission_classes = [HasOrgPermission]
    required_permissions = {"post": ("organization.update",)}

    def post(self, request: Request, org_id: Any) -> Response:
        ProtectedParent.objects.create(organization=self.organization, title="role-restricted")
        return Response(status=status.HTTP_201_CREATED)


def _write(view: Any, title: str) -> ProtectedParent:
    return ProtectedParent.objects.create(organization=view.organization, title=title)


class ProtectedScenarioView(TenantTransactionViewMixin, AemsGenericAPIView):
    """``POST …/protected-scenarios/<scenario>/``: one boundary behaviour per scenario."""

    tenant_model = ProtectedParent
    permission_classes = [TestOnlyAnyMember]

    def get(self, request: Request, org_id: Any, scenario: str) -> Response:
        queryset = ProtectedParent.objects.for_organization(self.organization).order_by("title")
        if scenario == "lazy-queryset":
            # Evaluated only when the response is rendered.
            return Response({"titles": queryset.values_list("title", flat=True)})
        if scenario == "lazy-unscoped":
            # Bypasses for_organization(): only row-level security filters these rows.
            unscoped = ProtectedParent.objects.order_by("title").values_list("title", flat=True)
            return Response({"titles": unscoped})
        if scenario == "lazy-generator":
            return Response({"titles": (parent.title for parent in queryset)})
        if scenario == "context":
            return Response({"tenant": str(current_tenant())})
        raise exceptions.NotFound()

    def post(self, request: Request, org_id: Any, scenario: str) -> Any:  # noqa: PLR0911, PLR0912, PLR0915 - one branch per scenario
        title = f"scenario:{scenario}"
        if scenario == "success":
            _write(self, title)
            return Response({"tenant": str(current_tenant())}, status=status.HTTP_201_CREATED)
        if scenario == "validation":
            _write(self, title)
            raise exceptions.ValidationError({"title": ["Invalid."]})
        if scenario == "object-permission":
            _write(self, title)
            raise exceptions.PermissionDenied()
        if scenario == "object-not-found":
            _write(self, title)
            get_scoped_object_or_404(
                ProtectedParent, self.organization, pk="00000000-0000-0000-0000-000000000000"
            )
        if scenario == "conflict":
            _write(self, title)
            raise ConflictError()
        if scenario in ("return-400", "return-404", "return-409", "return-500"):
            _write(self, title)
            return Response({"returned": True}, status=int(scenario.removeprefix("return-")))
        if scenario == "return-400-lazy":
            # Lazy data in an error body: evaluated only when the error response is rendered,
            # which happens after the rollback, without tenant context.
            _write(self, title)
            unscoped = ProtectedParent.objects.order_by("title").values_list("title", flat=True)
            return Response({"titles": unscoped}, status=status.HTTP_400_BAD_REQUEST)
        if scenario == "return-404-lazy":
            _write(self, title)
            queryset = ProtectedParent.objects.for_organization(self.organization)
            return Response({"titles": queryset.values_list("title", flat=True)}, status=404)
        if scenario == "return-400-generator":
            _write(self, title)

            def titles() -> Any:
                OBSERVED["generator_started"] = True
                for parent in ProtectedParent.objects.order_by("title"):
                    yield parent.title

            return Response({"titles": titles()}, status=status.HTTP_400_BAD_REQUEST)
        if scenario == "return-400-plain-generator":
            # Deferred data that needs no database access is rendered normally.
            _write(self, title)
            return Response({"codes": (code for code in ("a", "b"))}, status=400)
        if scenario == "unexpected":
            _write(self, title)
            raise RuntimeError("unexpected failure inside a protected handler")
        if scenario == "integrity":
            _write(self, title)
            raise IntegrityError("simulated integrity error")
        if scenario == "commit-failure":
            # The composite foreign key is DEFERRABLE INITIALLY DEFERRED: the dangling child is
            # only rejected at COMMIT, after the success response was rendered.
            _write(self, title)
            ProtectedChild.objects.create(
                organization=self.organization,
                parent_id="00000000-0000-0000-0000-000000000001",
                label="dangling",
            )
            return Response({"committed": True}, status=status.HTTP_201_CREATED)
        if scenario == "nested-atomic":
            _write(self, f"{title}:outer")
            with transaction.atomic():
                _write(self, f"{title}:inner")
                with transaction.atomic():
                    _write(self, f"{title}:innermost")
            return Response({"tenant": str(current_tenant())}, status=status.HTTP_201_CREATED)
        if scenario == "savepoint-rollback":
            _write(self, f"{title}:kept")
            try:
                with transaction.atomic():
                    _write(self, f"{title}:reverted")
                    raise ValueError("roll back the savepoint")
            except ValueError:
                pass
            return Response({"tenant": str(current_tenant())}, status=status.HTTP_201_CREATED)
        if scenario == "nested-same-organization":
            with tenant_transaction(self.organization.pk) as nested:
                _write(self, title)
            return Response({"nested": str(nested)}, status=status.HTTP_201_CREATED)
        if scenario == "nested-other-organization":
            _write(self, title)
            with tenant_transaction(request.data["other"]):  # pragma: no cover - raises
                _write(self, f"{title}:other")
        if scenario == "durable-event":
            _write(self, title)
            audit.record_security_event("tenant.access_denied", target_type="test")
        if scenario == "on-commit":
            _write(self, title)

            def callback() -> None:
                OBSERVED["on_commit_tenant"] = current_tenant()
                OBSERVED["on_commit_visible"] = ProtectedParent.objects.filter(title=title).count()

            transaction.on_commit(callback, robust=True)
            return Response(status=status.HTTP_201_CREATED)
        if scenario == "on-commit-robust-raises":
            _write(self, title)

            def failing_callback() -> None:
                OBSERVED["on_commit_ran"] = True
                raise RuntimeError("simulated post-commit callback failure")

            def later_callback() -> None:
                OBSERVED["later_callback_ran"] = True

            transaction.on_commit(failing_callback, robust=True)
            transaction.on_commit(later_callback, robust=True)
            return Response({"committed": True}, status=status.HTTP_201_CREATED)
        if scenario == "on-commit-not-robust":
            _write(self, title)

            def fragile_callback() -> None:  # pragma: no cover - refused before COMMIT
                OBSERVED["on_commit_ran"] = True

            transaction.on_commit(fragile_callback)
            return Response({"committed": True}, status=status.HTTP_201_CREATED)
        if scenario == "swallowed-integrity":
            # The second insert reuses the first row's primary key; the handler catches the error
            # and still claims success (R1A-007).
            first = _write(self, title)
            with contextlib.suppress(IntegrityError):
                ProtectedParent.objects.create(
                    id=first.pk, organization=self.organization, title=f"{title}:duplicate"
                )
            return Response({"ok": True}, status=status.HTTP_201_CREATED)
        if scenario == "swallowed-raw-error":
            _write(self, title)
            try:
                with connection.cursor() as cursor:
                    cursor.execute("SELECT 1 / 0")
            except DatabaseError:
                pass
            return Response({"ok": True}, status=status.HTTP_201_CREATED)
        if scenario == "explicit-set-rollback":
            _write(self, title)
            transaction.set_rollback(True)
            return Response({"ok": True}, status=status.HTTP_200_OK)
        if scenario == "streaming":
            _write(self, title)
            return StreamingHttpResponse(iter([b"a", b"b"]))
        if scenario == "file":
            _write(self, title)
            return FileResponse(io.BytesIO(b"bytes"), filename="x.txt")
        raise exceptions.NotFound()
