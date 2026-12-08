"""Manager opt-in and durable external submission claims. QQ and runtime tables remain in place."""

from alembic import op
import sqlalchemy as sa

revision = "0006_external_delegations"
down_revision = "0005_agent_runtime"
branch_labels = depends_on = None
TABLES = ("fish_external_grants", "fish_delegations")


def upgrade():
    db = op.get_bind()
    names = set(sa.inspect(db).get_table_names(schema=db.scalar(sa.text("SELECT current_schema()"))))
    archived = [n for n in TABLES if n + "_saved" in names]
    if archived:
        if len(archived) != len(TABLES):
            raise RuntimeError("Incomplete parked delegation tables")
        for name in TABLES:
            op.rename_table(name + "_saved", name)
    else:
        op.execute(
            "CREATE TABLE fish_external_grants (name text PRIMARY KEY, enabled boolean NOT NULL, revision integer NOT NULL)"
        )
        op.execute("""CREATE TABLE fish_delegations (id text PRIMARY KEY,run_id bigint NOT NULL,call_id text NOT NULL,
          tool text NOT NULL REFERENCES fish_external_grants,grant_revision integer NOT NULL,
          principal_id text NOT NULL REFERENCES fish_principals,room_id bigint NOT NULL REFERENCES rooms,audience text NOT NULL,
          state text NOT NULL,external_id text,error text,cancel_result text,result json,started_at timestamptz NOT NULL,
          updated_at timestamptz NOT NULL,UNIQUE(run_id,call_id),
          FOREIGN KEY(run_id,call_id) REFERENCES fish_tool_executions(run_id,call_id))""")
        op.execute("INSERT INTO fish_external_grants VALUES ('dsh_runtime_check',false,1)")


def downgrade():
    if op.get_bind().scalar(
        sa.text("""SELECT EXISTS(SELECT 1 FROM reply_runs r JOIN fish_runtime_tasks t ON t.run_id=r.id
             WHERE r.status IN ('generating','pending_delivery','sending') OR
             (r.status='queued' AND (t.rounds>0 OR t.cancel_requested)))""")
    ):
        raise RuntimeError("Drain or cancel active runs before rolling back delegations")
    for n in reversed(TABLES):
        op.rename_table(n, n + "_saved")
