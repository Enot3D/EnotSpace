from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Request

from enot import contracts as c
from enot import schema as t
from enot.api import Page, command
from enot.core import FINANCE, Actor, Key, customer_resource, fail, peer, workspace

from . import contracts as ec
from . import nesting_accounting, nesting_service, service
from .templates import TEMPLATES

space = APIRouter(prefix="/v1/studios/{slug}", tags=["Engineering"])
public = APIRouter(prefix="/v1/public/{slug}", tags=["Engineering"])
ROLES = FINANCE | {"customer"}
Prefix = "/requests/{request_id}/engineering"


def material_colors(scope):
    available = {
        str(row["id"])
        for row in scope.select(scope.rows(t.materials, t.materials.c.on_hand > t.materials.c.reserved))
    }
    return sorted(
        {
            row["data"]["color"]
            for row in service.latest(scope, "material")
            if row["active"] and row["data"]["material_id"] in available
        }
    )


@public.get("/engineering/colors", response_model=list[str])
def colors(request: Request, slug: c.Slug):
    request.app.state.limit("public_ip", peer(request), 120)
    with workspace(request, slug, None, ()) as scope:
        return material_colors(scope)


@public.get("/request-options")
def request_options(request: Request, slug: c.Slug):
    request.app.state.limit("public_ip", peer(request), 120)
    with workspace(request, slug, None, ()) as scope:
        return {
            "colors": material_colors(scope),
            "max_upload_bytes": request.app.state.config.max_upload_bytes,
        }


@space.get("/engineering/readiness")
def engineering_readiness(request: Request, slug: c.Slug, actor: Actor):
    with workspace(request, slug, actor, FINANCE) as scope:
        tariffs = service.latest(scope, "tariff", "default")
        specs = service.snapshot_candidates(scope, {"color": None}, ec.Calculation(asset_id=UUID(int=0)))
        ready = [
            spec["printer"]["code"]
            for spec in specs
            if spec["printer"]["data"]["technology"] == "fdm"
            and spec["printer"]["data"]["calibrated"]
            and spec["printer"]["data"].get("bed_shape", "rectangle") == "rectangle"
            and not spec["printer"]["data"].get("excluded_zones_mm")
        ]
        return {
            "tariff": bool(tariffs and tariffs[0]["active"]),
            "eligible_printers": sorted(set(ready)),
        }


@space.get("/engineering/templates")
def templates(request: Request, slug: c.Slug, actor: Actor):
    with workspace(request, slug, actor, FINANCE):
        return TEMPLATES


@space.get("/engineering/profiles/{kind}")
def profiles(
    request: Request, slug: c.Slug, actor: Actor, kind: Literal["printer", "material", "tariff"]
):
    with workspace(request, slug, actor, FINANCE) as scope:
        return service.latest(scope, kind)


@space.get("/engineering/profiles/{kind}/{code}/versions")
def versions(
    request: Request,
    slug: c.Slug,
    actor: Actor,
    kind: Literal["printer", "material", "tariff"],
    code: ec.Code,
):
    with workspace(request, slug, actor, FINANCE) as scope:
        table = t.engineering_profiles
        return scope.select(
            scope.rows(table, table.c.kind == kind, table.c.code == code)
            .order_by(table.c.version.desc())
            .limit(100)
        )


def write(request, slug, actor, key, code, kind, body):
    return command(
        request,
        slug,
        actor,
        FINANCE,
        key,
        f"engineering.{kind}:{code}",
        body,
        lambda scope: service.write_profile(scope, kind, code, body),
    )


@space.put("/engineering/profiles/printer/{code}", status_code=201)
def printer(
    request: Request, slug: c.Slug, actor: Actor, key: Key, code: ec.Code, body: ec.PrinterWrite
):
    return write(request, slug, actor, key, code, "printer", body)


@space.put("/engineering/profiles/material/{code}", status_code=201)
def material(
    request: Request, slug: c.Slug, actor: Actor, key: Key, code: ec.Code, body: ec.MaterialWrite
):
    return write(request, slug, actor, key, code, "material", body)


@space.put("/engineering/profiles/tariff/default", status_code=201)
def tariff(request: Request, slug: c.Slug, actor: Actor, key: Key, body: ec.TariffWrite):
    return write(request, slug, actor, key, "default", "tariff", body)


@space.post(Prefix + "/analyze", status_code=202)
@public.post(Prefix + "/analyze", status_code=202)
def analyze(
    request: Request, slug: c.Slug, request_id: UUID, actor: Actor, key: Key, body: ec.Calculation
):
    return command(
        request,
        slug,
        actor,
        ROLES,
        key,
        f"engineering.analyze:{request_id}",
        body,
        lambda scope: service.start(scope, request_id, body, "analyze"),
        public_customer=True,
    )


@space.post(Prefix + "/calculate", status_code=202)
@public.post(Prefix + "/calculate", status_code=202)
def calculate(
    request: Request, slug: c.Slug, request_id: UUID, actor: Actor, key: Key, body: ec.Calculation
):
    return command(
        request,
        slug,
        actor,
        ROLES,
        key,
        f"engineering.calculate:{request_id}",
        body,
        lambda scope: service.start(scope, request_id, body, "calculate"),
        public_customer=True,
    )


@space.get(Prefix + "/jobs")
@public.get(Prefix + "/jobs")
def list_request_jobs(request: Request, slug: c.Slug, request_id: UUID, actor: Actor, page: Page):
    with workspace(request, slug, actor, ROLES, public_customer=True) as scope:
        customer_resource(scope, t.requests, request_id)
        filters = [service.JOBS.c.request_id == request_id]
        if scope.role == "customer":
            filters.append(service.JOBS.c.actor == scope.uid)
        return [
            service.job_view(row, scope.role in FINANCE)
            for row in scope.list(service.JOBS, *filters, **page.model_dump())
        ]


@space.get(Prefix + "/jobs/{job_id}")
@public.get(Prefix + "/jobs/{job_id}")
def status(request: Request, slug: c.Slug, request_id: UUID, job_id: UUID, actor: Actor):
    with workspace(request, slug, actor, ROLES, public_customer=True) as scope:
        return service.job_view(service.get_job(scope, request_id, job_id), scope.role in FINANCE)


@space.post(Prefix + "/jobs/{job_id}/cancel")
@public.post(Prefix + "/jobs/{job_id}/cancel")
def cancel(request: Request, slug: c.Slug, request_id: UUID, job_id: UUID, actor: Actor, key: Key):
    def apply(scope):
        row = service.get_job(scope, request_id, job_id)
        if scope.role == "customer" and row["actor"] != scope.uid:
            fail(404, "resource_not_found")
        if row["state"] in {"queued", "running"}:
            row = scope.change(t.engineering_jobs, job_id, state="cancelled", lease_id=None)
            scope.event("engineering.cancelled", job_id)
        return service.job_view(row, scope.role in FINANCE)

    return command(
        request,
        slug,
        actor,
        ROLES,
        key,
        f"engineering.cancel:{request_id}:{job_id}",
        {},
        apply,
        public_customer=True,
    )


@space.post(Prefix + "/manual", status_code=201)
def manual(request: Request, slug: c.Slug, request_id: UUID, actor: Actor, key: Key, body: ec.Manual):
    return command(
        request,
        slug,
        actor,
        FINANCE,
        key,
        f"engineering.manual:{request_id}",
        body,
        lambda scope: service.manual(scope, request_id, body),
    )


@space.post(
    Prefix + "/jobs/{job_id}/quote",
    status_code=201,
    response_model=c.QuoteView,
    response_model_exclude_unset=True,
)
def quote(
    request: Request,
    slug: c.Slug,
    request_id: UUID,
    job_id: UUID,
    actor: Actor,
    key: Key,
    body: ec.SaveQuote,
):
    return command(
        request,
        slug,
        actor,
        FINANCE,
        key,
        f"engineering.quote:{request_id}:{job_id}",
        body,
        lambda scope: service.save_quote(scope, request_id, job_id, body),
    )


NestingPrefix = "/engineering/nesting"


@space.post(NestingPrefix, status_code=202)
def create_nesting(request: Request, slug: c.Slug, actor: Actor, key: Key, body: ec.NestingRequest):
    return command(
        request,
        slug,
        actor,
        FINANCE,
        key,
        "engineering.nesting.create",
        body,
        lambda scope: nesting_service.start(scope, body),
    )


@space.get(NestingPrefix)
def list_nesting(request: Request, slug: c.Slug, actor: Actor, page: Page):
    with workspace(request, slug, actor, FINANCE) as scope:
        jobs = t.engineering_jobs
        return [
            {field: row[field] for field in ("id", "state", "created_at", "error")}
            for row in scope.list(jobs, jobs.c.kind == "nest", **page.model_dump())
        ]


@space.get(NestingPrefix + "/{batch_id}")
def get_nesting(request: Request, slug: c.Slug, batch_id: UUID, actor: Actor):
    with workspace(request, slug, actor, FINANCE) as scope:
        row = nesting_service.get(scope, batch_id)
        receipts = scope.list(t.nesting_receipts, t.nesting_receipts.c.batch_id == batch_id, limit=100)
        return nesting_service.view(row) | {"recorded_plates": [entry["result"] for entry in receipts]}


@space.post(NestingPrefix + "/{batch_id}/layout", status_code=202)
def adjust_nesting(
    request: Request, slug: c.Slug, batch_id: UUID, actor: Actor, key: Key, body: ec.NestingLayout
):
    return command(
        request,
        slug,
        actor,
        FINANCE,
        key,
        f"engineering.nesting.layout:{batch_id}",
        body,
        lambda scope: nesting_service.adjust(scope, batch_id, body, ec.NestingRequest),
    )


@space.post(NestingPrefix + "/{batch_id}/cancel")
def cancel_nesting(request: Request, slug: c.Slug, batch_id: UUID, actor: Actor, key: Key):
    def apply(scope):
        row = nesting_service.get(scope, batch_id)
        if row["state"] in {"queued", "running"}:
            row = scope.change(t.engineering_jobs, batch_id, state="cancelled", lease_id=None)
            scope.event("engineering.nesting.cancelled", batch_id)
        return nesting_service.view(row)

    return command(
        request, slug, actor, FINANCE, key, f"engineering.nesting.cancel:{batch_id}", {}, apply
    )


@space.post(NestingPrefix + "/{batch_id}/actual")
def record_nesting(
    request: Request, slug: c.Slug, batch_id: UUID, actor: Actor, key: Key, body: ec.NestingActual
):
    return command(
        request,
        slug,
        actor,
        FINANCE,
        key,
        f"engineering.nesting.actual:{batch_id}",
        body.model_dump(exclude={"units"} if body.units is None else set()),
        lambda scope: nesting_accounting.record(scope, nesting_service.get(scope, batch_id), body),
    )
