"""Durable proactive tasks, separate local-screen and image-egress grants."""

from alembic import op
import sqlalchemy as sa

revision = "0009_companion_perception"
down_revision = "0008_preference_memory"
branch_labels = depends_on = None
tables = ("fish_companion_policy", "fish_companion_tasks", "fish_perception_policy")


def upgrade():
    conn = op.get_bind()
    if sa.inspect(conn).has_table(
        tables[0] + "_saved", schema=conn.scalar(sa.text("select current_schema()"))
    ):
        for t in tables:
            op.rename_table(t + "_saved", t)
        return
    dt = sa.DateTime(timezone=True)

    def column(name, kind=sa.Text, **opts):
        return sa.Column(name, kind, nullable=False, **opts)

    for t in (tables[0], tables[2]):
        extras = [column("changed", dt, server_default=sa.func.now())] if t == tables[0] else []
        op.create_table(
            t,
            column("id", sa.Integer, primary_key=True, autoincrement=False),
            column("revision", sa.Integer),
            column("options", sa.JSON),
            sa.Column("owner", sa.Text),
            sa.Column("generation", sa.Integer),
            *extras,
        )
        op.execute("INSERT INTO " + t + " (id,revision,options) VALUES (1,1,'{}')")
    op.create_table(
        tables[1],
        column("id", primary_key=True),
        column("source_key", unique=True),
        column("kind"),
        column("target"),
        sa.Column("room_id", sa.BigInteger, sa.ForeignKey("rooms.id"), nullable=False),
        column("owner"),
        column("generation", sa.Integer),
        column("role"),
        column("policy_revision", sa.Integer),
        column("topic"),
        column("note"),
        column("state", index=True),
        column("due", dt, index=True),
        column("created", dt),
        sa.Column("dispatched", dt),
        sa.Column("run_id", sa.BigInteger, sa.ForeignKey("reply_runs.id"), unique=True),
        sa.Column("receipt", sa.JSON),
        sa.Column("error", sa.Text),
    )


def downgrade():
    for t in reversed(tables):
        op.rename_table(t, t + "_saved")
