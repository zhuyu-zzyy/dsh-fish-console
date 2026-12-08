from dataclasses import replace

from app.context_engine.schemas import Item


def shorten(item: Item, limit: int = 480) -> Item:
    if len(item.text) <= limit:
        return item
    edge = limit // 2
    return replace(item, text=item.text[:edge] + "〔中段省略〕" + item.text[-edge:])
