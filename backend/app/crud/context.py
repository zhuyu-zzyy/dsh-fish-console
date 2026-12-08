from sqlalchemy import or_, select
from sqlalchemy.orm import Session, aliased

from app.enums.chat import RoomKind
from app.models.chat import ContextRecord, Message, ReplyRun, Room
from app.schemas.sources import HistoryLine, Material, Turn
from .timeline import by_external


def line(m: Message) -> HistoryLine:
    return HistoryLine(m.id, m.room_id, m.seq, m.external_id, m.role, m.sender_id, m.display_name,
                       m.text, m.reply_to, m.quoted_text)


def source_material(db: Session, room: Room, message: Message, allow_memory: bool) -> tuple[Material, ...]:
    # Choose the newest revision before applying visibility; hidden or withdrawn versions suppress older text.
    revisions = select(ContextRecord).where(ContextRecord.room_id == room.id).distinct(
        ContextRecord.kind, ContextRecord.key).order_by(ContextRecord.kind, ContextRecord.key, ContextRecord.revision.desc()).subquery()
    row = aliased(ContextRecord, revisions)
    stmt = select(row).where(row.active.is_(True), row.source_seq <= message.seq,
                             or_(row.kind != "tools", row.trigger_id == message.id))
    if not allow_memory:
        stmt = stmt.where(row.kind != "memory", row.owner.is_(None))
    if room.kind == RoomKind.DIRECT:
        stmt = stmt.where(or_(row.owner == message.sender_id, (row.owner.is_(None)) & (row.kind != "memory")))
    else:
        stmt = stmt.where(row.owner.is_(None), row.kind != "memory")
    records = db.scalars(stmt.order_by(row.source_seq.desc(), row.id.desc()).limit(64))
    return tuple(Material(r.kind, r.key, r.room_id, r.owner, r.revision, r.active, r.text, r.source_seq, r.trigger_id) for r in records)


def read_turn(db: Session, run: ReplyRun, *, allow_memory: bool = False) -> Turn:
    current = db.get_one(Message, run.trigger_id)
    room = db.get_one(Room, run.room_id)
    stmt = select(Message).where(Message.room_id == room.id, Message.seq < current.seq,
                                 or_(Message.role == "assistant", Message.sender_id != room.bot_id)
                                 ).order_by(Message.seq.desc()).limit(64)
    rows = {m.external_id: m for m in db.scalars(stmt)}
    reference = current.reply_to
    upper = current.seq
    for _ in range(8):
        quoted = rows.get(reference) or by_external(db, room.id, reference)
        if not quoted or quoted.seq >= upper or (quoted.role == "user" and quoted.sender_id == room.bot_id):
            break
        rows[quoted.external_id] = quoted
        reference, upper = quoted.reply_to, quoted.seq
    return Turn(RoomKind(room.kind), line(current), tuple(line(m) for m in rows.values()), source_material(db, room, current, allow_memory))
