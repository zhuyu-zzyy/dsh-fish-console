"""Cold-boot both releases and rehearse in-place rollback in a network-denied temporary PostgreSQL cluster."""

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
from backup_baseline import checksum, pg_bin, require, run_evidence
from release_source import package
from restore_drill import check_api, pg_url, private_profile, server


def stage(work, bundle):
    manifest = json.loads((bundle / "manifest.json").read_bytes())
    for name, digest in manifest["sha256"].items():
        require(Path(name).name == name and not (bundle / name).is_symlink(), "Invalid backup member")
        require(checksum(bundle / name) == digest, "Snapshot checksum mismatch")
    for name in ("manifest.json", "chat.pgdump"):
        shutil.copyfile(bundle / name, work / name)
    for name in ("home", "tmp", "socket"):
        (work / name).mkdir(mode=0o700)
    return {
        "PATH": os.defpath + ":/opt/homebrew/bin:/usr/local/bin",
        "HOME": str(work / "home"),
        "TMPDIR": str(work / "tmp"),
        "LANG": "en_US.UTF-8",
        "LC_ALL": "C",
        "TZ": "UTC",
        "PYTHONNOUSERSITE": "1",
        "PYTHONDONTWRITEBYTECODE": "1",
        "UV_PYTHON_DOWNLOADS": "never",
    }


def inside(work):
    for endpoint in (("127.0.0.1", 18764), ("192.0.2.1", 443)):
        with socket.socket() as test:
            require(test.connect_ex(endpoint) in {errno.EACCES, errno.EPERM}, "Unexpected IP access")
    for path in json.loads(os.environ["DENIED"]):
        try:
            os.stat(path)
        except PermissionError:
            continue
        raise RuntimeError("Unexpected access to original data")
    manifest = json.loads((work / "manifest.json").read_bytes())
    saved = manifest["postgres"]["state"]
    env = dict(
        os.environ,
        PGHOST=str(work / "socket"),
        PGPORT="26411",
        PGUSER="fish_drill",
        FISH_DATABASE_URL=pg_url(work, "restored"),
        FISH_TEST_DATABASE_URL=pg_url(work, "regression"),
        FISH_SETTINGS_TOKEN=secrets.token_urlsafe(32),
        FISH_ADMIN_TOKEN=secrets.token_urlsafe(32),
        FISH_INGEST_TOKEN=secrets.token_urlsafe(32),
        LLM_API_BASE="https://127.0.0.1:1/v1",
    )
    new, old = work / "candidate/backend", work / "previous/backend"

    def run(args, folder=new, capture=False):
        return subprocess.run(
            args, cwd=folder, env=env, check=True, text=True, stdout=subprocess.PIPE if capture else None
        )

    def py(*args, folder=new, capture=False):
        return run([folder / ".venv/bin/python", "-B", *args], folder, capture)

    def pg(name, *args):
        return run([pg_bin(manifest["postgres"]["server_version_num"] // 10000) / name, *args], capture=True)

    data = work / "pgdata"
    pg("initdb", "-D", data, "-U", "fish_drill", "--auth=trust", "--encoding=UTF8", "--locale=C")
    pg(
        "pg_ctl",
        "-D",
        data,
        "-l",
        work / "pg.log",
        "-o",
        shlex.join(["-k", str(work / "socket"), "-p", "26411", "-c", "listen_addresses="]),
        "-w",
        "start",
    )
    result = {"ip_network_blocked": True, "originals_inaccessible": True, "qq_enabled": False}
    try:
        pg("createdb", "restored")
        pg("createdb", "regression")
        pg(
            "pg_restore",
            "--exit-on-error",
            "--single-transaction",
            "--no-owner",
            "--no-acl",
            "--dbname=restored",
            work / "chat.pgdump",
        )
        snapshot_check = """import sys,json,psycopg
sys.path.insert(0,'scripts')
from backup_baseline import postgres_state
with psycopg.connect(dbname='restored') as db:
 db.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
 print(json.dumps(postgres_state(db)))"""
        require(
            json.loads(py("-c", snapshot_check, folder=old, capture=True).stdout) == saved,
            "Restored baseline tables differ",
        )
        result["restored_tables"] = len(saved["tables"])
        baseline_revision = saved["revision"]
        headers = {"Authorization": "Bearer " + env["FISH_ADMIN_TOKEN"], "X-Fish-Settings-Token": env["FISH_SETTINGS_TOKEN"]}

        def owner_receipt(client):
            row = client.get("/v1/admin/runs/21", headers=headers).raise_for_status().json()
            task = client.get("/v1/admin/runtime/tasks/21", headers=headers).raise_for_status().json()
            require(
                row["identity"]["owner_match"]
                and row["status"] == "qq_accepted"
                and row["delivery"]["http_status"] == 200
                and row["delivery"]["attempts"] == 1
                and task["state"] == "completed",
                "Missing historic owner receipt",
            )
            return row, task

        def desktop_receipts(client):
            result = []
            for number in (24,25):
                entry=client.get("/v1/admin/runs/"+str(number),headers=headers).raise_for_status().json()
                receipt=entry["delivery"]
                require(entry["identity"]["owner_match"] and entry["status"]=="qq_accepted" and receipt["http_status"]==200
                        and receipt["attempts"]==1 and receipt["trace_id"] and receipt["outbound_id"],"Desktop receipt missing")
                result.append(entry)
            return result

        desktop_baseline = None
        owner_baseline = None
        if baseline_revision in {"0005_agent_runtime","0006_external_delegations","0007_desktop_pet","0008_preference_memory","0009_companion_perception"}:
            with server(
                work, "previous", dict(env, PYTHONPATH=str(old / "scripts")), "rollback_monitor:readonly_app"
            ) as client:
                owner_baseline=owner_receipt(client)
                if baseline_revision in {"0007_desktop_pet","0008_preference_memory","0009_companion_perception"}:
                    desktop_baseline=desktop_receipts(client)
        py("-m", "alembic", "upgrade", "head")
        with server(work, "candidate", env) as client:
            result["health"] = check_api(client, saved["run14"], env)
        tests = subprocess.run(
            [new / ".venv/bin/python", "-B", "-m", "pytest", "-q", "-ra", "-p", "no:cacheprovider"],
            cwd=new,
            env=env,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
        )
        print(tests.stdout, flush=True)
        tests.check_returncode()
        result["pytest"] = tests.stdout.strip().splitlines()[-1]
        require("skipped" not in result["pytest"], "Skipped offline tests")
        result["evaluation"] = json.loads(py("-m", "app.context_engine.evaluation.runner", capture=True).stdout)
        require(
            len(result["evaluation"]) == 3
            and all(
                r["evidence_recall"] == r["speaker_accuracy"] == 1
                and not r["duplicates"]
                and not r["forbidden_count"]
                and r["budget_ok"]
                for r in result["evaluation"]
            ),
            "Evaluation failed",
        )
        # Direct script entry is necessary for spawn-based tool workers.
        rid = int(py("scripts/phase2_drill.py", "--sample", capture=True).stdout.strip())
        auth = headers

        def get(client, path):
            return client.get("/v1/admin/" + path, headers=auth).raise_for_status().json()

        with server(work, "candidate", env) as client:
            info = get(client, f"runtime/tasks/{rid}")
            record = get(client, f"runs/{rid}")
            require(
                info["rounds"] == 2
                and info["tools"][0]["state"] == "done"
                and record["delivery"]["http_status"] == 200,
                "Isolated tool loop or QQ fixture receipt is incomplete",
            )
        py("-m", "alembic", "downgrade", baseline_revision)
        with server(
            work, "previous", dict(env, PYTHONPATH=str(old / "scripts")), "rollback_monitor:readonly_app"
        ) as client:
            check_api(client, saved["run14"], env)
            require(get(client, f"runs/{rid}") == record, "Rollback changed the new QQ receipt")
            if owner_baseline:require(owner_receipt(client)==owner_baseline,"Rollback changed #21")
            if desktop_baseline:require(desktop_receipts(client)==desktop_baseline,"Rollback changed #24 or #25")
            require(client.post("/v1/simulator/messages", json={}).status_code == 503, "Rollback accepts ingest")
        py("-m", "alembic", "upgrade", "head")
        with server(work, "candidate", env) as client:
            check_api(client, saved["run14"], env)
            require(
                get(client, f"runtime/tasks/{rid}") == info and get(client, f"runs/{rid}") == record,
                "Re-upgrade lost a checkpoint or receipt",
            )
            if owner_baseline:require(owner_receipt(client)==owner_baseline,"Re-upgrade changed #21")
            if desktop_baseline:require(desktop_receipts(client)==desktop_baseline,"Re-upgrade changed #24 or #25")
        with psycopg.connect(host=env["PGHOST"], port=26411, user="fish_drill", dbname="restored") as db:
            db.execute("SET LOCAL TIME ZONE 'UTC'")
            require(run_evidence(db) == saved["run14"], "Historic group quote or receipt changed")
        result.update(
            previous_revision=baseline_revision,run21_preserved=bool(owner_baseline),run24_25_preserved=bool(desktop_baseline),
            rollback_retained_new_qq_receipt=True,
            reupgrade_retained_steps=True,
            run14=saved["run14"],
            completed_utc=datetime.now(UTC).isoformat(),
        )
        (work / "result.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    finally:
        pg("pg_ctl", "-D", data, "-m", "fast", "-w", "stop")


def sample():
    sys.path.insert(0, str(ROOT / "tests"))
    from app.core.config import Settings
    from app.core.db import connect
    from app.service.chat import ChatService
    from app.service.replies import ReplyService
    from test_identity import qq
    from test_qq import platform
    from test_runtime import Sequence, addition, answer

    engine, sessions = connect(Settings.load().database_url)
    api = platform([])
    try:
        chat = ChatService(sessions)
        r = qq(
            chat, "GROUP_AT_MESSAGE_CREATE", "phase2-marker", "fictional", "隔离工具验收", room="isolated-phase2"
        )
        worker = ReplyService(sessions, Sequence(answer(addition()), answer()), api)
        require(
            worker.step() and worker.step() and chat.run(r.run_id).status == "qq_accepted",
            "Marker was not delivered to fixture",
        )
        print(r.run_id)
    finally:
        api.close()
        engine.dispose()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bundle", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--uv-cache", type=Path, required=True)
    args = parser.parse_args()
    os.umask(0o077)
    bundle = args.bundle.resolve()
    out = args.output.resolve() / datetime.now(UTC).strftime("%Y%m%dT%H%M%S%fZ")
    out.mkdir(parents=True, mode=0o700)
    archive = out / "working-source.tar.gz"
    package(archive)
    with tempfile.TemporaryDirectory(dir="/private/tmp", prefix="fish-runtime-") as tmp:
        work = Path(tmp)
        env = stage(work, bundle)
        env["DENIED"] = json.dumps(
            [
                str(p)
for p in (ROOT.parent, ROOT / ".runtime", Path.home() / ".dsh", Path("/Applications/DeepSeek Harness.app"))
                if p.exists()
            ]
        )
        barrier = ["/usr/bin/sandbox-exec", "-p", private_profile(work)]
        shutil.copytree(args.uv_cache, work / "cache", symlinks=False)
        for name, source in (("previous", bundle / "working-source.tar.gz"), ("candidate", archive)):
            target = work / name
            target.mkdir()
            with tarfile.open(source) as tar:
                tar.extractall(target, filter="data")
            subprocess.run(
                [
                    *barrier,
                    shutil.which("uv"),
                    "sync",
                    "--offline",
                    "--locked",
                    "--extra",
                    "test",
                    "--python",
                    str(Path(sys.executable).resolve()),
                    "--cache-dir",
                    work / "cache",
                    "--link-mode",
                    "copy",
                ],
                cwd=target / "backend",
                env=env,
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        backend = work / "candidate/backend"
        with (out / "drill.log").open("w") as log:
            ret = subprocess.run(
                [*barrier, backend / ".venv/bin/python", "-B", "scripts/phase2_drill.py", "--inside", work],
                cwd=backend,
                env=env,
                stdout=log,
                stderr=subprocess.STDOUT,
            )
        require(ret.returncode == 0, "Drill failed; see " + str(out / "drill.log"))
        result = json.loads((work / "result.json").read_bytes())
        result.update(
            archive_sha256=checksum(archive), pre_upgrade_manifest_sha256=checksum(bundle / "manifest.json")
        )
        (out / "result.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(out)


if __name__ == "__main__":
    if sys.argv[1:2] == ["--inside"]:
        inside(Path(sys.argv[2]))
    elif sys.argv[1:] == ["--sample"]:
        sample()
    else:
        main()
