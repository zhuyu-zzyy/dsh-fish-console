from dataclasses import replace
from datetime import timedelta
from uuid import uuid4

import pytest
from sqlalchemy import event as sql_event, select

from app.models.emotion import EmotionLog, EmotionProfile, EmotionState
from app.models.emotion_console import EmotionAudit, EmotionCheckpoint
from app.schemas.emotion import EmotionEvent, EventKind, Personality
from app.schemas.emotion_console import DebugEdit, EngineEdit, ScopeEdit, ShareEdit
from app.schemas.identity import Revision
from app.service.chat import ChatService
from app.service.emotion_console import EmotionConsole
from app.service.emotions import EmotionConflict
from app.utils.clock import now
from test_emotions_postgres import home
from test_identity import bind, qq
from test_launcher_sessions import browser, installation, launch, WRITE

ADMIN = "/v1/settings/emotions"
READ = "/v1/admin/emotions"


def guard(state):
    return {"stamp": state["stamp"], "version": state["version"]}


def observed(kind, when):
    return EmotionEvent(event_id=uuid4(), kind=kind, occurred_at=when, intensity=0.85)


def test_auth_cookie_empty_validation_and_conflict(database):
    _, sessions = database
    home(sessions)
    cfg, auth = installation(database)
    with browser(cfg) as client:
        assert client.get(ADMIN).status_code == client.get(READ).status_code == 401
        assert launch(client, auth).status_code == 204
        state = client.get(ADMIN + "/scopes/home").json()
        assert state["snapshot"] is None and state["axes"] is None and state["stored_anchor"] is None
        assert client.get(ADMIN + "/scopes/home/history").json()["curve"] == []
        profile = client.get(ADMIN + "/personality").json()
        old = {**profile, "traits": {**profile["traits"], "curiosity": 11}}
        assert client.put(ADMIN + "/personality", json=old).status_code == 403
        assert client.put(ADMIN + "/personality", json=old, headers=WRITE).json()["revision"] == 2
        assert client.put(ADMIN + "/personality", json=old, headers=WRITE).status_code == 409
        assert client.get(ADMIN + "/audit").json()[0]["action"] == "personality"
        assert (
            client.put(
                ADMIN + "/personality", json={**old, "traits": {"curiosity": 12}}, headers=WRITE
            ).status_code
            == 422
        )
        assert (
            client.put(
                ADMIN + "/personality",
                json={**old, "traits": {**old["traits"], "shyness": 101}},
                headers=WRITE,
            ).status_code
            == 422
        )
        assert (
            client.put(
                ADMIN + "/scopes/home/override",
                json={**guard(state), "expression": "angry", "minutes": 61},
                headers=WRITE,
            ).status_code
            == 422
        )
        assert (
            client.put(
                ADMIN + "/scopes/home/monitor-access", json={**guard(state), "enabled": True}, headers=WRITE
            ).status_code
            == 403
        )
        assert client.get(ADMIN + "/scopes/home/history?start=2026-01-01").status_code == 422
        assert client.get(ADMIN + "/scopes/home/history?start=2000-01-01T00:00:00Z").status_code == 422
        assert client.get(ADMIN).headers["Cache-Control"] == "no-store"


def test_selective_group_monitor_and_binding_revocation(database):
    cfg, sessions = database
    settings = home(sessions)
    chat = ChatService(sessions)
    bind(settings, chat)
    svc = EmotionConsole(sessions)
    data = {}
    for name, kind, user, group in [
        ("owner", "C2C_MESSAGE_CREATE", "owner", "g"),
        ("guest", "C2C_MESSAGE_CREATE", "visitor", "g"),
        ("g1", "GROUP_AT_MESSAGE_CREATE", "owner", "g1"),
        ("g2", "GROUP_AT_MESSAGE_CREATE", "owner", "g2"),
    ]:
        r = qq(chat, kind, name, user, "synthetic-private-evidence", room=group)
        svc.engine_service.record(observed(EventKind.PRAISE, now()), run_id=r.run_id)
        data[name] = str(next(s for s in svc.overview()["scopes"] if s["room"] == r.conversation_id)["key"])
    editable, auth = installation(database)
    with browser(editable) as c:
        assert launch(c, auth).status_code == 204
        state = c.get(ADMIN + "/scopes/" + data["g1"]).json()
        assert (
            c.put(
                ADMIN + "/scopes/" + data["g1"] + "/monitor-access",
                json={**guard(state), "enabled": True},
                headers=WRITE,
            ).status_code
            == 200
        )
        assert c.delete("/v1/browser/settings-session", headers=WRITE).status_code == 204
        summary = c.get(READ).json()
        assert summary["scopes"] == [{"key": data["g1"], "audience": "group"}]
        view = c.get(READ + "/scopes/" + data["g1"]).json()
        assert set(view["summary"]) == {"mood", "expression", "energy_band"}
        for k in ("home", data["g2"], data["owner"], data["guest"], "123456"):
            assert c.get(READ + "/scopes/" + k).status_code == 404
        assert c.get(ADMIN + "/audit").status_code == c.post(ADMIN + "/simulate", json={}).status_code == 401
        assert (
            c.put(ADMIN + "/engine", json={"revision": 1, "enabled": False}, headers=WRITE).status_code == 401
        )
        with pytest.raises(PermissionError):
            svc.change_scope(
                data["owner"], ShareEdit(**guard(svc.state(data["owner"])), enabled=True), "share"
            )
        svc.change_scope(data["g1"], ShareEdit(**guard(svc.state(data["g1"])), enabled=False), "share")
        assert c.get(READ + "/scopes/" + data["g1"]).status_code == 404
    settings.update("unbind", Revision(revision=settings.state()["agent"]["revision"]))
    with pytest.raises(KeyError):
        svc.state(data["owner"])
    assert not any(s["key"] == data["owner"] for s in svc.overview()["scopes"])


def test_pausing_expiry_history_and_audit_use_injected_time(database):
    _, s = database
    home(s)
    clock = [now()]
    svc = EmotionConsole(s, lambda: clock[0])
    svc.engine_service.record(observed(EventKind.TASK_SUCCEEDED, clock[0]))
    clock[0] += timedelta(minutes=2)
    before = svc.state("home")
    debug = DebugEdit(**guard(before), expression="sad", minutes=2)
    svc.change_scope("home", debug, "override")
    assert (
        svc.state("home")["snapshot"] == before["snapshot"]
        and svc.state("home")["override"]["expression"] == "sad"
    )
    svc.set_enabled(EngineEdit(revision=1, enabled=False))
    frozen = svc.state("home")["snapshot"]
    clock[0] += timedelta(hours=2)
    assert svc.state("home")["override"] is None and svc.state("home")["snapshot"] == frozen
    with pytest.raises(EmotionConflict):
        svc.engine_service.record(observed(EventKind.TOOL_FAILED, clock[0]))
    svc.set_enabled(EngineEdit(revision=2, enabled=True))
    assert svc.state("home")["snapshot"].energy == frozen.energy
    projection = svc.history("home")
    assert len(projection["events"]) == 1 and len(projection["curve"]) == 49
    assert any(x["source"] == "paused" and x["value"] for x in projection["curve"])
    assert any(x["value"] is None for x in projection["curve"])
    clock[0] += timedelta(minutes=10)
    changed = svc.state("home")
    svc.change_scope("home", ScopeEdit(**guard(changed)), "reset")
    assert svc.state("home")["snapshot"].immediate == "natural" and len(svc.history("home")["events"]) == 1
    assert {r["action"] for r in svc.audit("home")} == {"override", "reset"}
    assert {r["action"] for r in svc.audit()} == {"engine"}
    with pytest.raises(EmotionConflict):
        svc.change_scope("home", ScopeEdit(**guard(changed)), "reset")


def test_no_db_writes_on_poll_or_simulation_and_sixteen_previews(database):
    cfg, sessions = database
    home(sessions)
    cfg, auth = installation(database)
    svc = EmotionConsole(sessions)
    svc.engine_service.record(observed(EventKind.DISCOVERY, now()))
    # Observe writes on the HTTP app's separate engine too.
    from sqlalchemy.engine import Engine

    writes = []

    def inspect(conn, cursor, stmt, values, context, many):
        if stmt.strip().split()[0].upper() in {"INSERT", "DELETE", "UPDATE"}:
            writes.append(stmt)

    with browser(cfg) as c:
        assert launch(c, auth).status_code == 204
        sql_event.listen(Engine, "before_cursor_execute", inspect)
        try:
            for _ in range(3):
                assert (
                    c.get(ADMIN + "/scopes/home").status_code
                    == c.get(ADMIN + "/scopes/home/history").status_code
                    == 200
                )
            payload = {
                "steps": [
                    {"kind": "task_succeeded", "minute": 0, "intensity": 0.85},
                    {"kind": "user_difficulty", "minute": 60, "intensity": 1},
                ],
                "until_minute": 240,
            }
            result = c.post(ADMIN + "/simulate", json=payload, headers=WRITE).json()
            assert result == c.post(ADMIN + "/simulate", json=payload, headers=WRITE).json()
            assert len(result["timeline"]) == 4 and result["timeline"][1]["snapshot"]["immediate"] == "proud"
            assert result["timeline"][-1]["snapshot"]["immediate"] == "natural"
            previews = c.get(ADMIN + "/previews").json()
            assert len({p["expression"] for p in previews["items"]}) == 16
            for bad in (
                {"steps": [{"minute": 3, "kind": "praise"}], "until_minute": 0},
                {"steps": [{"minute": 0, "kind": "praise", "text": "private"}]},
                {"until_minute": 10081},
            ):
                assert c.post(ADMIN + "/simulate", json=bad, headers=WRITE).status_code == 422
            assert not writes
        finally:
            sql_event.remove(Engine, "before_cursor_execute", inspect)


def test_missing_legacy_checkpoints_do_not_fabricate_a_curve(database):
    _, sessions = database
    home(sessions)
    clock = [now()]
    svc = EmotionConsole(sessions, lambda: clock[0])
    svc.engine_service.record(observed(EventKind.PRAISE, clock[0]))
    with sessions.begin() as db:
        db.delete(db.scalar(select(EmotionCheckpoint)))
    clock[0] += timedelta(minutes=30)
    hist = svc.history("home", clock[0] - timedelta(hours=1))
    assert len(hist["events"]) == 1
    assert all(p["value"] is None for p in hist["curve"])


def test_recent_stories_can_predate_the_daily_chart(database):
    _, sessions = database
    home(sessions)
    clock = [now() - timedelta(days=41)]
    svc = EmotionConsole(sessions, lambda: clock[0])
    svc.engine_service.record(observed(EventKind.RELAXATION, clock[0]))
    clock[0] += timedelta(days=41)
    assert not svc.history("home")["events"]
    recent = svc.state("home")["recent_events"]
    assert len(recent) == 1 and recent[0]["kind"] == "relaxation"
    assert recent[0]["applied_at"] == clock[0] - timedelta(days=41)
