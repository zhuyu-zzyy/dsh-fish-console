"""The local read monitor exposes authorized metadata; private content requires a separate credential."""
from dataclasses import replace
from fastapi.testclient import TestClient

from app.api.qq_events import message
from app.bootstrap import create_app
from app.models.memory import MemoryEvidence
from app.service.replies import ReplyService
from test_companion_scheduler import fixture, generated, opts, schedule
from test_preference_memory import receive, setup, synthetic
from test_qq import Model, frame, platform


def test_proactive_receipt_and_internal_input_have_separate_audiences(database):
    settings, sessions = database
    settings = replace(settings, settings_token="s" * 32)
    scheduler, sent = fixture(sessions)
    try:
        opts(scheduler)
        queued = schedule(scheduler)
        generated(scheduler, queued["id"])
        scheduler.tick()
        assert len(sent) == 1
        task = scheduler.state()["tasks"][0]
        rid, qq_room = task["run_id"], queued["room_id"]
        run_url = f"/v1/admin/runs/{rid}"
        qq_url = f"/v1/admin/conversations/{qq_room}/messages"
        home = scheduler.chat.run(rid).conversation_id
        home_url = f"/v1/admin/conversations/{home}/messages"
        read = {"Authorization": "Bearer " + settings.admin_token}
        unlock = {"X-Fish-Settings-Token": settings.settings_token}
        with TestClient(create_app(settings, start_worker=False)) as client:
            assert client.get(qq_url, headers=unlock).status_code == 401
            assert client.post("/v1/admin/session", json={"remember": True}, headers=read).status_code == 204
            assert client.get(qq_url, headers={"X-Fish-Settings-Token": settings.admin_token}).status_code == 403
            private_rooms = client.get("/v1/admin/conversations", headers=unlock).json()
            masked_rooms = client.get("/v1/admin/conversations").json()
            assert next(r for r in private_rooms if r["id"] == qq_room)["conversation_key"] == "owner"
            assert next(r for r in masked_rooms if r["id"] == qq_room)["conversation_key"] != "owner"
            masked = client.get(qq_url)
            assert masked.headers["cache-control"] == "no-store"
            matches = [r for r in masked.json() if r["external_id"] == task["receipt"]["outbound_id"]]
            assert len(matches) == 1
            message = matches[0]
            assert message["run_id"] == rid and message["status"] == "qq_accepted" and message["content_hidden"]
            assert message["text"] == message["sender_id"] == "" and message["quoted_text"] is None
            detail = client.get(run_url).json()
            assert detail["status"] == "local_completed" and detail["conversation_id"] == home
            receipt = detail["delivery"]
            assert receipt["mode"] == "proactive" and receipt["result"] == "accepted" and receipt["body"] is None
            assert receipt["trace_id"] == "fixture-trace" and receipt["http_status"] == 200
            assert receipt["conversation_id"] == qq_room and receipt["outbound_id"] == message["external_id"]
            assert all(m["text"] == "" and m["content_hidden"] for m in client.get(home_url).json())
            revealed = client.get(qq_url, headers=unlock).json()[-1]
            assert revealed["id"] == message["id"] and not revealed["content_hidden"] and revealed["text"]
            assert client.get(run_url, headers=unlock).json()["delivery"]["body"] == revealed["text"]
            assert any(r["text"] for r in client.get(home_url, headers=unlock).json())
            assert all(r["text"] == "" for r in client.get(qq_url).json())
            assert client.get("/v1/settings/memory").status_code == 401
            assert client.get("/v1/settings/perception").status_code == 401
    finally:
        scheduler.qq.close()


def test_quote_excerpt_obeys_original_memory_protection_on_an_open_timeline(database):
    _, sessions = database
    memory, chat = setup(sessions, store=True)
    pref = synthetic(memory)
    kind = "GROUP_AT_MESSAGE_CREATE"
    original = receive(chat, kind, "source", "合成证据正文")
    followup = frame(kind, "citing", "citing-ref", quoted="source-ref", content="合成后续提问")["d"]
    followup["msg_elements"] = [{"msg_idx": "source-ref", "content": "合成证据正文"}]
    with sessions.begin() as db:
        db.add(MemoryEvidence(run_id=original.run_id, preference_id=pref["id"]))
        chat.receive_qq(db, message(kind, followup, "app", None))
    rows = chat.messages(original.conversation_id, 0, 10, private_content=False)
    assert rows[0].content_hidden and not rows[0].text
    assert rows[1].text and rows[1].reply_to == "source" and rows[1].quoted_text is None
    full = chat.messages(original.conversation_id, 0, 10, private_content=True)
    assert full[1].quoted_text == full[0].text == "合成证据正文"


def test_group_quote_is_visible_and_private_qq_quote_text_requires_opt_in(database):
    settings, sessions = database
    settings = replace(settings, settings_token="s" * 32)
    scheduler, _ = fixture(sessions)
    qq = platform([])
    try:
        worker = ReplyService(sessions, Model(), qq)
        for kind, private in (("GROUP_AT_MESSAGE_CREATE", False), ("C2C_MESSAGE_CREATE", True)):
            initial = receive(scheduler.chat, kind, kind + "1", "首条合成验收消息")
            assert worker.step() and worker.step()
            reply = scheduler.chat.run(initial.run_id).delivery
            followup = receive(scheduler.chat, kind, kind + "2", "跟进合成问题", quoted=reply["reference"])
            assert worker.step() and worker.step()
            url = f"/v1/admin/conversations/{followup.conversation_id}/messages"
            read = {"Authorization": "Bearer " + settings.admin_token}
            with TestClient(create_app(settings, start_worker=False)) as client:
                rows = client.get(url, headers=read).json()
                user = next(r for r in rows if r["id"] == followup.message_id)
                assert user["reply_to"] == reply["outbound_id"] and user["quoted_ref"] == reply["reference"]
                assert user["content_hidden"] is private
                assert user["text"] == ("" if private else "跟进合成问题")
                assert (reply["body"] in str(rows)) is (not private)
                protected = client.get(f"/v1/admin/runs/{followup.run_id}", headers=read).json()
                assert (protected["delivery"]["body"] is None) is private
                raw = client.get(url, headers={**read, "X-Fish-Settings-Token": settings.settings_token}).json()
                assert next(r for r in raw if r["id"] == followup.message_id)["text"] == "跟进合成问题"
    finally:
        qq.close()
        scheduler.qq.close()
