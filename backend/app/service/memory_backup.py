"""Portable preference archives. Restoring data never grants permission to send it."""

import base64
from datetime import timedelta
from hashlib import sha256
import json
import logging
from collections import defaultdict
import re
from uuid import uuid4

from sqlalchemy import select
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, ValidationError
from app.crud import identity, memory
from app.models.memory import BackupSchedule, MemoryBackup, MemoryGrant, MemoryOrigin, Preference
from app.schemas.memory import Kind, State
from app.stores.memory_codec import ArchiveError, codec
from app.utils.clock import now


def digest(obj):
    return sha256(
        json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()


class Record(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(pattern=r"^[a-zA-Z0-9:_-]{1,160}$")
    scope: str = Field(pattern=r"^[a-zA-Z0-9:_-]{1,160}$")
    fingerprint: str = Field(pattern="^[0-9a-f]{64}$")
    kind: Kind
    value: str = Field(max_length=500)
    state: State
    version: int = Field(ge=1, le=2147483646)
    source: dict
    created: AwareDatetime
    updated: AwareDatetime


def document(p):
    return Record.model_validate(p, from_attributes=True).model_dump(mode="json")


def grant_document(g):
    return {
        "id": g.id,
        "room_id": g.room_id,
        "workspace": g.workspace,
        "principal": g.principal,
        "role": g.role,
        "generation": g.generation,
        "revision": g.revision,
        "active": g.active,
        "permissions": g.permissions,
        "since": g.since.isoformat(),
        "ended": g.ended.isoformat() if g.ended else None,
        "starts": g.starts,
    }


def snapshot(db):
    rows = [document(p) for p in db.scalars(select(Preference).order_by(Preference.id))]
    grants = [grant_document(g) for g in db.scalars(select(MemoryGrant).order_by(MemoryGrant.id))]
    origins = {o.id: o.document for o in db.scalars(select(MemoryOrigin).order_by(MemoryOrigin.id))}
    return {
        "format": "fish-independent-memory",
        "version": 3,
        "grants": grants,
        "origins": origins,
        "records": rows,
    }


def legacy_forget(scope, kind, value):
    return sha256(
        json.dumps(
            ["automatic-forgotten", scope, kind, value], ensure_ascii=False, separators=(",", ":")
        ).encode()
    ).hexdigest()


def legacy_blocked(info, row):
    if row.state == "deleted" or not info.get("scope_key"):
        return False
    if legacy_forget(info["scope_key"], row.kind, row.value) in info.get("operations", []):
        return True
    origin = row.source.get("original", {})
    evidence = origin.get("source", origin)
    if not isinstance(evidence, dict):
        evidence = origin
    return not any(
        b.get("valid_at_export")
        and (b.get("writer"), b.get("epoch")) == (evidence.get("writer"), evidence.get("epoch"))
        for b in info.get("bindings", [])
    )


def legacy_data(legacy):
    # v1/v2 include confirmed preferences and deletion proofs, never active grants.
    target = "legacy:" + digest(legacy["scope"])
    rows = []
    for r in legacy["records"]:
        rows.append(
            {
                "id": digest([target, r["id"]]),
                "scope": target,
                "fingerprint": memory.fingerprint(r["kind"], r["value"]),
                "version": r["version"],
                "kind": r["kind"],
                "value": r["value"],
                "state": "confirmed",
                "created": r["createdAt"] or legacy["generatedAt"],
                "updated": r["updatedAt"] or legacy["generatedAt"],
                "source": {
                    "type": "legacy_confirmed",
                    "original": r,
                    "scope": legacy["scope"],
                    "instance": legacy["instanceId"],
                    "origin_id": r["id"],
                    "grant_status": "archive_only",
                },
            }
        )
    for r in legacy["deleted"]:
        rows.append(
            {
                "id": digest([target, r["id"]]),
                "scope": target,
                "fingerprint": digest(["deleted", r["id"]]),
                "version": r["version"],
                "kind": "hobby",
                "value": "",
                "state": "deleted",
                "created": r["deletedAt"],
                "updated": r["deletedAt"],
                "source": {"type": "legacy_tombstone", "origin_id": r["id"], "scope": legacy["scope"]},
            }
        )
    return {"format": "legacy-confirmed", "version": legacy["version"], "grants": [], "records": rows}


def archive(db, recipient, reason):
    encoded = codec("seal", parts=snapshot(db), recipient=recipient)
    content = base64.b64decode(encoded, validate=True)
    row = MemoryBackup(
        id=uuid4().hex, created=now(), reason=reason, digest=sha256(content).hexdigest(), content=content
    )
    db.add(row)
    db.flush()
    return row


def public(row):
    return {"id": row.id, "created": row.created, "reason": row.reason, "sha256": row.digest}


def erase(row):
    row.version += 1
    row.state, row.value, row.updated = "deleted", "", now()
    row.source = {k: v for k, v in row.source.items() if k not in {"quote", "original", "value"}}


def recovery_keys(record):
    """A deletion can match either a stable ID or the same fact created on another device."""
    keys = {digest(["id", record.id]), digest(["fingerprint", record.fingerprint])}
    if record.state == "deleted":
        extra = record.source.get("deletion_keys", [])
        if not isinstance(extra, list) or not all(
            isinstance(k, str) and re.fullmatch(r"[0-9a-f]{64}", k) for k in extra
        ):
            raise ArchiveError("删除记录的关联摘要无效")
        keys.update(extra)
    return {(record.scope, key) for key in keys}


def plan_deletions(incoming, local):
    current = {id: Record.model_validate(doc) for id, doc in local.items()}
    matches = defaultdict(set)
    forgotten = set()
    for row in current.values():
        keys = recovery_keys(row)
        for key in keys:
            matches[key].add(row.id)
        if row.state == "deleted":
            forgotten.update(keys)
    writes = {}
    unchanged = 0
    for removed in (r for r in incoming if r.state == "deleted"):
        keys = recovery_keys(removed)
        ids = {id for key in keys for id in matches[key]}
        for id in ids:
            keys.update(recovery_keys(current[id]))
        forgotten.update(keys)
        changed = False
        for id in ids or {removed.id}:
            prev = current.get(id)
            if prev and prev.state == "deleted" and keys <= recovery_keys(prev):
                continue
            if prev:
                # Keep local row IDs so run evidence and prior backups still point at the tombstone.
                source = dict(prev.source if prev.state == "deleted" else removed.source)
                for field in ("original", "value", "quote"):
                    source.pop(field, None)
                source["deletion_keys"] = sorted(key for _, key in keys)
                updated = prev.model_copy(
                    update={
                        "value": "",
                        "state": "deleted",
                        "source": source,
                        "version": max(removed.version, prev.version + 1),
                        "updated": max(removed.updated, prev.updated),
                    }
                )
            else:
                updated = removed
            writes[id] = current[id] = updated
            for key in keys:
                matches[key].add(id)
            changed = True
        unchanged += int(not changed)
    return writes, forgotten, unchanged


class MemoryArchives:
    def __init__(self, sessions):
        self.sessions = sessions

    def history(self):
        with self.sessions() as db:
            timer = db.get_one(BackupSchedule, 1)
            return {
                "revision": timer.revision,
                "days": timer.days,
                "next": timer.due,
                "history": [
                    public(b)
                    for b in db.scalars(select(MemoryBackup).order_by(MemoryBackup.created.desc()))
                ],
            }

    def export(self, password):
        recipient = codec("recipient", password=password)
        with self.sessions.begin() as db:
            identity.agent(db, edit=True)
            return public(archive(db, recipient, "manual"))

    def download(self, id):
        with self.sessions() as db:
            row = db.get(MemoryBackup, id)
            if not row or sha256(row.content).hexdigest() != row.digest:
                raise ArchiveError("备份不存在或校验失败")
            return base64.b64encode(row.content).decode()

    def schedule(self, edit):
        recipient = (
            codec("recipient", password=edit.password.get_secret_value())
            if edit.days and edit.password
            else None
        )
        with self.sessions.begin() as db:
            timer = db.get_one(BackupSchedule, 1, with_for_update=True)
            if timer.revision != edit.revision or (edit.days and not recipient):
                raise ArchiveError("请刷新设置并填写备份密码")
            timer.days, timer.recipient, timer.revision = edit.days, recipient, timer.revision + 1
            timer.due = now() + timedelta(days=edit.days) if edit.days else None

    def tick(self):
        with self.sessions.begin() as db:
            timer = db.scalar(
                select(BackupSchedule)
                .where(BackupSchedule.days > 0, BackupSchedule.due <= now())
                .with_for_update(skip_locked=True)
            )
            if timer:
                identity.agent(db, edit=True)
                archive(db, timer.recipient, "scheduled")
                timer.due = now() + timedelta(days=timer.days)

    def worker(self, stop):
        while not stop.wait(30):
            try:
                self.tick()
            except Exception as error:
                logging.getLogger(__name__).error("Memory backup failed (%s)", type(error).__name__)

    def restore(self, req, commit=False):
        opened = codec("open", archive=req.archive, password=req.password.get_secret_value())
        data = opened["data"]
        if "legacy" in data:
            data = legacy_data(data["legacy"])
        if data.get("format") not in ("fish-independent-memory", "legacy-confirmed") or not isinstance(
            data.get("records"), list
        ):
            raise ArchiveError("未知备份格式")
        if data["format"] == "fish-independent-memory" and data.get("version") != 3:
            raise ArchiveError("未知独立备份版本")
        if req.mode == "full" and data["format"] == "legacy-confirmed":
            raise ArchiveError("旧备份仅含确认偏好，请合并恢复")
        try:
            incoming = [Record.model_validate(r) for r in data["records"]]
            unique = {(r.scope, r.fingerprint) for r in incoming}
            if (
                len(incoming) > 50000
                or len({r.id for r in incoming}) != len(incoming)
                or len(unique) != len(incoming)
            ):
                raise ValueError
            if any(
                (not r.value or r.fingerprint != memory.fingerprint(r.kind, r.value))
                for r in incoming
                if r.state != "deleted"
            ):
                raise ValueError
            if any(r.value for r in incoming if r.state == "deleted"):
                raise ValueError
            grants = {g["id"]: g for g in data["grants"]}
            origins = data.get("origins", {})
            if not isinstance(origins, dict) or any(not isinstance(v, dict) for v in origins.values()):
                raise ValueError
        except (KeyError, TypeError, ValueError, ValidationError):
            raise ArchiveError("偏好记录或来源校验失败") from None
        with self.sessions.begin() as db:
            identity.agent(db, edit=True)
            present = snapshot(db)
            local = {r["id"]: r for r in present["records"]}
            local_fp = {(r["scope"], r["fingerprint"]): r for r in local.values()}
            live_grants = {g["id"]: g for g in present["grants"]}
            stamp = digest([digest(data), present, req.mode])
            if commit and req.preview != stamp:
                raise ArchiveError("数据已变化，请重新预览")
            deletions, forgotten, blocked = plan_deletions(incoming, local)
            actions = list(deletions.values())
            seen = set(deletions)
            conflicts = []
            for r in incoming:
                prev = local.get(r.id)
                if prev and prev["scope"] != r.scope:
                    raise ArchiveError("相同编号的范围不同")
                current = live_grants.get(r.scope)
                saved = grants.get(r.scope)
                if current:
                    if not saved or any(
                        saved.get(k) != current[k]
                        for k in ("room_id", "workspace", "principal", "role", "generation", "since")
                    ):
                        raise ArchiveError("备份授权来源不匹配")
                if r.state == "deleted":
                    seen.add(r.id)
                    continue
                scope_info = present["origins"].get(r.scope, {})
                if (
                    forgotten.intersection(recovery_keys(r))
                    or legacy_blocked(scope_info, r)
                    or legacy_blocked(origins.get(r.scope, {}), r)
                ):
                    seen.add(r.id)
                    blocked += 1
                    continue
                alias = local_fp.get((r.scope, r.fingerprint))
                if alias and alias["id"] != r.id:
                    seen.add(alias["id"])
                    blocked += 1
                    continue
                seen.add(r.id)
                if current and (
                    not current["active"]
                    or not current["permissions"]["store"]
                    or not saved.get("active")
                ):
                    blocked += 1
                    continue
                if prev and prev == r.model_dump(mode="json"):
                    continue
                if prev:
                    conflicts.append(
                        {
                            "id": r.id,
                            "local": prev["value"],
                            "incoming": r.value,
                            "kind": r.kind,
                            "local_version": prev["version"],
                            "incoming_version": r.version,
                        }
                    )
                    if req.choices.get(r.id) != "incoming":
                        continue
                actions.append(r)
            missing = (
                [id for id, p in local.items() if id not in seen and p["state"] != "deleted"]
                if req.mode == "full"
                else []
            )
            result = {
                "preview": stamp,
                "format": data["format"],
                "records": len(incoming),
                "writes": len(actions),
                "delete_missing": len(missing),
                "retained_or_blocked": blocked,
                "conflicts": conflicts,
                "grants_activated": 0,
            }
            if not commit:
                return result
            if set(req.choices) != {c["id"] for c in conflicts}:
                raise ArchiveError("请逐项选择保留本机或采用备份")
            before = archive(db, opened["recipient"], "before_restore")
            result["before"] = public(before)
            for origin, doc in {
                **origins,
                **{k: v for k, v in grants.items() if k not in live_grants},
            }.items():
                current = db.get(MemoryOrigin, origin)
                if current is None:
                    db.add(MemoryOrigin(id=origin, document=doc))
                elif "operations" in doc:
                    current.document = {
                        **current.document,
                        "operations": sorted(
                            set(current.document.get("operations", [])) | set(doc["operations"])
                        ),
                    }
            for r in actions:
                prev = db.get(Preference, r.id)
                fields = r.model_dump()
                if prev:
                    fields["version"] = max(r.version, prev.version + 1)
                    for k, v in fields.items():
                        setattr(prev, k, v)
                else:
                    if r.scope not in live_grants and r.scope in grants:
                        fields["source"] = {**fields["source"], "archived_grant": grants[r.scope]}
                    db.add(Preference(**fields))
            for id in missing:
                erase(db.get_one(Preference, id))
            db.flush()
            touched = {r.id for r in actions} | set(missing)
            before.rollback_state = {
                "after": {id: digest(document(db.get_one(Preference, id))) for id in touched},
                "grants": digest(present["grants"]),
                "removed_by_restore": missing,
                "applied": False,
            }
            return result

    def rollback(self, id, password):
        with self.sessions.begin() as db:
            identity.agent(db, edit=True)
            backup = db.get(MemoryBackup, id, with_for_update=True)
            if not backup or not backup.rollback_state or backup.rollback_state["applied"]:
                raise ArchiveError("没有可撤销的恢复操作")
            plan = backup.rollback_state
            if digest(snapshot(db)["grants"]) != plan["grants"]:
                raise ArchiveError("授权已变化，无法撤销这次恢复")
            encoded = base64.b64encode(backup.content).decode()
            prior = codec("open", archive=encoded, password=password)["data"]
            originals = {r["id"]: Record.model_validate(r) for r in prior["records"]}
            for key, expected in plan["after"].items():
                row = db.get(Preference, key)
                if not row or digest(document(row)) != expected:
                    raise ArchiveError("恢复后已有修改，已保留新数据")
            changed = 0
            for key in plan["after"]:
                row = db.get_one(Preference, key)
                if row.state == "deleted":
                    if key not in plan.get("removed_by_restore", []):
                        continue
                    grant = db.get(MemoryGrant, row.scope)
                    if grant and (not grant.active or not grant.permissions["store"]):
                        continue
                if key in originals:
                    old = originals[key]
                    version = row.version + 1
                    for field, value in old.model_dump().items():
                        setattr(row, field, value)
                    row.version, row.updated = version, now()
                else:
                    erase(row)
                changed += 1
            backup.rollback_state = {**plan, "applied": True}
            return {"reverted": changed, "tombstones_retained": len(plan["after"]) - changed}
