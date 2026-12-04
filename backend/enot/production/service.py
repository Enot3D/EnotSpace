"""Generate verified alternatives and assemble reviewable production plans."""

from collections import Counter, defaultdict
from dataclasses import asdict
from datetime import UTC, datetime
from decimal import ROUND_CEILING, Decimal
from uuid import UUID

import sqlalchemy as sa
from fastapi import HTTPException
from pydantic import ValidationError

from enot import schema as t
from enot.core import encode, fail, fingerprint, now, public_fields, require_revision
from enot.engineering import nesting_service
from enot.engineering.contracts import NestingLine, NestingRequest, PrinterProfile, Tariff
from enot.engineering.nesting_accounting import consumed_quantities
from enot.engineering.pricing import Usage, price
from enot.engineering.service import MAX_ACTIVE_JOBS, MODEL_FORMATS, latest
from enot.inventory import accounting as inventory

from . import contracts as c
from . import scheduler as s

D = Decimal
JOBS = t.engineering_jobs
PLATES = t.production_plates
LINES = t.production_lines
ACTIVE = ("queued", "running")
MAX_ORDERS = 100
MAX_ITEMS = 300


def settings(scope):
    row = scope.one(t.production_settings)
    return (
        c.Settings.model_validate(row["data"]) if row else c.Settings(enabled=False),
        row["revision"] if row else 0,
    )


def save_settings(scope, body):
    row = scope.one(t.production_settings)
    if row:
        require_revision(row, body.revision)
    elif body.revision != 0:
        fail(409, "revision_conflict")
    for worker in {shift.worker for shift in body.shifts}:
        scope.get(t.members, worker, t.members.c.active.is_(True), t.members.c.role != "customer")
    for printer in {block.printer for block in body.maintenance}:
        scope.get(t.printers, printer)
    for order in body.priorities:
        scope.get(t.orders, order)
    data = body.model_dump(mode="json", exclude={"revision"})
    row = (
        scope.change(t.production_settings, row["id"], data=data)
        if row
        else scope.add(t.production_settings, data=data, revision=1)
    )
    scope.event("production.settings.updated", row["id"])
    return data | {"revision": row["revision"]}


def epoch(value):
    return int(value.timestamp())


def date(value):
    return datetime.fromtimestamp(value, UTC)


def plate_lines(scope, order, statuses):
    return scope.select(
        scope.rows(LINES, LINES.c.order_id == order)
        .join(PLATES, sa.and_(PLATES.c.studio_id == LINES.c.studio_id, PLATES.c.id == LINES.c.plate_id))
        .where(PLATES.c.status.in_(statuses))
    )


def order_in_smart_production(scope, order):
    return bool(plate_lines(scope, order, ("queued", "running", "done", "failed")))


def active_plates(scope):
    return scope.select(scope.rows(PLATES, PLATES.c.status.in_(ACTIVE)).order_by(PLATES.c.id))


def input_orders(scope, config, replace_queued):
    priorities = {key: value for key, value in config.priorities.items() if value}
    priority = sa.case(priorities, value=t.orders.c.id, else_=0) if priorities else sa.literal(0)
    orders = scope.select(
        scope.rows(
            t.orders, t.orders.c.archived.is_(False), t.orders.c.status.in_(nesting_service.OPEN_ORDER)
        )
        .order_by(priority.desc(), t.orders.c.due_at.asc().nulls_last(), t.orders.c.id)
        .limit(MAX_ORDERS + 1)
    )
    orders.sort(
        key=lambda order: (
            -config.priorities.get(order["id"], 0),
            order["due_at"] or datetime.max.replace(tzinfo=UTC),
            order["id"],
        )
    )
    selected = {row["id"]: row for row in orders[:MAX_ORDERS]}
    legacy = {
        row["order_id"]
        for row in scope.select(
            scope.rows(
                t.jobs,
                t.jobs.c.order_id.in_(selected),
                sa.or_(
                    t.jobs.c.status != "cancelled",
                    sa.exists(
                        sa.select(t.reservations.c.id).where(
                            t.reservations.c.studio_id == t.jobs.c.studio_id,
                            t.reservations.c.job_id == t.jobs.c.id,
                            t.reservations.c.consumed > 0,
                        )
                    ),
                ),
            )
        )
    }
    items = scope.select(
        scope.rows(t.items, t.items.c.order_id.in_(selected))
        .order_by(t.items.c.order_id, t.items.c.id)
        .limit(MAX_ITEMS + 1)
    )
    physical = consumed_quantities(scope, [item["id"] for item in items])
    protected = ("done", "running") if replace_queued else ("done", "running", "queued")
    counts = dict(
        scope.conn.execute(
            sa.select(LINES.c.item_id, sa.func.sum(LINES.c.quantity))
            .join(
                PLATES, sa.and_(PLATES.c.studio_id == LINES.c.studio_id, PLATES.c.id == LINES.c.plate_id)
            )
            .where(scope.filter(LINES), LINES.c.order_id.in_(selected), PLATES.c.status.in_(protected))
            .group_by(LINES.c.item_id)
        ).all()
    )
    demand, work, issues = {}, {}, {}
    if len(orders) > MAX_ORDERS or len(items) > MAX_ITEMS:
        issues["limit"] = "production_input_limit"
    for item in items[:MAX_ITEMS]:
        order_id, item_id = item["order_id"], item["id"]
        order = selected[order_id]
        qty = item["quantity"] - counts.get(item_id, 0) - physical.get(item_id, 0)
        if qty <= 0:
            continue
        key = str(item_id)
        demand[key] = s.Demand(
            str(order_id),
            epoch(order["due_at"]) if order["due_at"] else None,
            config.priorities.get(order_id, 0),
            epoch(order["created_at"]),
        )
        if order_id in legacy:
            issues[key] = "production_manual_jobs_exist"
        elif not order["request_id"] or qty > 100:
            issues[key] = "production_requires_approved_model"
        else:
            work[key] = (order, item, qty)
    return selected, demand, work, issues


def profiles_key(scope):
    return fingerprint(
        [
            (
                kind,
                [
                    (row["code"], row["version"], row["active"])
                    for row in sorted(latest(scope, kind), key=lambda row: row["code"])
                ],
            )
            for kind in ("printer", "material", "tariff")
        ]
    )


def catalogs(scope, work, issues):
    singles = []
    compatible = defaultdict(list)
    for key, (order, item, qty) in work.items():
        technical = item["technical"]
        try:
            quote = scope.get(t.quotes, order["quote_id"]) if order["quote_id"] else None
            engineering = (quote["technical"].get("engineering") or {}) if quote else {}
            asset_id = technical.get("model_asset_id") or engineering.get("asset_id")
            if asset_id:
                asset = scope.one(
                    t.assets,
                    t.assets.c.id == UUID(asset_id),
                    t.assets.c.request_id == order["request_id"],
                )
            elif quote and len(quote["lines"]) == 1:
                candidates = scope.select(
                    scope.rows(
                        t.assets,
                        t.assets.c.request_id == order["request_id"],
                        t.assets.c.format.in_(MODEL_FORMATS),
                    ).limit(2)
                )
                asset = candidates[0] if len(candidates) == 1 else None
            else:
                asset = None
            if not asset or asset["format"] not in MODEL_FORMATS or asset["state"] != "ready":
                issues[key] = "nesting_model_not_ready"
                continue
            approved_unit = engineering.get("inputs", {}).get("calculation", {}).get("unit")
            default_unit = "auto" if asset["format"] == "3mf" else "millimeter"
            line = NestingLine(
                order_id=order["id"],
                item_id=item["id"],
                asset_id=asset["id"],
                quantity=qty,
                unit=approved_unit if approved_unit and approved_unit != "auto" else default_unit,
            )
            _, process, material = nesting_service.approved_process(scope, order, item, asset, line)
        except (HTTPException, ValidationError, ValueError, TypeError) as error:
            issues[key] = (
                error.detail["code"] if isinstance(error, HTTPException) else "production_invalid_model"
            )
            continue
        signatures = (str(technical["material_id"]), process, material)
        compatible[fingerprint(signatures)].append(line)
        singles.append((line,))
    groups = []
    for group in compatible.values():
        group.sort(
            key=lambda line: (
                work[str(line.item_id)][0]["due_at"] or datetime.max.replace(tzinfo=UTC),
                str(line.order_id),
            )
        )
        for index in range(0, len(group), 2):
            pair = group[index : index + 2]
            if (
                len(pair) == 2
                and pair[0].order_id != pair[1].order_id
                and sum(line.quantity for line in pair) <= 100
            ):
                groups.append(tuple(pair))
    return singles + groups


def preparation_key(lines, work, versions, printers):
    return fingerprint(
        [
            [line.model_dump(mode="json") for line in lines],
            [work[str(line.item_id)][0]["due_at"] for line in lines],
            versions,
            printers,
        ]
    )


def recent_candidates(scope, keys):
    if not keys:
        return {}
    rows = scope.select(
        scope.rows(
            JOBS,
            JOBS.c.kind == "nest",
            JOBS.c.input["production_key"].astext.in_(keys),
            JOBS.c.state != "cancelled",
        ).order_by(JOBS.c.created_at, JOBS.c.id)
    )
    return {entry["input"]["production_key"]: entry for entry in rows}


def catalog_snapshot(scope, config, replace_queued, printers):
    orders, demand, work, issues = input_orders(scope, config, replace_queued)
    versions = profiles_key(scope)
    available = sorted(str(row["id"]) for row in printers if row["state"] == "available")
    catalog = {
        preparation_key(lines, work, versions, available): lines
        for lines in catalogs(scope, work, issues)
    }
    return orders, demand, issues, catalog, recent_candidates(scope, catalog)


def prepare(scope, *, retry=False):
    config, _ = settings(scope)
    if not config.enabled:
        return {"queued": 0, "issues": {"settings": "production_enable_first"}}
    printers = scope.select(scope.rows(t.printers))
    _, _, issues, catalog, recent = catalog_snapshot(scope, config, True, printers)
    pending = int(
        scope.conn.scalar(
            sa.select(sa.func.count())
            .select_from(JOBS)
            .where(scope.filter(JOBS), JOBS.c.state.in_(["queued", "running"]))
        )
    )
    capacity = max(0, MAX_ACTIVE_JOBS - pending)
    queued = 0
    for key, lines in catalog.items():
        if queued >= min(4, capacity):
            break
        previous = recent.get(key)
        if previous and (not retry or previous["state"] != "failed"):
            continue
        try:
            body = NestingRequest(items=list(lines))
            result = nesting_service.start(scope, body, production_key=key)
        except HTTPException as error:
            for line in lines:
                issues.setdefault(str(line.item_id), error.detail["code"])
            continue
        if result:
            queued += 1
    return {"queued": queued, "pending": pending + queued, "issues": issues}


def calendar_constraints(scope, printers, plates, config, anchor, stop):
    unavailable, staff_busy, shifts = defaultdict(list), defaultdict(list), defaultdict(list)
    names = {str(row["id"]): row for row in printers}
    for key, printer in names.items():
        unavailable[key]
        if printer["state"] != "available":
            unavailable[key].append((anchor, stop))
    for block in config.maintenance:
        unavailable[str(block.printer)].append((epoch(block.start), epoch(block.end)))
    active_staff = {
        row["id"]
        for row in scope.select(
            scope.rows(t.members, t.members.c.active.is_(True), t.members.c.role != "customer")
        )
    }
    for shift in config.shifts:
        if shift.worker in active_staff:
            shifts[str(shift.worker)].append((epoch(shift.start), epoch(shift.end)))
    for worker in shifts:
        shifts[worker].sort()
    # Existing manual jobs have no reliable duration. Keep those machines out of
    # automatic assignment until their jobs are completed or cancelled.
    legacy = scope.select(scope.rows(t.jobs, t.jobs.c.status.in_(("queued", "running"))))
    for row in legacy:
        unavailable[str(row["printer_id"])].append((anchor, stop))
    for row in plates:
        slot = row["data"]["slot"]
        printer = str(row["printer_id"])
        if row["status"] == "running" and slot["end"] <= anchor:
            # Unknown remaining time after a missed forecast. Await operator input.
            unavailable[printer].append((anchor, stop))
            continue
        unavailable[printer].append((slot["start"], slot["end"]))
        if slot["setup_by"]:
            staff_busy[slot["setup_by"]].append((slot["start"], slot["print_start"]))
        if slot["post_by"]:
            staff_busy[slot["post_by"]].append((slot["post_start"], slot["end"]))
    return unavailable, shifts, staff_busy


def measured_options(recent, stock, issues, sla_tariff, primary_items):
    options, detail = [], {}
    for job in recent.values():
        lines = {line["item_id"]: line for line in job["input"]["items"]}
        result = job["result"] or {}
        sla = result.get("technology") == "sla"
        confirmations = result.get("external_sla", {})
        if sla and (not confirmations or not sla_tariff):
            for key in lines:
                issues.setdefault(key, "sla_geometry_only")
            continue
        if not sla and not result.get("slicer"):
            for key in lines:
                issues.setdefault(key, job["error"] or "production_awaits_slicing")
            continue
        material = job["input"]["material"]["data"]["material_id"]
        cost = stock.get(material)
        if not cost or cost["unit"] != ("ml" if sla else "g"):
            continue
        tariff = sla_tariff if sla else Tariff.model_validate(job["input"]["tariff"]["data"])
        for variant in result["options"]:
            external = confirmations.get(variant["id"]) if sla else None
            if (not variant["verified"] and not external) or not variant["plates"]:
                continue
            profile = PrinterProfile.model_validate(variant["printer_profile"]["data"])
            key = f"{job['id']}:{variant['id']}"
            plates, data = [], []
            prepared = set()
            for plate in variant["plates"]:
                reading = external["plates"][plate["index"]] if external else None
                if reading:
                    usage = Usage(reading["print_seconds"], 1, D(reading["resin_ml"]), D(0), D(0))
                else:
                    usage = Usage(
                        plate["print_seconds"],
                        1,
                        *(D(plate["usage"][part]) for part in ("model", "support", "other")),
                    )
                counts = Counter(entry["item_id"] for entry in plate["placements"])
                order_counts = Counter()
                for item, quantity in counts.items():
                    order_counts[lines[item]["order_id"]] += quantity
                estimates = price(usage, sum(counts.values()), profile, tariff, cost["unit_cost_cents"])
                price_lines = estimates["cost_lines_cents"]
                new_orders = {
                    line["order_id"]
                    for item, line in lines.items()
                    if item in counts and item == primary_items[line["order_id"]]
                } - prepared
                # Fixed order costs are allocated on the first associated plate within this option.
                fixed = (
                    tariff.other_order_cents
                    + tariff.packaging_cents
                    + price_lines["model_preparation_labor"]
                ) * len(new_orders)
                computed = (
                    estimates["planned_cost_cents"]
                    - price_lines["model_preparation_labor"]
                    - tariff.packaging_cents
                    - tariff.other_order_cents
                    + fixed
                )
                prepared.update(new_orders)
                waste = tariff.sla_resin_loss_ml_per_plate if sla else tariff.fdm_waste_g_per_plate
                quantity = usage.model + usage.support + usage.other + waste
                milli = int((quantity * 1000).to_integral_value(rounding=ROUND_CEILING))
                plates.append(
                    s.Plate(
                        usage.print_seconds,
                        (
                            tariff.setup_minutes_per_plate
                            + tariff.model_preparation_minutes * len(new_orders)
                        )
                        * 60,
                        (
                            tariff.postprocess_minutes_per_piece * sum(counts.values())
                            + (tariff.sla_postprocess_minutes_per_plate if sla else 0)
                        )
                        * 60,
                        milli,
                        computed,
                    )
                )
                data.append(
                    {
                        "batch_id": job["id"],
                        "variant": variant["id"],
                        "plate": plate["index"],
                        "technology": "sla" if sla else "fdm",
                        "source": "external_sla" if sla else "fdm_slicer",
                        "material_id": material,
                        "printer_id": profile.printer_id,
                        "material_milli": milli,
                        "cost_cents": computed,
                        "used_percent": plate["used_percent"],
                        "lines": [
                            {"item_id": item, "order_id": lines[item]["order_id"], "quantity": qty}
                            for item, qty in sorted(counts.items())
                        ],
                        "weights": dict(order_counts) if sla else plate["allocation_weights_g"],
                        "machine_hour_cents": str(
                            profile.depreciation_hour_cents
                            + profile.maintenance_hour_cents
                            + profile.average_power_kw * tariff.electricity_kwh_cents
                        ),
                        "labor_hour_cents": str(tariff.labor_hour_cents),
                        "unit_cost_cents": cost["unit_cost_cents"],
                    }
                )
            options.append(
                s.Option(key, frozenset(lines), str(profile.printer_id), material, tuple(plates))
            )
            detail[key] = data
            for item in lines:
                issues.pop(item, None)
    return options, detail


def snapshot(scope, body, anchor):
    config, revision = settings(scope)
    if not config.enabled:
        fail(409, "production_enable_first")
    stop = anchor + config.horizon_days * 86400
    printers = scope.select(scope.rows(t.printers).order_by(t.printers.c.id))
    plates = active_plates(scope)
    replace = [row for row in plates if body.replace_queued and row["status"] == "queued"]
    keep = [row for row in plates if row not in replace]
    unavailable, shifts, staff = calendar_constraints(scope, printers, keep, config, anchor, stop)
    orders, demand, issues, catalog, recent = catalog_snapshot(
        scope, config, body.replace_queued, printers
    )
    for key, lines in catalog.items():
        candidate = recent.get(key)
        if not candidate or candidate["state"] in ("queued", "running"):
            for line in lines:
                issues.setdefault(str(line.item_id), "production_awaits_slicing")
    stock = {
        str(row["id"]): row for row in scope.select(scope.rows(t.materials).order_by(t.materials.c.id))
    }
    balance = inventory.availability(scope, stock, replace, date(anchor).date().isoformat())
    primary_items = {}
    for item in scope.select(scope.rows(t.items, t.items.c.order_id.in_(orders)).order_by(t.items.c.id)):
        primary_items.setdefault(str(item["order_id"]), str(item["id"]))
    tariff = next((row for row in latest(scope, "tariff", "default") if row["active"]), None)
    sla_tariff = Tariff.model_validate(tariff["data"]) if tariff else None
    options, detail = measured_options(recent, stock, issues, sla_tariff, primary_items)
    signature = fingerprint(
        [
            revision,
            [(row["id"], row["revision"]) for row in orders.values()],
            [(row["id"], row["revision"]) for row in printers],
            [(row["id"], row["revision"]) for row in plates],
            [(row["id"], row["revision"]) for row in stock.values()],
            sorted((key, asdict(value)) for key, value in demand.items()),
            sorted(
                (
                    key,
                    str(row["id"]),
                    row["state"],
                    row["available_at"],
                    (row["result"] or {}).get("external_sla", {}),
                )
                for key, row in recent.items()
            ),
            sorted(unavailable.items()),
            sorted(shifts.items()),
            sorted(staff.items()),
        ]
    )
    return signature, (
        orders,
        demand,
        issues,
        options,
        detail,
        balance,
        stop,
        unavailable,
        shifts,
        staff,
        replace,
    )


def propose(scope, body, *, automatic=False, previous=None):
    if previous and previous["data"]["expires"] > epoch(now()):
        old_signature, _ = snapshot(scope, body, previous["data"]["anchor"])
        if old_signature == previous["signature"]:
            return None
    anchor = epoch(now()) // 60 * 60 + 300
    signature, features = snapshot(scope, body, anchor)
    orders, demand, issues, options, detail, balance, stop, blocked, shifts, staff, replace = features
    slots, metrics, baseline, search = s.solve(
        demand, options, balance, anchor, stop, blocked, shifts, staff, body.strategy
    )
    scheduled = [detail[slot.option][slot.plate] | {"slot": asdict(slot)} for slot in slots]
    material_ids = {row["material_id"] for row in scheduled}
    materials = {key: scope.get(t.materials, UUID(key)) for key in material_ids}
    inventory.preview(
        scope,
        materials,
        [row for row in replace if str(row["material_id"]) in material_ids],
        scheduled,
    )
    covered = {line["item_id"] for row in scheduled for line in row["lines"]}
    for item in demand.keys() - covered:
        issues.setdefault(item, "production_stock_or_calendar_conflict")
    events = scope.list(
        t.audit,
        t.audit.c.action.in_(
            [
                "quote.accept",
                "order.transition",
                "orders.update",
                "printers.update",
                "stock.receipt",
                "stock.correction",
                "production.plate.failed",
                "production.plate.done",
                "production.plate.moved",
                "production.settings.updated",
                "job.queue",
            ]
        ),
        limit=12,
    )
    result = encode(
        {
            "automatic": automatic,
            "requested": body.model_dump(mode="json"),
            "anchor": anchor,
            "expires": anchor + 900,
            "changes": [public_fields(row, "action resource_id created_at") for row in events],
            "plates": scheduled,
            "metrics": metrics,
            "baseline": baseline,
            "search": search,
            "issues": issues,
            "orders": {key: public_fields(row, "title due_at") for key, row in orders.items()},
            "items": {key: value.order for key, value in demand.items()},
            "replaces": [public_fields(row, "id start_at end_at printer_id") for row in replace],
        }
    )
    # Keep one pending proposal per mode so that a worker cannot supersede a manual review.
    scope.conn.execute(
        t.production_plans.delete().where(
            scope.filter(t.production_plans),
            t.production_plans.c.confirmed_at.is_(None),
            t.production_plans.c.data["automatic"].as_boolean() == automatic,
        )
    )
    row = scope.add(t.production_plans, data=result, signature=signature)
    return result | {"id": row["id"]}


def automatic_proposal(scope, config):
    table = t.production_plans
    previous = scope.one(table, table.c.confirmed_at.is_(None), table.c.data["automatic"].as_boolean())
    if not input_orders(scope, config, True)[1]:
        if previous:
            scope.conn.execute(table.delete().where(scope.filter(table), table.c.id == previous["id"]))
        return
    propose(
        scope,
        c.Proposal(strategy=config.strategy, replace_queued=True),
        automatic=True,
        previous=previous,
    )


def verify_sla(scope, batch_id, body):
    job = nesting_service.get(scope, batch_id)
    result = job["result"] or {}
    if (
        job["state"] != "review"
        or result.get("technology") != "sla"
        or not job["input"].get("production_key")
    ):
        fail(409, "sla_geometry_required")
    option = next((value for value in result["options"] if value["id"] == body.option), None)
    if (
        not option
        or option["verification"] != "geometry_only"
        or len(option["plates"]) != len(body.plates)
    ):
        fail(409, "sla_geometry_required")
    if scope.conn.execute(
        scope.rows(PLATES, PLATES.c.batch_id == batch_id, PLATES.c.status.in_((*ACTIVE, "done"))).limit(
            1
        )
    ).first():
        fail(409, "production_plate_already_confirmed")
    confirmations = result.get("external_sla", {}) | {body.option: body.model_dump(mode="json")}
    scope.change(JOBS, batch_id, result=result | {"external_sla": confirmations})
    scope.event("production.sla.verified", batch_id, option=body.option)
    return {"id": batch_id, "option": body.option}
