"""Add individual inventory, without rewriting aggregate balances or financial history."""

from alembic import op

from enot import schema

revision = "0011"
down_revision = "0010"
branch_labels = None
depends_on = None

TABLES = (
    schema.inventory_suppliers,
    schema.inventory_templates,
    schema.inventory_receipts,
    schema.inventory_units,
    schema.inventory_photos,
    schema.inventory_assignments,
    schema.inventory_movements,
    schema.inventory_allocations,
    schema.inventory_minimums,
)


def upgrade():
    for table in TABLES:
        table.create(op.get_bind())
        name = table.name
        op.execute(f"ALTER TABLE {name} ENABLE ROW LEVEL SECURITY")
        op.execute(f"ALTER TABLE {name} FORCE ROW LEVEL SECURITY")
        scope = "studio_id = NULLIF(current_setting('enot.studio_id', true), '')::uuid"
        op.execute(f"CREATE POLICY tenant_scope ON {name} USING ({scope}) WITH CHECK ({scope})")
        op.execute(f"GRANT SELECT, INSERT, UPDATE, DELETE ON {name} TO enot_runtime")


def downgrade():
    for table in reversed(TABLES):
        table.drop(op.get_bind())
