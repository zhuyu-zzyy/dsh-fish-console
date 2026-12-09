"""Check an A1 → A2 → A1 → A2 round trip in a disposable PostgreSQL cluster."""

import argparse
from datetime import UTC, datetime, timedelta
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
from uuid import UUID

from alembic import command
from alembic.config import Config
from fastapi.encoders import jsonable_encoder
import psycopg

from app.api.qq_events import message
from app.core.config import ROOT
from app.core.db import connect
from app.core.version import SCHEMA_REVISION
from app.schemas.emotion import EmotionEvent, Personality
from app.schemas.emotion_console import DebugEdit, ShareEdit, EngineEdit
from app.service.chat import ChatService
from app.service.emotion_console import EmotionConsole
from backup_baseline import pg_bin, postgres_state
from restore_drill import pg_url
from smoke_agent import empty_cluster

OLD_REVISION = "0010_emotion_engine"
OLD_WRITE = """
from datetime import datetime
import os
from pathlib import Path
from uuid import UUID
from app.core.db import connect
from app.schemas.identity import HomeEdit
from app.schemas.emotion import EmotionEvent
from app.service.agent_settings import AgentSettings
from app.service import emotions
assert Path(emotions.__file__).resolve().is_relative_to(Path.cwd())
engine, sessions = connect(os.environ["DRILL_DATABASE"])
agent = AgentSettings(sessions, "")
status = agent.state()
if not status["home"]["enabled"]:
    agent.update("home", HomeEdit(revision=status["agent"]["revision"], name="Recovery fixture", enabled=True))
when = datetime.fromisoformat(os.environ["DRILL_AT"])
svc = emotions.EmotionService(sessions, lambda: when)
event = EmotionEvent(event_id=UUID(int=int(os.environ["DRILL_EVENT"])), kind="praise", occurred_at=when)
result = svc.record(event)
assert result.applied
print(result.event_revision)
engine.dispose()
"""


def snapshot(sessions, when):
    svc = EmotionConsole(sessions, lambda: when)
    meta = svc.overview()
    return jsonable_encoder(
        {
            "role": meta,
            "shared": svc.overview(public=True),
            "states": {s["key"]: svc.state(s["key"]) for s in meta["scopes"]},
            "history": svc.history("home"),
            "scoped_audit": svc.audit("home"),
            "role_audit": svc.audit(),
        }
    )


def exercise(archive, output, retain_dump=False):
    manifest = json.loads(archive.with_name("manifest.json").read_text())
    source_hash = sha256(archive.read_bytes()).hexdigest()
    assert manifest["version"] == "1.1.0a1" and source_hash == manifest["sha256"][archive.name]
    with empty_cluster() as work:
        old = work / "original"
        with tarfile.open(archive) as bundle:
            bundle.extractall(old, filter="data")
        db_name = "runtime_smoke"
        socket_dir = str(work / "socket")
        env = dict(PATH=os.defpath, LC_ALL="C", PGHOST=socket_dir, PGPORT="26411", PGUSER="fish_drill")
        url = pg_url(work, db_name)

        def pg(tool, *args):
            subprocess.run([pg_bin(18) / tool, *args], check=True, env=env, stdout=subprocess.DEVNULL)

        def digest(name, dump=None):
            with psycopg.connect(host=socket_dir, port=26411, user="fish_drill", dbname=name) as conn:
                conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
                state = postgres_state(conn, verify_run14=False)
                if dump:
                    token = conn.execute("SELECT pg_export_snapshot()").fetchone()[0]
                    pg(
                        "pg_dump",
                        "--format=custom",
                        "--no-owner",
                        "--no-acl",
                        "--snapshot",
                        token,
                        "--file",
                        dump,
                        name,
                    )
                return state

        start = datetime.now(UTC).replace(microsecond=0) - timedelta(hours=2)

        def moment(minutes):
            return start + timedelta(minutes=minutes)

        def old_event(index, minute):
            src = old / "backend"
            actual = subprocess.check_output(
                [sys.executable, "-B", "-c", OLD_WRITE],
                cwd=src,
                text=True,
                env={
                    **env,
                    "PYTHONPATH": str(src),
                    "DRILL_DATABASE": url,
                    "DRILL_EVENT": str(index),
                    "DRILL_AT": moment(minute).isoformat(),
                },
            )
            return int(actual.strip())

        db, sessions = connect(url)

        def migrate(action, revision):
            with db.begin() as conn:
                config = Config(str(ROOT / "alembic.ini"))
                config.attributes["connection"] = conn
                action(config, revision)

        try:
            migrate(command.upgrade, OLD_REVISION)
            assert old_event(1, 1) == 1 and old_event(2, 3) == 2
            original = digest(db_name)
            migrate(command.upgrade, SCHEMA_REVISION)
            upgraded = digest(db_name)
            assert all(
                upgraded["tables"][k] == v for k, v in original["tables"].items() if k != "alembic_version"
            )
            current = [moment(4)]
            svc = EmotionConsole(sessions, lambda: current[0])
            history = svc.history("home")
            assert len(history["events"]) == 2
            assert all(p["value"] is None for p in history["curve"] if p["at"] < moment(3))
            role = svc.overview()["role_id"]
            assert (
                svc.engine_service.save_personality(
                    Personality(curiosity=44), role_id=role, expected_revision=1
                )
                == 2
            )
            current[0] = moment(6)
            event = EmotionEvent(event_id=UUID(int=3), kind="task_succeeded", occurred_at=current[0])
            assert svc.engine_service.record(event).event_revision == 3
            chat = ChatService(sessions)
            fixture = message(
                "GROUP_AT_MESSAGE_CREATE",
                {
                    "id": "fixture",
                    "group_openid": "recovery-group",
                    "author": {"member_openid": "fixture-member"},
                    "content": "synthetic",
                },
                "fixture-app",
                None,
            )
            with sessions.begin() as transaction:
                group = chat.receive_qq(transaction, fixture)
            svc.engine_service.record(event, run_id=group.run_id)
            group_key = next(s["key"] for s in svc.overview()["scopes"] if s["audience"] == "group")

            def guard(key):
                state = svc.state(key)
                return {"version": state["version"], "stamp": state["stamp"]}

            svc.change_scope(group_key, ShareEdit(**guard(group_key), enabled=True), "share")
            svc.change_scope("home", DebugEdit(**guard("home"), expression="curious", minutes=20), "override")
            current[0] = moment(7)
            svc.set_enabled(EngineEdit(revision=1, enabled=False))
            current[0] = moment(8)
            svc.set_enabled(EngineEdit(revision=2, enabled=True))
            before = snapshot(sessions, current[0])
            dump = work / "development.pgdump"
            expected = digest(db_name, dump)
            pg("createdb", "restore_copy")
            pg(
                "pg_restore",
                "--single-transaction",
                "--exit-on-error",
                "--no-owner",
                "--no-acl",
                "--dbname=restore_copy",
                dump,
            )
            assert digest("restore_copy") == expected
            after = subprocess.check_output(
                [sys.executable, "-B", __file__, "snapshot"],
                cwd=ROOT,
                text=True,
                env={
                    **env,
                    "PYTHONPATH": os.pathsep.join((str(ROOT), str(ROOT / "scripts"))),
                    "DRILL_DATABASE": pg_url(work, "restore_copy"),
                    "DRILL_AT": current[0].isoformat(),
                },
            )
            assert json.loads(after) == before
            migrate(command.downgrade, OLD_REVISION)
            rolled = digest(db_name)
            added = upgraded["tables"].keys() - original["tables"].keys()
            assert all(rolled["tables"][key + "_saved"] == expected["tables"][key] for key in added)
            assert old_event(4, 11) == 4 and old_event(5, 14) == 5
            old_data = digest(db_name)
            migrate(command.upgrade, SCHEMA_REVISION)
            final = digest(db_name)
            assert all(
                final["tables"][key] == val
                for key, val in old_data["tables"].items()
                if key in original["tables"] and key != "alembic_version"
            )
            assert all(
                final["tables"][key] == expected["tables"][key]
                for key in added
                if key != "fish_emotion_checkpoints"
            )
            assert (
                final["tables"]["fish_emotion_checkpoints"]["rows"]
                == expected["tables"]["fish_emotion_checkpoints"]["rows"] + 1
            )
            current[0] = moment(15)
            assert svc.overview()["traits"].curiosity == 44 and svc.overview()["policy_revision"] == 3
            assert svc.overview(public=True)["scopes"] == before["shared"]["scopes"]
            assert svc.state("home")["override"]["expression"] == "curious"
            assert [r["revision"] for r in svc.history("home")["events"]] == [5, 4, 3, 2, 1]
            assert not svc.engine_service.record(event).applied
            gaps = svc.history("home", moment(10), moment(15))["curve"]
            assert all(p["value"] is None for p in gaps if moment(11) <= p["at"] < moment(14))
            assert any(p["value"] for p in gaps if p["at"] >= moment(14))
            current[0] = moment(30)
            assert svc.state("home")["override"] is None
            evidence = {
                "baseline_source_sha256": source_hash,
                "database": "disposable_synthetic_only",
                "schema_round_trip": [
                    original["revision"],
                    upgraded["revision"],
                    rolled["revision"],
                    final["revision"],
                ],
                "a1_tables": len(original["tables"]),
                "a2_tables": len(expected["tables"]),
                "added_tables": sorted(added),
                "unchanged_a1_business_tables": len(original["tables"]) - 1,
                "dump_sha256": sha256(dump.read_bytes()).hexdigest(),
                "all_restored_row_digests_equal": True,
                "fresh_process_reads_same_traits_state_events_curves_grants_override_audit": True,
                "saved_tables_during_downgrade": len(added),
                "a1_source_writes_before_upgrade": 2,
                "a1_source_writes_while_downgraded": 2,
                "final_home_event_revisions": [1, 2, 3, 4, 5],
                "duplicate_ignored": True,
                "missing_historical_anchors_left_blank": True,
                "override_expired_after_reupgrade": True,
            }
            if retain_dump:
                directory = ROOT / ".runtime" / "emotion-recovery"
                directory.mkdir(mode=0o700, parents=True, exist_ok=True)
                retained = directory / (evidence["dump_sha256"] + ".pgdump")
                shutil.copyfile(dump, retained)
                assert sha256(retained.read_bytes()).hexdigest() == evidence["dump_sha256"]
                evidence["synthetic_dump_relative_to_backend"] = str(retained.relative_to(ROOT))
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_text(json.dumps(evidence, indent=2) + "\n")
            print(json.dumps(evidence))
        finally:
            db.dispose()


if __name__ == "__main__":
    if sys.argv[1:] == ["snapshot"]:
        engine, sessions = connect(os.environ["DRILL_DATABASE"])
        try:
            print(json.dumps(snapshot(sessions, datetime.fromisoformat(os.environ["DRILL_AT"]))))
        finally:
            engine.dispose()
    else:
        os.umask(0o077)
        parser = argparse.ArgumentParser(description=__doc__)
        parser.add_argument("baseline_source", type=Path)
        parser.add_argument("--retain-dump", action="store_true", help="Keep the verified synthetic dump locally")
        args = parser.parse_args()
        exercise(args.baseline_source.resolve(), ROOT.parent / "docs/evidence/emotion-stage2/recovery.json",
                 args.retain_dump)
