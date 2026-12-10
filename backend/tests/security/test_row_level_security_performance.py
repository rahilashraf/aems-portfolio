"""Performance of row-level security (ADR-0022 §11.6; acceptance criterion 8).

**Blocking, deterministic:**

- every protected table has a valid index leading with ``organization_id`` (also a catalog check);
- the policy's reader function is evaluated once per statement, as an InitPlan, never as a per-row
  filter;
- the predicate's operator (``uuid = uuid``) is leakproof, so the planner may push it into index
  conditions.

**Blocking for plan shape on a realistic fixture:** 50 organizations, one holding most of the rows
(about 200,000 rows in each fixture table), then ``ANALYZE``. As the runtime role, the
representative queries of a typical tenant (paginated list with ordering, primary-key lookup,
parent-child join) use an index whose condition includes ``organization_id``.

**Reported, never blocking:** ``EXPLAIN (ANALYZE, BUFFERS)`` timings of three shapes:

- *RLS only*: the query has no ``organization_id`` predicate; the policy supplies
  ``organization_id = $InitPlan``, a value unknown at plan time, so the planner uses a generic
  row estimate (rows / distinct organizations) for every tenant;
- *RLS + application filter*: the production shape, since ``for_organization()`` stays mandatory
  and adds a literal ``organization_id``, which lets the planner use the tenant's statistics;
- *application-only baseline*: the owner with FORCE lifted in a rolled-back transaction and the
  same literal filter.

Review finding R1A-006 showed that differences between the first and the other two come from the
plan-time row estimate, not from evaluating the policy (see ADR-0022, implementation notes).
The ratio compares the production shape with the baseline. Written to the CI job summary when
``GITHUB_STEP_SUMMARY`` is set, and printed. No timing threshold is asserted: ADR-0022 leaves the
threshold to review.
"""

import json
import os
import time
from collections.abc import Iterator
from dataclasses import dataclass
from typing import Any

import psycopg
import pytest
from django.db import connection, transaction

from apps.core.tenant_context import SETTING_NAME, tenant_transaction
from apps.organizations.models import Organization
from tests.fixtures_app.models import ProtectedParent

pytestmark = pytest.mark.django_db(transaction=True)

PARENT = "fixtures_app_protectedparent"
CHILD = "fixtures_app_protectedchild"
ORGANIZATIONS = 50
LARGE_TENANT_ROWS = 151_000
SMALL_TENANT_ROWS = 1_000
READER = "aems_current_organization_id"

QUERIES = {
    "list (ordered, paginated)": (
        f"SELECT id, title FROM {PARENT} ORDER BY title LIMIT 20 OFFSET 20",  # noqa: S608
        [],
    ),
    "lookup by primary key": (f"SELECT * FROM {PARENT} WHERE id = %s", ["pk"]),  # noqa: S608
    "parent-child join": (
        f"SELECT p.title, c.label FROM {PARENT} p JOIN {CHILD} c "  # noqa: S608
        "ON c.parent_id = p.id AND c.organization_id = p.organization_id "
        "ORDER BY p.title, c.position LIMIT 50",
        [],
    ),
}
APPLICATION_FILTER = {
    "list (ordered, paginated)": (
        f"SELECT id, title FROM {PARENT} WHERE organization_id = %s "  # noqa: S608
        "ORDER BY title LIMIT 20 OFFSET 20",
        ["org"],
    ),
    "lookup by primary key": (
        f"SELECT * FROM {PARENT} WHERE id = %s AND organization_id = %s",  # noqa: S608
        ["pk", "org"],
    ),
    "parent-child join": (
        f"SELECT p.title, c.label FROM {PARENT} p JOIN {CHILD} c "  # noqa: S608
        "ON c.parent_id = p.id AND c.organization_id = p.organization_id "
        "WHERE p.organization_id = %s ORDER BY p.title, c.position LIMIT 50",
        ["org"],
    ),
}


def plan_nodes(plan: dict[str, Any]) -> Iterator[dict[str, Any]]:
    yield plan
    for child in plan.get("Plans", []):
        yield from plan_nodes(child)


def explain(cursor: Any, sql: str, params: list[Any], *, analyze: bool = False) -> dict[str, Any]:
    options = "ANALYZE, BUFFERS, FORMAT JSON" if analyze else "FORMAT JSON"
    cursor.execute(f"EXPLAIN ({options}) {sql}", params)
    raw = cursor.fetchone()[0]
    document = raw if isinstance(raw, list) else json.loads(raw)
    result: dict[str, Any] = document[0]
    return result


def assert_single_init_plan(plan: dict[str, Any]) -> None:
    nodes = list(plan_nodes(plan))
    assert any(node.get("Parent Relationship") == "InitPlan" for node in nodes)
    for node in nodes:
        for key in ("Filter", "Index Cond", "Recheck Cond", "Join Filter", "Hash Cond"):
            assert READER not in node.get(key, ""), f"per-row evaluation in {key}: {node}"


def _index_conditions(node: dict[str, Any]) -> Iterator[str]:
    """Index conditions applied to the relation scanned by ``node`` (plain or bitmap scans)."""
    if "Index Cond" in node:
        yield node["Index Cond"]
    if node["Node Type"] == "Bitmap Heap Scan":
        for child in plan_nodes(node):
            if child is not node and "Index Cond" in child:
                yield child["Index Cond"]


def organization_index_used(plan: dict[str, Any], table: str) -> bool:
    return any(
        node.get("Relation Name") == table
        and any("organization_id" in condition for condition in _index_conditions(node))
        for node in plan_nodes(plan)
    )


def scan_summary(plan: dict[str, Any]) -> str:
    """Compact description of how each relation is scanned, for the report."""
    scans = []
    for node in plan_nodes(plan):
        relation = node.get("Relation Name")
        if relation:
            short = relation.removeprefix("fixtures_app_protected")
            index = next(
                (c.get("Index Name") for c in plan_nodes(node) if c.get("Index Name")), None
            )
            scans.append(f"{node['Node Type']} {short}" + (f" ({index})" if index else ""))
    return "; ".join(scans)


def any_index_used(plan: dict[str, Any], table: str) -> bool:
    return any(
        node.get("Relation Name") == table and any(_index_conditions(node))
        for node in plan_nodes(plan)
    )


# ---------------------------------------------------------------------- deterministic checks
def test_reader_function_is_an_init_plan_and_the_operator_is_leakproof(make_org: Any) -> None:
    organization = make_org(slug="perf-small")
    with tenant_transaction(organization.pk):
        ProtectedParent.objects.create(organization=organization, title="t")
        with connection.cursor() as cursor:
            for sql, params in QUERIES.values():
                values = [ProtectedParent.objects.get().pk if p == "pk" else p for p in params]
                assert_single_init_plan(explain(cursor, sql, values)["Plan"])
            cursor.execute("SELECT proleakproof FROM pg_proc WHERE oid = 'uuid_eq'::regproc")
            assert cursor.fetchone() == (True,)


# ---------------------------------------------------------------------- realistic fixture
@dataclass
class Dataset:
    large: Organization
    small: list[Organization]


def _populate(organization: Organization, rows: int) -> None:
    with transaction.atomic(), connection.cursor() as cursor:
        cursor.execute("SELECT set_config(%s, %s, true)", [SETTING_NAME, str(organization.pk)])
        cursor.execute(
            f"INSERT INTO {PARENT} (id, organization_id, title, created_at, updated_at) "  # noqa: S608
            "SELECT gen_random_uuid(), %s, 'title-' || lpad(n::text, 7, '0'), now(), now() "
            "FROM generate_series(1, %s) AS n",
            [organization.pk, rows],
        )
        cursor.execute(
            f"INSERT INTO {CHILD} (id, organization_id, parent_id, label, position, "  # noqa: S608
            "created_at, updated_at) "
            f"SELECT gen_random_uuid(), organization_id, id, 'child', 0, now(), now() FROM {PARENT}"
        )


@pytest.fixture
def dataset(make_org: Any) -> Dataset:
    organizations = [make_org(slug=f"perf-{n:02d}") for n in range(ORGANIZATIONS)]
    large, small = organizations[0], organizations[1:]
    _populate(large, LARGE_TENANT_ROWS)
    for organization in small:
        _populate(organization, SMALL_TENANT_ROWS)
    with connection.cursor() as cursor:
        cursor.execute(f"ANALYZE {PARENT}")
        cursor.execute(f"ANALYZE {CHILD}")
    return Dataset(large, small)


def _parameters(params: list[str], pk: Any, organization: Organization) -> list[Any]:
    return [pk if p == "pk" else organization.pk for p in params]


def _any_parent(cursor: Any, organization: Organization) -> Any:
    cursor.execute(
        f"SELECT id FROM {PARENT} WHERE organization_id = %s ORDER BY title LIMIT 1",  # noqa: S608
        [organization.pk],
    )
    return cursor.fetchone()[0]


def test_representative_plans_use_the_organization_index(
    dataset: Dataset, runtime_dsn: str
) -> None:
    with psycopg.connect(runtime_dsn) as runtime, runtime.cursor() as cursor:
        for tenant in (dataset.small[0], dataset.small[-1]):
            cursor.execute("SELECT set_config(%s, %s, true)", [SETTING_NAME, str(tenant.pk)])
            pk = _any_parent(cursor, tenant)
            plans = {
                name: explain(cursor, sql, _parameters(params, pk, tenant))["Plan"]
                for name, (sql, params) in QUERIES.items()
            }
            for plan in plans.values():
                assert_single_init_plan(plan)
            shapes = json.dumps(plans, indent=1)
            assert organization_index_used(plans["list (ordered, paginated)"], PARENT), shapes
            assert any_index_used(plans["lookup by primary key"], PARENT), shapes
            join = plans["parent-child join"]
            assert organization_index_used(join, PARENT), shapes
            assert any_index_used(join, CHILD), shapes
            cursor.execute(f"SELECT count(*) FROM {PARENT}")  # noqa: S608
            assert cursor.fetchone() == (SMALL_TENANT_ROWS,)
            runtime.rollback()


def test_timing_comparison_is_reported(dataset: Dataset, runtime_dsn: str) -> None:
    """Reported only (ADR-0022 §11.6): never fails on timing."""
    lines = [
        "### Row-level security: query timings (reported, not blocking)",
        "",
        f"Fixture: {ORGANIZATIONS} organizations, "
        f"{LARGE_TENANT_ROWS + SMALL_TENANT_ROWS * (ORGANIZATIONS - 1):,} rows per table.",
        "",
        "| Tenant | Query | RLS only (ms) | RLS + application filter (ms) "
        "| Application-only baseline (ms) | Ratio | RLS-only scans |",
        "|---|---|---:|---:|---:|---:|---|",
    ]
    for label, tenant in (("small", dataset.small[0]), ("large", dataset.large)):
        rls = _timings(runtime_dsn, tenant, QUERIES, as_owner_baseline=False)
        filtered = _timings(runtime_dsn, tenant, APPLICATION_FILTER, as_owner_baseline=False)
        baseline = _timings(runtime_dsn, tenant, APPLICATION_FILTER, as_owner_baseline=True)
        for name, (ms, root) in rls.items():
            both, base = filtered[name][0], baseline[name][0]
            ratio = both / base if base else float("nan")
            lines.append(
                f"| {label} | {name} | {ms:.2f} | {both:.2f} | {base:.2f} | {ratio:.2f} | {root} |"
            )
    report = "\n".join(lines) + "\n"
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as handle:
            handle.write(report)
    print(report)  # noqa: T201
    assert len(lines) == 6 + 2 * len(QUERIES)


def _timings(
    runtime_dsn: str,
    tenant: Organization,
    queries: dict[str, tuple[str, list[str]]],
    *,
    as_owner_baseline: bool,
) -> dict[str, tuple[float, str]]:
    results: dict[str, tuple[float, str]] = {}
    if as_owner_baseline:
        with transaction.atomic(), connection.cursor() as cursor:
            cursor.execute(f"ALTER TABLE {PARENT} NO FORCE ROW LEVEL SECURITY")
            cursor.execute(f"ALTER TABLE {CHILD} NO FORCE ROW LEVEL SECURITY")
            pk = _any_parent(cursor, tenant)
            for name, (sql, params) in queries.items():
                results[name] = _measure(cursor, sql, _parameters(params, pk, tenant))
            transaction.set_rollback(True)
        return results
    with psycopg.connect(runtime_dsn) as runtime, runtime.cursor() as cursor:
        cursor.execute("SELECT set_config(%s, %s, true)", [SETTING_NAME, str(tenant.pk)])
        pk = _any_parent(cursor, tenant)
        for name, (sql, params) in queries.items():
            results[name] = _measure(cursor, sql, _parameters(params, pk, tenant))
        runtime.rollback()
    return results


def _measure(cursor: Any, sql: str, params: list[Any]) -> tuple[float, str]:
    explain(cursor, sql, params, analyze=True)  # warm the cache
    best = float("inf")
    root = ""
    for _ in range(3):
        started = time.perf_counter()
        document = explain(cursor, sql, params, analyze=True)
        elapsed = time.perf_counter() - started
        best = min(best, float(document.get("Execution Time", elapsed * 1000)))
        root = scan_summary(document["Plan"])
    return best, root
