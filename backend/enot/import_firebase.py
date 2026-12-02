"""Offline importer for a decoded Firestore organization snapshot."""

import argparse
import json
import re
from collections import Counter, defaultdict
from contextlib import nullcontext
from datetime import datetime
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation
from pathlib import Path
from uuid import NAMESPACE_URL, uuid5

import sqlalchemy as sa

from . import schema as t
from .core import Config, Scope, check_db_role, fingerprint, lock_studio_key, set_tenant

COLLECTIONS = (
    "clients",
    "printers",
    "materials",
    "products",
    "orders",
    "transactions",
    "purchases",
    "goals",
    "notes",
    "printSchedule",
    "reminders",
    "users",
    "roles",
    "accessAudit",
    "operations",
)
STATUS = {
    "new": "confirmed",
    "in_progress": "production",
    "done": "ready",
    "issued": "completed",
    "cancelled": "cancelled",
}
UNITS = {"г": "g", "g": "g", "мл": "ml", "ml": "ml", "шт": "pcs", "шт.": "pcs", "pcs": "pcs"}


def decimal(value):
    if isinstance(value, bool) or value is None:
        raise ValueError("invalid number")
    result = Decimal(str(value))
    if not result.is_finite() or result < 0:
        raise ValueError("invalid number")
    return result


def cents(value):
    result = int((decimal(value) * 100).quantize(Decimal(1), rounding=ROUND_HALF_UP))
    if result > 10**12:
        raise ValueError("amount limit")
    return result


def amount(value):
    result = decimal(value)
    if result >= 10**13 or result.quantize(Decimal(".001")) != result:
        raise ValueError("invalid quantity")
    return result


def text(value, maximum, *, required=True):
    if value is None and not required:
        return None
    if not isinstance(value, str) or len(value) > maximum or (required and not value.strip()):
        raise ValueError("invalid text")
    return value


def timestamp(value):
    if value in (None, ""):
        return None
    specific = datetime.fromisoformat(value)
    if specific.tzinfo is None:
        raise ValueError("invalid timezone")
    return specific


class Importer:
    def __init__(self, scope, snapshot):
        self.scope = scope
        self.source = snapshot["source"]
        if snapshot.get("schema_version") != 1 or not isinstance(snapshot.get("organization"), dict):
            raise ValueError("unsupported snapshot")
        if not re.fullmatch(r"[a-zA-Z0-9_.:/-]{1,96}", self.source):
            raise ValueError("invalid source namespace")
        self.snapshot = snapshot
        self.organization = snapshot["organization"]
        self.issues = []
        self.counts = Counter()
        self.ids = defaultdict(dict)
        self.client_names = defaultdict(list)
        self.paid = Counter()
        self.totals = Counter()

    def report(self, collection, record, code):
        self.issues.append({"collection": collection, "record": record, "code": code})

    def record_id(self, collection, legacy_id):
        return uuid5(
            NAMESPACE_URL, f"enot:{self.scope.studio_id}:{self.source}:{collection}:{legacy_id}"
        )

    def archive(self, collection, legacy_id, value):
        self.scope.add(
            t.legacy,
            id=self.record_id(f"raw-{collection}", legacy_id),
            source=self.source,
            collection=collection,
            legacy_id=legacy_id,
            payload=value,
            digest=fingerprint(value),
        )
        self.counts[f"archived:{collection}"] += 1

    def import_all(self):
        previous = self.scope.one(
            t.legacy,
            t.legacy.c.source == self.source,
            t.legacy.c.collection == "snapshot",
            t.legacy.c.legacy_id == "initial",
        )
        if previous:
            if previous["digest"] != fingerprint(self.snapshot):
                self.report("snapshot", "initial", "changed_source_requires_reconciliation")
                return "conflict"
            return "already_imported"
        self.archive("snapshot", "initial", self.snapshot)
        for collection in COLLECTIONS:
            rows = self.organization.get(collection, [])
            if not isinstance(rows, list):
                self.report(collection, "collection", "expected_array")
                continue
            seen = set()
            for index, row in enumerate(rows):
                legacy_id = row.get("id") if isinstance(row, dict) else None
                if not isinstance(legacy_id, (str, int)) or isinstance(legacy_id, bool):
                    self.report(collection, f"row:{index}", "legacy_id_missing")
                    self.archive(collection, f"unmapped:{index}", row)
                    continue
                legacy_id = str(legacy_id)
                if not legacy_id or len(legacy_id) > 200 or legacy_id in seen:
                    self.report(collection, f"row:{index}", "duplicate_or_invalid_id")
                    self.archive(collection, f"unmapped:{index}", row)
                    continue
                seen.add(legacy_id)
                self.archive(collection, f"legacy:{legacy_id}", row)
                handler = getattr(self, f"map_{collection}", None)
                if handler:
                    try:
                        with self.scope.conn.begin_nested():
                            handler(legacy_id, row)
                    except (ValueError, TypeError, InvalidOperation, sa.exc.IntegrityError):
                        self.report(collection, f"row:{index}", "requires_manual_mapping")
        orders = self.organization.get("orders", [])
        for index, row in enumerate(orders if isinstance(orders, list) else []):
            if not isinstance(row, dict):
                continue
            legacy = str(row.get("id"))
            order_id = self.ids["orders"].get(legacy)
            if order_id and isinstance(row.get("paid"), bool):
                actual = self.paid[legacy]
                expected = bool(actual and actual == cents(row.get("price", 0)))
                if row["paid"] != expected or 0 < actual < cents(row.get("price", 0)):
                    self.report("orders", f"row:{index}", "legacy_payment_flag_disagrees_with_ledger")
        self.map_members()
        self.verify()
        self.scope.event(
            "migration.import",
            self.scope.studio_id,
            counts=dict(self.counts),
            discrepancies=len(self.issues),
        )
        return "processed"

    def add(self, table, collection, legacy_id, row, **values):
        created = timestamp(row.get("createdAt") or row.get("date"))
        if created:
            values["created_at"] = created
        record_id = self.record_id(collection, legacy_id)
        self.scope.add(table, id=record_id, **values)
        self.ids[collection][legacy_id] = record_id
        self.counts[f"imported:{collection}"] += 1
        return record_id

    def map_clients(self, legacy_id, row):
        name = text(row.get("name"), 160)
        client_id = self.add(
            t.clients,
            "clients",
            legacy_id,
            row,
            name=name,
            contact=text(row.get("phone") or row.get("email"), 254, required=False),
        )
        self.client_names[name.strip().casefold()].append(client_id)

    def map_printers(self, legacy_id, row):
        raw = str(row.get("technology") or row.get("type") or "other").lower()
        technology = raw if raw in {"fdm", "sla"} else "other"
        self.add(
            t.printers,
            "printers",
            legacy_id,
            row,
            name=text(row.get("name"), 160),
            technology=technology,
            state="available",
            profile={},
        )

    def map_materials(self, legacy_id, row):
        unit = UNITS.get(row.get("unit"))
        if unit is None:
            raise ValueError("ambiguous stock unit")
        cost = cents(decimal(row.get("costPer100g", 0)) / 100) if unit == "g" else 0
        quantity = amount(row.get("quantity"))
        material_id = self.add(
            t.materials,
            "materials",
            legacy_id,
            row,
            name=text(row.get("name"), 160),
            unit=unit,
            on_hand=quantity,
            unit_cost_cents=cost,
        )
        if quantity:
            self.scope.add(
                t.movements,
                material_id=material_id,
                quantity=quantity,
                kind="receipt",
                actor="legacy-import",
            )
        self.totals[f"opening_stock_{unit}"] += quantity

    def map_products(self, legacy_id, row):
        self.add(
            t.catalog,
            "products",
            legacy_id,
            row,
            name=text(row.get("name"), 160),
            price_cents=cents(row["price"]) if row.get("price") is not None else None,
            published=False,
        )

    def map_orders(self, legacy_id, row):
        status = STATUS.get(row.get("status"))
        if status is None:
            raise ValueError("unknown order status")
        client_id = self.ids["clients"].get(str(row.get("clientId")))
        if client_id is None and row.get("client"):
            candidates = self.client_names[str(row["client"]).strip().casefold()]
            if len(candidates) == 1:
                client_id = candidates[0]
            else:
                self.report("orders", f"source:{len(self.ids['orders'])}", "ambiguous_client")
        quantity = decimal(row.get("quantity", 1))
        if quantity != quantity.to_integral_value() or not 1 <= quantity <= 100000:
            raise ValueError("invalid order quantity")
        total = cents(row.get("price", 0))
        cost = cents(row.get("cost", 0))
        title = text(row.get("title"), 160)
        order_id = self.add(
            t.orders,
            "orders",
            legacy_id,
            row,
            client_id=client_id,
            title=title,
            status=status,
            total_cents=total,
            planned_cost_cents=cost,
            due_at=timestamp(row.get("deadline")),
            archived=row.get("archived") is True,
            notes=text(row.get("notes"), 4000, required=False) or "",
        )
        unit, remainder = divmod(total, int(quantity))
        for units, unit_price in ((int(quantity) - remainder, unit), (remainder, unit + 1)):
            if units:
                self.scope.add(
                    t.items,
                    order_id=order_id,
                    name=title,
                    quantity=units,
                    unit_price_cents=unit_price,
                    technical={},
                )
        for field, collection in [("printerId", "printers"), ("materialId", "materials")]:
            if row.get(field) and str(row[field]) not in self.ids[collection]:
                self.report(
                    "orders", f"source:{len(self.ids['orders'])}", f"unresolved_{collection}_reference"
                )
        self.totals["order_total_cents"] += total
        self.totals["planned_cost_cents"] += cost

    def map_transactions(self, legacy_id, row):
        value = cents(row.get("amount"))
        if not value:
            return
        linked = str(row.get("orderId"))
        order_id = self.ids["orders"].get(linked)
        if row.get("orderId") and order_id is None:
            self.report(
                "transactions",
                f"source:{self.counts['archived:transactions']}",
                "unresolved_order_reference",
            )
            return
        category = row.get("category")
        if row.get("type") == "income" and order_id:
            order = self.scope.get(t.orders, order_id)
            if self.paid[linked] + value > order["total_cents"]:
                self.report(
                    "transactions",
                    f"source:{self.counts['archived:transactions']}",
                    "payments_exceed_order",
                )
                return
            self.add(
                t.payments,
                "transactions",
                legacy_id,
                row,
                order_id=order_id,
                amount_cents=value,
                kind="payment",
                reference=f"legacy-{self.record_id('transactions', legacy_id)}",
            )
            self.paid[linked] += value
            self.totals["payments_cents"] += value
        elif row.get("type") == "expense" and category != "reserve":
            kind = {"materials": "material", "labor": "labor", "electricity": "machine"}.get(
                category, "other"
            )
            self.add(
                t.expenses,
                "transactions",
                legacy_id,
                row,
                order_id=order_id,
                amount_cents=value,
                kind=kind,
                description=text(row.get("description"), 250, required=False) or "Legacy expense",
            )
            self.totals["expenses_cents"] += value
        else:
            self.report(
                "transactions",
                f"source:{self.counts['archived:transactions']}",
                "archived_without_ledger_mapping",
            )
            self.totals["unclassified_cents"] += value

    def map_members(self):
        # The manifest is prepared from verified Firebase UIDs. Legacy roles alone never grant access.
        mandate = self.snapshot.get("memberships", [])
        source_org = self.source.rsplit("/", 1)[-1] if "/" in self.source else None
        users = {
            str(row["id"]): row
            for row in self.organization.get("users", [])
            if isinstance(row, dict) and "id" in row
        }
        if not isinstance(mandate, list):
            self.report("memberships", "collection", "expected_array")
            return
        for index, row in enumerate(mandate):
            if not isinstance(row, dict):
                self.report("memberships", f"row:{index}", "invalid_membership_mapping")
                continue
            uid, role = row.get("uid"), row.get("role")
            user = users.get(uid) if isinstance(uid, str) else None
            if (
                not user
                or not uid
                or len(uid) > 128
                or role not in ("admin", "manager", "operator", "customer")
                or not isinstance(row.get("active"), bool)
            ):
                self.report("memberships", f"row:{index}", "invalid_membership_mapping")
                continue
            if source_org and user.get("orgId") != source_org:
                self.report("memberships", f"row:{index}", "legacy_org_mismatch")
                continue
            existing = self.scope.one(t.members, t.members.c.uid == uid)
            if existing:
                self.report("memberships", f"row:{index}", "existing_membership_preserved")
                continue
            self.scope.add(
                t.members, uid=uid, role=role, active=row["active"] and user.get("active") is True
            )
            self.counts["imported:memberships"] += 1

    def verify(self):
        for table, columns in [
            (t.orders, {"order_total_cents": "total_cents", "planned_cost_cents": "planned_cost_cents"}),
            (t.payments, {"payments_cents": "amount_cents"}),
            (t.expenses, {"expenses_cents": "amount_cents"}),
        ]:
            collection = table.name if table is t.orders else "transactions"
            ids = list(self.ids[collection].values())
            for key, column in columns.items():
                actual = self.scope.conn.scalar(
                    sa.select(sa.func.coalesce(sa.func.sum(table.c[column]), 0)).where(
                        self.scope.filter(table),
                        table.c.id.in_(ids),
                    )
                )
                if actual != self.totals[key]:
                    self.report(collection, "sum", f"integrity_{key}")
        for unit in sorted(set(UNITS.values())):
            expected = self.totals[f"opening_stock_{unit}"]
            actual = self.scope.conn.scalar(
                sa.select(sa.func.coalesce(sa.func.sum(t.materials.c.on_hand), 0)).where(
                    self.scope.filter(t.materials),
                    t.materials.c.id.in_(self.ids["materials"].values()),
                    t.materials.c.unit == unit,
                )
            )
            if actual != expected:
                self.report("materials", "sum", "integrity_opening_stock")


def migrate(db, slug, snapshot, *, apply=False, accept_discrepancies=False):
    with db.connect() as conn, conn.begin() as tx:
        check_db_role(conn)
        studio_id = conn.scalar(sa.select(t.studios.c.id).where(t.studios.c.slug == slug))
        if studio_id is None:
            raise ValueError("target studio not found")
        lock_studio_key(conn, studio_id)
        set_tenant(conn, studio_id)
        importer = Importer(Scope(conn, studio_id, "legacy-import"), snapshot)
        status = importer.import_all()
        blocked = status == "conflict" or any(
            issue["code"].startswith("integrity_") for issue in importer.issues
        )
        blocked |= bool(importer.issues and not accept_discrepancies)
        committed = apply and not blocked and status == "processed"
        if not committed:
            tx.rollback()
        return {
            "status": status,
            "committed": committed,
            "blocked": blocked,
            "counts": dict(importer.counts),
            "totals": dict(importer.totals),
            "discrepancies": importer.issues,
        }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("--studio", required=True)
    parser.add_argument("--report", type=Path)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--confirm-target")
    parser.add_argument("--accept-discrepancies", action="store_true")
    options = parser.parse_args()
    if options.apply and options.confirm_target != options.studio:
        parser.error("--apply requires --confirm-target with the same studio slug")
    try:
        snapshot = json.loads(options.snapshot.read_text())
        db = Config().database()
        output = options.report.open("x", encoding="utf-8") if options.report else nullcontext(None)
        with output as report:
            result = migrate(
                db,
                options.studio,
                snapshot,
                apply=options.apply,
                accept_discrepancies=options.accept_discrepancies,
            )
            rendered = json.dumps(result, default=str, ensure_ascii=False, indent=2) + "\n"
            if report:
                report.write(rendered)
            else:
                print(rendered, end="")
    except (KeyError, OSError, ValueError, sa.exc.SQLAlchemyError) as error:
        parser.exit(
            2, f"Import failed ({type(error).__name__}). Verify snapshot and database configuration.\n"
        )
    if result["blocked"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
