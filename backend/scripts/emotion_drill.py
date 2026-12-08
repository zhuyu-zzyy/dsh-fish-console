"""Additional recovery check called inside verify_release's disconnected PostgreSQL copy."""
from datetime import UTC, datetime
import json
import os
import subprocess
import sys
from uuid import uuid4

from alembic import command
from alembic.config import Config
import psycopg
from sqlalchemy import select

from app.api.qq_events import message
from app.core.config import ROOT
from app.core.db import connect
from app.core.version import SCHEMA_REVISION
from app.models.chat import Message
from app.schemas.emotion import EmotionEvent, EventKind
from app.service.chat import ChatService
from app.service.emotions import EmotionService
from backup_baseline import postgres_state, require
from restore_drill import pg_url


def local_message(chat, identifier):
    event = message("GROUP_MESSAGE_CREATE", {"id": identifier, "group_openid": "emotion-drill",
                    "author": {"member_openid": "fixture"}, "content": "Synthetic migration fixture"},
                    "local-qq-fixture", None)
    with chat.sessions.begin() as db:
        return chat.receive_qq(db, event)


def exercise(work, env, pg, historic):
    def state(name):
        with psycopg.connect(host=env["PGHOST"], port=26411, user="fish_drill", dbname=name) as db:
            db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            return postgres_state(db, verify_run14=historic)

    source = state("restored")
    require(source["revision"] == "0009_companion_perception", "Use the schema 0009 baseline for this drill")
    engine, sessions = connect(env["FISH_DATABASE_URL"])
    def migrate(action, target):
        with engine.begin() as connection:
            config = Config(str(ROOT / "alembic.ini"))
            config.attributes["connection"] = connection
            action(config, target)

    try:
        migrate(command.upgrade, SCHEMA_REVISION)
        changed = state("restored")
        require(all(changed["tables"][k] == v for k,v in source["tables"].items() if k != "alembic_version"),
                "An existing table changed in the additive migration")
        chat = ChatService(sessions)
        first = local_message(chat, str(uuid4()))
        at = datetime.now(UTC)
        svc = EmotionService(sessions, lambda: at)
        event = EmotionEvent(event_id=uuid4(), kind=EventKind.DISCOVERY, occurred_at=at)
        result = svc.record(event, run_id=first.run_id)
        require(result.applied and not svc.record(event, run_id=first.run_id).applied, "Duplicate event applied")
        before = state("restored")
        pg("pg_dump", "--format=custom", "--file", work / "with-emotions.pgdump", "restored")
        pg("createdb", "emotion_copy")
        pg("pg_restore", "--single-transaction", "--exit-on-error", "--no-owner", "--no-acl",
           "--dbname=emotion_copy", work / "with-emotions.pgdump")
        require(state("emotion_copy") == before, "Upgraded database recovery differs")
        # A fresh interpreter reads the restored database at the same instant through the public service.
        view = subprocess.check_output([sys.executable, "-B", __file__, "read", str(first.run_id), at.isoformat()],
                     env=dict(env, FISH_DATABASE_URL=pg_url(work, "emotion_copy")), text=True)
        require(json.loads(view) == result.reading.state.model_dump(mode="json"), "Restarted emotion state differs")

        migrate(command.downgrade, source["revision"])
        later = local_message(chat, str(uuid4()))
        migrate(command.upgrade, SCHEMA_REVISION)
        require(svc.current(run_id=later.run_id) == result.reading, "Downgrade lost the emotion anchor")
        require(not svc.record(event, run_id=first.run_id).applied, "Downgrade lost event deduplication")
        with sessions() as db:
            count = len(db.scalars(select(Message.id).where(Message.id.in_([first.message_id, later.message_id]))).all())
            require(count == 2, "Upgrade or rollback lost new QQ input")
        require(state("restored")["run14"] == source["run14"], "Historical quotation or receipt changed")
        return {"upgrade": SCHEMA_REVISION, "original_tables_unchanged": True,
                "upgraded_backup_tables_verified": len(before["tables"]), "fresh_process_recovered_state": True,
                "rollback_retained_new_events": True, "rollback_retained_new_synthetic_qq": True}
    finally:
        engine.dispose()


if __name__ == "__main__" and sys.argv[1:2] == ["read"]:
    db_engine, factory = connect(os.environ["FISH_DATABASE_URL"])
    try:
        svc = EmotionService(factory, lambda: datetime.fromisoformat(sys.argv[3]))
        print(svc.current(run_id=int(sys.argv[2])).state.model_dump_json())
    finally:
        db_engine.dispose()
