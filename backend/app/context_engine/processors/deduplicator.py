from app.context_engine.schemas import Item


def distinct(items: list[Item]) -> list[Item]:
    return list({item.key: item for item in items}.values())
