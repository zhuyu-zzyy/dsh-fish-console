"""Scoped data use and a durable once-per-input appraisal / expression checkpoint."""
from alembic import op
import sqlalchemy as sa

revision = "0012_emotion_dialogue"
down_revision = "0011_emotion_console"
branch_labels = depends_on = None
GRANTS, PINS = "fish_emotion_uses", "fish_emotion_run_pins"


def upgrade():
    conn = op.get_bind()
    tables = set(sa.inspect(conn).get_table_names(schema=conn.scalar(sa.text("SELECT current_schema()"))))
    saved = {n + "_saved" for n in (GRANTS, PINS)}
    if tables & saved:
        if not saved <= tables or {GRANTS, PINS} & tables:
            raise RuntimeError("Incomplete emotion dialogue archive")
        for name in (GRANTS, PINS):
            op.rename_table(name + "_saved", name)
        return
    op.create_table(GRANTS, sa.Column("stamp", sa.String, primary_key=True),
                    sa.Column("revision", sa.Integer, nullable=False),
                    sa.Column("since", sa.DateTime(timezone=True), nullable=False),
                    sa.Column("uses", sa.JSON, nullable=False))
    op.create_table(PINS, sa.Column("run_id", sa.BigInteger, sa.ForeignKey("reply_runs.id"), primary_key=True),
                    sa.Column("stamp", sa.String, sa.ForeignKey(GRANTS + ".stamp"), nullable=False),
                    sa.Column("grant_revision", sa.Integer, nullable=False),
                    sa.Column("engine_revision", sa.Integer, nullable=False), sa.Column("done", sa.Boolean, nullable=False),
                    sa.Column("snapshot", sa.JSON), sa.Column("appraisal", sa.JSON))


def downgrade():
    for name in (PINS, GRANTS):
        op.rename_table(name, name + "_saved")
