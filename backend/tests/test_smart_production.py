from collections import defaultdict
from datetime import timedelta
from itertools import pairwise
from uuid import UUID

import pytest
from engineering_fixtures import box
from test_engineering import setup_studio
from test_nesting import confirmed, material_id
from test_workflow import order_transition

from enot import schema as t
from enot.core import Scope, now, set_tenant
from enot.engineering.worker import run_once
from enot.production import scheduler as s


def cases(count):
    demand, options = {}, []
    printers = max(2, min(8, count // 5))
    for index in range(count):
        item = str(index)
        demand[item] = s.Demand(item, 2000 + (index % 10) * 950, index % 4)
        for printer in range(printers):
            equipment = str(printer)
            base = 800 + index * 13 + printer * 60
            line = s.Plate(base, 120, 180, 4000, 1000 + (printers - printer) * 50)
            options.append(
                s.Option(f"{item}:{equipment}", frozenset([item]), equipment, str(index % 3), (line,))
            )
    blocked = defaultdict(list, {str(n): [(2400, 3000)] for n in range(printers)})
    return demand, options, {str(i): 10**7 for i in range(3)}, blocked


@pytest.mark.parametrize("count", (1, 5, 10, 20, 50, 100))
def test_strategies_count_and_conflicts(count):
    demand, options, stock, blocked = cases(count)
    if count > 1:
        options.append(
            s.Option(
                "mixed",
                frozenset(("0", "3" if count > 3 else "1")),
                "0",
                "0",
                (s.Plate(960, 120, 180, 7500, 1300),),
            )
        )
    shifts = {"operator": [(0, 90000)]}
    for strategy in s.STRATEGIES:
        slots, metrics, baseline, search = s.solve(
            demand, options, stock, 0, 90000, blocked, shifts, defaultdict(list), strategy
        )
        assert metrics["covered_items"] == count
        assert s.objective(metrics, strategy) <= s.objective(baseline, strategy)
        assert search["runtime_ms"] < 1000
        printer_use = defaultdict(list)
        labor = []
        for slot in slots:
            printer_use[slot.printer].append((slot.start, slot.end))
            labor += [(slot.start, slot.print_start), (slot.post_start, slot.end)]
        for printer, intervals in printer_use.items():
            ordered = sorted(intervals + blocked[printer])
            assert all(right <= left for (_, right), (left, _) in pairwise(ordered))
        ordered = sorted(labor)
        assert all(right <= left for (_, right), (left, _) in pairwise(ordered))


def test_scheduler_respects_material_maintenance_and_labor():
    demand, options, _, blocked = cases(5)
    _, metrics, _, _ = s.solve(
        demand,
        options,
        {"0": 0, "1": 10**6, "2": 10**6},
        0,
        90000,
        blocked,
        {"operator": [(100, 1000), (4000, 8000)]},
        defaultdict(list),
        "due",
    )
    assert metrics["covered_items"] == 3
    assert metrics["shortage_milli"] == {"0": 8000}
    assert s.place(options[0], 0, 1500, blocked, {}, defaultdict(list)) is None


def setup_production(api, database, storage):
    studio = setup_studio(api)
    space, _public, owner, _buyer, _ = studio
    material = material_id(api, studio)
    lines = []
    for model in (box(9, 8, 4), box(12, 7, 5)):
        line, order = confirmed(api, database, storage, studio, material, model)
        lines.append((line, order))
    with database.begin() as conn:
        studio_id = conn.scalar(
            t.studios.select()
            .with_only_columns(t.studios.c.id)
            .where(
                t.studios.c.slug == space.rsplit("/", 1)[-1],
            )
        )
        set_tenant(conn, studio_id)
        scope = Scope(conn, studio_id)
        for line, _ in lines:
            item = scope.get(t.items, UUID(line["item_id"]))
            scope.change(
                t.items, item["id"], technical=item["technical"] | {"model_asset_id": line["asset_id"]}
            )
        worker = scope.one(t.members, t.members.c.uid == owner)["id"]
    site = space + "/smart-production"
    settings = {
        "revision": 0,
        "enabled": True,
        "mode": "manual",
        "horizon_days": 14,
        "shifts": [
            {
                "worker": str(worker),
                "start": (now() - timedelta(hours=1)).isoformat(),
                "end": (now() + timedelta(days=14)).isoformat(),
            }
        ],
    }
    api.call("PUT", site + "/settings", who=owner, payload=settings)
    return studio, site, owner, material, lines


def check_flow(api, database, storage, engine):
    studio, site, owner, material, lines = setup_production(api, database, storage)
    space, _public, _, buyer, _ = studio
    other = api.user("other-owner", staff=True)
    api.studio("production-other-" + material[:8], other)
    api.call(
        "GET",
        site + "/calendar",
        who=other,
        status=404,
        params={"start": now().isoformat(), "end": (now() + timedelta(days=1)).isoformat()},
    )
    api.call("POST", site + "/prepare", who=buyer, status=404, payload={})
    assert api.add(site + "/prepare", {}, owner, status=200)["queued"] == 3
    for _ in range(3):
        assert run_once(database, storage, engine) >= 1
    proposal = api.add(site + "/proposals", {"strategy": "cost"}, owner)
    assert proposal["metrics"]["completed_orders"] == 2, proposal
    assert proposal["metrics"]["plate_count"] == 1
    assert proposal["baseline"]["plate_count"] == 2
    assert proposal["plates"][0]["source"] == "fdm_slicer"
    assert len(proposal["plates"][0]["lines"]) == 2
    before = api.call("GET", space + "/materials", who=owner).json()[0]
    endpoint = site + "/proposals/" + proposal["id"] + "/confirm"
    api.add(endpoint, {}, owner, status=200)
    api.add(endpoint, {}, owner, status=200)
    after = api.call("GET", space + "/materials", who=owner).json()[0]
    assert (
        float(after["reserved"])
        == float(before["reserved"]) + proposal["plates"][0]["material_milli"] / 1000
    )
    period = {
        "start": (now() - timedelta(hours=1)).isoformat(),
        "end": (now() + timedelta(days=1)).isoformat(),
    }
    calendar = api.call("GET", site + "/calendar", who=owner, params=period).json()
    plate = calendar["plates"][0]
    url = site + "/plates/" + plate["id"]
    api.call(
        "PUT",
        url + "/schedule",
        who=owner,
        status=409,
        payload={
            "start": (now() - timedelta(days=1)).isoformat(),
            "revision": plate["revision"],
        },
    )
    running = api.add(url + "/start", {"revision": plate["revision"]}, owner, status=200)
    _, first = lines[0]
    current = api.call("GET", f"{space}/orders/{first['id']}", who=owner).json()
    api.add(
        f"{space}/orders/{first['id']}/transitions",
        {"status": "cancelled", "revision": current["revision"], "reason": "test"},
        owner,
        status=409,
    )
    finish = {
        "revision": running["revision"],
        "outcome": "failed",
        "material": ".5",
        "print_seconds": 30,
        "labor_minutes": 1,
        "reason": "Test failure",
    }
    result = api.add(url + "/actual", finish, owner, status=200, key="smart-fail-replay")
    assert result == api.add(url + "/actual", finish, owner, status=200, key="smart-fail-replay")
    assert sum(result["actual"]["material_milli_by_order"].values()) == 500
    assert api.call("GET", space + "/materials", who=owner).json()[0]["reserved"] == before["reserved"]
    retry = api.add(site + "/proposals", {"strategy": "cost", "replace_queued": True}, owner)
    assert retry["metrics"]["plate_count"] == 1
    api.add(site + "/proposals/" + retry["id"] + "/confirm", {}, owner, status=200)
    current_plate = next(
        row
        for row in api.call("GET", site + "/calendar", who=owner, params=period).json()["plates"]
        if row["status"] == "queued"
    )
    url = site + "/plates/" + current_plate["id"]
    started = api.add(url + "/start", {"revision": current_plate["revision"]}, owner, status=200)
    api.add(
        url + "/actual", finish | {"revision": started["revision"], "outcome": "done"}, owner, status=200
    )
    for _, order in lines:
        current = api.call("GET", f"{space}/orders/{order['id']}", who=owner).json()
        order_transition(api, space, current, "quality", owner)
    final_stock = api.call("GET", space + "/materials", who=owner).json()[0]
    assert float(before["on_hand"]) - float(final_stock["on_hand"]) == 1


def test_real_slicer_joint_plate_accounting(api, database, storage, engine):
    check_flow(api, database, storage, engine)


def test_api_accepts_measured_options_and_accounts_joint_plate(api, database, storage, monkeypatch):
    # Exercise the production transaction independently of a native slicer binary.
    from decimal import Decimal
    from types import SimpleNamespace

    from enot.engineering import worker
    from enot.engineering.pricing import Usage

    monkeypatch.setattr(
        worker,
        "physically_slice",
        lambda plate, *_args: Usage(
            30 + len(plate) * 20, 1, Decimal(len(plate)), Decimal(0), Decimal(0)
        ),
    )
    check_flow(api, database, storage, SimpleNamespace(build="test-fixture"))
