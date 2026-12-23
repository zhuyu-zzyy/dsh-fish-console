from sqlalchemy import select
from app.crud import identity
from app.models.chat import Message, Outbox, ReplyRun, Room, StreamCursor
from app.models.desktop import DesktopPreferences
from app.models.identity import Principal, Role, RoleVersion, Workspace
from app.schemas.desktop import PetOptions, stored_appearance


def preferences(db, edit=False):
    return db.get_one(
        DesktopPreferences,
        identity.AGENT_ID,
        with_for_update=True if edit else {"read": True},
    )


def context(db, app_id):
    agent = identity.agent(db)
    pref = preferences(db)
    options = PetOptions.model_validate(stored_appearance(pref.options))
    role = db.get_one(Role, agent.role_id)
    version = db.get_one(RoleVersion, (role.id, role.revision))
    home = db.get_one(Workspace, agent.home_workspace_id)
    owner = db.get(Principal, agent.owner_id) if agent.owner_id else None
    owner_room = None
    if (
        owner
        and owner.channel == "qq"
        and owner.account == app_id
        and owner.scope == "c2c"
    ):
        owner_room = db.scalar(
            select(Room.id).filter_by(
                channel="qq",
                kind="direct",
                bot_id=app_id,
                direct_peer=owner.subject,
                conversation_key=owner.subject,
            )
        )
    room = home.home_room_id if options.source == "home" and home.enabled else None
    if options.source == "owner_qq" and pref.owner_generation == agent.owner_generation:
        room = owner_room
    active = agent.enabled and version.document["enabled"]
    return {
        "revision": pref.revision,
        "options": options.model_dump(),
        "imported": pref.imported,
        "initial_position": pref.initial_position,
        "selected_room": room if active else None,
        "owner_room": owner_room,
        "home_room": home.home_room_id,
        "role_id": role.id,
        "role_version": role.revision,
        "name": agent.name,
        "active": active,
        "chat_enabled": bool(active and home.enabled and home.home_room_id),
        "owner_generation": agent.owner_generation,
        "agent_revision": agent.revision,
    }


def latest(db):
    return db.scalar(select(StreamCursor.value).where(StreamCursor.id == 1))


def permitted_run(db, run_id, ctx, *, local_input=False):
    run = db.get(ReplyRun, run_id)
    if not run or run.reason in {"owner_binding","proactive"}:
        return False
    if run.reason == "desktop_chat":
        return (local_input and ctx["chat_enabled"] and run.room_id == ctx["home_room"]
                and identity.authorize(db, run)[2] is None)
    if run.room_id != ctx["selected_room"]:
        return False
    audit, _, denied = identity.authorize(db, run)
    return not denied and (
        ctx["options"]["source"] == "home"
        or (
            audit.official_direct
            and audit.owner_match
            and audit.audience == "owner_direct"
        )
    )


def proactive_caption(db, run_id):
    out = db.get_one(Outbox, run_id)
    return {"text": out.text, "question_id": out.delivered_message_id}


def delivered_text(db, run_id):
    return db.scalar(
        select(Message.text)
        .join(Outbox, Outbox.delivered_message_id == Message.id)
        .where(
            Outbox.run_id == run_id,
            Message.role == "assistant",
        )
    )
