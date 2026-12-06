"""Route meta-test for protected views (ADR-0022 §5).

Every view whose ``tenant_model`` is protected by row-level security uses
``TenantTransactionViewMixin``; no other view does, so Phase 1 transaction semantics are unchanged.
Checked over the production URLconf and the test URLconf (which adds the protected fixtures).
"""

from typing import Any

import pytest
from django.urls import URLPattern, URLResolver, get_resolver
from rest_framework.views import APIView

from apps.organizations.scoping import OrganizationScopedViewMixin, TenantTransactionViewMixin


def _views(urlconf: str) -> list[tuple[str, type[APIView]]]:
    found: list[tuple[str, type[APIView]]] = []

    def walk(patterns: list[Any], prefix: str) -> None:
        for entry in patterns:
            route = prefix + str(entry.pattern)
            if isinstance(entry, URLResolver):
                walk(entry.url_patterns, route)
            elif isinstance(entry, URLPattern):
                view = getattr(entry.callback, "view_class", None) or getattr(
                    entry.callback, "cls", None
                )
                if isinstance(view, type) and issubclass(view, APIView):
                    found.append((route, view))

    walk(get_resolver(urlconf).url_patterns, "")
    return found


def _protected(view: type[APIView]) -> bool:
    return bool(getattr(getattr(view, "tenant_model", None), "row_level_security", False))


@pytest.mark.parametrize("urlconf", ["config.urls", "tests.fixtures_app.urls"])
def test_protected_views_and_only_they_use_the_tenant_transaction_mixin(urlconf: str) -> None:
    mismatched = [
        (route, view.__name__)
        for route, view in _views(urlconf)
        if _protected(view) != issubclass(view, TenantTransactionViewMixin)
    ]
    assert mismatched == []


def test_production_routes_have_no_protected_views_in_r1a() -> None:
    views = _views("config.urls")
    assert any(issubclass(view, OrganizationScopedViewMixin) for _, view in views)
    assert not any(issubclass(view, TenantTransactionViewMixin) for _, view in views)


def test_fixture_routes_exercise_the_mixin() -> None:
    protected = {route for route, view in _views("tests.fixtures_app.urls") if _protected(view)}
    assert protected == {
        "test-api/organizations/<uuid:org_id>/protected-parents/",
        "test-api/organizations/<uuid:org_id>/protected-parents/<str:parent_id>/",
        "test-api/organizations/<uuid:org_id>/protected-role-restricted/",
        "test-api/organizations/<uuid:org_id>/protected-scenarios/<str:scenario>/",
    }
