"""Worker for regression.py. One process for each schema boundary. Synthetic data only."""
from dataclasses import replace
from hashlib import sha256
import json
import os
from pathlib import Path
import sys

from alembic import command
from alembic.config import Config
import httpx
from sqlalchemy import select, text

from app.core.config import ROOT
from app.core.db import connect
from app.core.version import SCHEMA_REVISION, build_id, release_version
from app.models.chat import Message, Outbox
from app.schemas.identity import HomeEdit
from app.service.agent_settings import AgentSettings
from app.service.chat import ChatService
from app.service.desktop import Desktop
from app.service.preference_memory import MemoryEngine
from app.service.replies import ReplyService
from app.stores.qq import QQClient
from test_companion_scheduler import Window
from test_desktop import select_room
from test_identity import bind
from test_preference_memory import grant, receive
from test_runtime import Sequence, answer

OLD, NEW = "0012_emotion_dialogue", "0015_companion_cognition"
OLD_BUILD = "429465aaa3964b617ae1721f19154ec55514c53d36c9e888054e13e78aee4af7"
W = Path(__file__).resolve().parent
HISTORY = ("messages", "reply_runs", "outbox")
FIXED = ("fish_agents", "fish_roles", "fish_role_versions", "fish_workspaces",
         "fish_desktop_preferences", "fish_perception_policy")
EMOTIONS = ("fish_emotion_states", "fish_emotion_events", "fish_emotion_run_pins", "fish_emotion_uses")
ARCHIVED = ("fish_companion_topics", "fish_companion_topic_turns", "fish_routing_decisions", "fish_cognition_uses")
PROTECTED = ("合成蓝帆", "合成灰桥", "合成衍生回答")


def put(name, obj):
    (OUT / (name + ".json")).write_text(json.dumps(obj, ensure_ascii=False, indent=2) + "\n")


def get(name):
    return json.loads((OUT / (name + ".json")).read_text())


def snapshot(label, expected):
    """Cover every row, column and JSON field, preserving no message text in evidence."""
    result = {}
    with engine.begin() as c:
        c.exec_driver_sql("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        c.exec_driver_sql("SET LOCAL TIME ZONE 'UTC'")
        assert c.scalar(text("SELECT version_num FROM alembic_version")) == expected
        for name in c.scalars(text("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY 1")).all():
            assert name.replace("_", "").isalnum()
            rows = sorted(c.scalars(text(f"SELECT to_jsonb(t)::text FROM {name} AS t")).all())
            result[name] = [len(rows), sha256(json.dumps(rows, ensure_ascii=False).encode()).hexdigest()]
    put(label, result)
    return result


def protected_prefix():
    # Preserve every historical row through a writer transition, including JSON
    # protocol metadata and trace IDs, in addition to checking counts and links.
    with engine.begin() as c:
        c.exec_driver_sql("SET LOCAL TIME ZONE 'UTC'")
        return {name: [sha256(row.encode()).hexdigest() for row in c.scalars(
                    text(f"SELECT to_jsonb(t)::text FROM {name} AS t ORDER BY {key}"))]
                for name,key in (("messages","id"), ("outbox","run_id"), ("reply_runs","id"))}


def preserves(prefix):
    current = protected_prefix()
    for name, rows in prefix.items():
        assert rows == current[name][:len(rows)], name


def unchanged(pre, post, names):
    for name in names:
        assert pre[name] == post[name], name


def migrate(direction, revision):
    cfg = Config(str(ROOT / "alembic.ini"))
    with engine.begin() as c:
        cfg.attributes["connection"] = c
        direction(cfg, revision)


def channel(label):
    """No network transport is ever constructed for these delivery runs."""
    sent = []

    def respond(request):
        if request.url.path.endswith("getAppAccessToken"):
            return httpx.Response(200, json={"access_token":"fixture", "expires_in":7200})
        assert request.url.path.endswith("/users/owner/messages")
        ident = label + "-" + str(len(sent) + 1)
        sent.append(ident)
        return httpx.Response(200, json={"id":ident+"-sent", "ext_info":{"ref_idx":ident+"-platform"}},
                              headers={"x-tps-trace-id":ident+"-receipt"})
    return QQClient("app", "fixture", httpx.MockTransport(respond)), sent


def emit(label, previous=None):
    chat = ChatService(db, "app")
    stub, sent = channel(label)
    try:
        ref = previous + "-1-platform" if previous else None
        message = receive(chat, "C2C_MESSAGE_CREATE", label + "-input", "合成迁移检查，谢谢", quoted=ref)
        model = Sequence(answer())
        worker = ReplyService(db, model, stub)
        assert worker.step() and worker.step()
        assert chat.run(message.run_id).status == "qq_accepted"
        assert len(sent) == len(model.inputs) == 1
        if label in {"legacy", "final"}:
            assert not any(piece in str([model.inputs, model.estimates]) for piece in PROTECTED)
            assert "选定话题延续的心情" not in str(model.inputs)
        check_receipt(label, previous)
        return message.run_id
    finally:
        stub.close()


def check_receipt(label, previous):
    with db() as tx:
        # A protocol reference must point to the existing message in the same room.
        inbound = tx.scalars(select(Message).filter_by(external_id=label+"-input")).one()
        outbound = tx.scalars(select(Message).filter_by(external_id=label+"-1-sent")).one()
        receipt = tx.scalars(select(Outbox).filter_by(delivered_message_id=outbound.id)).one()
        assert outbound.room_id == inbound.room_id and outbound.reply_to == inbound.external_id
        assert outbound.platform_ref == label+"-1-platform"
        assert receipt.http_status==200 and receipt.attempts==1 and receipt.trace_id==label+"-1-receipt"
        if previous:
            assert inbound.quoted_ref == previous+"-1-platform"
            assert inbound.reply_to == previous+"-1-sent"
            assert tx.scalars(select(Message).filter_by(room_id=inbound.room_id, external_id=inbound.reply_to)).one()


def desktop_state():
    assert AgentSettings(db, "app").state()["owner_bound"]
    opts = Desktop(db, "app", Window()).state()["options"]
    assert (opts["scale"], opts["voice"], opts["source"]) == (50, False, "owner_qq")


def check_restricted():
    with db() as tx:
        opts = tx.scalar(text("SELECT options FROM fish_companion_policy"))
        assert not opts["enabled"] and not opts["idle"]
        assert not tx.scalar(text("SELECT count(*) FROM fish_memory_grants WHERE active"))
        assert not tx.scalar(text("SELECT count(*) FROM fish_external_grants WHERE enabled"))
        assert not tx.scalar(text("SELECT count(*) FROM fish_perception_policy WHERE options->>'enabled'='true' OR options->>'external'='true'"))
    desktop_state()


def seed():
    migrate(command.upgrade, OLD)
    settings = AgentSettings(db, "app")
    settings.update("home", HomeEdit(revision=settings.state()["agent"]["revision"], name="合成工作区", enabled=True))
    bind(settings, ChatService(db, "app"))
    seed_run = emit("seed")
    select_room(Desktop(db, "app", Window()), scale=50, voice=False, source="owner_qq")
    desktop_state()
    with db.begin() as tx:
        tx.execute(text("UPDATE messages SET received_at=received_at - interval '90 minutes', sent_at=sent_at - interval '90 minutes' WHERE external_id='seed-input'"))
    snapshot("01-seed", OLD)
    put("seed-prefix", protected_prefix())
    put("seed", dict(run=seed_run, old_build=build_id(), synthetic=True))


def new_records():
    from app.crud.qq import record_state
    from app.models.cognition import CognitionUse
    from app.models.emotion_dialogue import EmotionPin
    from app.schemas.memory import EditPreference
    from app.service.companion_cognition import CognitionSettings
    from app.service.companion_scheduler import CompanionScheduler
    from app.service.emotion_events import EmotionEvents
    from app.service.owner_topics import TopicSettings
    from test_companion_cognition import allow, record, resume
    from test_companion_scheduler import opts
    from test_companion_topics import task_topic, incoming, generate
    from test_emotion_dialogue import consent

    emitted = emit("current", "seed")
    qq, sent = channel("topic")
    try:
        s = CompanionScheduler(db, ChatService(db, "app"), qq, Window(), "app")
        with db.begin() as tx:
            record_state(tx, "app", "ready", None)
        s.routing.sample = lambda *args: ("awake", "not_authorized", "interactive")
        sharing = TopicSettings(db, "app")
        assert sharing.read()["available"] and not sharing.read()["enabled"]
        opts(s, wait_minutes=7)
        # A synthetic trial issued before recent speech is required; the current
        # owner has just spoken, so prove the gate first and age only test rows.
        from app.models.companionship import CompanionTask
        from test_companion_scheduler import schedule, due
        blocked = schedule(s)
        due(s, blocked["id"])
        s.tick()
        with db() as tx:
            denied = tx.get_one(CompanionTask, blocked["id"])
            assert denied.run_id is None and denied.state == "skipped" and denied.error == "owner_active" and not sent
        with db.begin() as tx:
            tx.execute(text("UPDATE messages SET received_at=received_at - interval '80 minutes', sent_at=sent_at - interval '80 minutes' WHERE external_id='current-input'"))
        topic = task_topic(s, sharing, "qq")
        target = "topic:" + topic["id"]
        first = resume(s, target, "收到合成问候")
        generate(s, Sequence(answer()))
        with db() as tx:
            answered = tx.get_one(CompanionTask, topic["task_id"])
            assert answered.state == "answered" and answered.receipt["trace_id"] and answered.receipt["http_status"]==200
        mem = MemoryEngine(db, "app")
        grant(mem, store=True, recall=True, extract=True, facts=True)
        origin = incoming(s, "记住里程碑：合成蓝帆项目")
        generate(s, Sequence(answer()))
        candidate, = mem.state()["records"]
        item = mem.change(candidate["id"], EditPreference(action="confirm", version=1))
        deleted = record(mem, "合成灰桥项目", "fact")
        mem.change(deleted["id"], EditPreference(action="delete", version=1))
        policy, events = CognitionSettings(db, "app"), EmotionEvents(db)
        scopes = ("home", "run-"+str(origin.run_id))
        for scope in scopes:
            consent(events, scope, derive=True, persist=True, expression=True)
        allow(policy, target, item, mood=True)
        local = resume(s, target, "小鱼你真棒！项目进度呢？")
        model = Sequence(answer())
        worker = ReplyService(db, model, s.qq)
        worker.runtime.emotions = events
        assert worker.step() and worker.step()
        assert PROTECTED[0] in str(model.inputs) and PROTECTED[1] not in str(model.inputs)
        follow = resume(s, target, "确认项目进度", side="qq")
        model = Sequence(replace(answer(), text="合成衍生回答"))
        worker = ReplyService(db, model, s.qq)
        worker.runtime.emotions = events
        assert worker.step() and worker.step()
        with db() as tx:
            use = tx.get_one(CognitionUse, follow.run_id)
            assert use.feeling["origin_run"] == local.run_id
            assert tx.get_one(EmotionPin, local.run_id).snapshot["mood"] == use.feeling["mood"]
        allow(policy, target)
        for scope in scopes:
            consent(events, scope, derive=False, persist=False, expression=False)
        assert grant(mem)["grant"] is None
        return dict(run=emitted, task=topic["task_id"], topic=topic["id"], reply=first.message_id,
                    local_run=local.run_id, follow_run=follow.run_id, source_run=origin.run_id,
                    source_message=origin.message_id, confirmed=item["id"], deleted=deleted["id"])
    finally:
        qq.close()


def upgrade():
    before = get("01-seed")
    migrate(command.upgrade, NEW)
    upgraded = snapshot("02-upgraded", NEW)
    unchanged(before, upgraded, set(before) - {"alembic_version"})
    desktop_state()
    check_receipt("seed", None)
    put("new-records", new_records())
    preserves(get("seed-prefix"))
    put("current-prefix", protected_prefix())
    active = snapshot("03-business", NEW)
    for name in (*ARCHIVED, *EMOTIONS, "fish_preferences", "fish_memory_evidence", "fish_memory_grants"):
        assert active[name][0] > 0, name
    migrate(command.downgrade, OLD)
    rolled = snapshot("04-rolled", OLD)
    unchanged(active, rolled, (*HISTORY, *FIXED, *EMOTIONS, "fish_companion_tasks"))
    for name in ARCHIVED:
        assert active[name] == rolled[name + "_saved"], name
    assert rolled["fish_cognition_memory_rollback"] == active["fish_preferences"]


def legacy():
    assert get("04-rolled") == snapshot("05-old-reader", OLD)
    check_restricted()
    check_receipt("current", "seed")
    with db() as tx:
        assert "wait_minutes" not in tx.scalar(text("SELECT options FROM fish_companion_policy"))
        assert not tx.scalar(text("SELECT count(*) FROM fish_preferences WHERE kind IN ('milestone','fact') OR state!='deleted' OR value!=''"))
        assert not tx.scalar(text("SELECT count(*) FROM fish_owner_conversations_saved WHERE enabled"))
    old_run = emit("legacy","current")
    preserves(get("current-prefix"))
    put("old-prefix", protected_prefix())
    written = snapshot("06-old-written", OLD)
    rolled = get("04-rolled")
    for name, delta in zip(HISTORY, (2, 1, 1)):
        assert written[name][0] == rolled[name][0] + delta
    put("legacy", dict(writer=release_version(), build=build_id(), run=old_run,
                       quoted_previous_reply=True, no_private_derivatives_in_model=True))


def verify():
    from app.models.cognition import CognitionUse
    from app.models.memory import Preference
    from app.models.companion_topics import CompanionTopic, TopicTurn
    from app.service.owner_topics import TopicSettings
    from app.service.companion_cognition import CognitionSettings
    from app.service.emotion_events import EmotionEvents
    written, business, meta = get("06-old-written"), get("03-business"), get("new-records")
    migrate(command.upgrade, NEW)
    final = snapshot("07-reupgraded", NEW)
    unchanged(written, final, (*HISTORY, *EMOTIONS, *FIXED, "fish_memory_grants"))
    unchanged(business, final, (*ARCHIVED, "fish_preferences", "fish_memory_evidence", "fish_companion_tasks",
                                "fish_emotion_states", "fish_emotion_events", "fish_emotion_uses"))
    assert not any(k.endswith("_saved") or k.endswith("_rollback") for k in final)
    for before, after in ((None, "seed"), ("seed", "current"), ("current", "legacy")):
        check_receipt(after, before)
    check_restricted()
    assert not TopicSettings(db, "app").read()["enabled"]
    assert not MemoryEngine(db, "app").state()["grant"]
    assert all(not row["memories"] and not row["mood"] for row in CognitionSettings(db, "app").read()["targets"])
    for scope in ("home", "run-"+str(meta["source_run"])):
        uses = EmotionEvents(db).consent(scope)["uses"]
        assert not any(uses[key] for key in ("derive","expression","persist"))
    with db() as tx:
        fact = tx.get_one(Preference, meta["deleted"])
        assert fact.state=="deleted" and fact.version==2 and not fact.value
        kept = tx.get_one(Preference, meta["confirmed"])
        assert kept.version == 2 and kept.state=="confirmed"
        assert kept.source["message_id"] == tx.get_one(Message, meta["source_message"]).external_id
        assert tx.get_one(CompanionTopic, meta["topic"]).task_id == meta["task"]
        assert tx.get_one(TopicTurn, meta["local_run"]).topic_id == meta["topic"]
        assert tx.get_one(CognitionUse, meta["follow_run"]).feeling["origin_run"] == meta["local_run"]
        assert not tx.scalar(text("SELECT count(*) FROM fish_cognition_consents WHERE mood OR memories::text!='{}'"))
        assert not tx.scalar(text("SELECT count(*) FROM fish_run_identities WHERE audience LIKE 'archived_%'"))
        assert tx.scalar(text("SELECT (options->>'wait_minutes')::int FROM fish_companion_policy")) == 7
    emit("final", "legacy")
    preserves(get("old-prefix"))
    end = snapshot("08-current-written", NEW)
    assert end["messages"][0] == business["messages"][0] + 4
    put("drill", dict(path=[OLD,NEW,OLD,NEW], current=release_version(), historical=get("legacy"),
        live_model=False, live_qq=False, production_database=False, synthetic_only=True,
        old_writer_delta={"messages":2, "reply_runs":1, "outbox":1}, final_writer_delta=2,
        all_preexisting_message_run_receipt_digests_equal=True, verified_quoted_edges=3, original_table_count=len(get("01-seed")), final_table_count=len(final),
        verified_hashes={"history":HISTORY, "retained":ARCHIVED, "emotion":EMOTIONS, "settings":FIXED},
        logical_deletion_retained=True, source_version_retained=True, topic_task_receipt_retained=True,
        revoked_memory_mood_and_topic_permissions_inactive=True, desktop=[50, False, "owner_qq"],
        settings_wait_minutes=7, rows={k:end[k][0] for k in (*HISTORY, *ARCHIVED, *EMOTIONS,"fish_preferences")}))


if __name__ == "__main__":
    step, dest = sys.argv[1:]
    OUT = Path(dest)
    if not __debug__ or W.parent != Path("/private/tmp") or not W.name.startswith("fc13-"):
        raise SystemExit("Use regression.py (temporary PostgreSQL and sandbox are mandatory)")
    old = step in ("seed","legacy")
    assert ROOT == Path.cwd() == W/("previous" if old else "current")/"backend"
    assert SCHEMA_REVISION == (OLD if old else NEW)
    if old:
        assert release_version()=="1.1.2" and build_id()==OLD_BUILD, build_id()
    url = os.environ["FISH_TEST_DATABASE_URL"]
    assert url == f"postgresql+psycopg://fish_drill@/rehearsal?host={W}/socket&port={os.environ['PGPORT']}"
    engine, db = connect(url)
    try:
        with engine.connect() as c:
            assert c.scalar(text("SHOW data_directory")) == str(W / "data")
            assert c.scalar(text("SELECT inet_server_addr() IS NULL"))
        {"seed":seed, "upgrade":upgrade, "legacy":legacy, "verify":verify}[step]()
    finally:
        engine.dispose()
