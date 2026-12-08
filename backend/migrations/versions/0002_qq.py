"""QQ gateway checkpoint, message reference indexes and delivery receipts."""
from alembic import op

revision = "0002_qq"
down_revision = "0001_chat"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        ALTER TABLE messages ADD COLUMN platform_ref varchar, ADD COLUMN quoted_ref varchar, ADD COLUMN quoted_text text;
        CREATE UNIQUE INDEX ix_messages_room_ref ON messages(room_id, platform_ref) WHERE platform_ref IS NOT NULL;
        ALTER TABLE outbox ADD COLUMN attempts integer NOT NULL DEFAULT 0, ADD COLUMN trace_id varchar,
            ADD COLUMN http_status integer, ADD COLUMN platform_code varchar;
        CREATE TABLE qq_connections (
            app_id varchar PRIMARY KEY, state varchar NOT NULL, session_id varchar, self_id varchar,
            sequence bigint, updated_at timestamptz NOT NULL, last_event varchar, last_event_at timestamptz,
            last_error varchar
        );
    """)


def downgrade():
    op.execute("""
        DROP TABLE qq_connections;
        ALTER TABLE outbox DROP COLUMN platform_code, DROP COLUMN http_status, DROP COLUMN trace_id, DROP COLUMN attempts;
        DROP INDEX ix_messages_room_ref;
        ALTER TABLE messages DROP COLUMN quoted_text, DROP COLUMN quoted_ref, DROP COLUMN platform_ref;
    """)
