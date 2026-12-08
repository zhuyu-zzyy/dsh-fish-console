"""Independent agent control tables. A downgrade parks metadata beside the live timeline."""
from alembic import op
import sqlalchemy as sa
import json

revision = "0004_agent_identity"
down_revision = "0003_monitor_sessions"
branch_labels = depends_on = None

# The migration is self-contained and can be replayed with future application code.
TABLES = {
    "fish_roles": "id text PRIMARY KEY, revision integer NOT NULL",
    "fish_role_versions": """role_id text REFERENCES fish_roles NOT NULL, revision integer NOT NULL,
        document json NOT NULL, origin text NOT NULL, created_at timestamptz NOT NULL,
        PRIMARY KEY(role_id,revision)""",
    "fish_workspaces": """id text PRIMARY KEY, name text NOT NULL, channel text NOT NULL,
        home_room_id bigint UNIQUE REFERENCES rooms, enabled boolean NOT NULL""",
    "fish_principals": """id text PRIMARY KEY, channel text NOT NULL, account text NOT NULL, scope text NOT NULL,
        subject text NOT NULL, UNIQUE(channel,account,scope,subject)""",
    "fish_agents": """id text PRIMARY KEY, name text NOT NULL, enabled boolean NOT NULL, role_id text NOT NULL REFERENCES fish_roles,
        home_workspace_id text NOT NULL REFERENCES fish_workspaces, owner_id text REFERENCES fish_principals,
        owner_generation integer NOT NULL, revision integer NOT NULL""",
    "fish_sessions": """room_id bigint PRIMARY KEY REFERENCES rooms, workspace_id text NOT NULL REFERENCES fish_workspaces,
        agent_id text NOT NULL REFERENCES fish_agents""",
    "fish_run_identities": """run_id bigint PRIMARY KEY REFERENCES reply_runs, room_id bigint NOT NULL REFERENCES fish_sessions,
        principal_id text NOT NULL REFERENCES fish_principals, role_id text NOT NULL, role_version integer NOT NULL,
        FOREIGN KEY(role_id,role_version) REFERENCES fish_role_versions, official_direct boolean NOT NULL,
        owner_generation integer NOT NULL, owner_match boolean NOT NULL, audience text NOT NULL,
        memory_decision text NOT NULL, model_result text NOT NULL, requests json NOT NULL""",
    "fish_pairings": """agent_id text PRIMARY KEY REFERENCES fish_agents, app_id text NOT NULL, digest text NOT NULL,
        expires_at timestamptz NOT NULL""",
    "fish_legacy_imports": "source text PRIMARY KEY, digest text NOT NULL, scope json NOT NULL",
}


def attach_rooms():
    op.execute("""INSERT INTO fish_sessions(room_id,workspace_id,agent_id)
                  SELECT id, CASE channel WHEN 'qq' THEN 'qq' WHEN 'simulator' THEN 'simulator' ELSE 'home' END, 'fish'
                  FROM rooms WHERE channel IN ('qq','simulator') ON CONFLICT DO NOTHING""")


def upgrade():
    db = op.get_bind()
    names = set(sa.inspect(db).get_table_names(schema=db.scalar(sa.text("SELECT current_schema()"))))
    parked = [name for name in TABLES if name + "_saved" in names]
    if parked:
        if len(parked) != len(TABLES):
            raise RuntimeError("Incomplete parked identity schema")
        for name in TABLES:
            op.rename_table(name + "_saved", name)
        attach_rooms()
        return
    for name, definition in TABLES.items():
        op.execute(f"CREATE TABLE {name} ({definition})")
    op.execute("INSERT INTO fish_roles VALUES ('role-default',1)")
    defaults = dict(label="小肥鱼", self_name="小肥鱼", owner_name="你", persona="你是{{selfName}}，自然地陪对方聊天。在群聊中分清发言者和引用。直接回复当前会话。",
                    enabled=True, private_enabled=False, private_name="", private_persona="")
    db.execute(sa.text("""INSERT INTO fish_role_versions VALUES
                          ('role-default',1,CAST(:doc AS json),'initial',CURRENT_TIMESTAMP)"""), {"doc": json.dumps(defaults)})
    op.execute("""INSERT INTO fish_workspaces VALUES ('home','陪伴工作区','companion',NULL,false),
                  ('qq','QQ 会话','qq',NULL,true), ('simulator','模拟会话','simulator',NULL,true)""")
    op.execute("""INSERT INTO fish_agents VALUES ('fish','小肥鱼',true,'role-default','home',NULL,0,1)""")
    op.execute("""WITH home AS (
                  INSERT INTO rooms(channel,bot_id,kind,conversation_key,direct_peer,last_seq)
                  VALUES ('companion','fish','direct','home',NULL,0) RETURNING id)
                  UPDATE fish_workspaces SET home_room_id=(SELECT id FROM home) WHERE id='home'""")
    op.execute("""INSERT INTO fish_sessions SELECT home_room_id,id,'fish' FROM fish_workspaces WHERE id='home'""")
    attach_rooms()


def downgrade():
    # Existing foreign keys stay attached to table OIDs, including new runs produced since upgrade.
    # Never replace the conversation database or discard binding, version, grant or audit history.
    for name in reversed(TABLES):
        op.rename_table(name, name + "_saved")
