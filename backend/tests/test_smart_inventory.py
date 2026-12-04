from datetime import timedelta
from decimal import Decimal
from time import perf_counter
from types import SimpleNamespace
from uuid import uuid4

import pytest
from test_smart_production import setup_production

from enot.core import now
from enot.engineering import worker
from enot.engineering.pricing import Usage


def stock(api, space, owner, unit="g"):
    return api.add(
        space + "/materials",
        {"name": "PLA black" if unit == "g" else "Water washable", "unit": unit, "unit_cost_cents": 10},
        owner,
    )["id"]


def line(material, amount="100", *, count=1, category="spool", cost=1000, **passport):
    return {
        "material_id": material,
        "category": category,
        "initial": amount,
        "count": count,
        "purchase_cents": cost,
        "passport": {"name": "Test material", **passport},
    }


def unit(api, prefix, owner, unit_id):
    return api.call("GET", f"{prefix}/units/{unit_id}", who=owner).json()


def studio(api):
    owner = api.user("inventory-owner", staff=True)
    space, _ = api.studio("inventory-" + uuid4().hex[:8], owner)
    return space, space + "/inventory", owner


def test_receipt_distribution_weighing_lookup_and_printer_slots(api):
    space, inv, owner = studio(api)
    foreign = api.user("inventory-other", staff=True)
    other_space, _ = api.studio("outside-" + uuid4().hex[:8], foreign)
    material = stock(api, space, owner)
    resin = stock(api, space, owner, "ml")
    supplier = api.add(
        inv + "/suppliers", {"name": "Test supplier", "contact": "test@example.test"}, owner
    )
    api.add(
        f"{space}/materials/{material}/movements",
        {"kind": "receipt", "quantity": "150", "reason": "Old stock"},
        owner,
    )
    purchase = {
        "supplier_id": supplier["id"],
        "purchased_on": "2026-11-02",
        "lines": [
            line(material, count=2, tare_g="28", brand="REC", color="Black", barcode="0001234567890"),
            line(resin, category="resin_container", tare_g="20", density_g_ml="1.25"),
        ],
    }
    receipt = api.add(inv + "/receipts", purchase, owner, key="smart-inventory-purchase")
    assert receipt == api.add(inv + "/receipts", purchase, owner, key="smart-inventory-purchase")
    a, b, bottle = receipt["unit_ids"]
    assert len({a, b, bottle}) == 3
    assert unit(api, inv, owner, a)["supplier"] == supplier["name"]
    assert Decimal(str(unit(api, inv, owner, a)["gram_cost_cents"])) == 10
    overview = api.call("GET", inv + "/overview", who=owner).json()
    assert overview["value_cents"] == 4500
    by_id = {row["id"]: row for row in overview["materials"]}
    assert Decimal(str(by_id[material]["undistributed"])) == 150
    prior_movements = api.call("GET", f"{space}/materials/{material}/movements", who=owner).json()
    distribution = line(material, lot="old") | {"current": "73"}
    migrated = api.add(inv + "/receipts", {"source": "existing", "lines": [distribution]}, owner)
    assert migrated["id"] is None
    assert (
        prior_movements == api.call("GET", f"{space}/materials/{material}/movements", who=owner).json()
    )
    api.add(inv + "/receipts", {"source": "existing", "lines": [line(material)]}, owner, status=409)
    api.call("GET", inv + "/units/" + a, status=401)
    api.call("GET", inv + "/units/" + a, who=foreign, status=404)
    api.call("GET", other_space + "/inventory/units/" + a, who=foreign, status=404)
    items = api.call(
        "GET", inv + "/units", who=owner, params={"barcode": "0001234567890", "brand": "rec"}
    ).json()
    assert {row["id"] for row in items["items"]} == {a, b}
    api.add(
        inv + f"/units/{a}/adjustments",
        {"revision": 0, "gross_g": "20", "reason": "Bad reading"},
        owner,
        status=422,
    )
    api.add(
        inv + f"/units/{a}/adjustments",
        {"revision": 0, "gross_g": "100.25", "reason": "Weighed"},
        owner,
        status=200,
    )
    assert Decimal(str(unit(api, inv, owner, a)["on_hand"])) == Decimal("72.25")
    api.add(
        inv + f"/units/{bottle}/adjustments",
        {"revision": 0, "gross_g": "95", "reason": "Weighed"},
        owner,
        status=200,
    )
    resin_unit = unit(api, inv, owner, bottle)
    assert Decimal(str(resin_unit["on_hand"])) == 60
    assert Decimal(resin_unit["history"][0]["detail"]["density_g_ml"]) == Decimal("1.25")
    printer = api.add(space + "/printers", {"name": "FDM test", "technology": "fdm"}, owner)
    for uid, revision in ((a, 1), (b, 0)):
        api.call(
            "PUT",
            inv + f"/units/{uid}/assignment",
            who=owner,
            payload={"revision": revision, "printer_id": printer["id"], "slot": "A1"},
        )
    assert unit(api, inv, owner, a)["printer_id"] is None
    assert unit(api, inv, owner, b)["slot"] == "A1"
    assert {move["kind"] for move in unit(api, inv, owner, a)["history"]} >= {
        "assign",
        "unassign",
        "weighing",
    }


def test_joint_production_split_failure_retry_finances_and_cancel(api, database, storage, monkeypatch):
    monkeypatch.setattr(
        worker,
        "physically_slice",
        lambda plate, *_args: Usage(30 + len(plate) * 20, 1, Decimal("2.5"), Decimal(0), Decimal(0)),
    )
    studio_data, site, owner, material, orders = setup_production(api, database, storage)
    space = studio_data[0]
    inv = space + "/inventory"
    printer = api.call("GET", space + "/printers", who=owner).json()[0]["id"]
    ids = api.add(
        inv + "/receipts",
        {
            "source": "existing",
            "lines": [
                line(material, "2", cost=20),
                line(material, "2", cost=40),
                line(material, "2", cost=60),
            ],
        },
        owner,
    )["unit_ids"]
    api.call(
        "PUT",
        inv + f"/units/{ids[0]}/assignment",
        who=owner,
        payload={"revision": 0, "printer_id": printer, "slot": "1"},
    )
    assert api.add(site + "/prepare", {}, owner, status=200)["queued"] == 3
    for _ in range(3):
        assert worker.run_once(database, storage, SimpleNamespace(build="test-fixture")) >= 1

    def plan():
        proposal = api.add(site + "/proposals", {"strategy": "cost"}, owner)
        assert proposal["metrics"]["completed_orders"] == 2, proposal
        assert proposal["metrics"]["plate_count"] == 1
        assert len(proposal["plates"][0]["lines"]) == 2
        api.add(site + "/proposals/" + proposal["id"] + "/confirm", {}, owner, status=200)
        period = {
            "start": (now() - timedelta(hours=1)).isoformat(),
            "end": (now() + timedelta(days=1)).isoformat(),
        }
        return next(
            row
            for row in api.call("GET", site + "/calendar", who=owner, params=period).json()["plates"]
            if row["status"] == "queued"
        )

    plate = plan()
    assert ids[0] in {row["unit_id"] for row in plate["inventory_units"]}
    assert len(plate["inventory_units"]) == 2
    selected = [{"unit_id": ids[1], "quantity": "2"}, {"unit_id": ids[2], "quantity": "0.5"}]
    path = site + "/plates/" + plate["id"]
    replaced = api.call(
        "PUT", path + "/inventory", who=owner, payload={"revision": plate["revision"], "units": selected}
    ).json()
    assert {row["unit_id"] for row in replaced["inventory_units"]} == {ids[1], ids[2]}
    assert Decimal(str(unit(api, inv, owner, ids[0])["reserved"])) == 0
    api.add(path + "/cancel", {"revision": replaced["revision"], "reason": "Replan"}, owner, status=200)
    assert all(Decimal(str(unit(api, inv, owner, key)["reserved"])) == 0 for key in ids)
    plate = plan()
    path = site + "/plates/" + plate["id"]
    running = api.add(path + "/start", {"revision": plate["revision"]}, owner, status=200)
    fact = {
        "revision": running["revision"],
        "outcome": "failed",
        "reason": "Test scrap",
        "material": "2.5",
        "print_seconds": 30,
        "units": selected,
    }
    invalid = fact | {"units": [{"unit_id": ids[1], "quantity": "2.5"}]}
    api.add(path + "/actual", invalid, owner, status=409)
    result = api.add(path + "/actual", fact, owner, status=200, key="inventory-confirmed-fact")
    assert result == api.add(path + "/actual", fact, owner, status=200, key="inventory-confirmed-fact")
    assert sum(row["material"] for row in result["actual"]["costs_by_order_cents"].values()) == 55
    assert sum(result["actual"]["material_milli_by_order"].values()) == 2500
    assert Decimal(str(unit(api, inv, owner, ids[1])["on_hand"])) == 0
    assert Decimal(str(unit(api, inv, owner, ids[2])["on_hand"])) == Decimal("1.5")
    plate = plan()
    path = site + "/plates/" + plate["id"]
    running = api.add(path + "/start", {"revision": plate["revision"]}, owner, status=200)
    api.add(
        path + "/actual",
        {
            "revision": running["revision"],
            "outcome": "done",
            "material": "1",
            "print_seconds": 30,
            "units": [{"unit_id": ids[0], "quantity": "1"}],
        },
        owner,
        status=200,
    )
    summary = api.call("GET", inv + "/overview", who=owner).json()["materials"][0]
    assert Decimal(str(summary["on_hand"])) == Decimal("1996.5")
    assert Decimal(str(summary["reserved"])) == 0
    assert Decimal(str(summary["tracked"])) == Decimal("2.5")
    for _, order in orders:
        assert api.call("GET", space + "/expenses", who=owner, params={"order_id": order["id"]}).json()


@pytest.mark.parametrize("size", [10, 100, 1000, 10000])
def test_inventory_scale(api, size):
    space, inv, owner = studio(api)
    material = stock(api, space, owner)
    begin = perf_counter()
    for remaining in range(size, 0, -200):
        amount = min(remaining, 200)
        bought = api.add(
            inv + "/receipts", {"lines": [line(material, count=amount, brand="REC")]}, owner
        )
        assert len(bought["unit_ids"]) == amount
    ingest = perf_counter() - begin
    begin = perf_counter()
    overview = api.call("GET", inv + "/overview", who=owner).json()
    elapsed_overview = perf_counter() - begin
    assert overview["materials"][0]["count"] == size
    assert Decimal(str(overview["materials"][0]["on_hand"])) == size * 100
    begin = perf_counter()
    page = api.call(
        "GET",
        inv + "/units",
        who=owner,
        params={"limit": 10, "offset": size - 10, "brand": "rec", "sort": "name"},
    ).json()
    elapsed_page = perf_counter() - begin
    assert len(page["items"]) == 10
    assert not page["has_more"]
    print(f"INVENTORY,{size},{ingest:.3f},{elapsed_overview:.3f},{elapsed_page:.3f}")
