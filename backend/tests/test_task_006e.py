from dataclasses import replace
from uuid import UUID, uuid4

from enot import schema as t
from enot.core import Scope, set_tenant


def test_cart_snapshot_and_repeat_do_not_cross_customer_or_studio(api):
    owner = api.user("cart-owner", staff=True)
    customer = api.user("cart-customer")
    other = api.user("cart-other")
    slug = "cart-" + uuid4().hex[:8]
    space, public = api.studio(slug, owner)
    product = api.add(
        space + "/catalog", {"name": "Крепление", "published": True, "price_cents": 25000}, owner
    )
    payload = {
        "kind": "brief",
        "priority": "strength",
        "quantity": 1,
        "customer": {"name": "Тест"},
        "positions": [
            {
                "kind": "catalog",
                "priority": "appearance",
                "quantity": 2,
                "catalog_id": product["id"],
                "color": "Синий",
            },
            {"kind": "brief", "priority": "strength", "quantity": 3, "comment": "Размер 20 мм"},
        ],
    }
    key = uuid4().hex
    path = public + "/requests?draft=true"
    draft = api.add(path, payload, customer, key=key)
    assert api.add(path, payload, customer, key=key)["id"] == draft["id"]
    assert draft["status"] == "draft" and draft["estimate_cents"] is None
    assert [item["estimate_cents"] for item in draft["positions"]] == [50000, None]
    assert draft["name"] == "Крепление и ещё 1"
    api.call("GET", f"{space}/requests/{draft['id']}", who=owner, status=404)
    api.call("GET", f"{public}/requests/{draft['id']}", who=other, status=404)
    route = f"{public}/requests/{draft['id']}/submit"
    submitted = api.add(route, {"revision": draft["revision"]}, customer, status=200)
    assert submitted["id"] == draft["id"]
    assert submitted["positions"] == draft["positions"]
    assert len(api.call("GET", space + "/requests", who=owner).json()) == 1
    assert len(api.call("GET", public + "/requests", who=customer).json()) == 1


def test_invitation_binds_verified_email_and_revocation_takes_effect(api):
    owner = api.user("invite-owner", staff=True)
    target = api.user("invite-target", staff=True)
    other = api.user("invite-other", staff=True)
    guest = api.user("invite-guest")
    api.users[target] = replace(api.users[target], email="operator@example.test")
    slug = "invite-" + uuid4().hex[:8]
    space, _ = api.studio(slug, owner)
    accept = f"/v1/staff-invites/{slug}/accept"
    invite = api.add(
        space + "/invitations", {"role": "operator", "email": "Operator@example.test"}, owner
    )
    proof = {"id": invite["id"], "proof": invite["proof"]}
    api.add(accept, proof, guest, status=403)
    api.add(accept, proof, other, status=403)
    api.add(accept, proof | {"proof": "a" * 64}, target, status=404)
    api.call("GET", space + "/me", who=target, status=404)
    key = uuid4().hex
    assert api.add(accept, proof, target, key=key, status=200)["role"] == "operator"
    assert api.add(accept, proof, target, key=key, status=200)["slug"] == slug
    api.add(accept, proof, other, status=409)
    api.call("GET", space + "/expenses", who=target, status=404)
    assert api.call("GET", "/v1/studios", who=target).json()[0]["slug"] == slug
    members = api.call("GET", space + "/members", who=owner).json()
    member = next(row for row in members if row["uid"] == target)
    api.call(
        "PUT",
        f"{space}/members/{member['id']}",
        who=owner,
        payload={"role": "operator", "revision": member["revision"], "active": False},
    )
    api.call("GET", space + "/jobs", who=target, status=403)
    assert api.call("GET", "/v1/studios", who=target).json() == []
    revoked = api.add(space + "/invitations", {"role": "operator"}, owner)
    api.add(f"{space}/invitations/{revoked['id']}/revoke", {}, owner, status=200)
    api.add(accept, {"id": revoked["id"], "proof": revoked["proof"]}, other, status=409)


def test_failed_attempt_records_stock_cost_and_can_be_repeated_once(api, database):
    owner = api.user("production-owner", staff=True)
    operator = api.user("production-operator", staff=True)
    space, _ = api.studio("attempt-" + uuid4().hex[:8], owner)
    api.add(space + "/members", {"uid": operator, "role": "operator"}, owner)
    printer = api.add(space + "/printers", {"name": "Проверка", "technology": "fdm"}, owner)
    material = api.add(
        space + "/materials/with-stock",
        {"name": "PLA", "unit": "g", "unit_cost_cents": 300, "initial_stock": "100"},
        owner,
    )
    order = api.add(
        space + "/orders", {"title": "Изделие", "quantity": 1, "unit_price_cents": 10000}, owner
    )
    route = f"{space}/orders/{order['id']}/transitions"
    job = api.add(space + "/jobs", {"order_id": order["id"], "printer_id": printer["id"]}, owner)
    studio = api.call("GET", space + "/me", who=owner).json()
    with database.begin() as conn:
        set_tenant(conn, studio["id"])
        job = Scope(conn, studio["id"]).change(
            t.jobs, UUID(job["id"]), cost_rates={"machine": "6000", "labor": "12000"}
        )

    def transition(row, status, **data):
        return api.add(
            f"{space}/jobs/{row['id']}/transitions",
            {"revision": row["revision"], "status": status, **data},
            operator,
            status=200,
        )

    for status in ("planned", "production"):
        order = api.add(route, {"revision": order["revision"], "status": status}, owner, status=200)
    job = transition(job, "running")
    job = transition(
        job,
        "failed",
        reason="Сбой",
        actual_seconds=600,
        actual_labor_minutes=5,
        consumption=[{"material_id": material["id"], "quantity": 2}],
    )
    assert job["actual_seconds"] == 600
    assert job["actual_labor_minutes"] == 5
    stock = api.call("GET", space + "/materials", who=owner).json()[0]
    assert (stock["on_hand"], stock["reserved"]) == ("98.000", "0.000")
    detail = api.call("GET", f"{space}/orders/{order['id']}", who=owner).json()
    assert detail["actual_cost_cents"] == 2600
    retry = f"{space}/jobs/{job['id']}/retry"
    next_job = api.add(retry, {"revision": job["revision"]}, operator)
    assert api.add(retry, {"revision": job["revision"]}, operator)["id"] == next_job["id"]
    next_job = transition(next_job, "running")
    next_job = transition(next_job, "quality", actual_seconds=120)
    next_job = transition(next_job, "done")
    assert next_job["actual_seconds"] == 120
    for status in ("quality", "ready", "completed"):
        order = api.add(route, {"revision": order["revision"], "status": status}, operator, status=200)
    assert order["status"] == "completed"
    assert "actual_cost_cents" not in order
