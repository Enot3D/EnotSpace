"""Create an isolated ENOT 3D demo through the public and owner API."""

import argparse
import base64
import getpass
import json
import time
from datetime import timedelta
from urllib.parse import urlencode, urlsplit
from uuid import uuid4

from .core import now
from .engineering.geometry import encode_stl
from .engineering.templates import TEMPLATES
from .local_smoke import call


def box(width, depth, height):
    points = [
        (0, 0, 0),
        (width, 0, 0),
        (width, depth, 0),
        (0, depth, 0),
        (0, 0, height),
        (width, 0, height),
        (width, depth, height),
        (0, depth, height),
    ]
    faces = [
        (0, 2, 1),
        (0, 3, 2),
        (4, 5, 6),
        (4, 6, 7),
        (0, 1, 5),
        (0, 5, 4),
        (1, 2, 6),
        (1, 6, 5),
        (2, 3, 7),
        (2, 7, 6),
        (3, 0, 4),
        (3, 4, 7),
    ]
    return bytes(encode_stl(tuple(points[index] for index in face) for face in faces))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--api", required=True, help="HTTPS origin of the dedicated Railway API")
    parser.add_argument("--firebase-api-key", required=True, help="Public staging Web SDK API key")
    args = parser.parse_args()
    origin = urlsplit(args.api)
    if (
        origin.scheme != "https"
        or not origin.hostname
        or origin.username
        or origin.path not in ("", "/")
        or origin.query
        or origin.fragment
    ):
        parser.error("--api must be an HTTPS origin without a path")
    owner = getpass.getpass("Firebase staging owner ID token: ").strip()
    try:
        segment = owner.split(".")[1]
        audience = json.loads(base64.urlsafe_b64decode(segment + "=" * (-len(segment) % 4)))["aud"]
    except (ValueError, KeyError, IndexError):
        parser.error("Use a Firebase ID token for enot-space-staging")
    if audience != "enot-space-staging":
        parser.error("Only tokens from enot-space-staging may seed this demo")

    api = args.api.rstrip("/") + "/v1"
    slug = "enot-3d-demo-" + uuid4().hex[:6]
    studio, public = f"/studios/{slug}", f"/public/{slug}"

    def send(path, data=None, *, token=owner, method="POST"):
        return call(api + path, data, token=token, method=method)

    def profile(kind, code, data):
        return send(
            f"{studio}/engineering/profiles/{kind}/{code}",
            {"expected_version": 0, "profile": data},
            method="PUT",
        )

    send("/studios", {"slug": slug, "name": "ENOT 3D · тестовая студия"})
    print(f"Test studio slug: {slug}", flush=True)
    send(
        f"{studio}/storefront",
        {
            "revision": 0,
            "name": "ENOT 3D · тестовая студия",
            "description": "Стенд ENOT Space с синтетическими заявками и расчётами. Тестовые заказы.",
            "public": True,
        },
        method="PUT",
    )

    for code, name, template, virtual in (
        ("bambu-a1-mini", "Bambu Lab A1 mini", "bambu-a1-mini", False),
        ("elegoo-saturn", "Elegoo Saturn 4 Ultra 12K", "elegoo-saturn-4-ultra-12k", False),
        ("virtual-fdm", "Виртуальный стенд PrusaSlicer", "bambu-a1-mini", True),
    ):
        preset = TEMPLATES[template]
        printer = send(f"{studio}/printers", {"name": name, "technology": preset["technology"]})
        profile(
            "printer",
            code,
            {
                **preset,
                "printer_id": printer["id"],
                "average_power_kw": "0.12",
                "depreciation_hour_cents": "2200",
                "maintenance_hour_cents": "300",
                **(
                    {
                        "source": "CLI-стенд для синтетических моделей, физический принтер отсутствует",
                        "calibrated": True,
                    }
                    if virtual
                    else {}
                ),
            },
        )

    materials = {}
    for family, color, code, unit, density in (
        ("PLA", "Синий", "pla-blue", "g", 1.24),
        ("PETG", "Чёрный", "petg-black", "g", 1.27),
        ("resin", "Серый", "resin-grey", "ml", 1.1),
    ):
        stock = send(
            f"{studio}/materials", {"name": f"{family} · {color}", "unit": unit, "unit_cost_cents": 200}
        )
        materials[family] = stock["id"]
        send(
            f"{studio}/materials/{stock['id']}/movements",
            {
                "quantity": "5000",
                "kind": "receipt",
                "reason": "Тестовый склад ENOT",
            },
        )
        profile(
            "material",
            code,
            {
                "material_id": stock["id"],
                "family": family,
                "color": color,
                "density_g_cm3": density,
                "diameter_mm": 1.75,
                "nozzle_c": 235 if family == "PETG" else 210,
                "bed_c": 70 if family == "PETG" else 60,
                "max_flow_mm3_s": 8,
                "fan_percent": 100,
                "source": "Синтетические настройки тестового контура",
            },
        )
    profile(
        "tariff",
        "default",
        {
            "electricity_kwh_cents": 700,
            "labor_hour_cents": 30000,
            "price_policy": "markup",
            "price_percent": "35",
            "minimum_cents": 30000,
            "rounding_cents": 100,
            "lead_hours": 24,
        },
    )
    send(
        f"{studio}/catalog",
        {
            "name": "Тестовый образец ENOT",
            "description": "Стендовый товар",
            "published": True,
            "price_cents": 45000,
        },
    )

    identity = "https://identitytoolkit.googleapis.com/v1/accounts:signUp"
    for index, (width, depth, height) in enumerate(((12, 9, 5), (15, 11, 6)), 1):
        buyer = call(
            identity + "?" + urlencode({"key": args.firebase_api_key}), {"returnSecureToken": True}
        )["idToken"]
        asset = send(f"{public}/files?filename=demo-{index}.stl", box(width, depth, height), token=buyer)
        for _ in range(45):
            asset = send(f"{public}/files/{asset['id']}", token=buyer, method="GET")
            if asset["state"] != "pending":
                break
            time.sleep(2)
        if asset["state"] != "ready":
            raise RuntimeError("The test model did not pass file validation")
        request = send(
            f"{public}/requests",
            {
                "kind": "model",
                "asset_ids": [asset["id"]],
                "priority": "strength",
                "load": 2,
                "quantity": 1,
                "comment": "Стендовая модель для совместной раскладки",
                "customer": {"name": f"Тестовый клиент {index}"},
                "color": "Синий",
            },
            token=buyer,
        )
        quote = send(
            f"{studio}/requests/{request['id']}/quotes",
            {
                "revision": request["revision"],
                "inspected": True,
                "planned_cost_cents": 22000,
                "expires_at": (now() + timedelta(days=1)).isoformat(),
                "due_at": (now() + timedelta(days=7)).isoformat(),
                "lines": [
                    {
                        "name": f"Стендовая деталь {index}",
                        "quantity": 1,
                        "unit_price_cents": 65000,
                        "technical": {
                            "technology": "fdm",
                            "material_id": materials["PLA"],
                            "layer_height_mm": "0.2",
                            "infill_percent": 15,
                            "nesting": {"walls": 2, "supports": False},
                        },
                    }
                ],
            },
        )
        order = send(
            f"{public}/quotes/{quote['id']}/accept",
            {"request_revision": quote["request_revision"]},
            token=buyer,
        )
        send(
            f"{studio}/orders/{order['id']}/payments",
            {"amount_cents": 35000, "kind": "payment", "reference": f"DEMO-{index}"},
        )
        send(
            f"{studio}/expenses",
            {
                "order_id": order["id"],
                "kind": "labor",
                "amount_cents": 12000,
                "description": "Тестовые трудозатраты",
            },
        )
    dashboard = send(f"{studio}/dashboard", method="GET")
    print(
        json.dumps(
            {
                "slug": slug,
                "payments_net_cents": dashboard["payments_net_cents"],
                "actual_order_profit_cents": dashboard["actual_order_profit_cents"],
            },
            ensure_ascii=False,
        )
    )


if __name__ == "__main__":
    main()
