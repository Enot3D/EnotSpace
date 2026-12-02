from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from uuid import uuid4

from enot.core import now

BRIEF = {
    "kind": "brief",
    "priority": "strength",
    "load": 4,
    "quantity": 2,
    "color": "Blue",
    "comment": "Describe a part",
    "customer": {"name": "Buyer", "contact": "buyer@example.test"},
}


def quote_payload(revision, value=60000):
    return {
        "revision": revision,
        "lines": [{"name": "Bracket", "quantity": 2, "unit_price_cents": value}],
        "planned_cost_cents": 20000,
        "expires_at": (now() + timedelta(days=1)).isoformat(),
        "due_at": (now() + timedelta(days=2)).isoformat(),
        "inspected": True,
    }


def offer(api, space, public, owner, buyer):
    request = api.add(f"{public}/requests", BRIEF, buyer)
    quote = api.add(
        f"{space}/requests/{request['id']}/quotes", quote_payload(request["revision"]), owner
    )
    return request, quote


def approve(api, public, quote, buyer):
    return api.add(
        f"{public}/quotes/{quote['id']}/accept",
        {"request_revision": quote["request_revision"]},
        buyer,
        200,
    )


def order_transition(api, space, order, status, who):
    return api.add(
        f"{space}/orders/{order['id']}/transitions",
        {"revision": order["revision"], "status": status},
        who,
        200,
    )


def job_transition(api, space, job, status, who):
    return api.add(
        f"{space}/jobs/{job['id']}/transitions",
        {"revision": job["revision"], "status": status},
        who,
        200,
    )


def test_full_order_cycle_with_revisions_and_profit(api):
    owner, buyer = api.user("owner", staff=True), api.user("buyer")
    operator = api.user("operator", staff=True)
    space, public = api.studio(f"cycle-{uuid4().hex[:10]}", owner)
    api.add(f"{space}/members", {"uid": operator, "role": "operator"}, owner)
    request, first = offer(api, space, public, owner, buyer)
    second = api.add(
        f"{space}/requests/{request['id']}/quotes", quote_payload(first["request_revision"]), owner
    )
    assert second["version"] == 2
    api.add(
        f"{public}/quotes/{first['id']}/accept",
        {"request_revision": second["request_revision"]},
        buyer,
        409,
    )
    quotes = api.call("GET", f"{public}/requests/{request['id']}/quotes", who=buyer).json()
    assert len(quotes) == 2 and "planned_cost_cents" not in quotes[0] and "technical" not in quotes[0]
    order = approve(api, public, second, buyer)
    assert approve(api, public, second, buyer)["id"] == order["id"]
    assert order["total_cents"] == 120000 and "planned_cost_cents" not in order
    printer = api.add(f"{space}/printers", {"name": "P1", "technology": "fdm"}, owner)
    mat = api.add(f"{space}/materials", {"name": "PLA", "unit": "g", "unit_cost_cents": 50}, owner)
    api.add(
        f"{space}/materials/{mat['id']}/movements",
        {
            "quantity": "250",
            "kind": "receipt",
            "reason": "Opening stock",
        },
        owner,
    )
    order = order_transition(api, space, order, "planned", owner)
    job = api.add(f"{space}/jobs", {"order_id": order["id"], "printer_id": printer["id"]}, owner)
    usage = f"{space}/jobs/{job['id']}/materials"
    api.add(usage, {"material_id": mat["id"], "quantity": "120", "kind": "reserve"}, operator)
    order = order_transition(api, space, order, "production", owner)
    job = job_transition(api, space, job, "running", operator)
    consumption = {"material_id": mat["id"], "quantity": "100", "kind": "consume"}
    first_use = api.add(usage, consumption, operator, key="consume-material")
    assert api.add(usage, consumption, operator, key="consume-material") == first_use
    job = job_transition(api, space, job, "quality", operator)
    job_transition(api, space, job, "done", operator)
    for state in ("quality", "ready", "completed"):
        order = order_transition(api, space, order, state, owner)
    fpath = f"{space}/orders/{order['id']}/payments"
    deposit = {"kind": "payment", "amount_cents": 120000, "reference": "receipt-101"}
    payment = api.add(fpath, deposit, owner)
    assert api.add(fpath, deposit, owner) == payment
    api.add(fpath, {"kind": "payment", "amount_cents": 1, "reference": "extra"}, owner, 409)
    api.add(fpath, {"kind": "refund", "amount_cents": 120001, "reference": "refund-extra"}, owner, 409)
    api.add(fpath, {"kind": "refund", "amount_cents": 500, "reference": "refund-1"}, owner)
    api.add(
        f"{space}/expenses",
        {"order_id": order["id"], "kind": "labor", "description": "Manufacturing", "amount_cents": 7000},
        owner,
    )
    actual = api.call("GET", f"{space}/orders/{order['id']}", who=owner).json()
    assert (actual["status"], actual["planned_profit_cents"], actual["actual_profit_cents"]) == (
        "completed",
        100000,
        107500,
    )
    assert actual["paid_cents"] == 119500 and actual["actual_cost_cents"] == 12000
    restricted = api.call("GET", f"{space}/orders/{order['id']}", who=operator).json()
    assert "total_cents" not in restricted and "unit_price_cents" not in restricted["items"][0]
    api.call("GET", fpath, who=operator, status=404)
    stock = api.call("GET", f"{space}/materials", who=owner).json()[0]
    assert stock["on_hand"] == "150.000" and stock["reserved"] == "0.000"
    overview = api.call("GET", f"{space}/dashboard", who=owner).json()
    assert overview["actual_order_profit_cents"] == 107500
    start, end = now() - timedelta(days=1), now() + timedelta(days=1)
    trend = api.call(
        "GET",
        f"{space}/finance/timeline",
        who=owner,
        params={
            "start": start.isoformat(),
            "end": end.isoformat(),
        },
    ).json()
    assert sum(day["actual_order_profit_cents"] for day in trend) == 107500
    correction = api.add(
        f"{space}/materials/{mat['id']}/movements",
        {
            "quantity": "25",
            "kind": "correction",
            "reason": "Inventory count",
            "direction": "decrease",
        },
        owner,
    )
    assert correction["direction"] == "decrease"
    assert api.call("GET", f"{space}/materials", who=owner).json()[0]["on_hand"] == "125.000"
    assert len(api.call("GET", f"{public}/notifications", who=buyer).json()) >= 6


def test_concurrent_commands_reservations_and_payments(api):
    owner, buyer = api.user("owner", staff=True), api.user("buyer")
    space, public = api.studio(f"race-{uuid4().hex[:10]}", owner)
    _, quote = offer(api, space, public, owner, buyer)
    with ThreadPoolExecutor(max_workers=2) as pool:
        accepted = list(pool.map(lambda _: approve(api, public, quote, buyer)["id"], range(2)))
    assert accepted[0] == accepted[1]
    order_id = accepted[0]
    mat = api.add(f"{space}/materials", {"name": "PETG", "unit": "g"}, owner)
    api.add(
        f"{space}/materials/{mat['id']}/movements",
        {
            "quantity": "100",
            "kind": "receipt",
            "reason": "Initial stock",
        },
        owner,
    )
    printer = api.add(f"{space}/printers", {"name": "P2", "technology": "fdm"}, owner)
    jobs = [
        api.add(f"{space}/jobs", {"order_id": order_id, "printer_id": printer["id"]}, owner)
        for _ in range(2)
    ]

    def send(path, payload, *, key=None):
        return api.client.post(
            path,
            json=payload,
            headers={"Authorization": f"Bearer {owner}", "Idempotency-Key": key or uuid4().hex},
        )

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(
            pool.map(
                lambda job: (
                    send(
                        f"{space}/jobs/{job['id']}/materials",
                        {
                            "material_id": mat["id"],
                            "quantity": "70",
                            "kind": "reserve",
                        },
                    ).status_code
                ),
                jobs,
            )
        )
    assert sorted(results) == [201, 409]
    with ThreadPoolExecutor(max_workers=2) as pool:
        outcomes = list(
            pool.map(
                lambda n: (
                    send(
                        f"{space}/orders/{order_id}/payments",
                        {
                            "kind": "payment",
                            "amount_cents": 100000,
                            "reference": f"ref-{n}",
                        },
                    ).status_code
                ),
                [1, 2],
            )
        )
    assert sorted(outcomes) == [201, 409]
    with ThreadPoolExecutor(max_workers=2) as pool:
        receipts = list(
            pool.map(
                lambda _: send(
                    f"{space}/printers",
                    {
                        "name": "Concurrent once",
                        "technology": "fdm",
                    },
                    key="create-once",
                ),
                [1, 2],
            )
        )
    assert [receipt.status_code for receipt in receipts] == [201, 201]
    assert receipts[0].json() == receipts[1].json()
    outcomes = [send(f"{space}/printers", {"name": "Different", "technology": "fdm"}, key="create-once")]
    assert outcomes[0].json()["detail"]["code"] == "idempotency_key_reused"
    result = api.call("GET", f"{space}/materials", who=owner).json()[0]
    assert result["reserved"] == "70.000"
    active = api.call("GET", f"{space}/orders/{order_id}", who=owner).json()
    active = order_transition(api, space, active, "planned", owner)
    order_transition(api, space, active, "production", owner)
    with ThreadPoolExecutor(max_workers=2) as pool:
        starts = list(
            pool.map(
                lambda job: (
                    send(
                        f"{space}/jobs/{job['id']}/transitions",
                        {
                            "revision": 0,
                            "status": "running",
                        },
                    ).status_code
                ),
                jobs,
            )
        )
    assert sorted(starts) == [200, 409]
