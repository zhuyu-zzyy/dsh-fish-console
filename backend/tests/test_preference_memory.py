"""Exercise the official event boundary and inspect real outbound HTTP payloads with a local transport."""

from dataclasses import replace
from datetime import timedelta
import json
import httpx
import pytest
from fastapi.testclient import TestClient
from app.api.qq_events import message
from app.bootstrap import create_app
from app.schemas.memory import Consent, CreatePreference, EditPreference, Permissions
from app.service.agent_settings import AgentSettings
from app.service.chat import ChatService
from app.service.preference_memory import MemoryEngine, MemoryProblem
from app.service.replies import ReplyService
from app.stores.kimi import Kimi
from app.utils.clock import now
from test_identity import bind
from test_qq import frame, platform


def receive(chat, name, mid, text, sender="owner", timestamp=None, **options):
    d = frame(name, mid, mid + "-ref", sender=sender, content=text, **options)["d"]
    d["timestamp"] = (timestamp or now()).isoformat()
    event = message(name, d, "app", None)
    with chat.sessions.begin() as db:
        return chat.receive_qq(db, event)


def setup(sessions, **scopes):
    chat = ChatService(sessions, "app")
    bind(AgentSettings(sessions, "app"), chat)
    engine = MemoryEngine(sessions, "app")
    grant(engine, **scopes)
    return engine, chat


def grant(engine, **scopes):
    s = engine.state()
    engine.consent(
        Consent(room_id=s["room_id"], revision=s["revision"], permissions=Permissions(**scopes))
    )
    return engine.state()


def synthetic(engine, value="虚构甜豆卷"):
    return engine.add(CreatePreference(grant=engine.state()["grant"], kind="food", value=value))


def test_eligibility_evidence_candidates_deletion(database):
    _, sessions = database
    m, chat = setup(sessions, extract=True, store=True, automatic=True)
    direct = "C2C_MESSAGE_CREATE"
    receive(chat, direct, "future-only", "我喜欢吃不应保存", timestamp=now() - timedelta(days=1))
    receive(chat, direct, "foreign", "我喜欢吃访客样例", sender="other")
    receive(chat, "GROUP_AT_MESSAGE_CREATE", "group", "我喜欢吃群聊样例")
    receive(chat, direct, "quote", "我喜欢吃引用样例", quoted="a")
    receive(chat, direct, "negated", "我喜欢吃豆子，但不要记")
    receive(chat, direct, "a", "我喜欢吃虚构豆饼")
    receive(chat, direct, "b", "我可能喜欢折纸")
    receive(chat, direct, "c", "我喜欢吃虚构豆饼")
    assert sorted(p["state"] for p in m.state()["records"]) == ["automatic", "candidate"]
    auto = next(p for p in m.state()["records"] if p["state"] == "automatic")
    assert m.detail(auto["id"])["source"]["message_id"] == "a"
    candidate = next(p for p in m.state()["records"] if p["state"] == "candidate")
    assert m.detail(candidate["id"])["source"]["type"] == "inferred_candidate"
    confirmed = m.change(candidate["id"], EditPreference(version=1, action="confirm"))
    assert confirmed["state"] == "confirmed"
    with pytest.raises(MemoryProblem):
        m.change(candidate["id"], EditPreference(version=1, action="edit", value="旧版本"))
    altered = m.change(candidate["id"], EditPreference(version=2, action="edit", value="虚构剪纸"))
    assert altered["version"] == 3
    m.change(auto["id"], EditPreference(version=1, action="delete"))
    receive(chat, direct, "d", "我喜欢吃虚构豆饼")
    assert len(m.state()["records"]) == 2 and m.detail(auto["id"])["state"] == "deleted"


def test_egress_wire_estimate_generation_and_revocation(database):
    _, sessions = database
    m, chat = setup(sessions, store=True, recall=True, tokens=384)
    synthetic(m)
    records = []

    def transport(req):
        messages = json.loads(req.content)["messages"]
        records.append((req.url.path, messages))
        if "estimate" in req.url.path:
            return httpx.Response(200, json={"data": {"total_tokens": 500}})
        body = 'data: {"model":"kimi-k3","choices":[{"delta":{"content":"合成答复"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n'
        return httpx.Response(200, text=body)

    qq = platform([])
    model = Kimi("https://fixture.invalid/v1", "", "kimi-k3", httpx.MockTransport(transport))
    worker = ReplyService(sessions, model, qq)
    try:
        for i, (kind, sender, allowed) in enumerate(
            [
                ("C2C_MESSAGE_CREATE", "owner", True),
                ("C2C_MESSAGE_CREATE", "other", False),
                ("GROUP_AT_MESSAGE_CREATE", "owner", False),
                ("C2C_MESSAGE_CREATE", "owner", False),
            ]
        ):
            if i == 3:
                grant(m)
            run = receive(
                chat,
                kind,
                "wire" + str(i),
                "我有什么饮食偏好" + "测" * (2200 if i == 2 else 1100),
                sender,
            )
            records.clear()
            assert worker.step() and worker.step() and chat.run(run.run_id).status == "qq_accepted"
            assert any("estimate" in path for path, _ in records)
            answer = next(messages for path, messages in records if "completions" in path)
            assert ("虚构甜豆卷" in json.dumps(answer, ensure_ascii=False)) == allowed
            for path, msgs in records:
                for line in msgs:
                    if "虚构甜豆卷" in line["content"]:
                        assert (
                            allowed
                            and line["role"] == "user"
                            and json.loads(line["content"])["source"] == "memory"
                        )
            if allowed:
                assert any(
                    "estimate" in path and "虚构甜豆卷" in json.dumps(msgs, ensure_ascii=False)
                    for path, msgs in records
                )
    finally:
        qq.close()
        model.close()


def test_scope_budget_and_independent_permissions(database):
    _, sessions = database
    m, chat = setup(sessions, extract=True)
    receive(chat, "C2C_MESSAGE_CREATE", "no-store", "我习惯早睡")
    assert not m.state()["records"]
    grant(m, store=True, recall=True, tokens=1)
    synthetic(m)
    from test_service import Stub

    stub = Stub()
    api = platform([])
    try:
        worker = ReplyService(sessions, stub, api)
        while worker.step():
            pass
        receive(chat, "C2C_MESSAGE_CREATE", "budget", "饮食偏好是什么")
        worker.step()
        assert "虚构甜豆卷" not in str(stub.inputs[-1])
        live = m.state()
        with pytest.raises(MemoryProblem):
            m.consent(
                Consent(room_id=live["room_id"] + 100, revision=0, permissions=Permissions(recall=True))
            )
        grant(m)
        grant(m, store=True, recall=True, tokens=400)
        assert m.state()["grant"] != live["grant"]
        with pytest.raises(MemoryProblem):
            m.add(CreatePreference(grant=live["grant"], kind="hobby", value="旧写入"))
    finally:
        api.close()


def test_memory_management_is_not_read_monitor(database):
    base, sessions = database
    cfg = replace(base, settings_token="s" * 32)
    with TestClient(create_app(cfg, start_worker=False)) as api:
        for path in ("/v1/settings/memory", "/v1/settings/memory/backups"):
            assert (
                api.get(path, headers={"Authorization": "Bearer " + cfg.admin_token}).status_code == 401
            )
            res = api.get(path, headers={"Authorization": "Bearer " + cfg.settings_token})
            assert res.status_code == 200 and res.headers["cache-control"] == "no-store"
        assert api.get("/assets/memory-settings.js").status_code == 200
