"""Revocable browser sessions for the read-only monitor."""
from alembic import op
import sqlalchemy as sa

revision = "0003_monitor_sessions"
down_revision = "0002_qq"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table("monitor_sessions",
                    sa.Column("digest", sa.String(64), primary_key=True),
                    sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False))


def downgrade():
    op.drop_table("monitor_sessions")
