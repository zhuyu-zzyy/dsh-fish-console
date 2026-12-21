from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import timedelta
from multiprocessing import get_context
from time import monotonic, sleep
from unittest.mock import Mock, patch

import httpx
import pytest
from sqlalchemy import delete, func, select

from app.crud import companionship, identity
from app.models.chat import Message
from app.models.companionship import CompanionTask
from app.models.runtime import RuntimeEvent
from app.service.companion_scheduler import CompanionScheduler
from app.utils.clock import now
from test_companion_scheduler import fixture, generated, opts, schedule
from test_preference_memory import receive


@pytest.fixture
def scheduler(database):
    _, sessions = database
    def transport(_):
        return httpx.Response(200, json={"id": "qq-question"}, headers={"x-tps-trace-id": "test-trace"})
    service, sent = fixture(sessions, transport)
    opts(service, wait_minutes=5)
    try:
        yield service, sent
    finally:
        service.qq.close()


def dispatch(service, target):
    task = schedule(service, target)
    generated(service, task["id"])
    service.tick()
    return service.state()["current_task"]


def restart(s):
    restarted = CompanionScheduler(s.sessions, s.chat, s.qq, s.window, s.app_id)
    restarted.routing.sample = s.routing.sample
    return restarted


def test_desktop_ack_and_unrelated_qq_never_mean_owner_answered(scheduler):
    s, sent = scheduler
    t = dispatch(s, "pet")
    assert t["delivery_status"] == "in_progress"
    early = receive(s.chat, "C2C_MESSAGE_CREATE", "before-caption", "聊点别的")
    assert early.status == "queued" and not s.state()["current_task"]["receipt"]
    s.window.latest = t["run_id"]
    s.tick()
    after = receive(s.chat, "C2C_MESSAGE_CREATE", "after-caption", "今天的天气怎么样")
    assert after.status == "queued"
    view = restart(s).state()["current_task"]
    assert (view["delivery_status"], view["interaction_status"]) == ("captioned", "waiting")
    assert view["message_id"] and not view["reply_message_id"] and view["expires_at"]
    assert s.state()["last_qq_delivery"] is None and not sent
    assert s.finish(t["id"], "end-wait")["interaction_status"] == "closed"
    assert s.state()["tasks"][0]["delivery_status"] == "captioned"


def test_matching_is_scoped_and_concurrent_replies_have_one_winner(scheduler):
    s, sent = scheduler
    t = dispatch(s, "qq")
    for kind, sender, quote in (("C2C_MESSAGE_CREATE", "guest", "qq-question"),
                                ("GROUP_AT_MESSAGE_CREATE", "owner", "qq-question"),
                                ("C2C_MESSAGE_CREATE", "owner", "some-other-message")):
        receive(s.chat, kind, "wrong-" + kind + sender, "你好", sender=sender, quoted=quote)
    assert s.state()["current_task"]["reply_message_id"] is None
    def reply(mid):
        return receive(s.chat, "C2C_MESSAGE_CREATE", mid, "已收到", quoted="qq-question")
    with ThreadPoolExecutor(2) as pool:
        incoming = list(pool.map(reply, ("first-reply", "second-reply")))
    assert reply("first-reply").duplicate
    state = restart(s).state()
    assert state["current_task"] is None
    answered = state["last_qq_delivery"]
    assert answered["interaction_status"] == "answered" and answered["reply_channel"] == "qq"
    assert answered["message_id"] != answered["reply_message_id"]
    assert answered["reply_message_id"] in {r.message_id for r in incoming}
    assert len(sent) == 1
    with s.sessions() as db:
        assert db.scalar(select(func.count()).select_from(RuntimeEvent).where(
            RuntimeEvent.run_id == t["run_id"], RuntimeEvent.details["state"].as_string() == "answered")) == 1


def test_verified_quote_can_arrive_in_a_duplicate_event(scheduler):
    s, _ = scheduler
    dispatch(s, "qq")
    first = receive(s.chat, "C2C_MESSAGE_CREATE", "enriched", "收到")
    assert s.state()["current_task"]["state"] == "waiting"
    again = receive(s.chat, "C2C_MESSAGE_CREATE", "enriched", "收到", quoted="qq-question")
    assert again.duplicate and again.run_id == first.run_id
    assert s.state()["last_qq_delivery"]["reply_message_id"] == first.message_id


@pytest.mark.parametrize("target", ["qq", "pet"])
def test_wait_deadline_remains_fixed_across_save_restart_and_expiry(scheduler, monkeypatch, target):
    s, sent = scheduler
    t = dispatch(s, target)
    if target == "pet":
        s.window.latest = t["run_id"]
        s.tick()
    waiting = s.state()["current_task"]
    deadline = waiting["expires_at"]
    rev = s.state()["revision"]
    assert opts(s, wait_minutes=5)["revision"] == rev
    opts(s, wait_minutes=20, cooldown=7)
    restarted = restart(s)
    assert restarted.state()["current_task"]["expires_at"] == deadline
    monkeypatch.setattr("app.service.companion_scheduler.now", lambda: deadline - timedelta(microseconds=1))
    restarted.tick()
    assert restarted.state()["current_task"]["state"] == "waiting"
    monkeypatch.setattr("app.service.companion_scheduler.now", lambda: deadline)
    restarted.tick()
    restart(s).tick()
    finished = restarted.state()["tasks"][0]
    assert finished["state"] == finished["interaction_status"] == "expired"
    assert finished["delivery_status"] == waiting["delivery_status"] and finished["receipt"] == waiting["receipt"]
    assert finished["reply_message_id"] is None and restarted.state()["current_task"] is None
    assert len(sent) == (1 if target == "qq" else 0)


def test_late_quoted_message_cannot_win_before_next_tick(scheduler, monkeypatch):
    s, _ = scheduler
    t = dispatch(s, "qq")
    monkeypatch.setattr("app.service.companion_intake.now", lambda: t["expires_at"])
    incoming = receive(s.chat, "C2C_MESSAGE_CREATE", "late", "收到", quoted="qq-question")
    assert incoming.status == "queued"
    record = s.state()["last_qq_delivery"]
    assert record["state"] == "expired" and record["reply_message_id"] is None


def test_idle_clock_excludes_binding_settings_and_task_creation(scheduler):
    s, _ = scheduler
    opts(s, enabled=True, idle=True, idle_minutes=5)
    s.tick()
    assert not s.state()["tasks"]
    msg = receive(s.chat, "C2C_MESSAGE_CREATE", "authentic-speech", "你好")
    when = now() - timedelta(minutes=6)
    with s.sessions.begin() as db:
        db.get_one(Message, msg.message_id).received_at = when
    trial = schedule(s, "pet")
    s.finish(trial["id"], "cancel")
    opts(s, enabled=True, idle=True, idle_minutes=5, cooldown=4)
    s.tick()
    idle = s.state()["current_task"]
    assert idle["kind"] == "idle" and idle["due"] == when + timedelta(minutes=5)
    s.finish(idle["id"], "cancel")
    restart(s).tick()
    assert len([t for t in s.state()["tasks"] if t["kind"] == "idle"]) == 1
    with s.sessions() as db:
        actual = companionship.latest_activity(db, identity.agent(db), idle["room_id"])
        assert actual.id == msg.message_id and actual.activity_at == when


def test_current_desktop_and_historical_qq_are_separate(scheduler):
    s, _ = scheduler
    original = dispatch(s, "qq")
    s.finish(original["id"], "end-wait")
    # The second channel may send after the shared interval.
    with s.sessions.begin() as conn:
        conn.get_one(CompanionTask, original["id"]).dispatched = now() - timedelta(minutes=61)
    t = dispatch(s, "pet")
    s.window.latest = t["run_id"]
    s.tick()
    summary = s.state()
    assert summary["current_task"]["id"] == t["id"] and summary["current_task"]["receipt"] == {"result": "captioned"}
    last = summary["last_qq_delivery"]
    assert last["id"] == original["id"] and last["interaction_status"] == "closed"
    assert last["receipt"]["http_status"] == 200 and last["delivery_status"] == "qq_accepted"
    desktop = s.chat.run(t["run_id"], private_content=False).delivery
    assert (desktop["target"], desktop["result"], desktop["interaction_status"]) == ("pet", "captioned", "waiting")
    assert desktop["body"] is None and desktop["trace_id"] is None
    qq = s.chat.run(original["run_id"], private_content=False).delivery
    assert (qq["target"], qq["result"], qq["interaction_status"]) == ("qq", "accepted", "closed")


def test_legacy_reply_marker_is_not_evidence(scheduler):
    s, _ = scheduler
    t = dispatch(s, "qq")
    with s.sessions.begin() as db:
        row = db.get_one(CompanionTask, t["id"])
        row.state = "answered"  # the previous release saved no matched reply
    historical = s.state()["last_qq_delivery"]
    assert historical["interaction_status"] == "legacy_unverified"
    assert historical["delivery_status"] == "qq_accepted" and historical["reply_message_id"] is None


def test_legacy_wait_uses_original_dispatch_and_keeps_qq_receipt(scheduler):
    s, sent = scheduler
    t = dispatch(s, "qq")
    earlier = now() - timedelta(hours=1)
    with s.sessions.begin() as db:
        db.get_one(CompanionTask, t["id"]).dispatched = earlier
        db.execute(delete(RuntimeEvent).where(
            RuntimeEvent.run_id == t["run_id"], RuntimeEvent.kind == "companion.state",
            RuntimeEvent.details["state"].as_string() == "waiting"))
    assert s.state()["current_task"]["expires_at"] == earlier + timedelta(minutes=30)
    restart(s).tick()
    record = s.state()["last_qq_delivery"]
    assert record["state"] == "expired" and record["message_id"] == t["message_id"]
    assert record["receipt"] == t["receipt"] and record["reply_message_id"] is None and len(sent) == 1


def test_idle_clock_ignores_other_people_groups_and_delayed_packets(scheduler):
    s, _ = scheduler
    recent = receive(s.chat, "C2C_MESSAGE_CREATE", "recent-owner", "你好", timestamp=now() - timedelta(minutes=4))
    receive(s.chat, "C2C_MESSAGE_CREATE", "delayed-owner", "你好", timestamp=now() - timedelta(hours=2))
    receive(s.chat, "C2C_MESSAGE_CREATE", "recent-guest", "你好", sender="guest")
    receive(s.chat, "GROUP_AT_MESSAGE_CREATE", "recent-group", "你好", sender="owner")
    with s.sessions() as db:
        owner = db.get_one(Message, recent.message_id)
        activity = companionship.latest_activity(db, identity.agent(db), owner.room_id)
        assert (activity.id, activity.activity_at) == (owner.id, owner.sent_at)


def test_restoring_default_timeout_preserves_policy_shape_and_wait_evidence(scheduler):
    s, _ = scheduler
    t = dispatch(s, "qq")
    with s.sessions() as db:
        saved = companionship.policy(db).options
        assert saved["wait_minutes"] == 5
    opts(s, wait_minutes=30)
    with s.sessions() as db:
        assert companionship.policy(db).options == {k: v for k, v in saved.items() if k != "wait_minutes"}
    current = restart(s).state()["current_task"]
    assert current["expires_at"] == t["expires_at"] and current["receipt"] == t["receipt"]


def _boot_and_observe_wait(settings, clock, run_id, expected):
    from fastapi.testclient import TestClient
    from app.bootstrap import create_app

    # Keep the synthetic account identifier for ownership checks, with no gateway or listener.
    with patch("app.bootstrap.QQClient", return_value=None), patch("app.service.companion_scheduler.now", return_value=clock):
        app = create_app(settings, model=Mock(spec=["close"]), start_worker=True)
        with TestClient(app) as client:
            deadline = monotonic() + 8
            while monotonic() < deadline:
                response = client.get("/v1/settings/companion", headers={"Authorization": f"Bearer {settings.settings_token}"})
                response.raise_for_status()
                record = response.json()["last_qq_delivery"]
                assert record["run_id"] == run_id
                if record["state"] == expected:
                    return
                sleep(.1)
            raise AssertionError(f"Expected {expected}, got {record['state']}")


def test_two_fresh_backend_processes_resume_and_expire_same_wait(database, scheduler, tmp_path):
    cfg, _ = database
    s, sent = scheduler
    record = dispatch(s, "qq")
    cfg = replace(cfg, qq_app_id="app", settings_token="s" * 32, pet_directory=tmp_path/"pet", dsh_directory=tmp_path/"unused")
    for offset, expected in [(-1, "waiting"), (0, "expired")]:
        proc = get_context("spawn").Process(target=_boot_and_observe_wait,
            args=(cfg, record["expires_at"] + timedelta(seconds=offset), record["run_id"], expected))
        proc.start()
        try:
            proc.join(25)
            assert proc.exitcode == 0
        finally:
            if proc.is_alive():
                proc.terminate()
                proc.join(5)
    restored = s.state()["last_qq_delivery"]
    assert restored["state"] == "expired" and restored["receipt"] == record["receipt"] and len(sent) == 1
    with s.sessions() as db:
        assert db.scalar(select(func.count()).select_from(RuntimeEvent).where(
            RuntimeEvent.run_id == record["run_id"], RuntimeEvent.details["state"].as_string() == "expired")) == 1
