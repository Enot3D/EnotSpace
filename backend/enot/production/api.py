from datetime import timedelta
from uuid import UUID

import sqlalchemy as sa
from fastapi import APIRouter, Request

from enot import contracts as common
from enot import schema as t
from enot.api import command
from enot.core import FINANCE, PRODUCTION, Actor, Key, fail, public_fields, require_revision, workspace

from . import contracts as c
from . import execution as run
from . import service as p

router = APIRouter(prefix="/v1/studios/{slug}/smart-production", tags=["Smart Production"])


@router.get("/calendar")
def calendar(
    request: Request,
    slug: common.Slug,
    actor: Actor,
    start: common.AwareDatetime,
    end: common.AwareDatetime,
):
    if not timedelta(0) < end - start <= timedelta(days=31):
        fail(422, "invalid_calendar_range")
    with workspace(request, slug, actor, PRODUCTION) as scope:
        config, revision = p.settings(scope)
        plates = scope.select(
            scope.rows(
                p.PLATES,
                sa.or_(
                    sa.and_(p.PLATES.c.start_at < end, p.PLATES.c.end_at > start),
                    p.PLATES.c.status.in_(p.ACTIVE),
                    sa.and_(p.PLATES.c.actual_end >= start, p.PLATES.c.actual_end < end),
                ),
            )
            .order_by(p.PLATES.c.start_at)
            .limit(1001)
        )
        printers = scope.select(scope.rows(t.printers).order_by(t.printers.c.name))
        orders = p.input_orders(scope, config, False)[0]
        legacy = scope.select(
            scope.rows(t.jobs, t.jobs.c.status.in_(("queued", "running", "quality")))
            .order_by(t.jobs.c.scheduled_at.asc().nulls_last(), t.jobs.c.id)
            .limit(300)
        )
        pending = None
        reviews = []
        if scope.role in FINANCE and config.enabled:
            table = t.production_plans
            pending = scope.one(
                table, table.c.confirmed_at.is_(None), table.c.data["automatic"].as_boolean()
            )
            candidates = scope.select(
                scope.rows(
                    t.engineering_jobs,
                    t.engineering_jobs.c.kind == "nest",
                    t.engineering_jobs.c.state == "review",
                    t.engineering_jobs.c.input["production_key"].astext.is_not(None),
                    t.engineering_jobs.c.result["technology"].astext == "sla",
                )
                .order_by(t.engineering_jobs.c.created_at.desc())
                .limit(20)
            )
            reviews = [
                {
                    "id": job["id"],
                    "options": [
                        {
                            "id": option["id"],
                            "plates": len(option["plates"]),
                            "verified": option["id"] in job["result"].get("external_sla", {}),
                        }
                        for option in job["result"]["options"]
                    ],
                }
                for job in candidates
            ]
        return {
            "enabled": config.enabled,
            "printers": [public_fields(row, "id name technology state") for row in printers],
            "orders": {row["id"]: public_fields(row, "title due_at status") for row in orders.values()},
            "plates": [run.view(scope, row) for row in plates[:1000]],
            "truncated": len(plates) > 1000,
            "maintenance": config.maintenance,
            "materials": {
                row["id"]: public_fields(row, "name unit")
                for row in scope.select(scope.rows(t.materials))
            },
            "legacy": [
                public_fields(row, "id order_id printer_id status scheduled_at started_at")
                for row in legacy
            ],
            **(
                {
                    "settings": config.model_dump() | {"revision": revision},
                    "proposal": ({"id": pending["id"]} | pending["data"]) if pending else None,
                    "sla_reviews": reviews,
                    "workers": [
                        public_fields(row, "id uid role")
                        for row in scope.select(
                            scope.rows(
                                t.members, t.members.c.active.is_(True), t.members.c.role != "customer"
                            )
                        )
                    ],
                }
                if scope.role in FINANCE
                else {}
            ),
        }


@router.put("/settings")
def save_settings(request: Request, slug: common.Slug, actor: Actor, key: Key, body: c.SettingsWrite):
    return command(
        request,
        slug,
        actor,
        FINANCE,
        key,
        "production.settings",
        body,
        lambda scope: p.save_settings(scope, body),
    )


@router.post("/prepare")
def prepare(request: Request, slug: common.Slug, actor: Actor, key: Key, retry: bool = False):
    return command(
        request,
        slug,
        actor,
        FINANCE,
        key,
        "production.prepare",
        {"retry": retry},
        lambda scope: p.prepare(scope, retry=retry),
    )


@router.post("/proposals", status_code=201)
def propose(request: Request, slug: common.Slug, actor: Actor, key: Key, body: c.Proposal):
    return command(
        request,
        slug,
        actor,
        FINANCE,
        key,
        "production.propose",
        body,
        lambda scope: p.propose(scope, body),
    )


@router.post("/proposals/{plan_id}/confirm")
def confirm(request: Request, slug: common.Slug, actor: Actor, key: Key, plan_id: UUID):
    return command(
        request,
        slug,
        actor,
        FINANCE,
        key,
        f"production.confirm:{plan_id}",
        None,
        lambda scope: run.confirm(scope, plan_id),
    )


@router.put("/plates/{plate_id}/schedule")
def move(request: Request, slug: common.Slug, actor: Actor, key: Key, plate_id: UUID, body: c.Move):
    return command(
        request,
        slug,
        actor,
        FINANCE,
        key,
        f"production.move:{plate_id}",
        body,
        lambda scope: run.move(scope, plate_id, body),
    )


@router.post("/plates/{plate_id}/start")
def start(request: Request, slug: common.Slug, actor: Actor, key: Key, plate_id: UUID, body: c.Running):
    return command(
        request,
        slug,
        actor,
        PRODUCTION,
        key,
        f"production.start:{plate_id}",
        body,
        lambda scope: run.start(scope, plate_id, body),
    )


@router.post("/plates/{plate_id}/actual")
def actual(request: Request, slug: common.Slug, actor: Actor, key: Key, plate_id: UUID, body: c.Actual):
    return command(
        request,
        slug,
        actor,
        PRODUCTION,
        key,
        f"production.actual:{plate_id}",
        body.model_dump(exclude={"units"} if body.units is None else set()),
        lambda scope: run.actual(scope, plate_id, body),
    )


@router.post("/plates/{plate_id}/cancel")
def cancel(request: Request, slug: common.Slug, actor: Actor, key: Key, plate_id: UUID, body: c.Cancel):
    def apply(scope):
        row = scope.get(p.PLATES, plate_id)
        require_revision(row, body.revision)
        return run.view(scope, run.cancel_plate(scope, row, body.reason))

    return command(request, slug, actor, FINANCE, key, f"production.cancel:{plate_id}", body, apply)


@router.post("/sla/{batch_id}/verification")
def verify_sla(
    request: Request, slug: common.Slug, actor: Actor, key: Key, batch_id: UUID, body: c.SlaVerification
):
    return command(
        request,
        slug,
        actor,
        FINANCE,
        key,
        f"production.sla.verify:{batch_id}",
        body,
        lambda scope: p.verify_sla(scope, batch_id, body),
    )


@router.put("/plates/{plate_id}/inventory")
def replace_units(
    request: Request, slug: common.Slug, actor: Actor, key: Key, plate_id: UUID, body: c.ReplaceUnits
):
    return command(
        request,
        slug,
        actor,
        FINANCE,
        key,
        f"production.inventory:{plate_id}",
        body,
        lambda scope: run.replace_units(scope, plate_id, body),
    )
