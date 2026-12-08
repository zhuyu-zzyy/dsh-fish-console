from app.enums.chat import RoomKind
from app.schemas.sources import Material, Turn


def visible(record: Material, turn: Turn) -> bool:
    m = turn.current
    if record.room_id != m.room_id or record.source_seq > m.seq:
        return False
    if record.kind == "memory":
        return turn.kind == RoomKind.DIRECT and record.owner == m.sender_id
    if record.owner is not None and (turn.kind != RoomKind.DIRECT or record.owner != m.sender_id):
        return False
    return record.kind != "tools" or record.trigger_id == m.id
