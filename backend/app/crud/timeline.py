import hashlib
import json

from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from app.domain.conversation import MessageConflict
from app.enums.chat import RoomKind
from app.models.chat import Message, ReplyRun, Room
from app.schemas.chat import InboundMessage, Receipt
from app.utils.clock import now


def room_for_update(db: Session, event: InboundMessage, channel: str = "simulator") -> Room:
    key = dict(channel=channel, bot_id=event.bot_id, kind=event.kind, conversation_key=event.conversation_key)
    peer = event.sender_id if event.kind == RoomKind.DIRECT and event.sender_id != event.bot_id else None
    db.execute(insert(Room).values(**key, direct_peer=peer, last_seq=0).on_conflict_do_nothing(
        index_elements=["channel", "bot_id", "kind", "conversation_key"]))
    room = db.scalars(select(Room).filter_by(**key).with_for_update()).one()
    if peer and room.direct_peer and room.direct_peer != peer:
        raise MessageConflict("direct_room_belongs_to_another_sender")
    if peer:
        room.direct_peer = peer
    return room


def by_external(db: Session, room_id: int, external_id: str | None) -> Message | None:
    if external_id is None:
        return None
    return db.scalar(select(Message).filter_by(room_id=room_id, external_id=external_id))


def fingerprint(event: InboundMessage) -> str:
    values = event.model_dump(mode="json")
    values["mentions"] = sorted(set(values["mentions"]))
    return hashlib.sha256(json.dumps(values, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def repeated(db: Session, room: Room, event: InboundMessage, digest: str) -> Receipt | None:
    previous = by_external(db, room.id, event.message_id)
    if previous is None:
        return None
    if previous.input_hash != digest:
        raise MessageConflict("message_id_has_different_content")
    run = db.scalars(select(ReplyRun).filter_by(trigger_id=previous.id)).one()
    return Receipt(conversation_id=room.id, message_id=previous.id, run_id=run.id, status=run.status, duplicate=True)


def append(db: Session, room: Room, **fields) -> Message:
    room.last_seq += 1
    msg = Message(room_id=room.id, seq=room.last_seq, received_at=now(), **fields)
    db.add(msg)
    db.flush()
    return msg
