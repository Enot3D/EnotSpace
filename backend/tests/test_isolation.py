from uuid import UUID, uuid4

import pytest
import sqlalchemy as sa
from test_workflow import BRIEF, approve, offer

from enot import schema as t
from enot.core import set_tenant


def test_two_tenants_and_customer_ownership(api, database):
    alice, bob = api.user("alice", staff=True), api.user("bob", staff=True)
    buyer, other_buyer = api.user("buyer"), api.user("other")
    a, ap = api.studio(f"alice-{uuid4().hex[:10]}", alice)
    b, bp = api.studio(f"bob-{uuid4().hex[:10]}", bob)
    req, quote = offer(api, a, ap, alice, buyer)
    order = approve(api, ap, quote, buyer)
    other = api.add(f"{bp}/requests", BRIEF, other_buyer)
    api.call("GET", f"{a}/orders/{order['id']}", who=bob, status=404)
    api.call("GET", f"{b}/orders/{order['id']}", who=bob, status=404)
    api.call("GET", f"{ap}/requests/{req['id']}", who=other_buyer, status=404)
    api.call("GET", f"{bp}/requests/{other['id']}", who=buyer, status=404)
    approve_data = {"request_revision": quote["request_revision"]}
    api.add(f"{ap}/quotes/{quote['id']}/accept", approve_data, other_buyer, 404)
    api.add(f"{bp}/quotes/{quote['id']}/accept", approve_data, other_buyer, 404)
    api.call("GET", f"{a}/audit", who=bob, status=404)
    me = api.call("GET", f"{b}/me", who=bob).json()
    with database.begin() as conn:
        assert conn.scalar(sa.select(sa.func.count()).select_from(t.requests)) == 0
        set_tenant(conn, UUID(me["id"]))
        assert list(conn.scalars(sa.select(t.requests.c.id))) == [UUID(other["id"])]
        with pytest.raises(sa.exc.IntegrityError), conn.begin_nested():
            conn.execute(
                t.requests.insert().values(
                    studio_id=UUID(me["id"]),
                    client_id=UUID(req["client_id"]),
                    kind="brief",
                    comment="Cross tenant",
                    priority="strength",
                    quantity=1,
                    manual_review=True,
                )
            )
        with pytest.raises(sa.exc.ProgrammingError), conn.begin_nested():
            conn.execute(t.audit.update().values(action="tampered"))
    with database.connect() as conn:
        assert conn.scalar(sa.select(sa.func.count()).select_from(t.requests)) == 0


def test_membership_role_changes_cannot_replay_finance(api):
    owner = api.user("owner", staff=True)
    staff = api.user("staff", staff=True)
    buyer = api.user("buyer")
    space, public = api.studio(f"roles-{uuid4().hex[:10]}", owner)
    api.call("GET", f"{space}/orders", status=401)
    api.call("GET", f"{space}/orders", who="bogus", status=401)
    api.add("/v1/studios", {"slug": f"bad-{uuid4().hex[:8]}", "name": "Rejected"}, buyer, 403)
    member = api.add(f"{space}/members", {"uid": staff, "role": "admin"}, owner)
    api.add(f"{space}/members", {"uid": api.user("staff2", staff=True), "role": "admin"}, staff, 403)
    _, quote = offer(api, space, public, owner, buyer)
    order = approve(api, public, quote, buyer)
    target = f"{space}/orders/{order['id']}"
    payload = {"title": "Edited", "notes": "", "revision": order["revision"]}
    receipt = api.call("PUT", target, who=staff, key="edit-replay", payload=payload).json()
    assert receipt["total_cents"] == 120000
    api.call(
        "PUT",
        f"{space}/members/{member['id']}",
        who=owner,
        payload={
            "revision": member["revision"],
            "role": "manager",
            "active": True,
        },
    )
    api.call("PUT", target, who=staff, key="edit-replay", payload=payload, status=409)
    api.call("PUT", target, who=staff, payload=payload, status=409)
    assert "total_cents" not in api.call("GET", target, who=staff).json()
    refreshed = api.call("GET", f"{space}/requests", who=staff).json()
    assert "estimate_cents" not in refreshed[0] and "confirmed_cents" not in refreshed[0]
    api.call(
        "PUT",
        f"{space}/members/{member['id']}",
        who=owner,
        payload={
            "revision": 1,
            "role": "manager",
            "active": False,
        },
    )
    api.call("GET", target, who=staff, status=403)
