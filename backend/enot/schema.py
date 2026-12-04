from uuid import uuid4

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import JSONB

metadata = sa.MetaData(
    naming_convention={
        "ix": "ix_%(table_name)s_%(column_0_name)s",
        "uq": "uq_%(table_name)s_%(column_0_name)s",
        "ck": "ck_%(table_name)s_%(constraint_name)s",
        "fk": "fk_%(table_name)s_%(column_0_name)s_%(referred_table_name)s",
        "pk": "pk_%(table_name)s",
    }
)
C = sa.Column
U = sa.Uuid
TS = sa.DateTime(timezone=True)
MONEY = sa.BigInteger
QTY = sa.Numeric(16, 3)
TENANT_TABLES = []


def created():
    return C("created_at", TS, nullable=False, server_default=sa.func.now())


def revision():
    return C("revision", sa.Integer, nullable=False, server_default="0")


def check(sql, name):
    return sa.CheckConstraint(sql, name=name)


def ref(column, table):
    return sa.ForeignKeyConstraint(
        ["studio_id", column],
        [f"{table}.studio_id", f"{table}.id"],
        name=f"fk_{column}_{table}",
    )


def scoped(name, *columns):
    table = sa.Table(
        name,
        metadata,
        C("studio_id", U, sa.ForeignKey("studios.id"), primary_key=True),
        C("id", U, primary_key=True, default=uuid4),
        created(),
        *columns,
    )
    TENANT_TABLES.append(table)
    return table


studios = sa.Table(
    "studios",
    metadata,
    C("id", U, primary_key=True, default=uuid4),
    C("slug", sa.String(64), unique=True, nullable=False),
    C("created_by", sa.String(128), nullable=False, index=True),
    created(),
)
plans = sa.Table(
    "plans",
    metadata,
    C("code", sa.String(24), primary_key=True),
    C("name", sa.String(80), nullable=False),
    C("monthly_cents", MONEY, nullable=True),
    C("storage_bytes", sa.BigInteger, nullable=False),
    check("storage_bytes > 0 AND (monthly_cents IS NULL OR monthly_cents >= 0)", "limits"),
)
members = scoped(
    "members",
    C("uid", sa.String(128), nullable=False),
    C("role", sa.String(16), nullable=False),
    C("active", sa.Boolean, nullable=False, server_default=sa.true()),
    revision(),
    sa.UniqueConstraint("studio_id", "uid"),
    check("role IN ('owner','admin','manager','operator','customer')", "role"),
)
sa.Index(
    "ix_members_discovery_uid",
    members.c.uid,
    postgresql_where=sa.and_(members.c.active, members.c.role != "customer"),
)
staff_invites = scoped(
    "staff_invites",
    C("created_by", sa.String(128), nullable=False),
    C("email", sa.String(254)),
    C("role", sa.String(16), nullable=False),
    C("expires_at", TS, nullable=False),
    C("used_at", TS),
    C("revoked_at", TS),
    check("role IN ('admin','manager','operator')", "role"),
)
clients = scoped(
    "clients",
    C("uid", sa.String(128)),
    C("name", sa.String(160), nullable=False),
    C("contact", sa.String(254)),
    revision(),
    sa.UniqueConstraint("studio_id", "uid"),
)
settings = scoped(
    "settings",
    C("name", sa.String(100), nullable=False),
    C("description", sa.String(2000), nullable=False, server_default=""),
    C("contact", sa.String(254)),
    C("accent", sa.String(7)),
    C("logo_url", sa.String(500)),
    C("public", sa.Boolean, nullable=False, server_default=sa.false()),
    C("currency", sa.String(3), nullable=False, server_default="RUB"),
    revision(),
    sa.UniqueConstraint("studio_id"),
    check("currency = 'RUB'", "currency"),
)
sa.Index(
    "ix_settings_public_name_studio",
    settings.c.name,
    settings.c.studio_id,
    postgresql_where=settings.c.public,
)
subscriptions = scoped(
    "subscriptions",
    C("plan_code", sa.String(24), sa.ForeignKey("plans.code"), nullable=False),
    C("status", sa.String(16), nullable=False),
    C("ends_at", TS),
    revision(),
    sa.UniqueConstraint("studio_id"),
    check("status IN ('trial','active','expired')", "status"),
)
catalog = scoped(
    "catalog",
    C("name", sa.String(160), nullable=False),
    C("description", sa.String(2000), nullable=False, server_default=""),
    C("price_cents", MONEY),
    C("published", sa.Boolean, nullable=False, server_default=sa.false()),
    revision(),
    check("price_cents IS NULL OR price_cents >= 0", "price"),
)
requests = scoped(
    "requests",
    C("client_id", U, nullable=False),
    ref("client_id", "clients"),
    C("catalog_id", U),
    ref("catalog_id", "catalog"),
    C("kind", sa.String(16), nullable=False),
    C("status", sa.String(20), nullable=False, server_default="received"),
    C("priority", sa.String(16), nullable=False),
    C("load", sa.SmallInteger),
    C("detail", sa.SmallInteger),
    C("color", sa.String(48)),
    C("quantity", sa.Integer, nullable=False),
    C("positions", JSONB, nullable=False, server_default="[]"),
    C("comment", sa.String(4000), nullable=False),
    C("manual_review", sa.Boolean, nullable=False),
    C("auto_slicing_allowed", sa.Boolean),
    C("estimate_cents", MONEY),
    C("confirmed_cents", MONEY),
    C("due_at", TS),
    revision(),
    check("kind IN ('model','reference','catalog','brief')", "kind"),
    check("status IN ('draft','received','review','offered','accepted','rejected')", "status"),
    check("priority IN ('strength','appearance')", "priority"),
    check("quantity BETWEEN 1 AND 100000", "quantity"),
    check("load IS NULL OR load BETWEEN 0 AND 5", "load"),
    check("detail IS NULL OR detail BETWEEN 0 AND 5", "detail"),
    check(
        "(estimate_cents IS NULL OR estimate_cents >= 0) AND "
        "(confirmed_cents IS NULL OR confirmed_cents >= 0)",
        "amounts",
    ),
)
assets = scoped(
    "assets",
    C("request_id", U),
    ref("request_id", "requests"),
    C("uploaded_by", sa.String(128), nullable=False),
    C("filename", sa.String(180), nullable=False),
    C("format", sa.String(8), nullable=False),
    C("size_bytes", sa.BigInteger, nullable=False),
    C("sha256", sa.String(64), nullable=False),
    C("state", sa.String(16), nullable=False, server_default="uploading"),
    check("state IN ('uploading','pending','ready','rejected')", "state"),
    check("size_bytes > 0", "size"),
)
quotes = scoped(
    "quotes",
    C("request_id", U, nullable=False),
    ref("request_id", "requests"),
    C("version", sa.Integer, nullable=False),
    C("status", sa.String(16), nullable=False),
    C("total_cents", MONEY, nullable=False),
    C("planned_cost_cents", MONEY, nullable=False),
    C("expires_at", TS, nullable=False),
    C("due_at", TS, nullable=False),
    C("lines", JSONB, nullable=False),
    C("technical", JSONB, nullable=False),
    C("author_uid", sa.String(128), nullable=False),
    sa.UniqueConstraint("studio_id", "request_id", "version"),
    check("status IN ('offered','superseded','accepted')", "status"),
    check("total_cents >= 0 AND planned_cost_cents >= 0 AND version > 0", "amount"),
)
orders = scoped(
    "orders",
    C("request_id", U),
    ref("request_id", "requests"),
    C("quote_id", U),
    ref("quote_id", "quotes"),
    C("client_id", U),
    ref("client_id", "clients"),
    C("title", sa.String(160), nullable=False),
    C("status", sa.String(20), nullable=False),
    C("total_cents", MONEY, nullable=False),
    C("planned_cost_cents", MONEY, nullable=False),
    C("due_at", TS),
    C("notes", sa.String(4000), nullable=False, server_default=""),
    C("archived", sa.Boolean, nullable=False, server_default=sa.false()),
    revision(),
    sa.UniqueConstraint("studio_id", "request_id", name="uq_orders_request"),
    sa.UniqueConstraint("studio_id", "quote_id", name="uq_orders_quote"),
    check("total_cents >= 0 AND planned_cost_cents >= 0", "amount"),
    check(
        "status IN ('confirmed','planned','production','quality','ready','completed','cancelled')",
        "status",
    ),
)
items = scoped(
    "order_items",
    C("order_id", U, nullable=False),
    ref("order_id", "orders"),
    C("name", sa.String(160), nullable=False),
    C("quantity", sa.Integer, nullable=False),
    C("unit_price_cents", MONEY, nullable=False),
    C("technical", JSONB, nullable=False),
    check("quantity > 0 AND unit_price_cents >= 0", "amount"),
)
printers = scoped(
    "printers",
    C("name", sa.String(160), nullable=False),
    C("technology", sa.String(20), nullable=False),
    C("state", sa.String(16), nullable=False),
    C("profile", JSONB, nullable=False),
    revision(),
    check("state IN ('available','maintenance','retired')", "state"),
)
jobs = scoped(
    "production_jobs",
    C("order_id", U, nullable=False),
    ref("order_id", "orders"),
    C("printer_id", U, nullable=False),
    ref("printer_id", "printers"),
    C("status", sa.String(16), nullable=False, server_default="queued"),
    C("scheduled_at", TS),
    C("started_at", TS),
    C("finished_at", TS),
    C("profile", JSONB, nullable=False),
    C("retry_of", U),
    ref("retry_of", "production_jobs"),
    C("actual_seconds", sa.Integer),
    C("actual_labor_minutes", sa.Integer),
    C("cost_rates", JSONB, nullable=False, server_default="{}"),
    sa.UniqueConstraint("studio_id", "retry_of"),
    revision(),
    check("status IN ('queued','running','quality','done','failed','cancelled')", "status"),
)
sa.Index(
    "uq_production_jobs_running_printer",
    jobs.c.studio_id,
    jobs.c.printer_id,
    unique=True,
    postgresql_where=jobs.c.status == "running",
)
materials = scoped(
    "materials",
    C("name", sa.String(160), nullable=False),
    C("unit", sa.String(16), nullable=False),
    C("on_hand", QTY, nullable=False, server_default="0"),
    C("reserved", QTY, nullable=False, server_default="0"),
    C("unit_cost_cents", MONEY, nullable=False, server_default="0"),
    revision(),
    check("unit IN ('g','ml','pcs')", "unit"),
    check("on_hand >= reserved AND reserved >= 0 AND unit_cost_cents >= 0", "balance"),
)
reservations = scoped(
    "reservations",
    C("job_id", U, nullable=False),
    ref("job_id", "production_jobs"),
    C("material_id", U, nullable=False),
    ref("material_id", "materials"),
    C("remaining", QTY, nullable=False),
    C("consumed", QTY, nullable=False, server_default="0"),
    C("unit_cost_cents", MONEY, nullable=False),
    sa.UniqueConstraint("studio_id", "job_id", "material_id"),
    check("remaining >= 0 AND consumed >= 0 AND unit_cost_cents >= 0", "amount"),
)
movements = scoped(
    "stock_movements",
    C("material_id", U, nullable=False),
    ref("material_id", "materials"),
    C("job_id", U),
    ref("job_id", "production_jobs"),
    C("quantity", QTY, nullable=False),
    C("kind", sa.String(16), nullable=False),
    C("direction", sa.String(16)),
    C("actor", sa.String(128), nullable=False),
    check(
        "(kind = 'correction' AND direction IN ('increase','decrease')) OR "
        "(kind <> 'correction' AND direction IS NULL)",
        "direction",
    ),
    check("quantity > 0 AND kind IN ('receipt','reserve','consume','release','correction')", "quantity"),
)
payments = scoped(
    "payments",
    C("order_id", U, nullable=False),
    ref("order_id", "orders"),
    C("amount_cents", MONEY, nullable=False),
    C("kind", sa.String(16), nullable=False),
    C("reference", sa.String(120), nullable=False),
    sa.UniqueConstraint("studio_id", "reference"),
    check("amount_cents > 0 AND kind IN ('payment','refund')", "amount"),
)
expenses = scoped(
    "expenses",
    C("order_id", U),
    ref("order_id", "orders"),
    C("amount_cents", MONEY, nullable=False),
    C("kind", sa.String(16), nullable=False),
    C("description", sa.String(250), nullable=False),
    check("amount_cents >= 0 AND kind IN ('material','labor','machine','overhead','other')", "amount"),
)
notifications = scoped(
    "notifications",
    C("recipient_uid", sa.String(128)),
    C("kind", sa.String(64), nullable=False),
    C("resource_id", U, nullable=False),
    C("read_at", TS),
)
audit = scoped(
    "audit_events",
    C("actor", sa.String(128), nullable=False),
    C("action", sa.String(120), nullable=False),
    C("resource_id", U, nullable=False),
    C("detail", JSONB, nullable=False),
)
receipts = scoped(
    "command_receipts",
    C("actor", sa.String(128), nullable=False),
    C("key", sa.String(100), nullable=False),
    C("fingerprint", sa.String(64), nullable=False),
    C("response", JSONB, nullable=False),
    sa.UniqueConstraint("studio_id", "actor", "key"),
)
queue = scoped(
    "task_queue",
    C("asset_id", U, nullable=False),
    ref("asset_id", "assets"),
    C("kind", sa.String(20), nullable=False),
    C("state", sa.String(16), nullable=False, server_default="queued"),
    C("attempts", sa.Integer, nullable=False, server_default="0"),
    C("available_at", TS, nullable=False, server_default=sa.func.now()),
    C("lease_id", U),
    C("last_error", sa.String(48)),
    sa.UniqueConstraint("studio_id", "asset_id", "kind"),
    check("kind IN ('expire_upload','expire_unattached','validate','cleanup')", "kind"),
    check("state IN ('queued','running','done','failed') AND attempts >= 0", "state"),
)
legacy = scoped(
    "legacy_records",
    C("source", sa.String(96), nullable=False),
    C("collection", sa.String(64), nullable=False),
    C("legacy_id", sa.String(250), nullable=False),
    C("payload", JSONB, nullable=False),
    C("digest", sa.String(64), nullable=False),
    sa.UniqueConstraint("studio_id", "source", "collection", "legacy_id"),
)

for table, fields in [
    (requests, ("client_id", "created_at")),
    (orders, ("client_id", "created_at")),
    (assets, ("request_id",)),
    (items, ("order_id",)),
    (jobs, ("order_id", "status")),
    (jobs, ("scheduled_at",)),
    (movements, ("material_id", "created_at")),
    (payments, ("order_id",)),
    (expenses, ("order_id",)),
    (notifications, ("recipient_uid", "created_at")),
    (audit, ("created_at",)),
    (queue, ("state", "available_at")),
    (catalog, ("published", "created_at")),
]:
    sa.Index(
        f"ix_{table.name}_{'_'.join(fields)}", table.c.studio_id, *(table.c[field] for field in fields)
    )

engineering_profiles = scoped(
    "engineering_profiles",
    C("kind", sa.String(12), nullable=False),
    C("code", sa.String(48), nullable=False),
    C("version", sa.Integer, nullable=False),
    C("active", sa.Boolean, nullable=False),
    C("data", JSONB, nullable=False),
    C("actor", sa.String(128), nullable=False),
    sa.UniqueConstraint("studio_id", "kind", "code", "version"),
    check("kind IN ('printer','material','tariff') AND version > 0", "kind_version"),
)
engineering_jobs = scoped(
    "engineering_jobs",
    C("request_id", U),
    ref("request_id", "requests"),
    C("asset_id", U),
    ref("asset_id", "assets"),
    C("actor", sa.String(128), nullable=False),
    C("kind", sa.String(12), nullable=False),
    C("state", sa.String(12), nullable=False),
    C("input", JSONB, nullable=False),
    C("result", JSONB),
    C("available_at", TS, nullable=False, server_default=sa.func.now()),
    C("lease_id", U),
    C("attempts", sa.Integer, nullable=False, server_default="0"),
    C("error", sa.String(80)),
    check(
        "(kind = 'nest' AND request_id IS NULL AND asset_id IS NULL) OR "
        "(kind IN ('analyze','calculate','manual') AND request_id IS NOT NULL)",
        "kind",
    ),
    check(
        "state IN ('queued','running','done','review','failed','cancelled') AND attempts >= 0", "state"
    ),
)
sa.Index(
    "ix_engineering_jobs_claim",
    engineering_jobs.c.studio_id,
    engineering_jobs.c.state,
    engineering_jobs.c.available_at,
)
sa.Index("ix_engineering_jobs_request_id", engineering_jobs.c.studio_id, engineering_jobs.c.request_id)

nesting_receipts = scoped(
    "nesting_receipts",
    C("batch_id", U, nullable=False),
    ref("batch_id", "engineering_jobs"),
    C("plate_no", sa.Integer, nullable=False),
    C("option", sa.String(64), nullable=False),
    C("material_id", U, nullable=False),
    ref("material_id", "materials"),
    C("movement_id", U, nullable=False),
    ref("movement_id", "stock_movements"),
    C("input", JSONB, nullable=False),
    C("result", JSONB, nullable=False),
    sa.UniqueConstraint("studio_id", "batch_id", "plate_no"),
    sa.UniqueConstraint("studio_id", "movement_id", name="uq_nesting_receipts_movement"),
    check("plate_no >= 0 AND plate_no < 100", "plate_no"),
)
nesting_receipt_items = scoped(
    "nesting_receipt_items",
    C("receipt_id", U, nullable=False),
    ref("receipt_id", "nesting_receipts"),
    C("item_id", U, nullable=False),
    ref("item_id", "order_items"),
    C("quantity", sa.Integer, nullable=False),
    sa.UniqueConstraint(
        "studio_id", "receipt_id", "item_id", name="uq_nesting_receipt_items_receipt_item"
    ),
    check("quantity > 0", "quantity"),
)
sa.Index(
    "ix_nesting_receipt_items_item", nesting_receipt_items.c.studio_id, nesting_receipt_items.c.item_id
)

production_settings = scoped(
    "smart_production_settings",
    C("data", JSONB, nullable=False),
    revision(),
    sa.UniqueConstraint("studio_id"),
)
production_plans = scoped(
    "smart_production_plans",
    C("data", JSONB, nullable=False),
    C("signature", sa.String(64), nullable=False),
    C("confirmed_at", TS),
)
production_plates = scoped(
    "smart_production_plates",
    C("plan_id", U, nullable=False),
    ref("plan_id", "smart_production_plans"),
    C("batch_id", U, nullable=False),
    ref("batch_id", "engineering_jobs"),
    C("printer_id", U, nullable=False),
    ref("printer_id", "printers"),
    C("material_id", U, nullable=False),
    ref("material_id", "materials"),
    C("status", sa.String(16), nullable=False),
    C("start_at", TS, nullable=False),
    C("end_at", TS, nullable=False),
    C("actual_start", TS),
    C("actual_end", TS),
    C("reserved", QTY, nullable=False),
    C("unit_cost_cents", MONEY, nullable=False),
    C("data", JSONB, nullable=False),
    C("actual", JSONB),
    revision(),
    check("status IN ('queued','running','done','failed','cancelled')", "status"),
    check("start_at < end_at AND reserved >= 0", "valid"),
)
production_lines = scoped(
    "smart_production_lines",
    C("plate_id", U, nullable=False),
    ref("plate_id", "smart_production_plates"),
    C("order_id", U, nullable=False),
    ref("order_id", "orders"),
    C("item_id", U, nullable=False),
    ref("item_id", "order_items"),
    C("quantity", sa.Integer, nullable=False),
    sa.UniqueConstraint("studio_id", "plate_id", "item_id"),
    check("quantity > 0", "quantity"),
)
sa.Index(
    "ix_smart_production_plate_calendar",
    production_plates.c.studio_id,
    production_plates.c.printer_id,
    production_plates.c.status,
    production_plates.c.start_at,
)
sa.Index("ix_smart_production_line_order", production_lines.c.studio_id, production_lines.c.order_id)
sa.Index(
    "uq_smart_production_running_printer",
    production_plates.c.studio_id,
    production_plates.c.printer_id,
    unique=True,
    postgresql_where=production_plates.c.status == "running",
)


inventory_suppliers = scoped(
    "inventory_suppliers",
    C("name", sa.String(160), nullable=False),
    C("contact", sa.String(250)),
    C("notes", sa.String(1000)),
    sa.UniqueConstraint("studio_id", "name"),
)
inventory_templates = scoped(
    "inventory_templates",
    C("name", sa.String(160), nullable=False),
    C("data", JSONB, nullable=False),
    sa.UniqueConstraint("studio_id", "name"),
)
inventory_receipts = scoped(
    "inventory_receipts",
    C("supplier_id", U),
    ref("supplier_id", "inventory_suppliers"),
    C("purchased_on", sa.Date),
    C("reference", sa.String(160)),
    C("lines", JSONB, nullable=False),
)
inventory_units = scoped(
    "inventory_units",
    C("material_id", U, nullable=False),
    ref("material_id", "materials"),
    C("receipt_id", U),
    ref("receipt_id", "inventory_receipts"),
    C("category", sa.String(20), nullable=False),
    C("name", sa.String(160), nullable=False),
    C("brand", sa.String(120)),
    C("color", sa.String(100)),
    C("barcode", sa.String(100)),
    C("location", sa.String(160)),
    C("passport", JSONB, nullable=False),
    C("initial", QTY, nullable=False),
    C("on_hand", QTY, nullable=False),
    C("reserved", QTY, nullable=False, server_default="0"),
    C("purchase_cents", MONEY),
    revision(),
    check("category IN ('spool','resin_container')", "category"),
    check("initial > 0 AND on_hand >= reserved AND reserved >= 0", "balance"),
    check("purchase_cents >= 0", "cost"),
)
for key in ("material_id", "category", "brand", "color", "barcode", "location"):
    sa.Index(f"ix_inventory_units_studio_{key}", inventory_units.c.studio_id, inventory_units.c[key])
sa.Index(
    "ix_inventory_units_page",
    inventory_units.c.studio_id,
    inventory_units.c.created_at,
    inventory_units.c.id,
)

inventory_photos = scoped(
    "inventory_photos",
    C("unit_id", U, nullable=False),
    ref("unit_id", "inventory_units"),
    C("data", sa.LargeBinary, nullable=False),
    sa.UniqueConstraint("studio_id", "unit_id"),
)
inventory_assignments = scoped(
    "inventory_assignments",
    C("unit_id", U, nullable=False),
    ref("unit_id", "inventory_units"),
    C("printer_id", U, nullable=False),
    ref("printer_id", "printers"),
    C("slot", sa.String(40), nullable=False),
    C("actor", sa.String(128), nullable=False),
    C("ended_at", TS),
)
for name, columns in (
    ("unit", (inventory_assignments.c.unit_id,)),
    ("slot", (inventory_assignments.c.printer_id, inventory_assignments.c.slot)),
):
    sa.Index(
        f"uq_inventory_assignments_active_{name}",
        inventory_assignments.c.studio_id,
        *columns,
        unique=True,
        postgresql_where=inventory_assignments.c.ended_at.is_(None),
    )
sa.Index(
    "ix_inventory_assignments_history",
    inventory_assignments.c.studio_id,
    inventory_assignments.c.unit_id,
)

inventory_movements = scoped(
    "inventory_movements",
    C("unit_id", U, nullable=False),
    ref("unit_id", "inventory_units"),
    C("movement_id", U),
    ref("movement_id", "stock_movements"),
    C("plate_id", U),
    ref("plate_id", "smart_production_plates"),
    C("kind", sa.String(20), nullable=False),
    C("quantity", QTY, nullable=False),
    C("detail", JSONB, nullable=False),
    C("actor", sa.String(128), nullable=False),
)
sa.Index(
    "ix_inventory_movements_history",
    inventory_movements.c.studio_id,
    inventory_movements.c.unit_id,
    inventory_movements.c.created_at,
)

inventory_allocations = scoped(
    "inventory_allocations",
    C("unit_id", U, nullable=False),
    ref("unit_id", "inventory_units"),
    C("plate_id", U),
    ref("plate_id", "smart_production_plates"),
    C("job_id", U),
    ref("job_id", "production_jobs"),
    C("quantity", QTY, nullable=False),
    check("(plate_id IS NULL) <> (job_id IS NULL)", "source"),
    check("quantity > 0", "quantity"),
    sa.UniqueConstraint("studio_id", "plate_id", "unit_id", name="uq_inventory_allocations_plate_unit"),
    sa.UniqueConstraint("studio_id", "job_id", "unit_id", name="uq_inventory_allocations_job_unit"),
)
inventory_minimums = scoped(
    "inventory_minimums",
    C("material_id", U, nullable=False),
    ref("material_id", "materials"),
    C("minimum", QTY, nullable=False),
    check("minimum >= 0", "minimum"),
    sa.UniqueConstraint("studio_id", "material_id"),
)
