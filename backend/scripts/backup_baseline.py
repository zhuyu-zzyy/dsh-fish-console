"""Create a private, source-paired local snapshot. Never migrate a source database."""
import argparse
from contextlib import closing
from datetime import UTC, datetime
from hashlib import file_digest, sha256
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import tempfile

import psycopg
from psycopg import sql
from sqlalchemy import create_engine

from app.core.config import ROOT, configuration, database_url
from app.core.version import SERVICE_SCHEMAS, build_id


REPO = ROOT.parent
SOURCE_ARCHIVE = "source.tar.gz"
FALLBACK_ARCHIVE = "fallback-source.tar.gz"
PG_ARCHIVE = "chat.pgdump"
SQLITE_FILES = {"memory": "memory.sqlite", "proactive": "questions.sqlite"}


def require(condition, explanation):
    if not condition:
        raise ValueError(explanation)


def checksum(path):
    with path.open("rb") as source:
        return file_digest(source, "sha256").hexdigest()


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"),
                      default=lambda blob: {"blob_hex": blob.hex()}).encode()


def sqlite_state(db):
    require(db.execute("PRAGMA integrity_check").fetchall() == [("ok",)], "SQLite integrity check failed")
    objects = db.execute("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name").fetchall()
    tables = {}
    # Virtual tables are represented in full by their stored shadow tables.
    for _, name, kind, *_ in db.execute("PRAGMA main.table_list"):
        if kind not in {"table", "shadow"} or name == "sqlite_schema":
            continue
        quoted = '"' + name.replace('"', '""') + '"'
        hashes = sorted(sha256(canonical(row)).digest() for row in db.execute("SELECT * FROM " + quoted))
        tables[name] = {"rows": len(hashes), "sha256": sha256(b"".join(hashes)).hexdigest()}
    return {"user_version": db.execute("PRAGMA user_version").fetchone()[0],
            "schema_sha256": sha256(canonical(objects)).hexdigest(), "tables": tables}


def backup_sqlite(source, destination):
    with closing(sqlite3.connect(source.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        db.execute("BEGIN")
        state = sqlite_state(db)
        cookie = db.execute("PRAGMA schema_version").fetchone()[0]
        with closing(sqlite3.connect(destination)) as target:
            db.backup(target)
            require(sqlite_state(target) == state, "SQLite backup differs from its source snapshot")
    return {"state": state, "source_schema_cookie": cookie}


def run_evidence(db):
    row = db.execute("""
        SELECT to_jsonb(r),to_jsonb(room),to_jsonb(i),to_jsonb(q),to_jsonb(s),to_jsonb(o),
               (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) FROM run_events e WHERE e.run_id=r.id)
        FROM reply_runs r JOIN rooms room ON room.id=r.room_id
        JOIN messages i ON i.id=r.trigger_id AND i.room_id=r.room_id
        JOIN messages q ON q.room_id=i.room_id AND q.external_id=i.reply_to
        JOIN outbox o ON o.run_id=r.id
        JOIN messages s ON s.id=o.delivered_message_id AND s.room_id=r.room_id
        WHERE r.id=14
    """).fetchone()
    require(row is not None, "Run 14 or a linked message is missing")
    run, room, incoming, quoted, sent, out, events = row
    require(room["channel"] == "qq" and room["kind"] == "group" and run["reason"] == "reply_to_companion",
            "Run 14 is not the expected QQ group quote")
    require(incoming["quoted_ref"] and incoming["quoted_ref"] in (quoted["external_id"], quoted["platform_ref"])
            and sent["reply_to"] == incoming["external_id"] and sent["text"] == out["text"],
            "QQ quote or outgoing reply differs")
    require(run["status"] == "qq_accepted" and out["http_status"] == 200 and out["attempts"] == 1
            and sent["external_id"] and out["trace_id"] and events[-1]["status"] == "qq_accepted",
            "QQ receipt is incomplete")
    return {"sha256": sha256(canonical(row)).hexdigest(), "model": run["model"],
            "persona": run["context_trace"]["persona_version"], "status": run["status"],
            "quoted_message": quoted["id"], "trigger_message": incoming["id"], "sent_message": sent["id"],
            "http_status": out["http_status"], "send_attempts": out["attempts"]}


def postgres_state(db, *, verify_run14=True):
    db.execute("SET LOCAL TIME ZONE 'UTC'")
    tables = {}
    names = db.execute("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename").fetchall()
    for (name,) in names:
        digest = sha256()
        count = 0
        # Sort inside a subquery so that COLLATE applies to the projected text.
        query = sql.SQL('SELECT entry FROM (SELECT to_jsonb(t)::text AS entry FROM public.{} t) rows ORDER BY entry COLLATE "C"')
        with db.cursor(name="fish_baseline_rows") as rows:
            rows.execute(query.format(sql.Identifier(name)))
            for (entry,) in rows:
                digest.update(sha256(entry.encode()).digest())
                count += 1
        tables[name] = {"rows": count, "sha256": digest.hexdigest()}
    revisions = db.execute("SELECT version_num FROM alembic_version").fetchall()
    require(len(revisions) == 1 and revisions[0][0] in SERVICE_SCHEMAS, "Unsupported database revision for this baseline")
    return {"revision": revisions[0][0], "tables": tables, "run14": run_evidence(db) if verify_run14 else None}


def pg_bin(major):
    options = [Path(prefix) / f"opt/postgresql@{major}/bin" for prefix in ("/opt/homebrew", "/usr/local")]
    fallback = shutil.which("pg_dump")
    if fallback:
        options.append(Path(fallback).resolve().parent)
    for folder in options:
        tool = folder / "pg_dump"
        if tool.is_file() and subprocess.check_output([tool, "--version"], text=True).split()[2].split(".")[0] == str(major):
            return folder
    raise RuntimeError(f"PostgreSQL {major} tools are required")


def backup_postgres(directory, *, verify_run14=True):
    engine = create_engine(database_url(configuration()))
    _, params = engine.dialect.create_connect_args(engine.url)
    with psycopg.connect(**params) as db:
        db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        snapshot = db.execute("SELECT pg_export_snapshot()").fetchone()[0]
        state = postgres_state(db, verify_run14=verify_run14)
        version = db.info.server_version
        connection = db.info.get_parameters()
        password = connection.pop("password", None) or params.get("password")
        env = os.environ.copy()
        if password:
            env["PGPASSWORD"] = password
        subprocess.run([pg_bin(version // 10000) / "pg_dump", "--no-password", "--no-owner", "--no-acl",
                        "--format=custom", "--file", directory / PG_ARCHIVE, "--snapshot", snapshot,
                        "--dbname", psycopg.conninfo.make_conninfo(**connection)], env=env, check=True)
    return {"server_version_num": version, "state": state}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--legacy-dir", type=Path, required=True, help="Selected old fish-console directory")
    parser.add_argument("--profile", default="desktop")
    parser.add_argument("--fallback-ref", help="Package the previously working Git revision for rollback rehearsal")
    parser.add_argument("--output", type=Path, default=REPO / "backups" / "phase0")
    args = parser.parse_args()
    require(Path(args.profile).name == args.profile and args.profile not in {"", ".", ".."}, "Invalid profile")
    os.umask(0o077)
    stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%S%fZ")
    head = subprocess.check_output(["git", "-C", REPO, "rev-parse", "HEAD"], text=True).strip()
    dirty = subprocess.check_output(["git", "-C", REPO, "status", "--porcelain", "--", "backend", "启动小肥鱼.command"])
    require(not dirty, "Commit the backend and launcher before pairing them with a backup")
    args.output.mkdir(parents=True, exist_ok=True, mode=0o700)
    destination = args.output / f"{stamp}-{head[:12]}"
    with tempfile.TemporaryDirectory(dir=args.output, prefix=".snapshot-") as staging:
        directory = Path(staging) / "bundle"
        directory.mkdir(mode=0o700)
        subprocess.run(["git", "-C", REPO, "archive", "--format=tar.gz", "-o", directory / SOURCE_ARCHIVE, head], check=True)
        fallback = None
        if args.fallback_ref:
            fallback = subprocess.check_output(["git", "-C", REPO, "rev-parse", "--verify", "--end-of-options",
                                                args.fallback_ref + "^{commit}"], text=True).strip()
            subprocess.run(["git", "-C", REPO, "archive", "--format=tar.gz", "-o", directory / FALLBACK_ARCHIVE,
                            fallback, "backend", "启动小肥鱼.command", "README.md"], check=True)
        pg = backup_postgres(directory)
        copies = {}
        for area, name in SQLITE_FILES.items():
            path = args.legacy_dir / area / args.profile / name
            copies[name] = backup_sqlite(path, directory / name)
        manifest = {"format": 1, "started_utc": stamp, "completed_utc": datetime.now(UTC).isoformat(),
                    "git": head, "fallback_git": fallback, "build": build_id(), "legacy_profile": args.profile, "postgres": pg,
                    "sqlite": copies, "sha256": {p.name: checksum(p) for p in sorted(directory.iterdir())}}
        (directory / "manifest.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")
        require(not destination.exists(), "Backup destination already exists")
        directory.rename(destination)
    print(destination.resolve())


if __name__ == "__main__":
    main()
