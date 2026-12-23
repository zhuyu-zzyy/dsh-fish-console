"""Privacy and lifecycle contracts for the local Live2D device."""

from dataclasses import replace
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import update
from alembic.config import Config
from alembic import command
from app.bootstrap import create_app
from app.core.config import ROOT
from app.models.runtime import RuntimeEvent
from app.models.chat import RunEvent
from app.schemas.desktop import PetEdit, PetOptions
from app.schemas.identity import HomeEdit, Revision
from app.schemas.runtime import TaskRequest
from app.service.agent_settings import AgentSettings
from app.service.chat import ChatService
from app.service.desktop import Desktop, DesktopConflict
from app.service.replies import ReplyService
from app.stores.pet_window import PetWindow, device_key
from app.utils.clock import now
from test_identity import bind, qq
from test_qq import platform
from test_runtime import Sequence, answer, addition


def setup(database, tmp_path):
    settings, db = database
    app = AgentSettings(db, "app")
    chat = ChatService(db)
    bind(app, chat)
    desk = Desktop(db, "app", PetWindow(tmp_path))
    return app, chat, desk


def select_room(desktop, **fields):
    config = desktop.state()
    desktop.save(
        PetEdit(
            revision=config["revision"],
            options=PetOptions(**(config["options"] | fields)),
        )
    )


def deliver(chat, name, mid, who):
    run = qq(chat, name, mid, who, "fixture: not for desktop")
    api = platform([])
    try:
        worker = ReplyService(
            chat.sessions, Sequence(answer(addition()), answer()), api
        )
        assert worker.step() and worker.step()
    finally:
        api.close()
    return run.run_id


def test_live_selected_after_acceptance_no_replay_or_duplicate(database, tmp_path):
    _, chat, desk = setup(database, tmp_path)
    select_room(desk, source="owner_qq", voice=True)
    feed = desk.live()
    assert feed.collect()[0]["kind"] == "bind"
    deliver(chat, "C2C_MESSAGE_CREATE", "owner-test", "owner")
    packets = feed.collect()
    assert {p["state"] for p in packets} >= {
        "started",
        "model",
        "tool",
        "tool_done",
        "generated",
        "completed",
    }
    assert [p.get("text") for p in packets if "text" in p] == ["最终回复"]
    assert packets[-1]["state"] == "completed" and feed.collect() == []
    reconnect = desk.live()
    assert len(reconnect.collect()) == 1 and reconnect.collect() == []


@pytest.mark.parametrize("allow", [False, True])
def test_other_private_and_group_get_only_whitelisted_status(database, tmp_path, allow):
    _, chat, desk = setup(database, tmp_path)
    select_room(desk, source="owner_qq", other_status=allow)
    feed = desk.live()
    feed.collect()
    for event, who in [
        ("GROUP_AT_MESSAGE_CREATE", "owner"),
        ("C2C_MESSAGE_CREATE", "visitor"),
    ]:
        deliver(chat, event, event, who)
        packets = feed.collect()
        assert bool(packets) == allow
        assert all(
            set(p) == {"kind", "state", "selected", "id", "run", "at"}
            and not p["selected"]
            for p in packets
        )


def test_unbind_and_stale_events_never_speak(database, tmp_path):
    app, chat, desk = setup(database, tmp_path)
    select_room(desk, source="owner_qq")
    feed = desk.live()
    feed.collect()
    rid = deliver(chat, "C2C_MESSAGE_CREATE", "old", "owner")
    with chat.sessions.begin() as db:
        for model in [RunEvent, RuntimeEvent]:
            db.execute(
                update(model)
                .where(model.run_id == rid)
                .values(at=now() - timedelta(minutes=1))
            )
    assert feed.collect() == []
    app.update("unbind", Revision(revision=app.state()["agent"]["revision"]))
    assert desk.state()["selected_room"] is None
    assert [p["kind"] for p in feed.collect()] == ["bind"]
    assert desk.state()["owner_room"] is None


def test_new_owner_requires_explicit_selection_again(database, tmp_path):
    app, chat, desk = setup(database, tmp_path)
    select_room(desk, source="owner_qq")
    app.update("unbind", Revision(revision=app.state()["agent"]["revision"]))
    ticket = app.pairing(Revision(revision=app.state()["agent"]["revision"]))
    qq(chat, "C2C_MESSAGE_CREATE", "new-proof", "new-owner", ticket["command"])
    assert desk.state()["owner_room"] and desk.state()["selected_room"] is None
    with pytest.raises(DesktopConflict):
        select_room(desk, scale=51)
    select_room(desk, source="home")
    select_room(desk, source="owner_qq")
    assert desk.state()["selected_room"] == desk.state()["owner_room"]


def test_fixed_home_replies_can_drive_desktop_without_qq_body(database, tmp_path):
    app, chat, desk = setup(database, tmp_path)
    app.update("home", HomeEdit(revision=app.state()["agent"]["revision"],name="Fixture home",enabled=True))
    feed = desk.live()
    feed.collect()
    chat.submit_task(TaskRequest(request_id="home-desktop",instruction="fixture"))
    worker = ReplyService(chat.sessions, Sequence(answer()))
    assert worker.step() and worker.step()
    assert [p["text"] for p in feed.collect() if "text" in p] == ["最终回复"]
    deliver(chat, "C2C_MESSAGE_CREATE", "other-source", "owner")
    assert feed.collect() == []


def test_appearance_is_restricted_and_settings_persist(database, tmp_path):
    settings, _ = database
    settings = replace(settings, settings_token="s" * 32, pet_directory=tmp_path)
    key = device_key(tmp_path, create=True)

    def auth(value):
        return {"Authorization": "Bearer " + value}

    admin, device = auth(settings.settings_token), auth(key)
    with TestClient(create_app(settings, start_worker=False)) as api:
        path = "/v1/settings/desktop"
        assert api.get(path, headers=auth(settings.admin_token)).status_code == 401
        assert api.post(path + "/window/open", headers=device).status_code == 401
        assert api.get("/v1/desktop/live", headers=admin).status_code == 401
        assert (
            api.put(
                "/v1/desktop/appearance",
                headers=device,
                json={"revision": 1, "appearance": {"source": "owner_qq"}},
            ).status_code
            == 422
        )
        assert (
            api.put(
                path,
                headers=admin,
                json={"revision": 1, "options": {"source": "owner_qq"}},
            ).status_code
            == 409
        )
        assert (
            api.post(
                path + "/import",
                headers=admin,
                json={"revision": 1, "auto_open": True, "swing": 15, "eat_rice": 20},
            ).status_code
            == 200
        )
        assert (
            api.post(
                path + "/import",
                headers=admin,
                json={"revision": 2, "auto_open": True, "swing": 15, "eat_rice": 20},
            ).status_code
            == 409
        )
        assert (
            api.put(
                path, headers=admin, json={"revision": 1, "options": {}}
            ).status_code
            == 409
        )
    with TestClient(create_app(settings, start_worker=False)) as api:
        state = api.get(path, headers=admin).json()
        assert (
            set(state["options"]).isdisjoint({"swing", "eat_rice", "rotation"})
            and state["options"]["auto_open"]
            and not state["window"]["opened"]
        )


def test_migration_parks_preferences_and_preserves_revision(database, tmp_path):
    _, _, desk = setup(database, tmp_path)
    select_room(desk, scene="sleep", scale=64)
    expected = desk.state()
    engine = database[1].kw["bind"]
    cfg = Config(str(ROOT / "alembic.ini"))
    with engine.begin() as conn:
        cfg.attributes["connection"] = conn
        command.downgrade(cfg, "0006_external_delegations")
        command.upgrade(cfg, "head")
    assert desk.state() == expected
