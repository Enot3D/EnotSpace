"""Transactional confirmation, calendar edits and accounting for one physical plate."""

from collections import defaultdict
from dataclasses import asdict, replace
from decimal import Decimal
from uuid import UUID

from enot import schema as t
from enot import workflow
from enot.core import encode, fail, now, public_fields, require_revision
from enot.engineering.nesting_accounting import allocate
from enot.engineering.pricing import cents
from enot.inventory import accounting as stock

from . import contracts as c
from . import scheduler as s
from . import service as p

D = Decimal
ZERO = D(0)


def view(scope, row):
    slot = row["data"]["slot"]
    data = public_fields(
        row,
        "id plan_id batch_id printer_id material_id status start_at end_at "
        "actual_start actual_end revision reserved",
    )
    data.update(
        public_fields(row["data"], "lines plate variant technology source used_percent material_milli")
    )
    data["slot"] = {key: value for key, value in slot.items() if key != "option"}
    allocations = (
        stock.Source(row["material_id"], row["printer_id"], plate_id=row["id"]).allocations(scope)
        if row["reserved"]
        else []
    )
    data["inventory_units"] = [public_fields(entry, "unit_id quantity") for entry in allocations]
    if row["actual"]:
        data["actual"] = public_fields(
            row["actual"], "outcome material print_seconds labor_minutes reason"
        )
    from enot.core import FINANCE

    if scope.role in FINANCE:
        data["cost_cents"] = row["data"]["cost_cents"]
        data["actual"] = row["actual"]
    return data


def reservation(scope, row, change, *, actual=ZERO, selected=None):
    material_id, plate_id = row["material_id"], row["id"]
    source = stock.Source(material_id, row["printer_id"], plate_id=plate_id)
    material = scope.get(t.materials, material_id)
    reserved = material["reserved"] + change
    on_hand = material["on_hand"] - actual
    if reserved < 0 or reserved > on_hand:
        fail(409, "insufficient_stock")
    released = None
    if change:
        movement = workflow.movement(
            scope,
            material_id,
            abs(change),
            "reserve" if change > 0 else "release",
            production_plate_id=plate_id,
        )
        if change > 0:
            stock.reserve(
                scope,
                material,
                source,
                change,
                movement,
                selected=selected,
                date=row["start_at"].date().isoformat(),
            )
        else:
            released = stock.release(scope, source, -change, movement)
    cost = ZERO
    if actual:
        movement = workflow.movement(scope, material_id, actual, "consume", production_plate_id=plate_id)
        cost = stock.consume(
            scope,
            material | {"reserved": reserved},
            actual,
            movement,
            source=source,
            released=released,
            selected=selected,
            fallback_cost=row["unit_cost_cents"],
        )
    scope.change(t.materials, material_id, on_hand=on_hand, reserved=reserved)
    return cost


def replace_units(scope, plate_id, body):
    row = scope.get(p.PLATES, plate_id)
    require_revision(row, body.revision)
    if row["status"] != "queued" or not row["reserved"]:
        fail(409, "production_move_unavailable")
    reservation(scope, row, -row["reserved"])
    reservation(scope, row, row["reserved"], selected=body.units)
    row = scope.change(p.PLATES, plate_id, reserved=row["reserved"])
    scope.event("production.plate.inventory_replaced", plate_id)
    return view(scope, row)


def cancel_plate(scope, row, reason):
    if row["status"] != "queued":
        fail(409, "production_plate_already_started")
    reservation(scope, row, -row["reserved"])
    scope.event("production.plate.cancelled", row["id"], reason=reason)
    return scope.change(p.PLATES, row["id"], status="cancelled", reserved=0)


def cancel_for_order(scope, order_id):
    lines = p.plate_lines(scope, order_id, p.ACTIVE)
    for plate_id in {line["plate_id"] for line in lines}:
        cancel_plate(scope, scope.get(p.PLATES, plate_id), "order_cancelled")


def confirm(scope, plan_id):
    plan = scope.get(t.production_plans, plan_id)
    if plan["confirmed_at"]:
        return {"id": plan_id, "confirmed_at": plan["confirmed_at"]}
    data = plan["data"]
    if p.epoch(now()) >= data["expires"] or any(
        p.epoch(now()) >= row["slot"]["start"] for row in data["plates"]
    ):
        fail(409, "production_proposal_expired")
    if any(D(row.get("inventory_shortage", 0)) > 0 for row in data["plates"]):
        fail(409, "insufficient_stock")
    if not data["plates"]:
        fail(409, "production_empty_plan")
    body = c.Proposal.model_validate(data["requested"])
    signature, features = p.snapshot(scope, body, data["anchor"])
    if signature != plan["signature"]:
        fail(409, "production_proposal_changed")
    for row in features[-1]:
        cancel_plate(scope, row, "schedule_reconfirmed")
    order_ids = set()
    for entry in data["plates"]:
        slot = entry["slot"]
        quantity = D(entry["material_milli"]) / 1000
        row = scope.add(
            p.PLATES,
            plan_id=plan_id,
            batch_id=UUID(entry["batch_id"]),
            printer_id=UUID(entry["printer_id"]),
            material_id=UUID(entry["material_id"]),
            status="queued",
            start_at=p.date(slot["start"]),
            end_at=p.date(slot["end"]),
            reserved=quantity,
            unit_cost_cents=entry["unit_cost_cents"],
            data=entry,
        )
        reservation(scope, row, quantity)
        for line in entry["lines"]:
            order_id = UUID(line["order_id"])
            order_ids.add(order_id)
            scope.add(
                p.LINES,
                plate_id=row["id"],
                order_id=order_id,
                item_id=UUID(line["item_id"]),
                quantity=line["quantity"],
            )
    for order_id in order_ids:
        order = scope.get(t.orders, order_id)
        if order["status"] == "confirmed":
            scope.change(t.orders, order_id, status="planned")
            scope.event("order.transition", order_id, previous="confirmed", status="planned")
    row = scope.change(t.production_plans, plan_id, confirmed_at=now())
    scope.event("production.plan.confirmed", plan_id, plates=len(data["plates"]))
    return {"id": plan_id, "confirmed_at": row["confirmed_at"]}


def validate_slot(scope, row, start, *, horizon=None):
    config, _ = p.settings(scope)
    end = horizon or start + config.horizon_days * 86400
    others = [plate for plate in p.active_plates(scope) if plate["id"] != row["id"]]
    printers = scope.select(scope.rows(t.printers))
    blocked, shifts, staff = p.calendar_constraints(scope, printers, others, config, start, end)
    original = s.Slot(**row["data"]["slot"])
    plate = s.Plate(
        original.print_end - original.print_start,
        original.print_start - original.start,
        original.end - original.post_start,
        row["data"]["material_milli"],
        row["data"]["cost_cents"],
    )
    option = s.Option(
        original.option, frozenset(), str(row["printer_id"]), str(row["material_id"]), (plate,)
    )
    result = s.place(option, start, end, blocked, shifts, staff, exact=True)
    if not result:
        fail(409, "production_calendar_conflict")
    return replace(result[0], plate=original.plate)


def move(scope, plate_id, body):
    row = scope.get(p.PLATES, plate_id)
    require_revision(row, body.revision)
    start = p.epoch(body.start)
    if row["status"] != "queued" or start < p.epoch(now()):
        fail(409, "production_move_unavailable")
    config, _ = p.settings(scope)
    slot = validate_slot(scope, row, start, horizon=p.epoch(now()) + config.horizon_days * 86400)
    row = scope.change(
        p.PLATES,
        plate_id,
        start_at=p.date(slot.start),
        end_at=p.date(slot.end),
        data=row["data"] | {"slot": asdict(slot)},
    )
    scope.event("production.plate.moved", plate_id, start=body.start)
    return view(scope, row)


def start(scope, plate_id, body):
    row = scope.get(p.PLATES, plate_id)
    require_revision(row, body.revision)
    if row["status"] != "queued":
        fail(409, "production_plate_already_started")
    if scope.one(p.PLATES, p.PLATES.c.printer_id == row["printer_id"], p.PLATES.c.status == "running"):
        fail(409, "printer_busy")
    source = stock.Source(row["material_id"], row["printer_id"], plate_id=row["id"])
    if any(
        not stock.usable_at(scope.get(t.inventory_units, entry["unit_id"]), now().date().isoformat())
        for entry in source.allocations(scope)
    ):
        fail(409, "inventory_unit_expired")
    slot = validate_slot(scope, row, p.epoch(now()))
    # Preserve the reservation and project a new end from the acknowledged start.
    for line in row["data"]["lines"]:
        order = scope.get(t.orders, UUID(line["order_id"]))
        if order["archived"] or order["status"] not in {"planned", "production", "quality"}:
            fail(409, "production_order_unavailable")
        if order["status"] != "production":
            scope.change(t.orders, order["id"], status="production")
            scope.event("order.transition", order["id"], previous=order["status"], status="production")
    row = scope.change(
        p.PLATES,
        plate_id,
        status="running",
        actual_start=now(),
        data=row["data"] | {"slot": asdict(slot)},
    )
    scope.event("production.plate.started", plate_id)
    return view(scope, row)


def actual(scope, plate_id, body):
    row = scope.get(p.PLATES, plate_id)
    require_revision(row, body.revision)
    if row["status"] != "running":
        fail(409, "production_not_running")
    if not body.material and body.units:
        fail(422, "inventory_actual_mismatch")
    material_cost = cents(
        reservation(scope, row, -row["reserved"], actual=body.material, selected=body.units)
    )
    machine_cost = cents(D(row["data"]["machine_hour_cents"]) * body.print_seconds / 3600)
    labor_cost = cents(D(row["data"]["labor_hour_cents"]) * body.labor_minutes / 60)
    if material_cost + machine_cost + labor_cost > workflow.MAX_TOTAL_CENTS:
        fail(422, "stock_cost_limit_exceeded")
    weights = row["data"]["weights"]
    applied = defaultdict(dict)
    for kind, total in (("material", material_cost), ("machine", machine_cost), ("labor", labor_cost)):
        for order, cost in allocate(total, weights).items():
            applied[order][kind] = cost
            if cost:
                scope.add(
                    t.expenses,
                    order_id=UUID(order),
                    kind=kind,
                    amount_cents=cost,
                    description=f"Production plate {plate_id}",
                )
    order_material = allocate(int(body.material * 1000), weights)
    row = scope.change(
        p.PLATES,
        plate_id,
        status=body.outcome,
        actual_end=now(),
        reserved=0,
        actual=encode(
            body.model_dump(exclude={"revision"})
            | {"costs_by_order_cents": dict(applied), "material_milli_by_order": order_material}
        ),
    )
    scope.event(f"production.plate.{body.outcome}", plate_id, reason=body.reason)
    return view(scope, row)
