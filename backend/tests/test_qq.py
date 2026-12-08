import json
from datetime import timedelta
from threading import Event

import httpx
import pytest
from sqlalchemy import select

from app.api.qq_events import message
from app.crud import qq
from app.models.chat import Message, Outbox, QQConnection, ReplyRun, Room
from app.service.chat import ChatService
from app.service.qq_connection import QQListener
from app.service.replies import ReplyService
from app.stores.kimi import Completion
from app.stores.qq import QQClient
from app.stores.qq_gateway import GROUP_AND_C2C, listen
from app.utils.clock import now


def frame(name, mid, ref, *, content="小鱼你好", quoted=None, room="group-a", sender="person", seq=4):
    group = name.startswith("GROUP")
    ext = ["auth_token=secret-event-token", "msg_idx=" + ref]
    if quoted:
        ext.append("ref_msg_idx=" + quoted)
    author = {"id": sender, "member_openid" if group else "user_openid": sender, "member_nickname": "林禾"}
    d = {"id": mid, "author": author, "content": content, "timestamp": "2026-12-08T09:00:00+08:00",
         "message_scene": {"ext": ext}, "message_type": 103 if quoted else 0}
    if group:
        d["group_openid"] = room
    return {"t": name, "op": 0, "s": seq, "d": d}


class Model:
    def __init__(self):
        self.requests = []

    def estimate(self, messages):
        return None

    def complete(self, messages):
        self.requests.append(messages)
        return Completion("小肥鱼的回复", "fixture-kimi", "fixture-run", {"total_tokens": 20}, 1, 2)


def platform(calls, *, fail=None):
    def handle(request):
        payload = json.loads(request.content) if request.content else {}
        assert request.url.host == "api.bot.qq.com"
        if request.url.path == "/app/getAppAccessToken":
            assert payload == {"appId": "app", "clientSecret": "test-only"}
            return httpx.Response(200, json={"access_token": "fixture-token", "expires_in": "7200"})
        assert request.headers["Authorization"] == "QQBot fixture-token"
        calls.append((request.url.path, payload))
        if fail == "timeout":
            raise httpx.ReadTimeout("test timeout", request=request)
        if fail == "refused":
            return httpx.Response(200, json={"err_code": 40034005, "message": "expired"})
        if fail == "missing":
            return httpx.Response(200, json={"ext_info": {}})
        if fail == "duplicate":
            return httpx.Response(400, json={"code": 40054005})
        n = len(calls)
        return httpx.Response(200, headers={"x-tps-trace-id": "trace"}, json={"id": f"sent-{n}", "ext_info": {"ref_idx": f"REF-sent{n}=="}})
    return QQClient("app", "test-only", httpx.MockTransport(handle))


def test_event_adapter_quote_metadata_and_at_without_text_prefix():
    f = frame("GROUP_AT_MESSAGE_CREATE", "m", "my==", quoted="index==")
    f["d"]["msg_elements"] = [{"msg_idx": "index==", "content": "平台附带的原话"}]
    m = message(f["t"], f["d"], "app", None)
    assert m.mentions == ["app"] and m.platform_ref == "my==" and m.quoted_ref == "index=="
    assert m.quoted_text == "平台附带的原话" and "secret-event-token" not in m.model_dump_json()
    assert message("FRIEND_ADD", {}, "app", None) is None
    f["d"]["mentions"] = [{"is_you": False}]
    assert message("GROUP_MESSAGE_CREATE", f["d"], "app", None).mentions == []
    f["d"]["author"]["bot"] = True
    assert message(f["t"], f["d"], "app", None) is None


def test_real_channel_paths_receipt_dedup_and_room_scoped_quotes(database):
    _, sessions = database
    calls, model = [], Model()
    qq_api = platform(calls)
    chat = ChatService(sessions, "app")
    ingress = QQListener(sessions, qq_api, chat, message)
    worker = ReplyService(sessions, model, qq_api)
    try:
        ingress.dispatch({"t": "READY", "s": 1, "d": {"session_id": "session", "user": {"id": "self"}}})
        ingress.dispatch(frame("C2C_MESSAGE_CREATE", "dm", "REF-private", content="私聊测试词"))
        assert worker.step() and worker.step()
        ordinary = frame("GROUP_MESSAGE_CREATE", "incoming", "REF-group", seq=5)
        ingress.dispatch(ordinary)
        ingress.dispatch(ordinary | {"t": "GROUP_AT_MESSAGE_CREATE", "s": 6})
        assert worker.step() and worker.step()
        ingress.dispatch(ordinary | {"t": "GROUP_AT_MESSAGE_CREATE", "s": 7})
        assert not worker.step()
        ingress.dispatch(frame("GROUP_MESSAGE_CREATE", "wrong", "wrong-index", room="other-group",
                               quoted="REF-sent2==", seq=8))
        assert not worker.step()
        ingress.dispatch(frame("GROUP_MESSAGE_CREATE", "quote", "quote-index", quoted="REF-sent2==", seq=9))
        assert worker.step() and worker.step()
        assert len(calls) == len(model.requests) == 3
        assert calls[0][0] == "/v2/users/person/messages" and calls[1][0] == "/v2/groups/group-a/messages"
        assert [p["msg_id"] for _, p in calls] == ["dm", "incoming", "quote"]
        assert calls[2][1]["message_reference"] == {"message_id": "quote-index"}
        assert all(p["msg_seq"] == 1 for _, p in calls)
        assert any(m["role"] == "assistant" and m["content"] == "小肥鱼的回复" for m in model.requests[-1])
        assert all("私聊测试词" not in m["content"] for m in model.requests[-1])
        with sessions() as db:
            quoted = db.scalar(select(Message).filter_by(external_id="quote"))
            assert quoted.reply_to == "sent-2" and quoted.quoted_ref == "REF-sent2=="
            result = chat.run(db.scalar(select(ReplyRun.id).filter_by(trigger_id=quoted.id)))
            assert result.channel == "qq" and result.status == "qq_accepted"
            assert result.reason == "reply_to_companion" and result.delivery["outbound_id"] == "sent-3"
            assert result.delivery["trace_id"] == "trace"
            assert [e["status"] for e in result.transitions][-3:] == ["pending_delivery", "sending", "qq_accepted"]
            assert db.get(QQConnection, "app").sequence == 9
    finally:
        qq_api.close()


@pytest.mark.parametrize("failure,state", [("timeout", "delivery_unknown"), ("refused", "failed"),
                                          ("missing", "delivery_unknown"), ("duplicate", "delivery_unknown")])
def test_unconfirmed_or_rejected_is_never_recorded_as_delivered(database, failure, state):
    _, sessions = database
    calls, model = [], Model()
    api = platform(calls, fail=failure)
    chat = ChatService(sessions, "app")
    ingress = QQListener(sessions, api, chat, message)
    try:
        ingress.dispatch(frame("C2C_MESSAGE_CREATE", "msg", "ref"))
        worker = ReplyService(sessions, model, api)
        assert worker.step() and worker.step() and not worker.step()
        with sessions() as db:
            run = db.scalars(select(ReplyRun)).one()
            assert run.status == state and db.get(Outbox, run.id).delivered_message_id is None
        assert len(calls) == len(model.requests) == 1
    finally:
        api.close()


def test_expired_send_claim_is_not_replayed(database):
    _, sessions = database
    calls, model = [], Model()
    api = platform(calls)
    chat = ChatService(sessions, "app")
    try:
        QQListener(sessions, api, chat, message).dispatch(frame("C2C_MESSAGE_CREATE", "m", "ref"))
        worker = ReplyService(sessions, model, api)
        assert worker.step()
        with sessions.begin() as db:
            run = db.scalars(select(ReplyRun).with_for_update()).one()
            qq.claim_delivery(db, run, db.get(Room, run.room_id))
            run.available_at = now() - timedelta(seconds=1)
        assert worker.step() and not worker.step()
        assert not calls and len(model.requests) == 1
        with sessions() as db:
            assert db.scalars(select(ReplyRun.status)).one() == "delivery_unknown"
    finally:
        api.close()


def test_quote_arrives_before_qq_send_receipt(database):
    _, sessions = database
    calls, model = [], Model()
    api = platform(calls)
    chat = ChatService(sessions, "app")
    ingress = QQListener(sessions, api, chat, message)
    worker = ReplyService(sessions, model, api)
    try:
        ingress.dispatch(frame("GROUP_AT_MESSAGE_CREATE", "ask", "ref"))
        assert worker.step()
        with sessions.begin() as db:
            first = db.scalars(select(ReplyRun).with_for_update()).one()
            delivery = qq.claim_delivery(db, first, db.get_one(Room, first.room_id))
        ingress.dispatch(frame("GROUP_MESSAGE_CREATE", "fast-quote", "next", quoted="REF-sent1=="))
        assert not worker.step()
        worker.deliver_qq(delivery)
        assert worker.step() and worker.step() and not worker.step()
        current = json.loads(model.requests[-1][-1]["content"])
        assert current["reply_to"] == "sent-1" and current["quoted_excerpt"] == "小肥鱼的回复"
        with sessions() as db:
            incoming = db.scalars(select(Message).filter_by(external_id="fast-quote")).one()
            followup = db.scalars(select(ReplyRun).filter_by(trigger_id=incoming.id)).one()
            assert incoming.reply_to == "sent-1" and followup.reason == "reply_to_companion"
            assert followup.status == "qq_accepted" and len(calls) == 2
    finally:
        api.close()


@pytest.mark.parametrize("checkpoint,op", [((None, None, None), 2), (("session", 8, "self"), 6)])
def test_gateway_identify_and_resume(checkpoint, op):
    stop, sent, received = Event(), [], []
    class Socket:
        def __init__(self):
            self.frames = iter([{"op":10, "d":{"heartbeat_interval":45000}}, {"op":0, "s":9, "t":"RESUMED", "d":{}}])
        def __enter__(self): return self
        def __exit__(self, *args): pass
        def recv(self, timeout): return json.dumps(next(self.frames))
        def send(self, data): sent.append(json.loads(data))
    class Client:
        def gateway(self): return "wss://api.bot.qq.com/"
        def token(self): return "test"
    def dispatch(f):
        received.append(f["s"])
        stop.set()
    listen(Client(), checkpoint, dispatch, lambda: None, stop, dial=lambda *a,**k: Socket())
    assert received == [9] and sent[0]["op"] == op
    assert sent[0]["d"]["token"] == "QQBot test"
    if op == 2:
        assert sent[0]["d"]["intents"] == GROUP_AND_C2C
    else:
        assert sent[0]["d"]["seq"] == 8
