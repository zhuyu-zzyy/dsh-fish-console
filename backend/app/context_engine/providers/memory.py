from app.context_engine.schemas import Item
from app.schemas.sources import Material


def collect(records: list[Material]) -> list[Item]:
    return [Item.from_material(r) for r in records if r.kind == "memory"]
