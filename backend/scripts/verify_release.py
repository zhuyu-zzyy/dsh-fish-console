"""Verify an operator's source-paired backup on macOS without network access or production credentials."""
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
from backup_baseline import PG_ARCHIVE, checksum, pg_bin, postgres_state, require
from phase2_drill import stage
from restore_drill import check_api, pg_url, private_profile, server


def verify_qq_runs(client, env):
    headers = {"Authorization": "Bearer " + env["FISH_ADMIN_TOKEN"]}
    authorized = {**headers, "X-Fish-Settings-Token": env["FISH_SETTINGS_TOKEN"]}
    verified = []

    def get(path, access):
        return client.get("/v1/admin/" + path, headers=access).raise_for_status().json()

    with psycopg.connect(host=env["PGHOST"], port=26411, user="fish_drill", dbname="restored") as db:
        for number in json.loads(env["FISH_VERIFY_QQ_RUNS"]):
            run = get(f"runs/{number}", authorized)
            delivery = run["delivery"]
            proactive = delivery.get("mode") == "proactive"
            accepted = delivery.get("result") == "accepted" if proactive else run["status"] == "qq_accepted"
            require(accepted and delivery["http_status"] == 200 and delivery["trace_id"] and delivery["outbound_id"],
                    f"Missing accepted QQ receipt for run {number}")
            room = delivery["conversation_id"] if proactive else run["conversation_id"]
            row = db.execute("SELECT m.id, r.kind, m.seq FROM messages m JOIN rooms r ON r.id=m.room_id "
                             "WHERE m.room_id=%s AND m.external_id=%s AND m.role='assistant'",
                             (room, delivery["outbound_id"])).fetchone()
            require(row is not None, f"Missing delivered message for run {number}")
            path = f"conversations/{room}/messages?after={row[2]-1}&limit=1"
            page = get(path, authorized)
            require(len(page) == 1, f"Missing room timeline entry for run {number}")
            message = page[0]
            require(message["id"] == row[0] and message["run_id"] == number and message["text"] == delivery["body"],
                    f"Delivery and timeline disagree for run {number}")
            if row[1] == "direct":
                masked = get(path, headers)[0]
                require(masked["content_hidden"] and not masked["text"], "Private timeline is visible")
            verified.append({"run": number, "message": row[0], "mode": "proactive" if proactive else "passive",
                             "http": delivery["http_status"], "attempts": delivery.get("attempts"), "trace": True})
    return verified


def verify(work):
    for address in (("127.0.0.1", 18764), ("192.0.2.1", 443)):
        with socket.socket() as test:
            require(test.connect_ex(address) in (errno.EPERM, errno.EACCES), "IP barrier missing")
    for path in json.loads(os.environ["DENIED"]):
        try:
            os.stat(path)
        except PermissionError:
            continue
        raise RuntimeError("Original installation visible")
    manifest = json.loads((work / "manifest.json").read_bytes())
    expected = manifest["postgres"]["state"]
    env = dict(os.environ, PGHOST=str(work / "socket"), PGPORT="26411", PGUSER="fish_drill",
               FISH_DATABASE_URL=pg_url(work, "restored"), FISH_ADMIN_TOKEN=secrets.token_urlsafe(32),
               FISH_SETTINGS_TOKEN=secrets.token_urlsafe(32), FISH_INGEST_TOKEN=secrets.token_urlsafe(32))
    binaries = pg_bin(manifest["postgres"]["server_version_num"] // 10000)

    def pg(name, *args):
        subprocess.run([binaries / name, *args], env=env, check=True, stdout=subprocess.DEVNULL)

    data = work / "data"
    pg("initdb", "-D", data, "-U", "fish_drill", "--auth=trust", "--encoding=UTF8", "--locale=C")
    options = shlex.join(["-k", str(work / "socket"), "-p", "26411", "-c", "listen_addresses="])
    pg("pg_ctl", "-D", data, "-l", work / "db.log", "-o", options, "-w", "start")
    try:
        pg("createdb", "restored")
        pg("pg_restore", "--single-transaction", "--exit-on-error", "--no-owner", "--no-acl",
           "--dbname=restored", work / PG_ARCHIVE)
        with psycopg.connect(host=env["PGHOST"], port=26411, user="fish_drill", dbname="restored") as db:
            db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            actual = postgres_state(db) if expected["run14"] else postgres_state(db, verify_run14=False)
        require(actual == expected, "Restored table hashes, revision or historic receipt differ")
        with server(work, "release", env) as client:
            health = check_api(client, actual["run14"], env)
            require(health["build"] == manifest["build"] and health["schema_revision"] == actual["revision"],
                    "Restored server and snapshot mismatch")
            require(client.get("/settings").status_code == 200, "Missing settings UI")
            receipts = verify_qq_runs(client, env)
        extra = {}
        if os.environ.get("FISH_VERIFY_EMOTION") == "1":
            from emotion_drill import exercise
            extra["emotion"] = exercise(work, env, pg, bool(expected["run14"]))
            with server(work, "release", env) as client:
                final = check_api(client, actual["run14"], env)
                require(final["schema_revision"] == extra["emotion"]["upgrade"], "Final upgrade not active")
                require(verify_qq_runs(client, env) == receipts, "Historical receipts changed after rollback")
        return {**extra, "build": health["build"], "version": health.get("version"), "schema": actual["revision"],
                "tables_verified": len(actual["tables"]), "rows_verified": sum(t["rows"] for t in actual["tables"].values()),
                "historical_run14_checked": bool(actual["run14"]), "qq_receipts": receipts, "row_hashes_equal": True,
                "ip_network_blocked": True, "originals_inaccessible": True, "qq_configured": False}
    finally:
        pg("pg_ctl", "-D", data, "-m", "fast", "-w", "stop")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bundle", type=Path)
    parser.add_argument("--uv-cache", type=Path, required=True, help="Existing locked offline wheel cache")
    parser.add_argument("--qq-runs", type=int, nargs="+", default=[], metavar="ID",
                        help="Also verify these accepted QQ receipts in the restored monitor")
    parser.add_argument("--emotion-roundtrip", action="store_true",
                        help="Also upgrade a schema 0009 snapshot, restore emotion state and rehearse downgrade")
    args = parser.parse_args()
    os.umask(0o077)
    bundle = args.bundle.resolve()
    manifest = json.loads((bundle / "manifest.json").read_bytes())
    require(set(manifest["sha256"]) == {"working-source.tar.gz", PG_ARCHIVE}, "Unexpected bundle format")
    with tempfile.TemporaryDirectory(dir="/private/tmp", prefix="fish-release-") as tmp:
        work = Path(tmp)
        env = stage(work, bundle)
        env["FISH_VERIFY_QQ_RUNS"] = json.dumps(args.qq_runs)
        env["FISH_VERIFY_EMOTION"] = "1" if args.emotion_roundtrip else "0"
        env["DENIED"] = json.dumps([str(p.resolve()) for p in (ROOT.parent, ROOT / ".runtime",
                                   Path.home() / ".dsh", Path("/Applications/DeepSeek Harness.app")) if p.exists()])
        release = work / "release"
        release.mkdir()
        with tarfile.open(bundle / "working-source.tar.gz") as packed:
            packed.extractall(release, filter="data")
        backend = release / "backend"
        require(not (backend / ".env").exists() and not (backend / ".runtime").exists(),
                "Source contains private installation data")
        shutil.copytree(args.uv_cache, work / "cache", symlinks=False)
        barrier = ["/usr/bin/sandbox-exec", "-p", private_profile(work)]
        subprocess.run([*barrier, shutil.which("uv"), "sync", "--offline", "--locked", "--extra", "test",
                        "--python", str(Path(sys.executable).resolve()), "--cache-dir", work / "cache",
                        "--link-mode", "copy"], cwd=backend, env=env, check=True, stdout=subprocess.DEVNULL)
        shutil.copyfile(__file__, work / "verify.py")
        env["PYTHONPATH"] = str(backend / "scripts")
        subprocess.run([*barrier, backend / ".venv/bin/python", "-B", work / "verify.py", "--inside", work],
                       cwd=backend, env=env, check=True)
        report = json.loads((work / "result.json").read_bytes())
    report.update(manifest_sha256=checksum(bundle / "manifest.json"), completed_utc=datetime.now(UTC).isoformat())
    with tempfile.NamedTemporaryFile("w", dir=bundle, delete=False) as staged:
        json.dump(report, staged, indent=2)
        staged.write("\n")
    os.replace(staged.name, bundle / "restore-verified.json")
    print(json.dumps(report))


if __name__ == "__main__":
    if sys.argv[1:2] == ["--inside"]:
        directory = Path(sys.argv[2])
        (directory / "result.json").write_text(json.dumps(verify(directory)))
    else:
        main()
