"""Store coarse routing decisions and owner-scoped quiet periods; preserve historical deliveries."""
from alembic import op
import sqlalchemy as sa

revision = "0014_companion_routing"
down_revision = "0013_companion_topics"
branch_labels = depends_on = None
QUIET, JOURNAL = "fish_owner_quiet_periods", "fish_routing_decisions"


def upgrade():
    bind = op.get_bind()
    tables = set(sa.inspect(bind).get_table_names(schema=bind.scalar(sa.text("select current_schema()"))))
    if any(name + "_saved" in tables for name in (QUIET, JOURNAL)):
        for name in (QUIET, JOURNAL):
            op.rename_table(name + "_saved", name)
        return
    op.create_table(QUIET, sa.Column("owner", sa.String, primary_key=True),
                    sa.Column("generation", sa.Integer, primary_key=True),
                    sa.Column("until", sa.DateTime(timezone=True), nullable=False))
    op.create_table(JOURNAL, sa.Column("id", sa.BigInteger, primary_key=True),
                    sa.Column("recorded", sa.DateTime(timezone=True), nullable=False),
                    sa.Column("phase", sa.String, nullable=False), sa.Column("task_id", sa.String),
                    sa.Column("revision", sa.Integer, nullable=False), sa.Column("policy", sa.String, nullable=False),
                    sa.Column("channel", sa.String), sa.Column("reason", sa.String, nullable=False),
                    sa.Column("summary", sa.JSON, nullable=False))


def downgrade():
    # The earlier scheduler cannot enforce global cooldown, DND or a smart route. Quiesce
    # future dispatch without altering channel receipts, messages or completed interactions.
    op.execute("UPDATE fish_companion_tasks SET state=CASE WHEN state IN ('dispatching','pet_pending') "
               "THEN 'unknown' ELSE 'cancelled' END, error='routing_rollback' "
               "WHERE state IN ('pending','reasoning','dispatching','pet_pending')")
    op.execute("""UPDATE fish_companion_policy SET revision=revision+1,
        options=(((options::jsonb - ARRAY['smart_qq','mac_activity','do_not_disturb','recent_minutes','busy_minutes'])
                 || jsonb_build_object('enabled',false,'idle',false,'target',
                 CASE WHEN options->>'target'='qq' THEN 'qq' ELSE 'pet' END))::json)""")
    for name in (JOURNAL, QUIET):
        op.rename_table(name, name + "_saved")

