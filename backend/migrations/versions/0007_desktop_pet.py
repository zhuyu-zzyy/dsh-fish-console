"""Independent desktop preferences. A compatible rollback parks only this table."""

from alembic import op
import sqlalchemy as sa

revision = "0007_desktop_pet"
down_revision = "0006_external_delegations"
branch_labels = depends_on = None
table = "fish_desktop_preferences"


def upgrade():
    conn = op.get_bind()
    schema = conn.scalar(sa.text("SELECT current_schema()"))
    if sa.inspect(conn).has_table(table + "_saved", schema=schema):
        op.rename_table(table + "_saved", table)
        return
    op.create_table(
        table,
        sa.Column(
            "agent_id", sa.Text, sa.ForeignKey("fish_agents.id"), primary_key=True
        ),
        sa.Column("revision", sa.Integer, nullable=False),
        sa.Column("options", sa.JSON, nullable=False),
        sa.Column("owner_generation", sa.Integer),
        sa.Column("imported", sa.Boolean, nullable=False),
        sa.Column("initial_position", sa.JSON),
    )
    op.execute(
        "INSERT INTO fish_desktop_preferences (agent_id, revision, options, imported) VALUES ('fish',1,'{}',false)"
    )


def downgrade():
    op.rename_table(table, table + "_saved")
