"""Allow narrow, read-only workspace discovery without broadening tenant writes."""

from alembic import op

revision = "0006"
down_revision = "0005"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        CREATE POLICY discover_own_memberships ON members
        FOR SELECT TO enot_runtime
        USING (active AND role <> 'customer'
               AND uid = NULLIF(current_setting('enot.discovery_uid', true), ''))
    """)
    op.execute("""
        CREATE INDEX ix_members_discovery_uid ON members (uid)
        WHERE active AND role <> 'customer'
    """)
    op.execute("""
        CREATE POLICY discover_public_storefronts ON settings
        FOR SELECT TO enot_runtime
        USING (public AND current_setting('enot.discover_storefronts', true) = 'on')
    """)


def downgrade():
    op.execute("DROP POLICY discover_public_storefronts ON settings")
    op.execute("DROP INDEX ix_members_discovery_uid")
    op.execute("DROP POLICY discover_own_memberships ON members")
