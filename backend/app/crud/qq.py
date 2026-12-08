from contextlib import contextmanager
from datetime import timedelta
from uuid import uuid4

from sqlalchemy import select, text

from app.enums.chat import RoomKind, RunStatus
from app.models.chat import Message, Outbox, QQConnection, ReplyRun, Room
from app.schemas.qq import Delivery, PlatformReceipt
from app.utils.clock import now
from . import jobs, timeline


def referenced(db, room_id, reference):
    if not reference:
        return None
    by_index = db.scalar(select(Message).filter_by(room_id=room_id, platform_ref=reference))
    return by_index or timeline.by_external(db, room_id, reference)


def claim_delivery(db, run, room) -> Delivery:
    out, trigger = db.get_one(Outbox, run.id), db.get_one(Message, run.trigger_id)
    run.lease = uuid4().hex
    run.available_at = now() + timedelta(seconds=jobs.LEASE_SECONDS)
    out.attempts += 1
    jobs.transition(db, run, RunStatus.SENDING)
    return Delivery(run.id, run.lease, room.bot_id, RoomKind(room.kind), room.conversation_key,
                    trigger.external_id, trigger.platform_ref, out.text)


def accepted(db, run, target: Delivery, receipt: PlatformReceipt, display_name: str):
    room = db.get_one(Room, run.room_id, with_for_update=True)
    out = db.get_one(Outbox, run.id)
    msg = timeline.append(db, room, external_id=receipt.id, role="assistant", sender_id=room.bot_id,
                          display_name=display_name, text=out.text, mentions=[], reply_to=target.trigger,
                          platform_ref=receipt.reference, input_hash=None, sent_at=now())
    out.delivered_message_id = msg.id
    out.http_status, out.trace_id, out.platform_code = receipt.http_status, receipt.trace_id, None
    run.lease, run.error = None, None
    jobs.transition(db, run, RunStatus.QQ_ACCEPTED)

    # The gateway may deliver a user's native quote before the sender gets its HTTP acknowledgement.
    # Only link events newer than our original trigger, in the room locked for this receipt.
    trigger = db.get_one(Message, run.trigger_id)
    refs = [receipt.id, receipt.reference] if receipt.reference else [receipt.id]
    early_quotes = (select(Message, ReplyRun).join(ReplyRun, ReplyRun.trigger_id == Message.id)
                    .where(Message.room_id == room.id, Message.seq > trigger.seq, Message.role == "user",
                           Message.quoted_ref.in_(refs), Message.reply_to.is_(None)))
    for incoming, followup in db.execute(early_quotes):
        incoming.reply_to = msg.external_id
        incoming.quoted_text = msg.text[:1500]
        if room.kind == RoomKind.GROUP and followup.status in (RunStatus.SKIPPED, RunStatus.QUEUED):
            followup.reason = "reply_to_companion"
            if followup.status == RunStatus.SKIPPED:
                followup.available_at = now()
                jobs.transition(db, followup, RunStatus.QUEUED)


def delivery_problem(db, run, code, *, status=None, trace=None, retryable=False, uncertain=False):
    out = db.get_one(Outbox, run.id)
    out.http_status, out.trace_id, out.platform_code = status, trace, code
    run.lease, run.error = None, code
    if uncertain:
        jobs.transition(db, run, RunStatus.DELIVERY_UNKNOWN)
    elif retryable and out.attempts < jobs.MAX_ATTEMPTS:
        run.available_at = now() + timedelta(seconds=2 ** out.attempts)
        jobs.transition(db, run, RunStatus.PENDING_DELIVERY)
    else:
        jobs.transition(db, run, RunStatus.FAILED)


@contextmanager
def single_reader(sessions, app_id):
    # A session-level advisory lock prevents multiple API workers from identifying the same bot.
    with sessions() as db:
        conn = db.connection(execution_options={"isolation_level": "AUTOCOMMIT"})
        args = {"key": "fish.qq.gateway." + app_id}
        acquired = conn.scalar(text("SELECT pg_try_advisory_lock(hashtextextended(:key, 0))"), args)
        try:
            yield acquired
        finally:
            if acquired:
                conn.execute(text("SELECT pg_advisory_unlock(hashtextextended(:key, 0))"), args)


def checkpoint(db, app_id):
    row = db.get(QQConnection, app_id)
    return (row.session_id, row.sequence, row.self_id) if row else (None, None, None)


def record_state(db, app_id, state, error=None, **fields):
    row = db.get(QQConnection, app_id)
    if row is None:
        row = QQConnection(app_id=app_id)
        db.add(row)
    row.state, row.updated_at, row.last_error = state, now(), error
    for key, value in fields.items():
        setattr(row, key, value)


def connection_view(db, app_id):
    row = db.get(QQConnection, app_id) if app_id else None
    if not row:
        return {"configured": bool(app_id), "state": "starting" if app_id else "disabled"}
    state = row.state
    if state == "ready" and row.updated_at < now() - timedelta(minutes=3):
        state = "stale"
    return {"configured": True, "state": state, "updated_at": row.updated_at, "last_event": row.last_event,
            "last_event_at": row.last_event_at, "error": row.last_error}
