from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from uuid import uuid4

from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
import pytest
from sqlalchemy import event as sqlalchemy_event, func, select

from app.bootstrap import create_app
from app.core.config import ROOT
from app.core.db import connect
from app.models.chat import Message
from app.models.emotion import EmotionLog, EmotionProfile, EmotionState
from app.models.identity import Role, RoleVersion
from app.schemas.emotion import EmotionEvent, EventKind, Expression, Personality
from app.schemas.identity import AgentEdit, HomeEdit, Revision
from app.service.agent_settings import AgentSettings
from app.service.chat import ChatService
from app.service.emotions import EmotionConflict, EmotionService
from test_identity import bind, edit, qq

T0 = datetime(2026, 1, 3, 10, tzinfo=UTC)


def reaction(kind=EventKind.PRAISE, *, at=T0):
    return EmotionEvent(event_id=uuid4(), kind=kind, occurred_at=at)


def home(sessions):
    settings = AgentSettings(sessions, "app")
    settings.update("home", HomeEdit(revision=settings.state()["agent"]["revision"], name="Home", enabled=True))
    return settings


def counts(db):
    return tuple(db.scalar(select(func.count()).select_from(table)) for table in (EmotionProfile, EmotionState, EmotionLog))


def test_projection_zero_writes_and_reconnect(database):
    config, sessions = database
    home(sessions)
    service = EmotionService(sessions, lambda: T0)
    assert service.current().revision == 0 and service.history() == []
    with sessions() as db:
        assert counts(db) == (0, 0, 0)
    result = service.record(reaction())
    assert result.applied and result.reading.state.immediate == Expression.SHY
    engine, separate = connect(config.database_url)
    try:
        later = EmotionService(separate, lambda: T0 + timedelta(days=3))
        assert later.current().state.immediate == Expression.NATURAL
        with separate() as db:
            first_anchor = db.scalar(select(EmotionState.anchor))
            assert counts(db) == (1, 1, 1)
        for _ in range(4):
            assert later.current().revision == 1
        with separate() as db:
            assert first_anchor == db.scalar(select(EmotionState.anchor)) and counts(db) == (1, 1, 1)
    finally:
        engine.dispose()


def test_duplicate_race_distinct_writers_and_conflicting_payload(database):
    _, sessions = database
    home(sessions)
    svc = EmotionService(sessions, lambda: T0)
    one = reaction()
    with ThreadPoolExecutor(max_workers=6) as pool:
        results = list(pool.map(svc.record, [one] * 10))
        unique = list(pool.map(svc.record, [reaction(EventKind.TOOL_FAILED) for _ in range(8)]))
    assert sum(r.applied for r in results) == 1
    assert sorted(r.event_revision for r in unique) == list(range(2, 10))
    assert {x["revision"] for x in svc.history()} == set(range(1, 10))
    assert svc.record(one).event_revision == 1
    with pytest.raises(EmotionConflict):
        svc.record(one.model_copy(update={"kind": EventKind.TASK_SUCCEEDED}))
    with pytest.raises(ValueError, match="Future"):
        svc.record(reaction(at=T0 + timedelta(hours=1)))
    assert svc.current().revision == 9


def test_profile_edit_rebases_using_previous_traits_and_keeps_persona(database):
    _, sessions = database
    manager = home(sessions)
    original = manager.state()["roles"]
    clock = [T0]
    svc = EmotionService(sessions, lambda: clock[0])
    svc.record(reaction(EventKind.SAD_NEWS))
    clock[0] += timedelta(minutes=20)
    before = svc.current().state
    profile = svc.personality()
    traits = Personality(optimism=5, recovery=0, shyness=15)
    with pytest.raises(EmotionConflict):
        svc.save_personality(traits, role_id="different-role", expected_revision=profile.revision)
    assert svc.save_personality(traits, role_id=profile.role_id, expected_revision=1) == 2
    assert svc.current().state == before
    with pytest.raises(EmotionConflict):
        svc.save_personality(Personality(), role_id=profile.role_id, expected_revision=1)
    clock[0] += timedelta(days=8)
    assert svc.current().state.pleasure < before.pleasure and svc.personality().traits == traits
    assert manager.state()["roles"] == original


def test_scope_binding_generation_group_guest_and_no_message_text_reads(database):
    _, sessions = database
    manager = home(sessions)
    chat = ChatService(sessions)
    bind(manager, chat)
    svc = EmotionService(sessions, lambda: T0)
    owner = qq(chat, "C2C_MESSAGE_CREATE", "o", "owner", "private-fixture-text")
    visitor = qq(chat, "C2C_MESSAGE_CREATE", "v", "visitor", "guest-fixture-text")
    group = qq(chat, "GROUP_AT_MESSAGE_CREATE", "g", "owner", "group-fixture-text")
    group2 = qq(chat, "GROUP_AT_MESSAGE_CREATE", "g2", "owner", "group2", room="independent")
    other_visitor = qq(chat, "C2C_MESSAGE_CREATE", "v2", "visitor2", "other-visitor")
    unsigned = qq(chat, "C2C_MESSAGE_CREATE", "v3", "visitor", "unsigned", official=False)
    queries = []
    def capture(conn, cursor, statement, parameters, context, executemany):
        queries.append(statement.lower())
    sqlalchemy_event.listen(sessions.kw["bind"], "before_cursor_execute", capture)
    try:
        with pytest.raises(PermissionError, match="Unverified"):
            svc.record(reaction(), run_id=unsigned.run_id)
        svc.record(reaction(), run_id=owner.run_id)
        assert svc.current(run_id=owner.run_id).state.immediate == Expression.SHY
        for run in (visitor, group, group2, other_visitor):
            assert svc.current(run_id=run.run_id).revision == 0
        svc.record(reaction(EventKind.TOOL_FAILED), run_id=group.run_id)
        svc.record(reaction(EventKind.RELAXATION), run_id=visitor.run_id)
        assert svc.current(run_id=group2.run_id).revision == svc.current(run_id=other_visitor.run_id).revision == 0
        assert svc.current().revision == 0
        assert svc.history(run_id=owner.run_id)[0]["kind"] == "praise"
    finally:
        sqlalchemy_event.remove(sessions.kw["bind"], "before_cursor_execute", capture)
    assert not any("messages.text" in q or "messages.quoted_text" in q for q in queries)
    manager.update("unbind", Revision(revision=manager.state()["agent"]["revision"]))
    with pytest.raises(PermissionError):
        svc.current(run_id=owner.run_id)
    former = qq(chat, "C2C_MESSAGE_CREATE", "o2", "owner", "after-unbind")
    assert svc.current(run_id=former.run_id).revision == 0
    assert svc.current(run_id=group.run_id).revision == 1
    edit(manager, enabled=False)
    with pytest.raises(PermissionError):
        svc.record(reaction(), run_id=former.run_id)
    with sessions() as db:
        assert counts(db) == (1, 3, 3)


def test_role_switch_preserves_independent_traits_and_home_anchors(database):
    _, sessions = database
    manager = home(sessions)
    svc = EmotionService(sessions, lambda: T0)
    initial = svc.personality()
    with sessions.begin() as db:
        template = db.get_one(RoleVersion, (initial.role_id, 1))
        db.add(Role(id="alternate", revision=1))
        db.flush()
        db.add(RoleVersion(role_id="alternate", revision=1, document=template.document, origin="test", created_at=T0))
    def choose(role):
        agent = manager.state()["agent"]
        manager.update("agent", AgentEdit(revision=agent["revision"], name=agent["name"], role_id=role, enabled=True))
    svc.save_personality(Personality(optimism=20), role_id=initial.role_id, expected_revision=1)
    old = svc.record(reaction()).reading
    choose("alternate")
    assert svc.personality().traits.optimism == 80 and svc.current().revision == 0
    svc.record(reaction(EventKind.TASK_SUCCEEDED))
    choose(initial.role_id)
    assert svc.current() == old and svc.personality().traits.optimism == 20


def test_failed_transaction_does_not_leave_an_anchor_or_consume_an_event(database):
    _, sessions = database
    home(sessions)
    svc = EmotionService(sessions, lambda: T0)
    def interrupt(mapper, conn, record):
        raise RuntimeError("simulated interruption")
    one = reaction()
    sqlalchemy_event.listen(EmotionLog, "before_insert", interrupt)
    try:
        with pytest.raises(RuntimeError, match="interruption"):
            svc.record(one)
    finally:
        sqlalchemy_event.remove(EmotionLog, "before_insert", interrupt)
    with sessions() as db:
        assert counts(db) == (0, 0, 0)
    assert svc.record(one).applied and svc.current().revision == 1


def test_no_automatic_intake_or_web_endpoint_and_rollback_keeps_new_rows(database):
    cfg, sessions = database
    chat = ChatService(sessions)
    room = qq(chat, "GROUP_AT_MESSAGE_CREATE", "before", "sender", "first")
    with sessions() as db:
        assert counts(db) == (0, 0, 0)
    svc = EmotionService(sessions, lambda: T0)
    saved = svc.record(reaction(), run_id=room.run_id)
    def migrate(target, up):
        with sessions.kw["bind"].begin() as connection:
            cfg_migrate = Config(str(ROOT / "alembic.ini"))
            cfg_migrate.attributes["connection"] = connection
            (command.upgrade if up else command.downgrade)(cfg_migrate, target)
    migrate("0009_companion_perception", False)
    with TestClient(create_app(cfg, start_worker=False)) as client:
        assert client.get("/health").json()["schema_revision"] == "0009_companion_perception"
        assert all("emotion" not in k for k in client.get("/openapi.json").json()["paths"])
    later = qq(chat, "GROUP_AT_MESSAGE_CREATE", "during", "sender", "received after downgrade")
    migrate("head", True)
    assert svc.current(run_id=later.run_id) == saved.reading
    with sessions() as db:
        assert db.get_one(Message, later.message_id).text == "received after downgrade"
        assert counts(db) == (1, 1, 1)
