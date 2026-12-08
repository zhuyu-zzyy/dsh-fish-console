"""Program-managed affect. Preserve new events and live chats across a downgrade."""
from alembic import op
import sqlalchemy as sa

revision = "0010_emotion_engine"
down_revision = "0009_companion_perception"
branch_labels = depends_on = None
TABLES = ("fish_emotion_profiles", "fish_emotion_states", "fish_emotion_events")


def upgrade():
    db = op.get_bind()
    existing = set(sa.inspect(db).get_table_names(schema=db.scalar(sa.text("select current_schema()"))))
    saved = {table + "_saved" for table in TABLES}
    if saved & existing:
        if not saved <= existing or existing.intersection(TABLES):
            raise RuntimeError("Incomplete saved emotion tables; verify the recovery bundle")
        for table in TABLES:
            op.rename_table(table + "_saved", table)
        return

    op.create_table(TABLES[0],
        sa.Column("role_id", sa.String, sa.ForeignKey("fish_roles.id"), primary_key=True),
        sa.Column("revision", sa.Integer, nullable=False),
        sa.Column("traits", sa.JSON, nullable=False))
    op.create_table(TABLES[1],
        sa.Column("id", sa.BigInteger, primary_key=True),
        sa.Column("agent_id", sa.String, sa.ForeignKey("fish_agents.id"), nullable=False),
        sa.Column("role_id", sa.String, sa.ForeignKey("fish_emotion_profiles.role_id"), nullable=False),
        sa.Column("workspace_id", sa.String, sa.ForeignKey("fish_workspaces.id"), nullable=False),
        sa.Column("room_id", sa.BigInteger, sa.ForeignKey("fish_sessions.room_id"), nullable=False),
        sa.Column("audience", sa.String, nullable=False),
        sa.Column("owner_generation", sa.Integer, nullable=False),
        sa.Column("revision", sa.Integer, nullable=False),
        sa.Column("anchor", sa.JSON, nullable=False),
        sa.UniqueConstraint("agent_id", "role_id", "workspace_id", "room_id", "audience",
                            "owner_generation", name="uq_fish_emotion_scope"))
    op.create_table(TABLES[2],
        sa.Column("state_id", sa.BigInteger, sa.ForeignKey("fish_emotion_states.id"), primary_key=True),
        sa.Column("event_id", sa.Uuid, primary_key=True),
        sa.Column("kind", sa.String, nullable=False),
        sa.Column("intensity", sa.Float, nullable=False),
        sa.Column("occurred_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("applied_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("revision", sa.Integer, nullable=False),
        sa.Column("profile_revision", sa.Integer, nullable=False),
        sa.Column("outcome", sa.JSON, nullable=False),
        sa.UniqueConstraint("state_id", "revision", name="uq_fish_emotion_event_revision"),
        sa.CheckConstraint("intensity BETWEEN 0 AND 1", name="ck_fish_emotion_intensity"))


def downgrade():
    for table in reversed(TABLES):
        op.rename_table(table, table + "_saved")
