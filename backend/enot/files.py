import asyncio
import hashlib
import hmac
import re
from datetime import timedelta
from pathlib import PurePath
from typing import Annotated
from urllib.parse import quote
from uuid import UUID

import boto3
import sqlalchemy as sa
from botocore.config import Config as S3Config
from botocore.exceptions import BotoCoreError, ClientError
from fastapi import APIRouter, Header, Query, Request
from fastapi.responses import StreamingResponse
from starlette.concurrency import run_in_threadpool

from . import contracts as c
from . import schema as t
from .core import (
    MANAGEMENT,
    PRODUCTION,
    Actor,
    Key,
    customer_resource,
    fail,
    now,
    peer,
    require_revision,
    workspace,
)

router = APIRouter(tags=["Files"])
PUBLIC_AND_STAFF = PRODUCTION | {"customer"}
EXTENSIONS = {
    "stl": "stl",
    "obj": "obj",
    "3mf": "3mf",
    "png": "png",
    "jpg": "jpg",
    "jpeg": "jpg",
    "pdf": "pdf",
}
FILE_RE = re.compile(r"^[^/\\\x00-\x1f\x7f]{1,180}$")
LINK_TTL = 60


class ObjectStorage:
    def __init__(self, config):
        self.bucket = config.s3_bucket
        self.client = boto3.client(
            "s3",
            endpoint_url=config.s3_endpoint,
            region_name=config.s3_region,
            config=S3Config(
                signature_version="s3v4",
                s3={"addressing_style": "path"},
                connect_timeout=3,
                read_timeout=10,
                retries={"total_max_attempts": 2},
                request_checksum_calculation="when_required",
                response_checksum_validation="when_required",
            ),
        )

    def put(self, key, contents):
        self.client.put_object(
            Bucket=self.bucket, Key=key, Body=contents, ContentType="application/octet-stream"
        )

    def body(self, key):
        return self.client.get_object(Bucket=self.bucket, Key=key)["Body"]

    def delete(self, key):
        self.client.delete_object(Bucket=self.bucket, Key=key)


def file_key(asset, quarantine=False):
    prefix = "quarantine" if quarantine else "ready"
    return f"{prefix}/{asset['studio_id']}/{asset['id']}"


def storage_info(scope):
    subscription = scope.one(t.subscriptions)
    quota = scope.conn.scalar(
        sa.select(t.plans.c.storage_bytes).where(
            t.plans.c.code == subscription["plan_code"],
        )
    )
    used = scope.conn.scalar(
        sa.select(sa.func.coalesce(sa.func.sum(t.assets.c.size_bytes), 0)).where(
            scope.filter(t.assets),
            t.assets.c.state != "rejected",
        )
    )
    return subscription, int(quota), int(used)


def asset_access(scope, asset_id):
    row = scope.get(t.assets, asset_id)
    if row["request_id"] is None:
        if row["uploaded_by"] != scope.uid:
            fail(404, "resource_not_found")
    else:
        customer_resource(scope, t.requests, row["request_id"])
        if scope.role == "operator" and not scope.one(
            t.orders, t.orders.c.request_id == row["request_id"]
        ):
            fail(404, "resource_not_found")
    return row


def upload(request, slug, actor, key, filename, format_name, contents):
    digest = hashlib.sha256(contents).hexdigest()
    with workspace(request, slug, actor, PUBLIC_AND_STAFF, write=True, public_customer=True) as scope:

        def allocate():
            if scope.role == "customer" and not scope.one(t.settings, t.settings.c.public.is_(True)):
                fail(404, "storefront_closed")
            subscription, quota, used = storage_info(scope)
            if subscription["status"] not in {"trial", "active"} or (
                subscription["ends_at"] and subscription["ends_at"] <= now()
            ):
                fail(403, "subscription_inactive")
            if used + len(contents) > quota:
                fail(413, "storage_quota_exceeded")
            asset = scope.add(
                t.assets,
                filename=filename,
                format=format_name,
                uploaded_by=scope.uid,
                size_bytes=len(contents),
                sha256=digest,
            )
            scope.add(
                t.queue,
                asset_id=asset["id"],
                kind="expire_upload",
                available_at=now() + timedelta(minutes=5),
            )
            scope.event("asset.allocate", asset["id"], size_bytes=len(contents), format=format_name)
            return {"id": asset["id"]}

        recorded = scope.command(key, "asset.upload", [filename, len(contents), digest], allocate)
        asset = scope.get(t.assets, UUID(recorded["id"]))

    with workspace(request, slug, actor, PUBLIC_AND_STAFF, write=True, public_customer=True) as scope:
        current = scope.get(t.assets, asset["id"])
        if current["state"] != "uploading":
            return current
        try:
            request.app.state.storage.put(file_key(current, quarantine=True), contents)
        except (BotoCoreError, ClientError):
            fail(503, "storage_unavailable")
        result = scope.change(t.assets, asset["id"], state="pending")
        scope.add(t.queue, asset_id=asset["id"], kind="validate")
        expiry = scope.one(t.queue, t.queue.c.asset_id == asset["id"], t.queue.c.kind == "expire_upload")
        scope.change(t.queue, expiry["id"], state="done", lease_id=None)
        scope.event("asset.uploaded", asset["id"])
        return result


@router.post(
    "/v1/public/{slug}/files",
    response_model=c.FileInfo,
    status_code=202,
    tags=["Order"],
    openapi_extra={
        "requestBody": {
            "required": True,
            "content": {
                "application/octet-stream": {"schema": {"type": "string", "format": "binary"}},
            },
        }
    },
)
@router.post(
    "/v1/studios/{slug}/files",
    response_model=c.FileInfo,
    status_code=202,
    tags=["Space"],
    openapi_extra={
        "requestBody": {
            "required": True,
            "content": {
                "application/octet-stream": {"schema": {"type": "string", "format": "binary"}},
            },
        }
    },
)
async def upload_file(
    request: Request,
    slug: c.Slug,
    actor: Actor,
    key: Key,
    filename: Annotated[str, Query(min_length=1, max_length=180)],
    content_type: Annotated[str | None, Header(alias="Content-Type")] = None,
):
    if content_type != "application/octet-stream":
        fail(415, "invalid_content_type")
    if not FILE_RE.fullmatch(filename):
        fail(422, "invalid_filename")
    format_name = EXTENSIONS.get(PurePath(filename).suffix.lstrip(".").lower())
    if not format_name:
        fail(415, "unsupported_format")
    limit = request.app.state.config.max_upload_bytes
    declared = request.headers.get("content-length")
    if declared is not None:
        if not declared.isascii() or not declared.isdigit() or len(declared) > 12:
            fail(400, "invalid_content_length")
        if int(declared) > limit:
            fail(413, "file_too_large")
    await run_in_threadpool(request.app.state.limit, "upload_ip", peer(request), 40)
    await run_in_threadpool(request.app.state.limit, "upload_actor", actor.uid, 12)
    # Authorize the target before accepting a potentially large request body.
    await run_in_threadpool(authorize_upload, request, slug, actor)
    async with request.app.state.upload_slots:
        contents = bytearray()
        try:
            async with asyncio.timeout(30):
                async for chunk in request.stream():
                    if len(contents) + len(chunk) > limit:
                        fail(413, "file_too_large")
                    contents.extend(chunk)
        except TimeoutError:
            fail(408, "upload_timeout")
        if not contents:
            fail(422, "empty_file")
        return await run_in_threadpool(
            upload, request, slug, actor, key, filename, format_name, bytes(contents)
        )


def authorize_upload(request, slug, actor):
    with workspace(request, slug, actor, PUBLIC_AND_STAFF, public_customer=True) as scope:
        if scope.role == "customer" and not scope.one(t.settings, t.settings.c.public.is_(True)):
            fail(404, "storefront_closed")


@router.get("/v1/studios/{slug}/requests/{request_id}/files", response_model=list[c.FileInfo])
@router.get("/v1/public/{slug}/requests/{request_id}/files", response_model=list[c.FileInfo])
def list_files(request: Request, slug: c.Slug, request_id: UUID, actor: Actor):
    with workspace(request, slug, actor, PUBLIC_AND_STAFF, public_customer=True) as scope:
        customer_resource(scope, t.requests, request_id)
        if scope.role == "operator" and not scope.one(t.orders, t.orders.c.request_id == request_id):
            fail(404, "resource_not_found")
        return scope.list(t.assets, t.assets.c.request_id == request_id, limit=30)


@router.get("/v1/studios/{slug}/files/{asset_id}", response_model=c.FileInfo)
@router.get("/v1/public/{slug}/files/{asset_id}", response_model=c.FileInfo)
def get_file(request: Request, slug: c.Slug, asset_id: UUID, actor: Actor):
    with workspace(request, slug, actor, PUBLIC_AND_STAFF, public_customer=True) as scope:
        return asset_access(scope, asset_id)


def signature(config, studio_id, asset_id, uid, expiry):
    secret = config.file_link_secret.get_secret_value().encode()
    if len(secret) < 32:
        fail(503, "file_signing_unavailable")
    message = f"enot:download:v1:{studio_id}:{asset_id}:{expiry}:{uid}".encode()
    return hmac.digest(secret, message, "sha256").hex()


@router.post("/v1/studios/{slug}/files/{asset_id}/download-link", response_model=c.DownloadLink)
@router.post("/v1/public/{slug}/files/{asset_id}/download-link", response_model=c.DownloadLink)
def make_download_link(request: Request, slug: c.Slug, asset_id: UUID, actor: Actor):
    with workspace(request, slug, actor, PUBLIC_AND_STAFF, write=True, public_customer=True) as scope:
        row = asset_access(scope, asset_id)
        if row["state"] != "ready":
            fail(409, "file_not_ready")
        expiry = int(now().timestamp()) + LINK_TTL
        token = signature(request.app.state.config, scope.studio_id, asset_id, actor.uid, expiry)
        scope.event("asset.link", asset_id)
        root = request.scope.get("root_path", "").rstrip("/")
        return {
            "url": f"{root}/v1/studios/{slug}/files/{asset_id}/download?expires={expiry}&token={token}",
            "expires_in": LINK_TTL,
        }


@router.get(
    "/v1/studios/{slug}/files/{asset_id}/download",
    response_class=StreamingResponse,
    responses={
        200: {
            "content": {
                "application/octet-stream": {
                    "schema": {
                        "type": "string",
                        "format": "binary",
                    }
                }
            }
        }
    },
)
def download_file(
    request: Request,
    slug: c.Slug,
    asset_id: UUID,
    actor: Actor,
    expires: Annotated[int, Query(ge=0, le=2**34)],
    token: Annotated[str, Query(pattern=r"^[a-f0-9]{64}$")],
):
    with workspace(request, slug, actor, PUBLIC_AND_STAFF, write=True, public_customer=True) as scope:
        row = asset_access(scope, asset_id)
        expected = signature(request.app.state.config, scope.studio_id, asset_id, actor.uid, expires)
        if expires <= int(now().timestamp()) or not hmac.compare_digest(expected, token):
            fail(403, "invalid_download_link")
        if row["state"] != "ready":
            fail(409, "file_not_ready")
        scope.event("asset.download", asset_id)
    try:
        body = request.app.state.storage.body(file_key(row))
    except (BotoCoreError, ClientError):
        fail(503, "storage_unavailable")

    def stream():
        try:
            yield from body.iter_chunks(chunk_size=65536)
        finally:
            body.close()

    return StreamingResponse(
        stream(),
        media_type="application/octet-stream",
        headers={
            "Content-Disposition": f"attachment; filename*=UTF-8''{quote(row['filename'], safe='')}",
            "Content-Length": str(row["size_bytes"]),
            "Referrer-Policy": "no-referrer",
        },
    )


@router.post("/v1/studios/{slug}/requests/{request_id}/files/attach", response_model=list[c.FileInfo])
@router.post("/v1/public/{slug}/requests/{request_id}/files/attach", response_model=list[c.FileInfo])
def attach_files(
    request: Request, slug: c.Slug, request_id: UUID, actor: Actor, key: Key, body: c.AttachFiles
):
    with workspace(
        request, slug, actor, MANAGEMENT | {"customer"}, write=True, public_customer=True
    ) as scope:

        def apply():
            current = customer_resource(scope, t.requests, request_id)
            require_revision(current, body.revision)
            if current["status"] not in {"draft", "received", "review"}:
                fail(409, "request_closed")
            existing = scope.list(t.assets, t.assets.c.request_id == request_id, limit=30)
            old = next((row for row in existing if row["id"] == body.replace_id), None)
            if body.replace_id and (not old or old["state"] != "rejected" or len(body.asset_ids) != 1):
                fail(422, "invalid_attachment_replacement")
            if len(set(body.asset_ids)) != len(body.asset_ids) or len(existing) + len(
                body.asset_ids
            ) - bool(old) > (30 if current["positions"] else 10):
                fail(422, "attachment_limit")
            rows = [
                scope.get(
                    t.assets,
                    asset_id,
                    t.assets.c.request_id.is_(None),
                    t.assets.c.uploaded_by == scope.uid,
                )
                for asset_id in body.asset_ids
            ]
            if any(row["state"] not in {"pending", "ready"} for row in rows):
                fail(409, "attachment_unavailable")
            positions = current["positions"]
            if old:
                if old["format"] in {"stl", "obj", "3mf"} and rows[0]["format"] not in {
                    "stl",
                    "obj",
                    "3mf",
                }:
                    fail(422, "invalid_attachment_replacement")
                if old["format"] not in {"stl", "obj", "3mf"} and rows[0]["format"] in {
                    "stl",
                    "obj",
                    "3mf",
                }:
                    fail(422, "invalid_attachment_replacement")
                for position in positions:
                    if (
                        position["asset_ids"]
                        and position["asset_ids"][0] == str(old["id"])
                        and (position["name"] == old["filename"][:160])
                    ):
                        position["name"] = rows[0]["filename"][:160]
                    position["asset_ids"] = [
                        str(rows[0]["id"]) if asset_id == str(old["id"]) else asset_id
                        for asset_id in position["asset_ids"]
                    ]
                scope.change(t.assets, old["id"], request_id=None)
            scope.change(t.requests, request_id, positions=positions)
            result = [scope.change(t.assets, row["id"], request_id=request_id) for row in rows]
            scope.event("asset.attach", request_id, asset_ids=body.asset_ids)
            return result

        return scope.command(key, f"asset.attach:{request_id}", body, apply)
