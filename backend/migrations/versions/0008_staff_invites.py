"""Add expiring, single-use studio invitations."""

import sqlalchemy as sa
from alembic import op

revision = "0008"
down_revision = "0007"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "staff_invites",
        sa.Column("studio_id", sa.Uuid(), sa.ForeignKey("studios.id"), primary_key=True),
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column("created_by", sa.String(128), nullable=False),
        sa.Column("email", sa.String(254)),
        sa.Column("role", sa.String(16), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("used_at", sa.DateTime(timezone=True)),
        sa.Column("revoked_at", sa.DateTime(timezone=True)),
        sa.CheckConstraint("role IN ('admin','manager','operator')", name=op.f("ck_staff_invites_role")),
    )
    op.execute("ALTER TABLE staff_invites ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE staff_invites FORCE ROW LEVEL SECURITY")
    scope = "studio_id = NULLIF(current_setting('enot.studio_id', true), '')::uuid"
    op.execute(f"CREATE POLICY tenant_scope ON staff_invites USING ({scope}) WITH CHECK ({scope})")
    op.execute("GRANT SELECT, INSERT, UPDATE ON staff_invites TO enot_runtime")


def downgrade():
    op.drop_table("staff_invites")
