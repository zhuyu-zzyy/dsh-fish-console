"""Keep consent per purpose and a receipt of each use. Downgrade quiesces access without replacing message tables."""
from alembic import op
import sqlalchemy as sa

revision = "0015_companion_cognition"
down_revision = "0014_companion_routing"
branch_labels = depends_on = None
CONSENT, USE = "fish_cognition_consents", "fish_cognition_uses"
ARCHIVE = "fish_cognition_memory_rollback"


def upgrade():
    connection = op.get_bind()
    names = set(sa.inspect(connection).get_table_names(schema=connection.scalar(sa.text("select current_schema()"))))
    archived = {CONSENT + "_saved", USE + "_saved", ARCHIVE}
    if archived & names:
        if not archived <= names or {CONSENT, USE} & names:
            raise RuntimeError("Incomplete cognition rollback archive")
        for name in (CONSENT, USE):
            op.rename_table(name + "_saved", name)
        # A changed or separately restored tombstone wins over an archived record.
        op.execute(f"""UPDATE fish_preferences p SET (kind,scope,value,state,source,updated) =
                    (a.kind,a.scope,a.value,a.state,a.source,a.updated) FROM {ARCHIVE} a
                    WHERE p.id=a.id AND p.source->>'rollback'='0015' AND p.version=a.version
                    AND p.fingerprint=a.fingerprint AND p.state='deleted'""")
        op.drop_table(ARCHIVE)
        op.execute(f"""UPDATE fish_run_identities SET audience=CASE WHEN owner_match THEN 'owner_direct' ELSE 'direct' END
                    WHERE audience='archived_cognition' AND run_id IN (SELECT run_id FROM {USE})""")
        op.execute(f"""UPDATE fish_companion_tasks SET generation=-generation-1 WHERE generation<0
                    AND run_id IN (SELECT run_id FROM {USE})""")
        return
    op.create_table(CONSENT, sa.Column("conversation", sa.String, primary_key=True),
                    sa.Column("target", sa.String, primary_key=True), sa.Column("scope", sa.String, nullable=False),
                    sa.Column("revision", sa.Integer, nullable=False), sa.Column("topic_epoch", sa.Integer, nullable=False),
                    sa.Column("topic_id", sa.String),
                    sa.Column("since", sa.DateTime(timezone=True), nullable=False),
                    sa.Column("memory_scope", sa.String), sa.Column("memory_epoch", sa.Integer, nullable=False),
                    sa.Column("memories", sa.JSON, nullable=False), sa.Column("mood", sa.Boolean, nullable=False))
    op.create_table(USE, sa.Column("run_id", sa.BigInteger, sa.ForeignKey("reply_runs.id"), primary_key=True),
                    sa.Column("conversation", sa.String, nullable=False), sa.Column("target", sa.String, nullable=False),
                    sa.Column("revision", sa.Integer, nullable=False), sa.Column("memories", sa.JSON, nullable=False),
                    sa.Column("context_id", sa.BigInteger, sa.ForeignKey("messages.id")), sa.Column("feeling", sa.JSON, nullable=False))


def downgrade():
    # a4 does not understand the two new record kinds. Keep FK targets and deletion fingerprints intact.
    op.execute(f"CREATE TABLE {ARCHIVE} AS SELECT * FROM fish_preferences WHERE kind IN ('milestone','fact')")
    op.execute(f"""UPDATE fish_preferences SET kind='habit', scope='rollback15:'||id, state='deleted',value='',
                source='{{"rollback":"0015"}}' WHERE id IN (SELECT id FROM {ARCHIVE})""")
    op.execute("""UPDATE fish_memory_grants SET
                revision=revision+CASE WHEN permissions->>'facts'='true' THEN 1 ELSE 0 END,
                permissions=(permissions::jsonb-'facts')::json,starts=(starts::jsonb-'facts')::json
                WHERE permissions::jsonb ? 'facts'""")
    op.execute(f"""UPDATE {CONSENT} SET memories='{{}}',mood=false,topic_id=NULL,revision=revision+1""")
    op.execute("UPDATE fish_owner_conversations SET enabled=false,revision=revision+1 WHERE enabled")
    op.execute(f"""UPDATE fish_run_identities SET audience='archived_cognition'
                WHERE run_id IN (SELECT run_id FROM {USE})""")
    op.execute(f"""UPDATE fish_companion_tasks SET generation=-generation-1,
                state=CASE WHEN state IN ('dispatching','pet_pending') THEN 'unknown'
                WHEN state IN ('pending','reasoning','waiting') THEN 'cancelled' ELSE state END
                WHERE run_id IN (SELECT run_id FROM {USE})""")
    for name in (USE, CONSENT):
        op.rename_table(name, name + "_saved")
