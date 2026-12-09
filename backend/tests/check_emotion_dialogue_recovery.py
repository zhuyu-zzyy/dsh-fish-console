"""Pair an exported consistent snapshot with restore, archived downgrade and an old writer."""
import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import sys

import psycopg
from alembic import command
from alembic.config import Config
from app.core.config import ROOT
from app.core.db import connect
from app.schemas.emotion_dialogue import ConsentEdit
from app.schemas.chat import InboundMessage
from app.service.chat import ChatService
from app.service.emotion_events import EmotionEvents
from app.service.replies import ReplyService
from backup_baseline import pg_bin, postgres_state
from restore_drill import pg_url
from smoke_agent import empty_cluster
from test_runtime import Sequence, answer

OLD = "0011_emotion_console"
NEW = "0012_emotion_dialogue"
TABLES = ("fish_emotion_uses","fish_emotion_run_pins")
OLD_WRITE = """
import os
from pathlib import Path
from app.core.version import SCHEMA_REVISION
from app.core.config import ROOT
from app.core.db import connect
from app.schemas.chat import InboundMessage
from app.service.chat import ChatService
assert SCHEMA_REVISION == '0011_emotion_console' and ROOT.resolve()==Path.cwd()
engine,s=connect(os.environ['ISOLATED_DRILL'])
r=ChatService(s).receive(InboundMessage(bot_id='test',kind='direct',conversation_key='fixture',sender_id='test-user',
                         display_name='合成用户',message_id='during-rollback',text='回滚窗口新增的合成消息'))
assert not r.duplicate
engine.dispose()
"""


def drill(previous):
    bins=pg_bin(18)
    with empty_cluster() as w:
        env={"PATH":os.defpath,"LC_ALL":"C","PGHOST":str(w/"socket"),"PGPORT":"26411","PGUSER":"fish_drill"}
        def pg(tool,*args):
            subprocess.run([bins/tool,*args],env=env,check=True,stdout=subprocess.DEVNULL)
        def digest(name, dump=None):
            with psycopg.connect(host=str(w/"socket"),port=26411,user="fish_drill",dbname=name) as c:
                c.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
                result=postgres_state(c,verify_run14=False)
                if dump:
                    token=c.execute("SELECT pg_export_snapshot()").fetchone()[0]
                    pg("pg_dump","--format=custom","--no-owner","--no-acl","--snapshot",token,"--file",dump,name)
                return result
        def migrate(db,fn,version):
            conf=Config(str(ROOT/"alembic.ini"))
            with db.begin() as c:
                conf.attributes["connection"]=c
                fn(conf,version)
        def restore(name, source):
            pg("createdb",name)
            pg("pg_restore","--exit-on-error","--single-transaction","--no-owner","--no-acl","-d",name,source)
        old_dump=w/"before.dump"
        new_dump=w/"upgraded.dump"
        db,s=connect(pg_url(w,"runtime_smoke"))
        try:
            migrate(db,command.upgrade,OLD)
            chat=ChatService(s)
            def message(mid,text):
                return chat.receive(InboundMessage(bot_id="test",kind="direct",conversation_key="fixture",sender_id="test-user",
                                    display_name="合成用户",message_id=mid,text=text))
            first=message("old","旧版合成消息")
            host=ReplyService(s,Sequence(answer(),answer()))
            assert host.step() and host.step()
            old=digest("runtime_smoke",old_dump)
            restore("precheck",old_dump)
            assert old==digest("precheck")
            migrate(db,command.upgrade,NEW)
            host.runtime.emotions=bridge=EmotionEvents(s)
            key="run-"+str(first.run_id)
            current=bridge.consent(key)
            bridge.consent(key,ConsentEdit(stamp=current["stamp"],revision=0,derive=True,expression=True))
            message("new","小鱼你真棒")
            assert host.step() and host.step()
            new=digest("runtime_smoke",new_dump)
            assert all(new["tables"][k]["rows"]==1 for k in TABLES)
            restore("restored",new_dump)
            assert new==digest("restored")
        finally: db.dispose()
        restored,s=connect(pg_url(w,"restored"))
        try:
            migrate(restored,command.downgrade,OLD)
            down=digest("restored")
            assert all(down["tables"][k+"_saved"]==new["tables"][k] for k in TABLES)
            subprocess.run([sys.executable,"-B","-c",OLD_WRITE],cwd=previous,
                env={**env,"PYTHONPATH":str(previous),"ISOLATED_DRILL":pg_url(w,"restored")},check=True)
            received=digest("restored")
            assert received["tables"]["messages"]["rows"]==new["tables"]["messages"]["rows"]+1
            migrate(restored,command.upgrade,NEW)
            final=digest("restored")
            assert all(final["tables"][k]==new["tables"][k] for k in TABLES)
            assert final["tables"]["messages"]==received["tables"]["messages"]
            assert final["tables"]["fish_emotion_events"]==new["tables"]["fish_emotion_events"]
        finally: restored.dispose()
        return {"postgres_major":18,"before_revision":OLD,"new_revision":NEW,
                "before_restore_verified_tables":len(old["tables"]),"after_restore_verified_tables":len(new["tables"]),
                "consistent_snapshot_sha256":[sha256(path.read_bytes()).hexdigest() for path in (old_dump,new_dump)],
                "archived_and_restored":{k:final["tables"][k] for k in TABLES},
                "messages_before_downgrade":new["tables"]["messages"]["rows"],
                "messages_after_old_writer_and_reupgrade":final["tables"]["messages"]["rows"],
                "old_writer_version":"1.1.0a2","synthetic":True}


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("previous_backend",type=Path)
    result=drill(parser.parse_args().previous_backend.resolve())
    evidence=ROOT.parent/"docs/evidence/emotion-stage3"
    evidence.mkdir(parents=True,exist_ok=True)
    (evidence/"recovery.json").write_text(json.dumps(result,ensure_ascii=False,indent=2)+"\n")
    print(json.dumps(result,ensure_ascii=False))
