"""Console policy, scoped presentation, reconstructible history and admin audit."""

from alembic import op
import sqlalchemy as sa

revision = "0011_emotion_console"
down_revision = "0010_emotion_engine"
branch_labels = depends_on = None
TABLES = (
    "fish_emotion_policy",
    "fish_emotion_scope_controls",
    "fish_emotion_checkpoints",
    "fish_emotion_console_audit",
)


def upgrade():
    conn = op.get_bind()
    tables = set(sa.inspect(conn).get_table_names(schema=conn.scalar(sa.text("SELECT current_schema()"))))
    archived = {name + "_saved" for name in TABLES}
    if tables & archived:
        if not archived <= tables or tables.intersection(TABLES):
            raise RuntimeError("Incomplete saved emotion console tables")
        for name in TABLES:
            op.rename_table(name + "_saved", name)
    else:
        instant = sa.DateTime(timezone=True)

        def col(name, type_, **kw):
            return sa.Column(name, type_, nullable=False, **kw)

        def state_fk(*, primary=False, nullable=False):
            return sa.Column(
                "state_id",
                sa.BigInteger,
                sa.ForeignKey("fish_emotion_states.id"),
                primary_key=primary,
                nullable=nullable,
            )

        op.create_table(
            TABLES[0],
            col("id", sa.Integer, primary_key=True, autoincrement=False),
            col("revision", sa.Integer),
            col("enabled", sa.Boolean),
            col("changed_at", instant),
        )
        op.execute("INSERT INTO fish_emotion_policy VALUES (1, 1, true, CURRENT_TIMESTAMP)")
        op.create_table(
            TABLES[1],
            state_fk(primary=True),
            col("revision", sa.Integer),
            col("share_summary", sa.Boolean),
            sa.Column("expression", sa.String),
            sa.Column("expires_at", instant),
        )
        op.create_table(
            TABLES[2],
            col("id", sa.BigInteger, primary_key=True),
            state_fk(),
            col("at", instant),
            col("anchor", sa.JSON),
            col("traits", sa.JSON),
            col("paused", sa.Boolean),
            col("kind", sa.String),
        )
        op.create_index("ix_fish_emotion_checkpoint_time", TABLES[2], ["state_id", "at", "id"])
        op.create_table(
            TABLES[3],
            col("id", sa.BigInteger, primary_key=True),
            sa.Column("role_id", sa.String, sa.ForeignKey("fish_roles.id"), nullable=False),
            state_fk(nullable=True),
            col("at", instant),
            col("action", sa.String),
            col("actor", sa.String),
            col("change", sa.JSON),
        )
    op.create_index(
        "ix_fish_emotion_event_time", "fish_emotion_events", ["state_id", "applied_at", "revision"]
    )
    # A1 stores event summaries, but only its latest anchor is exact. Never invent earlier axes.
    op.execute("""INSERT INTO fish_emotion_checkpoints (state_id,at,anchor,traits,paused,kind)
        SELECT s.id,(s.anchor->>'at')::timestamptz,s.anchor,p.traits,NOT control.enabled,'migration'
        FROM fish_emotion_states s JOIN fish_emotion_profiles p ON p.role_id=s.role_id
        CROSS JOIN fish_emotion_policy control WHERE s.revision>0 AND NOT EXISTS (
          SELECT 1 FROM fish_emotion_checkpoints c WHERE c.state_id=s.id
            AND c.anchor::jsonb=s.anchor::jsonb AND c.traits::jsonb=p.traits::jsonb
            AND c.at >= (s.anchor->>'at')::timestamptz)""")


def downgrade():
    op.drop_index("ix_fish_emotion_event_time", table_name="fish_emotion_events")
    for name in reversed(TABLES):
        op.rename_table(name, name + "_saved")
