from datetime import timedelta
from concurrent.futures import ThreadPoolExecutor
import base64
import pytest
from app.models.memory import BackupSchedule
from app.schemas.memory import BackupTimer, EditPreference, RestoreRequest
from app.service.memory_backup import MemoryArchives
from app.stores.memory_codec import ArchiveError, codec
from app.utils.clock import now
from test_preference_memory import grant, setup, synthetic
from sqlalchemy import text
from alembic import command
from alembic.config import Config
from app.core.config import ROOT

PASSWORD = "only-for-synthetic-tests"


def exported(archive):
    saved = archive.export(PASSWORD)
    data = archive.download(saved["id"])
    assert base64.b64decode(data).startswith(
        b"FISHMEM\x01"
    ) and b"only-for-synthetic" not in base64.b64decode(data)
    return RestoreRequest(archive=data, password=PASSWORD)


def restore(service, req, choices=None):
    plan = service.restore(req)
    return service.restore(
        req.model_copy(update={"preview": plan["preview"], "choices": choices or {}}), True
    )


def test_cipher_integrity_planning_revisions_merge_and_rollback(database):
    _, sessions = database
    m, _ = setup(sessions, store=True, recall=True)
    a = MemoryArchives(sessions)
    old = synthetic(m)
    req = exported(a)
    with pytest.raises(ArchiveError):
        a.restore(RestoreRequest(archive=req.archive, password="wrong"))
    raw = bytearray(base64.b64decode(req.archive))
    raw[-1] ^= 1
    with pytest.raises(ArchiveError):
        a.restore(RestoreRequest(archive=base64.b64encode(raw).decode(), password=PASSWORD))
    m.change(old["id"], EditPreference(action="edit", value="更新样例", version=1))
    plan = a.restore(req)
    assert len(plan["conflicts"]) == 1
    with pytest.raises(ArchiveError):
        a.restore(req.model_copy(update={"preview": plan["preview"]}), True)
    synthetic(m, "新记录")
    with pytest.raises(ArchiveError):
        a.restore(
            req.model_copy(update={"preview": plan["preview"], "choices": {old["id"]: "incoming"}}), True
        )
    restored = restore(a, req, {old["id"]: "incoming"})
    assert m.detail(old["id"])["value"] == old["value"]
    assert a.rollback(restored["before"]["id"], PASSWORD)["reverted"] == 1
    assert m.detail(old["id"])["value"] == "更新样例"


def test_old_full_restore_keeps_tombstones_and_never_regrants(database):
    _, sessions = database
    m, _ = setup(sessions, store=True, recall=True)
    archives = MemoryArchives(sessions)
    row = synthetic(m)
    req = exported(archives)
    m.change(row["id"], EditPreference(version=1, action="delete"))
    extra = synthetic(m, "升级后偏好")
    grant(m)
    res = restore(archives, req.model_copy(update={"mode": "full"}))
    assert res["grants_activated"] == 0 and res["delete_missing"] == 1
    for r in (row, extra):
        assert m.detail(r["id"])["state"] == "deleted"
    assert not m.state()["grant"]
    assert archives.rollback(res["before"]["id"], PASSWORD)["tombstones_retained"] >= 1
    assert m.detail(row["id"])["state"] == "deleted"


def test_merge_honors_a_deletion_from_an_independent_copy(database):
    _, sessions = database
    memory, _ = setup(sessions, store=True, recall=True)
    archives = MemoryArchives(sessions)
    row = synthetic(memory)
    original = exported(archives)
    opened = codec("open", password=PASSWORD, archive=original.archive)

    def imported(record):
        pack = {**opened["data"], "records": [record]}
        return RestoreRequest(
            password=PASSWORD, archive=codec("seal", parts=pack, recipient=opened["recipient"])
        )

    source = opened["data"]["records"][0]
    other = {**source, "id": "second-device-id"}
    removed = {**other, "state": "deleted", "version": 2, "value": "", "source": {"type": "operator"}}
    first = restore(archives, imported(removed))
    assert memory.detail(row["id"])["state"] == "deleted"
    assert archives.rollback(first["before"]["id"], PASSWORD)["reverted"] == 0
    assert restore(archives, imported(removed))["writes"] == 0
    assert restore(archives, original)["writes"] == restore(archives, imported(other))["writes"] == 0
    # The old content and both record IDs must remain covered after a portable round trip.
    saved = exported(archives)
    assert restore(archives, saved)["writes"] == 0
    from app.crud.memory import fingerprint

    stale = {
        **other,
        "value": "另一设备的旧合成值",
        "fingerprint": fingerprint(other["kind"], "另一设备的旧合成值"),
    }
    assert restore(archives, imported(stale))["writes"] == 0


def test_phase5_rollback_preserves_post_upgrade_writes(database):
    _, sessions = database
    engine, _ = setup(sessions, store=True, recall=True)
    row = synthetic(engine, "保留的测试条目")
    archive = MemoryArchives(sessions)
    saved = archive.export(PASSWORD)
    before = engine.detail(row["id"])
    cfg = Config(str(ROOT / "alembic.ini"))
    with sessions.begin() as db:
        cfg.attributes["connection"] = db.connection()
        command.downgrade(cfg, "0007_desktop_pet")
        assert db.scalar(text("select count(*) from fish_preferences_saved")) == 1
        assert db.scalar(text("select count(*) from fish_memory_backups_saved")) == 1
        command.upgrade(cfg, "head")
    assert (
        engine.detail(row["id"]) == before
        and archive.history()["history"][0]["sha256"] == saved["sha256"]
    )


def test_backup_schedule_restart_and_concurrent_tick(database):
    _, sessions = database
    archive = MemoryArchives(sessions)
    archive.schedule(BackupTimer(revision=1, days=1, password=PASSWORD))
    with sessions.begin() as db:
        t = db.get_one(BackupSchedule, 1)
        t.due = now() - timedelta(seconds=1)
        assert PASSWORD not in str(t.recipient) and "wrapped" in t.recipient
    with ThreadPoolExecutor(2) as pool:
        list(pool.map(lambda _: MemoryArchives(sessions).tick(), range(2)))
    state = archive.history()
    assert len(state["history"]) == 1 and state["history"][0]["reason"] == "scheduled"
    assert (
        archive.restore(
            RestoreRequest(archive=archive.download(state["history"][0]["id"]), password=PASSWORD)
        )["records"]
        == 0
    )
