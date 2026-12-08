import re

from app.context_engine.schemas import Item


def terms(text: str) -> set[str]:
    words = set(re.findall(r"[a-z0-9]+", text.lower()))
    for run in re.findall(r"[\u3400-\u9fff]+", text):
        words.update(run[i:i + 2] for i in range(max(1, len(run) - 1)))
    return words


def rank(items: list[Item], query: str) -> list[Item]:
    query_terms = terms(query)
    recent = {i.key for i in sorted((i for i in items if i.line), key=lambda i: -i.seq)[:4]}

    def priority(i: Item):
        overlap = len(query_terms & terms(i.text))
        return (i.quoted, i.key in recent, min(overlap, 8), i.seq)

    return sorted(items, key=priority, reverse=True)
