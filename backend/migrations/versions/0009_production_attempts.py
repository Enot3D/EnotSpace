"""Track measured production and one follow-up attempt per failed job."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "0009"
down_revision = "0008"
branch_labels = None
depends_on = None

TABLE = "production_jobs"


def upgrade():
    op.add_column(TABLE, sa.Column("retry_of", sa.Uuid()))
    op.add_column(TABLE, sa.Column("actual_seconds", sa.Integer()))
    op.add_column(TABLE, sa.Column("actual_labor_minutes", sa.Integer()))
    op.add_column(TABLE, sa.Column("cost_rates", JSONB, nullable=False, server_default="{}"))
    op.create_foreign_key(
        "fk_retry_of_production_jobs", TABLE, TABLE, ["studio_id", "retry_of"], ["studio_id", "id"]
    )
    op.create_unique_constraint(op.f("uq_production_jobs_studio_id"), TABLE, ["studio_id", "retry_of"])


def downgrade():
    op.drop_constraint(op.f("uq_production_jobs_studio_id"), TABLE, type_="unique")
    op.drop_constraint("fk_retry_of_production_jobs", TABLE, type_="foreignkey")
    for name in ("cost_rates", "actual_labor_minutes", "actual_seconds", "retry_of"):
        op.drop_column(TABLE, name)
