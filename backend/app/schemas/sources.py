from dataclasses import dataclass

from app.enums.chat import RoomKind


@dataclass(frozen=True)
class HistoryLine:
    id: int
    room_id: int
    seq: int
    external_id: str
    role: str
    sender_id: str
    display_name: str
    text: str
    reply_to: str | None
    quoted_text: str | None = None


@dataclass(frozen=True)
class Material:
    kind: str
    key: str
    room_id: int
    owner: str | None
    revision: int
    active: bool
    text: str
    source_seq: int
    trigger_id: int | None = None


@dataclass(frozen=True)
class Turn:
    kind: RoomKind
    current: HistoryLine
    history: tuple[HistoryLine, ...]
    materials: tuple[Material, ...] = ()
    topic_evidence: tuple[tuple[int, str], ...] = ()
