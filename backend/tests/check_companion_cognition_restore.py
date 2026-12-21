"""Exercise a4 ↔ a5 on new PostgreSQL clusters with a genuine a4 process and synthetic channel receipts."""
import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess

from alembic import command
import psycopg
from sqlalchemy import select
from app.core.config import ROOT
from app.core.version import build_id
from app.core.db import connect
from app.models.chat import Message, Outbox
from app.models.cognition import CognitionUse
from app.models.emotion import EmotionLog
from app.models.memory import Preference
from app.schemas.memory import EditPreference
from app.service.companion_cognition import CognitionSettings
from app.service.emotion_events import EmotionEvents
from app.service.preference_memory import MemoryEngine
from app.service.replies import ReplyService
from backup_baseline import pg_bin, postgres_state
from check_companion_topics_restore import migrate
from restore_drill import pg_url
from smoke_agent import empty_cluster
from test_companion_cognition import allow, one_topic, record, resume
from test_companion_topics import generate, incoming, setup_topics
from test_emotion_dialogue import consent
from test_preference_memory import grant
from test_runtime import Sequence, answer

OLD, NEW = "0014_companion_routing", "0015_companion_cognition"
WRITER = """
from pathlib import Path
import os, httpx
from app.core.config import ROOT
from app.core.version import SCHEMA_REVISION, release_version, build_id
from app.core.db import connect
from app.service.chat import ChatService
from app.service.replies import ReplyService
from app.stores.qq import QQClient
from test_preference_memory import receive
from test_runtime import Sequence, answer
assert ROOT == Path.cwd() and release_version() == '1.2.0a4' and SCHEMA_REVISION == '0014_companion_routing'
assert build_id() == 'fbe0b3e095b17ed7ad848e7cfe811411872d149603f2e19ddbd8d4dfb84d8392'
engine, sessions = connect(os.environ['QA_DB'])
def transport(req):
    if req.url.path.endswith('getAppAccessToken'):
        return httpx.Response(200,json={'access_token':'fixture','expires_in':7200})
    return httpx.Response(200,json={'id':'rollback-answer'},headers={'x-tps-trace-id':'rollback-receipt'})
qq=QQClient('app','fixture',httpx.MockTransport(transport))
chat=ChatService(sessions,'app')
r=receive(chat,'C2C_MESSAGE_CREATE','rollback-input','项目现在进度如何',quoted=os.environ['QA_QUOTE'])
model=Sequence(answer());worker=ReplyService(sessions,model,qq)
assert worker.step() and worker.step() and chat.run(r.run_id).status=='qq_accepted'
assert all(v not in str(model.inputs) for v in ('私有橙帆','私有灰鲸','认知衍生回答'))
qq.close();engine.dispose()
"""


RESTART_READER = """
import os
from sqlalchemy import select
from app.core.db import connect
from app.models.chat import ReplyRun
from app.models.cognition import CognitionUse
from app.service.chat import ChatService
from app.service.companion_cognition import CognitionSettings
from app.service.emotion_events import EmotionEvents
from app.service.owner_topics import TopicSettings
from app.service.preference_memory import MemoryEngine
from app.service.replies import ReplyService
from test_desktop_input import entry
from test_runtime import Sequence,answer
eng,db=connect(os.environ['QA_DB'])
key,topic=os.environ['QA_MEMORY'],os.environ['QA_TOPIC']
assert MemoryEngine(db,'app').detail(key)['state']=='confirmed'
assert TopicSettings(db,'app').read()['topics'][0]['id']==topic
assert any(t['memories']=={key:2} for t in CognitionSettings(db,'app').read()['targets'])
events=EmotionEvents(db)
with db() as tx:
    use=tx.get_one(CognitionUse,int(os.environ['QA_RUN']))
    origin=tx.get_one(ReplyRun,use.feeling['origin_run'])
    assert events.snapshot(tx,origin).mood==use.feeling['mood']
chat=ChatService(db,'app')
r=chat.receive_desktop(entry(db,'续聊 '+topic+' 项目进度？'))
model=Sequence(answer())
worker=ReplyService(db,model);worker.runtime.emotions=events
assert worker.step() and worker.step() and '私有橙帆' in str(model.inputs)
assert '私有灰鲸' not in str(model.inputs)
eng.dispose()
"""


def exercise(previous):
    with empty_cluster() as work:
        env={"PATH":os.defpath,"LC_ALL":"C","PGHOST":str(work/"socket"),"PGPORT":"26411","PGUSER":"fish_drill"}
        def pg(cmd,*args):
            subprocess.run([pg_bin(18)/cmd,*args],env=env,check=True,stdout=subprocess.DEVNULL)
        def contents(database, dump=None):
            with psycopg.connect(host=env["PGHOST"],port=26411,user="fish_drill",dbname=database) as c:
                c.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
                result=postgres_state(c,verify_run14=False)
                if dump:
                    snapshot=c.execute("SELECT pg_export_snapshot()").fetchone()[0]
                    pg("pg_dump","-Fc","--no-owner","--no-acl","--snapshot",snapshot,"-f",dump,database)
                return result
        def roundtrip(name):
            dump=work/(name+".dump")
            before=contents("runtime_smoke",dump)
            pg("createdb",name)
            pg("pg_restore","--single-transaction","--exit-on-error","--no-owner","--no-acl","-d",name,dump)
            assert before==contents(name)
            return before,sha256(dump.read_bytes()).hexdigest()

        engine,sessions=connect(pg_url(work,"runtime_smoke"))
        try:
            migrate(engine,command.upgrade,OLD)
            s,share,_=setup_topics(sessions)
            try:
                incoming(s,"迁移前合成检查");generate(s,Sequence(answer()))
                before,old_hash=roundtrip("before_a5")
                migrate(engine,command.upgrade,NEW)
                mem=MemoryEngine(sessions,"app");grant(mem,store=True,recall=True,extract=True,facts=True)
                source=incoming(s,"记住里程碑：合成项目私有橙帆");generate(s,Sequence(answer()))
                candidate,=mem.state()["records"]
                item=mem.change(candidate["id"],EditPreference(action="confirm",version=1))
                forgotten=record(mem,"合成项目私有灰鲸","fact")
                mem.change(forgotten["id"],EditPreference(action="delete",version=1))
                topic=one_topic(s,share);ctl=CognitionSettings(sessions,"app")
                events=EmotionEvents(sessions)
                for key in ("home","run-"+str(source.run_id)):
                    consent(events,key,derive=True,persist=True,expression=True)
                allow(ctl,topic,item,mood=True)
                t=resume(s,topic,"小鱼你真棒！项目进度呢？")
                w=ReplyService(sessions,Sequence(answer()),s.qq);w.runtime.emotions=events
                assert w.step() and w.step()
                r=resume(s,topic,"项目进度？",side="qq")
                from dataclasses import replace
                w=ReplyService(sessions,Sequence(replace(answer(),text="认知衍生回答")),s.qq);w.runtime.emotions=events
                assert w.step() and w.step()
                with sessions() as db:
                    ref=db.get_one(Message,db.get_one(Outbox,r.run_id).delivered_message_id).external_id
                    assert db.get_one(CognitionUse,r.run_id).feeling["origin_run"]==t.run_id
                after,new_hash=roundtrip("restore_a5")
            finally:s.qq.close()
        finally:engine.dispose()

        pg("createdb","-T","restore_a5","restart_a5")
        subprocess.run([ROOT/".venv/bin/python","-B","-c",RESTART_READER],cwd=ROOT,check=True,
            env={**env,"PYTHONPATH":f"{ROOT}:{ROOT/'tests'}","QA_DB":pg_url(work,"restart_a5"),
                 "QA_MEMORY":item["id"],"QA_TOPIC":topic[6:],"QA_RUN":str(r.run_id)})
        engine,sessions=connect(pg_url(work,"restore_a5"))
        try:
            with sessions() as db:
                assert db.get_one(Preference,item["id"]).version==2
                assert db.get_one(CognitionUse,r.run_id).feeling and db.scalar(select(EmotionLog.event_id))
            assert CognitionSettings(sessions,"app").read()["targets"][-1]["memories"]=={item["id"]:2}
            migrate(engine,command.downgrade,OLD)
            rolled=contents("restore_a5")
            for key in ("messages","outbox","reply_runs","fish_emotion_states","fish_emotion_events"):
                assert rolled["tables"][key]==after["tables"][key]
            subprocess.run([previous/".venv/bin/python","-B","-c",WRITER],cwd=previous,check=True,
                env={**env,"PYTHONPATH":f"{previous}:{previous/'tests'}","QA_DB":pg_url(work,"restore_a5"),"QA_QUOTE":ref})
            written=contents("restore_a5")
            migrate(engine,command.upgrade,NEW)
            final=contents("restore_a5")
            for key in ("messages","outbox","reply_runs","fish_emotion_states","fish_emotion_events","fish_emotion_run_pins"):
                assert written["tables"][key]==final["tables"][key]
            for key in ("fish_preferences","fish_cognition_uses","fish_companion_topic_turns","fish_memory_evidence"):
                assert after["tables"][key]==final["tables"][key]
            assert final["tables"]["messages"]["rows"]==after["tables"]["messages"]["rows"]+2
            with sessions() as db:
                assert db.get_one(Preference,forgotten["id"]).state=="deleted"
                assert db.get_one(Preference,item["id"]).source["message_id"]==db.get_one(Message,source.message_id).external_id
                assert db.scalar(select(Message.reply_to).where(Message.external_id=="rollback-input"))==ref
                assert db.scalar(select(Outbox.trace_id).where(Outbox.trace_id=="rollback-receipt"))
            assert all(not t["memories"] and not t["mood"] for t in CognitionSettings(sessions,"app").read()["targets"])
            return {"build":build_id(),"old_schema":OLD,"new_schema":NEW,"previous_writer":"1.2.0a4","new_a5_process_recalled_after_restore":True,"consistent_restore_dumps":[old_hash,new_hash],
                    "restored_tables":[len(before["tables"]),len(after["tables"])],"rollback_new_messages":2,
                    "canonical_messages_outboxes_quotes_receipts_preserved":True,"records_versions_sources_deletions_preserved":True,
                    "emotion_anchors_events_pins_and_topic_links_preserved":True,"prior_grants_inactive_after_reupgrade":True,
                    "rollback_writer_saw_no_new_private_material":True,"real_QQ":False}
        finally:engine.dispose()


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("previous_backend",type=Path)
    evidence=exercise(p.parse_args().previous_backend.resolve())
    (ROOT/".runtime/acceptance/rc1/recovery.json").write_text(json.dumps(evidence,indent=2)+"\n")
