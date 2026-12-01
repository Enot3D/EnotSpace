import os
import re
import subprocess
import time
from datetime import timedelta
from decimal import Decimal
from uuid import uuid4

import pytest
import redis
import sqlalchemy as sa
from engineering_fixtures import MODELS, box
from test_files import run_worker, upload
from test_workflow import BRIEF

from enot import schema as t
from enot.core import now, set_tenant
from enot.engineering.contracts import MaterialProfile, PrinterProfile, Tariff
from enot.engineering.geometry import encode_stl
from enot.engineering.planning import arrange, grid
from enot.engineering.pricing import Usage, price
from enot.engineering.prusa import (
    FILAMENT,
    TIME,
    TIME_UNITS,
    Cancelled,
    PrusaSlicer,
    SliceError,
    profile_ini,
)
from enot.engineering.worker import cache_key, cached_slice, claim, fulfill, geometry
from enot.engineering.worker import run_once as run_slicing

D = Decimal
PRINTER = {
    "technology": "fdm",
    "bed_mm": [180, 180, 180],
    "materials": ["PLA"],
    "source": "Synthetic reference profile",
    "average_power_kw": "0.12",
    "depreciation_hour_cents": "2500",
    "maintenance_hour_cents": "500",
    "calibrated": True,
    "max_copies_per_plate": 6,
}
MATERIAL = {
    "family": "PLA",
    "density_g_cm3": 1.24,
    "color": "black",
    "source": "Synthetic reference spool",
    "diameter_mm": 1.75,
    "nozzle_c": 210,
    "bed_c": 60,
    "max_flow_mm3_s": 8,
    "fan_percent": 100,
}
TARIFF = {
    "electricity_kwh_cents": "650",
    "labor_hour_cents": "40000",
    "model_preparation_minutes": 2,
    "setup_minutes_per_plate": 3,
    "postprocess_minutes_per_piece": 1,
    "price_policy": "margin",
    "price_percent": "35",
    "packaging_cents": 3000,
    "rounding_cents": 100,
    "minimum_cents": 5000,
    "defective_percent": "5",
    "discount_tiers": [{"from_quantity": 6, "percent": "5"}],
    "rush_lead_hours": 4,
    "rush_percent": "20",
    "sla_resin_loss_ml_per_plate": "1",
    "sla_wash_cents_per_plate": 100,
    "sla_cure_cents_per_plate": 50,
    "sla_film_cents_per_plate": 20,
    "services": {
        "painting": {"name": "Painting", "cost_cents": 200, "sale_cents": 500, "per_piece": True}
    },
}


def printer(**changes):
    return PrinterProfile.model_validate(PRINTER | {"printer_id": uuid4()} | changes)


def material():
    return MaterialProfile.model_validate(MATERIAL | {"material_id": uuid4()})


@pytest.mark.parametrize("model", MODELS, ids=lambda model: model[0])
def test_geometry_in_validator_sandbox(model):
    _, data, kind, unit, size, issue = model
    report, mesh = geometry(data, kind, unit)
    if size is not None:
        assert report["size_mm"] == pytest.approx(size)
    if issue:
        assert issue in report["issues"] and not mesh
    else:
        assert report["issues"] == [] and mesh
        assert report["volume_mm3"] > 0 and report["surface_mm2"] > 0
    if model[0] == "cube":
        assert (report["volume_mm3"], report["surface_mm2"], report["components"]) == pytest.approx(
            (1000, 600, 1)
        )
    if model[0] == "oversize":
        assert not any(grid(o, printer(), 1, report["triangles"]) for o in report["orientations"])
    if model[0] == "decorative-robot":
        assert report["orientations"][0]["supports_likely"]


def test_price_components_and_sla_have_one_charge_each():
    spec = printer()
    tariff = Tariff.model_validate(TARIFF)
    usage = Usage(3600, 2, D(10), D(2), D(1))
    fdm = price(usage, 6, spec, tariff, 100, rush=True, services=["painting"])
    assert fdm["cost_lines_cents"]["electricity"] == 78
    assert fdm["cost_lines_cents"]["model_material"] == 1000
    assert fdm["cost_lines_cents"]["support_material"] == 200
    assert fdm["cost_lines_cents"]["slicer_process_material"] == 100
    assert fdm["cost_lines_cents"]["service:painting"] == 1200
    assert fdm["price_steps"]["discount_percent"] == 5
    assert fdm["material_required_expected"] == D(13) / D(".95")
    assert sum(fdm["cost_lines_cents"].values()) == fdm["planned_cost_cents"]
    assert fdm["total_cents"] % tariff.rounding_cents == 0
    sla = price(usage, 6, printer(technology="sla", materials=["resin"]), tariff, 100)
    assert sla["material_unit"] == "ml"
    assert sla["cost_lines_cents"]["off_slicer_material_losses"] == 200
    assert sla["cost_lines_cents"]["sla_release_film"] == 40
    assert sla["cost_lines_cents"]["sla_solvent_consumables"] == 200


def test_minimum_price_keeps_decimal_rounding():
    tariff = Tariff.model_validate(TARIFF | {"minimum_cents": 50001, "rounding_cents": 100})
    usage = Usage(120, 1, D("0.8"), D(0), D(0))
    result = price(usage, 1, printer(), tariff, 100)
    assert result["planned_cost_cents"] < tariff.minimum_cents
    assert result["total_cents"] == 50100


@pytest.mark.parametrize(
    ("fixture_index", "copies", "supports"), [(1, 1, False), (2, 1, True), (3, 6, False)]
)
def test_real_cli_matches_direct_reference(engine, tmp_path, fixture_index, copies, supports):
    name, data, kind, unit, _, _ = MODELS[fixture_index]
    report, mesh = geometry(data, kind, unit)
    orientation = report["orientations"][0]
    process = {
        "layer_height_mm": 0.2,
        "infill_percent": 18,
        "walls": 3,
        "supports": supports,
        "orientation": orientation,
    }
    p, m = printer(), material()
    offsets = grid(orientation, p, copies, report["triangles"])
    assert len(offsets) == copies
    plate = arrange(mesh, process, offsets)
    before = time.perf_counter()
    result = engine.estimate(plate, p, m, process, offsets=offsets)
    runtime = time.perf_counter() - before
    assert engine.estimate(plate, p, m, process, offsets=offsets) == result

    (tmp_path / "plate.stl").write_bytes(plate)
    (tmp_path / "printer.ini").write_text(profile_ini(p, m, process), encoding="ascii")
    env = {"LC_ALL": "C", "HOME": str(tmp_path)}
    if engine.libraries:
        env["LD_LIBRARY_PATH"] = ":".join(engine.libraries)
    subprocess.run(
        [
            str(engine.executable),
            "--datadir",
            ".",
            "--threads",
            "2",
            "--load",
            "printer.ini",
            "--dont-arrange",
            "--export-gcode",
            "--output",
            "reference.gcode",
            "plate.stl",
        ],
        env=env,
        cwd=tmp_path,
        check=True,
        capture_output=True,
        timeout=24,
    )
    output = (tmp_path / "reference.gcode").read_text(encoding="ascii")
    duration = next(TIME.match(line)[1] for line in output.splitlines() if TIME.match(line))
    reference_time = sum(int(n) * TIME_UNITS[u] for n, u in re.findall(r"(\d+)([dhms])", duration))
    reference_g = D(re.search(r"^; filament used \[g\] = ([\d.]+)", output, re.MULTILINE)[1])
    assert any(FILAMENT.match(line) for line in output.splitlines())
    assert result.print_seconds == reference_time
    assert abs(result.model + result.support + result.other - reference_g) <= D(".006")
    assert (result.support > 0) is supports
    assert result.other > 0
    estimate = price(result, copies, p, Tariff.model_validate(TARIFF), 120)
    print(
        f"{name}: {result}, wall {runtime:.3f}s, reference_g={reference_g}, "
        f"cost={estimate['planned_cost_cents']}k price={estimate['total_cents']}k"
    )


def test_cancel_running_child_and_cleanup(engine, tmp_path):
    report, mesh = geometry(bytes(encode_stl(box(20, 20, 20))), "stl", "millimeter")
    process = {
        "layer_height_mm": 0.2,
        "infill_percent": 18,
        "walls": 3,
        "supports": False,
        "orientation": report["orientations"][0],
    }
    isolated = PrusaSlicer(engine.executable, libraries=engine.libraries, scratch=tmp_path)

    def cancelled():
        raise Cancelled("operator cancelled")

    with pytest.raises(Cancelled):
        isolated.estimate(
            arrange(mesh, process, [(5, 5)]), printer(), material(), process, check=cancelled
        )
    assert list(tmp_path.iterdir()) == []


def test_cache_uses_tenant_binary_profile_and_offsets(engine):
    studio = uuid4()
    spec = {"printer": {"version": 1}, "material": {"version": 1}}
    key = cache_key(studio, "sha", "millimeter", engine, spec, {}, [(1, 1)])
    assert key != cache_key(uuid4(), "sha", "millimeter", engine, spec, {}, [(1, 1)])
    assert key != cache_key(studio, "sha", "millimeter", engine, spec, {}, [(2, 1)])
    assert key != cache_key(
        studio, "sha", "millimeter", engine, spec | {"printer": {"version": 2}}, {}, [(1, 1)]
    )

    class Cache(dict):
        def setex(self, key, _seconds, value):
            self[key] = value

    cache = Cache()
    usage = Usage(80, 1, D("2.55"), D(".22"), D(".01"))
    assert cached_slice(cache, key, lambda: usage) == usage
    assert cached_slice(cache, key, lambda: pytest.fail("cache miss")) == usage


def setup_studio(api, *, sla=False):
    owner, buyer, outsider = api.user("engineer", staff=True), api.user("buyer"), api.user("outsider")
    space, public = api.studio(f"engineering-{uuid4().hex[:8]}", owner)
    p = api.add(f"{space}/printers", {"name": "Reference", "technology": "sla" if sla else "fdm"}, owner)
    m = api.add(
        f"{space}/materials",
        {"name": "Reference", "unit": "ml" if sla else "g", "unit_cost_cents": 120},
        owner,
    )
    api.add(
        f"{space}/materials/{m['id']}/movements",
        {"kind": "receipt", "quantity": "2000", "reason": "test spool"},
        owner,
    )
    profile = PRINTER | {"printer_id": p["id"]}
    stock = MATERIAL | {"material_id": m["id"]}
    if sla:
        profile |= {"technology": "sla", "materials": ["resin"]}
        stock |= {"family": "resin"}
    for path, payload in (
        ("printer/reference", profile),
        ("material/reference", stock),
        ("tariff/default", TARIFF),
    ):
        api.call(
            "PUT",
            f"{space}/engineering/profiles/{path}",
            who=owner,
            payload={"expected_version": 0, "profile": payload},
            status=201,
        )
    return space, public, owner, buyer, outsider


def test_batch_api_stock_tenant_cancel_and_quote_snapshot(api, database, storage, engine, monkeypatch):
    space, public, owner, buyer, outsider = setup_studio(api)
    _, other, _, _, _ = setup_studio(api)
    asset = upload(api, public, buyer, bytes(encode_stl(box(35, 41, 8))), "piece.stl")
    req = api.add(
        f"{public}/requests",
        BRIEF
        | {"kind": "model", "asset_ids": [asset["id"]], "quantity": 7, "color": "black", "load": 1},
        buyer,
    )
    customer = f"{public}/requests/{req['id']}/engineering"
    staff = f"{space}/requests/{req['id']}/engineering"
    payload = {"asset_id": asset["id"], "unit": "millimeter"}
    api.add(f"{customer}/calculate", payload, buyer, 409)
    run_worker(api, database, storage)
    api.add(f"{customer}/calculate", payload, outsider, 404)
    api.add(f"{other}/requests/{req['id']}/engineering/calculate", payload, buyer, 404)
    first = api.add(f"{customer}/calculate", payload, buyer, 202, key="calculate-same")
    assert first == api.add(f"{customer}/calculate", payload, buyer, 202, key="calculate-same")
    second = api.add(f"{customer}/analyze", payload, buyer, 202)
    assert api.add(f"{customer}/jobs/{second['id']}/cancel", None, buyer, 200)["state"] == "cancelled"
    cache_url = os.getenv("ENOT_TEST_REDIS_URL")
    cache = redis.Redis.from_url(cache_url) if cache_url else None
    assert run_slicing(database, storage, engine, cache) == 1
    jid = first["id"]
    owner_result = api.call("GET", f"{staff}/jobs/{jid}", who=owner).json()
    assert owner_result["state"] == "done", owner_result
    options = owner_result["result"]["options"]
    assert {option["placement"]["plates"] for option in options} == {2, 7}
    if cache is not None:
        cached_job = api.add(f"{customer}/calculate", payload, buyer, 202)
        with monkeypatch.context() as patch:
            patch.setattr(
                engine, "estimate", lambda *args, **kwargs: pytest.fail("expected Redis cache hit")
            )
            assert run_slicing(database, storage, engine, cache) == 1
        assert (
            api.call("GET", f"{staff}/jobs/{cached_job['id']}", who=owner).json()["result"]["options"]
            == options
        )
        cache.close()
    api.call("GET", f"{customer}/jobs/{jid}", who=outsider, status=404)
    client = api.call("GET", f"{customer}/jobs/{jid}", who=buyer).json()
    assert "result" not in client and client["preliminary"]["total_cents"] > 0
    dates = {
        "expires_at": (now() + timedelta(hours=1)).isoformat(),
        "due_at": (now() + timedelta(days=7)).isoformat(),
        "inspected": True,
        "name": "Cap",
    }
    quote1 = api.add(f"{staff}/jobs/{jid}/quote", dates | {"revision": 0}, owner)
    assert quote1["version"] == 1
    assert quote1["technical"]["engineering"]["result"]["tariff"]["version"] == 1
    api.call(
        "PUT",
        f"{space}/engineering/profiles/tariff/default",
        who=owner,
        payload={"expected_version": 1, "profile": TARIFF | {"price_percent": "50"}},
        status=201,
    )
    quote2 = api.add(
        f"{staff}/jobs/{jid}/quote",
        dates
        | {
            "revision": quote1["request_revision"],
            "override_total_cents": 67890,
            "override_reason": "Approved override",
        },
        owner,
    )
    assert quote2["version"] == 2 and quote2["total_cents"] == 67890
    customer_quotes = api.call("GET", f"{public}/requests/{req['id']}/quotes", who=buyer).json()
    assert [q["status"] for q in customer_quotes] == ["offered", "superseded"]
    assert all("technical" not in q and "planned_cost_cents" not in q for q in customer_quotes)


def test_sla_manual_and_transient_retry(api, database, storage, monkeypatch):
    space, public, owner, buyer, _ = setup_studio(api, sla=True)
    data = bytes(encode_stl(box(10, 10, 10)))
    asset = upload(api, public, buyer, data, "figure.stl")
    req = api.add(
        f"{public}/requests",
        BRIEF | {"kind": "model", "asset_ids": [asset["id"]], "color": "black", "load": 1},
        buyer,
    )
    run_worker(api, database, storage)
    staff = f"{space}/requests/{req['id']}/engineering"
    job = api.add(f"{staff}/calculate", {"asset_id": asset["id"], "unit": "millimeter"}, owner, 202)
    studio = api.call("GET", f"{space}/me", who=owner).json()["id"]
    job_path = f"{staff}/jobs/{job['id']}"
    with monkeypatch.context() as patch:

        def unavailable(_key):
            raise OSError("temporary storage failure")

        patch.setattr(storage, "body", unavailable)
        task = claim(database, studio)
        fulfill(database, storage, None, None, task)
        response = api.call("GET", job_path, who=owner).json()
        assert response["state"] == "queued" and response["attempts"] == 1
    with database.begin() as conn:
        set_tenant(conn, studio)
        conn.execute(sa.update(t.engineering_jobs).values(available_at=now()))
    assert run_slicing(database, storage, None) == 1
    assert api.call("GET", job_path, who=owner).json()["state"] == "review"
    manual = api.add(
        f"{staff}/manual",
        {
            "printer": "reference",
            "material": "reference",
            "source": "external_slicer",
            "reason": "Operator verified the resin plate",
            "print_seconds": 3600,
            "plates": 1,
            "model_material": "10",
            "support_material": "2",
            "other_material": "1",
        },
        owner,
    )
    option = manual["result"]["options"][0]
    assert option["method"] == "external_slicer"
    assert option["price"]["material_unit"] == "ml" and not option["placement"]["verified"]


def test_slicer_timeout_cleans_scratch(engine, tmp_path, monkeypatch):
    isolated = PrusaSlicer(engine.executable, libraries=engine.libraries, scratch=tmp_path, timeout=1)
    monkeypatch.setattr(isolated, "sandbox_command", lambda *_: ["/usr/bin/sleep", "10"])
    process = {"layer_height_mm": 0.2, "infill_percent": 18, "walls": 3, "supports": False}
    with pytest.raises(SliceError, match="slicer_timeout"):
        isolated.estimate(bytes(encode_stl(box(20, 20, 20))), printer(), material(), process)
    assert list(tmp_path.iterdir()) == []


@pytest.mark.parametrize("fixture_index", [0, 4, 5, 6, 7, 15, 17, 19, 20, 21])
def test_cli_on_valid_meshes_across_formats(engine, fixture_index):
    _, data, kind, unit, _, _ = MODELS[fixture_index]
    report, mesh = geometry(data, kind, unit)
    p = printer()
    orientation = report["orientations"][0]
    process = {
        "layer_height_mm": 0.2,
        "infill_percent": 18,
        "walls": 2,
        "supports": False,
        "orientation": orientation,
    }
    offsets = grid(orientation, p, 1, report["triangles"])
    assert offsets
    stats = engine.estimate(arrange(mesh, process, offsets), p, material(), process, offsets=offsets)
    assert stats.print_seconds > 0 and stats.model > 0
