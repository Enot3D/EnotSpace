"""Dedicated engineering queue consumer. Only this service has the native engine installed."""

import hashlib
import json
import logging
import os
import subprocess
import sys
import time
from dataclasses import asdict
from datetime import UTC, timedelta
from decimal import Decimal
from pathlib import Path
from uuid import UUID, uuid4

import redis
import sqlalchemy as sa
from botocore.exceptions import BotoCoreError, ClientError

from enot import schema as t
from enot.core import Config, Scope, check_db_role, encode, fingerprint, now, set_tenant
from enot.files import ObjectStorage, file_key
from enot.worker import lock_studio

from .contracts import Calculation, PrinterProfile
from .nesting import NestingBudgetExceeded, NestingError
from .nesting_plan import compare as compare_nesting
from .nesting_plan import physically_slice
from .planning import arrange, compare, oriented_options
from .pricing import Usage
from .prusa import ADAPTER_VERSION, VERSION, Cancelled, PrusaSlicer, SliceError

LOGGER = logging.getLogger(__name__)
JOBS = t.engineering_jobs
LEASE_SECONDS = 240
JOB_SECONDS = 165
NEST_JOB_SECONDS = 600
MAX_ATTEMPTS = 3
CACHE_SECONDS = 7 * 86400


class JobDeadline(SliceError):
    pass


def claim(db, studio_id):
    with db.begin() as conn:
        scope = lock_studio(conn, studio_id)
        query = scope.rows(JOBS, JOBS.c.state == "running", JOBS.c.available_at > now()).limit(1)
        if conn.execute(query).first():
            return None
        row = (
            conn.execute(
                scope.rows(JOBS, JOBS.c.state.in_(["queued", "running"]), JOBS.c.available_at <= now())
                .order_by(JOBS.c.available_at, JOBS.c.id)
                .limit(1)
                .with_for_update(skip_locked=True)
            )
            .mappings()
            .one_or_none()
        )
        if row is not None:
            return scope.change(
                JOBS,
                row["id"],
                state="running",
                lease_id=uuid4(),
                attempts=row["attempts"] + 1,
                available_at=now()
                + timedelta(seconds=NEST_JOB_SECONDS + 60 if row["kind"] == "nest" else LEASE_SECONDS),
            )
        return None


def active(task, row):
    return row["state"] == "running" and row["lease_id"] == task["lease_id"]


def finalize(db, task, state, result=None, error=None):
    with db.begin() as conn:
        scope = lock_studio(conn, task["studio_id"])
        row = scope.get(JOBS, task["id"])
        if not active(task, row):
            return
        scope.change(
            JOBS,
            task["id"],
            state=state,
            lease_id=None,
            result=encode(result),
            error=error,
            available_at=now() + timedelta(seconds=10 * 2 ** min(task["attempts"], MAX_ATTEMPTS)),
        )
        if state in {"failed", "review"} and task["kind"] == "calculate":
            request = scope.get(t.requests, task["request_id"])
            later = conn.scalar(
                sa.select(sa.func.count())
                .select_from(JOBS)
                .where(
                    scope.filter(JOBS),
                    JOBS.c.request_id == request["id"],
                    JOBS.c.kind == "calculate",
                    JOBS.c.created_at > task["created_at"],
                    JOBS.c.state != "cancelled",
                )
            )
            # Leave accepted/offered and staff-reviewed requests as they are.
            if (
                not later
                and request["status"] == "received"
                and request["revision"] == task["input"]["request"]["revision"]
            ):
                scope.change(t.requests, request["id"], status="review")
        scope.event(f"engineering.{state}", task["id"], error=error)


def geometry(contents, kind, unit):
    root = str(Path(__file__).resolve().parents[2])
    entry = "import runpy, sys; sys.path.insert(0, sys.argv.pop(1)); runpy.run_module('enot.engineering.geometry', run_name='__main__')"
    process = subprocess.run(
        [sys.executable, "-I", "-c", entry, root, kind, unit],
        input=contents,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        timeout=20,
        env={"LC_ALL": "C"},
        check=False,
    )
    if process.returncode != 0:
        raise SliceError("geometry_worker_failed")
    report, separator, mesh = process.stdout.partition(b"\n")
    if not separator:
        raise SliceError("geometry_worker_failed")
    return json.loads(report), mesh


def cache_key(studio_id, sha, unit, engine, spec, process, offsets):
    key = fingerprint(
        [
            ADAPTER_VERSION,
            VERSION,
            engine.build,
            sha,
            unit,
            spec["printer"],
            spec["material"],
            process,
            offsets,
        ]
    )
    return f"enot:engineering:{studio_id}:{key}"


def cached_slice(cache, key, run):
    if cache is not None:
        try:
            entry = cache.get(key)
            if entry:
                values = json.loads(entry)
                quantities = [Decimal(values[name]) for name in ("model", "support", "other")]
                seconds = values["print_seconds"]
                if (
                    type(seconds) is int
                    and seconds > 0
                    and values["plates"] == 1
                    and all(q.is_finite() and q >= 0 for q in quantities)
                    and quantities[0] > 0
                ):
                    return Usage(seconds, 1, *quantities)
        except (redis.RedisError, KeyError, TypeError, ValueError, ArithmeticError):
            LOGGER.warning("Engineering cache read unavailable or malformed")
    result = run()
    if cache is not None:
        try:
            cache.setex(key, CACHE_SECONDS, json.dumps(encode(asdict(result))))
        except redis.RedisError:
            LOGGER.warning("Engineering cache write unavailable")
    return result


def checked_contents(storage, asset):
    body = storage.body(file_key(asset))
    try:
        contents = body.read(asset["size_bytes"] + 1)
    finally:
        body.close()
    if len(contents) != asset["size_bytes"] or hashlib.sha256(contents).hexdigest() != asset["sha256"]:
        raise NestingError("model_checksum_mismatch")
    return contents


def evaluate_nesting(db, storage, engine, cache, task, check):
    payload, studio_id = task["input"], task["studio_id"]
    sla = payload["process"].get("technology", "fdm") == "sla"
    if not sla and engine is None:
        raise NestingError("fdm_engine_unavailable")
    geometry_cache = {}
    measurements = {}

    def load(line):
        check()
        with db.begin() as conn:
            set_tenant(conn, studio_id)
            scope = Scope(conn, studio_id)
            order = scope.get(t.orders, UUID(line["order_id"]))
            asset = scope.get(t.assets, UUID(line["asset_id"]))
        if order["archived"] or order["status"] not in {"confirmed", "planned", "production", "quality"}:
            raise NestingError("nesting_order_unavailable")
        current_due = order["due_at"].astimezone(UTC).isoformat() if order["due_at"] else None
        if current_due != line["due_at"]:
            raise NestingError("nesting_order_deadline_changed")
        if (
            asset["request_id"] != order["request_id"]
            or asset["state"] != "ready"
            or asset["sha256"] != line["asset_sha256"]
        ):
            raise NestingError("nesting_model_not_ready")
        contents = checked_contents(storage, asset)
        key = asset["sha256"], asset["format"], line["unit"]
        if key not in geometry_cache:
            geometry_cache[key] = geometry(contents, asset["format"], line["unit"])
        return geometry_cache[key]

    def slice_plate(profile, printer, material, process, plate):
        check()
        layout = []
        for placement in plate:
            model_key = placement.copy.id.rsplit(":", 1)[0]
            line = by_id[model_key]
            layout.append(
                [
                    line["asset_sha256"],
                    line["format"],
                    line["unit"],
                    line["axes"],
                    placement.x,
                    placement.y,
                    placement.angle,
                ]
            )
        key = (
            "enot:nesting:"
            + str(studio_id)
            + ":"
            + fingerprint(
                [
                    "toolpaths-3mf-1",
                    ADAPTER_VERSION,
                    engine.build,
                    profile,
                    payload["material"],
                    process,
                    layout,
                ]
            )
        )
        if key not in measurements:
            measurements[key] = cached_slice(
                cache, key, lambda: physically_slice(plate, printer, material, process, engine, check)
            )
        return measurements[key]

    by_id = {line["item_id"]: line for line in payload["items"]}
    result = compare_nesting(payload, load, slice_plate, check)
    return result | {
        "slicer": None
        if sla
        else {"name": "PrusaSlicer", "version": VERSION, "binary_sha256": engine.build}
    }


def fulfill(db, storage, engine, cache, task):
    studio_id = task["studio_id"]
    nesting = task["kind"] == "nest"
    stop = time.monotonic() + (NEST_JOB_SECONDS if nesting else JOB_SECONDS)
    last_check = 0.0

    def check():
        nonlocal last_check
        current = time.monotonic()
        if current >= stop:
            if nesting:
                raise NestingBudgetExceeded
            raise JobDeadline("engineering_job_timeout")
        if nesting and current - last_check < 0.25:
            return
        last_check = current
        with db.begin() as conn:
            set_tenant(conn, studio_id)
            row = Scope(conn, studio_id).get(JOBS, task["id"])
            if not active(task, row):
                raise Cancelled("cancelled")

    def slice_plate(printer, material, process, offsets, spec, mesh):
        check()
        if engine is None:
            raise SliceError("fdm_engine_unavailable")
        key = cache_key(studio_id, asset["sha256"], report["unit"], engine, spec, process, offsets)
        return cached_slice(
            cache,
            key,
            lambda: engine.estimate(
                arrange(mesh, process, offsets),
                printer,
                material,
                process,
                check=check,
                offsets=offsets,
            ),
        )

    try:
        if task["attempts"] > MAX_ATTEMPTS:
            finalize(db, task, "failed", error="engineering_retry_limit")
            return
        if nesting:
            result = evaluate_nesting(db, storage, engine, cache, task, check)
            sla = result["technology"] == "sla"
            done = not sla and result["best_option_id"] is not None
            error = None
            if not done and result["budget_exhausted"]:
                error = "nesting_budget_exhausted"
            elif sla and result["best_option_id"]:
                error = "sla_geometry_only"
            # Finalization verifies the lease and may return a completed candidate after the deadline.
            finalize(db, task, "done" if done else "review", result, error=error)
            return
        with db.begin() as conn:
            set_tenant(conn, studio_id)
            asset = Scope(conn, studio_id).get(t.assets, task["asset_id"])
        if asset["state"] != "ready" or asset["request_id"] != task["request_id"]:
            finalize(db, task, "review", error="model_not_ready")
            return
        check()
        contents = checked_contents(storage, asset)
        calculation = Calculation.model_validate(task["input"]["calculation"])
        report, mesh = geometry(contents, asset["format"], calculation.unit)
        check()
        result = {"geometry": report, "asset_sha256": asset["sha256"]}
        if task["kind"] == "analyze":
            fits = []
            for snapshot in task["input"].get("printers", []):
                printer = PrinterProfile.model_validate(snapshot["data"])
                layouts = oriented_options(report, printer, task["input"]["request"]["quantity"])
                orientations = [
                    {
                        "axes": orientation["axes"],
                        "size_mm": orientation["size_mm"],
                        "copies_per_plate_preflight": len(offsets),
                    }
                    for orientation, offsets in layouts
                ]
                fits.append(
                    {
                        "printer": snapshot["code"],
                        "version": snapshot["version"],
                        "bed_mm": printer.bed_mm,
                        "orientations": orientations,
                        "fits": bool(orientations) if report["orientations"] else None,
                    }
                )
            finalize(db, task, "done", result | {"printer_fit": fits})
            return
        if task["input"]["multiple_models"]:
            report["issues"].append("multiple_models_in_request")
        options, recommendations, issues = compare(
            report,
            mesh,
            task["input"]["request"],
            calculation,
            task["input"]["candidates"],
            slice_plate,
        )
        for option in options:
            option["slicer"] = {
                "name": "PrusaSlicer",
                "version": VERSION,
                "binary_sha256": engine.build,
                "adapter": ADAPTER_VERSION,
            }
        check()
        finalize(
            db,
            task,
            "done" if options else "review",
            result | {"options": options, "recommendations": recommendations, "issues": issues},
        )
    except Cancelled:
        return
    except NestingError as error:
        finalize(db, task, "review", error=str(error))
    except (JobDeadline, subprocess.TimeoutExpired):
        finalize(db, task, "review", error="engineering_timeout")
    except (BotoCoreError, ClientError, OSError, SliceError):
        terminal = task["attempts"] >= MAX_ATTEMPTS
        finalize(db, task, "failed" if terminal else "queued", error="engineering_processing_error")


def run_once(db, storage, engine, cache=None):
    with db.connect() as conn:
        ids = conn.scalars(sa.select(t.studios.c.id).order_by(t.studios.c.id)).all()
    processed = 0
    for studio_id in ids:
        task = claim(db, studio_id)
        if task:
            fulfill(db, storage, engine, cache, task)
            processed += 1
    return processed


def refresh_production(db):
    from enot.production.service import automatic_proposal, prepare, settings

    with db.connect() as conn:
        ids = conn.scalars(sa.select(t.studios.c.id).order_by(t.studios.c.id)).all()
    for studio_id in ids:
        with db.begin() as conn:
            set_tenant(conn, studio_id)
            config, _ = settings(Scope(conn, studio_id))
            if config.enabled and config.mode == "assisted":
                scope = lock_studio(conn, studio_id)
                config, _ = settings(scope)
                if config.enabled and config.mode == "assisted":
                    prepare(scope)
                    automatic_proposal(scope, config)


def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    from .self_test import check_engine

    self_test = sys.argv[1:] == ["--self-test"]
    engine = None
    if self_test or os.getenv("ENOT_SLICER_MODE", "fdm") != "analysis":
        engine = PrusaSlicer(os.getenv("ENOT_PRUSA_PATH", "/usr/bin/prusa-slicer"))
        result = check_engine(engine)
        LOGGER.info(
            "Isolated PrusaSlicer %s passed self-test in %s estimated print seconds",
            VERSION,
            result.print_seconds,
        )
    if self_test:
        return
    settings = Config()
    db = settings.database()
    with db.connect() as conn:
        check_db_role(conn)
    storage = ObjectStorage(settings)
    cache = redis.Redis.from_url(settings.redis_url, socket_timeout=1, socket_connect_timeout=1)
    refresh_at = 0
    while True:
        try:
            if time.monotonic() >= refresh_at:
                refresh_at = time.monotonic() + 30
                refresh_production(db)
            worked = run_once(db, storage, engine, cache)
        except sa.exc.OperationalError:
            LOGGER.warning("Engineering database temporarily unavailable")
            worked = 0
        if not worked:
            time.sleep(2)


if __name__ == "__main__":
    main()
