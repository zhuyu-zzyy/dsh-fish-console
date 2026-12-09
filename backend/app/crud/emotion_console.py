"""Scope discovery and historical data access for the independent console."""

from hashlib import sha256
from datetime import datetime

from sqlalchemy import DateTime, column, select, true, values
from sqlalchemy.dialects.postgresql import insert

from app.crud import emotions, identity
from app.models.chat import ReplyRun
from app.models.emotion import EmotionLog, EmotionProfile, EmotionState
from app.models.emotion_console import EmotionAudit, EmotionCheckpoint, EmotionPolicy, ScopeControl
from app.models.identity import RunIdentity
from app.schemas.emotion import Scope


def policy(db, edit=False):
    return db.get_one(EmotionPolicy, 1, with_for_update={"read": not edit})


def at_time(policy, wall):
    return wall if policy.enabled else min(wall, policy.changed_at)


def checkpoint(db, row, anchor, traits, wall, paused, kind):
    if row.revision > 0:
        db.add(
            EmotionCheckpoint(
                state_id=row.id,
                at=wall,
                anchor=anchor.model_dump(mode="json"),
                traits=traits.model_dump(),
                paused=paused,
                kind=kind,
            )
        )


def audit(db, role, state_id, when, action, change):
    db.add(
        EmotionAudit(
            role_id=role, state_id=state_id, at=when, actor="local_admin", action=action, change=change
        )
    )


def scope_of(row):
    return Scope(**{field: getattr(row, field) for field in Scope.model_fields})


def stamp(scope):
    return sha256(scope.model_dump_json().encode()).hexdigest()


def available(db, row):
    scope = scope_of(row)
    if scope.audience == "home":
        try:
            return emotions.resolve_scope(db, None) == scope
        except PermissionError:
            return False
    # Use an actual trusted run for the current role. A prior binding cannot serve as proof.
    agent = identity.agent(db)
    if scope.agent_id != agent.id or scope.role_id != agent.role_id:
        return False
    stmt = (
        select(RunIdentity.run_id)
        .join(ReplyRun, ReplyRun.id == RunIdentity.run_id)
        .where(
            RunIdentity.room_id == scope.room_id,
            RunIdentity.role_id == scope.role_id,
            RunIdentity.audience == scope.audience,
            ReplyRun.reason.not_in(["owner_binding", "proactive"]),
        )
    )
    if scope.audience != "group":
        stmt = stmt.where(RunIdentity.owner_generation == agent.owner_generation)
    if scope.audience in {"owner_direct", "direct"} and scope.workspace_id == "qq":
        stmt = stmt.where(RunIdentity.official_direct.is_(True))
    for run_id in db.scalars(stmt.order_by(RunIdentity.run_id.desc()).limit(1)):
        try:
            return emotions.resolve_scope(db, run_id) == scope
        except PermissionError:
            pass
    return False


def owner_scope(db, room=None):
    agent = identity.agent(db)
    stmt = (select(RunIdentity.run_id).join(ReplyRun, ReplyRun.id == RunIdentity.run_id)
            .where(RunIdentity.role_id == agent.role_id, RunIdentity.owner_generation == agent.owner_generation,
                   RunIdentity.owner_match.is_(True), RunIdentity.official_direct.is_(True),
                   RunIdentity.audience == "owner_direct", ReplyRun.reason.not_in(["owner_binding", "proactive"])))
    if room is not None:
        stmt = stmt.where(RunIdentity.room_id == room)
    run_id = db.scalar(stmt.order_by(RunIdentity.run_id.desc()).limit(1))
    if run_id is not None:
        try:
            scope = emotions.resolve_scope(db, run_id)
            if scope.audience == "owner_direct":
                return run_id, scope
        except PermissionError:
            pass
    return None, None


def choices(db, public=False):
    agent = identity.agent(db)
    result = []
    if not public:
        try:
            home = emotions.resolve_scope(db, None)
            result.append({"key": "home", "audience": home.audience, "room": home.room_id})
        except PermissionError:
            pass
    stmt = (
        select(EmotionState)
        .filter_by(agent_id=agent.id, role_id=agent.role_id)
        .where(EmotionState.audience != "home")
    )
    if public:
        stmt = stmt.join(ScopeControl, ScopeControl.state_id == EmotionState.id).where(
            EmotionState.audience == "group", ScopeControl.share_summary.is_(True)
        )
    for row in db.scalars(stmt.order_by(EmotionState.id)):
        if available(db, row):
            item = {"key": str(row.id), "audience": row.audience}
            if not public:
                item["room"] = row.room_id
            result.append(item)
    if not public:
        run_id, owner = owner_scope(db)
        if owner and not any(s.get('room') == owner.room_id for s in result):
            result.append({'key': 'run-' + str(run_id), 'audience': owner.audience, 'room': owner.room_id})
    return result


def select_scope(db, key, public=False):
    if key == "home" and not public:
        try:
            return emotions.resolve_scope(db, None)
        except PermissionError:
            raise KeyError("范围不可用") from None
    if not public and key.startswith('run-') and key[4:].isascii() and key[4:].isdigit() and len(key) <= 22:
        try:
            return emotions.resolve_scope(db, int(key[4:]))
        except PermissionError:
            raise KeyError('范围不可用') from None
    if not key.isascii() or not key.isdigit() or len(key) > 18:
        raise KeyError("范围不可用")
    row = db.get(EmotionState, int(key))
    if row is None or row.audience == "home":
        raise KeyError("范围不可用")
    if public:
        ctrl = db.get(ScopeControl, row.id, with_for_update={"read": True})
        if row.audience != "group" or ctrl is None or not ctrl.share_summary:
            raise KeyError("范围不可用")
    if not available(db, row):
        raise KeyError("范围不可用")
    return scope_of(row)


def control(db, state_id, edit=False):
    if edit:
        db.execute(
            insert(ScopeControl)
            .values(state_id=state_id, revision=0, share_summary=False)
            .on_conflict_do_nothing(index_elements=["state_id"])
        )
    return db.get(ScopeControl, state_id, with_for_update={"read": not edit})


def controls_and_states(db):
    return db.execute(
        select(EmotionState, EmotionProfile)
        .join(EmotionProfile, EmotionState.role_id == EmotionProfile.role_id)
        .order_by(EmotionState.id)
        .with_for_update(of=EmotionState)
    )


def events_between(db, state_id, start, end, limit):
    return list(
        db.scalars(
            select(EmotionLog)
            .filter_by(state_id=state_id)
            .where(EmotionLog.applied_at.between(start, end))
            .order_by(EmotionLog.applied_at.desc(), EmotionLog.revision.desc())
            .limit(limit + 1)
        )
    )


def sample_anchors(db, state_id, times):
    ticks = values(column("instant", DateTime(timezone=True)), name="ticks").data([(at,) for at in times])
    saved = (
        select(
            EmotionCheckpoint.at, EmotionCheckpoint.anchor, EmotionCheckpoint.traits, EmotionCheckpoint.paused
        )
        .where(EmotionCheckpoint.state_id == state_id, EmotionCheckpoint.at <= ticks.c.instant)
        .order_by(EmotionCheckpoint.at.desc(), EmotionCheckpoint.id.desc())
        .limit(1)
        .lateral()
    )
    observed = (
        select(EmotionLog.applied_at)
        .where(EmotionLog.state_id == state_id, EmotionLog.applied_at <= ticks.c.instant)
        .order_by(EmotionLog.applied_at.desc())
        .limit(1)
        .lateral()
    )
    stmt = (
        select(
            ticks.c.instant, saved.c.at, saved.c.anchor, saved.c.traits, saved.c.paused, observed.c.applied_at
        )
        .select_from(ticks.outerjoin(saved, true()).outerjoin(observed, true()))
        .order_by(ticks.c.instant)
    )
    return db.execute(stmt)


def audits(db, role_id, state_id, start, end):
    return db.scalars(
        select(EmotionAudit)
        .filter_by(role_id=role_id, state_id=state_id)
        .where(EmotionAudit.at.between(start, end))
        .order_by(EmotionAudit.id.desc())
        .limit(100)
    )
