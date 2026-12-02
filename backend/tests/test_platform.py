import base64
import json
from urllib.parse import urlsplit
from uuid import uuid4

from test_files import run_worker

from enot import staging_demo


def test_public_preferences_and_stage_logo_are_studio_scoped(api):
    owner = api.user("owner", staff=True)
    other = api.user("other", staff=True)
    slug = f"platform-{uuid4().hex[:8]}"
    space, public = api.studio(slug, owner)
    mat = api.add(f"{space}/materials", {"name": "Synthetic", "unit": "ml"}, owner)
    api.call(
        "PUT",
        f"{space}/engineering/profiles/material/test-color",
        who=owner,
        status=201,
        payload={
            "expected_version": 0,
            "profile": {
                "material_id": mat["id"],
                "family": "resin",
                "color": "Синий",
                "density_g_cm3": 1.24,
                "source": "Synthetic profile for tests",
            },
        },
    )
    endpoint = f"{public}/engineering/colors"
    assert api.call("GET", endpoint).json() == []
    api.add(
        f"{space}/materials/{mat['id']}/movements",
        {"quantity": "120", "kind": "receipt", "reason": "Synthetic inventory"},
        owner,
    )
    assert api.call("GET", endpoint).json() == ["Синий"]
    api.call("GET", f"{space}/materials", who=other, status=404)
    updated = api.call(
        "PUT",
        f"{space}/storefront",
        who=owner,
        payload={
            "revision": 1,
            "name": "Synthetic storefront",
            "description": "",
            "public": False,
            "logo_url": "https://example.test/logo.svg",
        },
    ).json()
    assert updated["logo_url"] == "https://example.test/logo.svg"
    api.call("GET", endpoint, status=404)
    api.call("GET", f"{public}/storefront", status=404)


def test_engineering_history_is_private_to_the_customer_and_studio(api):
    owner = api.user("owner", staff=True)
    stranger = api.user("stranger")
    buyer = api.user("buyer")
    slug = f"job-history-{uuid4().hex[:8]}"
    space, public = api.studio(slug, owner)
    created = api.add(
        f"{public}/requests",
        {
            "kind": "brief",
            "priority": "appearance",
            "comment": "Synthetic order",
            "quantity": 1,
            "customer": {"name": "Buyer"},
        },
        buyer,
    )
    assert created["auto_slicing_allowed"] is False
    received = api.call("GET", f"{space}/requests?limit=25&status=received", who=owner).json()
    assert [row["id"] for row in received] == [created["id"]]
    assert api.call("GET", f"{space}/requests?status=rejected", who=owner).json() == []
    suffix = f"/requests/{created['id']}/engineering/jobs"
    assert api.call("GET", public + suffix, who=buyer).json() == []
    assert api.call("GET", space + suffix, who=owner).json() == []
    api.call("GET", public + suffix, who=stranger, status=404)
    private_client = f"{space}/clients/{created['client_id']}"
    assert api.call("GET", private_client, who=owner).json()["name"] == "Buyer"
    api.call("GET", private_client, who=buyer, status=404)


def test_draft_submission_visibility_idempotency_and_search(api):
    owner = api.user("owner", staff=True)
    buyer = api.user("buyer")
    stranger = api.user("stranger")
    slug = f"draft-{uuid4().hex[:8]}"
    space, public = api.studio(slug, owner)
    data = {
        "kind": "brief",
        "priority": "appearance",
        "comment": "Редкий 100% макет",
        "quantity": 1,
        "customer": {"name": "Buyer"},
    }
    created = api.add(f"{public}/requests?draft=true", data, buyer)
    assert created["status"] == "draft"
    detail = f"/requests/{created['id']}"
    api.call("GET", space + detail, who=owner, status=404)
    api.call("GET", space + detail + "/files", who=owner, status=404)
    api.call("GET", public + detail, who=stranger, status=404)
    assert api.call("GET", space + "/requests", who=owner).json() == []
    assert api.call("GET", space + "/notifications", who=owner).json() == []
    api.call("GET", space + f"/clients/{created['client_id']}", who=owner, status=404)
    revision = {"revision": created["revision"]}
    api.add(public + detail + "/submit", revision, stranger, status=404)
    key = uuid4().hex
    submitted = api.add(public + detail + "/submit", revision, buyer, status=200, key=key)
    assert submitted["status"] == "received"
    assert api.add(public + detail + "/submit", revision, buyer, status=200, key=key) == submitted
    assert len(api.call("GET", space + "/notifications", who=owner).json()) == 1
    api.add(f"{public}/requests", data | {"comment": "Другой макет"}, buyer)
    matching = api.call("GET", space + "/requests?limit=1&status=received&q=100%25", who=owner).json()
    assert [row["id"] for row in matching] == [created["id"]]
    assert api.call("GET", space + "/requests?limit=1&offset=1&q=100%25", who=owner).json() == []


def test_staging_demo_seeds_transactional_records(api, database, storage, monkeypatch, capsys):
    uid = api.user("demo-owner", staff=True)
    claims = base64.urlsafe_b64encode(b'{"aud":"enot-space-staging"}').decode().rstrip("=")
    token = f"synthetic.{claims}.signature"
    api.users[token] = api.users[uid]

    def request(url, body=None, *, token=None, method="POST"):
        parsed = urlsplit(url)
        if parsed.hostname == "identitytoolkit.googleapis.com":
            return {"idToken": api.user("demo-buyer")}
        if method == "GET" and "/files/" in parsed.path:
            run_worker(api, database, storage)
        headers = {"Authorization": f"Bearer {token}", "Idempotency-Key": uuid4().hex}
        path = parsed.path + (f"?{parsed.query}" if parsed.query else "")
        if isinstance(body, bytes):
            response = api.client.request(
                method,
                path,
                headers=headers | {"Content-Type": "application/octet-stream"},
                content=body,
            )
        else:
            response = api.client.request(method, path, headers=headers, json=body)
        assert response.is_success, (path, response.text)
        return response.json()

    monkeypatch.setattr(staging_demo, "call", request)
    monkeypatch.setattr(staging_demo.getpass, "getpass", lambda _prompt: token)
    monkeypatch.setattr(
        "sys.argv",
        [
            "staging_demo",
            "--api",
            "https://staging.example.test",
            "--firebase-api-key",
            "public-test-key",
        ],
    )
    staging_demo.main()
    summary = json.loads(capsys.readouterr().out.splitlines()[-1])
    space = f"/v1/studios/{summary['slug']}"
    assert summary["payments_net_cents"] == 70000
    assert summary["actual_order_profit_cents"] == 46000
    assert len(api.call("GET", space + "/orders?nesting=true", who=token).json()) == 2
    profiles = api.call("GET", space + "/engineering/profiles/printer", who=token).json()
    assert {row["code"]: row["data"]["calibrated"] for row in profiles} == {
        "bambu-a1-mini": False,
        "elegoo-saturn": False,
        "virtual-fdm": True,
    }
