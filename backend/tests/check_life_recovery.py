"""Cold restart, restore and cross-version read/write using synthetic disposable data."""
from datetime import UTC, datetime, timedelta
from pathlib import Path
import json
import os
import shlex
import subprocess
import sys
from uuid import UUID

from alembic import command
from alembic.config import Config
from sqlalchemy import select, text
from app.core.config import ROOT
from app.core.db import connect
from app.models.emotion import EmotionState
from app.schemas.emotion import EmotionEvent
from app.schemas.emotion_life import LifeSchedule, ScheduleEdit
from app.service.emotions import EmotionService
from app.service.life_settings import LifeSettings
from app.utils.clock import now
from backup_baseline import pg_bin
from restore_drill import pg_url
from smoke_agent import empty_cluster
from test_emotions_postgres import home

START=datetime(2026,12,9,tzinfo=UTC)
KEY=UUID(int=54321)
OUT=ROOT.parent/"docs/evidence/emotion-stage5"


def reaction(i, at):
    return EmotionEvent(event_id=UUID(int=KEY.int+i),kind="task_succeeded",occurred_at=at,intensity=.85)


def check(sessions):
    clock=lambda:START+timedelta(minutes=15)
    service=EmotionService(sessions,clock)
    assert not service.record(reaction(0, START)).applied
    before=service.current()
    after=service.record(reaction(3, clock())).reading
    return before.state.model_dump(mode="json"),after.state.model_dump(mode="json")


def main():
    report={}
    with empty_cluster() as work:
        pg=pg_bin(18)
        env={"PATH":os.defpath,"LC_ALL":"C","PGHOST":str(work/"socket"),"PGPORT":"26411","PGUSER":"fish_drill"}
        def run(name,*args):
            subprocess.run([pg/name,*args],env=env,check=True,stdout=subprocess.DEVNULL)
        db,sessions=connect(pg_url(work,"runtime_smoke"))
        with db.begin() as conn:
            cfg=Config(str(ROOT/"alembic.ini"));cfg.attributes["connection"]=conn
            command.upgrade(cfg,"head")
            report["schema"]=conn.scalar(text("select version_num from alembic_version"))
        home(sessions)
        settings=LifeSettings(sessions,lambda:START)
        config=settings.schedule()
        settings.schedule(ScheduleEdit(role_id=config["role_id"],revision=0,schedule=LifeSchedule(enabled=True)))
        for i in range(3):
            wall=START+timedelta(minutes=i)
            assert EmotionService(sessions,lambda:wall).record(reaction(i,wall)).applied
        with sessions() as tx:
            raw=tx.scalar(select(EmotionState.anchor))
        backup=work/"synthetic.dump"
        run("pg_dump","-Fc","-f",backup,"runtime_smoke")
        before=check(sessions)
        db.dispose()
        # Stop and start the private postmaster. Existing production or development clusters are unrelated.
        run("pg_ctl","-D",work/"data","-m","fast","-w","stop")
        run("pg_ctl","-D",work/"data","-l",work/"restart.log","-o",
            shlex.join(["-k",str(work/"socket"),"-p","26411","-c","listen_addresses="]),"-w","start")
        run("createdb","life_restored")
        run("pg_restore","--exit-on-error","-d","life_restored",backup)
        url=pg_url(work,"life_restored")
        restored,reader=connect(url)
        with reader() as tx:
            assert raw==tx.scalar(select(EmotionState.anchor))
        assert LifeSettings(reader,now).schedule()["schedule"].enabled
        assert check(reader)==before
        report.update(cold_postgres_restart=True,backup_bytes=backup.stat().st_size,identical_next_event=True,
                      duplicate_suppressed=True,raw_anchor_exact=True)
        previous=ROOT.parents[1]/"dsh-fish-console-emotion-stage4"/"backend"
        if not (previous/"app/core/version.py").is_file():
            raise RuntimeError("需要已验收的第四阶段源码进行兼容回读")
        source="""from datetime import datetime,UTC
from uuid import UUID
import sys
from app.core.db import connect
from app.service.emotions import EmotionService
from app.schemas.emotion import EmotionEvent
db,s=connect(sys.argv[1]);at=datetime(2026,12,9,1,tzinfo=UTC);svc=EmotionService(s,lambda:at)
assert svc.current().revision==4
assert svc.record(EmotionEvent(event_id=UUID(int=99999),kind="discovery",occurred_at=at)).reading.revision==5
db.dispose()
"""
        subprocess.run([sys.executable,"-B","-c",source,url],cwd=previous,
                       env={**env,"PYTHONPATH":str(previous)},check=True)
        assert len(EmotionService(reader).history())==5
        assert LifeSettings(reader,now).schedule()["revision"]==1
        report.update(stage4_read_and_append=True,stage5_reopen=True,retained_events=5)
        restored.dispose()
    (OUT/"recovery.json").write_text(json.dumps(report,indent=2))
    print(json.dumps(report))


if __name__=="__main__":
    main()
