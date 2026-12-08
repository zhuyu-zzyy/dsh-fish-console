from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from threading import Event

from fastapi.testclient import TestClient
from sqlalchemy import func, select

from app.bootstrap import create_app
from app.crud import jobs
from app.models.chat import ContextRecord, Message, ReplyRun
from app.schemas.chat import InboundMessage
from app.service.chat import ChatService
from app.service.replies import ReplyService
from app.stores.kimi import Completion, ModelFailure
from app.utils.clock import now


class Stub:
    def __init__(self):
        self.inputs = []
        self.error = None

    def estimate(self, messages):
        return None

    def complete(self, messages):
        self.inputs.append(messages)
        if self.error:
            raise self.error
        return Completion("测试回话", "fixture", "test-completion", {"total_tokens": 8}, 7, 9)

    def close(self):
        pass


def event(mid="m1", **values):
    body = dict(bot_id="fish", kind="direct", conversation_key="room", message_id=mid, sender_id="a",
                display_name="甲", text="你好")
    return InboundMessage(**(body | values))


def test_http_access_idempotency_and_resume(database):
    settings, db = database
    stub = Stub()
    api = create_app(settings, model=stub, start_worker=False)
    route = "/v1/simulator/messages"
    ingress = {"Authorization": "Bearer " + settings.ingest_token}
    admin = {"Authorization": "Bearer " + settings.admin_token}
    with TestClient(api) as client:
        assert client.get("/admin").status_code == 200
        assert client.get("/v1/admin/conversations", headers=ingress).status_code == 401
        body = event().model_dump(mode="json")
        assert client.post(route, headers=admin, json=body).status_code == 401
        first = client.post(route, headers=ingress, json=body)
        assert first.status_code == 202
        receipt = first.json()
        duplicate = client.post(route, headers=ingress, json=body).json()
        assert duplicate["duplicate"] and duplicate["run_id"] == receipt["run_id"]
        assert client.post(route, headers=ingress, json=body | {"text": "已改写"}).status_code == 409
        assert client.post(route, headers=ingress, json=body | {"message_id": "second", "sender_id": "b"}).status_code == 409
        assert ReplyService(db, stub).step()
        # Start a new service object between committing the outbox and consuming it.
        assert ReplyService(db, stub).step()
        assert not ReplyService(db, stub).step()
        run = client.get("/v1/admin/runs/" + str(receipt["run_id"]), headers=admin).json()
        assert [e["status"] for e in run["transitions"]] == ["queued", "generating", "pending_delivery", "simulated_delivered"]
        assert len(stub.inputs) == 1
    with TestClient(create_app(settings, model=Stub(), start_worker=False)) as client:
        msgs = client.get(f"/v1/admin/conversations/{receipt['conversation_id']}/messages?after=1", headers=admin).json()
        assert len(msgs) == 1 and msgs[0]["reply_to"] == "m1"
        assert client.get("/v1/admin/runs/99999", headers=admin).status_code == 404


def test_concurrent_ingest_room_order_expired_lease(database):
    _, db = database
    chat = ChatService(db)
    with ThreadPoolExecutor(max_workers=6) as pool:
        receipts = list(pool.map(lambda _: chat.receive(event()), range(12)))
    assert len({r.run_id for r in receipts}) == 1 and sum(not r.duplicate for r in receipts) == 1
    first = receipts[0]
    second = chat.receive(event("m2"))
    other = chat.receive(event("m3", conversation_key="other"))
    with db.begin() as tx:
        work = jobs.next_job(tx)
        old_lease = jobs.claim(tx, work)
        assert work.id == first.run_id
    with db.begin() as tx:
        # Another room can progress; the second turn in the leased room waits.
        assert jobs.next_job(tx).id == other.run_id
        tx.get_one(ReplyRun, first.run_id).available_at = now() - timedelta(seconds=1)
    stub = Stub()
    worker = ReplyService(db, stub)
    while worker.step():
        pass
    with db.begin() as tx:
        assert jobs.owned(tx, first.run_id, old_lease) is None
        assert tx.scalar(select(func.count()).select_from(Message).filter_by(role="assistant")) == 3
    assert chat.run(first.run_id).attempts == 2
    assert chat.run(second.run_id).status == "simulated_delivered"


def test_failure_retry_no_partial_output(database):
    _, db = database
    chat, stub = ChatService(db), Stub()
    receipt = chat.receive(event())
    stub.error = ModelFailure("gateway_interrupted", True)
    runner = ReplyService(db, stub)
    for _ in range(jobs.MAX_ATTEMPTS):
        assert runner.step()
        with db.begin() as tx:
            tx.get_one(ReplyRun, receipt.run_id).available_at = now() - timedelta(seconds=1)
    result = chat.run(receipt.run_id)
    assert result.error == "gateway_interrupted" and result.status == "failed"
    assert not runner.step() and len(chat.messages(receipt.conversation_id, 0, 100)) == 1


def test_group_quote_outside_recent_window_and_private_sources(database):
    _, db = database
    chat, stub = ChatService(db), Stub()
    private = chat.receive(event(text="私聊口令"))
    worker = ReplyService(db, stub)
    assert worker.step() and worker.step()
    first = chat.receive(event("g0", kind="group", text="重要原话"))
    for n in range(70):
        chat.receive(event("noise"+str(n), kind="group", text="路过"))
    with db.begin() as tx:
        tx.add(ContextRecord(room_id=first.conversation_id, kind="memory", key="bad", owner="a",
                             revision=1, active=True, text="私有画像", source_seq=1))
    quoted = chat.receive(event("ask", kind="group", sender_id="b", display_name="乙",
                                reply_to="g0", mentions=["fish"], text="她说过什么"))
    assert worker.step() and worker.step()
    contents = [m["content"] for m in stub.inputs[-1]]
    assert any("重要原话" in m for m in contents)
    assert all("私聊口令" not in m and "私有画像" not in m for m in contents)
    detail = chat.run(quoted.run_id)
    assert f"message:{first.message_id}" in detail.context_trace["included"]
    assert f"message:{private.message_id}" not in detail.context_trace["included"]
    assert chat.run(first.run_id).status == "skipped"


def test_two_workers_same_turn_only_one_generation(database):
    _, db = database
    chat = ChatService(db)
    r = chat.receive(event())
    started, release = Event(), Event()

    class Slow(Stub):
        def complete(self, messages):
            started.set()
            assert release.wait(5)
            return super().complete(messages)

    stub = Slow()
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(ReplyService(db, stub).step)
        try:
            assert started.wait(5)
            assert not ReplyService(db, stub).step()
        finally:
            release.set()
        assert first.result()
    assert ReplyService(db, stub).step()
    assert len(stub.inputs) == 1 and chat.run(r.run_id).status == "simulated_delivered"
