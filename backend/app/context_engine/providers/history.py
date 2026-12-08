from app.context_engine.schemas import Item
from app.schemas.sources import HistoryLine, Turn


def item(line: HistoryLine, quoted: bool = False) -> Item:
    return Item(f"message:{line.id}", "history", line.text, line.seq, line=line, quoted=quoted)


def collect(turn: Turn) -> list[Item]:
    current = turn.current
    visible = [line for line in turn.history if line.room_id == current.room_id and line.seq < current.seq]
    by_external = {line.external_id: line for line in visible}
    quoted = set()
    reference = current.reply_to
    while reference in by_external and reference not in quoted and len(quoted) < 8:
        quoted.add(reference)
        reference = by_external[reference].reply_to
    return [item(line, line.external_id in quoted) for line in visible]
