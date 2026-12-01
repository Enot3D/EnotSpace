"""add engineering profiles and jobs."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0002"
down_revision = "0001"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("requests", sa.Column("auto_slicing_allowed", sa.Boolean()))
    op.create_table(
        "engineering_profiles",
        sa.Column("studio_id", sa.Uuid(), nullable=False),
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False
        ),
        sa.Column("kind", sa.String(length=12), nullable=False),
        sa.Column("code", sa.String(length=48), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("active", sa.Boolean(), nullable=False),
        sa.Column("data", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("actor", sa.String(length=128), nullable=False),
        sa.CheckConstraint(
            "kind IN ('printer','material','tariff') AND version > 0",
            name=op.f("ck_engineering_profiles_kind_version"),
        ),
        sa.ForeignKeyConstraint(
            ["studio_id"], ["studios.id"], name=op.f("fk_engineering_profiles_studio_id_studios")
        ),
        sa.PrimaryKeyConstraint("studio_id", "id", name=op.f("pk_engineering_profiles")),
        sa.UniqueConstraint(
            "studio_id", "kind", "code", "version", name=op.f("uq_engineering_profiles_studio_id")
        ),
    )
    op.create_table(
        "engineering_jobs",
        sa.Column("studio_id", sa.Uuid(), nullable=False),
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False
        ),
        sa.Column("request_id", sa.Uuid(), nullable=False),
        sa.Column("asset_id", sa.Uuid(), nullable=True),
        sa.Column("actor", sa.String(length=128), nullable=False),
        sa.Column("kind", sa.String(length=12), nullable=False),
        sa.Column("state", sa.String(length=12), nullable=False),
        sa.Column("input", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("result", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column(
            "available_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False
        ),
        sa.Column("lease_id", sa.Uuid(), nullable=True),
        sa.Column("attempts", sa.Integer(), server_default="0", nullable=False),
        sa.Column("error", sa.String(length=80), nullable=True),
        sa.CheckConstraint(
            "kind IN ('analyze','calculate','manual')", name=op.f("ck_engineering_jobs_kind")
        ),
        sa.CheckConstraint(
            "state IN ('queued','running','done','review','failed','cancelled') AND attempts >= 0",
            name=op.f("ck_engineering_jobs_state"),
        ),
        sa.ForeignKeyConstraint(
            ["studio_id", "asset_id"], ["assets.studio_id", "assets.id"], name="fk_asset_id_assets"
        ),
        sa.ForeignKeyConstraint(
            ["studio_id", "request_id"],
            ["requests.studio_id", "requests.id"],
            name="fk_request_id_requests",
        ),
        sa.ForeignKeyConstraint(
            ["studio_id"], ["studios.id"], name=op.f("fk_engineering_jobs_studio_id_studios")
        ),
        sa.PrimaryKeyConstraint("studio_id", "id", name=op.f("pk_engineering_jobs")),
    )
    op.create_index(
        "ix_engineering_jobs_claim",
        "engineering_jobs",
        ["studio_id", "state", "available_at"],
        unique=False,
    )
    op.create_index(
        "ix_engineering_jobs_request_id", "engineering_jobs", ["studio_id", "request_id"], unique=False
    )

    policy = "studio_id = NULLIF(current_setting('enot.studio_id', true), '')::uuid"
    for name, rights in (
        ("engineering_profiles", "SELECT, INSERT"),
        ("engineering_jobs", "SELECT, INSERT, UPDATE"),
    ):
        op.execute(f"ALTER TABLE {name} ENABLE ROW LEVEL SECURITY")
        op.execute(f"ALTER TABLE {name} FORCE ROW LEVEL SECURITY")
        op.execute(f"CREATE POLICY tenant_scope ON {name} USING ({policy}) WITH CHECK ({policy})")
        op.execute(f"GRANT {rights} ON {name} TO enot_runtime")


def downgrade():
    op.drop_column("requests", "auto_slicing_allowed")
    op.drop_index("ix_engineering_jobs_request_id", table_name="engineering_jobs")
    op.drop_index("ix_engineering_jobs_claim", table_name="engineering_jobs")
    op.drop_table("engineering_jobs")
    op.drop_table("engineering_profiles")
