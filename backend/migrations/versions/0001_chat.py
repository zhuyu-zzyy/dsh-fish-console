"""Independent chat timeline, reply queue, scoped context and monitor cursor."""
from alembic import op


revision = "0001_chat"
down_revision = None
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
        CREATE TABLE rooms (
            id bigserial PRIMARY KEY, channel varchar NOT NULL, bot_id varchar NOT NULL,
            kind varchar NOT NULL CHECK (kind IN ('direct','group')), conversation_key varchar NOT NULL,
            direct_peer varchar, last_seq bigint NOT NULL,
            UNIQUE(channel, bot_id, kind, conversation_key)
        );
        CREATE TABLE messages (
            id bigserial PRIMARY KEY, room_id bigint NOT NULL REFERENCES rooms, seq bigint NOT NULL,
            external_id varchar NOT NULL, role varchar NOT NULL CHECK (role IN ('user','assistant')),
            sender_id varchar NOT NULL, display_name varchar NOT NULL, text text NOT NULL,
            mentions json NOT NULL, reply_to varchar, input_hash varchar,
            sent_at timestamptz NOT NULL, received_at timestamptz NOT NULL,
            UNIQUE(room_id, external_id), UNIQUE(room_id, seq)
        );
        CREATE TABLE reply_runs (
            id bigserial PRIMARY KEY, room_id bigint NOT NULL REFERENCES rooms,
            trigger_id bigint NOT NULL UNIQUE REFERENCES messages, status varchar NOT NULL, reason varchar NOT NULL,
            attempts integer NOT NULL, available_at timestamptz NOT NULL, lease varchar,
            model varchar, provider_id varchar, usage json, context_trace json,
            first_text_ms integer, elapsed_ms integer, error varchar
        );
        CREATE INDEX ix_runs_room_order ON reply_runs(room_id, id);
        CREATE INDEX ix_runs_work ON reply_runs(status, available_at, id);
        CREATE TABLE outbox (
            run_id bigint PRIMARY KEY REFERENCES reply_runs, text text NOT NULL,
            delivered_message_id bigint UNIQUE REFERENCES messages
        );
        CREATE TABLE context_records (
            id bigserial PRIMARY KEY, room_id bigint NOT NULL REFERENCES rooms, kind varchar NOT NULL,
            key varchar NOT NULL, owner varchar, revision integer NOT NULL, active boolean NOT NULL,
            text text NOT NULL, source_seq bigint NOT NULL, trigger_id bigint REFERENCES messages,
            UNIQUE(room_id, kind, key, revision)
        );
        CREATE TABLE stream_cursor (id integer PRIMARY KEY, value bigint NOT NULL);
        INSERT INTO stream_cursor VALUES (1, 0);
        CREATE TABLE run_events (
            id bigint PRIMARY KEY, run_id bigint NOT NULL REFERENCES reply_runs,
            room_id bigint NOT NULL REFERENCES rooms, status varchar NOT NULL, at timestamptz NOT NULL
        );
        CREATE INDEX ix_run_events_run ON run_events(run_id, id);
    """)


def downgrade():
    for name in ("run_events", "stream_cursor", "context_records", "outbox", "reply_runs", "messages", "rooms"):
        op.drop_table(name)
