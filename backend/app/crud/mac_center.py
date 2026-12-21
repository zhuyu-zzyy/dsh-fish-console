"""Local control-centre projections. Never select message text, arguments, secrets or preferences."""
from sqlalchemy import and_, case, func, or_, select
from sqlalchemy.dialects.postgresql import JSONB

from app.crud import agent_settings, identity, memory
from app.models.chat import Message, ReplyRun, Room
from app.models.cognition import CognitionUse
from app.models.memory import MemoryExposure
from app.models.runtime import RuntimeEvent, RuntimeTask
from app.utils.clock import now


def binding(db, app_id):
    """The QQ pane must not load unused role text, raw identities or pairing secrets."""
    agent = identity.agent(db)
    pairing = agent_settings.pairing(db, agent.id)
    return {
        "agent": {"revision": agent.revision},
        "owner_bound": agent.owner_id is not None,
        "current_bot": bool(app_id),
        "pairing_until": pairing.expires_at if pairing and pairing.expires_at > now() else None,
    }


def totals(db, start, end):
    chat = db.execute(
        select(func.count(), func.count(func.distinct(Message.room_id)))
        .select_from(Message)
        .join(Room, Room.id == Message.room_id)
        .join(ReplyRun, ReplyRun.trigger_id == Message.id)
        .where(
            Message.received_at >= start, Message.received_at < end, Message.role == "user",
            Room.channel.in_(("qq", "companion")),
            ReplyRun.reason.not_in(("proactive", "owner_binding", "local_task", "self_echo")),
        )
    ).one()
    # The final reply's usage omits earlier tool rounds. Sum the persisted charges
    # for completed requests rather than reservations on unfinished jobs.
    tokens = db.scalar(
        select(func.sum(RuntimeEvent.details["charged_tokens"].as_integer()))
        .select_from(RuntimeEvent)
        .join(ReplyRun, ReplyRun.id == RuntimeEvent.run_id)
        .join(Room, Room.id == ReplyRun.room_id)
        .where(
            RuntimeEvent.kind == "model.completed", RuntimeEvent.at >= start, RuntimeEvent.at < end,
            Room.channel.in_(("qq", "companion")),
        )
    )
    return {"messages": chat[0], "rooms": chat[1], "tokens": tokens or 0}


def recent_runs(db, *, recalled=False):
    stmt = (
        select(
            ReplyRun.id, ReplyRun.room_id, ReplyRun.status, Room.channel, Message.received_at,
            RuntimeTask.rounds, RuntimeTask.tool_count,
        )
        .join(Room, Room.id == ReplyRun.room_id)
        .join(Message, Message.id == ReplyRun.trigger_id)
        .join(RuntimeTask, RuntimeTask.run_id == ReplyRun.id)
        .where(Room.channel.in_(("qq", "companion")))
    )
    if recalled:
        # Purpose-bound cross-channel recalls have a distinct ledger. Cognition
        # entries containing only mood or topic evidence are not memory recalls.
        stmt = stmt.where(or_(
            select(MemoryExposure.run_id).where(MemoryExposure.run_id == ReplyRun.id).exists(),
            select(CognitionUse.run_id).where(
                CognitionUse.run_id == ReplyRun.id, CognitionUse.memories.cast(JSONB) != {}
            ).exists(),
        ))
    return db.execute(stmt.order_by(ReplyRun.id.desc()).limit(12)).mappings().all()


def rooms(db, app_id, scope, after, limit):
    owner = memory.owner_target(db, identity.agent(db), app_id)
    qq = Room.channel == "qq"
    category = case(
        (Room.channel == "companion", "desktop"),
        (and_(qq, Room.kind == "group"), "group"),
        (and_(qq, Room.id == owner), "owner"),
        (qq, "visitor"),
        else_="simulator",
    )
    stmt = select(Room.id, Room.channel, Room.kind, Room.last_seq, category.label("scope")).where(Room.id > after)
    if scope == "qq":
        stmt = stmt.where(qq)
    elif scope:
        stmt = stmt.where(category == scope)
    return db.execute(stmt.order_by(Room.id).limit(limit)).mappings().all()
