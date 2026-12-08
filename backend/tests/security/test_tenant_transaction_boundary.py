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
from django.db import connection, transaction
from psycopg.pq import TransactionStatus
from rest_framework.renderers import JSONRenderer
from rest_framework.response import Response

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
from apps.organizations import scoping
from apps.organizations.models import Organization
from apps.organizations.scoping import ErrorResponseQueryRefused, TenantTransactionViewMixin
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


@pytest.fixture
def completed_parent_reads() -> Iterator[list[str]]:
    """SELECTs on the protected parent table that actually reached the database."""
    executed: list[str] = []

    def record(execute: Any, sql: str, params: Any, many: bool, context: Any) -> Any:
        result = execute(sql, params, many, context)
        if sql.lstrip().upper().startswith("SELECT") and "fixtures_app_protectedparent" in sql:
            executed.append(sql)
        return result

    with connection.execute_wrapper(record):
        yield executed


@pytest.mark.parametrize("scenario", ["return-400-lazy", "return-404-lazy", "return-400-generator"])
def test_lazy_error_responses_are_refused_without_querying(
    world: Any, api: Callable[..., Any], scenario: str, completed_parent_reads: list[str]
) -> None:
    """R1A-005: error bodies are rendered after the rollback; lazy data must not query there."""
    api(world.alice).post(parents_url(world.org_a), {"title": "a-1"})
    api(world.bob).post(parents_url(world.org_b), {"title": "b-1"})
    completed_parent_reads.clear()

    response = api(world.alice).post(scenario_url(world.org_a, scenario))

    assert response.status_code == 500
    assert response["Content-Type"] == PROBLEM_CONTENT_TYPE
    body = response.json()
    assert body["code"] == "internal_error"
    assert body["detail"] == "An unexpected error occurred."
    assert "titles" not in body
    assert "a-1" not in response.content.decode()
    assert "b-1" not in response.content.decode()
    # The lazy query was refused before it ran: no read of the protected table completed after
    # the handler's write (the request reads nothing else from it).
    assert completed_parent_reads == []
    if scenario == "return-400-generator":
        assert protected_views.OBSERVED["generator_started"] is True  # iterated, then refused
    assert stored_titles(world.org_a) == {"a-1"}  # the handler's write rolled back
    assert stored_titles(world.org_b) == {"b-1"}
    assert_connection_clean()


def test_materialized_error_responses_render_normally(
    world: Any, api: Callable[..., Any], completed_parent_reads: list[str]
) -> None:
    """Deferred data that needs no database access, and plain error bodies, are unchanged."""
    response = api(world.alice).post(scenario_url(world.org_a, "return-400-plain-generator"))
    assert response.status_code == 400
    assert response.json() == {"codes": ["a", "b"]}
    plain = api(world.alice).post(scenario_url(world.org_a, "return-400"))
    assert plain.status_code == 400
    assert plain.json() == {"returned": True}
    raised = api(world.alice).post(scenario_url(world.org_a, "validation"))
    assert raised.status_code == 400
    assert raised["Content-Type"] == PROBLEM_CONTENT_TYPE
    assert raised.json()["errors"]
    assert completed_parent_reads == []
    assert stored_titles(world.org_a) == set()  # every write rolled back
    assert_connection_clean()


def test_error_rendering_guard_is_removed_after_rendering(world: Any) -> None:
    """The guard refuses the query while rendering and is removed afterwards."""
    response = Response({"titles": ProtectedParent.objects.values_list("title", flat=True)})
    response.accepted_renderer = JSONRenderer()
    response.accepted_media_type = "application/json"
    response.renderer_context = {}  # type: ignore[attr-defined]  # set by finalize_response
    with pytest.raises(ErrorResponseQueryRefused):
        TenantTransactionViewMixin._render_without_database(response)
    assert connection.execute_wrappers == []
    ProtectedParent.objects.count()  # queries work again once rendering is over


def test_on_commit_callbacks_run_without_tenant_context(
    world: Any, api: Callable[..., Any]
) -> None:
    assert api(world.alice).post(scenario_url(world.org_a, "on-commit")).status_code == 201
    assert protected_views.OBSERVED == {"on_commit_tenant": None, "on_commit_visible": 0}
    assert stored_titles(world.org_a) == {"scenario:on-commit"}


# ---------------------------------------------------------------------- false success (R1A-007)
@pytest.mark.parametrize(
    "scenario", ["swallowed-integrity", "swallowed-raw-error", "explicit-set-rollback"]
)
def test_a_success_over_a_rolled_back_transaction_becomes_a_500(
    world: Any, api: Callable[..., Any], scenario: str
) -> None:
    """A handler that swallows a database error, or marks the transaction for rollback, and still
    returns 2xx must not be reported as a success: nothing was committed."""
    response = api(world.alice).post(scenario_url(world.org_a, scenario))
    assert response.status_code == 500
    assert response["Content-Type"] == PROBLEM_CONTENT_TYPE
    assert b'"ok"' not in response.content
    assert stored_titles(world.org_a) == set()  # the earlier valid write was rolled back too
    assert stored_titles(world.org_b) == set()
    assert_connection_clean()


def test_the_connection_stays_isolated_after_a_refused_false_success(
    world: Any, api: Callable[..., Any]
) -> None:
    assert (
        api(world.alice).post(scenario_url(world.org_a, "swallowed-integrity")).status_code == 500
    )
    first = id(connection.connection)
    assert api(world.bob).post(parents_url(world.org_b), {"title": "beta"}).status_code == 201
    assert api(world.alice).get(scenario_url(world.org_a, "lazy-unscoped")).json() == {"titles": []}
    assert api(world.bob).get(scenario_url(world.org_b, "lazy-unscoped")).json() == {
        "titles": ["beta"]
    }
    assert id(connection.connection) == first
    assert_connection_clean()


def test_rollback_flag_is_not_cleared_to_force_a_commit(
    world: Any, api: Callable[..., Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    cleared: list[bool] = []
    original = transaction.set_rollback

    def spy(rollback: bool, using: Any = None) -> None:
        cleared.append(rollback)
        original(rollback, using)

    monkeypatch.setattr(transaction, "set_rollback", spy)
    api(world.alice).post(scenario_url(world.org_a, "explicit-set-rollback"))
    assert False not in cleared


# ---------------------------------------------------------------------- on_commit (R1A-008)
def test_a_failing_robust_callback_keeps_the_committed_success(
    world: Any, api: Callable[..., Any], caplog: pytest.LogCaptureFixture
) -> None:
    with caplog.at_level("ERROR", logger="django.db.backends.base"):
        response = api(world.alice).post(scenario_url(world.org_a, "on-commit-robust-raises"))
    assert response.status_code == 201
    assert response.json() == {"committed": True}
    assert stored_titles(world.org_a) == {"scenario:on-commit-robust-raises"}
    assert protected_views.OBSERVED == {"on_commit_ran": True, "later_callback_ran": True}
    failures = [
        r for r in caplog.records if r.exc_info and "simulated post-commit" in str(r.exc_info[1])
    ]
    assert len(failures) == 1  # logged with the traceback, not silently discarded
    assert_connection_clean()


def test_a_non_robust_callback_is_refused_before_commit(
    world: Any, api: Callable[..., Any]
) -> None:
    response = api(world.alice).post(scenario_url(world.org_a, "on-commit-not-robust"))
    assert response.status_code == 500
    assert response["Content-Type"] == PROBLEM_CONTENT_TYPE
    assert b"committed" not in response.content
    assert stored_titles(world.org_a) == set()
    assert protected_views.OBSERVED == {}  # discarded with the rollback, never run
    assert_connection_clean()


def test_isolated_reproduction_non_robust_callback_reports_failure_after_commit(
    world: Any,
) -> None:
    """Why the contract exists: outside the boundary, a non-robust callback that raises after
    COMMIT turns a committed write into an exception for the caller."""

    def failing() -> None:
        raise RuntimeError("callback failed")

    def write_and_register() -> None:
        with tenant_transaction(world.org_a.pk):
            ProtectedParent.objects.create(organization=world.org_a, title="committed")
            transaction.on_commit(failing)

    with pytest.raises(RuntimeError, match="callback failed"):
        write_and_register()
    assert stored_titles(world.org_a) == {"committed"}  # committed despite the exception
    assert_connection_clean()


def test_django_commit_hook_entries_carry_the_robust_flag(world: Any) -> None:
    """Pins the Django internals the refusal reads: ``(savepoint ids, callable, robust)``."""
    with transaction.atomic():
        transaction.on_commit(lambda: None)
        transaction.on_commit(lambda: None, robust=True)
        entries = list(connection.run_on_commit)
        assert [len(e) for e in entries] == [3, 3]
        assert [scoping._is_robust(e) for e in entries] == [False, True]
        transaction.set_rollback(True)
    assert scoping._is_robust(lambda: None) is False
    assert scoping._is_robust(((), lambda: None, 1)) is False


def test_emit_after_commit_registers_a_robust_callback(world: Any) -> None:
    from apps.core.security_events import SecurityEvent, emit_after_commit  # noqa: PLC0415

    with transaction.atomic():
        emit_after_commit(SecurityEvent(name="test.event", outcome="success"))
        assert [scoping._is_robust(e) for e in connection.run_on_commit] == [True]
        transaction.set_rollback(True)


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
