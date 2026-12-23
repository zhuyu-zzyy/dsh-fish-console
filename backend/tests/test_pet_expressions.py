from dataclasses import replace
from datetime import timedelta

import pytest
from app.bootstrap import create_app
from app.crud import desktop
from app.schemas.emotion_console import DebugEdit, EngineEdit, ScopeEdit
from app.schemas.emotion_dialogue import LabMessage
from app.schemas.pet_expression import FollowSelection, PreviewAction
from app.schemas.runtime import TaskRequest
from app.service.chat import ChatService
from app.service.dialogue_lab import DialogueLab
from app.service.emotion_console import EmotionConsole
from app.service.emotions import EmotionConflict, EmotionService
from app.service.pet_expression import PetExpressions
from app.utils.clock import now
from fastapi.testclient import TestClient
from test_desktop import deliver, select_room, setup
from test_emotion_dialogue import SemanticModel, consent, worker
from test_emotions_postgres import counts, home, reaction
from test_runtime import answer


def collect(studio, sessions, feed, bind=False, packets=()):
    with sessions() as db:
        return feed.collect(db, desktop.context(db, ""), list(packets), bind)


def test_feeds_have_explicit_scope_and_no_private_status(database, tmp_path):
    _, chat, desk = setup(database, tmp_path)
    home(chat.sessions)
    studio = PetExpressions(chat.sessions)
    desk.expressions = studio
    grant = studio.status()["scope"]
    with pytest.raises(PermissionError):
        studio.follow(FollowSelection(enabled=True, scope="foreign"))
    studio.follow(FollowSelection(enabled=True, scope=grant))
    select_room(desk, other_status=True)
    feed = desk.live()
    feed.collect()
    for event, who in (
        ("C2C_MESSAGE_CREATE", "owner"),
        ("C2C_MESSAGE_CREATE", "guest"),
        ("GROUP_AT_MESSAGE_CREATE", "owner"),
    ):
        deliver(chat, event, event + who, who)
        assert feed.collect() == []
    select_room(desk, source="owner_qq")
    changed = feed.collect()
    assert all(p.get("value") is None for p in changed)
    assert not studio.status()["following"]
    with pytest.raises(PermissionError):
        studio.apply("a", PreviewAction(action="reset"))


def test_synthetic_events_project_without_writes_and_end_on_stop(database):
    _, sessions = database
    home(sessions)
    studio = PetExpressions(sessions)
    lease = studio.apply("admin", PreviewAction(action="reset"))["lease"]
    f = studio.connection()
    assert not any(v.get("pulse") for v in collect(studio, sessions, f, True))
    shy = studio.apply(
        "admin", PreviewAction(action="event", event="praise", intensity=1, lease=lease)
    )
    assert shy["snapshot"]["reaction"] == "shy"
    assert len([v for v in collect(studio, sessions, f) if v.get("pulse")]) == 1
    assert not any(v.get("pulse") for v in collect(studio, sessions, f))
    later = studio.apply(
        "admin", PreviewAction(action="advance", minutes=10, lease=lease)
    )
    assert (
        later["snapshot"]["reaction"] == "natural"
        and later["snapshot"]["mood"] == "cheerful"
    )
    with pytest.raises(EmotionConflict):
        studio.apply("other", PreviewAction(action="stop", lease=lease))
    studio.apply("admin", PreviewAction(action="stop", lease=lease))
    assert collect(studio, sessions, f)[-1]["clearInteraction"]
    with sessions() as db:
        assert counts(db) == (0, 0, 0)


def test_only_same_run_updates_caption_and_reconnect_never_replays(database):
    _, s = database
    home(s)
    studio = PetExpressions(s)
    lease = studio.apply("a", PreviewAction(action="reset"))["lease"]
    f = studio.connection()
    collect(studio, s, f, True)
    lab = DialogueLab(s, SemanticModel(answer(), answer()), studio)
    handle = lab.start("a", "natural")["session"]
    try:
        msg = LabMessage(consent=True, text="小鱼你真棒", turn=0, pet_lease=lease)
        r = lab.say("a", handle, msg)
        assert r["costs"]["calls"] == 1
        packets = collect(studio, s, f)
        completion = next(row for row in packets if row.get("text"))
        keyed = [row for row in packets if row.get("run") == completion["run"]]
        assert [a.get("state", a["kind"]) for a in keyed] == [
            "started",
            "model",
            "expression",
            "completed",
        ]
        assert keyed[2]["value"]["reaction"] == "shy"
        rewind = collect(studio, s, studio.connection(), True)
        assert not any(p.get("text") or p.get("pulse") for p in rewind)
        run = studio.begin_dialogue("a", lease)
        studio.apply("a", PreviewAction(action="pose", lease=lease, expression="angry"))
        studio.end_dialogue("a", lease, run, r["primary"])
        cancelled = collect(studio, s, f)
        assert any(p.get("state") == "cancelled" and p["run"] == run for p in cancelled)
        assert not any(p.get("text") for p in cancelled)
        with pytest.raises(EmotionConflict):
            studio.begin_dialogue("other", lease)
    finally:
        lab.close("a", handle)
        lab.shutdown()


def test_live_reset_disable_and_regrant(database):
    _, s = database
    home(s)
    studio = PetExpressions(s)
    feed = studio.connection()
    admin = EmotionConsole(s)
    grant = studio.status()["scope"]
    EmotionService(s).record(reaction(at=now() - timedelta(seconds=1)))
    assert not any(p.get("value") for p in collect(studio, s, feed, True))
    studio.follow(FollowSelection(scope=grant, enabled=True))
    old = collect(studio, s, feed)
    assert old[-1]["source"] == "live" and old[-1]["value"]["reaction"] == "shy"
    current = admin.state("home")
    admin.change_scope(
        "home", ScopeEdit(stamp=current["stamp"], version=current["version"]), "reset"
    )
    assert collect(studio, s, feed)[-1]["value"]["reaction"] == "natural"
    rev = admin.overview()["policy_revision"]
    admin.set_enabled(EngineEdit(revision=rev, enabled=False))
    assert (
        collect(studio, s, feed)[-1]["value"] is None
        and not studio.status()["following"]
    )
    admin.set_enabled(EngineEdit(revision=rev + 1, enabled=True))
    assert not studio.status()["following"]
    with pytest.raises(PermissionError):
        studio.follow(FollowSelection(scope=grant, enabled=True))


def test_real_run_terminal_drives_only_matching_home_caption(database, tmp_path):
    _, s = database
    home(s)
    from app.service.desktop import Desktop
    from app.stores.pet_window import PetWindow

    studio = PetExpressions(s)
    desk = Desktop(s, "", PetWindow(tmp_path), studio)
    studio.follow(FollowSelection(scope=studio.status()["scope"], enabled=True))
    feed = desk.live()
    feed.collect()
    agent = worker(s, SemanticModel(answer(), answer()))
    consent(agent.runtime.emotions, "home", derive=True, expression=True)
    chat = ChatService(s)
    ids = []
    for index in range(2):
        run = chat.submit_task(
            TaskRequest(request_id=f"fish4-{index}", instruction="合成任务")
        )
        ids.append(run.run_id)
        assert agent.step() and agent.step()
    packets = feed.collect()
    pulses = [p for p in packets if p.get("pulse")]
    assert len(pulses) == 1 and pulses[0]["run"] == ids[-1]
    assert [p["run"] for p in packets if p.get("text")] == ids
    assert packets.index(pulses[0]) < max(
        i for i, p in enumerate(packets) if p.get("text")
    )
    assert not any(p.get("pulse") or p.get("text") for p in desk.live().collect())


def test_debug_override_is_scoped_and_temporary(database):
    _, s = database
    home(s)
    studio = PetExpressions(s)
    studio.follow(FollowSelection(scope=studio.status()["scope"], enabled=True))
    EmotionService(s).record(reaction(at=now()))
    admin = EmotionConsole(s)
    row = admin.state("home")
    admin.change_scope(
        "home",
        DebugEdit(
            stamp=row["stamp"], version=row["version"], expression="sleepy", minutes=1
        ),
        "override",
    )
    current = collect(studio, s, studio.connection(), True)[-1]
    assert (
        current["source"] == "debug"
        and current["value"]["reaction"] == "sleepy"
        and not current["pulse"]
    )
    row = admin.state("home")
    admin.change_scope(
        "home", ScopeEdit(stamp=row["stamp"], version=row["version"]), "cancel_override"
    )
    assert (
        collect(studio, s, studio.connection(), True)[-1]["value"]["reaction"] == "shy"
    )


def test_console_capabilities_admin_only_and_no_live_qq(database, tmp_path):
    cfg, s = database
    home(s)
    cfg = replace(cfg, settings_token="s" * 32, pet_directory=tmp_path)
    route = "/v1/settings/emotions/pet"
    with TestClient(create_app(cfg, start_worker=False, pet_studio=True)) as api:
        read = {"Authorization": "Bearer " + cfg.admin_token}
        admin = {"Authorization": "Bearer " + cfg.settings_token}
        assert api.get(route, headers=read).status_code == 401
        active = api.get(route, headers=admin)
        assert active.headers["cache-control"] == "no-store"
        assert {k: len(v["parameters"]) for k, v in active.json()["scenes"].items()} == {"main": 17, "sleep": 8}
        assert active.json()["scenes"]["sleep"]["expressions"] == ["closed"]
        assert (
            api.post(
                route + "/preview", headers=read, json={"action": "reset"}
            ).status_code
            == 401
        )
        assert (
            api.post(
                route + "/preview",
                headers=admin,
                json={"action": "pose", "expression": "unknown"},
            ).status_code
            == 422
        )
        assert (
            api.post(
                route + "/preview",
                headers=admin,
                json={"action": "event", "event": "praise", "intensity": 2},
            ).status_code
            == 422
        )
        assert api.get("/v1/desktop/live", headers=admin).status_code == 401
        assert (
            "pet_lab_available"
            not in api.get("/v1/admin/emotions", headers=read).json()
        )
    for cfg2, workers in [
        (cfg, True),
        (replace(cfg, qq_app_id="dummy", qq_app_secret="dummy"), False),
    ]:
        with pytest.raises(ValueError):
            create_app(cfg2, start_worker=workers, pet_studio=True)
    with TestClient(create_app(cfg, start_worker=False)) as api:
        assert api.get(route, headers=admin).status_code == 404
