"""Isolated a3 → a4 → a3 → a4 rehearsal with a real a3 writer and synthetic QQ receipts."""
import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess

from alembic import command
import psycopg
import httpx
from uuid import uuid4
from sqlalchemy import select
from app.core.config import ROOT
from app.core.db import connect
from app.models.companionship import CompanionPolicy, CompanionTask
from app.models.chat import Message, Outbox
from app.crud import companion_routing
from backup_baseline import pg_bin, postgres_state
from check_companion_topics_restore import migrate
from restore_drill import pg_url
from smoke_agent import empty_cluster
from test_companion_topics import native, incoming, generate
from test_companion_scheduler import fixture, opts, schedule
from test_runtime import Sequence, answer

OLD,NEW="0013_companion_topics","0014_companion_routing"
WRITER="""
import os
from pathlib import Path
from app.core.config import ROOT
from app.core.db import connect
from app.core.version import SCHEMA_REVISION,release_version
from app.schemas.companionship import CompanionOptions
from app.crud import companionship
from app.service.chat import ChatService
from app.service.replies import ReplyService
from app.stores.qq import QQClient
from test_preference_memory import receive
from test_runtime import Sequence,answer
import httpx
assert ROOT==Path.cwd() and release_version()=="1.2.0a3" and SCHEMA_REVISION=="0013_companion_topics"
engine,sessions=connect(os.environ["QA_DB"])
with sessions() as db:
    options=CompanionOptions.model_validate(companionship.policy(db).options)
    assert not options.enabled and options.target=="pet"
def send(req):
    if req.url.path.endswith("getAppAccessToken"):
        return httpx.Response(200,json={"access_token":"fixture","expires_in":7200})
    return httpx.Response(200,json={"id":"rollback-answer"},headers={"x-tps-trace-id":"rollback-receipt"})
qq=QQClient("app","fixture",httpx.MockTransport(send))
chat=ChatService(sessions,"app")
receipt=receive(chat,"C2C_MESSAGE_CREATE","rollback-question","合成引用",quoted=os.environ["QA_QUOTE"])
worker=ReplyService(sessions,Sequence(answer()),qq)
assert worker.step() and worker.step() and chat.run(receipt.run_id).status=="qq_accepted"
qq.close()
engine.dispose()
"""


def exercise(previous):
    with empty_cluster() as work:
        env={"PATH":os.defpath,"LC_ALL":"C","PGHOST":str(work/"socket"),"PGPORT":"26411","PGUSER":"fish_drill"}
        def pg(name,*args):
            subprocess.run([pg_bin(18)/name,*args],env=env,check=True,stdout=subprocess.DEVNULL)
        def state(name,dump=None):
            with psycopg.connect(host=env["PGHOST"],port=26411,user=env["PGUSER"],dbname=name) as c:
                c.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
                result=postgres_state(c,verify_run14=False)
                if dump:
                    snap=c.execute("SELECT pg_export_snapshot()").fetchone()[0]
                    pg("pg_dump","-Fc","--no-owner","--no-acl","--snapshot",snap,"-f",dump,name)
                return result
        def roundtrip(name):
            dump=work/(name+".dump")
            original=state("runtime_smoke",dump)
            pg("createdb",name)
            pg("pg_restore","--exit-on-error","--single-transaction","--no-owner","--no-acl","-d",name,dump)
            assert original==state(name)
            return original,sha256(dump.read_bytes()).hexdigest()
        eng,db=connect(pg_url(work,"runtime_smoke"))
        try:
            migrate(eng,command.upgrade,OLD)
            service,_=fixture(db, lambda req: httpx.Response(200, json={"id":uuid4().hex},
                headers={"x-tps-trace-id":"synthetic-receipt"}))
            try:
                incoming(service,"升级前的合成问题"); generate(service,Sequence(answer()))
                before,old_hash=roundtrip("before_upgrade")
                migrate(eng,command.upgrade,NEW)
                opts(service,enabled=True,target="smart",smart_qq=True,mac_activity=True)
                reply=incoming(service,"升级后的合成问题"); generate(service,Sequence(answer()))
                with db() as tx:ref=tx.get_one(Message,tx.get_one(Outbox,reply.run_id).delivered_message_id).external_id
                native(service,"还在忙");generate(service,Sequence(answer()))
                pending=schedule(service,"pet")["id"]
                service.tick()
                after,new_hash=roundtrip("after_upgrade")
            finally:service.qq.close()
        finally:eng.dispose()
        eng,db=connect(pg_url(work,"after_upgrade"))
        try:
            migrate(eng,command.downgrade,OLD)
            rolled=state("after_upgrade")
            for table in ("messages","outbox","reply_runs"):
                assert rolled["tables"][table]==after["tables"][table]
            subprocess.run([previous/".venv/bin/python","-B","-c",WRITER],cwd=previous,check=True,
                env={**env,"PYTHONPATH":f"{previous}:{previous/'tests'}","QA_DB":pg_url(work,"after_upgrade"),"QA_QUOTE":ref})
            written=state("after_upgrade")
            migrate(eng,command.upgrade,NEW)
            final=state("after_upgrade")
            for table in ("messages","outbox","reply_runs"):
                assert final["tables"][table]==written["tables"][table]
            assert final["tables"]["messages"]["rows"]==after["tables"]["messages"]["rows"]+2
            for table in ("fish_owner_quiet_periods","fish_routing_decisions"):
                assert after["tables"][table]["rows"]>0 and after["tables"][table]==final["tables"][table]
            with db() as tx:
                assert not tx.get_one(CompanionPolicy,1).options["enabled"]
                assert tx.get_one(CompanionTask,pending).state=="cancelled"
                assert tx.scalar(select(Message.reply_to).where(Message.external_id=="rollback-question"))==ref
            return {"old_schema":OLD,"new_schema":NEW,"previous_writer":"1.2.0a3","synthetic_data_only":True,
                    "before_digest":old_hash,"after_digest":new_hash,"before_tables":len(before["tables"]),
                    "after_tables":len(after["tables"]),"both_restored_exactly":True,"upgrade_messages":after["tables"]["messages"]["rows"],
                    "after_rollback_writer_messages":final["tables"]["messages"]["rows"],"quotation_and_receipt_retained":True,
                    "quiet_period_and_journal_retained":True,"automatic_delivery_disabled_on_rollback":True}
        finally:eng.dispose()


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("previous_backend",type=Path)
    path=ROOT/".runtime/acceptance/companion4/recovery.json"
    path.write_text(json.dumps(exercise(p.parse_args().previous_backend.resolve()),indent=2)+"\n")

