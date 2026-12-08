from app.schemas.sources import Material


def current_versions(records: tuple[Material, ...]) -> list[Material]:
    latest = {}
    for record in records:
        key = (record.room_id, record.kind, record.key)
        if key not in latest or latest[key].revision < record.revision:
            latest[key] = record
    return [record for record in latest.values() if record.active]
