from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import timedelta
from uuid import uuid4

from fastapi.testclient import TestClient
import pytest
from sqlalchemy import func, select

from app.bootstrap import create_app
from app.crud import companionship, identity
from app.domain.conversation import MessageConflict
from app.models.companionship import CompanionTask
from app.models.chat import Message, Outbox
from app.models.emotion import EmotionLog
from app.models.runtime import RuntimeEvent
from app.schemas.desktop import DesktopMessage
from app.schemas.identity import Revision
from app.schemas.runtime import TaskRequest
from app.service.agent_settings import AgentSettings
from app.service.chat import ChatService
from app.service.desktop import Desktop
from app.service.replies import ReplyService
from app.stores.pet_window import PetWindow, device_key
from app.utils.clock import now
from test_companion_scheduler import fixture, opts, schedule, generated
from test_desktop import select_room
from test_emotion_dialogue import consent, worker
from test_emotions_postgres import home
from test_preference_memory import receive
from test_runtime import Sequence, answer


def entry(sessions, text="桌宠测试", **fields):
    with sessions() as db:
        generation = identity.agent(db).owner_generation
    return DesktopMessage(request_id=uuid4().hex, owner_generation=generation, text=text, **fields)


def completed(engine):
    assert engine.step() and engine.step()


@pytest.fixture
def companion(database):
    _, sessions = database
    scheduler, sent = fixture(sessions)
    opts(scheduler)
    try:
        yield scheduler, sent
    finally:
        scheduler.qq.close()


def question(s, desktop):
    t = schedule(s, "pet")
    generated(s, t["id"])
    feed = desktop.live()
    feed.collect()
    s.tick()
    caption, = [e for e in feed.collect() if e.get("question_id")]
    assert caption["text"] and caption["selected"]
    return t, caption["question_id"]


def test_local_input_requires_visible_native_intent_not_browser_or_token_alone(database, tmp_path, monkeypatch):
    settings, sessions = database
    home(sessions)
    cfg = replace(settings, settings_token="s" * 32, pet_directory=tmp_path)
    body = entry(sessions).model_dump()
    target = "/v1/desktop/messages"
    key = device_key(tmp_path, create=True)
    def auth(token):
        return {"Authorization":"Bearer " + token}
    with TestClient(create_app(cfg, start_worker=False), client=("127.0.0.1", 50222)) as api:
        for token in (settings.admin_token, cfg.settings_token, cfg.ingest_token):
            assert api.post(target, json=body, headers=auth(token)).status_code == 401
        assert api.post(target, json=body, headers=auth(key)).status_code == 403
        authorized = DesktopMessage(**body).intent()
        monkeypatch.setattr(PetWindow, "confirms_input", lambda self, digest: digest == authorized)
        assert api.post(target, json=body, headers={**auth(key),"Origin":"http://localhost"}).status_code == 403
        assert api.post(target, json=dict(body, text="替换文字"), headers=auth(key)).status_code == 403
        assert api.post(target, json=dict(body, room_id=2), headers=auth(key)).status_code == 422
        assert api.post("/v1/preview-desktop/messages", json=body, headers=auth(key)).status_code == 404
        first = api.post(target, json=body, headers=auth(key))
        again = api.post(target, json=body, headers=auth(key))
        assert first.status_code == again.status_code == 202 and again.json()["duplicate"]
        assert first.json()["run_id"] == again.json()["run_id"]


@pytest.mark.parametrize("ack_before_reply", [False, True])
def test_question_matches_once_even_with_concurrent_local_replies(companion, ack_before_reply):
    s, sent = companion
    desk = Desktop(s.sessions, "app", s.window, chat=s.chat)
    task, ref = question(s, desk)
    s.chat.receive_desktop(entry(s.sessions, "独立新话题"))
    assert s.state()["current_task"]["state"] == "pet_pending"
    if ack_before_reply:
        s.window.latest = task["run_id"] or s.state()["current_task"]["run_id"]
        s.tick()
        assert s.state()["current_task"]["state"] == "waiting"
    msgs = [entry(s.sessions, text, reply_message_id=ref) for text in ("还在忙", "聊一会儿")]
    with ThreadPoolExecutor(2) as threads:
        replies = list(threads.map(s.chat.receive_desktop, msgs))
    assert s.chat.receive_desktop(msgs[0]).duplicate
    with pytest.raises(MessageConflict):
        s.chat.receive_desktop(msgs[0].model_copy(update={"text":"换文本"}))
    done = s.state()["tasks"][0]
    assert (done["delivery_status"], done["interaction_status"], done["reply_channel"]) == ("captioned","answered","pet")
    assert done["message_id"] == ref and done["reply_message_id"] in {r.message_id for r in replies}
    assert not sent and not s.state()["current_task"]
    with s.sessions() as db:
        count = select(func.count()).select_from(RuntimeEvent).where(RuntimeEvent.run_id == done["run_id"],
            RuntimeEvent.kind == "companion.state", RuntimeEvent.details["state"].as_string() == "answered")
        assert db.scalar(count) == 1


def test_local_model_gets_only_desktop_history_and_exact_greeting(companion):
    s, _ = companion
    t, ref = question(s, Desktop(s.sessions, "app", s.window, chat=s.chat))
    # An operator task shares the home room, but its instruction and answer must stay outside desktop chat.
    task = s.chat.submit_task(TaskRequest(request_id="privacy", instruction="PRIVATE_OPERATOR_INSTRUCTION"))
    completed(ReplyService(s.sessions, Sequence(replace(answer(), text="PRIVATE_OPERATOR_ANSWER"))))
    qq = receive(s.chat, "C2C_MESSAGE_CREATE", "private-record", "PRIVATE_QQ_HISTORY")
    completed(ReplyService(s.sessions, Sequence(answer()), s.qq))
    with s.sessions() as db:
        unrelated = db.get_one(Outbox, task.run_id).delivered_message_id
    for forbidden in (unrelated, qq.message_id):
        with pytest.raises(MessageConflict):
            s.chat.receive_desktop(entry(s.sessions, reply_message_id=forbidden))
    a = s.chat.receive_desktop(entry(s.sessions, "本机合成偏好是纸船"))
    model = Sequence(replace(answer(), text="你好，纸船"), answer())
    runtime = ReplyService(s.sessions, model)
    completed(runtime)
    b = s.chat.receive_desktop(entry(s.sessions, "还在忙", reply_message_id=ref))
    completed(runtime)
    prompt = str(model.inputs[-1][0])
    assert all(x in prompt for x in ("最终回复","纸船","还在忙"))
    assert all(x not in prompt for x in ("PRIVATE_QQ_HISTORY","PRIVATE_OPERATOR_INSTRUCTION","PRIVATE_OPERATOR_ANSWER","一次已授权的陪伴问候"))
    assert a.conversation_id == b.conversation_id != qq.conversation_id
    audit = s.chat.run(b.run_id).identity
    assert audit["local_owner_verified"] and not audit["owner_match"] and audit["memory_decision"] == "denied_no_channel_grant"
    assert all(m.content_hidden for m in s.chat.messages(b.conversation_id,0,100,private_content=False))


def test_native_speech_restarts_idle_clock_but_never_completes_qq_wait(companion):
    s, _ = companion
    opts(s, enabled=True, idle=True, idle_minutes=5)
    task = schedule(s, "qq")
    generated(s, task["id"])
    s.tick()
    current = s.state()["current_task"]
    with pytest.raises(MessageConflict):
        s.chat.receive_desktop(entry(s.sessions, reply_message_id=current["message_id"]))
    local = s.chat.receive_desktop(entry(s.sessions, "与 QQ 问候无关"))
    with s.sessions() as db:
        assert companionship.latest_activity(db, identity.agent(db), current["room_id"]).id == local.message_id
    assert s.state()["current_task"]["interaction_status"] == "waiting"
    s.finish(current["id"], "end-wait")
    s.tick()
    assert s.state()["current_task"] is None
    with s.sessions.begin() as db:
        db.get_one(Message, local.message_id).received_at = now() - timedelta(minutes=6)
        db.get_one(CompanionTask, task["id"]).dispatched = now() - timedelta(minutes=61)
    s.tick()
    pending = s.state()["current_task"]
    assert pending["kind"] == "idle"
    s.chat.receive_desktop(entry(s.sessions, "仍在聊天"))
    assert s.state()["current_task"] is None
    assert next(t for t in s.state()["tasks"] if t["id"] == pending["id"])["error"] == "owner_active"


def test_local_reply_gets_own_caption_with_qq_source_and_no_replay(companion):
    s, sent = companion
    desk = Desktop(s.sessions, "app", s.window, chat=s.chat)
    select_room(desk, source="owner_qq", scale=50, voice=False)
    feed = desk.live()
    assert feed.collect()[0]["chat_enabled"]
    local = s.chat.receive_desktop(entry(s.sessions))
    completed(ReplyService(s.sessions, Sequence(answer())))
    captions = [p for p in feed.collect() if p.get("text")]
    assert [(p["run"], p["text"]) for p in captions] == [(local.run_id, "最终回复")]
    assert not feed.collect() and not any("text" in row for row in desk.live().collect()) and not sent
    assert not desk.state()["options"]["voice"]


def test_one_native_request_stays_idempotent_after_service_restart(companion):
    s, _ = companion
    message = entry(s.sessions)
    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(lambda _: ChatService(s.sessions).receive_desktop(message), range(2)))
    assert results[0].run_id == results[1].run_id and {r.duplicate for r in results} == {True, False}
    assert ChatService(s.sessions).receive_desktop(message).run_id == results[0].run_id


def test_owner_change_rejects_stale_native_input_and_queued_model_work(companion):
    s, _ = companion
    speech = entry(s.sessions)
    queued = s.chat.receive_desktop(speech)
    admin = AgentSettings(s.sessions, "app")
    admin.update("unbind", Revision(revision=admin.state()["agent"]["revision"]))
    with pytest.raises(MessageConflict):
        s.chat.receive_desktop(speech)
    model = Sequence(answer())
    assert ReplyService(s.sessions, model).step() and not model.inputs
    assert s.chat.run(queued.run_id).status == "failed"


def test_emotion_uses_only_opted_in_home_scope(database):
    _, sessions = database
    home(sessions)
    chat = ChatService(sessions)
    model = Sequence(answer(), answer())
    runtime = worker(sessions, model)
    chat.receive_desktop(entry(sessions, "小鱼，你真棒！"))
    completed(runtime)
    with sessions() as db:
        assert not db.scalar(select(EmotionLog).limit(1))
    consent(runtime.runtime.emotions, "home", derive=True, persist=True, expression=True, pet=True)
    local = chat.receive_desktop(entry(sessions, "小鱼，你真棒！"))
    completed(runtime)
    with sessions() as db:
        assert db.scalar(select(EmotionLog).limit(1))
    assert chat.run(local.run_id).status == "local_completed"


@pytest.mark.parametrize("target, expected", [("pet", "local_completed"), ("qq", "failed")])
def test_only_local_greeting_can_run_without_qq_connection(companion, target, expected):
    from test_companion_scheduler import due
    s, sent = companion
    t = schedule(s, target)
    due(s, t["id"])
    s.tick()
    rid = s.state()["current_task"]["run_id"]
    service = ReplyService(s.sessions, Sequence(answer()))
    assert service.step()
    if target == "pet":
        assert service.step()
    assert s.chat.run(rid).status == expected and not sent
