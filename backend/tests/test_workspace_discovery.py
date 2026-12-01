from uuid import uuid4


def test_discovery_only_returns_public_stores_and_active_staff_memberships(api):
    owner = api.user("owner", staff=True)
    employee = api.user("employee", staff=True)
    customer = api.user("customer", staff=True)
    public_slug, private_slug = ("studio-" + uuid4().hex[:8] for _ in range(2))
    public, _ = api.studio(public_slug, owner)
    api.add("/v1/studios", {"slug": private_slug, "name": "Private studio"}, owner)
    member = api.add(f"{public}/members", {"uid": employee, "role": "operator"}, owner)
    api.add(f"{public}/members", {"uid": customer, "role": "customer"}, owner)

    def studios(user):
        return api.call("GET", "/v1/studios", who=user).json()

    directory = api.call("GET", "/v1/public/storefronts?limit=100").json()
    assert {"slug": public_slug, "name": "Synthetic studio", "description": ""} in directory
    assert private_slug not in {store["slug"] for store in directory}
    assert {studio["slug"] for studio in studios(owner)} == {public_slug, private_slug}
    assert [(studio["slug"], studio["role"]) for studio in studios(employee)] == [
        (public_slug, "operator")
    ]
    assert studios(customer) == []
    api.call("GET", f"/v1/studios/{private_slug}/me", who=employee, status=404)
    api.call(
        "PUT",
        f"{public}/members/{member['id']}",
        who=owner,
        payload={"revision": member["revision"], "role": "operator", "active": False},
    )
    assert studios(employee) == []


def test_manual_order_and_dashboard_use_workspace_data(api):
    owner = api.user("owner", staff=True)
    operator = api.user("operator", staff=True)
    buyer = api.user("buyer")
    space, public = api.studio("studio-" + uuid4().hex[:8], owner)
    api.add(f"{space}/members", {"uid": operator, "role": "operator"}, owner)
    order_body = {
        "title": "Стендовая деталь",
        "quantity": 3,
        "unit_price_cents": 5400,
        "due_at": "2030-07-28T15:00:00Z",
        "planned_cost_cents": 6000,
    }
    api.add(f"{space}/orders", order_body, operator, status=404)
    api.add(f"{space}/orders", order_body, buyer, status=404)
    order = api.add(f"{space}/orders", order_body, owner, key="qa-manual-order")
    assert api.add(f"{space}/orders", order_body, owner, key="qa-manual-order") == order
    assert order["total_cents"] == 16200
    assert order["items"][0]["quantity"] == 3
    api.call("GET", f"{space}/orders/{order['id']}", who=buyer, status=404)
    api.call("GET", f"{public}/orders/{order['id']}", who=buyer, status=404)
    material = api.add(f"{space}/materials", {"name": "PETG", "unit": "g", "unit_cost_cents": 2}, owner)
    dashboard = api.call("GET", f"{space}/dashboard", who=owner).json()
    assert dashboard["orders"] == {"confirmed": 1}
    assert dashboard["deadlines"][0]["id"] == order["id"]
    assert dashboard["busy_printers"] == 0
    assert dashboard["stock"][0]["id"] == material["id"]
    limited = api.call("GET", f"{space}/dashboard", who=operator).json()
    assert "payments_net_cents" not in limited
