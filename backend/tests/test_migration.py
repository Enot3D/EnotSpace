import copy
import json
from pathlib import Path
from uuid import uuid4

from enot.decode_firestore import convert
from enot.import_firebase import migrate


def test_firestore_document_decoder():
    source = {
        "organization": {
            "fields": {
                "materials": {
                    "arrayValue": {
                        "values": [
                            {
                                "mapValue": {
                                    "fields": {
                                        "quantity": {"integerValue": "800"},
                                        "unit": {"stringValue": "г"},
                                    }
                                }
                            },
                        ]
                    }
                }
            }
        },
        "users": [
            {
                "name": "projects/demo/databases/(default)/documents/users/user1",
                "fields": {"active": {"booleanValue": True}},
            }
        ],
    }
    result = convert(source, "firebase:demo")
    assert result["organization"] == {
        "materials": [{"quantity": 800, "unit": "г"}],
        "users": [{"id": "user1", "active": True}],
    }
    assert result["original_firestore_export"] == source


def test_legacy_dry_run_import_replay_and_reconciliation(api, database):
    owner = api.user("owner", staff=True)
    slug = f"migration-{uuid4().hex[:10]}"
    space, _ = api.studio(slug, owner)
    snapshot = json.loads(Path("tests/fixtures/firebase-synthetic.json").read_text())
    dry = migrate(database, slug, snapshot)
    assert not dry["committed"] and not dry["blocked"] and dry["discrepancies"] == []
    assert dry["totals"]["order_total_cents"] == 130001
    assert api.call("GET", f"{space}/orders", who=owner).json() == []
    applied = migrate(database, slug, snapshot, apply=True)
    assert applied["committed"] and applied["totals"]["payments_cents"] == 130001
    second = migrate(database, slug, snapshot, apply=True)
    assert second["status"] == "already_imported" and not second["committed"]
    (order,) = api.call("GET", f"{space}/orders", who=owner).json()
    detail = api.call("GET", f"{space}/orders/{order['id']}", who=owner).json()
    assert detail["status"] == "completed" and detail["actual_profit_cents"] == 72999
    assert sum(item["quantity"] * item["unit_price_cents"] for item in detail["items"]) == 130001
    (only_material,) = api.call("GET", f"{space}/materials", who=owner).json()
    assert only_material["on_hand"] == "800.000" and only_material["reserved"] == "0.000"
    changed = copy.deepcopy(snapshot)
    changed["organization"]["materials"][0]["quantity"] = 500
    conflict = migrate(database, slug, changed, apply=True)
    assert (
        conflict["blocked"]
        and conflict["discrepancies"][0]["code"] == "changed_source_requires_reconciliation"
    )
    changed["source"] = "firebase:demo-enot/unmapped_demo"
    changed["organization"]["materials"][0]["unit"] = "unknown"
    conflict = migrate(database, slug, changed, apply=True)
    assert conflict["blocked"]
    assert any(issue["collection"] == "materials" for issue in conflict["discrepancies"])
