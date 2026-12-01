import os
from dataclasses import dataclass
from uuid import uuid4

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from moto import mock_aws

from enot.core import Config, Identity, RateLimit
from enot.engineering.prusa import PrusaSlicer
from enot.files import ObjectStorage
from enot.main import create_app


@pytest.fixture(scope="session")
def database():
    url = os.getenv("ENOT_TEST_DATABASE_URL")
    if not url:
        pytest.skip("Set ENOT_TEST_DATABASE_URL to a migrated, disposable PostgreSQL database")
    engine = Config(database_url=url).database()
    yield engine
    engine.dispose()


@pytest.fixture
def storage():
    with mock_aws():
        result = ObjectStorage(Config())
        result.client.create_bucket(Bucket=result.bucket)
        yield result


@dataclass
class Api:
    client: TestClient
    users: dict

    def call(self, method, path, *, who=None, payload=None, key=None, status=200, **kwargs):
        headers = kwargs.pop("headers", {})
        if who:
            headers["Authorization"] = f"Bearer {who}"
        if method in {"POST", "PUT"}:
            headers["Idempotency-Key"] = key or uuid4().hex
        response = self.client.request(method, path, json=payload, headers=headers, **kwargs)
        assert response.status_code == status, (response.status_code, response.text, method, path)
        return response

    def add(self, path, payload, who, status=201, key=None):
        return self.call("POST", path, who=who, payload=payload, status=status, key=key).json()

    def studio(self, slug, owner):
        self.add("/v1/studios", {"slug": slug, "name": "Synthetic studio"}, owner)
        space = f"/v1/studios/{slug}"
        self.call(
            "PUT",
            f"{space}/storefront",
            who=owner,
            payload={
                "revision": 0,
                "name": "Synthetic studio",
                "description": "",
                "public": True,
            },
        )
        return space, f"/v1/public/{slug}"

    def user(self, label, *, staff=False):
        uid = f"{label}-{uuid4().hex[:12]}"
        self.users[uid] = Identity(uid, verified_email=staff, anonymous=not staff)
        return uid


@pytest.fixture
def api(database, storage):
    users = {}

    def verify(token):
        if token not in users:
            raise HTTPException(401, {"code": "invalid_token"})
        return users[token]

    redis_url = os.getenv("ENOT_TEST_REDIS_URL")
    limiter = RateLimit(redis_url) if redis_url else lambda *_args: None
    config = Config(max_upload_bytes=4096, file_link_secret="local-test-only-file-key-for-pytest")
    app = create_app(config, db=database, verifier=verify, limiter=limiter, storage=storage)
    with TestClient(app, client=(f"{uuid4().hex[:8]}.example.test", 50000)) as client:
        yield Api(client, users)


@pytest.fixture(scope="module")
def engine():
    binary = os.getenv("ENOT_TEST_PRUSA_PATH")
    if not binary:
        pytest.skip("Set ENOT_TEST_PRUSA_PATH to PrusaSlicer 2.9.2")
    library = os.getenv("ENOT_TEST_PRUSA_LIBS")
    return PrusaSlicer(binary, libraries=(library,) if library else ())
