"""Persistence and identity checks on the PostgreSQL transaction used by a run."""
from hashlib import sha256
import json

from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert

from app.crud import cognition, companion_topics as links, companionship, memory
from app.models.chat import Message, Outbox, ReplyRun, Room
from app.models.identity import Agent, AgentSession, Principal, Role, RoleVersion, RunIdentity, Workspace


AGENT_ID = "fish"
MEMORY_DECISION = "denied_no_channel_grant"


def agent(db, *, edit=False):
    # All changes affecting prompt authorization take this same exclusive lock.
    return db.scalars(select(Agent).where(Agent.id == AGENT_ID).with_for_update(read=not edit)).one()


def identify(db, room, run, event, official, *, desktop_owner=False):
    control = agent(db)
    channel = room.channel
    workspace = db.get_one(Workspace, control.home_workspace_id if channel == "companion" else channel)
    session = db.get(AgentSession, room.id)
    if not session:
        session = AgentSession(room_id=room.id, workspace_id=workspace.id, agent_id=control.id)
        db.add(session)
        db.flush()
    scope = "c2c" if official else ("group:" + room.conversation_key if room.kind == "group" else "unverified-direct")
    if desktop_owner:
        scope = "desktop-device"
    key = [channel, room.bot_id, scope, event.sender_id]
    principal = sha256(json.dumps(key, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()
    db.execute(insert(Principal).values(id=principal, channel=channel, account=room.bot_id, scope=scope,
                                       subject=event.sender_id).on_conflict_do_nothing(index_elements=["id"]))
    owner = bool(official and control.owner_id == principal)
    role = db.get_one(Role, control.role_id)
    audit = RunIdentity(run_id=run.id, room_id=room.id, principal_id=principal, official_direct=official,
                        owner_generation=control.owner_generation, owner_match=owner, role_id=role.id,
                        role_version=role.revision, audience="owner_direct" if owner else room.kind,
                        memory_decision=MEMORY_DECISION, model_result="not_requested", requests=[])
    db.add(audit)
    return audit


def authorize(db, run):
    control = agent(db)
    audit = db.get(RunIdentity, run.id)
    if not audit:
        return None, None, "missing_identity"
    session = db.get_one(AgentSession, run.room_id)
    # Authorization needs only the sender and room, including for content-free consumers.
    trigger = db.execute(select(Message.room_id, Message.sender_id).where(Message.id == run.trigger_id)).one()
    room = db.get_one(Room, run.room_id)
    principal = db.get_one(Principal, audit.principal_id)
    workspace = db.get_one(Workspace, session.workspace_id)
    role = db.get_one(Role, control.role_id)
    version = db.get_one(RoleVersion, (role.id, role.revision))
    if (session.agent_id != control.id or audit.room_id != run.room_id or trigger.room_id != run.room_id
            or room.channel != workspace.channel or principal.channel != room.channel
            or principal.account != room.bot_id or principal.subject != trigger.sender_id
            or not workspace.enabled or not control.enabled or not version.document["enabled"]):
        return audit, None, "agent_or_role_inactive"
    if (role.id, role.revision) != (audit.role_id, audit.role_version):
        return audit, None, "role_changed"
    verified_direct = (room.channel == "qq" and room.kind == "direct" and principal.scope == "c2c"
                       and trigger.sender_id == room.direct_peer == room.conversation_key)
    if audit.official_direct != verified_direct:
        return audit, None, "channel_identity_mismatch"
    if run.reason == "desktop_chat" or principal.scope == "desktop-device":
        if (run.reason != "desktop_chat" or principal.scope != "desktop-device"
                or room.channel != "companion" or room.id != workspace.home_room_id
                or workspace.id != control.home_workspace_id or room.kind != "direct"
                or audit.owner_generation != control.owner_generation
                or principal.subject != f"desktop-owner/{control.owner_generation}"):
            return audit, None, "desktop_identity_changed"
    owner = verified_direct and control.owner_id == audit.principal_id
    if audit.audience != ("owner_direct" if audit.owner_match else room.kind):
        return audit, None, "audience_mismatch"
    if owner != audit.owner_match or (owner and control.owner_generation != audit.owner_generation):
        return audit, None, "binding_changed"
    if audit.memory_decision not in {MEMORY_DECISION, "authorized_scoped_recall"}:
        return audit, None, "unsupported_memory_policy"
    if audit.memory_decision == "authorized_scoped_recall" and not memory.valid_exposure(db, audit):
        return audit, None, "memory_authorization_changed"
    if not cognition.valid_use(db, run.id):
        return audit, None, "cognition_authorization_changed"
    if run.reason == "proactive":
        denied=companionship.check_run(db,run)
        if denied:
            return audit,None,denied
    link = links.pin(db, run.id)
    if link and not links.valid_pin(db, control, run, audit, link):
        return audit, None, "topic_authorization_changed"
    return audit, version, None


def visible_direct_messages(db, audit, ids):
    # Authorize both sides of a past turn, including outbound answers that may contain private rules.
    if not ids:
        return set()
    stmt = (select(ReplyRun.trigger_id, Outbox.delivered_message_id)
            .join(RunIdentity, RunIdentity.run_id == ReplyRun.id)
            .outerjoin(Outbox, ReplyRun.id == Outbox.run_id)
            .where(ReplyRun.room_id == audit.room_id, RunIdentity.principal_id == audit.principal_id,
                   RunIdentity.audience == audit.audience, RunIdentity.role_id == audit.role_id,
                   RunIdentity.role_version == audit.role_version,
                   (ReplyRun.trigger_id.in_(ids) | Outbox.delivered_message_id.in_(ids)),
                   ReplyRun.reason != "owner_binding"))
    if audit.owner_match:
        stmt = stmt.where(RunIdentity.owner_generation == audit.owner_generation)
    return {m for row in db.execute(stmt) for m in row if m is not None}


def public_audit(db, run_id):
    row = db.get(RunIdentity, run_id)
    if not row:
        return None
    session = db.get_one(AgentSession, row.room_id)
    return {"agent_id": session.agent_id, "workspace_id": session.workspace_id, "session_id": row.room_id,
            "local_owner_verified": db.get_one(Principal, row.principal_id).scope == "desktop-device",
            "role_id": row.role_id, "role_version": row.role_version, "audience": row.audience,
            "owner_match": row.owner_match, "memory_decision": row.memory_decision,
            "model_result": row.model_result, "requests": row.requests}
