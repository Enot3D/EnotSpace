from uuid import uuid4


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
