"""Restore pre/post migration snapshots; run the frozen a2 writer during an isolated rollback."""
import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import sys

from alembic import command
from alembic.config import Config
import psycopg

from app.core.config import ROOT
from app.core.db import connect
from backup_baseline import pg_bin, postgres_state
from restore_drill import pg_url
from smoke_agent import empty_cluster
from test_companion_topics import setup_topics, change, generate, incoming, native
from test_runtime import Sequence, answer

OLD, NEW="0012_emotion_dialogue","0013_companion_topics"
OLD_WRITER="""
import json, os
from pathlib import Path
from uuid import uuid4
import httpx
from app.core.config import ROOT
from app.core.version import SCHEMA_REVISION,release_version
from app.core.db import connect
from app.service.chat import ChatService
from app.service.replies import ReplyService
from app.stores.qq import QQClient
from test_preference_memory import receive
from test_runtime import Sequence,answer
assert ROOT.resolve()==Path.cwd() and release_version()=="1.2.0a2" and SCHEMA_REVISION=="0012_emotion_dialogue"
engine,db=connect(os.environ["TOPIC_DRILL"])
def transport(req):
    if req.url.path.endswith("getAppAccessToken"): return httpx.Response(200,json={"access_token":"local-fixture","expires_in":7200})
    return httpx.Response(200,json={"id":"old-writer-qq-receipt"},headers={"x-tps-trace-id":"old-writer-local"})
channel=QQClient("app","fixture",httpx.MockTransport(transport))
r=receive(ChatService(db,"app"),"C2C_MESSAGE_CREATE","old-writer-qq","旧版新增的合成消息",quoted=os.environ["PREVIOUS_REF"])
m=Sequence(answer())
worker=ReplyService(db,m,channel)
assert worker.step() and worker.step() and len(m.inputs)==1
assert "话题隔离标记" not in json.dumps(m.inputs[0][0],ensure_ascii=False)
assert ChatService(db).run(r.run_id).status=="qq_accepted"
channel.close()
engine.dispose()
"""


RESTART_APP = """
import json,os,sys
from fastapi.testclient import TestClient
from app.bootstrap import create_app
from app.core.config import Settings
from app.core.db import connect
from app.service.chat import ChatService
from test_companion_topics import setup_topics,task_topic
from test_desktop_input import entry
url=os.environ["TOPIC_DRILL"]
engine,db=connect(url)
cfg=Settings(url,"i"*32,"a"*32,"",qq_app_id="app",settings_token="s"*32)
headers={"Authorization":"Bearer "+cfg.settings_token}
with TestClient(create_app(cfg,start_worker=False)) as http:
    assert http.get("/health").json()["schema_revision"]=="0013_companion_topics"
    if sys.argv[1]=="before":
        s,sharing,_=setup_topics(db)
        try: task_topic(s,sharing,"qq")
        finally: s.qq.close()
    shared=http.get("/v1/settings/companion/sharing",headers=headers).raise_for_status().json()
    job=http.get("/v1/settings/companion",headers=headers).raise_for_status().json()["current_task"]
    assert shared["enabled"] and job["state"]=="waiting" and len(shared["topics"])==1
    t=shared["topics"][0]
    proof={"conversation":shared["conversation"],"topic":t["id"],"task":job["id"],"question":job["message_id"],"run":job["run_id"]}
    assert t["question_id"]==proof["question"] and t["task_id"]==proof["task"]
    if sys.argv[1]=="after":
        r=ChatService(db,"app").receive_desktop(entry(db,"续聊 "+t["id"]+" 重启后回答原问候"))
        task=http.get("/v1/settings/companion",headers=headers).raise_for_status().json()["tasks"][0]
        assert task["interaction_status"]=="answered" and task["reply_message_id"]==r.message_id
        proof["answer"]=r.message_id
print(json.dumps(proof))
engine.dispose()
"""


def restart_test(work, create_database):
    create_database("createdb","restart_fixture")
    url=pg_url(work,"restart_fixture")
    engine,_=connect(url)
    try:
        migrate(engine,command.upgrade,NEW)
    finally:
        engine.dispose()
    env={"PATH":os.defpath,"LC_ALL":"C","PYTHONPATH":os.pathsep.join(map(str,(ROOT,ROOT/"tests",ROOT/"scripts"))),
         "TOPIC_DRILL":url,"PYTHONDONTWRITEBYTECODE":"1"}
    def launch(when):
        result=subprocess.run([sys.executable,"-B","-c",RESTART_APP,when],env=env,cwd=ROOT,check=True,
                              stdout=subprocess.PIPE,text=True)
        return json.loads(result.stdout)
    first,second=launch("before"),launch("after")
    assert all(second.get(k)==v for k,v in first.items()) and second["answer"]!=first["question"]
    return {"fresh_backend_processes":2,"restored_waiting_task":True,"same_owner_conversation":True,
            "same_topic_and_canonical_message":True,"reply_after_restart":"pet"}


def migrate(engine, action, rev):
    with engine.begin() as conn:
        cfg=Config(str(ROOT/"alembic.ini"))
        cfg.attributes["connection"]=conn
        action(cfg,rev)


def exercise(previous):
    from app.models.chat import Message, Outbox
    from dataclasses import replace
    with empty_cluster() as work:
        env={"PATH":os.defpath,"LC_ALL":"C","PGHOST":str(work/"socket"),"PGPORT":"26411","PGUSER":"fish_drill"}
        def pg(name,*args):
            subprocess.run([pg_bin(18)/name,*args],env=env,check=True,stdout=subprocess.DEVNULL)
        def state(dbname,dump=None):
            with psycopg.connect(host=env["PGHOST"],port=26411,user=env["PGUSER"],dbname=dbname) as c:
                c.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
                result=postgres_state(c,verify_run14=False)
                if dump:
                    snapshot=c.execute("SELECT pg_export_snapshot()").fetchone()[0]
                    pg("pg_dump","--format=custom","--no-owner","--no-acl","--snapshot",snapshot,"--file",dump,dbname)
                return result
        def restore(name,dump):
            pg("createdb",name)
            pg("pg_restore","--exit-on-error","--single-transaction","--no-owner","--no-acl","-d",name,dump)
        original,upgraded=work/"old.dump",work/"new.dump"
        engine,sessions=connect(pg_url(work,"runtime_smoke"))
        try:
            migrate(engine,command.upgrade,OLD)
            s,sharing,_=setup_topics(sessions)
            try:
                incoming(s,"迁移前合成消息")
                generate(s,Sequence(answer()))
                before=state("runtime_smoke",original)
                restore("restored_old",original)
                assert state("restored_old")==before
                migrate(engine,command.upgrade,NEW)
                change(sharing,True)
                native(s,"新建话题 话题隔离标记")
                generate(s,Sequence(answer()))
                t=sharing.read()["topics"][0]["id"]
                linked=incoming(s,"续聊 "+t+" 请复述")
                generate(s,Sequence(replace(answer(),text="话题隔离标记")))
                with sessions() as db:
                    ref=db.get_one(Message,db.get_one(Outbox,linked.run_id).delivered_message_id).external_id
                after=state("runtime_smoke",upgraded)
                restore("restored_new",upgraded)
                assert state("restored_new")==after
            finally:
                s.qq.close()
        finally:
            engine.dispose()
        restored,sessions=connect(pg_url(work,"restored_new"))
        try:
            migrate(restored,command.downgrade,OLD)
            rollback=state("restored_new")
            assert all(rollback["tables"][name]==after["tables"][name] for name in ("messages","outbox","reply_runs"))
            subprocess.run([previous/".venv/bin/python","-B","-c",OLD_WRITER],cwd=previous,
                env={**env,"PYTHONPATH":str(previous)+":"+str(previous/"tests"),
                     "PREVIOUS_REF":ref,"TOPIC_DRILL":pg_url(work,"restored_new")},check=True)
            added=state("restored_new")
            migrate(restored,command.upgrade,NEW)
            final=state("restored_new")
            assert final["tables"]["messages"]["rows"]==after["tables"]["messages"]["rows"]+2
            assert final["tables"]["outbox"]["rows"]==after["tables"]["outbox"]["rows"]+1
            assert all(final["tables"][n]==added["tables"][n] for n in ("messages","outbox","reply_runs"))
            assert all(final["tables"][n]==after["tables"][n] for n in ("fish_companion_topics","fish_companion_topic_turns"))
            from app.service.owner_topics import TopicSettings
            assert TopicSettings(sessions,"app").read()["enabled"] is False
        finally:
            restored.dispose()
        return {"old":OLD,"new":NEW,"actual_old_writer":"1.2.0a2","restart":restart_test(work,pg),"old_snapshot_tables":len(before["tables"]),
                "new_snapshot_tables":len(after["tables"]),"snapshots_sha256":[sha256(p.read_bytes()).hexdigest() for p in (original,upgraded)],
                "before_downgrade_messages":after["tables"]["messages"]["rows"],
                "after_old_write_messages":final["tables"]["messages"]["rows"],"new_receipts_preserved":1,
                "old_quoted_history_isolated":True,"restored_grant_enabled":False,"data":"synthetic"}


if __name__=="__main__":
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument("previous_backend",type=Path)
    dest=ROOT/".runtime/acceptance/companion3/recovery.json"
    dest.parent.mkdir(parents=True,exist_ok=True)
    dest.write_text(json.dumps(exercise(ap.parse_args().previous_backend.resolve()),indent=2)+"\n")

