"""Rehearse the working tree, imported identities and in-place rollback behind the macOS network barrier."""
import argparse
from datetime import UTC, datetime
import errno
import json
import os
from pathlib import Path
import secrets
import shlex
import shutil
import socket
import subprocess
import sys
import tarfile
import tempfile

import psycopg

from app.core.config import ROOT
from backup_baseline import PG_ARCHIVE, checksum, pg_bin, require, run_evidence
from restore_drill import check_api, pg_url, prepare, private_profile, server


from app.core.desktop_assets import desktop_files
from app.core.memory_assets import codec_files


def source_files():
    yield from desktop_files()
    yield from codec_files()
    for name in ("alembic.ini", "pyproject.toml", "uv.lock", "README.md"):
        yield ROOT / name
    for name in ("plugin.mjs", "package.json"):
        yield ROOT / "integrations/dsh" / name
    for folder in ("app", "migrations", "scripts", "tests"):
        yield from sorted(p for p in (ROOT / folder).rglob("*") if p.is_file() and p.suffix in {".py",".html",".mako",".js"})


def package(path):
    with tarfile.open(path, "x:gz") as archive:
        for source in source_files():
            require(not source.is_symlink(), "Unexpected source symlink")
            archive.add(source, arcname=str(source.relative_to(ROOT.parent)), recursive=False)
        archive.add(ROOT.parent / "启动小肥鱼.command", arcname="启动小肥鱼.command", recursive=False)


def run_inside(work):
    for endpoint in (("127.0.0.1",18764),("192.0.2.1",443)):
        with socket.socket() as probe:
            require(probe.connect_ex(endpoint) in {errno.EPERM,errno.EACCES}, "IP networking is reachable")
    for original in json.loads(os.environ["FISH_DRILL_DENIED_PATHS"]):
        try:
            os.stat(original)
        except PermissionError:
            continue
        raise RuntimeError("Original directory is visible")
    manifest = json.loads((work/"manifest.json").read_bytes())
    state = manifest["postgres"]["state"]
    expected = state["run14"]
    bindir = pg_bin(manifest["postgres"]["server_version_num"] // 10000)
    backend = work/"candidate/backend"
    env = dict(os.environ,PGHOST=str(work/"socket"),PGPORT="26411",PGUSER="fish_drill",TZ="UTC",
               FISH_DATABASE_URL=pg_url(work,"boot"),FISH_TEST_DATABASE_URL=pg_url(work,"regression"),
               FISH_SETTINGS_TOKEN=secrets.token_urlsafe(32),FISH_ADMIN_TOKEN=secrets.token_urlsafe(32),
               FISH_INGEST_TOKEN=secrets.token_urlsafe(32),LLM_API_BASE="https://127.0.0.1:1/v1")
    def run(args, cwd=backend, capture=False):
        return subprocess.run(args,cwd=cwd,env=env,check=True,text=True,stdout=subprocess.PIPE if capture else None)
    def pg(name,*args):
        run([bindir/name,*args],capture=True)
    def py(*args, folder=backend, capture=False):
        return run([folder/".venv/bin/python","-B",*args],cwd=folder,capture=capture)
    pgdata=work/"pgdata"
    pg("initdb","-D",pgdata,"-U","fish_drill","--auth=trust","--encoding=UTF8","--locale=C")
    opts=shlex.join(["-k",str(work/"socket"),"-p","26411","-c","listen_addresses="])
    pg("pg_ctl","-D",pgdata,"-l",work/"postgres.log","-o",opts,"-w","start")
    result={"ip_network_blocked":True,"originals_inaccessible":True,"qq_enabled":False}
    try:
        pg("createdb","boot")
        pg("createdb","regression")
        pg("pg_restore","--exit-on-error","--single-transaction","--no-owner","--no-acl","--dbname=boot",work/PG_ARCHIVE)
        old=work/"checkout/backend"
        check_old = """import json,os,sys,psycopg
sys.path.insert(0,"scripts")
from backup_baseline import postgres_state
with psycopg.connect(dbname="boot") as db:
 db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
 print(json.dumps(postgres_state(db)))"""
        restored=json.loads(py("-c",check_old,folder=old,capture=True).stdout)
        require(restored==state,"Restored phase 0 tables differ")
        result["old_tables_verified"]=len(restored["tables"])
        py("-m","alembic","upgrade","head")
        py("scripts/migrate_identity.py","apply",str(work/"identity.json"))
        result["import"]=json.loads(py("scripts/migrate_identity.py","apply",str(work/"identity.json"),capture=True).stdout)
        headers={"Authorization":"Bearer "+env["FISH_SETTINGS_TOKEN"]}
        with server(work,"candidate",env) as client:
            result["health"]=check_api(client,expected,env)
            config=client.get("/v1/settings",headers=headers).raise_for_status().json()
            require(not config["owner_bound"],"Imported legacy identity unexpectedly owns QQ")
        # Exercise the normal QQ input, model, outbox and receipt handlers using in-process fixtures only.
        sample = """import sys
sys.path[:0]=["tests","."]
from app.core.config import Settings
from app.core.db import connect
from app.service.chat import ChatService
from app.service.replies import ReplyService
from app.service.agent_settings import AgentSettings
from test_identity import bind,qq
from test_qq import platform
from test_service import Stub
db,sessions=connect(Settings.load().database_url)
chat=ChatService(sessions)
bind(AgentSettings(sessions,"app"),chat,sender="isolated-proof-only")
r=qq(chat,"C2C_MESSAGE_CREATE","phase1-rollback-marker","isolated-proof-only","隔离验收消息")
client=platform([])
worker=ReplyService(sessions,Stub(),client)
assert worker.step() and worker.step() and chat.run(r.run_id).status=="qq_accepted"
print(r.run_id)
client.close()
db.dispose()"""
        run_id=int(py("-c",sample,capture=True).stdout.strip())
        admin={"Authorization":"Bearer "+env["FISH_ADMIN_TOKEN"]}
        with server(work,"candidate",env) as client:
            second=client.get("/v1/settings",headers=headers).raise_for_status().json()
            require(second["home"]==config["home"] and second["roles"]==config["roles"] and second["owner_bound"],
                    "Restart changed home, role or owner binding")
            detail=client.get(f"/v1/admin/runs/{run_id}",headers=admin).raise_for_status().json()
            require(detail["identity"]["owner_match"] and detail["delivery"]["http_status"]==200,"New receipt missing")
        py("-m","alembic","downgrade","0003_monitor_sessions")
        rollback_env = dict(env, PYTHONPATH=str(backend / "scripts"))
        with server(work,"checkout",rollback_env,"rollback_monitor:readonly_app") as client:
            check_api(client,expected,env)
            require(client.post("/v1/simulator/messages",json={}).status_code == 503,"Rollback accepts writes")
            old_detail=client.get(f"/v1/admin/runs/{run_id}",headers=admin).raise_for_status().json()
            require(old_detail["delivery"]==detail["delivery"] and old_detail["transitions"]==detail["transitions"],
                    "Rollback lost the new QQ message, state or receipt")
        py("-m","alembic","upgrade","head")
        with server(work,"candidate",env) as client:
            check_api(client,expected,env)
            final=client.get(f"/v1/admin/runs/{run_id}",headers=admin).raise_for_status().json()
            require(final==detail and client.get("/v1/settings",headers=headers).json()==second,
                    "Re-upgrade changed identity or messages")
        with psycopg.connect(host=env["PGHOST"],port=26411,user="fish_drill",dbname="boot") as db:
            db.execute("SET LOCAL TIME ZONE 'UTC'")
            require(run_evidence(db)==expected,"Historical quote or receipt changed")
        result.update(run14=expected,rollback_retained_new_qq_receipt=True,binding_survived_restart=True,
                      preserved_home_and_role_versions=True,reupgrade_retained_audit=True)
        tests=subprocess.run([backend/".venv/bin/python","-B","-m","pytest","-q","-ra","-p","no:cacheprovider"],
                             cwd=backend,env=env,text=True,stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
        print(tests.stdout,flush=True)
        tests.check_returncode()
        result["pytest"]=tests.stdout.strip().splitlines()[-1]
        require("skipped" not in result["pytest"],"Some PostgreSQL tests were skipped")
        result["evaluation"]=json.loads(py("-m","app.context_engine.evaluation.runner",capture=True).stdout)
        require(len(result["evaluation"])==3 and all(x["budget_ok"] and not x["forbidden_count"] and not x["duplicates"]
                and x["evidence_recall"]==x["speaker_accuracy"]==1 for x in result["evaluation"]),"Context evaluation failed")
        result["completed_utc"]=datetime.now(UTC).isoformat()
        (work/"result.json").write_text(json.dumps(result,ensure_ascii=False,indent=2)+"\n")
    finally:
        pg("pg_ctl","-D",pgdata,"-w","-m","fast","stop")


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bundle",type=Path)
    parser.add_argument("--output",type=Path,required=True)
    parser.add_argument("--uv-cache",type=Path,required=True)
    args=parser.parse_args()
    os.umask(0o077)
    bundle=args.bundle.resolve()
    out=args.output.resolve()/datetime.now(UTC).strftime("%Y%m%dT%H%M%S%fZ")
    out.mkdir(mode=0o700,parents=True)
    archive=out/"working-source.tar.gz"
    package(archive)
    with tempfile.TemporaryDirectory(prefix="fish-phase1-",dir="/private/tmp") as tmp:
        work=Path(tmp)
        shutil.copytree(args.uv_cache,work/"uv-cache",symlinks=False)
        env=prepare(bundle,work)
        shutil.copyfile(bundle/"identity-import.json",work/"identity.json")
        target=work/"candidate"
        target.mkdir()
        with tarfile.open(archive) as source:
            source.extractall(target,filter="data")
        env["FISH_DRILL_DENIED_PATHS"]=json.dumps([str(p) for p in (ROOT,Path.home()/".dsh",
                                                       Path("/Applications/DeepSeek Harness.app")) if p.exists()])
        runner=["/usr/bin/sandbox-exec","-p",private_profile(work)]
        backend=target/"backend"
        subprocess.run([*runner,shutil.which("uv"),"sync","--offline","--locked","--extra","test",
                        "--python",str(Path(sys.executable).resolve()),"--cache-dir",work/"uv-cache","--link-mode","copy"],
                       cwd=backend,env=env,check=True)
        with (out/"drill.log").open("w") as log:
            ret=subprocess.run([*runner,backend/".venv/bin/python","-B","scripts/phase1_drill.py","--inside",work],
                               cwd=backend,env=env,stdout=log,stderr=subprocess.STDOUT)
        if ret.returncode:
            raise RuntimeError("Isolated drill failed; private log: "+str(out/"drill.log"))
        result=json.loads((work/"result.json").read_text())
        result["archive_sha256"]=checksum(archive)
        result["pre_upgrade_manifest_sha256"]=checksum(bundle/"manifest.json")
        (out/"result.json").write_text(json.dumps(result,ensure_ascii=False,indent=2)+"\n")
    print(out)


if __name__=="__main__":
    if len(sys.argv)==3 and sys.argv[1]=="--inside":
        run_inside(Path(sys.argv[2]))
    else:
        main()
