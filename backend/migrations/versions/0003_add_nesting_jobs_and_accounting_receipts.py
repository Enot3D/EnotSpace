"""add nesting jobs and accounting receipts."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0003"
down_revision = "0002"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "nesting_receipts",
        sa.Column("studio_id", sa.Uuid(), nullable=False),
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False
        ),
        sa.Column("batch_id", sa.Uuid(), nullable=False),
        sa.Column("plate_no", sa.Integer(), nullable=False),
        sa.Column("option", sa.String(length=64), nullable=False),
        sa.Column("material_id", sa.Uuid(), nullable=False),
        sa.Column("movement_id", sa.Uuid(), nullable=False),
        sa.Column("input", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("result", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.CheckConstraint(
            "plate_no >= 0 AND plate_no < 100", name=op.f("ck_nesting_receipts_plate_no")
        ),
        sa.ForeignKeyConstraint(
            ["studio_id", "batch_id"],
            ["engineering_jobs.studio_id", "engineering_jobs.id"],
            name="fk_batch_id_engineering_jobs",
        ),
        sa.ForeignKeyConstraint(
            ["studio_id", "material_id"],
            ["materials.studio_id", "materials.id"],
            name="fk_material_id_materials",
        ),
        sa.ForeignKeyConstraint(
            ["studio_id", "movement_id"],
            ["stock_movements.studio_id", "stock_movements.id"],
            name="fk_movement_id_stock_movements",
        ),
        sa.ForeignKeyConstraint(
            ["studio_id"], ["studios.id"], name=op.f("fk_nesting_receipts_studio_id_studios")
        ),
        sa.PrimaryKeyConstraint("studio_id", "id", name=op.f("pk_nesting_receipts")),
        sa.UniqueConstraint(
            "studio_id", "batch_id", "plate_no", name=op.f("uq_nesting_receipts_studio_id")
        ),
        sa.UniqueConstraint("studio_id", "movement_id", name="uq_nesting_receipts_movement"),
    )
    op.create_table(
        "nesting_receipt_items",
        sa.Column("studio_id", sa.Uuid(), nullable=False),
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False
        ),
        sa.Column("receipt_id", sa.Uuid(), nullable=False),
        sa.Column("item_id", sa.Uuid(), nullable=False),
        sa.Column("quantity", sa.Integer(), nullable=False),
        sa.CheckConstraint("quantity > 0", name=op.f("ck_nesting_receipt_items_quantity")),
        sa.ForeignKeyConstraint(
            ["studio_id", "item_id"],
            ["order_items.studio_id", "order_items.id"],
            name="fk_item_id_order_items",
        ),
        sa.ForeignKeyConstraint(
            ["studio_id", "receipt_id"],
            ["nesting_receipts.studio_id", "nesting_receipts.id"],
            name="fk_receipt_id_nesting_receipts",
        ),
        sa.ForeignKeyConstraint(
            ["studio_id"], ["studios.id"], name=op.f("fk_nesting_receipt_items_studio_id_studios")
        ),
        sa.PrimaryKeyConstraint("studio_id", "id", name=op.f("pk_nesting_receipt_items")),
        sa.UniqueConstraint(
            "studio_id", "receipt_id", "item_id", name="uq_nesting_receipt_items_receipt_item"
        ),
    )
    op.create_index(
        "ix_nesting_receipt_items_item", "nesting_receipt_items", ["studio_id", "item_id"], unique=False
    )

    constraint = op.f("ck_engineering_jobs_kind")
    op.drop_constraint(constraint, "engineering_jobs", type_="check")
    op.alter_column("engineering_jobs", "request_id", existing_type=sa.Uuid(), nullable=True)
    op.create_check_constraint(
        constraint,
        "engineering_jobs",
        "(kind = 'nest' AND request_id IS NULL AND asset_id IS NULL) OR "
        "(kind IN ('analyze','calculate','manual') AND request_id IS NOT NULL)",
    )
    policy = "studio_id = NULLIF(current_setting('enot.studio_id', true), '')::uuid"
    for table in ("nesting_receipts", "nesting_receipt_items"):
        op.execute(f"ALTER TABLE {table} ENABLE ROW LEVEL SECURITY")
        op.execute(f"ALTER TABLE {table} FORCE ROW LEVEL SECURITY")
        op.execute(f"CREATE POLICY tenant_scope ON {table} USING ({policy}) WITH CHECK ({policy})")
        op.execute(f"GRANT SELECT, INSERT ON {table} TO enot_runtime")


def downgrade():
    op.alter_column("engineering_jobs", "request_id", existing_type=sa.Uuid(), nullable=False)
    constraint = op.f("ck_engineering_jobs_kind")
    op.drop_constraint(constraint, "engineering_jobs", type_="check")
    op.create_check_constraint(
        constraint, "engineering_jobs", "kind IN ('analyze','calculate','manual')"
    )
    op.drop_index("ix_nesting_receipt_items_item", table_name="nesting_receipt_items")
    op.drop_table("nesting_receipt_items")
    op.drop_table("nesting_receipts")
