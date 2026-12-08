"""Independent preference memory. Park consent, tombstones and archives together on rollback."""

from alembic import op
import sqlalchemy as sa

revision = "0008_preference_memory"
down_revision = "0007_desktop_pet"
branch_labels = depends_on = None
tables = (
    "fish_memory_grants",
    "fish_preferences",
    "fish_memory_exposures",
    "fish_memory_backups",
    "fish_memory_backup_schedule",
    "fish_memory_origins",
    "fish_memory_evidence",
)


def upgrade():
    conn = op.get_bind()
    schema = conn.scalar(sa.text("SELECT current_schema()"))
    if sa.inspect(conn).has_table(tables[0] + "_saved", schema=schema):
        for table in tables:
            op.rename_table(table + "_saved", table)
        return
    stamp = sa.DateTime(timezone=True)

    def col(name, kind=sa.Text, **opts):
        return sa.Column(name, kind, nullable=False, **opts)

    op.create_table(
        tables[0],
        col("id", primary_key=True),
        sa.Column(
            "room_id", sa.BigInteger, sa.ForeignKey("fish_sessions.room_id"), nullable=False, index=True
        ),
        col("workspace"),
        col("principal"),
        col("role"),
        col("generation", sa.Integer),
        col("revision", sa.Integer),
        col("active", sa.Boolean),
        col("permissions", sa.JSON),
        col("since", stamp),
        col("starts", sa.JSON),
        sa.Column("ended", stamp),
    )
    op.create_table(
        tables[1],
        col("id", primary_key=True),
        col("scope", index=True),
        col("fingerprint"),
        col("kind"),
        col("value"),
        col("state"),
        col("version", sa.Integer),
        col("source", sa.JSON),
        col("created", stamp),
        col("updated", stamp),
        sa.UniqueConstraint("scope", "fingerprint"),
    )
    op.create_table(
        tables[2],
        sa.Column("run_id", sa.BigInteger, sa.ForeignKey("reply_runs.id"), primary_key=True),
        sa.Column("preference_id", sa.Text, sa.ForeignKey("fish_preferences.id"), primary_key=True),
        col("version", sa.Integer),
        col("grant_revision", sa.Integer),
    )
    op.create_table(
        tables[3],
        col("id", primary_key=True),
        col("created", stamp),
        col("reason"),
        col("digest"),
        col("content", sa.LargeBinary),
        sa.Column("rollback_state", sa.JSON),
    )
    op.create_table(
        tables[4],
        col("id", sa.Integer, primary_key=True, autoincrement=False),
        col("revision", sa.Integer),
        col("days", sa.Integer),
        sa.Column("recipient", sa.JSON),
        sa.Column("due", stamp),
    )
    op.create_table(tables[5], col("id", primary_key=True), col("document", sa.JSON))
    op.create_table(
        tables[6],
        sa.Column("run_id", sa.BigInteger, sa.ForeignKey("reply_runs.id"), primary_key=True),
        sa.Column("preference_id", sa.Text, sa.ForeignKey("fish_preferences.id"), nullable=False),
    )
    op.execute("INSERT INTO fish_memory_backup_schedule (id, revision, days) VALUES (1,1,0)")


def downgrade():
    for table in reversed(tables):
        op.rename_table(table, table + "_saved")
