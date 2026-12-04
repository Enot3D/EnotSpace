"""Allocate physical stock beneath the existing aggregate ledger."""

from collections import defaultdict
from dataclasses import dataclass
from datetime import UTC, datetime
from decimal import Decimal

import sqlalchemy as sa

from enot import schema as t
from enot.core import fail

from . import service as inv

ZERO = Decimal(0)
ALLOC = t.inventory_allocations
UNITS = t.inventory_units
ASSIGN = t.inventory_assignments


def usable_at(row, date):
    expiry = row["passport"].get("expires_on")
    return row["category"] != "resin_container" or not expiry or expiry >= date


def priority(row, printer_id, quantity):
    return (
        row["available"] < quantity,
        str(row.get("printer_id")) != str(printer_id),
        row["passport"].get("expires_on") or "9999-12-31",
        row["created_at"],
        row["id"],
    )


def pools(scope, materials, replaced):
    """Project unit balances after releasing the queued plates being replaced."""
    if not materials:
        return {}, {}
    rolled_back = defaultdict(lambda: ZERO)
    for row in scope.select(
        scope.rows(ALLOC, ALLOC.c.plate_id.in_([plate["id"] for plate in replaced]))
    ):
        rolled_back[row["unit_id"]] += row["quantity"]
    untracked = {row["id"]: row["on_hand"] - row["reserved"] for row in materials.values()}
    for plate in replaced:
        untracked[plate["material_id"]] += plate["reserved"]
    query = (
        sa.select(UNITS, ASSIGN.c.printer_id)
        .outerjoin(
            ASSIGN,
            (ASSIGN.c.studio_id == UNITS.c.studio_id)
            & (ASSIGN.c.unit_id == UNITS.c.id)
            & ASSIGN.c.ended_at.is_(None),
        )
        .where(scope.filter(UNITS), UNITS.c.material_id.in_(untracked))
    )
    rows = defaultdict(list)
    for row in scope.select(query):
        free = row["on_hand"] - row["reserved"] + rolled_back[row["id"]]
        untracked[row["material_id"]] -= free
        if free:
            rows[row["material_id"]].append(row | {"available": free})
    return rows, untracked


def availability(scope, materials, replaced, date):
    rows, untracked = pools(scope, materials, replaced)
    return {
        str(key): int(
            (free + sum((row["available"] for row in rows.get(key, ()) if usable_at(row, date)), ZERO))
            * 1000
        )
        for key, free in untracked.items()
    }


def preview(scope, materials, replaced, scheduled):
    rows, untracked = pools(scope, materials, replaced)
    for plate in scheduled:
        key = materials[str(plate["material_id"])]["id"]
        date = datetime.fromtimestamp(plate["slot"]["start"], UTC).date().isoformat()
        remaining = Decimal(plate["material_milli"]) / 1000
        choices = sorted(
            (row for row in rows.get(key, ()) if row["available"] and usable_at(row, date)),
            key=lambda row: priority(row, plate["printer_id"], remaining),
        )
        plate["inventory_units"] = []
        for row in choices:
            used = min(remaining, row["available"])
            row["available"] -= used
            remaining -= used
            plate["inventory_units"].append(
                {"unit_id": row["id"], "name": row["name"], "quantity": used}
            )
            if not remaining:
                break
        anonymous = min(remaining, untracked[key])
        untracked[key] -= anonymous
        plate["inventory_undistributed"] = anonymous
        plate["inventory_shortage"] = remaining - anonymous


@dataclass
class Source:
    material_id: object
    printer_id: object
    plate_id: object = None
    job_id: object = None

    def allocations(self, scope):
        key = ALLOC.c.plate_id == self.plate_id if self.plate_id else ALLOC.c.job_id == self.job_id
        return scope.select(
            scope.rows(
                ALLOC,
                key,
                ALLOC.c.unit_id.in_(
                    sa.select(UNITS.c.id).where(
                        scope.filter(UNITS), UNITS.c.material_id == self.material_id
                    )
                ),
            ).order_by(ALLOC.c.created_at, ALLOC.c.id)
        )


def reserve(scope, material, source, quantity, movement, *, selected=None, date=None):
    if not quantity:
        return
    remaining = quantity
    free, held_undistributed = inv.unassigned(scope, material)
    existing = {row["unit_id"]: row for row in source.allocations(scope)}
    by_material, _ = pools(scope, {source.material_id: material}, ())
    date = date or datetime.now(UTC).date().isoformat()
    rows = sorted(
        (row for row in by_material.get(source.material_id, ()) if usable_at(row, date)),
        key=lambda row: priority(row, source.printer_id, quantity),
    )
    if selected is not None:
        indexed = {row["id"]: row for row in rows}
        if len(selected) != len({entry.unit_id for entry in selected}):
            fail(422, "inventory_duplicate_unit")
        for entry in selected:
            row = indexed.get(entry.unit_id)
            if row is None or entry.quantity > row["on_hand"] - row["reserved"]:
                fail(409, "insufficient_stock")
        if sum((entry.quantity for entry in selected), ZERO) != quantity:
            fail(422, "inventory_actual_mismatch")
        choices = [(indexed[entry.unit_id], entry.quantity) for entry in selected]
    else:
        choices = [(row, row["on_hand"] - row["reserved"]) for row in rows]
    for row, available in choices:
        amount = min(remaining, available)
        held = existing.get(row["id"])
        if held:
            scope.change(ALLOC, held["id"], quantity=held["quantity"] + amount)
        else:
            scope.add(
                ALLOC, unit_id=row["id"], plate_id=source.plate_id, job_id=source.job_id, quantity=amount
            )
        scope.change(UNITS, row["id"], reserved=row["reserved"] + amount)
        inv.log(scope, row["id"], "reserve", amount, movement=movement, plate_id=source.plate_id)
        remaining -= amount
        if not remaining:
            return
    if remaining > free - held_undistributed:
        fail(409, "insufficient_stock")


def release(scope, source, amount, movement):
    """Release physical or undistributed reservations without changing total stock."""
    allocated = source.allocations(scope)
    released = {}
    remaining = amount
    for entry in allocated:
        quantity = min(entry["quantity"], remaining)
        if not quantity:
            break
        unit = scope.get(UNITS, entry["unit_id"])
        scope.change(UNITS, unit["id"], reserved=unit["reserved"] - quantity)
        if quantity == entry["quantity"]:
            scope.conn.execute(ALLOC.delete().where(scope.filter(ALLOC), ALLOC.c.id == entry["id"]))
        else:
            scope.change(ALLOC, entry["id"], quantity=entry["quantity"] - quantity)
        inv.log(scope, unit["id"], "release", quantity, movement=movement, plate_id=source.plate_id)
        released[unit["id"]] = quantity
        remaining -= quantity
    return released


def consume(
    scope, material, quantity, movement, *, source=None, released=None, selected=None, fallback_cost=None
):
    """Only debits individual rows. The caller posts the single aggregate movement."""
    released = released or {}
    if quantity == 0:
        return ZERO
    if selected is not None:
        parts = {entry.unit_id: entry.quantity for entry in selected}
        if len(parts) != len(selected) or sum(parts.values(), ZERO) > quantity:
            fail(422, "inventory_actual_mismatch")
        # A physical selection is an explicit declaration of what was actually used.
        rows = [scope.get(UNITS, key, UNITS.c.material_id == material["id"]) for key in parts]
    else:
        if source and source.plate_id and len(released) > 1:
            fail(422, "inventory_actual_units_required")
        parts = {}
        remaining = quantity
        rows = []
        for unit_id, held in released.items():
            unit = scope.get(UNITS, unit_id)
            value = min(remaining, held)
            if value:
                parts[unit_id] = value
                rows.append(unit)
                remaining -= value
    free_quantity = quantity - sum(parts.values(), ZERO)
    free, held = inv.unassigned(scope, material)
    if free_quantity > free - held:
        fail(409, "inventory_actual_units_required")
    price = material["unit_cost_cents"] if fallback_cost is None else fallback_cost
    total_cost = free_quantity * price
    for row in rows:
        amount = parts[row["id"]]
        if amount > row["on_hand"] - row["reserved"]:
            fail(409, "insufficient_stock")
        scope.change(UNITS, row["id"], on_hand=row["on_hand"] - amount)
        inv.log(
            scope,
            row["id"],
            "consume",
            amount,
            movement=movement,
            plate_id=source.plate_id if source else None,
            source="confirmed_actual",
        )
        unit_price = (
            row["purchase_cents"] / row["initial"] if row["purchase_cents"] is not None else price
        )
        total_cost += amount * unit_price
    return total_cost


def check_aggregate_decrease(scope, material, amount):
    free, reserved = inv.unassigned(scope, material)
    if amount > free - reserved:
        fail(409, "inventory_adjust_unit_required")
