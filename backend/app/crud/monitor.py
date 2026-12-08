from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.models.chat import Message, Outbox, ReplyRun, Room, RunEvent
from .identity import public_audit
from app.schemas.chat import MessageView, RoomView, RunView


def rooms(db: Session, after: int, limit: int, channel: str | None = None):
    stmt = select(Room).where(Room.id > after)
    if channel:
        stmt = stmt.where(Room.channel == channel)
    rows = db.scalars(stmt.order_by(Room.id).limit(limit))
    return [RoomView.model_validate(row, from_attributes=True) for row in rows]


def messages(db: Session, room_id: int, after: int, limit: int):
    if not db.get(Room, room_id):
        return None
    trigger = ReplyRun.__table__.alias("trigger_run")
    stmt = (select(Message, func.coalesce(Outbox.run_id, trigger.c.id), ReplyRun.status)
            .outerjoin(trigger, trigger.c.trigger_id == Message.id)
            .outerjoin(Outbox, Outbox.delivered_message_id == Message.id)
            .join(ReplyRun, ReplyRun.id == func.coalesce(Outbox.run_id, trigger.c.id))
            .where(Message.room_id == room_id, Message.seq > after).order_by(Message.seq).limit(limit))
    return [MessageView(id=m.id, seq=m.seq, external_id=m.external_id, role=m.role, sender_id=m.sender_id,
                        display_name=m.display_name, text=m.text, mentions=m.mentions, reply_to=m.reply_to,
                        sent_at=m.sent_at, run_id=rid, status=status, platform_ref=m.platform_ref,
                        quoted_ref=m.quoted_ref, quoted_text=m.quoted_text) for m, rid, status in db.execute(stmt)]


def event_view(event: RunEvent) -> dict:
    return {"id": event.id, "conversation_id": event.room_id, "run_id": event.run_id,
            "status": event.status, "at": event.at.isoformat()}


def events(db: Session, after: int, limit: int = 100):
    rows = db.scalars(select(RunEvent).where(RunEvent.id > after).order_by(RunEvent.id).limit(limit))
    return [event_view(e) for e in rows]


def run(db: Session, run_id: int):
    r = db.get(ReplyRun, run_id)
    if not r:
        return None
    transitions = db.scalars(select(RunEvent).where(RunEvent.run_id == r.id).order_by(RunEvent.id))
    room, out = db.get_one(Room, r.room_id), db.get(Outbox, r.id)
    delivery = None
    if out and room.channel == "qq":
        trigger = db.get_one(Message, r.trigger_id)
        sent = db.get(Message, out.delivered_message_id) if out.delivered_message_id else None
        delivery = {"attempts": out.attempts, "body": out.text, "msg_seq": 1, "trigger_id": trigger.external_id,
                    "outbound_id": sent.external_id if sent else None, "reference": sent.platform_ref if sent else None,
                    "http_status": out.http_status, "platform_code": out.platform_code, "trace_id": out.trace_id}
    return RunView(id=r.id, conversation_id=r.room_id, trigger_id=r.trigger_id, status=r.status, reason=r.reason,
                   channel=room.channel, delivery=delivery, identity=public_audit(db, r.id),
                   attempts=r.attempts, model=r.model, provider_id=r.provider_id, usage=r.usage,
                   context_trace=r.context_trace, first_text_ms=r.first_text_ms, elapsed_ms=r.elapsed_ms,
                   error=r.error, transitions=[event_view(e) for e in transitions])
