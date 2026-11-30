import hashlib
import logging
import subprocess
import sys
import time
from datetime import timedelta
from uuid import uuid4

import sqlalchemy as sa
from botocore.exceptions import BotoCoreError, ClientError

from . import schema as t
from .core import Config, Scope, check_db_role, lock_studio_key, now, set_tenant
from .files import ObjectStorage, file_key

LOGGER = logging.getLogger(__name__)
MAX_ATTEMPTS = 4
LEASE_SECONDS = 120


def claim(db, studio_id):
    with db.begin() as conn:
        set_tenant(conn, studio_id)
        scope = Scope(conn, studio_id, "worker")
        row = (
            conn.execute(
                scope.rows(
                    t.queue,
                    t.queue.c.state.in_(["queued", "running"]),
                    t.queue.c.available_at <= now(),
                )
                .order_by(t.queue.c.available_at, t.queue.c.id)
                .limit(1)
                .with_for_update(
                    skip_locked=True,
                )
            )
            .mappings()
            .one_or_none()
        )
        if row is None:
            return None
        return scope.change(
            t.queue,
            row["id"],
            state="running",
            lease_id=uuid4(),
            available_at=now() + timedelta(seconds=LEASE_SECONDS),
            attempts=row["attempts"] + 1,
        )


def inspect_asset(storage, validator, asset):
    body = storage.body(file_key(asset, quarantine=True))
    try:
        contents = body.read(asset["size_bytes"] + 1)
    finally:
        body.close()
    if len(contents) != asset["size_bytes"] or hashlib.sha256(contents).hexdigest() != asset["sha256"]:
        return "checksum_mismatch", None
    result = subprocess.run(
        [sys.executable, "-I", str(validator), asset["format"]],
        input=contents,
        env={"LC_ALL": "C"},
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        timeout=12,
        check=False,
    )
    if result.returncode == 2:
        return "invalid_format", None
    if result.returncode != 0:
        raise RuntimeError("file validator process failed")
    return None, contents


def enqueue_cleanup(scope, asset_id, delay=0):
    if not scope.one(t.queue, t.queue.c.asset_id == asset_id, t.queue.c.kind == "cleanup"):
        scope.add(
            t.queue, asset_id=asset_id, kind="cleanup", available_at=now() + timedelta(seconds=delay)
        )


def fulfill(db, storage, validator, task):
    with db.begin() as conn:
        set_tenant(conn, task["studio_id"])
        read_scope = Scope(conn, task["studio_id"], "worker")
        asset = read_scope.get(t.assets, task["asset_id"])

    issue, contents = None, None
    try:
        if task["attempts"] > MAX_ATTEMPTS:
            raise RuntimeError("task exceeded its lease retry budget")
        if task["kind"] == "validate" and asset["state"] == "pending":
            issue, contents = inspect_asset(storage, validator, asset)
        if task["kind"] == "cleanup":
            storage.delete(file_key(asset, quarantine=True))
            if asset["state"] == "rejected":
                storage.delete(file_key(asset))
    except (BotoCoreError, ClientError, RuntimeError, subprocess.SubprocessError, OSError):
        LOGGER.warning("File job retryable error kind=%s attempt=%s", task["kind"], task["attempts"])
        defer(db, task)
        return

    with db.begin() as conn:
        scope = lock_studio(conn, task["studio_id"])
        if not active_lease(scope, task):
            return
        current = scope.get(t.assets, asset["id"])
        if task["kind"] in {"expire_upload", "expire_unattached"}:
            expected = "uploading" if task["kind"] == "expire_upload" else "ready"
            if current["state"] == expected and current["request_id"] is None:
                scope.change(t.assets, asset["id"], state="rejected")
                # Allow an interrupted PUT to reach a terminal state before removing its object.
                if expected == "uploading":
                    enqueue_cleanup(scope, asset["id"], delay=600)
                elif not requeue_cleanup(scope, asset["id"]):
                    enqueue_cleanup(scope, asset["id"])
                scope.event("asset.expired", asset["id"], state=expected)
        if task["kind"] == "validate" and current["state"] == "pending":
            if contents is not None:
                # This write is bounded by the S3 client timeouts. Holding the studio lock protects
                # the ready object from stale leases and coordinates with requests attaching it.
                try:
                    storage.put(file_key(asset), contents)
                except (BotoCoreError, ClientError):
                    defer_locked(scope, task)
                    return
                scope.change(t.assets, asset["id"], state="ready")
                scope.add(
                    t.queue,
                    asset_id=asset["id"],
                    kind="expire_unattached",
                    available_at=now() + timedelta(days=1),
                )
                scope.event("asset.ready", asset["id"])
            else:
                scope.change(t.assets, asset["id"], state="rejected")
                scope.event("asset.rejected", asset["id"], reason=issue)
            enqueue_cleanup(scope, asset["id"])
        scope.change(t.queue, task["id"], state="done", lease_id=None, last_error=issue)


def requeue_cleanup(scope, asset_id):
    row = scope.one(t.queue, t.queue.c.asset_id == asset_id, t.queue.c.kind == "cleanup")
    if row:
        scope.change(t.queue, row["id"], state="queued", available_at=now(), attempts=0, lease_id=None)
    return row


def lock_studio(conn, studio_id):
    lock_studio_key(conn, studio_id)
    set_tenant(conn, studio_id)
    return Scope(conn, studio_id, "worker")


def active_lease(scope, task):
    row = (
        scope.conn.execute(scope.rows(t.queue, t.queue.c.id == task["id"]).with_for_update())
        .mappings()
        .one()
    )
    return row["state"] == "running" and row["lease_id"] == task["lease_id"]


def defer(db, task):
    with db.begin() as conn:
        scope = lock_studio(conn, task["studio_id"])
        if active_lease(scope, task):
            defer_locked(scope, task)


def defer_locked(scope, task):
    terminal = task["attempts"] >= MAX_ATTEMPTS
    if terminal and task["kind"] == "validate":
        asset = scope.get(t.assets, task["asset_id"])
        if asset["state"] == "pending":
            scope.change(t.assets, asset["id"], state="rejected")
            scope.event("asset.rejected", asset["id"], reason="validation_failed")
            enqueue_cleanup(scope, asset["id"])
    scope.change(
        t.queue,
        task["id"],
        state="failed" if terminal else "queued",
        lease_id=None,
        available_at=now() + timedelta(seconds=10 * 2 ** min(task["attempts"], MAX_ATTEMPTS)),
        last_error="processing_error",
    )


def run_once(db, storage, validator):
    with db.connect() as conn:
        studio_ids = conn.scalars(sa.select(t.studios.c.id).order_by(t.studios.c.id)).all()
    processed = 0
    for studio_id in studio_ids:
        task = claim(db, studio_id)
        if task:
            fulfill(db, storage, validator, task)
            processed += 1
    return processed


def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    config = Config()
    db = config.database()
    with db.connect() as conn:
        check_db_role(conn)
    storage = ObjectStorage(config)
    while True:
        try:
            worked = run_once(db, storage, config.file_validator)
        except sa.exc.OperationalError:
            LOGGER.warning("Database temporarily unavailable for worker")
            worked = 0
        if not worked:
            time.sleep(2)


if __name__ == "__main__":
    main()
