from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import timedelta
from hashlib import sha256
import json
from threading import Event

import httpx

from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import select

from app.api.qq_events import message
from app.bootstrap import create_app
from app.core.config import ROOT
from app.models.chat import ContextRecord, Message
from app.models.identity import Pairing
from app.schemas.identity import Revision, RoleContent, RoleEdit
from app.service.agent_settings import AgentSettings
from app.service.chat import ChatService
from app.service.replies import ReplyService
from app.stores.kimi import Kimi
from app.utils.clock import now
from test_qq import frame, platform
from test_service import Stub, event


def qq(chat, name, mid, sender, text, *, app="app", official=True, **kw):
    packet = frame(name, mid, mid + "-ref", sender=sender, content=text, **kw)
    if not official:
        packet["d"]["author"].pop("user_openid", None)
    incoming = message(name, packet["d"], app, None)
    with chat.sessions.begin() as db:
        return chat.receive_qq(db, incoming)


def edit(settings, **fields):
    role = settings.state()["roles"][0]
    return settings.update_role(role["id"], RoleEdit(revision=role["revision"], content=RoleContent(**(role["content"] | fields))))


def bind(settings, chat, sender="owner"):
    ticket = settings.pairing(Revision(revision=settings.state()["agent"]["revision"]))
    proof = qq(chat, "C2C_MESSAGE_CREATE", "proof", sender, ticket["command"])
    assert proof.status == "skipped" and settings.state()["owner_bound"]
    return ticket


def test_binding_requires_one_time_official_app_scoped_c2c(database):
    _, sessions = database
    settings, chat = AgentSettings(sessions, "app"), ChatService(sessions)
    command_text = settings.pairing(Revision(revision=1))["command"]
    for name, app, official, mid in [("GROUP_AT_MESSAGE_CREATE","app",True,"group"),
                                    ("C2C_MESSAGE_CREATE","another",True,"account"),
                                    ("C2C_MESSAGE_CREATE","app",False,"generic")]:
        assert qq(chat, name, mid, "owner", command_text, app=app, official=official).status == "skipped"
        assert not settings.state()["owner_bound"]
    with sessions.begin() as db:
        db.get_one(Pairing, "fish").expires_at = now()-timedelta(seconds=1)
    qq(chat, "C2C_MESSAGE_CREATE", "expired", "owner", command_text)
    assert not settings.state()["owner_bound"]
    fresh = bind(settings, chat)
    settings.update("unbind", Revision(revision=settings.state()["agent"]["revision"]))
    qq(chat, "C2C_MESSAGE_CREATE", "replay", "owner", fresh["command"])
    assert not settings.state()["owner_bound"]
    with sessions() as db:
        assert all(m == "〔主人绑定请求〕" for m in db.scalars(select(Message.text)))
    assert not ReplyService(sessions, Stub()).step()


def test_estimate_and_completion_wire_payloads_by_audience(database):
    _, sessions = database
    settings, chat = AgentSettings(sessions, "app"), ChatService(sessions)
    edit(settings, self_name="线下角色", persona="公开性格 {{selfName}} {{ownerName}}", private_enabled=True, private_name="专属称呼样例",
         private_persona="私有规则样例 {{ownerName}}")
    bind(settings, chat)
    requests = []
    def transport(request):
        body = json.loads(request.content)
        requests.append((request.url.path,body["messages"]))
        if "estimate" in request.url.path:
            return httpx.Response(200,json={"data":{"total_tokens":600}})
        sse = 'data: {"model":"kimi-k3","choices":[{"delta":{"content":"收到"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n'
        return httpx.Response(200,text=sse)
    model = Kimi("https://fixture.invalid/v1","","kimi-k3",httpx.MockTransport(transport))
    client = platform([])
    try:
        worker = ReplyService(sessions,model,client)
        for i,(kind,sender,owner) in enumerate([("C2C_MESSAGE_CREATE","owner",True),("C2C_MESSAGE_CREATE","other",False),
                                               ("GROUP_AT_MESSAGE_CREATE","owner",False),("C2C_MESSAGE_CREATE","owner",False)]):
            r = qq(chat,kind,"long"+str(i),sender,"测"*(2300 if kind.startswith("GROUP") else 1200),official=i!=3)
            with sessions.begin() as db:
                db.add(ContextRecord(room_id=r.conversation_id,kind="memory",key=f"not-granted-{i}",owner=sender,
                                     revision=1,active=True,text="禁止召回样例",source_seq=1))
            requests.clear()
            assert worker.step() and worker.step()
            result = chat.run(r.run_id)
            assert result.status == "qq_accepted"
            assert result.identity["owner_match"] == owner and result.identity["model_result"] == "completed"
            assert {path for path,_ in requests} == {"/v1/tokenizers/estimate-token-count","/v1/chat/completions"}
            assert chat.messages(r.conversation_id, 0, 100)[-1].display_name == "线下角色"
            assert [a["persona_sha256"] for a in result.identity["requests"]] == [
                sha256(messages[0]["content"].encode()).hexdigest() for _, messages in requests]
            for _,messages in requests:
                wire = json.dumps(messages,ensure_ascii=False)
                assert "公开性格" in messages[0]["content"] and "禁止召回样例" not in wire
                assert ("私有规则样例" in wire) == owner and ("专属称呼样例" in wire) == owner
            assert "私有规则样例" not in result.model_dump_json()
    finally:
        model.close()
        client.close()


def test_revocation_blocks_queued_delivery_and_private_history(database):
    _, sessions = database
    chat, settings = ChatService(sessions), AgentSettings(sessions,"app")
    bind(settings, chat)
    edit(settings,private_enabled=True,private_persona="PRIVATE-RULE")
    qq_api = platform([])
    try:
        stub = Stub()
        worker = ReplyService(sessions,stub,qq_api)
        first = qq(chat,"C2C_MESSAGE_CREATE","secret","owner","旧绑定私聊原文")
        assert worker.step() and worker.step()
        with sessions.begin() as db:
            db.add(ContextRecord(room_id=first.conversation_id, kind="task_state", key="prior-turn", revision=1,
                                 active=True, text="旧私聊任务样例", source_seq=db.get_one(Message,first.message_id).seq))
        second = qq(chat,"C2C_MESSAGE_CREATE","pending","owner","第二条私聊原文")
        assert worker.step()
        third = qq(chat,"C2C_MESSAGE_CREATE","waiting","owner","第三条私聊原文")
        settings.update("unbind",Revision(revision=settings.state()["agent"]["revision"]))
        assert worker.step() and chat.run(second.run_id).status == "failed"
        assert worker.step() and chat.run(third.run_id).error == "binding_changed"
        assert len(stub.inputs) == 2
        new = qq(chat,"C2C_MESSAGE_CREATE","follow","owner","引用问题",quoted="secret-ref")
        assert worker.step() and worker.step()
        last = json.dumps(stub.inputs[-1],ensure_ascii=False)
        assert all(v not in last for v in ("旧绑定私聊原文","第二条私聊原文","旧私聊任务样例","PRIVATE-RULE"))
        assert new.conversation_id == first.conversation_id
    finally:
        qq_api.close()


def test_permissions_versions_conflicts_and_restart(database):
    base, sessions = database
    settings = replace(base,settings_token="s"*32)
    editor = {"Authorization":"Bearer "+settings.settings_token}
    monitor = {"Authorization":"Bearer "+settings.admin_token}
    with TestClient(create_app(settings,start_worker=False)) as api:
        assert api.get("/settings").status_code == 200
        assert api.post("/v1/admin/session",headers=monitor,json={"remember":True}).status_code == 204
        assert api.get("/v1/settings").status_code == api.get("/v1/settings",headers=monitor).status_code == 401
        assert api.put("/v1/settings/home",headers=monitor,json={"revision":1,"name":"x","enabled":True}).status_code == 401
        state = api.get("/v1/settings",headers=editor).json()
        role = state["roles"][0]
        url = "/v1/settings/roles/"+role["id"]
        req = {"revision":role["revision"],"content":role["content"]|{"persona":"编辑一","enabled":False}}
        assert api.put(url,headers=editor,json=req).status_code == 200
        assert api.put(url,headers=editor,json=req).status_code == 409
        old = api.get(url+"/versions/1",headers=editor).json()["content"]
        assert old == role["content"]
        assert api.put("/v1/settings/home",headers=editor,json={"revision":1,"name":"测试陪伴空间","enabled":True}).status_code == 200
        assert api.put("/v1/settings/agent",headers=editor,json={"revision":1,"name":"冲突","role_id":role["id"],"enabled":True}).status_code == 409
    with TestClient(create_app(settings,start_worker=False)) as api:
        state2 = api.get("/v1/settings",headers=editor).json()
        assert state2["home"]["session_id"] == state["home"]["session_id"] and state2["home"]["enabled"]
        assert state2["home"]["name"] == "测试陪伴空间" and state2["roles"][0]["revision"] == 2
    r = ChatService(sessions).receive(event())
    stub = Stub()
    assert ReplyService(sessions,stub).step()
    assert not stub.inputs and ChatService(sessions).run(r.run_id).identity["model_result"] == "denied:agent_or_role_inactive"


def test_concurrent_edit_cannot_change_live_request(database):
    _, sessions = database
    settings, chat = AgentSettings(sessions,"app"), ChatService(sessions)
    begun,release,editing = Event(),Event(),Event()
    class Slow(Stub):
        def complete(self,messages):
            begun.set()
            assert release.wait(5)
            return super().complete(messages)
    stub = Slow()
    r = chat.receive(event())
    def disable():
        editing.set()
        return edit(settings,enabled=False)
    with ThreadPoolExecutor(max_workers=2) as pool:
        task = pool.submit(ReplyService(sessions,stub).step)
        assert begun.wait(4)
        change = pool.submit(disable)
        assert editing.wait(3) and not change.done()
        release.set()
        assert task.result() and change.result()["revision"] == 2
    assert ReplyService(sessions,stub).step() and chat.run(r.run_id).status == "failed"


def test_schema_rollback_keeps_new_messages_and_role_history(database):
    _, sessions = database
    settings, chat = AgentSettings(sessions,"app"), ChatService(sessions)
    edit(settings,persona="保留编辑")
    run = chat.receive(event("post-upgrade"))
    cfg = Config(str(ROOT/"alembic.ini"))
    with sessions.begin() as db:
        cfg.attributes["connection"] = db.connection()
        command.downgrade(cfg,"0003_monitor_sessions")
        assert db.get_one(Message,run.message_id).external_id == "post-upgrade"
        command.upgrade(cfg,"head")
    assert chat.run(run.run_id).identity["role_version"] == 2
    assert settings.state()["roles"][0]["content"]["persona"] == "保留编辑"
