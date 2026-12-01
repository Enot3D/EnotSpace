"""Add an optional public storefront logo URL."""

import sqlalchemy as sa
from alembic import op

revision = "0004"
down_revision = "0003"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("settings", sa.Column("logo_url", sa.String(500), nullable=True))


def downgrade():
    op.drop_column("settings", "logo_url")
