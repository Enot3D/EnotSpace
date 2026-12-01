from decimal import ROUND_HALF_UP

import sqlalchemy as sa

from . import schema as t
from .core import FINANCE, customer_resource, fail, now, own_client, public_fields, require_revision

MODEL_FORMATS = {"stl", "obj", "3mf"}
REFERENCE_FORMATS = {"png", "jpg", "pdf"}
MAX_TOTAL_CENTS = 10**12


def create_request(scope, data, *, draft=False):
    if scope.role == "customer":
        if data.client_id is not None:
            fail(403, "client_selection_forbidden")
        client = own_client(scope)
        if client is None:
            if data.customer is None:
                fail(422, "customer_details_required")
            client = scope.add(t.clients, uid=scope.uid, **data.customer.model_dump())
    else:
        if data.customer is not None or data.client_id is None:
            fail(422, "client_selection_required")
        client = scope.get(t.clients, data.client_id)

    if len(set(data.asset_ids)) != len(data.asset_ids):
        fail(422, "duplicate_attachments")
    attachments = [
        scope.get(
            t.assets, asset_id, t.assets.c.uploaded_by == scope.uid, t.assets.c.request_id.is_(None)
        )
        for asset_id in data.asset_ids
    ]
    if any(asset["state"] not in {"pending", "ready"} for asset in attachments):
        fail(409, "attachment_unavailable")
    formats = {asset["format"] for asset in attachments}
    if (
        (data.kind == "model" and not formats & MODEL_FORMATS)
        or (data.kind == "reference" and not formats & REFERENCE_FORMATS)
        or (data.kind == "brief" and not data.comment.strip())
    ):
        fail(422, "request_source_required")
    if (data.kind == "catalog") != (data.catalog_id is not None):
        fail(422, "catalog_selection_required")
    estimate = None
    if data.catalog_id:
        product = scope.get(t.catalog, data.catalog_id, t.catalog.c.published.is_(True))
        if product["price_cents"] is not None:
            estimate = product["price_cents"] * data.quantity
            if estimate > MAX_TOTAL_CENTS:
                fail(422, "quote_limit_exceeded")

    values = data.model_dump(exclude={"asset_ids", "customer", "client_id", "responsible_part"})
    review = (
        data.responsible_part or data.kind != "catalog" or (data.load or 0) >= 4 or bool(attachments)
    )
    row = scope.add(
        t.requests,
        **values,
        client_id=client["id"],
        status="draft" if draft else "received",
        manual_review=review,
        estimate_cents=estimate,
        auto_slicing_allowed=data.kind == "model" and not data.responsible_part and (data.load or 0) < 4,
    )
    for asset in attachments:
        scope.change(t.assets, asset["id"], request_id=row["id"])
    scope.event("request.create", row["id"], kind=row["kind"])
    if not draft:
        notify_request_received(scope, row["id"])
    return row


def notify_request_received(scope, request_id):
    recipients = scope.conn.scalars(
        sa.select(t.members.c.uid).where(
            scope.filter(t.members),
            t.members.c.role.in_({"owner", "admin", "manager"}),
            t.members.c.active.is_(True),
        )
    ).all()
    for recipient in recipients:
        scope.notify(recipient, "request.received", request_id)


def submit_draft(scope, request_id, data):
    row = customer_resource(scope, t.requests, request_id)
    require_revision(row, data.revision)
    if row["status"] != "draft":
        fail(409, "request_already_submitted")
    if row["catalog_id"] and not scope.one(
        t.catalog, t.catalog.c.id == row["catalog_id"], t.catalog.c.published.is_(True)
    ):
        fail(409, "catalog_item_unavailable")
    status = "review" if row["kind"] == "model" and data.defer_estimate else "received"
    result = scope.change(t.requests, request_id, status=status)
    scope.event("request.submitted", request_id)
    notify_request_received(scope, request_id)
    return result


def review_request(scope, request_id, data):
    row = scope.get(t.requests, request_id)
    require_revision(row, data.revision)
    if row["status"] not in {"received", "review", "offered"}:
        fail(409, "request_closed")
    if row["status"] == "offered" and data.status != "rejected":
        fail(409, "request_has_active_quote")
    if data.status == "rejected":
        supersede(scope, request_id)
    new = scope.change(
        t.requests,
        request_id,
        status=data.status,
        manual_review=row["manual_review"] or data.manual_review,
        auto_slicing_allowed=False if data.manual_review else row["auto_slicing_allowed"],
        estimate_cents=data.estimate_cents,
        due_at=data.due_at,
    )
    scope.event(
        "request.review",
        request_id,
        previous=row["status"],
        status=data.status,
        estimate_cents=data.estimate_cents,
    )
    return new


def supersede(scope, request_id):
    scope.conn.execute(
        t.quotes.update()
        .where(
            scope.filter(t.quotes),
            t.quotes.c.request_id == request_id,
            t.quotes.c.status == "offered",
        )
        .values(status="superseded")
    )


def quote_view(row, staff=False):
    result = public_fields(row, "id request_id version status total_cents expires_at due_at created_at")
    if staff:
        return result | public_fields(row, "planned_cost_cents lines technical author_uid")
    result["lines"] = [public_fields(line, "name quantity unit_price_cents") for line in row["lines"]]
    return result


def create_quote(scope, request_id, data, *, engineering=None):
    row = scope.get(t.requests, request_id)
    require_revision(row, data.revision)
    if row["status"] not in {"received", "review", "offered"}:
        fail(409, "request_closed")
    if row["manual_review"] and not data.inspected:
        fail(409, "manual_review_required")
    if data.expires_at <= now() or data.due_at < data.expires_at:
        fail(422, "invalid_quote_dates")
    attachments = scope.list(t.assets, t.assets.c.request_id == request_id, limit=11)
    ready = {asset["format"] for asset in attachments if asset["state"] == "ready"}
    if (
        any(asset["state"] == "pending" for asset in attachments)
        or (row["kind"] == "model" and not ready & MODEL_FORMATS)
        or (row["kind"] == "reference" and not ready & REFERENCE_FORMATS)
    ):
        fail(409, "attachments_not_ready")
    total = sum(line.quantity * line.unit_price_cents for line in data.lines)
    if total > MAX_TOTAL_CENTS:
        fail(422, "quote_limit_exceeded")
    for line in data.lines:
        if line.technical and line.technical.material_id:
            scope.get(t.materials, line.technical.material_id)
    supersede(scope, request_id)
    version = (
        scope.conn.scalar(
            sa.select(sa.func.coalesce(sa.func.max(t.quotes.c.version), 0)).where(
                scope.filter(t.quotes),
                t.quotes.c.request_id == request_id,
            )
        )
        + 1
    )
    lines = [line.model_dump(mode="json", exclude={"technical"}) for line in data.lines]
    technical = {
        "inspected": data.inspected,
        "lines": [
            line.technical.model_dump(
                mode="json",
                exclude={
                    field
                    for field in ("nesting", "sla_nesting")
                    if getattr(line.technical, field) is None
                },
            )
            if line.technical
            else {}
            for line in data.lines
        ],
    }
    if engineering is not None:
        technical["engineering"] = engineering
    quote = scope.add(
        t.quotes,
        request_id=request_id,
        version=version,
        status="offered",
        total_cents=total,
        planned_cost_cents=data.planned_cost_cents,
        expires_at=data.expires_at,
        due_at=data.due_at,
        lines=lines,
        technical=technical,
        author_uid=scope.uid,
    )
    revised = scope.change(
        t.requests, request_id, status="offered", estimate_cents=total, due_at=data.due_at
    )
    scope.event("quote.offer", quote["id"], version=version, request_id=request_id, total_cents=total)
    scope.notify(scope.get(t.clients, row["client_id"])["uid"], "quote.offered", quote["id"])
    return quote_view(quote, staff=True) | {"request_revision": revised["revision"]}


def accept_quote(scope, quote_id, data):
    quote = scope.get(t.quotes, quote_id)
    row = customer_resource(scope, t.requests, quote["request_id"])
    if quote["status"] == "accepted":
        return order_view(scope, scope.one(t.orders, t.orders.c.quote_id == quote_id))
    require_revision(row, data.request_revision)
    if quote["status"] != "offered" or quote["expires_at"] <= now() or row["status"] != "offered":
        fail(409, "quote_unavailable")
    order = scope.add(
        t.orders,
        request_id=row["id"],
        quote_id=quote_id,
        client_id=row["client_id"],
        title=quote["lines"][0]["name"],
        status="confirmed",
        due_at=quote["due_at"],
        total_cents=quote["total_cents"],
        planned_cost_cents=quote["planned_cost_cents"],
    )
    for line, technical in zip(quote["lines"], quote["technical"]["lines"], strict=True):
        scope.add(t.items, order_id=order["id"], **line, technical=technical)
    scope.change(t.quotes, quote_id, status="accepted")
    scope.change(t.requests, row["id"], status="accepted", confirmed_cents=quote["total_cents"])
    scope.event("quote.accept", quote_id, order_id=order["id"], approval=scope.role)
    return order_view(scope, order)


def create_staff_order(scope, data):
    if data.client_id is not None:
        scope.get(t.clients, data.client_id)
    total = data.unit_price_cents * data.quantity
    if total > MAX_TOTAL_CENTS:
        fail(422, "quote_limit_exceeded")
    order = scope.add(
        t.orders,
        client_id=data.client_id,
        title=data.title,
        status="confirmed",
        total_cents=total,
        planned_cost_cents=data.planned_cost_cents,
        due_at=data.due_at,
        notes=data.notes,
    )
    scope.add(
        t.items,
        order_id=order["id"],
        name=data.title,
        quantity=data.quantity,
        unit_price_cents=data.unit_price_cents,
        technical={},
    )
    scope.event("order.create", order["id"], total_cents=total)
    return order_view(scope, order, detailed=True)


def paid(scope, order_id):
    net = sa.case(
        (t.payments.c.kind == "payment", t.payments.c.amount_cents), else_=-t.payments.c.amount_cents
    )
    return scope.conn.scalar(
        sa.select(sa.func.coalesce(sa.func.sum(net), 0)).where(
            scope.filter(t.payments),
            t.payments.c.order_id == order_id,
        )
    )


def totals(scope, order):
    accrued = scope.conn.scalar(
        sa.select(sa.func.coalesce(sa.func.sum(t.expenses.c.amount_cents), 0)).where(
            scope.filter(t.expenses),
            t.expenses.c.order_id == order["id"],
        )
    )
    incoming = paid(scope, order["id"])
    return {
        "paid_cents": int(incoming),
        "actual_cost_cents": int(accrued),
        "planned_profit_cents": order["total_cents"] - order["planned_cost_cents"],
        "actual_profit_cents": int(incoming - accrued),
    }


def order_view(scope, order, detailed=False):
    response = public_fields(order, "id request_id status title due_at revision created_at archived")
    if scope.role in FINANCE:
        response.update(public_fields(order, "client_id quote_id total_cents planned_cost_cents notes"))
        if detailed:
            response.update(totals(scope, order))
    elif scope.role == "customer":
        response["total_cents"] = order["total_cents"]
    elif scope.role == "manager":
        response.update(public_fields(order, "client_id notes"))
    if detailed:
        lines = scope.list(t.items, t.items.c.order_id == order["id"], limit=30)
        fields = "id name quantity"
        if scope.role in FINANCE or scope.role == "customer":
            fields += " unit_price_cents"
        if scope.role != "customer":
            fields += " technical"
        response["items"] = [public_fields(line, fields) for line in lines]
    return response


ORDER_TRANSITIONS = {
    "confirmed": {"planned", "cancelled"},
    "planned": {"production", "cancelled"},
    "production": {"quality", "cancelled"},
    "quality": {"production", "ready", "cancelled"},
    "ready": {"completed", "cancelled"},
}
JOB_TRANSITIONS = {
    "queued": {"running", "cancelled"},
    "running": {"quality", "failed", "cancelled"},
    "quality": {"done", "failed", "cancelled"},
}


def nesting_progress(scope, order_id):
    from .engineering.nesting_accounting import consumed_quantities

    items = scope.select(scope.rows(t.items, t.items.c.order_id == order_id))
    quantities = consumed_quantities(scope, [item["id"] for item in items])
    return bool(quantities), bool(items) and all(
        quantities.get(item["id"], 0) >= item["quantity"] for item in items
    )


def transition_order(scope, order_id, data):
    order = scope.get(t.orders, order_id)
    require_revision(order, data.revision)
    if data.status not in ORDER_TRANSITIONS.get(order["status"], ()):
        fail(409, "invalid_order_transition")
    states = set(
        scope.conn.scalars(
            sa.select(t.jobs.c.status).where(
                scope.filter(t.jobs),
                t.jobs.c.order_id == order_id,
            )
        )
    )
    nested, nesting_complete = nesting_progress(scope, order_id)
    if data.status == "production" and "queued" not in states and not nested:
        fail(409, "production_job_required")
    if data.status in {"quality", "ready"} and (
        states & {"queued", "running", "quality"} or ("done" not in states and not nesting_complete)
    ):
        fail(409, "production_incomplete")
    if data.status == "cancelled":
        if not data.reason.strip() or states & {"running", "quality"}:
            fail(409, "cancellation_requires_reason_and_idle_jobs")
        if paid(scope, order_id):
            fail(409, "refund_required")
        for job in scope.select(
            scope.rows(t.jobs, t.jobs.c.order_id == order_id, t.jobs.c.status == "queued")
        ):
            release_all(scope, job)
            scope.change(t.jobs, job["id"], status="cancelled", finished_at=now())
            scope.event("job.transition", job["id"], status="cancelled", reason=data.reason)
    change = scope.change(t.orders, order_id, status=data.status)
    scope.event(
        "order.transition", order_id, previous=order["status"], status=data.status, reason=data.reason
    )
    if order["client_id"]:
        scope.notify(scope.get(t.clients, order["client_id"])["uid"], f"order.{data.status}", order_id)
    return order_view(scope, change)


def create_job(scope, data):
    order = scope.get(t.orders, data.order_id)
    if nesting_progress(scope, order["id"])[0]:
        fail(409, "nesting_order_already_recorded")
    printer = scope.get(t.printers, data.printer_id)
    if (
        order["status"] not in {"confirmed", "planned", "production", "quality"}
        or printer["state"] != "available"
    ):
        fail(409, "job_unavailable")
    row = scope.add(
        t.jobs, **data.model_dump(), profile=printer["profile"] | {"technology": printer["technology"]}
    )
    scope.event("job.queue", row["id"], order_id=order["id"], printer_id=printer["id"])
    return row


def transition_job(scope, job_id, data):
    job = scope.get(t.jobs, job_id)
    order = scope.get(t.orders, job["order_id"])
    require_revision(job, data.revision)
    if data.status not in JOB_TRANSITIONS.get(job["status"], ()):
        fail(409, "invalid_job_transition")
    changes = {"status": data.status}
    if data.status == "running":
        printer = scope.get(t.printers, job["printer_id"])
        if order["status"] != "production" or printer["state"] != "available":
            fail(409, "production_unavailable")
        running = scope.one(t.jobs, t.jobs.c.printer_id == printer["id"], t.jobs.c.status == "running")
        if running:
            fail(409, "printer_busy")
        changes["started_at"] = now()
    if data.status in {"done", "failed", "cancelled"}:
        if data.status != "done" and not data.reason.strip():
            fail(422, "job_reason_required")
        release_all(scope, job)
        changes["finished_at"] = now()
    result = scope.change(t.jobs, job_id, **changes)
    scope.event("job.transition", job_id, previous=job["status"], status=data.status, reason=data.reason)
    return result


def movement(scope, material_id, quantity, kind, job_id=None, **detail):
    row = scope.add(
        t.movements,
        material_id=material_id,
        quantity=quantity,
        kind=kind,
        job_id=job_id,
        actor=scope.uid,
        direction=detail.get("direction") if kind == "correction" else None,
    )
    scope.event(
        f"stock.{kind}",
        row["id"],
        material_id=material_id,
        job_id=job_id,
        quantity=str(quantity),
        **detail,
    )
    return row


def receive_stock(scope, material_id, data):
    mat = scope.get(t.materials, material_id)
    if data.kind == "receipt" and data.direction != "increase":
        fail(422, "invalid_stock_direction")
    delta = data.quantity if data.direction == "increase" else -data.quantity
    quantity = mat["on_hand"] + delta
    if quantity < mat["reserved"]:
        fail(409, "insufficient_stock")
    if quantity >= 10**13:
        fail(422, "stock_limit_exceeded")
    changes = {"on_hand": quantity}
    if data.unit_cost_cents is not None:
        if data.direction != "increase":
            fail(422, "invalid_stock_cost")
        weighted = (mat["on_hand"] * mat["unit_cost_cents"] + delta * data.unit_cost_cents) / quantity
        changes["unit_cost_cents"] = int(weighted.quantize(1, rounding=ROUND_HALF_UP))
    scope.change(t.materials, material_id, **changes)
    return movement(
        scope, material_id, data.quantity, data.kind, reason=data.reason, direction=data.direction
    )


def stock_usage(scope, job, material_id, quantity, kind):
    mat = scope.get(t.materials, material_id)
    reservation = scope.one(
        t.reservations, t.reservations.c.job_id == job["id"], t.reservations.c.material_id == material_id
    )
    if kind == "reserve":
        if job["status"] not in {"queued", "running"}:
            fail(409, "job_not_reservable")
        if mat["on_hand"] - mat["reserved"] < quantity:
            fail(409, "insufficient_stock")
        if (
            reservation
            and (reservation["consumed"] or reservation["remaining"])
            and (reservation["unit_cost_cents"] != mat["unit_cost_cents"])
        ):
            # The original cost snapshot applies to the entire reservation.
            cost = reservation["unit_cost_cents"]
        else:
            cost = mat["unit_cost_cents"]
        if reservation:
            scope.change(
                t.reservations,
                reservation["id"],
                remaining=reservation["remaining"] + quantity,
                unit_cost_cents=cost,
            )
        else:
            scope.add(
                t.reservations,
                job_id=job["id"],
                material_id=material_id,
                remaining=quantity,
                unit_cost_cents=cost,
            )
        scope.change(t.materials, material_id, reserved=mat["reserved"] + quantity)
    else:
        if kind == "consume" and job["status"] not in {"running", "quality"}:
            fail(409, "job_not_running")
        if reservation is None or reservation["remaining"] < quantity:
            fail(409, "insufficient_reservation")
        changes = {"reserved": mat["reserved"] - quantity}
        remaining = {"remaining": reservation["remaining"] - quantity}
        if kind == "consume":
            changes["on_hand"] = mat["on_hand"] - quantity
            previous = reservation["consumed"]
            remaining["consumed"] = previous + quantity
            cost = reservation["unit_cost_cents"]
            accrued = ((previous + quantity) * cost).quantize(1, rounding=ROUND_HALF_UP)
            prior = (previous * cost).quantize(1, rounding=ROUND_HALF_UP)
            amount = int(accrued - prior)
            if amount > MAX_TOTAL_CENTS:
                fail(422, "stock_cost_limit_exceeded")
            scope.add(
                t.expenses,
                order_id=job["order_id"],
                amount_cents=amount,
                kind="material",
                description=f"Material consumption for job {job['id']}",
            )
        scope.change(t.reservations, reservation["id"], **remaining)
        scope.change(t.materials, material_id, **changes)
    return movement(scope, material_id, quantity, kind, job["id"])


def release_all(scope, job):
    rows = scope.select(
        scope.rows(t.reservations, t.reservations.c.job_id == job["id"], t.reservations.c.remaining > 0)
    )
    for row in rows:
        stock_usage(scope, job, row["material_id"], row["remaining"], "release")


def record_payment(scope, order_id, data):
    order = scope.get(t.orders, order_id)
    existing = scope.one(t.payments, t.payments.c.reference == data.reference)
    if existing:
        if existing["order_id"] == order_id and all(
            existing[key] == value for key, value in data.model_dump().items()
        ):
            return existing
        fail(409, "payment_reference_reused")
    current = paid(scope, order_id)
    if data.kind == "payment" and (
        order["status"] == "cancelled" or current + data.amount_cents > order["total_cents"]
    ):
        fail(409, "payment_exceeds_balance")
    if data.kind == "refund" and current < data.amount_cents:
        fail(409, "refund_exceeds_payments")
    payment = scope.add(t.payments, order_id=order_id, **data.model_dump())
    scope.event(f"finance.{data.kind}", payment["id"], order_id=order_id, amount_cents=data.amount_cents)
    return payment


def record_expense(scope, data):
    if data.order_id:
        scope.get(t.orders, data.order_id)
    expense = scope.add(t.expenses, **data.model_dump())
    scope.event("finance.expense", expense["id"], order_id=data.order_id, amount_cents=data.amount_cents)
    return expense


def request_view(scope, row):
    if scope.role == "manager":
        return {
            key: value for key, value in row.items() if key not in {"estimate_cents", "confirmed_cents"}
        }
    return row
