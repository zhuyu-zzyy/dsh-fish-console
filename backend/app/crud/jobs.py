from datetime import timedelta
from uuid import uuid4

from sqlalchemy import exists, select, update
from sqlalchemy.orm import Session, aliased

from app.enums.chat import ACTIVE, RunStatus
from app.models.chat import Outbox, ReplyRun, Room, RunEvent, StreamCursor, Message
from app.utils.clock import now
from .timeline import append
from . import runtime


MAX_ATTEMPTS = 3
LEASE_SECONDS = 180


def transition(db: Session, run: ReplyRun, status: RunStatus):
    run.status = status
    if status == RunStatus.QUEUED:
        runtime.ensure_task(db, run.id)
    # Serializing cursor allocation also serializes commit order for resumable SSE.
    seq = db.scalar(update(StreamCursor).where(StreamCursor.id == 1)
                    .values(value=StreamCursor.value + 1).returning(StreamCursor.value))
    db.add(RunEvent(id=seq, run_id=run.id, room_id=run.room_id, status=status, at=now()))


def next_job(db: Session):
    earlier = aliased(ReplyRun)
    blocked = exists(select(earlier.id).where(earlier.room_id == ReplyRun.room_id,
                     earlier.id < ReplyRun.id, earlier.status.in_(ACTIVE)))
    stmt = select(ReplyRun).where(ReplyRun.status.in_(ACTIVE), ReplyRun.available_at <= now(), ~blocked)
    return db.scalar(stmt.order_by(ReplyRun.available_at, ReplyRun.id).limit(1)
                     .with_for_update(skip_locked=True, key_share=True))


def claim(db: Session, run: ReplyRun) -> str:
    run.attempts += 1
    run.lease = uuid4().hex
    run.available_at = now() + timedelta(seconds=LEASE_SECONDS)
    run.error = None
    transition(db, run, RunStatus.GENERATING)
    return run.lease


def owned(db: Session, run_id: int, lease: str, status=RunStatus.GENERATING) -> ReplyRun | None:
    # PostgreSQL FOR NO KEY UPDATE serializes workers while allowing the cancellation event FK to be checked.
    return db.scalar(select(ReplyRun).filter_by(id=run_id, lease=lease, status=status).with_for_update(key_share=True))


def enqueue_delivery(db: Session, run: ReplyRun, text: str):
    db.add(Outbox(run_id=run.id, text=text))
    run.lease = None
    run.available_at = now()
    transition(db, run, RunStatus.PENDING_DELIVERY)


def deliver_local(db: Session, run: ReplyRun, display_name: str):
    out = db.get_one(Outbox, run.id)
    room = db.get_one(Room, run.room_id, with_for_update=True)
    trigger = db.get_one(Message, run.trigger_id)
    msg = append(db, room, external_id=f"fish-reply/{run.id}", role="assistant", sender_id=room.bot_id,
                 display_name=display_name, text=out.text, mentions=[], reply_to=trigger.external_id,
                 input_hash=None, sent_at=now())
    out.delivered_message_id = msg.id
    transition(db, run, RunStatus.LOCAL_COMPLETED if room.channel == "companion" else RunStatus.SIMULATED_DELIVERED)


def failure(db: Session, run: ReplyRun, reason: str, retryable: bool):
    run.lease = None
    run.error = reason
    if retryable and run.attempts < MAX_ATTEMPTS:
        run.available_at = now() + timedelta(seconds=2 ** run.attempts)
        transition(db, run, RunStatus.QUEUED)
    else:
        transition(db, run, RunStatus.FAILED)
