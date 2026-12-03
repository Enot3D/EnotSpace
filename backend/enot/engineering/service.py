from datetime import timedelta
from decimal import Decimal

import sqlalchemy as sa

from enot import contracts as c
from enot import schema as t
from enot import workflow
from enot.core import customer_resource, encode, fail, now, public_fields

from .contracts import MaterialProfile, PrinterProfile
from .planning import eligible, manual_option, stock_sufficient
from .pricing import EstimateError

PROFILES = t.engineering_profiles
JOBS = t.engineering_jobs
MODEL_FORMATS = {"stl", "obj", "3mf"}
MAX_ACTIVE_JOBS = 12


def latest(scope, kind, code=None):
    query = scope.rows(PROFILES, PROFILES.c.kind == kind)
    if code is not None:
        query = query.where(PROFILES.c.code == code)
    return scope.select(
        query.distinct(PROFILES.c.code).order_by(PROFILES.c.code, PROFILES.c.version.desc())
    )


def active(scope, kind, code):
    records = latest(scope, kind, code)
    if not records or not records[0]["active"]:
        fail(404, "engineering_profile_not_found")
    return records[0]


def profile_snapshot(row):
    return encode(public_fields(row, "kind code version data"))


def write_profile(scope, kind, code, body):
    previous = latest(scope, kind, code)
    version = previous[0]["version"] if previous else 0
    if version != body.expected_version:
        fail(409, "engineering_profile_version_conflict")
    if len(latest(scope, kind)) >= 40 and not previous:
        fail(409, "engineering_profile_limit_reached")
    if kind == "printer":
        printer = scope.get(t.printers, body.profile.printer_id)
        if printer["technology"] != body.profile.technology:
            fail(422, "printer_technology_mismatch")
    elif kind == "material":
        material = scope.get(t.materials, body.profile.material_id)
        if material["unit"] != ("ml" if body.profile.family == "resin" else "g"):
            fail(422, "material_unit_mismatch")
    row = scope.add(
        PROFILES,
        kind=kind,
        code=code,
        version=version + 1,
        active=body.active,
        data=body.profile.model_dump(mode="json"),
        actor=scope.uid,
    )
    scope.event("engineering.profile", row["id"], kind=kind, code=code, version=version + 1)
    return row


def snapshot_candidates(scope, request, calculation):
    tariffs = latest(scope, "tariff", "default")
    if not tariffs or not tariffs[0]["active"]:
        return []
    tariff = profile_snapshot(tariffs[0])
    printers = {
        str(row["id"]): row
        for row in scope.select(scope.rows(t.printers, t.printers.c.state == "available"))
    }
    inventory = {
        str(row["id"]): row
        for row in scope.select(scope.rows(t.materials, t.materials.c.on_hand > t.materials.c.reserved))
    }
    materials = [
        row
        for row in latest(scope, "material")
        if row["active"] and row["data"]["material_id"] in inventory
    ]
    candidates = []
    for record in latest(scope, "printer"):
        printer = printers.get(record["data"]["printer_id"])
        if not record["active"] or not printer:
            continue
        profile = PrinterProfile.model_validate(record["data"])
        if printer["technology"] != profile.technology:
            continue
        for row in materials:
            material = MaterialProfile.model_validate(row["data"])
            stock = inventory[row["data"]["material_id"]]
            if stock["unit"] != ("ml" if profile.technology == "sla" else "g"):
                continue
            if eligible(request, calculation, profile, material):
                candidates.append(
                    {
                        "printer": profile_snapshot(record),
                        "material": profile_snapshot(row),
                        "stock": encode(
                            public_fields(stock, "id unit on_hand reserved unit_cost_cents revision")
                        ),
                        "tariff": tariff,
                    }
                )
    return candidates[:40]


def get_job(scope, request_id, job_id):
    customer_resource(scope, t.requests, request_id)
    return scope.get(JOBS, job_id, JOBS.c.request_id == request_id)


def job_view(row, staff=False):
    value = public_fields(row, "id request_id asset_id kind state created_at")
    value["unit"] = row["input"].get("calculation", {}).get("unit")
    result = row["result"]
    if staff:
        return value | {"result": result, "error": row["error"], "attempts": row["attempts"]}
    if row["state"] in {"review", "failed"}:
        issues = (result or {}).get("issues", [])
        if "confirm_model_units" in issues:
            return value | {
                "message": "Уточните единицы измерения модели.",
                "model": {"size_mm": None, "unit_confirmation_required": True},
            }
        message = "Для этой модели нужен расчёт специалиста."
        if "no_compatible_printer_material_and_stock" in issues:
            message = "Нет подходящего принтера или материала для этих размеров и требований. Студия проверит варианты вручную."
        return value | {"message": message}
    if result and result.get("options"):
        estimate = result["options"][0]["price"]
        priority = row["input"]["request"]["priority"]
        return value | {
            "preliminary": {
                "total_cents": estimate["total_cents"],
                "lead_seconds": estimate["lead_seconds"],
                "description": (
                    "Изготовление с учётом заявленной нагрузки."
                    if priority == "strength"
                    else "Изготовление с приоритетом внешнего вида."
                ),
            }
        }
    if result and result.get("geometry"):
        geometry = result["geometry"]
        value["model"] = {
            "size_mm": geometry.get("size_mm"),
            "unit_confirmation_required": ("confirm_model_units" in geometry.get("issues", [])),
        }
    fit = (result or {}).get("printer_fit")
    if fit and all(printer["fits"] is False for printer in fit):
        value["message"] = (
            "Модель не помещается на доступные платформы с указанными единицами. Проверьте размер или согласуйте изготовление со студией."
        )
    return value


def start(scope, request_id, body, kind):
    request = customer_resource(scope, t.requests, request_id)
    if request["status"] in {"accepted", "rejected"}:
        fail(409, "request_closed")
    asset = scope.get(t.assets, body.asset_id, t.assets.c.request_id == request_id)
    if asset["state"] != "ready" or asset["format"] not in MODEL_FORMATS:
        fail(409, "model_not_ready")
    open_count = scope.conn.scalar(
        sa.select(sa.func.count())
        .select_from(JOBS)
        .where(
            scope.filter(JOBS),
            JOBS.c.state.in_(["queued", "running"]),
        )
    )
    if open_count >= MAX_ACTIVE_JOBS:
        fail(429, "engineering_queue_full")
    snapshot = public_fields(
        request, "priority load detail color quantity manual_review auto_slicing_allowed revision"
    )
    position = next(
        (item for item in request["positions"] if str(asset["id"]) in item["asset_ids"]), None
    )
    if position and position["kind"] == "model":
        snapshot.update(public_fields(position, "priority load detail color quantity"))
        snapshot["auto_slicing_allowed"] = (
            not position["responsible_part"] and (position["load"] or 0) < 4
        )
    model_count = (
        1
        if position
        else scope.conn.scalar(
            sa.select(sa.func.count())
            .select_from(t.assets)
            .where(
                scope.filter(t.assets),
                t.assets.c.request_id == request_id,
                t.assets.c.format.in_(MODEL_FORMATS),
                t.assets.c.state != "rejected",
            )
        )
    )
    criteria = {
        "request": snapshot,
        "calculation": body.model_dump(mode="json"),
        "multiple_models": model_count > 1,
    }
    if kind == "analyze":
        available = {
            str(row["id"])
            for row in scope.select(scope.rows(t.printers, t.printers.c.state == "available"))
        }
        criteria["printers"] = [
            profile_snapshot(row)
            for row in latest(scope, "printer")
            if row["active"] and row["data"]["printer_id"] in available
        ]
    else:
        criteria["candidates"] = snapshot_candidates(scope, snapshot, body)
    row = scope.add(
        JOBS,
        request_id=request_id,
        asset_id=asset["id"],
        actor=scope.uid,
        kind=kind,
        state="queued",
        input=encode(criteria),
    )
    scope.event(f"engineering.{kind}.queued", row["id"], request_id=request_id)
    return job_view(row, scope.role in {"owner", "admin"})


def manual(scope, request_id, body):
    request = scope.get(t.requests, request_id)
    if request["status"] in {"accepted", "rejected"}:
        fail(409, "request_closed")
    p = active(scope, "printer", body.printer)
    m = active(scope, "material", body.material)
    tariff = active(scope, "tariff", "default")
    stock = scope.get(t.materials, m["data"]["material_id"])
    printer = scope.get(t.printers, p["data"]["printer_id"])
    if (
        m["data"]["family"] not in p["data"]["materials"]
        or printer["technology"] != p["data"]["technology"]
        or stock["unit"] != ("ml" if printer["technology"] == "sla" else "g")
    ):
        fail(422, "incompatible_manual_profiles")
    spec = {
        "printer": profile_snapshot(p),
        "material": profile_snapshot(m),
        "tariff": profile_snapshot(tariff),
        "stock": encode(public_fields(stock, "id unit on_hand reserved unit_cost_cents revision")),
    }
    try:
        option = manual_option(spec, body, request["quantity"])
    except EstimateError as error:
        fail(422, str(error))
    row = scope.add(
        JOBS,
        request_id=request_id,
        actor=scope.uid,
        kind="manual",
        state="done",
        input=encode(
            {
                "manual": body.model_dump(mode="json"),
                "request": public_fields(
                    request,
                    "priority load detail color quantity manual_review auto_slicing_allowed revision",
                ),
            }
        ),
        result=encode({"options": [option], "recommendations": [], "issues": []}),
    )
    scope.event("engineering.manual.done", row["id"], request_id=request_id, source=body.source)
    return job_view(row, True)


def save_quote(scope, request_id, job_id, body):
    job = get_job(scope, request_id, job_id)
    if (
        job["state"] != "done"
        or job["kind"] == "analyze"
        or body.option >= len(job["result"]["options"])
    ):
        fail(409, "engineering_option_unavailable")
    request = scope.get(t.requests, request_id)
    if len(request["positions"]) > 1:
        fail(409, "multi_position_quote_required")
    if job["input"]["request"]["revision"] != request["revision"]:
        # An earlier offer increments revision without changing requirements.
        keys = (
            "priority",
            "load",
            "detail",
            "color",
            "quantity",
            "manual_review",
            "auto_slicing_allowed",
        )
        if any(request[key] != job["input"]["request"][key] for key in keys):
            fail(409, "engineering_request_changed")
    option = job["result"]["options"][body.option]
    if option["method"] != "fdm_slicer" and not body.inspected:
        fail(409, "manual_review_required")
    calculation = option["price"]
    material_id = option["material"]["data"]["material_id"]
    stock = scope.get(t.materials, material_id)
    if option["method"] == "fdm_slicer":
        for kind in ("printer", "material"):
            current = latest(scope, kind, option[kind]["code"])
            if (
                not current
                or not current[0]["active"]
                or current[0]["version"] != option[kind]["version"]
            ):
                fail(409, "engineering_resources_changed")
        printer = scope.get(t.printers, option["printer"]["data"]["printer_id"])
        if (
            printer["state"] != "available"
            or stock["unit"] != calculation["material_unit"]
            or stock["unit_cost_cents"] != calculation["material_per_unit_cents"]
            or not stock_sufficient(stock, Decimal(calculation["material_required_expected"]))
        ):
            fail(409, "engineering_resources_changed")
    if body.due_at < now() + timedelta(seconds=calculation["lead_seconds"]) and not body.inspected:
        fail(422, "quote_due_before_estimate")
    total = (
        calculation["total_cents"] if body.override_total_cents is None else body.override_total_cents
    )
    quantity = calculation["quantity"]
    each, remainder = divmod(total, quantity)
    process = option["process"] or {}
    technical = c.Technical(
        model_asset_id=job["asset_id"],
        technology=option["printer"]["data"]["technology"],
        material_id=material_id,
        layer_height_mm=process.get("layer_height_mm"),
        infill_percent=process.get("infill_percent"),
        notes=option.get("reason", ""),
    )
    lines = [
        c.QuoteLine(name=body.name, quantity=count, unit_price_cents=unit_price, technical=technical)
        for count, unit_price in ((quantity - remainder, each), (remainder, each + 1))
        if count
    ]
    return workflow.create_quote(
        scope,
        request_id,
        c.QuoteInput(
            revision=body.revision,
            expires_at=body.expires_at,
            due_at=body.due_at,
            inspected=body.inspected,
            planned_cost_cents=calculation["planned_cost_cents"],
            lines=lines,
        ),
        engineering=encode(
            {
                "job_id": job_id,
                "option": body.option,
                "inputs": {key: value for key, value in job["input"].items() if key != "candidates"},
                "asset_id": job["asset_id"],
                "result": option,
                "asset_sha256": job["result"].get("asset_sha256"),
                "override_reason": body.override_reason,
                "final_price_cents": total,
                "final_expected_profit_cents": total - calculation["planned_cost_cents"],
            }
        ),
    )
