"""Cold-boot the allowlisted distribution with a restored DB and OS-denied IP, old data and DSH."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import sysconfig
import tarfile

from app.core.config import ROOT
from backup_baseline import checksum,pg_bin
from release_source import package
from restore_drill import pg_url, private_profile
from smoke_agent import empty_cluster

COLD = """
import json,os,socket,sys
from pathlib import Path
from time import perf_counter
from sqlalchemy import event,text
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from app.bootstrap import create_app
from app.core.config import ROOT,Settings
from app.core.db import connect
from app.core.version import build_id,release_version
from app.service.emotions import EmotionService
from app.stores.pet_window import PetWindow
check=Path(os.environ['BLOCKED_FILE'])
try: check.read_bytes()
except PermissionError: pass
else: raise AssertionError('old tree readable')
try: socket.create_connection(('127.0.0.1',18764),.3)
except PermissionError: pass
else: raise AssertionError('IP accessible')
engine,s=connect(sys.argv[1])
cfg=Config(str(ROOT/'alembic.ini'))
with engine.begin() as c:
 cfg.attributes['connection']=c; command.upgrade(cfg,'head')
settings=Settings(sys.argv[1], 'i'*32,'r'*32,'',base_url='https://127.0.0.1:1/v1',
                   settings_token='s'*32, pet_directory=ROOT/'.runtime/desktop')
assert not settings.qq_app_id and not settings.qq_app_secret
class Offline:
 def close(self): pass
with TestClient(create_app(settings,model=Offline(),start_worker=False)) as api:
 h=api.get('/health').json()
 assert h['build']==sys.argv[2] and h['schema_revision']=='0012_emotion_dialogue'
 assert api.get('/admin?channel=qq').is_success and api.get('/emotions').is_success and api.get('/settings').is_success
 headers={'Authorization':'Bearer '+settings.settings_token}
 overview=api.get('/v1/settings/emotions',headers=headers).json()
 assert any(v['audience']=='owner_direct' for v in overview['scopes'])
 owner=next(v for v in overview['scopes'] if v['audience']=='owner_direct')
 before=api.get('/v1/settings/emotions/scopes/'+owner['key']+'/data-use',headers=headers).json()
 assert before['revision']==0 and not before['effective_persist'] and not any(before['uses'].values())
 app_uses=[]
 def observe(c,cur,sql,*rest):
  app_uses.append(sql.lstrip().split()[0].upper())
 event.listen(engine,'before_cursor_execute',observe)
 try:
  start=perf_counter()
  for i in range(100): EmotionService(s).current(run_id=int(owner['key'][4:]))
  elapsed=perf_counter()-start
 finally: event.remove(engine,'before_cursor_execute',observe)
 dml=sum(k in {'INSERT','UPDATE','DELETE','MERGE','ALTER','CREATE'} for k in app_uses)
 assert dml==0
engine.dispose()
print(json.dumps({'health':h,'copied_owner_scope_found':True,'grants_at_boot':0,'observations':100,
                  'observed_sql_writes':dml,'observation_mean_ms':round(elapsed*10,3),'ip_blocked':True,
                  'project_and_dev_trees_denied':True,'model_calls':0,'qq_workers':0}))
"""

def verify(bundle, out, archive):
    with empty_cluster() as w:
        pkg = w/"source"
        pkg.mkdir()
        package(archive)
        with tarfile.open(archive,"r:gz") as files:
            files.extractall(pkg,filter="data")
        env={"PATH":os.defpath,"LC_ALL":"C","PGHOST":str(w/"socket"),"PGPORT":"26411","PGUSER":"fish_drill"}
        subprocess.run([pg_bin(18)/"pg_restore","--exit-on-error","--single-transaction","--no-owner","--no-acl",
                       "-d","runtime_smoke",bundle/"chat.pgdump"],env=env,check=True)
        shutil.copytree(sysconfig.get_path("purelib"),w/"vendor",ignore=shutil.ignore_patterns("__pycache__","__editable__*","*.pth"))
        profile=w/"cold.sb"
        profile.write_text(private_profile(w))
        from app.core.version import build_id
        source=pkg/"backend"
        env.update(PYTHONPATH=str(source)+os.pathsep+str(w/"vendor"),HOME=str(w),BLOCKED_FILE=str(ROOT/"app/core/version.py"))
        result=subprocess.check_output(["/usr/bin/sandbox-exec","-f",str(profile),sys._base_executable,"-B","-s","-c",
                    COLD,pg_url(w,"runtime_smoke"),build_id()],env=env,cwd=source,text=True)
        values=json.loads(result)
        values["archive_sha256"]=checksum(archive)
        out.write_text(json.dumps(values,indent=2))
        print(result)

if __name__=="__main__":
    p=argparse.ArgumentParser()
    p.add_argument("bundle",type=Path)
    p.add_argument("report",type=Path)
    p.add_argument("archive",type=Path)
    a=p.parse_args()
    verify(a.bundle.resolve(),a.report.resolve(),a.archive.resolve())
