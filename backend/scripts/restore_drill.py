"""Restore into an ephemeral macOS cluster and cold-boot the archived code without IP networking."""
import argparse
from contextlib import contextmanager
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
import time

import httpx
import psycopg
from sqlalchemy import URL

from backup_baseline import (FALLBACK_ARCHIVE, PG_ARCHIVE, SOURCE_ARCHIVE, SQLITE_FILES, backup_sqlite,
                             checksum, pg_bin, postgres_state, require)


def private_profile(work):
    path = json.dumps(str(work))
    home = json.dumps(str(Path.home().resolve()))
    python = json.dumps(str(Path(sys.base_prefix).resolve()))
    return f'''(version 1)
(allow default)
(deny process-info*)
(allow process-info* (target self))
(deny process-exec (subpath "/Applications/DeepSeek Harness.app"))
(deny network*)
(allow network* (subpath {path}))
(allow network-inbound (local unix-socket))
(deny file-read* (subpath {home}) (subpath "/Applications/DeepSeek Harness.app"))
(allow file-read-metadata (literal {home}))
(allow file-read* (subpath {python}))
(deny file-write*)
(allow file-write* (subpath {path}) (literal "/dev/null") (literal "/dev/tty"))
'''


def prepare(bundle, work):
    manifest = json.loads((bundle / "manifest.json").read_text())
    files = {SOURCE_ARCHIVE, PG_ARCHIVE, *SQLITE_FILES.values()}
    if manifest["fallback_git"]:
        files.add(FALLBACK_ARCHIVE)
    require(manifest["format"] == 1 and set(manifest["sha256"]) == files, "Unexpected backup file list")
    for name in files:
        require(checksum(bundle / name) == manifest["sha256"][name], "Checksum mismatch: " + name)
    for name in (PG_ARCHIVE, *SQLITE_FILES.values(), "manifest.json"):
        shutil.copyfile(bundle / name, work / name)
    for directory in ("home", "tmp", "socket"):
        (work / directory).mkdir(mode=0o700)
    env = {"PATH": os.defpath + ":/opt/homebrew/bin:/usr/local/bin", "HOME": str(work / "home"),
           "TMPDIR": str(work / "tmp"), "LANG": "en_US.UTF-8", "LC_ALL": "C", "TZ": "UTC",
           "PYTHONNOUSERSITE": "1", "PYTHONDONTWRITEBYTECODE": "1", "UV_PYTHON_DOWNLOADS": "never"}
    uv = shutil.which("uv")
    require(uv, "uv is required to install locked dependencies offline")
    folders = [(SOURCE_ARCHIVE, "checkout")]
    if manifest["fallback_git"]:
        folders.append((FALLBACK_ARCHIVE, "fallback"))
    for archive, folder in folders:
        dest = work / folder
        dest.mkdir()
        with tarfile.open(bundle / archive) as tar:
            tar.extractall(dest, filter="data")
        backend = dest / "backend"
        require(not (backend / ".env").exists() and not (backend / ".runtime").exists(),
                "Source archive contains private configuration")
        # Stage a local wheel cache separately; project build hooks also run behind the network barrier.
        subprocess.run(["/usr/bin/sandbox-exec", "-p", private_profile(work), uv, "sync", "--offline", "--locked",
                        "--extra", "test", "--python", str(Path(sys.executable).resolve()),
                        "--cache-dir", work / "uv-cache", "--link-mode", "copy"], cwd=backend, env=env, check=True)
    return env


def pg_url(work, dbname):
    return URL.create("postgresql+psycopg", username="fish_drill", database=dbname,
                      query={"host": str(work / "socket"), "port": "26411"}).render_as_string(hide_password=False)


@contextmanager
def server(work, folder, env, entrypoint="app.bootstrap:create_app"):
    backend = work / folder / "backend"
    sock = work / (folder + ".sock")
    with (work / (folder + ".log")).open("wb") as log:
        proc = subprocess.Popen([backend / ".venv/bin/python", "-m", "uvicorn", entrypoint,
                                 "--factory", "--uds", sock, "--no-access-log"], cwd=backend, env=env,
                                stdin=subprocess.DEVNULL, stdout=log, stderr=log)
        try:
            with httpx.Client(transport=httpx.HTTPTransport(uds=str(sock)), base_url="http://drill",
                              timeout=3, trust_env=False) as client:
                for _ in range(150):
                    if proc.poll() is not None:
                        raise RuntimeError("Cold boot failed: " + log.name)
                    try:
                        response = client.get("/health")
                    except httpx.ConnectError:
                        time.sleep(.1)
                        continue
                    response.raise_for_status()
                    break
                else:
                    raise RuntimeError("Cold boot timed out")
                yield client
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()


def check_api(client, expected, env):
    admin = {"Authorization": "Bearer " + env["FISH_ADMIN_TOKEN"]}
    def get(path):
        response = client.get("/v1/admin/" + path, headers=admin)
        response.raise_for_status()
        return response.json()

    require(client.get("/admin").status_code == 200, "Monitor page is unavailable")
    require(get("channels/qq") == {"configured": False, "state": "disabled"}, "QQ is enabled in drill")
    if expected is None:
        return client.get("/health").raise_for_status().json()
    run = get("runs/14")
    d = run["delivery"]
    require((run["model"], run["context_trace"]["persona_version"], run["status"]) ==
            (expected["model"], expected["persona"], expected["status"]), "API run mismatch")
    timeline = get(f"conversations/{run['conversation_id']}/messages?limit=200")
    messages = {item["id"]: item for item in timeline}
    quoted, trigger, sent = [messages[expected[key]] for key in ("quoted_message", "trigger_message", "sent_message")]
    require(trigger["reply_to"] == quoted["external_id"] and trigger["quoted_ref"] in
            (quoted["external_id"], quoted["platform_ref"]) and sent["reply_to"] == trigger["external_id"],
            "API lost the native quote chain")
    require(d["body"] == sent["text"] and d["trigger_id"] == trigger["external_id"] and
            d["outbound_id"] == sent["external_id"] and d["reference"] == sent["platform_ref"] and
            d["trace_id"] and (d["http_status"], d["attempts"]) == (expected["http_status"], expected["send_attempts"]),
            "API delivery receipt mismatch")
    return client.get("/health").json()


def inside(work):
    # Only the parent can read the originals. Verify the kernel boundary before starting any server or worker.
    for endpoint in (("127.0.0.1", 18764), ("192.0.2.1", 443)):
        with socket.socket() as probe:
            probe.settimeout(2)
            require(probe.connect_ex(endpoint) in {errno.EPERM, errno.EACCES}, "IP networking is not blocked")
    for original in json.loads(os.environ["FISH_DRILL_DENIED_PATHS"]):
        try:
            os.stat(original)
        except PermissionError:
            continue
        raise RuntimeError("Original data is accessible: " + original)
    manifest = json.loads((work / "manifest.json").read_text())
    result = {"git": manifest["git"], "fallback_git": manifest["fallback_git"], "ip_network_blocked": True,
              "originals_inaccessible": True, "qq_configured": False, "sqlite": {}}
    for name in SQLITE_FILES.values():
        restored = backup_sqlite(work / name, work / ("restored-" + name))
        saved = manifest["sqlite"][name]["state"]
        require(restored["state"] == saved, "Restored SQLite differs: " + name)
        result["sqlite"][name] = {"user_version": saved["user_version"], "tables_verified": len(saved["tables"])}
    bindir = pg_bin(manifest["postgres"]["server_version_num"] // 10000)
    pgdata = work / "pgdata"
    env = dict(os.environ, PGHOST=str(work / "socket"), PGPORT="26411", PGUSER="fish_drill")
    def pg(binary, *args, quiet=False):
        subprocess.run([bindir / binary, *args], env=env, check=True,
                       stdout=subprocess.DEVNULL if quiet else None)

    pg("initdb", "-D", pgdata, "-U", "fish_drill", "--auth=trust", "--encoding=UTF8", "--locale=C", quiet=True)
    options = shlex.join(["-k", str(work / "socket"), "-p", "26411", "-c", "listen_addresses="])
    pg("pg_ctl", "-D", pgdata, "-l", work / "postgres.log", "-o", options, "-w", "start", quiet=True)
    try:
        pg("createdb", "restored")
        pg("pg_restore", "--exit-on-error", "--single-transaction", "--no-owner", "--no-acl",
           "--dbname=restored", work / PG_ARCHIVE)
        with psycopg.connect(host=env["PGHOST"], port=26411, user="fish_drill", dbname="restored") as db:
            db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            state = postgres_state(db)
        require(state == manifest["postgres"]["state"], "Restored PostgreSQL tables or run 14 differ")
        result.update(schema=state["revision"], pg_tables_verified=len(state["tables"]), run14=state["run14"])
        pg("createdb", "--template=restored", "boot")
        pg("createdb", "regression")
        env.update(FISH_DATABASE_URL=pg_url(work, "boot"), FISH_TEST_DATABASE_URL=pg_url(work, "regression"),
                   FISH_ADMIN_TOKEN=secrets.token_urlsafe(32), FISH_INGEST_TOKEN=secrets.token_urlsafe(32),
                   LLM_API_BASE="https://127.0.0.1:1/v1")
        with server(work, "checkout", env) as client:
            health = check_api(client, state["run14"], env)
            require(health["build"] == manifest["build"] and health["schema_revision"] == state["revision"],
                    "Archived server/DB pair differs")
            result["build"] = health["build"]
            marker = client.post("/v1/simulator/messages", headers={"Authorization": "Bearer " + env["FISH_INGEST_TOKEN"]},
                                 json={"bot_id": "fish-drill", "kind": "group", "conversation_key": "rollback",
                                       "message_id": "drill-only", "sender_id": "probe", "display_name": "恢复演练",
                                       "text": "隔离回退标记"})
            marker.raise_for_status()
            require(marker.json()["status"] == "skipped", "Marker unexpectedly triggered a reply")
        if manifest["fallback_git"]:
            with server(work, "fallback", env) as client:
                check_api(client, state["run14"], env)
                surviving = client.get("/v1/admin/runs/" + str(marker.json()["run_id"]),
                                       headers={"Authorization": "Bearer " + env["FISH_ADMIN_TOKEN"]})
                require(surviving.json()["status"] == "skipped", "Rollback lost a post-backup message")
                result["fallback_retained_new_message"] = True
        backend = work / "checkout/backend"
        python = backend / ".venv/bin/python"
        tests = subprocess.run([python, "-B", "-m", "pytest", "-q", "-ra", "-p", "no:cacheprovider"],
                               cwd=backend, env=env, text=True, stdout=subprocess.PIPE)
        print(tests.stdout, flush=True)
        tests.check_returncode()
        result["pytest"] = tests.stdout.strip().splitlines()[-1]
        scores = subprocess.check_output([python, "-B", "-m", "app.context_engine.evaluation.runner"],
                                         cwd=backend, env=env, text=True)
        result["context_evaluation"] = json.loads(scores)
        require(result["context_evaluation"] and all(row["budget_ok"] and not row["forbidden_count"]
                and not row["duplicates"] and row["evidence_recall"] == 1 and row["speaker_accuracy"] == 1
                for row in result["context_evaluation"]), "Context evaluation failed")
    finally:
        pg("pg_ctl", "-D", pgdata, "-w", "-m", "fast", "stop", quiet=True)
    result["completed_utc"] = datetime.now(UTC).isoformat()
    (work / "result.json").write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bundle", type=Path)
    parser.add_argument("--uv-cache", type=Path, required=True, help="Populated, offline dependency cache")
    args = parser.parse_args()
    bundle = args.bundle.resolve()
    os.umask(0o077)
    require(sys.platform == "darwin", "This restore drill requires the macOS network sandbox")
    with tempfile.TemporaryDirectory(prefix="fish-restore-", dir="/private/tmp") as temporary:
        work = Path(temporary)
        # Copy only the dependency cache. Credentials and project configuration are never copied.
        shutil.copytree(args.uv_cache, work / "uv-cache", symlinks=False)
        env = prepare(bundle, work)
        originals = [bundle, Path(__file__).resolve().parents[1] / ".runtime",
                     Path.home() / ".dsh", Path("/Applications/DeepSeek Harness.app")]
        env["FISH_DRILL_DENIED_PATHS"] = json.dumps([str(p) for p in originals if p.exists()])
        backend = work / "checkout/backend"
        subprocess.run(["/usr/bin/sandbox-exec", "-p", private_profile(work), backend / ".venv/bin/python",
                        "-B", backend / "scripts/restore_drill.py", "--inside", work], cwd=backend, env=env, check=True)
        result = bundle / ("restore-" + datetime.now(UTC).strftime("%Y%m%dT%H%M%S%fZ") + ".json")
        with result.open("xb") as out:
            out.write((work / "result.json").read_bytes())
        print(result)


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--inside":
        inside(Path(sys.argv[2]))
    else:
        main()
