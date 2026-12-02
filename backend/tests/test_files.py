import io
import zipfile
from datetime import timedelta
from urllib.parse import parse_qs, urlencode, urlsplit
from uuid import UUID, uuid4

import pytest
import sqlalchemy as sa
from test_workflow import BRIEF, quote_payload

from enot import schema as t
from enot.core import now, set_tenant
from enot.files import file_key
from enot.validate_asset import jpg, model_archive, obj, pdf, stl
from enot.worker import inspect_asset, run_once

OBJ = b"v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n"
STL = b"""solid triangle
facet normal 0 0 1
 outer loop
  vertex 0 0 0
  vertex 1 0 0
  vertex 0 1 0
 endloop
endfacet
endsolid triangle
"""


def archive(extra=None):
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, "w", compression=zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", "<Types/>")
        z.writestr("_rels/.rels", "<Relationships/>")
        z.writestr(
            "3D/3dmodel.model",
            '<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"/>',
        )
        if extra:
            z.writestr(*extra)
    return stream.getvalue()


@pytest.mark.parametrize(
    ("validator", "payload", "expected"),
    [
        (stl, STL, True),
        (obj, OBJ, True),
        (obj, OBJ.replace(b"1 2 3", b"1 2 4"), False),
        (model_archive, archive(), True),
        (model_archive, archive(("../outside", b"x")), False),
        (model_archive, archive(("a.xml", b'<!DOCTYPE foo [<!ENTITY e "expanded">]><x>&e;</x>')), False),
        (jpg, b"\xff\xd8\xff\xd9", False),
        (pdf, b"hello.pdf", False),
    ],
)
def test_format_validators(validator, payload, expected):
    assert validator(payload) is expected


def upload(api, public, who, data, filename="part.obj", status=202, key=None):
    return api.call(
        "POST",
        f"{public}/files",
        who=who,
        headers={"Content-Type": "application/octet-stream"},
        params={"filename": filename},
        key=key,
        status=status,
        content=data,
    ).json()


def run_worker(api, database, storage):
    for _ in range(20):
        if not run_once(database, storage, api.client.app.state.config.file_validator):
            break


def test_quarantine_link_scope_retry_and_replacement(api, database, storage, monkeypatch):
    owner, buyer, outsider = api.user("owner", staff=True), api.user("buyer"), api.user("outsider")
    a, ap = api.studio(f"file-{uuid4().hex[:10]}", owner)
    other_owner = api.user("owner-b", staff=True)
    b, bp = api.studio(f"other-{uuid4().hex[:10]}", other_owner)
    upload(api, ap, buyer, OBJ, filename="script.html", status=415)
    upload(api, ap, buyer, OBJ * 200, status=413)
    invalid = upload(api, ap, buyer, b"bad geometry")
    asset_id = invalid["id"]
    input_request = BRIEF | {"kind": "model", "asset_ids": [asset_id]}
    api.add(f"{ap}/requests", input_request, outsider, 404)
    api.add(f"{bp}/requests", input_request, buyer, 404)
    submitted = api.add(f"{ap}/requests", input_request, buyer)
    quote_url = f"{a}/requests/{submitted['id']}/quotes"
    api.add(quote_url, quote_payload(0), owner, 409)
    run_worker(api, database, storage)
    assert api.call("GET", f"{ap}/files/{asset_id}", who=buyer).json()["state"] == "rejected"
    api.add(quote_url, quote_payload(0), owner, 409)
    good = upload(api, ap, buyer, OBJ, key="upload-stable")
    assert upload(api, ap, buyer, OBJ, key="upload-stable")["id"] == good["id"]
    api.add(
        f"{ap}/requests/{submitted['id']}/files/attach",
        {"revision": 0, "asset_ids": [good["id"]]},
        buyer,
        200,
    )
    run_worker(api, database, storage)
    api.add(quote_url, quote_payload(1), owner)
    list_path = f"{ap}/requests/{submitted['id']}/files"
    assert {row["state"] for row in api.call("GET", list_path, who=buyer).json()} == {
        "ready",
        "rejected",
    }
    assert api.call("GET", f"{ap}/files/{good['id']}", who=buyer).json()["state"] == "ready"
    api.call("GET", f"{b}/files/{good['id']}", who=other_owner, status=404)
    link_path = f"{ap}/files/{good['id']}/download-link"
    link = api.add(link_path, None, buyer, 200)
    assert link["expires_in"] == 60
    downloaded = api.call("GET", link["url"], who=buyer)
    assert downloaded.content == OBJ
    assert downloaded.headers["Content-Disposition"].startswith("attachment")
    assert "no-store" in downloaded.headers["Cache-Control"]
    api.call("GET", link["url"], who=owner, status=403)
    api.call("GET", link["url"], who=outsider, status=404)
    api.call("GET", link["url"], status=401)
    parts = urlsplit(link["url"])
    query = parse_qs(parts.query)
    query["expires"] = ["1"]
    api.call("GET", f"{parts.path}?{urlencode(query, doseq=True)}", who=buyer, status=403)
    later = now() + timedelta(seconds=61)
    monkeypatch.setattr("enot.files.now", lambda: later)
    api.call("GET", link["url"], who=buyer, status=403)


def test_upload_quota_and_bounded_worker_retries(api, database, storage, monkeypatch):
    owner = api.user("owner", staff=True)
    space, public = api.studio(f"quota-{uuid4().hex[:10]}", owner)
    asset = upload(api, space, owner, OBJ)
    me = api.call("GET", f"{space}/me", who=owner).json()
    studio_id = UUID(me["id"])
    with database.begin() as conn:
        set_tenant(conn, studio_id)
        conn.execute(
            t.assets.insert().values(
                studio_id=studio_id,
                uploaded_by=owner,
                filename="existing.obj",
                format="obj",
                size_bytes=536870910,
                sha256="0" * 64,
                state="ready",
            )
        )
    upload(api, public, owner, OBJ, status=413)

    from botocore.exceptions import EndpointConnectionError

    def offline(_key):
        raise EndpointConnectionError(endpoint_url="http://127.0.0.1:1")

    with monkeypatch.context() as patch:
        patch.setattr(storage, "body", offline)
        for i in range(4):
            run_once(database, storage, api.client.app.state.config.file_validator)
            with database.begin() as conn:
                set_tenant(conn, studio_id)
                state, attempts = conn.execute(
                    sa.select(t.queue.c.state, t.queue.c.attempts).where(
                        t.queue.c.asset_id == UUID(asset["id"]),
                        t.queue.c.kind == "validate",
                    )
                ).one()
                assert attempts == i + 1
                assert state == ("queued" if i < 3 else "failed")
                if i < 3:
                    conn.execute(
                        t.queue.update()
                        .where(t.queue.c.kind == "validate")
                        .values(
                            available_at=now() - timedelta(seconds=1),
                        )
                    )
    run_worker(api, database, storage)
    assert api.call("GET", f"{space}/files/{asset['id']}", who=owner).json()["state"] == "rejected"
    assert storage.client.list_objects_v2(Bucket=storage.bucket, Prefix="quarantine/")["KeyCount"] == 0


def test_isolated_validator_accepts_bounded_3mf(storage, api):
    import hashlib

    data = archive()
    asset = {
        "studio_id": uuid4(),
        "id": uuid4(),
        "size_bytes": len(data),
        "sha256": hashlib.sha256(data).hexdigest(),
        "format": "3mf",
    }
    storage.put(file_key(asset, quarantine=True), data)
    assert inspect_asset(storage, api.client.app.state.config.file_validator, asset) == (None, data)


def test_replacing_first_rejected_attachment_updates_position_title(api, database, storage):
    owner, buyer = api.user("title-owner", staff=True), api.user("title-buyer")
    _, public = api.studio(f"title-{uuid4().hex[:10]}", owner)
    invalid = upload(api, public, buyer, b"bad geometry", filename="broken.obj")
    payload = BRIEF | {"kind": "model", "asset_ids": [invalid["id"]]}
    draft = api.add(f"{public}/requests?draft=true", payload, buyer)
    run_worker(api, database, storage)
    assert api.call("GET", f"{public}/files/{invalid['id']}", who=buyer).json()["state"] == "rejected"

    good = upload(api, public, buyer, OBJ, filename="corrected.obj")
    request_path = f"{public}/requests/{draft['id']}"
    api.add(
        request_path + "/files/attach",
        {"revision": draft["revision"], "asset_ids": [good["id"]], "replace_id": invalid["id"]},
        buyer,
        200,
    )
    row = api.call("GET", request_path, who=buyer).json()
    assert row["name"] == row["positions"][0]["name"] == "corrected.obj"
    assert row["positions"][0]["asset_ids"] == [good["id"]]
