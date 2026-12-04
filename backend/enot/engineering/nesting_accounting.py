"""Money and material allocation without fractional kopecks or duplicate stock movements."""

from collections import Counter
from decimal import Decimal
from uuid import UUID

import sqlalchemy as sa

from enot import schema as t
from enot import workflow
from enot.core import encode, fail
from enot.inventory import accounting as stock

from .pricing import cents

D = Decimal


def allocate(total, weights):
    """Largest-remainder allocation with order ID as deterministic tie breaker."""
    denominator = sum(map(D, weights.values()))
    if not weights or denominator <= 0 or any(D(weight) <= 0 for weight in weights.values()):
        raise ValueError("allocation requires positive weights")
    exact = {key: D(total) * D(weight) / denominator for key, weight in weights.items()}
    result = {key: int(value) for key, value in exact.items()}
    order = sorted(weights, key=lambda key: (result[key] - exact[key], key))
    for key in order[: total - sum(result.values())]:
        result[key] += 1
    return result


def consumed_quantities(scope, item_ids):
    if not item_ids:
        return {}
    lines = t.nesting_receipt_items
    query = (
        sa.select(lines.c.item_id, sa.func.sum(lines.c.quantity).label("quantity"))
        .where(scope.filter(lines), lines.c.item_id.in_(item_ids))
        .group_by(lines.c.item_id)
    )
    return {row["item_id"]: row["quantity"] for row in scope.select(query)}


def legacy_production(scope, order_ids):
    rows = scope.rows(t.jobs, t.jobs.c.order_id.in_(order_ids)).where(
        (t.jobs.c.status != "cancelled")
        | sa.exists(
            sa.select(t.reservations.c.id).where(
                t.reservations.c.studio_id == t.jobs.c.studio_id,
                t.reservations.c.job_id == t.jobs.c.id,
                t.reservations.c.consumed > 0,
            )
        )
    )
    return scope.conn.execute(rows.limit(1)).first() is not None


def record(scope, job, body):
    request = body.model_dump(mode="json") | {"material_g": str(body.material_g.normalize())}
    if body.units is None:
        request.pop("units", None)
    receipts = t.nesting_receipts
    existing = scope.one(receipts, receipts.c.batch_id == job["id"], receipts.c.plate_no == body.plate)
    if existing:
        if existing["input"] != request:
            fail(409, "nesting_plate_already_recorded")
        return existing["result"]
    if job["input"]["process"].get("technology", "fdm") != "fdm":
        fail(409, "nesting_actual_requires_sliced_fdm")
    if job["state"] != "done":
        fail(409, "nesting_not_verified")
    option = next((option for option in job["result"]["options"] if option["id"] == body.option), None)
    if (
        not option
        or not option["verified"]
        or not option["feasible"]
        or body.plate >= len(option["plates"])
    ):
        fail(409, "nesting_option_not_verified")
    if scope.conn.execute(
        scope.rows(
            receipts,
            receipts.c.batch_id == job["id"],
            receipts.c.option != body.option,
        ).limit(1)
    ).first():
        fail(409, "nesting_option_already_recorded")

    plate = option["plates"][body.plate]
    counts = Counter(UUID(placement["item_id"]) for placement in plate["placements"])
    booked = consumed_quantities(scope, counts)
    order_ids = set()
    for item_id, quantity in counts.items():
        item = scope.get(t.items, item_id)
        order = scope.get(t.orders, item["order_id"])
        if order["archived"] or order["status"] not in {"confirmed", "planned", "production", "quality"}:
            fail(409, "nesting_order_unavailable")
        if quantity + booked.get(item_id, 0) > item["quantity"]:
            fail(409, "nesting_quantity_already_recorded")
        order_ids.add(order["id"])
    from enot.production.service import order_in_smart_production

    if any(order_in_smart_production(scope, order_id) for order_id in order_ids):
        fail(409, "production_order_has_smart_plates")
    if legacy_production(scope, order_ids):
        fail(409, "nesting_legacy_production_conflict")

    material_id = UUID(job["input"]["material"]["data"]["material_id"])
    material = scope.get(t.materials, material_id)
    if material["unit"] != "g" or material["on_hand"] - material["reserved"] < body.material_g:
        fail(409, "insufficient_stock")
    movement = workflow.movement(
        scope,
        material_id,
        body.material_g,
        "consume",
        batch_id=job["id"],
        plate=body.plate,
    )
    material_cost = cents(stock.consume(scope, material, body.material_g, movement, selected=body.units))
    if material_cost + body.shared_cost_cents > workflow.MAX_TOTAL_CENTS:
        fail(422, "stock_cost_limit_exceeded")
    weights = plate["allocation_weights_g"]
    if set(weights) != {str(order_id) for order_id in order_ids}:
        fail(409, "nesting_order_mapping_changed")
    costs = allocate(material_cost, weights)
    overhead = allocate(body.shared_cost_cents, weights)
    quantities_mg = allocate(int(body.material_g * 1000), weights)
    scope.change(t.materials, material_id, on_hand=material["on_hand"] - body.material_g)
    for key in costs:
        for kind, value in (("material", costs[key]), ("overhead", overhead[key])):
            if value:
                scope.add(
                    t.expenses,
                    order_id=UUID(key),
                    kind=kind,
                    amount_cents=value,
                    description=f"Nesting {job['id']} plate {body.plate + 1}",
                )
    result = encode(
        {
            "batch_id": job["id"],
            "plate": body.plate,
            "option": body.option,
            "movement_id": movement["id"],
            "material_g": body.material_g,
            "material_cost_cents": material_cost,
            "shared_cost_cents": body.shared_cost_cents,
            "print_seconds": body.print_seconds,
            "orders": {
                key: {
                    "material_mg": quantities_mg[key],
                    "material_cost_cents": costs[key],
                    "shared_cost_cents": overhead[key],
                }
                for key in costs
            },
        }
    )
    receipt = scope.add(
        receipts,
        batch_id=job["id"],
        plate_no=body.plate,
        option=body.option,
        material_id=material_id,
        movement_id=movement["id"],
        input=request,
        result=result,
    )
    for item_id, quantity in counts.items():
        scope.add(t.nesting_receipt_items, receipt_id=receipt["id"], item_id=item_id, quantity=quantity)
    scope.event(
        "engineering.nesting.actual_recorded", receipt["id"], batch_id=job["id"], plate=body.plate
    )
    return result
