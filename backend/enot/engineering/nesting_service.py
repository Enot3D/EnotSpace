"""Studio-scoped nesting requests and immutable approved order requirements."""

from datetime import UTC
from uuid import UUID

import sqlalchemy as sa

from enot import contracts as c
from enot import schema as t
from enot.core import encode, fail, now, public_fields

from .contracts import Calculation, MaterialProfile, PrinterProfile
from .nesting_accounting import consumed_quantities
from .planning import eligible
from .service import JOBS, MAX_ACTIVE_JOBS, MODEL_FORMATS, active, latest, profile_snapshot

OPEN_ORDER = {"confirmed", "planned", "production", "quality"}
SAFE_AXES = {(1, 2, 3), (1, -2, -3), (1, -3, 2), (1, 3, -2), (-3, 2, 1), (3, 2, -1)}


def approved_process(scope, order, item, asset, line):
    technical = item["technical"]
    if technical.get("model_asset_id") and technical["model_asset_id"] != str(asset["id"]):
        fail(409, "nesting_model_differs_from_approved_quote")
    technology = technical.get("technology")
    if technology not in {"fdm", "sla"}:
        fail(409, "nesting_approved_technology_required")
    layer = technical.get("layer_height_mm")
    if not technical.get("material_id") or (
        technology == "fdm" and (not layer or technical.get("infill_percent") is None)
    ):
        fail(409, "nesting_approved_process_required")
    order_request = scope.get(t.requests, order["request_id"])

    position = next(
        (item for item in order_request["positions"] if str(asset["id"]) in item["asset_ids"]), None
    )
    process = technical.get("nesting")
    source = (
        scope.get(t.quotes, order["quote_id"])["technical"].get("engineering")
        if order["quote_id"]
        else None
    )
    axes = (1, 2, 3)
    unit = line.unit
    material_version = None
    settings = {"asset_id": line.asset_id, "unit": unit}
    if technology == "fdm" and source and source["result"]["method"] == "fdm_slicer":
        if source["asset_id"] != str(line.asset_id) or source["asset_sha256"] != asset["sha256"]:
            fail(409, "nesting_model_differs_from_approved_quote")
        approved = source["inputs"]["calculation"]
        if unit not in {"auto", approved["unit"]} and approved["unit"] != "auto":
            fail(409, "nesting_model_unit_differs_from_approved_quote")
        unit = approved["unit"] if approved["unit"] != "auto" else unit
        settings = approved | {"unit": unit}
        result = source["result"]
        original = result["process"]
        axes = tuple(original["orientation"]["axes"])
        # Single-model plans may append an approved rotation about Z before selecting the plate.
        if axes not in SAFE_AXES and (axes[1], -axes[0], axes[2]) not in SAFE_AXES:
            fail(409, "nesting_unrecognized_approved_orientation")
        process = {
            "walls": original["walls"],
            "supports": original["supports"],
            "nozzle_mm": result["printer"]["data"]["nozzle_mm"],
        }
        material_version = (result["material"]["code"], result["material"]["version"])
    if unit == "auto" and asset["format"] != "3mf":
        fail(422, "nesting_model_units_required")
    if technology == "sla":
        approved_process_data = c.SlaNestingProcess.model_validate(
            technical.get("sla_nesting") or {}
        ).model_dump()
        if source and source["result"]["printer"]["data"]["technology"] == "sla":
            approved_material = source["result"]["material"]
            material_version = (approved_material["code"], approved_material["version"])
    else:
        if process is None:
            fail(409, "nesting_approved_process_required")
        approved_process_data = c.NestingProcess.model_validate(process).model_dump()
        approved_process_data["infill_percent"] = technical["infill_percent"]
    approved_process_data.update(
        {"technology": technology, "layer_height_mm": float(layer) if layer is not None else None}
    )
    return (
        {
            "order_id": order["id"],
            "item_id": item["id"],
            "asset_id": asset["id"],
            "material_id": UUID(technical["material_id"]),
            "quantity": line.quantity,
            "axes": axes,
            "due_at": order["due_at"].astimezone(UTC).isoformat() if order["due_at"] else None,
            "unit": unit,
            "asset_sha256": asset["sha256"],
            "format": asset["format"],
            "asset_size_bytes": asset["size_bytes"],
            "color": position["color"] if position else order_request["color"],
            "conditions": Calculation.model_validate(settings).model_dump(mode="json"),
        },
        approved_process_data,
        material_version,
    )


def snapshot(scope, body, manual=None):
    rows, process, material_version = [], None, None
    consumed = consumed_quantities(scope, [line.item_id for line in body.items])
    for line in body.items:
        order = scope.get(t.orders, line.order_id)
        item = scope.get(t.items, line.item_id, t.items.c.order_id == order["id"])
        if order["archived"] or order["status"] not in OPEN_ORDER:
            fail(409, "nesting_order_unavailable")
        if line.quantity > item["quantity"] - consumed.get(item["id"], 0):
            fail(409, "nesting_quantity_not_available")
        asset = scope.get(t.assets, line.asset_id, t.assets.c.request_id == order["request_id"])
        if asset["state"] != "ready" or asset["format"] not in MODEL_FORMATS:
            fail(409, "nesting_model_not_ready")
        row, current_process, approved_material = approved_process(scope, order, item, asset, line)
        if process and process["technology"] != current_process["technology"]:
            fail(409, "nesting_incompatible_technology")
        if rows and rows[0]["material_id"] != row["material_id"]:
            fail(409, "nesting_incompatible_material")
        if material_version and approved_material and material_version != approved_material:
            fail(409, "nesting_incompatible_material_profile")
        if process and process != current_process:
            fail(409, "nesting_incompatible_process")
        process = current_process
        material_version = material_version or approved_material
        rows.append(row)

    if sum({row["asset_id"]: row["asset_size_bytes"] for row in rows}.values()) > 256 * 1024**2:
        fail(422, "nesting_combined_asset_limit")
    material_id = rows[0]["material_id"]
    material_rows = [
        row
        for row in latest(scope, "material", body.material_profile)
        if row["active"] and row["data"]["material_id"] == str(material_id)
    ]
    if material_version:
        material_rows = [
            row for row in material_rows if (row["code"], row["version"]) == material_version
        ]
    if len(material_rows) != 1:
        fail(409, "nesting_matching_material_profile_required")
    material = MaterialProfile.model_validate(material_rows[0]["data"])
    technology = process["technology"]
    if (material.family == "resin") != (technology == "sla"):
        fail(409, "nesting_incompatible_material_technology")
    if any(
        row["color"] and row["color"].strip().casefold() != material.color.casefold() for row in rows
    ):
        fail(409, "nesting_incompatible_material_color")
    stock = scope.get(t.materials, material_id)
    if stock["unit"] != ("ml" if technology == "sla" else "g"):
        fail(409, "nesting_incompatible_stock_unit")

    printers = []
    exclusions = []
    layer = process["layer_height_mm"]
    requirements = [(line, Calculation.model_validate(line["conditions"])) for line in rows]
    for row in latest(scope, "printer", manual.printer if manual else None):
        if not row["active"]:
            continue
        profile = PrinterProfile.model_validate(row["data"])
        hardware = scope.get(t.printers, profile.printer_id)
        if (
            hardware["state"] != "available"
            or hardware["technology"] != technology
            or profile.technology != technology
            or (
                technology == "fdm"
                and (not profile.calibrated or abs(profile.nozzle_mm - process["nozzle_mm"]) > 1e-8)
            )
            or (layer is not None and not profile.min_layer_mm <= layer <= profile.max_layer_mm)
            or any(
                not eligible(line, calculation, profile, material) for line, calculation in requirements
            )
        ):
            exclusions.append({"printer": row["code"], "reason": "incompatible_printer_profile"})
            continue
        printers.append(profile_snapshot(row))
    if not printers:
        fail(409, "nesting_no_compatible_printer")
    tariff = profile_snapshot(active(scope, "tariff", "default")) if technology == "fdm" else None
    return {
        "items": rows,
        "request": body.model_dump(mode="json"),
        "process": process,
        "material": profile_snapshot(material_rows[0]),
        "printers": printers,
        "incompatible_printers": exclusions,
        "inventory": public_fields(stock, "unit on_hand reserved unit_cost_cents revision"),
        "tariff": tariff,
    }


def start(scope, body, manual=None, parent=None, *, production_key=None):
    pending = scope.conn.scalar(
        sa.select(sa.func.count())
        .select_from(JOBS)
        .where(
            scope.filter(JOBS),
            JOBS.c.state.in_(["queued", "running"]),
        )
    )
    if pending >= MAX_ACTIVE_JOBS:
        fail(429, "engineering_queue_full")
    payload = snapshot(scope, body, manual)
    if production_key:
        payload["production_key"] = production_key
    if manual:
        payload["manual"] = manual.model_dump(mode="json")
        payload["parent_id"] = parent
    job = scope.add(
        JOBS, actor=scope.uid, kind="nest", state="queued", input=encode(payload), available_at=now()
    )
    scope.event("engineering.nesting.queued", job["id"], item_count=len(body.items), parent_id=parent)
    return view(job)


def get(scope, job_id):
    return scope.get(JOBS, job_id, JOBS.c.kind == "nest")


def view(row):
    return public_fields(row, "id state created_at attempts error result") | {
        "parent_id": row["input"].get("parent_id"),
        "material_id": row["input"].get("material", {}).get("data", {}).get("material_id"),
        "technology": row["input"]["process"].get("technology", "fdm"),
    }


def adjust(scope, job_id, body, request_model):
    parent = get(scope, job_id)
    if parent["state"] not in {"done", "review"}:
        fail(409, "nesting_layout_not_available")
    if scope.conn.execute(
        scope.rows(t.nesting_receipts, t.nesting_receipts.c.batch_id == job_id).limit(1)
    ).first():
        fail(409, "nesting_batch_already_recorded")
    return start(scope, request_model.model_validate(parent["input"]["request"]), body, job_id)
