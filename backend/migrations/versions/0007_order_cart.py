"""Persist request positions and load studio names in one discovery query."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "0007"
down_revision = "0006"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("requests", sa.Column("positions", JSONB, server_default="[]", nullable=False))
    op.execute("CREATE INDEX ix_settings_public_name_studio ON settings (name, studio_id) WHERE public")
    op.execute("""
        CREATE POLICY discover_member_settings ON settings
        FOR SELECT TO enot_runtime
        USING (EXISTS (
            SELECT 1 FROM members
            WHERE members.studio_id = settings.studio_id AND members.active
              AND members.uid = NULLIF(current_setting('enot.discovery_uid', true), '')
              AND members.role <> 'customer'
        ))
    """)


def downgrade():
    op.execute("DROP POLICY discover_member_settings ON settings")
    op.drop_index("ix_settings_public_name_studio", table_name="settings")
    op.drop_column("requests", "positions")
