from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert
from app.models.chat import Message
from app.models.runtime import RuntimeEvent
from app.models.emotion_dialogue import EmotionGrant, EmotionPin
from app.schemas.emotion_dialogue import Uses


def input_origin(db, run):
    return db.execute(select(Message.role, Message.received_at, Message.sent_at).where(
        Message.id == run.trigger_id, Message.room_id == run.room_id)).one_or_none()


def input_text(db, run):
    return db.scalar(select(Message.text).where(Message.id == run.trigger_id, Message.room_id == run.room_id,
                                                Message.role == "user"))


def terminal_at(db, run_id, state):
    db.flush()
    return db.scalar(select(RuntimeEvent.at).filter_by(run_id=run_id, kind="task.state").where(
        RuntimeEvent.details["state"].as_string() == state).order_by(RuntimeEvent.id).limit(1))


def grant(db, stamp, *, create_at=None):
    if create_at is not None:
        db.execute(insert(EmotionGrant).values(stamp=stamp, revision=0, since=create_at, uses=Uses().model_dump(exclude_none=True))
                   .on_conflict_do_nothing())
    return db.scalar(select(EmotionGrant).filter_by(stamp=stamp).with_for_update(read=create_at is None))


def reserve(db, run_id, stamp, revision, engine_revision):
    return db.scalar(insert(EmotionPin).values(run_id=run_id, stamp=stamp, grant_revision=revision,
                     engine_revision=engine_revision, done=False).on_conflict_do_nothing().returning(EmotionPin.run_id))
