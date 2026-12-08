"""Central tenant resolution for organization-scoped API views (ADR-0003 layers 1-6, ADR-0015).

Every tenant endpoint lives under ``/api/v1/organizations/{org_id}/…`` and uses
:class:`OrganizationScopedViewMixin` (enforced by the route-coverage meta-test). For each request:

1. The organization id comes **only** from the URL (``<uuid:org_id>``). A malformed id does not
   match the route (404). Headers and request bodies are never consulted.
2. The caller must be authenticated; otherwise 401, before anything about the organization is
   looked up.
3. One query resolves the caller's **active** membership in an **active** organization. An unknown
   organization, another tenant's organization, a provisioning or suspended organization, a
   suspended membership and an inactive account all produce the **same 404**, and platform
   administrators get no bypass.
4. The view's permission classes then run with ``request.membership`` available (default deny).
5. Request bodies that try to name an organization (``organization``/``organization_id``) are
   rejected with 400: the tenant comes from the URL only.
6. Querysets come from :meth:`~OrganizationScopedViewMixin.get_scoped_queryset`, and nested or
   referenced objects from :func:`get_scoped_object_or_404` /
   :class:`TenantScopedPrimaryKeyRelatedField`, which filter by the resolved organization. An id
   belonging to organization A used under organization B's URL is "not found".
"""

from contextlib import ExitStack
from typing import Any, cast

import structlog
from django.core.exceptions import ImproperlyConfigured, ValidationError
from django.db import connection, connections, transaction
from django.db.models import QuerySet
from django.http import HttpRequest
from django.http.response import HttpResponseBase
from psycopg import pq
from rest_framework import exceptions, serializers
from rest_framework.request import Request

from apps.accounts.models import User
from apps.audit import services as audit
from apps.core.api.permissions import is_authenticated
from apps.core.net import client_ip as request_client_ip
from apps.core.tenant_context import tenant_transaction

from .models import Membership, Organization
from .selectors import resolve_active_membership
from .tenancy import TENANT_FIELD, MissingTenantContextError, TenantScopedModel

ORGANIZATION_URL_KWARG = "org_id"
# Body keys that would let a client choose the tenant (layer 2).
TENANT_BODY_KEYS = frozenset({"organization", "organization_id", "org", "org_id", "tenant"})


class OrganizationScopedViewMixin:
    """Resolve and enforce the organization from the URL for every request.

    Place it **before** the project base view class::

        class ThingView(OrganizationScopedViewMixin, AemsGenericAPIView):
            tenant_model = Thing
            permission_classes = [TenantMemberReadOnly]
    """

    organization_url_kwarg = ORGANIZATION_URL_KWARG
    # A TenantScopedModel, or another model whose manager offers a fail-closed
    # ``for_organization()`` (the audit log, whose organization is nullable).
    tenant_model: Any = None

    organization: Organization
    membership: Membership
    kwargs: dict[str, Any]

    def check_permissions(self, request: Request) -> None:
        if not is_authenticated(getattr(request, "user", None)):
            # Unauthenticated: the normal checks answer 401 before any tenant lookup.
            super().check_permissions(request)  # type: ignore[misc]
            self.permission_denied(request)  # type: ignore[attr-defined]  # defensive
        self.resolve_tenant(request)
        super().check_permissions(request)  # type: ignore[misc]

    def resolve_tenant(self, request: Request) -> None:
        organization_id = self.kwargs.get(self.organization_url_kwarg)
        membership = resolve_active_membership(request.user, organization_id)
        if membership is None:
            # Platform-level event (no organization): the caller is not a member, and the
            # requested organization may not exist. Kept out of any tenant's history (ADR-0016).
            audit.record_security_event(
                "tenant.access_denied",
                actor=request.user if isinstance(request.user, User) else None,
                target_type="organization",
                target_id=organization_id,
                client_ip=request_client_ip(request),
            )
            raise exceptions.NotFound()
        self.membership = membership
        self.organization = membership.organization
        request.membership = membership  # type: ignore[attr-defined]
        request.organization = membership.organization  # type: ignore[attr-defined]
        structlog.contextvars.bind_contextvars(organization_id=str(membership.organization_id))

    def initial(self, request: Request, *args: Any, **kwargs: Any) -> None:
        super().initial(request, *args, **kwargs)  # type: ignore[misc]
        reject_tenant_body_fields(request)

    def get_scoped_queryset(self) -> QuerySet[Any]:
        if self.tenant_model is None:
            msg = f"{type(self).__name__} must set tenant_model."
            raise ImproperlyConfigured(msg)
        organization = getattr(self, "organization", None)
        if organization is None:
            msg = "Tenant context has not been resolved."
            raise MissingTenantContextError(msg)
        return cast(QuerySet[Any], self.tenant_model.objects.for_organization(organization))

    def get_queryset(self) -> QuerySet[Any]:
        return self.get_scoped_queryset()


class StreamingResponseRefused(RuntimeError):  # noqa: N818 - name fixed by ADR-0022
    """A protected view returned a streaming response (ADR-0022 §5.1 point 10).

    Streaming bodies are iterated after the tenant transaction has ended, so without tenant
    context. Protected views refuse them; the transaction rolls back and the client gets a 500.
    """


class ErrorResponseQueryRefused(RuntimeError):  # noqa: N818 - parallel to StreamingResponseRefused
    """An error response of a protected view tried to query the database while rendering.

    Error responses are rendered after the tenant transaction has rolled back, without tenant
    context (ADR-0022 §5.1 point 6), so their bodies must be fully materialized. Lazy data (a
    queryset, or a generator that queries) is refused before its SQL runs; the client gets a
    generic 500 and the cause is logged server-side.
    """


class TenantTransactionRolledBack(RuntimeError):  # noqa: N818 - parallel to StreamingResponseRefused
    """A protected handler returned a success while its transaction was marked for rollback.

    This happens when a handler catches a database error (``IntegrityError``) inside the tenant
    transaction, or calls ``transaction.set_rollback(True)``, and still returns 2xx or 3xx. Leaving
    the block would roll back silently, so the client would receive a success for an uncommitted
    change (ADR-0022 §5.1 point 7). It is raised inside the block: the transaction rolls back and
    the client gets the generic 500.
    """


class CommitCallbackRefused(RuntimeError):  # noqa: N818 - parallel to StreamingResponseRefused
    """A protected handler registered an ``on_commit()`` callback without ``robust=True``.

    A non-robust callback that raises after COMMIT turns a committed change into a 500, inviting
    a retry of an operation that already happened. Protected handlers must register
    ``transaction.on_commit(func, robust=True)``: a failing callback is then logged and the
    committed response stands (ADR-0022 §5.1 point 8). Work that must not be lost belongs in a
    transactional outbox, not in a callback. The refusal is raised inside the block, before
    COMMIT, so nothing is committed.
    """


def _commit_callback_entries() -> list[Any]:
    return list(getattr(connection, "run_on_commit", None) or [])


def _is_robust(entry: Any) -> bool:
    # Django >= 4.2 stores (savepoint ids, callable, robust); anything else is treated as fragile.
    return isinstance(entry, tuple) and len(entry) == 3 and entry[2] is True  # noqa: PLR2004


def _callback_name(entry: Any) -> str:
    func = entry[1] if isinstance(entry, tuple) and len(entry) > 1 else entry
    return getattr(func, "__qualname__", type(func).__name__)


def _transaction_failed_in_server() -> bool:
    # A database error caught around a raw cursor does not set Django's rollback flag, but
    # PostgreSQL has aborted the transaction and would turn COMMIT into a silent ROLLBACK.
    raw = getattr(connection, "connection", None)
    info = getattr(raw, "info", None)
    return info is not None and info.transaction_status == pq.TransactionStatus.INERROR


def _ensure_commit_is_safe() -> None:
    """Raise, inside the tenant transaction, if committing would mislead the client."""
    if transaction.get_rollback() or _transaction_failed_in_server():
        raise TenantTransactionRolledBack(
            "The protected transaction is marked for rollback but the handler returned a success."
        )
    fragile = sorted(_callback_name(e) for e in _commit_callback_entries() if not _is_robust(e))
    if fragile:
        raise CommitCallbackRefused(
            "Protected handlers must register on_commit() callbacks with robust=True: "
            + ", ".join(fragile)
        )


def _refuse_query(*_args: Any, **_kwargs: Any) -> Any:
    raise ErrorResponseQueryRefused(
        "Error responses of protected views are rendered without tenant context and must not "
        "query the database; materialize the data in the handler."
    )


class TenantTransactionViewMixin(OrganizationScopedViewMixin):
    """Dispatch-level tenant transaction for views of row-level-security protected models.

    ADR-0022 §5.1. Only views whose ``tenant_model`` declares ``row_level_security = True`` use it
    (route meta-test); Phase 1 views keep :class:`OrganizationScopedViewMixin` and their existing
    transaction semantics. Place it **before** the project base view class::

        class ThingView(TenantTransactionViewMixin, AemsGenericAPIView):
            tenant_model = Thing  # row_level_security = True

    Request lifecycle:

    1. ``initial()`` runs first, in autocommit and without tenant context: authentication,
       membership resolution (with its committed ``tenant.access_denied`` event), permission
       checks, throttles and tenant body-field rejection behave exactly as in Phase 1.
    2. The handler runs inside :func:`~apps.core.tenant_context.tenant_transaction` for the
       organization of the **resolved membership** (never a URL or body value).
    3. A successful response is finalized and **rendered inside the transaction**, so lazy data is
       materialized with the tenant context, then the transaction commits.
    4. A raised exception leaves the block (rollback) before ``handle_exception()`` builds the
       response; a returned status >= 400 is marked for rollback. Error responses are rendered
       after the block, without tenant context, with every database query refused
       (:class:`ErrorResponseQueryRefused`): lazy data in an error body becomes a generic 500
       instead of being evaluated outside the transaction.
    5. Before a success leaves the block, a transaction marked for rollback (a swallowed database
       error, ``set_rollback(True)``) raises :class:`TenantTransactionRolledBack`, and an
       ``on_commit()`` callback without ``robust=True`` raises :class:`CommitCallbackRefused`:
       both roll back and become a generic 500. A failure at commit is handled like any other
       exception: the rendered success body is discarded.
    6. Streaming responses are refused (:class:`StreamingResponseRefused`).

    Constraints for handlers: ``transaction.atomic(durable=True)`` (security events) cannot run
    inside the block; record security events after it. ``transaction.on_commit()`` callbacks must
    be registered with ``robust=True``, run without tenant context and must not query protected
    tables.
    """

    def __init_subclass__(cls, **kwargs: Any) -> None:
        super().__init_subclass__(**kwargs)
        model = cls.__dict__.get("tenant_model")
        if model is not None and not getattr(model, "row_level_security", False):
            msg = (
                f"{cls.__name__}: TenantTransactionViewMixin is only for views of row-level-"
                f"security protected models; {model.__name__} is not protected."
            )
            raise ImproperlyConfigured(msg)

    def dispatch(self, request: HttpRequest, *args: Any, **kwargs: Any) -> HttpResponseBase:
        view: Any = self
        view.args = args
        self.kwargs = kwargs
        drf_request = view.initialize_request(request, *args, **kwargs)
        view.request = drf_request
        view.headers = view.default_response_headers

        response: Any
        finalized = False
        try:
            view.initial(drf_request, *args, **kwargs)
            handler = self._tenant_handler(drf_request)
            with tenant_transaction(self.membership.organization_id):
                response = handler(drf_request, *args, **kwargs)
                if getattr(response, "streaming", False):
                    raise StreamingResponseRefused(
                        "Protected views cannot return streaming responses."
                    )
                if response.status_code >= 400:  # noqa: PLR2004
                    transaction.set_rollback(True)
                else:
                    response = view.finalize_response(drf_request, response, *args, **kwargs)
                    finalized = True
                    if callable(getattr(response, "render", None)) and not response.is_rendered:
                        response.render()
                    _ensure_commit_is_safe()
        except Exception as exc:
            response = view.handle_exception(exc)
            finalized = False
        if not finalized:
            response = view.finalize_response(drf_request, response, *args, **kwargs)
            try:
                self._render_without_database(response)
            except ErrorResponseQueryRefused as exc:
                response = view.handle_exception(exc)
                response = view.finalize_response(drf_request, response, *args, **kwargs)
                self._render_without_database(response)
        view.response = response
        return cast(HttpResponseBase, response)

    @staticmethod
    def _render_without_database(response: Any) -> None:
        """Render an error response after the block, refusing any database access."""
        if not callable(getattr(response, "render", None)) or response.is_rendered:
            return
        with ExitStack() as stack:
            for alias_connection in connections.all():
                stack.enter_context(alias_connection.execute_wrapper(_refuse_query))
            response.render()

    def _tenant_handler(self, request: Request) -> Any:
        view: Any = self
        method = (request.method or "").lower()
        if method in view.http_method_names:
            return getattr(view, method, view.http_method_not_allowed)
        return view.http_method_not_allowed


def reject_tenant_body_fields(request: Request) -> None:
    """Layer 2: a request body may never name the organization."""
    if request.method in ("GET", "HEAD", "OPTIONS", "DELETE"):
        return
    data = request.data
    if not hasattr(data, "keys"):
        return
    offending = sorted(TENANT_BODY_KEYS & set(data.keys()))
    if offending:
        raise exceptions.ValidationError(
            {
                key: ["The organization is taken from the URL and cannot be set in the body."]
                for key in offending
            }
        )


def get_scoped_object_or_404(
    model: type[TenantScopedModel], organization: Organization | None, **lookup: Any
) -> Any:
    """Fetch one tenant-owned object of ``organization``; anything else is 404.

    Use for every nested lookup (``…/organizations/{org_id}/things/{thing_id}/``). Malformed ids
    are 404 too, never 500.
    """
    queryset = model.objects.for_organization(organization)
    try:
        obj = queryset.filter(**lookup).first()
    except (ValidationError, ValueError, TypeError) as exc:
        raise exceptions.NotFound() from exc
    if obj is None:
        raise exceptions.NotFound()
    return obj


class TenantScopedPrimaryKeyRelatedField(serializers.PrimaryKeyRelatedField):  # type: ignore[type-arg]
    """A reference in a request body that must belong to the view's organization.

    The serializer context must contain the resolved ``organization`` (fail closed otherwise).
    Ids of other organizations are reported exactly like ids that do not exist.
    """

    def __init__(self, *, model: type[TenantScopedModel], **kwargs: Any) -> None:
        self.tenant_model = model
        super().__init__(**kwargs)

    def get_queryset(self) -> QuerySet[Any]:
        organization = self.context.get(TENANT_FIELD)
        return cast(QuerySet[Any], self.tenant_model.objects.for_organization(organization))


def tenant_serializer_context(view: OrganizationScopedViewMixin) -> dict[str, Any]:
    return {TENANT_FIELD: view.organization}


__all__ = [
    "ORGANIZATION_URL_KWARG",
    "TENANT_BODY_KEYS",
    "OrganizationScopedViewMixin",
    "StreamingResponseRefused",
    "TenantScopedPrimaryKeyRelatedField",
    "TenantTransactionViewMixin",
    "get_scoped_object_or_404",
    "reject_tenant_body_fields",
    "tenant_serializer_context",
]
