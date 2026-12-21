from sqlalchemy import and_, case, false, func, or_, select
from sqlalchemy.orm import Session, aliased

from app.models.chat import Message, Outbox, ReplyRun, Room, RunEvent
from app.enums.chat import RunStatus
from app.models.companionship import CompanionTask
from app.models.memory import MemoryEvidence, MemoryExposure
from .identity import public_audit
from . import companionship
from app.schemas.chat import MessageView, RoomView, RunView


def private_room(room):
    return room.channel == "companion" or (room.channel == "qq" and room.kind == "direct")


def memory_runs():
    return select(MemoryEvidence.run_id).union(select(MemoryExposure.run_id))


def protected_quote():
    original = aliased(Message)
    return (
        select(1).select_from(original)
        .outerjoin(ReplyRun, ReplyRun.trigger_id == original.id)
        .outerjoin(Outbox, Outbox.delivered_message_id == original.id)
        .where(original.room_id == Message.room_id,
               or_(original.external_id == Message.reply_to, original.platform_ref == Message.quoted_ref,
                   original.external_id == Message.quoted_ref),
               func.coalesce(Outbox.run_id, ReplyRun.id).in_(memory_runs()))
        .correlate(Message).exists()
    )


def rooms(db: Session, after: int, limit: int, channel: str | None = None, *, private_content: bool):
    stmt = select(Room).where(Room.id > after)
    if channel:
        stmt = stmt.where(Room.channel == channel)
    rows = db.scalars(stmt.order_by(Room.id).limit(limit))
    result = []
    for row in rows:
        item = RoomView.model_validate(row, from_attributes=True)
        if private_room(row) and not private_content:
            item.conversation_key = f"会话 #{row.id}"
        result.append(item)
    return result


def messages(db: Session, room_id: int, after: int, limit: int, *, private_content: bool):
    room = db.get(Room, room_id)
    if not room:
        return None
    trigger = ReplyRun.__table__.alias("trigger_run")
    # Proactive runs originate in the fixed workspace, but Tencent's receipt identifies
    # the actual assistant message in the selected QQ room (including pre-release data).
    sent_run = (select(CompanionTask.run_id)
                .where(CompanionTask.target == "qq", CompanionTask.room_id == Message.room_id,
                       CompanionTask.receipt["result"].as_string() == "accepted",
                       CompanionTask.receipt["outbound_id"].as_string() == Message.external_id,
                       Message.role == "assistant")
                .order_by(CompanionTask.dispatched, CompanionTask.id).limit(1)
                .correlate(Message).scalar_subquery())
    run_id = func.coalesce(Outbox.run_id, trigger.c.id, sent_run)
    status = case((and_(Outbox.run_id.is_(None), trigger.c.id.is_(None)), RunStatus.QQ_ACCEPTED.value),
                  else_=ReplyRun.status)
    locked_room = not private_content and private_room(room)
    # Only an otherwise-visible room needs to verify a stored quote against its original turn.
    hidden_quote = protected_quote() if not private_content and not locked_room else false()
    stmt = (select(Message, ReplyRun.id, status, ReplyRun.id.in_(memory_runs()), hidden_quote).select_from(Message)
            .outerjoin(trigger, trigger.c.trigger_id == Message.id)
            .outerjoin(Outbox, Outbox.delivered_message_id == Message.id)
            .join(ReplyRun, ReplyRun.id == run_id)
            .where(Message.room_id == room_id, Message.seq > after).order_by(Message.seq).limit(limit))
    result = []
    for m, rid, status, sensitive, hide_quote in db.execute(stmt):
        hidden = locked_room or (not private_content and sensitive)
        internal = hidden and room.channel == "companion"
        name = "小鱼" if m.role == "assistant" else "用户"
        result.append(MessageView(
            id=m.id, seq=m.seq, external_id=str(m.id) if internal else m.external_id, role=m.role,
            sender_id="" if hidden else m.sender_id,
            display_name=name if hidden else m.display_name,
            text="" if hidden else m.text, mentions=[] if hidden else m.mentions, reply_to=None if internal else m.reply_to,
            sent_at=m.sent_at, run_id=rid, status=status, platform_ref=m.platform_ref,
            quoted_ref=m.quoted_ref, quoted_text=None if hidden or hide_quote else m.quoted_text, content_hidden=hidden))
    return result


def event_view(event: RunEvent) -> dict:
    return {"id": event.id, "conversation_id": event.room_id, "run_id": event.run_id,
            "status": event.status, "at": event.at.isoformat()}


def events(db: Session, after: int, limit: int = 100):
    rows = db.scalars(select(RunEvent).where(RunEvent.id > after).order_by(RunEvent.id).limit(limit))
    return [event_view(e) for e in rows]


def run(db: Session, run_id: int, *, private_content: bool):
    r = db.get(ReplyRun, run_id)
    if not r:
        return None
    transitions = db.scalars(select(RunEvent).where(RunEvent.run_id == r.id).order_by(RunEvent.id))
    room, out = db.get_one(Room, r.room_id), db.get(Outbox, r.id)
    hidden = not private_content and (private_room(room) or db.scalar(select(ReplyRun.id.in_(memory_runs())).where(ReplyRun.id == r.id)))
    delivery = None
    if out and room.channel == "qq":
        trigger = db.get_one(Message, r.trigger_id)
        sent = db.get(Message, out.delivered_message_id) if out.delivered_message_id else None
        delivery = {"attempts": out.attempts, "body": None if hidden else out.text, "msg_seq": 1, "trigger_id": trigger.external_id,
                    "outbound_id": sent.external_id if sent else None, "reference": sent.platform_ref if sent else None,
                    "http_status": out.http_status, "platform_code": out.platform_code, "trace_id": out.trace_id}
    elif r.reason == "proactive":
        task = companionship.run_task(db, r.id)
        if task and task.dispatched:
            receipt = task.receipt or {}
            facts = companionship.interaction_evidence(db, [r.id]).get(r.id, {})
            delivery = {
                "mode": "proactive", "target": task.target, "conversation_id": task.room_id,
                "result": receipt.get("result") or companionship.delivery_status(task),
                "interaction_status": companionship.interaction_status(task, facts),
                "reply_message_id": None if hidden else facts.get("reply_message_id"),
                "body": out.text if out and not hidden else None, "outbound_id": receipt.get("outbound_id"),
                "trace_id": receipt.get("trace_id"), "http_status": receipt.get("http_status"),
                "platform_code": receipt.get("code"),
            }
    trace = r.context_trace
    if hidden and trace:
        trace = {k: trace[k] for k in ("room_id", "round", "estimated_tokens", "input_cap", "token_method") if k in trace}
        trace["included_count"] = len(r.context_trace.get("included", []))
    return RunView(id=r.id, conversation_id=r.room_id, trigger_id=r.trigger_id, status=r.status, reason=r.reason,
                   channel=room.channel, delivery=delivery, identity=public_audit(db, r.id),
                   attempts=r.attempts, model=r.model, provider_id=r.provider_id, usage=r.usage,
                   context_trace=trace, first_text_ms=r.first_text_ms, elapsed_ms=r.elapsed_ms,
                   error=r.error, transitions=[event_view(e) for e in transitions])
