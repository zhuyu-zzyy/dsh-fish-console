"""Owner topic metadata. Keep raw messages, receipts and archived associations across downgrades."""
from alembic import op
import sqlalchemy as sa

revision = "0013_companion_topics"
down_revision = "0012_emotion_dialogue"
branch_labels = depends_on = None
CONV, TOPIC, TURN = "fish_owner_conversations", "fish_companion_topics", "fish_companion_topic_turns"
WAIT_ARCHIVE = "fish_companion_wait_saved"


def upgrade():
    c = op.get_bind()
    tables = set(sa.inspect(c).get_table_names(schema=c.scalar(sa.text("select current_schema()"))))
    names = (CONV, TOPIC, TURN)
    if any(n + "_saved" in tables for n in names):
        if not all(n + "_saved" in tables and n not in tables for n in names):
            raise RuntimeError("Incomplete companion topic archive")
        for n in names:
            op.rename_table(n + "_saved", n)
        if WAIT_ARCHIVE in tables:
            # A policy edited by the older application takes precedence.
            op.execute(f"""UPDATE fish_companion_policy p
                SET options = (p.options::jsonb || jsonb_build_object('wait_minutes', a.minutes))::json
                FROM {WAIT_ARCHIVE} a
                WHERE p.id=a.id AND p.revision=a.revision AND NOT (p.options::jsonb ? 'wait_minutes')""")
            op.drop_table(WAIT_ARCHIVE)
        op.execute("UPDATE fish_run_identities SET audience = CASE WHEN owner_match THEN 'owner_direct' ELSE 'direct' END "
                   "WHERE audience='archived_companion_topic' AND run_id IN (SELECT run_id FROM fish_companion_topic_turns)")
        return
    op.create_table(CONV, sa.Column("id", sa.String, primary_key=True),
        sa.Column("scope", sa.String, nullable=False),
        sa.Column("owner", sa.String, sa.ForeignKey("fish_principals.id"), nullable=False),
        sa.Column("generation", sa.Integer, nullable=False),
        sa.Column("home_room", sa.BigInteger, sa.ForeignKey("rooms.id"), nullable=False),
        sa.Column("qq_room", sa.BigInteger, sa.ForeignKey("rooms.id"), nullable=False),
        sa.Column("enabled", sa.Boolean, nullable=False), sa.Column("revision", sa.Integer, nullable=False),
        sa.Column("since", sa.DateTime(timezone=True), nullable=False))
    op.create_table(TOPIC, sa.Column("id", sa.String, primary_key=True),
        sa.Column("conversation", sa.String, sa.ForeignKey(CONV + ".id"), nullable=False, index=True),
        sa.Column("revision", sa.Integer, nullable=False), sa.Column("origin", sa.String, nullable=False),
        sa.Column("created", sa.DateTime(timezone=True), nullable=False),
        sa.Column("task_id", sa.String, sa.ForeignKey("fish_companion_tasks.id"), unique=True),
        sa.Column("question_id", sa.BigInteger, sa.ForeignKey("messages.id"), unique=True))
    op.create_table(TURN, sa.Column("run_id", sa.BigInteger, sa.ForeignKey("reply_runs.id"), primary_key=True),
        sa.Column("topic_id", sa.String, sa.ForeignKey(TOPIC + ".id"), nullable=False, index=True),
        sa.Column("channel", sa.String, nullable=False), sa.Column("method", sa.String, nullable=False))


def downgrade():
    # 1.1.2 rejects unknown settings. Keep the optional wait duration out of its JSON.
    op.execute(f"""CREATE TABLE {WAIT_ARCHIVE} AS
        SELECT id, revision, (options->>'wait_minutes')::integer AS minutes
        FROM fish_companion_policy WHERE options::jsonb ? 'wait_minutes'""")
    op.execute("""UPDATE fish_companion_policy SET options=(options::jsonb - 'wait_minutes')::json
        WHERE options::jsonb ? 'wait_minutes'""")
    # The old application's audience filter must exclude answers generated using a foreign channel.
    op.execute("UPDATE fish_run_identities SET audience='archived_companion_topic' WHERE run_id IN "
               "(SELECT run_id FROM fish_companion_topic_turns)")
    op.execute("UPDATE fish_owner_conversations SET enabled=false, revision=revision+1")
    for n in (TURN, TOPIC, CONV):
        op.rename_table(n, n + "_saved")

