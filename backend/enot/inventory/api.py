from base64 import b64decode, b64encode
from binascii import Error
from typing import Annotated, Literal
from uuid import UUID

import sqlalchemy as sa
from fastapi import APIRouter, Query, Request

from enot import schema as t
from enot.api import command
from enot.contracts import Slug
from enot.core import FINANCE, PRODUCTION, Actor, Key, fail, public_fields, require_revision, workspace

from . import contracts as c
from . import service as inv

router = APIRouter(prefix="/v1/studios/{slug}/inventory", tags=["Smart Inventory"])
UNITS = inv.UNITS
PageSize = Annotated[int, Query(ge=1, le=100)]
Offset = Annotated[int, Query(ge=0)]
Search = Annotated[str, Query(max_length=160)]


@router.get("/overview")
def overview(request: Request, slug: Slug, actor: Actor):
    with workspace(request, slug, actor, PRODUCTION) as scope:
        return inv.overview(scope)


@router.get("/units")
def list_units(
    request: Request,
    slug: Slug,
    actor: Actor,
    q: Search = "",
    category: c.Category | None = None,
    brand: Search = "",
    color: Search = "",
    location: Search = "",
    barcode: Search = "",
    material_id: UUID | None = None,
    printer_id: UUID | None = None,
    limit: PageSize = 25,
    offset: Offset = 0,
    sort: Literal["recent", "name", "balance"] = "recent",
):
    filters = [
        column.icontains(term, autoescape=True)
        for column, term in (
            (UNITS.c.brand, brand),
            (UNITS.c.color, color),
            (UNITS.c.location, location),
        )
        if term
    ]
    for column, value in (
        (UNITS.c.category, category),
        (UNITS.c.material_id, material_id),
        (inv.ASSIGN.c.printer_id, printer_id),
        (UNITS.c.barcode, barcode),
    ):
        if value:
            filters.append(column == value)
    if q.strip():
        filters.append(
            sa.or_(
                *(
                    column.icontains(q.strip(), autoescape=True)
                    for column in (
                        UNITS.c.name,
                        UNITS.c.brand,
                        UNITS.c.color,
                        UNITS.c.barcode,
                        UNITS.c.passport["sku"].astext,
                        UNITS.c.passport["lot"].astext,
                        sa.cast(UNITS.c.id, sa.String),
                    )
                )
            )
        )
    order = {"recent": UNITS.c.created_at.desc(), "name": UNITS.c.name, "balance": UNITS.c.on_hand}
    with workspace(request, slug, actor, PRODUCTION) as scope:
        rows = inv.list_units(scope, filters, order[sort], limit + 1, offset)
        return {"items": rows[:limit], "has_more": len(rows) > limit}


@router.get("/units/{unit_id}")
def get_unit(request: Request, slug: Slug, actor: Actor, unit_id: UUID, offset: Offset = 0):
    with workspace(request, slug, actor, PRODUCTION) as scope:
        rows = inv.list_units(scope, (UNITS.c.id == unit_id,), UNITS.c.id, 1, 0)
        if not rows:
            fail(404, "resource_not_found")
        unit = rows[0]
        if unit["receipt_id"]:
            receipt = scope.get(t.inventory_receipts, unit["receipt_id"])
            unit["purchased_on"] = receipt["purchased_on"]
            if receipt["supplier_id"]:
                unit["supplier"] = scope.get(t.inventory_suppliers, receipt["supplier_id"])["name"]
        history = scope.list(inv.MOVES, inv.MOVES.c.unit_id == unit_id, limit=26, offset=offset)
        return unit | {
            "history": [
                public_fields(row, "id kind quantity created_at actor detail") for row in history[:25]
            ],
            "has_more_history": len(history) > 25,
        }


@router.get("/units/{unit_id}/photo")
def read_photo(request: Request, slug: Slug, actor: Actor, unit_id: UUID):
    table = t.inventory_photos
    with workspace(request, slug, actor, PRODUCTION) as scope:
        row = scope.one(table, table.c.unit_id == unit_id)
        if not row:
            fail(404, "resource_not_found")
        return {"jpeg": b64encode(row["data"]).decode("ascii")}


@router.put("/units/{unit_id}/photo")
def set_photo(request: Request, slug: Slug, actor: Actor, key: Key, unit_id: UUID, body: c.Photo):
    def apply(scope):
        row = scope.get(UNITS, unit_id)
        require_revision(row, body.revision)
        try:
            photo = b64decode(body.jpeg, validate=True)
        except (Error, ValueError):
            fail(422, "invalid_photo")
        if not photo.startswith(b"\xff\xd8\xff") or not photo.endswith(b"\xff\xd9"):
            fail(422, "invalid_photo")
        table = t.inventory_photos
        current = scope.one(table, table.c.unit_id == unit_id)
        if current:
            scope.change(table, current["id"], data=photo)
        else:
            scope.add(table, unit_id=unit_id, data=photo)
        scope.change(UNITS, unit_id, on_hand=row["on_hand"])
        return {"id": unit_id}

    return command(request, slug, actor, FINANCE, key, f"inventory.photo:{unit_id}", body, apply)


@router.put("/units/{unit_id}/passport")
def edit_passport(
    request: Request,
    slug: Slug,
    actor: Actor,
    key: Key,
    unit_id: UUID,
    body: c.PassportEdit,
):
    def apply(scope):
        row = scope.get(UNITS, unit_id)
        require_revision(row, body.revision)
        passport = body.passport.model_dump(mode="json", exclude_none=True)
        indexed = {
            name: passport.pop(name, None) for name in ("name", "brand", "color", "barcode", "location")
        }
        scope.change(UNITS, unit_id, passport=passport, **indexed)
        scope.change(t.materials, row["material_id"], on_hand=t.materials.c.on_hand)
        inv.log(scope, unit_id, "passport")
        return {"id": unit_id}

    return command(request, slug, actor, FINANCE, key, f"inventory.passport:{unit_id}", body, apply)


@router.post("/units/{unit_id}/adjustments")
def adjust(request: Request, slug: Slug, actor: Actor, key: Key, unit_id: UUID, body: c.Adjustment):
    return command(
        request,
        slug,
        actor,
        PRODUCTION,
        key,
        f"inventory.adjust:{unit_id}",
        body,
        lambda scope: inv.adjust(scope, unit_id, body),
    )


@router.put("/units/{unit_id}/location")
def relocate(request: Request, slug: Slug, actor: Actor, key: Key, unit_id: UUID, body: c.Location):
    return command(
        request,
        slug,
        actor,
        PRODUCTION,
        key,
        f"inventory.relocate:{unit_id}",
        body,
        lambda scope: inv.relocate(scope, unit_id, body),
    )


@router.put("/units/{unit_id}/assignment")
def assign(request: Request, slug: Slug, actor: Actor, key: Key, unit_id: UUID, body: c.Assign):
    return command(
        request,
        slug,
        actor,
        PRODUCTION,
        key,
        f"inventory.assign:{unit_id}",
        body,
        lambda scope: inv.assign(scope, unit_id, body),
    )


@router.get("/movements")
def movements(request: Request, slug: Slug, actor: Actor, limit: PageSize = 50, offset: Offset = 0):
    with workspace(request, slug, actor, PRODUCTION) as scope:
        return [
            public_fields(row, "id unit_id kind quantity detail actor created_at")
            for row in scope.list(inv.MOVES, limit=limit, offset=offset)
        ]


@router.get("/receipts")
def receipts(request: Request, slug: Slug, actor: Actor, limit: PageSize = 25, offset: Offset = 0):
    with workspace(request, slug, actor, FINANCE) as scope:
        return [
            public_fields(row, "id supplier_id reference purchased_on lines created_at")
            for row in scope.list(t.inventory_receipts, limit=limit, offset=offset)
        ]


@router.post("/receipts", status_code=201)
def receive(request: Request, slug: Slug, actor: Actor, key: Key, body: c.Receipt):
    return command(
        request,
        slug,
        actor,
        FINANCE,
        key,
        "inventory.receive",
        body,
        lambda scope: inv.receive(scope, body),
    )


@router.get("/suppliers")
def suppliers(request: Request, slug: Slug, actor: Actor, limit: PageSize = 100, offset: Offset = 0):
    with workspace(request, slug, actor, FINANCE) as scope:
        return [
            public_fields(row, "id name contact notes")
            for row in scope.list(t.inventory_suppliers, limit=limit, offset=offset)
        ]


@router.post("/suppliers", status_code=201)
def add_supplier(request: Request, slug: Slug, actor: Actor, key: Key, body: c.Supplier):
    return command(
        request,
        slug,
        actor,
        FINANCE,
        key,
        "inventory.supplier",
        body,
        lambda scope: public_fields(scope.add(t.inventory_suppliers, **body.model_dump()), "id name"),
    )


@router.get("/catalog")
def catalog(request: Request, slug: Slug, actor: Actor, limit: PageSize = 100, offset: Offset = 0):
    with workspace(request, slug, actor, PRODUCTION) as scope:
        fields = "id name data" if scope.role in FINANCE else "id name"
        return {
            "brands": inv.BRANDS,
            "templates": [
                public_fields(row, fields)
                for row in scope.list(t.inventory_templates, limit=limit, offset=offset)
            ],
        }


@router.post("/catalog", status_code=201)
def add_template(request: Request, slug: Slug, actor: Actor, key: Key, body: c.Template):
    def apply(scope):
        scope.get(t.materials, body.line.material_id)
        return public_fields(
            scope.add(t.inventory_templates, name=body.name, data=body.line.model_dump(mode="json")),
            "id name",
        )

    return command(request, slug, actor, FINANCE, key, "inventory.template", body, apply)


@router.put("/minimums/{material_id}")
def minimum(request: Request, slug: Slug, actor: Actor, key: Key, material_id: UUID, body: c.Minimum):
    return command(
        request,
        slug,
        actor,
        FINANCE,
        key,
        f"inventory.minimum:{material_id}",
        body,
        lambda scope: inv.set_minimum(scope, material_id, body),
    )


@router.get("/printers/{printer_id}/assignments")
def printer_assignments(
    request: Request,
    slug: Slug,
    actor: Actor,
    printer_id: UUID,
    offset: Offset = 0,
):
    assignments = inv.ASSIGN
    with workspace(request, slug, actor, PRODUCTION) as scope:
        scope.get(t.printers, printer_id)
        query = (
            sa.select(
                assignments.c.id,
                assignments.c.unit_id,
                assignments.c.slot,
                assignments.c.created_at,
                assignments.c.ended_at,
                UNITS.c.name,
                UNITS.c.on_hand,
                UNITS.c.reserved,
                UNITS.c.category,
            )
            .join(
                UNITS,
                (UNITS.c.studio_id == assignments.c.studio_id) & (UNITS.c.id == assignments.c.unit_id),
            )
            .where(scope.filter(assignments), assignments.c.printer_id == printer_id)
        )
        current = scope.select(
            query.where(assignments.c.ended_at.is_(None)).order_by(assignments.c.slot)
        )
        recent = scope.select(
            query.where(assignments.c.ended_at.is_not(None))
            .order_by(
                assignments.c.ended_at.desc(),
                assignments.c.id.desc(),
            )
            .limit(26)
            .offset(offset)
        )
        return {"installed": current, "history": recent[:25], "has_more": len(recent) > 25}
