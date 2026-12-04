"""Operations performed under the existing studio write lock."""

from decimal import ROUND_HALF_UP, Decimal
from uuid import uuid4

import sqlalchemy as sa

from enot import schema as t
from enot import workflow
from enot.core import FINANCE, encode, fail, now, require_revision

D = Decimal
ZERO = D(0)
PRECISION = D("0.001")
UNITS = t.inventory_units
ASSIGN = t.inventory_assignments
MOVES = t.inventory_movements
BRANDS = ("Bambu Lab", "eSUN", "SUNLU", "Polymaker", "Creality", "Elegoo", "Anycubic", "REC", "FDplast")


def totals(scope, material_id):
    return scope.conn.execute(
        sa.select(
            sa.func.coalesce(sa.func.sum(UNITS.c.on_hand), 0),
            sa.func.coalesce(sa.func.sum(UNITS.c.reserved), 0),
        ).where(scope.filter(UNITS), UNITS.c.material_id == material_id)
    ).one()


def unassigned(scope, material):
    tracked, held = totals(scope, material["id"])
    return material["on_hand"] - tracked, material["reserved"] - held


def log(scope, unit_id, kind, quantity=ZERO, *, movement=None, plate_id=None, **detail):
    return scope.add(
        MOVES,
        unit_id=unit_id,
        kind=kind,
        quantity=quantity,
        movement_id=movement["id"] if movement else None,
        plate_id=plate_id,
        actor=scope.uid,
        detail=encode(detail),
    )


def receive(scope, body):
    if body.supplier_id:
        scope.get(t.inventory_suppliers, body.supplier_id)
    receipt = (
        scope.add(
            t.inventory_receipts,
            supplier_id=body.supplier_id,
            purchased_on=body.purchased_on,
            reference=body.reference,
            lines=encode(body.model_dump()["lines"]),
        )
        if body.source == "purchase"
        else None
    )
    ids = []
    for line in body.lines:
        material = scope.get(t.materials, line.material_id)
        if material["unit"] != ("g" if line.category == "spool" else "ml"):
            fail(422, "inventory_unit_mismatch")
        balance = line.current if line.current is not None else line.initial
        quantity = balance * line.count
        movement = None
        if receipt:
            if material["on_hand"] + quantity >= 10**13:
                fail(422, "stock_limit_exceeded")
            quantity_cost = (
                line.purchase_cents
                if line.purchase_cents is not None
                else (balance * material["unit_cost_cents"])
            )
            weighted = (
                material["on_hand"] * material["unit_cost_cents"] + quantity_cost * line.count
            ) / (material["on_hand"] + quantity)
            scope.change(
                t.materials,
                material["id"],
                on_hand=material["on_hand"] + quantity,
                unit_cost_cents=int(weighted.quantize(1, rounding=ROUND_HALF_UP)),
            )
            movement = workflow.movement(
                scope, material["id"], quantity, "receipt", inventory_receipt_id=receipt["id"]
            )
        else:
            untracked, reserved = unassigned(scope, material)
            if quantity > untracked - reserved:
                fail(409, "inventory_undistributed_stock")
            # Identity changed even when the aggregate sum is unchanged.
            scope.change(t.materials, material["id"], on_hand=material["on_hand"])
        passport = line.passport.model_dump(mode="json", exclude_none=True)
        indexed = {
            key: passport.pop(key, None) for key in ("name", "brand", "color", "barcode", "location")
        }
        values = []
        events = []
        for _ in range(line.count):
            uid = uuid4()
            ids.append(uid)
            values.append(
                dict(
                    id=uid,
                    studio_id=scope.studio_id,
                    material_id=material["id"],
                    receipt_id=receipt["id"] if receipt else None,
                    category=line.category,
                    **indexed,
                    passport=passport,
                    initial=line.initial,
                    on_hand=balance,
                    purchase_cents=line.purchase_cents,
                )
            )
            events.append(
                {
                    "studio_id": scope.studio_id,
                    "unit_id": uid,
                    "kind": "receipt" if receipt else "distribution",
                    "quantity": balance,
                    "actor": scope.uid,
                    "detail": {},
                    "movement_id": movement["id"] if movement else None,
                }
            )
        scope.conn.execute(UNITS.insert(), values)
        scope.conn.execute(MOVES.insert(), events)
    return {"id": receipt["id"] if receipt else None, "unit_ids": ids}


def adjust(scope, unit_id, body):
    row = scope.get(UNITS, unit_id)
    require_revision(row, body.revision)
    material = scope.get(t.materials, row["material_id"])
    gross = body.gross_g
    balance = body.balance
    tare = density = None
    if gross is not None:
        if "tare_g" not in row["passport"]:
            fail(422, "inventory_tare_required")
        tare = D(row["passport"]["tare_g"])
        balance = gross - tare
        if row["category"] == "resin_container":
            if "density_g_ml" not in row["passport"]:
                fail(422, "inventory_density_required")
            density = D(row["passport"]["density_g_ml"])
            balance = (balance / density).quantize(PRECISION, rounding=ROUND_HALF_UP)
        if gross < tare:
            fail(422, "inventory_gross_below_tare")
    if balance < row["reserved"]:
        fail(409, "insufficient_stock")
    delta = balance - row["on_hand"]
    movement = None
    if delta:
        if material["on_hand"] + delta >= 10**13:
            fail(422, "stock_limit_exceeded")
        scope.change(t.materials, material["id"], on_hand=material["on_hand"] + delta)
        movement = workflow.movement(
            scope,
            material["id"],
            abs(delta),
            "correction",
            direction="increase" if delta > 0 else "decrease",
            reason=body.reason,
        )
    log(
        scope,
        unit_id,
        "weighing" if gross is not None else "correction",
        delta,
        movement=movement,
        gross_g=gross,
        tare_g=tare,
        density_g_ml=density,
        balance=balance,
        reason=body.reason,
        source="manual",
    )
    scope.change(UNITS, unit_id, on_hand=balance)
    return {"id": unit_id, "on_hand": balance}


def relocate(scope, unit_id, body):
    row = scope.get(UNITS, unit_id)
    require_revision(row, body.revision)
    log(scope, unit_id, "transfer", previous=row["location"], location=body.location, reason=body.reason)
    scope.change(UNITS, unit_id, location=body.location)
    return {"id": unit_id}


def assign(scope, unit_id, body):
    row = scope.get(UNITS, unit_id)
    require_revision(row, body.revision)
    conflicts = ASSIGN.c.unit_id == unit_id
    if body.printer_id:
        printer = scope.get(t.printers, body.printer_id)
        if printer["technology"] != ("fdm" if row["category"] == "spool" else "sla"):
            fail(422, "inventory_printer_mismatch")
        conflicts |= (ASSIGN.c.printer_id == body.printer_id) & (ASSIGN.c.slot == body.slot)
    previous = scope.select(scope.rows(ASSIGN, ASSIGN.c.ended_at.is_(None), conflicts))
    for entry in previous:
        scope.change(ASSIGN, entry["id"], ended_at=now())
        log(scope, entry["unit_id"], "unassign", printer_id=entry["printer_id"], slot=entry["slot"])
        if entry["unit_id"] != unit_id:
            displaced = scope.get(UNITS, entry["unit_id"])
            scope.change(UNITS, displaced["id"], on_hand=displaced["on_hand"])
    if body.printer_id:
        scope.add(ASSIGN, unit_id=unit_id, printer_id=body.printer_id, slot=body.slot, actor=scope.uid)
        log(scope, unit_id, "assign", printer_id=body.printer_id, slot=body.slot)
    scope.change(UNITS, unit_id, on_hand=row["on_hand"])
    scope.change(t.materials, row["material_id"], on_hand=t.materials.c.on_hand)
    return {"id": unit_id}


def list_units(scope, filters, order, limit, offset):
    joined = UNITS.outerjoin(
        ASSIGN,
        (UNITS.c.studio_id == ASSIGN.c.studio_id)
        & (UNITS.c.id == ASSIGN.c.unit_id)
        & ASSIGN.c.ended_at.is_(None),
    )
    columns = [
        UNITS,
        ASSIGN.c.printer_id,
        ASSIGN.c.slot,
        sa.exists(
            sa.select(t.inventory_photos.c.id).where(
                t.inventory_photos.c.studio_id == UNITS.c.studio_id,
                t.inventory_photos.c.unit_id == UNITS.c.id,
            )
        ).label("has_photo"),
    ]
    rows = scope.select(
        sa.select(*columns)
        .select_from(joined)
        .where(scope.filter(UNITS), *filters)
        .order_by(order, UNITS.c.id)
        .limit(limit)
        .offset(offset)
    )
    for row in rows:
        row.pop("studio_id")
        if scope.role in FINANCE:
            row["unit_cost_cents"] = (
                row["purchase_cents"] / row["initial"] if row["purchase_cents"] is not None else None
            )
            density = row["passport"].get("density_g_ml")
            row["gram_cost_cents"] = (
                row["unit_cost_cents"] / D(density)
                if density
                and row["category"] == "resin_container"
                and row["unit_cost_cents"] is not None
                else row["unit_cost_cents"]
                if row["category"] == "spool"
                else None
            )
        else:
            row.pop("purchase_cents")
    return rows


def set_minimum(scope, material_id, body):
    scope.get(t.materials, material_id)
    table = t.inventory_minimums
    row = scope.one(table, table.c.material_id == material_id)
    if row:
        scope.change(table, row["id"], minimum=body.minimum)
    else:
        scope.add(table, material_id=material_id, minimum=body.minimum)
    return {"material_id": material_id, "minimum": body.minimum}


def overview(scope):
    grouped = (
        sa.select(
            UNITS.c.material_id,
            sa.func.count().label("count"),
            sa.func.sum(UNITS.c.on_hand).label("tracked"),
            sa.func.sum(UNITS.c.reserved).label("tracked_reserved"),
            sa.func.sum(
                UNITS.c.on_hand
                * sa.func.coalesce(
                    UNITS.c.purchase_cents / UNITS.c.initial, t.materials.c.unit_cost_cents
                )
            ).label("valuation"),
        )
        .join(
            t.materials,
            (t.materials.c.studio_id == UNITS.c.studio_id) & (t.materials.c.id == UNITS.c.material_id),
        )
        .where(scope.filter(UNITS))
        .group_by(UNITS.c.material_id)
        .subquery()
    )
    minimums = {
        row["material_id"]: row["minimum"] for row in scope.select(scope.rows(t.inventory_minimums))
    }
    active = t.production_plates
    planned = {
        row["material_id"]: row["demand"]
        for row in scope.select(
            sa.select(active.c.material_id, sa.func.sum(active.c.reserved).label("demand"))
            .where(scope.filter(active), active.c.status.in_(("queued", "running")))
            .group_by(active.c.material_id)
        )
    }
    items = scope.select(
        sa.select(t.materials, grouped)
        .outerjoin(grouped, grouped.c.material_id == t.materials.c.id)
        .where(scope.filter(t.materials))
        .order_by(t.materials.c.name, t.materials.c.id)
    )
    valuation = ZERO
    for row in items:
        tracked = row["tracked"] or ZERO
        value = row.pop("valuation")
        row.pop("material_id")
        row.pop("studio_id")
        row["count"] = row["count"] or 0
        row["tracked"] = tracked
        row["undistributed"] = row["on_hand"] - tracked
        row["undistributed_reserved"] = row["reserved"] - (row.pop("tracked_reserved") or ZERO)
        row["minimum"] = minimums.get(row["id"], ZERO)
        row["production_demand"] = planned.get(row["id"], ZERO)
        row["purchase_needed"] = max(ZERO, row["minimum"] - (row["on_hand"] - row["reserved"]))
        valuation += (value or ZERO) + row["undistributed"] * row["unit_cost_cents"]
        if scope.role not in FINANCE:
            row.pop("unit_cost_cents")
    result = {"materials": items}
    if scope.role in FINANCE:
        result["value_cents"] = int(valuation.quantize(1, rounding=ROUND_HALF_UP))
    return result
