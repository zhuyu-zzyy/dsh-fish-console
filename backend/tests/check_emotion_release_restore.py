"""Rehearse the genuine 0009 snapshot over Unix sockets with synthetic receipts and no internet."""
import argparse
from datetime import UTC, datetime
import json
import os
from pathlib import Path
import socket
import subprocess
import sys

import psycopg
from alembic import command
from alembic.config import Config
from app.core.config import ROOT
from app.core.db import connect
from backup_baseline import checksum, pg_bin, postgres_state
from restore_drill import pg_url
from smoke_agent import empty_cluster

OLD = "0009_companion_perception"
NEW = "0012_emotion_dialogue"

# Run the actual service/outbox of each source version. Neither the model nor QQ uses the network.
MARKER = """
import socket,sys
def guard(event,args):
    if event=="socket.connect" and args[0].family!=socket.AF_UNIX:raise PermissionError("IP disabled")
sys.addaudithook(guard)
from app.core.db import connect
from app.service.chat import ChatService
from app.service.replies import ReplyService
from test_identity import qq
from test_qq import platform
from test_service import Stub
from sqlalchemy import text
db,s=connect(sys.argv[1])
with s() as tx:
    assert tx.scalar(text("select count(*) from reply_runs where status in ('pending','generating','queued')"))==0
chat=ChatService(s,"app")
rec=qq(chat,"C2C_MESSAGE_CREATE","release-"+sys.argv[2], "release-"+sys.argv[2], "隔离回滚合成消息")
client=platform([])
try:
    worker=ReplyService(s,Stub(),client)
    assert worker.step() and worker.step()
    assert chat.run(rec.run_id).status=="qq_accepted"
    print(rec.run_id)
finally:
    client.close()
    db.dispose()
"""

def rehearse(bundle, previous):
    manifest=json.loads((bundle/"manifest.json").read_text())
    assert checksum(bundle/"chat.pgdump")==manifest["sha256"]["chat.pgdump"]
    with empty_cluster() as work:
        url=pg_url(work,"runtime_smoke")
        env={"PATH":os.defpath,"PGHOST":str(work/"socket"),"PGPORT":"26411","PGUSER":"fish_drill","LC_ALL":"C"}
        subprocess.run([pg_bin(18)/"pg_restore","--exit-on-error","--single-transaction","--no-owner","--no-acl",
                       "-d","runtime_smoke",bundle/"chat.pgdump"],env=env,check=True)
        db,_=connect(url)
        def state():
            with psycopg.connect(host=env["PGHOST"],port=26411,dbname="runtime_smoke",user="fish_drill") as tx:
                tx.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
                return postgres_state(tx)
        def migrate(fn,revision):
            cfg=Config(str(ROOT/"alembic.ini"))
            with db.begin() as tx:
                cfg.attributes["connection"]=tx
                fn(cfg,revision)
        def write(path,name):
            return int(subprocess.check_output([sys.executable,"-B","-c",MARKER,url,name],cwd=path,
                       env={**env,"PYTHONPATH":".:scripts:tests"},text=True).strip())
        def receipts(ids):
            with psycopg.connect(host=env["PGHOST"],port=26411,dbname="runtime_smoke",user="fish_drill") as tx:
                rows=tx.execute("""SELECT r.id,r.status,o.http_status,o.attempts,o.trace_id IS NOT NULL,
                           m.external_id IS NOT NULL,m.reply_to=i.external_id
                    FROM reply_runs r JOIN outbox o ON r.id=o.run_id JOIN messages m ON m.id=o.delivered_message_id
                    JOIN messages i ON r.trigger_id=i.id WHERE r.id=ANY(%s) ORDER BY r.id""",(ids,)).fetchall()
                assert len(rows)==len(ids) and all(row[1:]==("qq_accepted",200,1,True,True,True) for row in rows)
                return [row[0] for row in rows]
        try:
            old=state()
            assert old==manifest["postgres"]["state"] and old["revision"]==OLD
            history=receipts([14,21,24,25])
            migrate(command.upgrade,NEW)
            first=state()
            core=set(old["tables"])-{"alembic_version"}
            assert all(first["tables"][k]==old["tables"][k] for k in core)
            assert first["tables"]["fish_emotion_uses"]["rows"]==0
            synthetic_up=write(ROOT,"up")
            up=state()
            migrate(command.downgrade,OLD)
            down=state()
            assert all(up["tables"][k]==down["tables"][k] for k in core)
            emotion=set(first["tables"])-set(old["tables"])
            assert all(up["tables"][k]==down["tables"][k+"_saved"] for k in emotion)
            receipts([*history,synthetic_up])
            synthetic_down=write(previous,"down")
            rollback_written=state()
            migrate(command.upgrade,NEW)
            final=state()
            assert all(final["tables"][k]==rollback_written["tables"][k] for k in core)
            assert all(final["tables"][k]==up["tables"][k] for k in emotion)
            assert final["run14"]==old["run14"]
            receipts([*history,synthetic_up,synthetic_down])
            return {"tested_utc":datetime.now(UTC).isoformat(),"exact_restore_tables":len(old["tables"]),
                    "preexisting_tables_verified":sorted(core),"archived_and_restored_emotion_tables":sorted(emotion),
                    "revisions":[OLD,NEW,OLD,NEW],"historical_receipts":history,"run14_quote_exact":True,
                    "synthetic_accepted_during_upgrade_and_rollback":[synthetic_up,synthetic_down],"real_deliveries":0}
        finally:
            db.dispose()


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("bundle",type=Path)
    parser.add_argument("previous_backend",type=Path)
    parser.add_argument("report",type=Path)
    args=parser.parse_args()
    result=rehearse(args.bundle.resolve(),args.previous_backend.resolve())
    args.report.write_text(json.dumps(result,indent=2))
    print(result["revisions"],result["historical_receipts"],result["synthetic_accepted_during_upgrade_and_rollback"])
