"""Durable bounded inference, tool checkpoints, events and gateway capability observations."""

from alembic import op
import sqlalchemy as sa

revision = "0005_agent_runtime"
down_revision = "0004_agent_identity"
branch_labels = depends_on = None

TABLES = {
    "fish_runtime_tasks": """run_id bigint PRIMARY KEY REFERENCES reply_runs, state text NOT NULL,
        rounds integer NOT NULL DEFAULT 0, tool_count integer NOT NULL DEFAULT 0, tokens integer NOT NULL DEFAULT 0,
        cancel_requested boolean NOT NULL DEFAULT false, deadline timestamptz, error text, required_tool text""",
    "fish_inference_steps": """run_id bigint REFERENCES fish_runtime_tasks, number integer NOT NULL,
        state text NOT NULL, reserved integer NOT NULL, charged integer NOT NULL, gateway text NOT NULL, error text,
        PRIMARY KEY(run_id,number)""",
    "fish_tool_executions": """run_id bigint NOT NULL, call_id text NOT NULL, round integer NOT NULL, position integer NOT NULL,
        name text NOT NULL, version text, arguments text NOT NULL, state text NOT NULL, attempts integer NOT NULL, result json,
        error text, PRIMARY KEY(run_id,call_id), UNIQUE(run_id,round,position),
        FOREIGN KEY(run_id,round) REFERENCES fish_inference_steps(run_id,number)""",
    "fish_runtime_events": """id bigint PRIMARY KEY, run_id bigint NOT NULL REFERENCES reply_runs,
        kind text NOT NULL, at timestamptz NOT NULL, details json NOT NULL""",
    "fish_gateway_profiles": "key text PRIMARY KEY, features json NOT NULL, evidence json NOT NULL",
}


def upgrade():
    db = op.get_bind()
    names = set(sa.inspect(db).get_table_names(schema=db.scalar(sa.text("SELECT current_schema()"))))
    parked = [name for name in TABLES if name + "_saved" in names]
    if parked and len(parked) != len(TABLES):
        raise RuntimeError("Incomplete parked runtime schema")
    for name, definition in TABLES.items():
        if parked:
            op.rename_table(name + "_saved", name)
        else:
            op.execute(f"CREATE TABLE {name} ({definition})")
    if not parked:
        op.execute("CREATE INDEX ix_fish_runtime_events_run_id ON fish_runtime_events(run_id,id)")
    op.execute("""INSERT INTO fish_runtime_tasks(run_id,state)
                  SELECT id,'pending' FROM reply_runs WHERE status IN ('queued','generating') ON CONFLICT DO NOTHING""")


def downgrade():
    # Do not resume a partially executed tool loop in a runtime that cannot interpret its checkpoints.
    if op.get_bind().scalar(
        sa.text("""SELECT EXISTS(SELECT 1 FROM reply_runs r LEFT JOIN fish_runtime_tasks t ON t.run_id=r.id
            WHERE r.status IN ('generating','pending_delivery','sending') OR
            (r.status='queued' AND (t.rounds>0 OR t.cancel_requested)))""")
    ):
        raise RuntimeError("Drain or cancel active runs before rolling back the runtime")
    for name in reversed(TABLES):
        op.rename_table(name, name + "_saved")
