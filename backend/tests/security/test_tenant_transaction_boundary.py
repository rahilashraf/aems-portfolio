"""The request transaction boundary of protected views (ADR-0022 §5.1; acceptance criteria 4, 5, 9).

Runs through the real request stack (``tests.fixtures_app`` endpoints that use
``TenantTransactionViewMixin``) outside Django's per-test transaction, so every commit and
rollback is real. After each request, ``check_no_tenant_context_on_request_finished`` (enabled by
the test settings) also asserts that no tenant context survived it.
"""

from collections.abc import Callable, Iterator
from typing import Any

import pytest
from django.core.exceptions import ImproperlyConfigured
from django.db import connection
from psycopg.pq import TransactionStatus

from apps.audit.models import AuditLog
from apps.audit.services import record_security_event
from apps.core.problems import PROBLEM_CONTENT_TYPE
from apps.core.tenant_context import (
    SETTING_NAME,
    TenantContextConflict,
    TenantContextError,
    TenantContextNotOutermostError,
    check_no_tenant_context_on_request_finished,
    current_tenant,
    tenant_transaction,
)
from apps.organizations.models import Organization
from apps.organizations.scoping import TenantTransactionViewMixin
from apps.organizations.tenancy import TenantQuerySet
from tests.fixtures_app import protected_views
from tests.fixtures_app.models import ProtectedParent, TenantNote

pytestmark = [
    pytest.mark.django_db(transaction=True),
    pytest.mark.urls("tests.fixtures_app.urls"),
]


def scenario_url(org: Organization, scenario: str) -> str:
    return f"/test-api/organizations/{org.pk}/protected-scenarios/{scenario}/"


def parents_url(org: Organization) -> str:
    return f"/test-api/organizations/{org.pk}/protected-parents/"


def stored_titles(org: Organization) -> set[str]:
    with tenant_transaction(org.pk):
        return set(ProtectedParent.objects.values_list("title", flat=True))


def assert_connection_clean() -> None:
    assert not connection.in_atomic_block
    if connection.connection is not None:
        assert connection.connection.info.transaction_status == TransactionStatus.IDLE
    assert current_tenant() is None


@pytest.fixture
def boundary_calls(monkeypatch: pytest.MonkeyPatch) -> list[Any]:
    """Every organization id the view boundary opened a tenant transaction for."""
    calls: list[Any] = []
    original = tenant_transaction

    def spy(organization_id: Any, **kwargs: Any) -> Any:
        calls.append(organization_id)
        return original(organization_id, **kwargs)

    monkeypatch.setattr("apps.organizations.scoping.tenant_transaction", spy)
    return calls


@pytest.fixture(autouse=True)
def _reset_observations() -> Iterator[None]:
    protected_views.OBSERVED.clear()
    yield
    protected_views.OBSERVED.clear()


# ---------------------------------------------------------------------- success
def test_success_commits_and_the_context_is_gone(
    world: Any, api: Callable[..., Any], boundary_calls: list[Any]
) -> None:
    response = api(world.alice).post(scenario_url(world.org_a, "success"))
    assert response.status_code == 201
    assert response.json() == {"tenant": str(world.org_a.pk)}
    assert boundary_calls == [world.org_a.pk]
    assert stored_titles(world.org_a) == {"scenario:success"}
    assert stored_titles(world.org_b) == set()
    assert_connection_clean()


def test_list_create_and_detail_endpoints_are_isolated(world: Any, api: Callable[..., Any]) -> None:
    created = api(world.alice).post(parents_url(world.org_a), {"title": "alpha"})
    assert created.status_code == 201
    api(world.bob).post(parents_url(world.org_b), {"title": "beta"})
    listing = api(world.alice).get(parents_url(world.org_a))
    assert [item["title"] for item in listing.json()["results"]] == ["alpha"]
    detail = f"{parents_url(world.org_a)}{created.json()['id']}/"
    assert api(world.alice).get(detail).json()["title"] == "alpha"
    assert api(world.alice).patch(detail, {"title": "alpha-2"}).status_code == 200
    # Carol belongs to both organizations: A's object under B's URL is not found.
    other = f"{parents_url(world.org_b)}{created.json()['id']}/"
    assert api(world.carol).get(other).status_code == 404
    assert api(world.bob).get(detail).status_code == 404
    assert stored_titles(world.org_a) == {"alpha-2"}


def test_database_isolates_even_without_application_scoping(
    world: Any, api: Callable[..., Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Criterion 6: ``for_organization()`` disabled, PostgreSQL still returns no foreign rows."""
    api(world.alice).post(parents_url(world.org_a), {"title": "alpha"})
    other = api(world.bob).post(parents_url(world.org_b), {"title": "beta"}).json()["id"]
    monkeypatch.setattr(TenantQuerySet, "for_organization", lambda self, organization: self)
    listing = api(world.alice).get(parents_url(world.org_a))
    assert [item["title"] for item in listing.json()["results"]] == ["alpha"]
    assert api(world.alice).get(f"{parents_url(world.org_a)}{other}/").status_code == 404
    unscoped = api(world.carol).get(scenario_url(world.org_a, "lazy-unscoped"))
    assert unscoped.json() == {"titles": ["alpha"]}


# ---------------------------------------------------------------------- before the transaction
def test_unauthenticated_request_opens_no_transaction(
    world: Any, api: Callable[..., Any], boundary_calls: list[Any]
) -> None:
    assert api(None).post(scenario_url(world.org_a, "success")).status_code == 401
    assert boundary_calls == []
    assert stored_titles(world.org_a) == set()


def test_non_member_gets_404_with_committed_audit_and_no_transaction(
    world: Any, api: Callable[..., Any], boundary_calls: list[Any]
) -> None:
    response = api(world.alice).post(scenario_url(world.org_b, "success"))
    assert response.status_code == 404
    assert boundary_calls == []
    assert AuditLog.objects.filter(
        action="tenant.access_denied", target_id=str(world.org_b.pk)
    ).exists()
    assert stored_titles(world.org_b) == set()


def test_role_permission_denial_opens_no_transaction(
    world: Any, api: Callable[..., Any], boundary_calls: list[Any]
) -> None:
    url = f"/test-api/organizations/{world.org_a.pk}/protected-role-restricted/"
    assert api(world.alice).post(url).status_code == 403
    assert boundary_calls == []
    assert stored_titles(world.org_a) == set()


def test_tenant_body_fields_are_rejected_before_the_transaction(
    world: Any, api: Callable[..., Any], boundary_calls: list[Any]
) -> None:
    """The context comes from the resolved membership, never from request input (criterion 5)."""
    response = api(world.carol).post(
        parents_url(world.org_a), {"title": "x", "organization": str(world.org_b.pk)}
    )
    assert response.status_code == 400
    assert boundary_calls == []
    assert stored_titles(world.org_a) == stored_titles(world.org_b) == set()


def test_context_follows_the_resolved_membership(
    world: Any, api: Callable[..., Any], boundary_calls: list[Any]
) -> None:
    for org in (world.org_a, world.org_b):
        response = api(world.carol).get(scenario_url(org, "context"))
        assert response.json() == {"tenant": str(org.pk)}
    assert boundary_calls == [world.org_a.pk, world.org_b.pk]


# ---------------------------------------------------------------------- rollback
@pytest.mark.parametrize(
    ("scenario", "status"),
    [
        ("validation", 400),
        ("object-permission", 403),
        ("object-not-found", 404),
        ("conflict", 409),
        ("return-400", 400),
        ("return-404", 404),
        ("return-409", 409),
        ("return-500", 500),
        ("unexpected", 500),
        ("integrity", 500),
        ("nested-other-organization", 500),
        ("durable-event", 500),
        ("streaming", 500),
        ("file", 500),
    ],
)
def test_every_error_outcome_rolls_back(
    world: Any, api: Callable[..., Any], scenario: str, status: int
) -> None:
    client_kwargs = {"other": str(world.org_b.pk)}
    response = api(world.alice).post(scenario_url(world.org_a, scenario), client_kwargs)
    assert response.status_code == status
    if not scenario.startswith("return-"):
        assert response["Content-Type"] == PROBLEM_CONTENT_TYPE
    assert stored_titles(world.org_a) == set()
    assert stored_titles(world.org_b) == set()
    assert_connection_clean()


def test_commit_failure_discards_the_rendered_success(world: Any, api: Callable[..., Any]) -> None:
    response = api(world.alice).post(scenario_url(world.org_a, "commit-failure"))
    assert response.status_code == 500
    assert response["Content-Type"] == PROBLEM_CONTENT_TYPE
    assert b"committed" not in response.content
    assert stored_titles(world.org_a) == set()
    assert_connection_clean()


# ---------------------------------------------------------------------- nesting
def test_nested_atomic_blocks_commit_with_the_outer_transaction(
    world: Any, api: Callable[..., Any]
) -> None:
    response = api(world.alice).post(scenario_url(world.org_a, "nested-atomic"))
    assert response.status_code == 201
    assert response.json() == {"tenant": str(world.org_a.pk)}
    assert stored_titles(world.org_a) == {
        "scenario:nested-atomic:outer",
        "scenario:nested-atomic:inner",
        "scenario:nested-atomic:innermost",
    }


def test_savepoint_rollback_reverts_only_inner_writes_and_keeps_the_context(
    world: Any, api: Callable[..., Any]
) -> None:
    response = api(world.alice).post(scenario_url(world.org_a, "savepoint-rollback"))
    assert response.status_code == 201
    assert response.json() == {"tenant": str(world.org_a.pk)}
    assert stored_titles(world.org_a) == {"scenario:savepoint-rollback:kept"}


def test_nested_same_organization_is_a_no_op(world: Any, api: Callable[..., Any]) -> None:
    response = api(world.alice).post(scenario_url(world.org_a, "nested-same-organization"))
    assert response.status_code == 201
    assert response.json() == {"nested": str(world.org_a.pk)}
    assert stored_titles(world.org_a) == {"scenario:nested-same-organization"}


def test_nested_other_organization_raises(world: Any) -> None:
    with pytest.raises(TenantContextConflict), tenant_transaction(world.org_a.pk):  # noqa: PT012 - the fault spans the whole transaction
        ProtectedParent.objects.create(organization=world.org_a, title="outer")
        with tenant_transaction(world.org_b.pk):
            pass  # pragma: no cover
    assert stored_titles(world.org_a) == set()
    assert_connection_clean()


def test_tenant_transaction_must_be_outermost(world: Any) -> None:
    from django.db import transaction  # noqa: PLC0415

    with (
        transaction.atomic(),
        pytest.raises(TenantContextNotOutermostError),
        tenant_transaction(world.org_a.pk),
    ):
        pass  # pragma: no cover
    assert_connection_clean()


@pytest.mark.parametrize("value", [None, "", "not-a-uuid", 42, True])
def test_tenant_transaction_requires_a_valid_organization_id(value: Any) -> None:
    with pytest.raises(TenantContextError), tenant_transaction(value):
        pass  # pragma: no cover


def test_tenant_transaction_accepts_a_string_id_and_cleans_up(world: Any) -> None:
    with tenant_transaction(str(world.org_a.pk)) as organization:
        assert organization == world.org_a.pk
        assert current_tenant() == world.org_a.pk
    assert_connection_clean()


def test_durable_security_event_after_the_block_persists_despite_rollback(world: Any) -> None:
    with pytest.raises(RuntimeError, match="operation failed"), tenant_transaction(world.org_a.pk):  # noqa: PT012 - the fault spans the whole transaction
        ProtectedParent.objects.create(organization=world.org_a, title="rolled-back")
        raise RuntimeError("operation failed")
    record_security_event("tenant.access_denied", target_type="protected", target_id="x")
    assert AuditLog.objects.filter(target_type="protected").count() == 1
    assert stored_titles(world.org_a) == set()


def test_durable_security_event_inside_the_block_raises(world: Any) -> None:
    with pytest.raises(RuntimeError), tenant_transaction(world.org_a.pk):
        record_security_event("tenant.access_denied", target_type="protected")
    assert not AuditLog.objects.filter(target_type="protected").exists()


# ---------------------------------------------------------------------- rendering and callbacks
@pytest.mark.parametrize("scenario", ["lazy-queryset", "lazy-unscoped", "lazy-generator"])
def test_lazy_data_is_rendered_inside_the_transaction(
    world: Any, api: Callable[..., Any], scenario: str
) -> None:
    api(world.alice).post(parents_url(world.org_a), {"title": "a-2"})
    api(world.alice).post(parents_url(world.org_a), {"title": "a-1"})
    api(world.bob).post(parents_url(world.org_b), {"title": "b-1"})
    response = api(world.carol).get(scenario_url(world.org_a, scenario))
    assert response.status_code == 200
    assert response.json() == {"titles": ["a-1", "a-2"]}


def test_on_commit_callbacks_run_without_tenant_context(
    world: Any, api: Callable[..., Any]
) -> None:
    assert api(world.alice).post(scenario_url(world.org_a, "on-commit")).status_code == 201
    assert protected_views.OBSERVED == {"on_commit_tenant": None, "on_commit_visible": 0}
    assert stored_titles(world.org_a) == {"scenario:on-commit"}


# ---------------------------------------------------------------------- connections
def test_persistent_connection_carries_no_context_between_requests(
    world: Any, api: Callable[..., Any]
) -> None:
    api(world.alice).post(parents_url(world.org_a), {"title": "alpha"})
    api(world.bob).post(parents_url(world.org_b), {"title": "beta"})
    seen = []
    for user, org, expected in (
        (world.carol, world.org_a, ["alpha"]),
        (world.carol, world.org_b, ["beta"]),
        (world.alice, world.org_a, ["alpha"]),
    ):
        response = api(user).get(scenario_url(org, "lazy-unscoped"))
        assert response.json() == {"titles": expected}
        seen.append(id(connection.connection))
        assert_connection_clean()
    assert api(None).get(scenario_url(world.org_a, "lazy-unscoped")).status_code == 401
    seen.append(id(connection.connection))
    assert len(set(seen)) == 1  # one persistent database connection served every request
    assert_connection_clean()


def test_request_finished_check_detects_a_leaked_context(world: Any) -> None:
    with connection.cursor() as cursor:
        cursor.execute("SELECT set_config(%s, %s, false)", [SETTING_NAME, str(world.org_a.pk)])
    try:
        with pytest.raises(AssertionError, match="tenant context is still set"):
            check_no_tenant_context_on_request_finished()
    finally:
        with connection.cursor() as cursor:
            cursor.execute(f"RESET {SETTING_NAME}")
    check_no_tenant_context_on_request_finished()


def test_request_finished_check_detects_an_open_tenant_transaction(world: Any) -> None:
    with (
        tenant_transaction(world.org_a.pk),
        pytest.raises(AssertionError, match="still open"),
    ):
        check_no_tenant_context_on_request_finished()


# ---------------------------------------------------------------------- configuration
def test_mixin_refuses_models_without_row_level_security() -> None:
    with pytest.raises(ImproperlyConfigured, match="not protected"):

        class Misconfigured(TenantTransactionViewMixin):
            tenant_model = TenantNote


def test_phase1_tenant_views_keep_their_transaction_semantics(
    world: Any, api: Callable[..., Any], boundary_calls: list[Any]
) -> None:
    response = api(world.alice).post(
        f"/test-api/organizations/{world.org_a.pk}/notes/", {"title": "phase1"}
    )
    assert response.status_code == 201
    assert boundary_calls == []
    assert TenantNote.objects.filter(title="phase1").exists()
