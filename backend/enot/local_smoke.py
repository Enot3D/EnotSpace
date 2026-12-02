"""Exercise a complete order against local Compose using synthetic Firebase accounts."""

import json
import os
import time
from datetime import timedelta
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener
from uuid import uuid4

import firebase_admin
from firebase_admin import auth

from .core import Config, now

HTTP = build_opener(ProxyHandler({}))


def call(url, body=None, *, token=None, method="POST", raw_response=False):
    binary = isinstance(body, bytes)
    content_type = "application/octet-stream" if binary else "application/json"
    headers = {"Content-Type": content_type, "Idempotency-Key": uuid4().hex}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    payload = body if binary or body is None else json.dumps(body).encode()
    request = Request(url, data=payload, method=method, headers=headers)
    try:
        with HTTP.open(request, timeout=15) as response:
            return response.read() if raw_response else json.load(response)
    except HTTPError as error:
        raise RuntimeError(
            f"{method} {url.split('?')[0]}: HTTP {error.code} {error.read().decode()}"
        ) from None


def main():
    config = Config()
    host = os.getenv("FIREBASE_AUTH_EMULATOR_HOST")
    if not host or not config.allow_firebase_emulator or config.firebase_project_id != "demo-enot":
        raise RuntimeError("Run with the local demo-enot Firebase Auth emulator")
    demo = firebase_admin.initialize_app(options={"projectId": "demo-enot"}, name="local-smoke")

    def account(label):
        email = f"{label}-{uuid4().hex[:10]}@example.test"
        password = uuid4().hex
        auth.create_user(email=email, password=password, email_verified=True, app=demo)
        endpoint = (
            f"http://{host}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo"
        )
        return call(endpoint, {"email": email, "password": password, "returnSecureToken": True})[
            "idToken"
        ]

    slug = f"smoke-{uuid4().hex[:10]}"
    owner, buyer = account("owner"), account("buyer")
    api = f"http://127.0.0.1:{os.getenv('PORT', '8000')}/v1"

    def send(path, data=None, *, token=owner, method="POST"):
        return call(f"{api}/{path}", data, token=token, method=method)

    send("studios", {"slug": slug, "name": "Synthetic smoke studio"})
    studio, public = f"studios/{slug}", f"public/{slug}"
    send(
        f"{studio}/storefront",
        {"revision": 0, "name": "Synthetic smoke studio", "description": "", "public": True},
        method="PUT",
    )
    model = b"v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n"
    asset = send(f"{public}/files?filename=support.obj", model, token=buyer)
    asset_path = f"{public}/files/{asset['id']}"
    for _ in range(25):
        if asset["state"] in {"ready", "rejected"}:
            break
        time.sleep(1)
        asset = send(asset_path, token=buyer, method="GET")
    assert asset["state"] == "ready", asset
    link = send(f"{asset_path}/download-link", token=buyer)["url"]
    host_url = api.removesuffix("/v1")
    assert call(f"{host_url}{link}", token=buyer, method="GET", raw_response=True) == model
    incoming = send(
        f"{public}/requests",
        {
            "kind": "model",
            "asset_ids": [asset["id"]],
            "priority": "strength",
            "load": 4,
            "quantity": 2,
            "comment": "Two plant supports",
            "customer": {"name": "Synthetic customer"},
        },
        token=buyer,
    )
    quote = send(
        f"{studio}/requests/{incoming['id']}/quotes",
        {
            "revision": incoming["revision"],
            "inspected": True,
            "planned_cost_cents": 20000,
            "lines": [{"name": "Plant support", "quantity": 2, "unit_price_cents": 60000}],
            "expires_at": (now() + timedelta(days=1)).isoformat(),
            "due_at": (now() + timedelta(days=2)).isoformat(),
        },
    )
    order = send(
        f"{public}/quotes/{quote['id']}/accept",
        {"request_revision": quote["request_revision"]},
        token=buyer,
    )
    order_url = f"{studio}/orders/{order['id']}"
    printer = send(f"{studio}/printers", {"name": "Synthetic printer", "technology": "fdm"})
    material = send(f"{studio}/materials", {"name": "PLA", "unit": "g", "unit_cost_cents": 50})
    send(
        f"{studio}/materials/{material['id']}/movements",
        {
            "quantity": "250",
            "kind": "receipt",
            "reason": "Synthetic inventory",
        },
    )
    order = send(f"{order_url}/transitions", {"revision": order["revision"], "status": "planned"})
    job = send(f"{studio}/jobs", {"order_id": order["id"], "printer_id": printer["id"]})
    job_url = f"{studio}/jobs/{job['id']}"
    send(f"{job_url}/materials", {"material_id": material["id"], "quantity": "120", "kind": "reserve"})
    order = send(f"{order_url}/transitions", {"revision": order["revision"], "status": "production"})
    job = send(f"{job_url}/transitions", {"revision": job["revision"], "status": "running"})
    send(f"{job_url}/materials", {"material_id": material["id"], "quantity": "100", "kind": "consume"})
    for state in ("quality", "done"):
        job = send(f"{job_url}/transitions", {"revision": job["revision"], "status": state})
    for state in ("quality", "ready", "completed"):
        order = send(f"{order_url}/transitions", {"revision": order["revision"], "status": state})
    send(f"{order_url}/payments", {"amount_cents": 120000, "kind": "payment", "reference": "SMOKE-01"})
    send(
        f"{studio}/expenses",
        {
            "order_id": order["id"],
            "kind": "labor",
            "amount_cents": 7000,
            "description": "Synthetic labor",
        },
    )
    finished = send(order_url, method="GET")
    assert finished["status"] == "completed" and finished["actual_profit_cents"] == 108000, finished
    print(
        json.dumps(
            {
                key: finished[key]
                for key in (
                    "status",
                    "paid_cents",
                    "actual_cost_cents",
                    "planned_profit_cents",
                    "actual_profit_cents",
                )
            },
            indent=2,
        )
    )
    print(f"Synthetic studio: {slug}")


if __name__ == "__main__":
    main()
