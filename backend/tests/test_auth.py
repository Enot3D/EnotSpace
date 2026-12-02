import json
import os
import time
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from firebase_admin import auth, credentials

from enot import core
from enot.core import Config, FirebaseAccountLookupVerifier, FirebaseVerifier, RateLimit
from enot.main import create_app


def test_openapi_has_bearer_roles_and_money_contract():
    spec = create_app().openapi()
    assert spec["components"]["securitySchemes"]["HTTPBearer"]["scheme"] == "bearer"
    route = spec["paths"]["/v1/studios/{slug}/orders/{order_id}/payments"]["post"]
    assert route["security"] == [{"HTTPBearer": []}]
    assert "Idempotency-Key" in {parameter["name"] for parameter in route["parameters"]}
    upload = spec["paths"]["/v1/public/{slug}/files"]["post"]
    assert "application/octet-stream" in upload["requestBody"]["content"]


def test_firebase_reports_invalid_service_account_without_raising(monkeypatch):
    monkeypatch.setenv("ENOT_FIREBASE_SERVICE_ACCOUNT_JSON", "malformed")
    verifier = FirebaseVerifier("enot-space-staging")
    assert verifier.credential_status == "invalid_credentials"
    with pytest.raises(HTTPException) as caught:
        verifier("token")
    assert caught.value.status_code == 503


def test_firebase_accepts_json_wrapped_by_environment_editor(monkeypatch):
    service_account = {"project_id": "enot-space-staging", "type": "service_account"}
    monkeypatch.setenv("ENOT_FIREBASE_SERVICE_ACCOUNT_JSON", json.dumps(json.dumps(service_account)))
    monkeypatch.setattr(credentials, "Certificate", lambda info: SimpleNamespace(**info))
    verifier = FirebaseVerifier("enot-space-staging")
    assert verifier.credential_status == "configured"
    assert FirebaseVerifier("different").credential_status == "project_mismatch"


@pytest.mark.parametrize(
    ("status", "body", "expected"),
    [
        (200, {"users": [{"localId": "user", "emailVerified": True}]}, 200),
        (200, {"users": [{"localId": "user", "validSince": "121"}]}, 401),
        (200, {"users": [{"localId": "user", "disabled": True}]}, 401),
        (200, {"users": [{"localId": "different"}]}, 401),
        (400, {"error": {"message": "TOKEN_EXPIRED"}}, 401),
        (503, {}, 503),
    ],
)
def test_firebase_account_lookup_enforces_current_account_status(monkeypatch, status, body, expected):
    claims = {
        "sub": "user",
        "auth_time": 120,
        "iat": 120,
        "email_verified": True,
        "firebase": {"sign_in_provider": "password"},
    }
    monkeypatch.setattr(core, "verify_firebase_token", lambda *_a, **_kw: claims)

    def post(url, **kwargs):
        assert url == FirebaseAccountLookupVerifier.LOOKUP_URL
        assert kwargs["json"] == {"idToken": "signed"}
        assert not kwargs["allow_redirects"]
        return SimpleNamespace(status_code=status, json=lambda: body)

    monkeypatch.setattr(core.requests, "post", post)
    verify = FirebaseAccountLookupVerifier("enot-space-staging", "public-web-key")
    if expected == 200:
        assert verify("signed").verified_email
    else:
        with pytest.raises(HTTPException) as caught:
            verify("signed")
        assert caught.value.status_code == expected


def test_redis_limit():
    url = os.getenv("ENOT_TEST_REDIS_URL")
    if not url:
        pytest.skip("ENOT_TEST_REDIS_URL is not set")
    limit = RateLimit(url)
    key = uuid4().hex
    limit("test", key, 2)
    limit("test", key, 2)
    with pytest.raises(HTTPException) as caught:
        limit("test", key, 2)
    assert caught.value.status_code == 429 and caught.value.headers["Retry-After"] == "60"


def test_firebase_emulator_id_token_and_disabled_user(database, storage, monkeypatch):
    host = os.getenv("ENOT_TEST_FIREBASE_HOST")
    if not host:
        pytest.skip("ENOT_TEST_FIREBASE_HOST is not set")
    monkeypatch.setenv("FIREBASE_AUTH_EMULATOR_HOST", host)
    project = "demo-enot"
    prefix = f"http://{host}/identitytoolkit.googleapis.com/v1/accounts:"
    email = f"owner-{uuid4().hex[:12]}@example.test"
    raw = {"email": email, "password": uuid4().hex, "returnSecureToken": True}
    with httpx.Client(timeout=2, trust_env=False) as emulator:
        for retry in range(30):
            try:
                result = emulator.post(f"{prefix}signUp?key=emulator-test-key", json=raw)
                result.raise_for_status()
                break
            except httpx.TransportError:
                if retry == 29:
                    raise
                time.sleep(0.5)
        record = result.json()
        verifier = FirebaseVerifier(project)
        identity = verifier(record["idToken"])
        assert identity.uid == record["localId"] and not identity.verified_email
        auth.update_user(identity.uid, email_verified=True, app=verifier.app)
        login = emulator.post(f"{prefix}signInWithPassword?key=emulator-test-key", json=raw)
        login.raise_for_status()
    auth_header = {"Authorization": f"Bearer {login.json()['idToken']}", "Idempotency-Key": uuid4().hex}
    config = Config(firebase_project_id=project, allow_firebase_emulator=True)
    app = create_app(config, db=database, storage=storage, limiter=lambda *_args: None)
    with TestClient(app) as client:
        slug = f"firebase-{uuid4().hex[:8]}"
        assert (
            client.post(
                "/v1/studios", headers=auth_header, json={"slug": slug, "name": "Auth QA"}
            ).status_code
            == 201
        )
        auth.update_user(identity.uid, disabled=True, app=verifier.app)
        assert client.get(f"/v1/studios/{slug}/me", headers=auth_header).status_code == 401
    prod = create_app(
        Config(firebase_project_id=project, allow_firebase_emulator=False), db=database, storage=storage
    )
    with pytest.raises(RuntimeError, match="explicit local configuration"), TestClient(prod):
        pass
