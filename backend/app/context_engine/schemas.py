from dataclasses import dataclass

from app.schemas.sources import HistoryLine, Material


@dataclass(frozen=True)
class Item:
    key: str
    kind: str
    text: str
    seq: int
    line: HistoryLine | None = None
    quoted: bool = False
    revision: int = 0

    @classmethod
    def from_material(cls, record: Material):
        return cls(f"{record.kind}:{record.key}", record.kind, record.text, record.source_seq, revision=record.revision)


@dataclass(frozen=True)
class ContextBundle:
    messages: list[dict[str, str]]
    trace: dict
