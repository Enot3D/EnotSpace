"""Allow customer-only request drafts."""

from alembic import op

revision = "0005"
down_revision = "0004"
branch_labels = None
depends_on = None

SUBMITTED = "status IN ('received','review','offered','accepted','rejected')"


def upgrade():
    op.drop_constraint(op.f("ck_requests_status"), "requests", type_="check")
    op.create_check_constraint(
        op.f("ck_requests_status"), "requests", f"status = 'draft' OR {SUBMITTED}"
    )


def downgrade():
    op.drop_constraint(op.f("ck_requests_status"), "requests", type_="check")
    op.create_check_constraint(op.f("ck_requests_status"), "requests", SUBMITTED)
