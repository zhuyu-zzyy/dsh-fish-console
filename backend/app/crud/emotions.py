"""Serialize writers per audience and keep role edits consistent with every scoped anchor."""
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert

from app.crud import identity
from app.models.chat import ReplyRun
from app.models.emotion import EmotionLog, EmotionProfile, EmotionState
from app.models.identity import AgentSession, Role, RoleVersion, Workspace
from app.schemas.emotion import Scope


def resolve_scope(db, run_id):
    agent = identity.agent(db)
    workspace = db.get_one(Workspace, agent.home_workspace_id)
    if run_id is None:
        role = db.get_one(Role, agent.role_id)
        active_role = db.scalar(select(RoleVersion.document["enabled"].as_boolean()).filter_by(
            role_id=role.id, revision=role.revision))
        if not (agent.enabled and workspace.enabled and active_role and workspace.home_room_id is not None):
            raise PermissionError("Companion workspace inactive")
        room_id, audience = workspace.home_room_id, "home"
    else:
        run = db.get(ReplyRun, run_id)
        if run is None or run.reason in {"owner_binding", "proactive"}:
            raise PermissionError("Run outside emotion scope")
        audit, _, denied = identity.authorize(db, run)
        if denied:
            raise PermissionError(denied)
        if audit.audience == "direct" and not audit.official_direct:
            bound = db.get_one(AgentSession, run.room_id)
            if db.get_one(Workspace, bound.workspace_id).channel == "qq":
                raise PermissionError("Unverified direct sender")
        if audit.audience != "group" and audit.owner_generation != agent.owner_generation:
            raise PermissionError("binding_changed")
        room_id, audience = run.room_id, audit.audience
        if room_id == workspace.home_room_id:
            audience = "home"
    session = db.get_one(AgentSession, room_id)
    if session.agent_id != agent.id or (audience == "home" and session.workspace_id != workspace.id):
        raise PermissionError("Session binding changed")
    return Scope(agent_id=agent.id, role_id=agent.role_id, room_id=room_id, workspace_id=session.workspace_id,
                 audience=audience, owner_generation=0 if audience == "group" else agent.owner_generation)


def profile(db, role_id, *, defaults=None, edit=False):
    if defaults is not None:
        db.execute(insert(EmotionProfile).values(role_id=role_id, revision=1, traits=defaults)
                   .on_conflict_do_nothing(index_elements=["role_id"]))
    return db.scalar(select(EmotionProfile).filter_by(role_id=role_id).with_for_update(read=not edit))


def state(db, scope, *, initial=None):
    key = scope.model_dump()
    stmt = select(EmotionState).filter_by(**key)
    if initial is not None:
        db.execute(insert(EmotionState).values(**key, revision=0, anchor=initial)
                   .on_conflict_do_nothing(constraint="uq_fish_emotion_scope"))
        stmt = stmt.with_for_update()
    return db.scalar(stmt)


def role_states(db, role_id):
    return db.scalars(select(EmotionState).filter_by(role_id=role_id).order_by(EmotionState.id).with_for_update())


def history(db, state_id, limit):
    return db.scalars(select(EmotionLog).filter_by(state_id=state_id).order_by(EmotionLog.revision.desc()).limit(limit))
