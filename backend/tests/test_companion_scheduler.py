from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
import json
from uuid import uuid4
import httpx
import pytest
from sqlalchemy import select
from app.models.chat import Message
from app.models.companionship import CompanionPolicy, CompanionTask
from app.models.identity import Workspace
from app.schemas.companionship import CompanionEdit, CompanionOptions, Trial
from app.service.agent_settings import AgentSettings
from app.schemas.identity import HomeEdit
from app.service.chat import ChatService
from app.service.companion_scheduler import CompanionScheduler
from app.service.desktop import Desktop
from app.service.replies import ReplyService
from app.schemas.desktop import PetEdit, PetOptions
from app.stores.qq import QQClient
from app.utils.clock import now
from test_identity import bind, edit
from test_preference_memory import receive
from test_runtime import Sequence, answer


class Window:
    def __init__(self):
        self.latest = None

    def status(self):
        return {"opened": True, "connected": True, "visible": True, "metrics": {"last_run": self.latest}}


def fixture(db, transport=None):
    chat = ChatService(db, "app")
    settings = AgentSettings(db, "app")
    settings.update(
        "home", HomeEdit(revision=settings.state()["agent"]["revision"], name="测试工作区", enabled=True)
    )
    bind(settings, chat)
    win = Window()
    sent = []

    def handle(req):
        if req.url.path.endswith("getAppAccessToken"):
            return httpx.Response(200, json={"access_token": "ephemeral", "expires_in": 7200})
        b = json.loads(req.content)
        sent.append((req.url.path, b))
        return (
            transport(req)
            if transport
            else httpx.Response(
                200, json={"id": "fixture-outbound"}, headers={"x-tps-trace-id": "fixture-trace"}
            )
        )

    qq = QQClient("app", "fixture", httpx.MockTransport(handle))
    # The isolated QQ transport represents a connected listener; this fixture has no OS sensor.
    from app.crud.qq import record_state
    scheduler = CompanionScheduler(db, chat, qq, win, "app")
    with db.begin() as session:
        record_state(session, "app", "ready", None)
    scheduler.routing.sample = lambda window, options: ("awake", "recent" if options.mac_activity else "not_authorized",
                                                         "interactive" if window.status()["visible"] else "offline")
    return scheduler, sent


def opts(s, **changes):
    config = CompanionOptions(start="00:00", end="00:00", **changes)
    return s.configure(CompanionEdit(revision=s.state()["revision"], options=config))


def schedule(s, target="qq"):
    return s.trial(Trial(revision=s.state()["revision"], request_id=uuid4().hex, target=target))


def due(s, id):
    with s.sessions.begin() as db:
        db.get_one(CompanionTask, id).due = now() - timedelta(seconds=1)


def generated(s, id):
    due(s, id)
    s.tick()
    model = Sequence(answer())
    worker = ReplyService(s.sessions, model, s.qq)
    assert worker.step() and worker.step()
    assert len(model.inputs) == 1 and model.inputs[0][1] == [] and len(model.inputs[0][0]) == 2
    return model


def test_15_second_trial_off_by_default_receipt_wait_and_cooldown(database):
    _, db = database
    s, sent = fixture(db)
    try:
        assert not s.state()["options"].enabled
        opts(s)
        req = Trial(revision=s.state()["revision"], target="qq", request_id=uuid4().hex)
        t = s.trial(req)
        assert s.trial(req)["id"] == t["id"]
        assert 14 <= (t["due"] - t["created"]).total_seconds() <= 16
        s.tick()
        assert not sent and s.state()["tasks"][0]["state"] == "pending"
        generated(s, t["id"])
        with ThreadPoolExecutor(2) as pool:
            list(pool.map(lambda _: s.tick(), range(2)))
        assert sent == [("/v2/users/owner/messages", {"content": "最终回复", "msg_type": 0})]
        r = s.state()["tasks"][0]
        assert r["state"] == "waiting" and r["receipt"]["http_status"] == 200 and r["receipt"]["trace_id"]
        with db() as session:
            assert (
                session.scalar(select(Message).filter_by(external_id="fixture-outbound")).room_id
                == t["room_id"]
            )
        blocked = schedule(s)
        due(s, blocked["id"])
        s.tick()
        assert s.state()["tasks"][0]["error"] == "waiting_for_reply"
        receive(s.chat, "C2C_MESSAGE_CREATE", "answer", "你好")
        assert s.state()["current_task"]["interaction_status"] == "waiting"
        matched = receive(s.chat, "C2C_MESSAGE_CREATE", "quoted-answer", "你好", quoted="fixture-outbound")
        resolved = next(x for x in s.state()["tasks"] if x["id"] == t["id"])
        assert resolved["state"] == "answered" and resolved["reply_message_id"] == matched.message_id
        assert resolved["delivery_status"] == "qq_accepted" and resolved["reply_channel"] == "qq"
        again = schedule(s)
        due(s, again["id"])
        s.tick()
        assert s.state()["tasks"][0]["error"] == "cooldown" and len(sent) == 1
    finally:
        s.qq.close()


def test_uncertain_delivery_never_resends_and_restart_reconciles(database):
    _, db = database

    def drop(req):
        raise httpx.ReadError("interrupted")

    s, sent = fixture(db, drop)
    opts(s)
    try:
        t = schedule(s)
        generated(s, t["id"])
        s.tick()
        restart = CompanionScheduler(db, s.chat, s.qq, s.window, "app")
        restart.tick()
        assert restart.state()["tasks"][0]["state"] == "unknown" and len(sent) == 1
        restart.finish(t["id"], "end-wait")
        other = schedule(s)
        with db.begin() as tx:
            row = tx.get_one(CompanionTask, other["id"])
            row.due = row.created - timedelta(seconds=1)
            row.state = "dispatching"
            row.dispatched = now() - timedelta(minutes=5)
        restart.tick()
        assert restart.state()["tasks"][0]["error"] == "delivery_outcome_unknown" and len(sent) == 1
    finally:
        s.qq.close()


@pytest.mark.parametrize("target,change", [("pet", "role"), ("qq", "role"), ("qq", "workspace")])
def test_proactive_output_rechecks_role_version_and_recipient_workspace(database, target, change):
    _, sessions = database
    scheduler, sent = fixture(sessions)
    try:
        opts(scheduler)
        task = schedule(scheduler, target)
        generated(scheduler, task["id"])
        if change == "role":
            edit(AgentSettings(sessions, "app"), self_name="合成测试角色新版本")
        else:
            with sessions.begin() as db:
                db.get_one(Workspace, "qq").enabled = False
        scheduler.tick()
        result = scheduler.state()["tasks"][0]
        assert result["state"] == "cancelled" and result["dispatched"] is None and not sent
        assert result["error"] == ("role_changed" if change == "role" else "authorization_changed")
    finally:
        scheduler.qq.close()


def test_natural_appointment_only_bound_owner_cancel_and_switch(database):
    _, db = database
    s, _ = fixture(db)
    try:
        opts(s, enabled=True, topics=["drawing"])
        phrase = "十五分钟后问我画完水彩了吗"
        for kind, user in [("GROUP_AT_MESSAGE_CREATE", "owner"), ("C2C_MESSAGE_CREATE", "guest")]:
            receive(s.chat, kind, "ignored" + user, phrase, sender=user)
        assert not s.state()["tasks"]
        receive(s.chat, "C2C_MESSAGE_CREATE", "reminder", phrase)
        job = s.state()["tasks"][0]
        assert job["kind"] == "appointment" and job["topic"] == "drawing" and "水彩" not in str(job)
        receive(s.chat, "C2C_MESSAGE_CREATE", "cancel", "取消回访")
        assert s.state()["tasks"][0]["state"] == "cancelled"
        receive(s.chat, "C2C_MESSAGE_CREATE", "reminder2", phrase)
        opts(s, enabled=True, target="qq", topics=["drawing"])
        assert all(j["state"] == "cancelled" for j in s.state()["tasks"])
        assert not s.state()["options"].idle
    finally:
        s.qq.close()


def test_schedule_rollback_retains_new_task_and_perception_settings(database):
    from sqlalchemy import text
    from alembic import command
    from alembic.config import Config
    from app.core.config import ROOT
    from app.models.companionship import PerceptionPolicy

    _, db = database
    s, _ = fixture(db)
    try:
        t = schedule(s)
        cfg = Config(str(ROOT / "alembic.ini"))
        with db.begin() as tx:
            tx.get_one(PerceptionPolicy, 1).revision = 6
            tx.flush()
            cfg.attributes["connection"] = tx.connection()
            command.downgrade(cfg, "0008_preference_memory")
            assert tx.scalar(text("select count(*) from fish_companion_tasks_saved")) == 1
            command.upgrade(cfg, "head")
        assert s.state()["tasks"][0]["id"] == t["id"]
        with db() as tx:
            assert tx.get_one(PerceptionPolicy, 1).revision == 6
    finally:
        s.qq.close()


def test_timezone_daily_limit_and_future_revocation(database):
    from datetime import datetime, UTC
    from app.crud import companionship, identity
    from app.schemas.identity import Revision

    _, db = database
    s, _ = fixture(db)
    try:
        config = CompanionOptions(start="22:00", end="06:00", timezone="Asia/Shanghai", per_day=1)
        s.configure(CompanionEdit(revision=s.state()["revision"], options=config))
        j = schedule(s)
        with db.begin() as session:
            row = session.get_one(CompanionTask, j["id"])
            policy = companionship.policy(session)
            assert (
                companionship.allowed(session, row, policy, datetime(2026, 1, 1, 15, tzinfo=UTC)) is None
            )
            assert (
                companionship.allowed(session, row, policy, datetime(2026, 1, 1, 8, tzinfo=UTC))
                == "quiet_hours"
            )
            # A desktop dispatch counts towards the same owner's overall daily allowance.
            earlier = companionship.queue(
                session,
                policy,
                identity.agent(session),
                row.room_id,
                kind="trial",
                target="pet",
                source="earlier",
                topic="fish",
                due=now(),
            )
            earlier.state, earlier.dispatched = "closed", now() - timedelta(seconds=1)
            session.flush()
            assert companionship.limits(session, row, config, now()) == "daily_limit"
            row.due = now() + timedelta(days=10)
        settings = AgentSettings(db, "app")
        settings.update("unbind", Revision(revision=settings.state()["agent"]["revision"]))
        s.tick()
        assert next(t for t in s.state()["tasks"] if t["id"] == j["id"])["state"] == "cancelled"
    finally:
        s.qq.close()


def test_desktop_formal_event_and_no_backlog(database):
    _, db = database
    s, _ = fixture(db)
    opts(s)
    try:
        desk = Desktop(db, "app", s.window)
        desk.save(PetEdit(revision=1, options=PetOptions(source="owner_qq", voice=True)))
        feed = desk.live()
        assert feed.collect()[0]["kind"] == "bind"
        t = schedule(s, "pet")
        generated(s, t["id"])
        s.tick()
        rows = feed.collect()
        assert (
            [r["state"] for r in rows] == ["started", "completed"]
            and "text" not in rows[0]
            and rows[1]["text"] == "最终回复"
        )
        assert not feed.collect() and desk.live().collect()[0]["kind"] == "bind"
        s.window.latest = rows[-1]["run"]
        s.tick()
        assert s.state()["tasks"][0]["receipt"] == {"result": "captioned"}
        s.finish(t["id"], "end-wait")
    finally:
        s.qq.close()


def test_idle_timezone_and_limits_before_generation(database):
    _, db = database
    s, sent = fixture(db)
    try:
        opts(s, enabled=True, idle=True, idle_minutes=5, cooldown=1)
        receive(s.chat, "C2C_MESSAGE_CREATE", "owner-spoke", "你好")
        ordinary = ReplyService(db, Sequence(answer()), s.qq)
        assert ordinary.step() and ordinary.step()
        sent.clear()
        with db.begin() as tx:
            tx.get_one(CompanionPolicy, 1).changed = now() - timedelta(minutes=12)
            for msg in tx.scalars(select(Message)):
                msg.received_at = now() - timedelta(minutes=11)
        s.tick()
        assert [(x["kind"], x["state"]) for x in s.state()["tasks"]] == [("idle", "reasoning")]
        one = s.state()["tasks"][0]
        s.finish(one["id"], "cancel")
        model = Sequence(answer())
        w = ReplyService(db, model, s.qq)
        assert w.step() and not model.inputs and not sent
    finally:
        s.qq.close()
