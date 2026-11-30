import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from decimal import Decimal
from types import SimpleNamespace

import pytest
from engineering_fixtures import FIGURINE, box, voxels
from shapely.geometry import shape
from test_engineering import PRINTER, material, printer, setup_studio
from test_files import run_worker, upload
from test_workflow import BRIEF, approve, order_transition, quote_payload

from enot.core import now
from enot.engineering.geometry import encode_stl
from enot.engineering.nesting import (
    Copy,
    Model,
    NestingBudgetExceeded,
    NestingError,
    Toolpaths,
    manual_layout,
    pack,
    working_area,
)
from enot.engineering.nesting_accounting import allocate
from enot.engineering.nesting_plan import HEURISTICS, equipment_process, physically_slice
from enot.engineering.pricing import Usage
from enot.engineering.prusa import SliceError
from enot.engineering.worker import run_once

SETTINGS = {
    "walls": 2,
    "supports": False,
    "brim_mm": 0,
    "raft_layers": 0,
    "raft_expansion_mm": 3,
    "layer_height_mm": 0.2,
    "infill_percent": 15,
}


def part(name, triangles, order=None, due="~"):
    return Copy(str(name), Model(bytes(encode_stl(triangles)), (1, 2, 3)), str(order or name), due)


def confirmed(
    api,
    database,
    storage,
    studio,
    mat_id,
    triangles,
    *,
    buyer=None,
    quantity=1,
    layer=".2",
    color="black",
    due_hours=48,
    technology="fdm",
    sla_nesting=None,
):
    space, public, owner, default_buyer, _ = studio
    buyer = buyer or default_buyer
    mesh = upload(api, public, buyer, bytes(encode_stl(triangles)), "part.stl")
    request = api.add(
        f"{public}/requests",
        BRIEF
        | {
            "kind": "model",
            "asset_ids": [mesh["id"]],
            "quantity": quantity,
            "color": color,
            "load": 1,
        },
        buyer,
    )
    run_worker(api, database, storage)
    technical = {
        "technology": technology,
        "material_id": mat_id,
        "layer_height_mm": layer,
    }
    if technology == "sla":
        technical["sla_nesting"] = sla_nesting
    else:
        technical.update({"infill_percent": 15, "nesting": {"walls": 2, "supports": False}})
    quote = api.add(
        f"{space}/requests/{request['id']}/quotes",
        quote_payload(request["revision"])
        | {
            "lines": [
                {"name": "Part", "quantity": quantity, "unit_price_cents": 20000, "technical": technical}
            ],
            "expires_at": (now() + timedelta(minutes=1)).isoformat(),
            "due_at": (now() + timedelta(hours=due_hours)).isoformat(),
        },
        owner,
    )
    order = approve(api, public, quote, buyer)
    read = api.call("GET", f"{space}/orders/{order['id']}", who=owner).json()
    return {
        "order_id": order["id"],
        "item_id": read["items"][0]["id"],
        "asset_id": mesh["id"],
        "quantity": quantity,
        "unit": "millimeter",
    }, order


def material_id(api, studio):
    space, _, owner, _, _ = studio
    return api.call("GET", f"{space}/materials", who=owner).json()[0]["id"]


def printer_profile(api, studio, code, **changes):
    space, _, owner, _, _ = studio
    hardware = api.add(
        f"{space}/printers", {"name": code, "technology": changes.get("technology", "fdm")}, owner
    )
    payload = {"expected_version": 0, "profile": PRINTER | {"printer_id": hardware["id"]} | changes}
    api.call(
        "PUT", f"{space}/engineering/profiles/printer/{code}", who=owner, payload=payload, status=201
    )
    return hardware


def test_interlocking_real_projection_and_manual_coordinates():
    profile = printer(bed_mm=[54, 54, 70], max_copies_per_plate=100, spacing_mm=4)
    l_part = part(
        "L", voxels({(x, y, 0) for x in range(7) for y in range(7) if x == 0 or y == 0}, step=5)
    )
    square = part("square", box(12, 12, 4))
    plates, missing = pack([l_part, square], profile, SETTINGS, "outline")
    assert not missing and len(plates) == 1
    l_position, sq_position = plates[0]
    assert l_position.projection.envelope.contains(sq_position.projection)
    assert not l_position.projection.intersects(sq_position.projection)
    assert l_position.projection.area < l_position.projection.envelope.area / 2

    given = [
        {"copy_id": item.copy.id, "plate": 0, "x_mm": item.x, "y_mm": item.y, "rotation_deg": item.angle}
        for item in plates[0]
    ]
    assert len(manual_layout([l_part, square], profile, SETTINGS, given)[0]) == 2
    given[1] |= {"x_mm": l_position.x, "y_mm": l_position.y}
    with pytest.raises(NestingError, match="layout_collision"):
        manual_layout([l_part, square], profile, SETTINGS, given)


def test_outline_forbidden_rotation_and_z():
    profile = printer(
        bed_mm=[130, 85, 60],
        bed_shape="polygon",
        spacing_mm=4,
        bed_outline_mm=[(0, 0), (130, 0), (130, 60), (100, 60), (100, 85), (0, 85)],
        excluded_zones_mm=[[(45, 35), (60, 35), (60, 48), (45, 48)]],
    )
    child = part("rotate", box(18, 107, 7))
    too_tall = part("tall", box(10, 20, 70))
    plates, missing = pack([child, too_tall], profile, SETTINGS, "outline")
    assert missing == ["tall"]
    placement = plates[0][0]
    assert placement.angle in {90, 270} and working_area(profile).covers(placement.clearance)
    with pytest.raises(NestingError, match="layout_outside_printable_area"):
        manual_layout(
            [child],
            profile,
            SETTINGS,
            [
                {"copy_id": child.id, "plate": 0, "x_mm": 8, "y_mm": 25, "rotation_deg": 90},
            ],
        )
    circle = printer(bed_mm=[130, 95, 65], bed_shape="ellipse")
    circles, missed = pack([part("fits", box(25, 32, 35))], circle, SETTINGS, "outline")
    assert not missed and working_area(circle).covers(circles[0][0].clearance)


def distinct_models(count):
    return [
        part(i, box(7 + (i % 5) * 0.45 + i * 0.006, 9 + (i % 3) * 0.8, 1 + (i % 4) * 0.2), order=i % 3)
        for i in range(count)
    ]


@pytest.mark.parametrize("count", [1, 5, 10, 20, 50, 100])
def test_packing_benchmark(count):
    copies = distinct_models(count)
    p = printer(bed_mm=[160, 160, 120], max_copies_per_plate=100, spacing_mm=4)
    for name in ("bottom_left", "outline"):
        started = time.perf_counter()
        plates, missing = pack(copies, p, SETTINGS, name)
        elapsed = time.perf_counter() - started
        assert not missing and sum(map(len, plates)) == count
        areas = [sum(part.projection.area for part in plate) / working_area(p).area for plate in plates]
        print(
            f"copies={count} algorithm={name} plates={len(plates)} mean_area={sum(areas) / len(areas):.4f} elapsed={elapsed:.3f}s"
        )


@pytest.mark.parametrize("count", [1, 5, 10, 20, 50, 100])
def test_real_prusa_nests_multiple_models(engine, count):
    copies = distinct_models(count)
    p = printer(bed_mm=[170, 170, 120], max_copies_per_plate=45, spacing_mm=4)
    profile = equipment_process(p, SETTINGS)
    plates, missing = pack(copies, p, profile, "outline")
    assert not missing and sum(map(len, plates)) == count
    began = time.perf_counter()
    results = [physically_slice(plate, p, material(), profile, engine, lambda: None) for plate in plates]
    assert all(result.model > 0 for result in results)
    print(
        f"real_cli copies={count} plates={len(plates)} print={sum(r.print_seconds for r in results)}s wall={time.perf_counter() - began:.3f}s"
    )


@pytest.mark.parametrize("action", ["brim", "supports", "raft"])
def test_prusa_plate_clearance_includes_extra_extrusions(engine, action):
    process = SETTINGS.copy()
    p = printer(bed_mm=[120, 120, 70], support_clearance_mm=15)
    triangles = box(12, 13, 5)
    if action == "brim":
        process["brim_mm"] = 4
    if action == "supports":
        triangles = FIGURINE
        process["supports"] = True
    if action == "raft":
        process["raft_layers"] = 2
        process["supports"] = True
    profile = equipment_process(p, process)
    left, right = part("left", triangles), part("right", box(9, 11, 6))
    plates, missing = pack([left, right], p, profile, "outline")
    assert not missing and len(plates) == 1
    result = physically_slice(plates[0], p, material(), profile, engine, lambda: None)
    assert (result.other if action == "brim" else result.support) > 0


def test_allocate_remainders():
    assert allocate(9, {"b": "3.00", "a": "3.00", "c": "1"}) == {"a": 4, "b": 4, "c": 1}
    assert allocate(1, {"b": "2", "a": "2"}) == {"a": 1, "b": 0}


def test_api_rejects_incompatible_orders_and_tenants(api, database, storage):
    studio = setup_studio(api)
    other = setup_studio(api)
    space, _, owner, buyer, _ = studio
    material = material_id(api, studio)
    first, _ = confirmed(api, database, storage, studio, material, box(12, 14, 4))
    second, _ = confirmed(api, database, storage, studio, material, box(10, 11, 9), layer=".24")
    wrong_color, _ = confirmed(api, database, storage, studio, material, box(10, 11, 9), color="red")
    foreign, _ = confirmed(api, database, storage, other, material_id(api, other), box(4, 5, 6))
    other_mat = api.add(
        f"{space}/materials", {"name": "Other spool", "unit": "g", "unit_cost_cents": 30}, owner
    )
    incompatible, _ = confirmed(api, database, storage, studio, other_mat["id"], box(10, 11, 9))
    url = f"{space}/engineering/nesting"
    for item, code in (
        (second, "nesting_incompatible_process"),
        (wrong_color, "nesting_incompatible_material_color"),
        (incompatible, "nesting_incompatible_material"),
    ):
        assert api.add(url, {"items": [first, item]}, owner, 409)["detail"]["code"] == code
    api.add(url, {"items": [first, foreign]}, owner, 404)
    api.add(url, {"items": [first]}, buyer, 404)
    api.add(url, {"items": [first | {"asset_id": second["asset_id"]}]}, owner, 404)


def test_nesting_api_costs_actual_and_layout_revisions(api, database, storage, engine):
    studio = setup_studio(api)
    space, _, owner, _, _ = studio
    mat_id = material_id(api, studio)
    second_printer = printer_profile(api, studio, "round", bed_mm=[110, 115, 80], bed_shape="ellipse")
    printer_profile(api, studio, "short", bed_mm=[100, 95, 3])
    printer_profile(api, studio, "coarse", nozzle_mm=0.6)
    first, order_a = confirmed(api, database, storage, studio, mat_id, box(12, 14, 4), quantity=2)
    second, order_b = confirmed(
        api, database, storage, studio, mat_id, box(10, 11, 9), buyer=api.user("second-customer")
    )
    url = f"{space}/engineering/nesting"
    payload = {"items": [first, second]}
    job = api.add(url, payload, owner, 202, key="nesting-stable")
    assert api.add(url, payload, owner, 202, key="nesting-stable") == job
    assert run_once(database, storage, engine) == 1
    batch_url = f"{url}/{job['id']}"
    result = api.call("GET", batch_url, who=owner).json()
    assert result["state"] == "done", result
    data = result["result"]
    assert {r["printer"] for r in data["options"]} == {"reference", "round"}
    assert any(r["printer"] == "short" and r["unplaced"] for r in data["comparisons"])
    assert {"printer": "coarse", "reason": "incompatible_printer_profile"} in data[
        "incompatible_printers"
    ]
    choice = data["options"][0]
    assert len(choice["plates"]) == 1 and choice["separate"]["plates"] == 3
    assert choice["cost_cents"] == sum(r["nested_cost_cents"] for r in choice["order_allocations"])
    assert choice["separate"]["cost_cents"] - choice["cost_cents"] == choice["saving_cents"]
    assert choice["print_seconds"] == choice["plates"][0]["print_seconds"]
    print(
        f"API nest printers=2 combined={choice['print_seconds']}s separate={choice['separate']['print_seconds']}s "
        f"combined_g={choice['material_g']} separate_g={choice['separate']['material_g']} savings_cents={choice['saving_cents']}"
    )
    positions = [
        {key: p[key] for key in ("copy_id", "x_mm", "y_mm", "rotation_deg")} | {"plate": 0}
        for p in choice["plates"][0]["placements"]
    ]
    invalid = [
        positions[0],
        positions[1] | {"x_mm": positions[0]["x_mm"], "y_mm": positions[0]["y_mm"]},
        positions[2],
    ]
    rejected = api.add(
        f"{batch_url}/layout", {"printer": choice["printer"], "placements": invalid}, owner, 202
    )
    adjusted = api.add(
        f"{batch_url}/layout", {"printer": choice["printer"], "placements": positions}, owner, 202
    )
    # Compute one job per studio per pass.
    assert run_once(database, storage, engine) == 1
    assert run_once(database, storage, engine) == 1
    assert (
        api.call("GET", f"{url}/{rejected['id']}", who=owner).json()["result"]["comparisons"][0][
            "reason"
        ]
        == "layout_collision"
    )
    assert api.call("GET", f"{url}/{adjusted['id']}", who=owner).json()["state"] == "done"
    shapes = [shape(p["outline"]) for p in choice["plates"][0]["placements"]]
    assert all(not a.intersects(b) for i, a in enumerate(shapes) for b in shapes[i + 1 :])

    actual = {
        "option": choice["id"],
        "plate": 0,
        "material_g": "6.253",
        "print_seconds": 500,
        "shared_cost_cents": 101,
    }
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: api.add(f"{batch_url}/actual", actual, owner, 200), range(2)))
    assert results[0] == results[1]
    receipt = results[0]
    assert sum(line["material_mg"] for line in receipt["orders"].values()) == 6253
    assert sum(line["shared_cost_cents"] for line in receipt["orders"].values()) == 101
    assert sum(line["material_cost_cents"] for line in receipt["orders"].values()) == 750
    assert len(api.call("GET", batch_url, who=owner).json()["recorded_plates"]) == 1
    api.add(f"{batch_url}/actual", actual | {"material_g": "7"}, owner, 409)
    api.add(
        f"{url}/{adjusted['id']}/actual", actual | {"option": f"{choice['printer']}.manual"}, owner, 409
    )
    api.add(f"{space}/jobs", {"order_id": order_a["id"], "printer_id": second_printer["id"]}, owner, 409)
    stock = api.call("GET", f"{space}/materials", who=owner).json()
    assert Decimal(stock[0]["on_hand"]) == Decimal("1993.747")
    movements = api.call("GET", f"{space}/materials/{mat_id}/movements", who=owner).json()
    assert Counter(row["kind"] for row in movements) == {"receipt": 1, "consume": 1}
    for order in (order_a, order_b):
        detail = api.call("GET", f"{space}/orders/{order['id']}", who=owner).json()
        allocated = receipt["orders"][order["id"]]
        assert (
            detail["actual_cost_cents"]
            == allocated["material_cost_cents"] + allocated["shared_cost_cents"]
        )
        for status in ("planned", "production", "quality", "ready"):
            order = order_transition(api, space, order, status, owner)


def test_nesting_deadlines_use_start_time(api, database, storage, engine):
    studio = setup_studio(api)
    space, _, owner, _, _ = studio
    row, _ = confirmed(
        api, database, storage, studio, material_id(api, studio), box(10, 11, 9), due_hours=2
    )
    url = f"{space}/engineering/nesting"
    item = api.add(
        url, {"items": [row], "start_after": (now() + timedelta(hours=3)).isoformat()}, owner, 202
    )
    assert run_once(database, storage, engine) == 1
    result = api.call("GET", f"{url}/{item['id']}", who=owner).json()
    assert result["state"] == "review"
    assert result["result"]["options"][0]["late_order_ids"] == [row["order_id"]]


def test_native_nesting_reuses_approved_engineering_quote(api, database, storage, engine):
    studio = setup_studio(api)
    space, public, owner, buyer, _ = studio
    asset = upload(api, public, buyer, bytes(encode_stl(box(8, 16, 4))), "label.stl")
    request = api.add(
        f"{public}/requests",
        BRIEF
        | {
            "kind": "model",
            "asset_ids": [asset["id"]],
            "quantity": 1,
            "color": "black",
            "load": 1,
        },
        buyer,
    )
    run_worker(api, database, storage)
    jobs = f"{space}/requests/{request['id']}/engineering"
    estimate = api.add(f"{jobs}/calculate", {"asset_id": asset["id"], "unit": "millimeter"}, owner, 202)
    assert run_once(database, storage, engine) == 1
    quote = api.add(
        f"{jobs}/jobs/{estimate['id']}/quote",
        {
            "revision": request["revision"],
            "option": 0,
            "expires_at": (now() + timedelta(minutes=30)).isoformat(),
            "due_at": (now() + timedelta(days=7)).isoformat(),
            "name": "Label",
            "inspected": True,
        },
        owner,
    )
    order = approve(api, public, quote, buyer)
    item = api.call("GET", f"{space}/orders/{order['id']}", who=owner).json()["items"][0]
    data = {"order_id": order["id"], "item_id": item["id"], "asset_id": asset["id"], "quantity": 1}
    paths = f"{space}/engineering/nesting"
    response = api.add(paths, {"items": [data | {"unit": "inch"}]}, owner, 409)
    assert response["detail"]["code"] == "nesting_model_unit_differs_from_approved_quote"
    batch = api.add(paths, {"items": [data]}, owner, 202)
    assert run_once(database, storage, engine) == 1
    completed = api.call("GET", f"{paths}/{batch['id']}", who=owner).json()
    assert completed["state"] == "done", completed
    assert (
        completed["result"]["options"][0]["process"]["walls"]
        == quote["technical"]["engineering"]["result"]["process"]["walls"]
    )


def test_real_toolpaths_nested_in_concave_recess(engine):
    profile = printer(bed_mm=[54, 54, 70], spacing_mm=4)
    l_part = part(
        "L", voxels({(x, y, 0) for x in range(7) for y in range(7) if x == 0 or y == 0}, step=5)
    )
    square = part("square", box(12, 12, 4))
    process = equipment_process(profile, SETTINGS)
    plates, missing = pack([l_part, square], profile, process, "outline")
    assert not missing and len(plates) == 1
    usage = physically_slice(plates[0], profile, material(), process, engine, lambda: None)
    assert usage.print_seconds > 0


def test_reject_travel_through_a_keep_out():
    profile = printer(
        bed_mm=[110, 100, 65],
        excluded_zones_mm=[[(45, 35), (60, 35), (60, 48), (45, 48)]],
    )
    plates, missing = pack([part("safe", box(20, 20, 4))], profile, SETTINGS, "outline")
    assert not missing
    paths = Toolpaths(plates[0], profile)
    paths.add(None, (20, 40), (90, 40))
    with pytest.raises(SliceError, match="nested_toolpath_crosses_forbidden_zone"):
        paths.finish()


def test_sla_geometry_isolated_from_slicer_and_accounting(api, database, storage, monkeypatch):
    studio = setup_studio(api, sla=True)
    space, _, owner, _, _ = studio
    mat_id = material_id(api, studio)
    settings = {
        "technology": "sla",
        "materials": ["resin"],
        "min_layer_mm": 0.02,
        "max_layer_mm": 0.1,
        "calibrated": False,
        "support_clearance_mm": 6,
    }
    printer_profile(
        api,
        studio,
        "saturn",
        **settings,
        bed_mm=[130, 120, 60],
        excluded_zones_mm=[[(48, 38), (61, 38), (61, 51), (48, 51)]],
    )
    printer_profile(api, studio, "shallow", **settings, bed_mm=[110, 100, 11])
    first, _ = confirmed(
        api,
        database,
        storage,
        studio,
        mat_id,
        box(11, 17, 8),
        technology="sla",
        layer=".05",
        sla_nesting={"platform_lift_mm": 4, "base_height_mm": 2},
    )
    second, _ = confirmed(
        api,
        database,
        storage,
        studio,
        mat_id,
        box(18, 9, 5.5),
        technology="sla",
        layer=".05",
        buyer=api.user("resin-second-customer"),
        sla_nesting={"platform_lift_mm": 4, "base_height_mm": 2},
    )
    incompatible, _ = confirmed(
        api, database, storage, studio, mat_id, box(7, 10, 5), technology="sla", layer=".04"
    )
    filament = api.add(f"{space}/materials", {"name": "PLA", "unit": "g"}, owner)
    fdm, _ = confirmed(api, database, storage, studio, filament["id"], box(8, 11, 4))

    def unexpected_slicer(*args, **kwargs):
        pytest.fail("SLA must use the geometric path without calling the slicer")

    monkeypatch.setattr("enot.engineering.worker.physically_slice", unexpected_slicer)
    url = f"{space}/engineering/nesting"
    assert (
        api.add(url, {"items": [first, incompatible]}, owner, 409)["detail"]["code"]
        == "nesting_incompatible_process"
    )
    assert (
        api.add(url, {"items": [first, fdm]}, owner, 409)["detail"]["code"]
        == "nesting_incompatible_technology"
    )
    job = api.add(url, {"items": [first, second]}, owner, 202)
    assert run_once(database, storage, None) == 1
    read = api.call("GET", f"{url}/{job['id']}", who=owner).json()
    assert read["state"] == "review" and read["error"] == "sla_geometry_only"
    result = read["result"]
    assert result["technology"] == "sla" and result["slicer"] is None and result["tariff"] is None
    assert result["comparison_complete"] and result["best_option_id"]
    assert any(entry["printer"] == "shallow" and entry["unplaced"] for entry in result["comparisons"])
    option = next(row for row in result["options"] if row["id"] == result["best_option_id"])
    assert option["printer"] == "saturn"
    assert (
        option["verification"] == "geometry_only"
        and option["geometry_verified"]
        and not option["verified"]
    )
    assert option["feasible"] is None
    assert not {"print_seconds", "material_g", "cost_cents", "separate", "saving_cents"} & option.keys()
    plate = option["plates"][0]
    assert not {"print_seconds", "usage", "shared_cost_cents"} & plate.keys()
    assert {p["order_id"] for p in plate["placements"]} == {first["order_id"], second["order_id"]}
    assert {p["total_height_mm"] for p in plate["placements"]} == {14.0, 11.5}
    assert all(p["z_mm"] == 6 for p in plate["placements"])
    assert 0 < plate["used_percent"] < 100

    placements = [
        {key: p[key] for key in ("copy_id", "x_mm", "y_mm", "rotation_deg")} | {"plate": 0}
        for p in plate["placements"]
    ]
    placements[0] |= {"x_mm": 81, "y_mm": 70, "rotation_deg": 37}
    manual = api.add(
        f"{url}/{job['id']}/layout", {"printer": "saturn", "placements": placements}, owner, 202
    )
    assert run_once(database, storage, None) == 1
    adjusted = api.call("GET", f"{url}/{manual['id']}", who=owner).json()
    assert adjusted["error"] == "sla_geometry_only"
    assert adjusted["result"]["options"][0]["plates"][0]["placements"][0]["rotation_deg"] == 37

    denied = api.add(
        f"{url}/{job['id']}/actual",
        {
            "option": option["id"],
            "plate": 0,
            "material_g": "6",
            "print_seconds": 60,
        },
        owner,
        409,
    )
    assert denied["detail"]["code"] == "nesting_actual_requires_sliced_fdm"
    assert (
        api.call("GET", f"{space}/materials/{mat_id}/movements", who=owner).json()[0]["kind"]
        == "receipt"
    )


@pytest.mark.parametrize("keep_verified", [True, False])
def test_nesting_budget_keeps_verified_option_or_requests_review(
    api, database, storage, monkeypatch, keep_verified
):
    studio = setup_studio(api)
    space, _, owner, _, _ = studio
    line, _ = confirmed(
        api, database, storage, studio, material_id(api, studio), box(14, 11, 8), quantity=2
    )

    def fake_slice(plate, *args, **kwargs):
        if not keep_verified:
            pytest.fail("deadline before analysis must not call the slicer")
        return Usage(33 * len(plate), 1, Decimal(len(plate)), Decimal(0), Decimal(0))

    def deadline(*args, **kwargs):
        raise NestingBudgetExceeded

    monkeypatch.setattr("enot.engineering.worker.physically_slice", fake_slice)
    if keep_verified:
        monkeypatch.setitem(HEURISTICS, "outline", deadline)
    else:
        monkeypatch.setattr("enot.engineering.worker.NEST_JOB_SECONDS", 0)

    url = f"{space}/engineering/nesting"
    job = api.add(url, {"items": [line]}, owner, 202)
    assert run_once(database, storage, SimpleNamespace(build="synthetic")) == 1
    finished = api.call("GET", f"{url}/{job['id']}", who=owner).json()
    result = finished["result"]
    assert result["budget_exhausted"] and not result["comparison_complete"]
    assert result["budget_reason"] == "nesting_time_limit"
    if keep_verified:
        assert finished["state"] == "done" and finished["error"] is None
        assert result["best_option_id"] == "reference.bottom_left"
        assert len(result["options"]) == 1 and result["options"][0]["verification"] == "fdm_slicer"
        assert result["comparisons"][1]["reason"] == "nesting_budget_exhausted"
    else:
        assert finished["state"] == "review" and finished["error"] == "nesting_budget_exhausted"
        assert result["best_option_id"] is None and result["options"] == []
