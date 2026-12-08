"""Explicit offline SQLite import. Only a selected local file is opened. No runtime imports this module."""

import argparse
from datetime import UTC, datetime
import base64
from getpass import getpass
import json
import os
from pathlib import Path
import sqlite3

from app.crud.memory import fingerprint
from app.service.memory_backup import digest, legacy_data, legacy_forget
from app.stores.memory_codec import ArchiveError, codec


def millis(value):
    return datetime.fromtimestamp(value / 1000, UTC).isoformat()


def read_source(path):
    db = sqlite3.connect(path.resolve(strict=True).as_uri() + "?mode=ro", uri=True)
    try:
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("PRAGMA query_only=ON")
        db.execute("BEGIN")
        if db.execute("PRAGMA user_version").fetchone()[0] != 17:
            raise ArchiveError("只支持已核实的旧库版本 17")
        return inspect_source(db)
    finally:
        db.close()


def inspect_source(db):
    # Neither transcripts nor passages/embeddings are queried.
    policies = {
        k.removeprefix("session-policy:"): json.loads(v)
        for k, v in db.execute("SELECT key,value FROM memory_meta WHERE key LIKE 'session-policy:%'")
    }
    device = db.execute("SELECT value FROM memory_meta WHERE key='fish-backup-device'").fetchone()
    operations = {r[0] for r in db.execute("SELECT id FROM companion_operations")}
    bindings = {}
    origins = {}
    for b in db.execute("""SELECT b.*,a.revision,m.workspace,m.since_ms,m.withdrawn
        FROM session_bindings b JOIN session_authorization_revisions a USING(profile,session_id)
        LEFT JOIN companion_workspace_members m USING(profile,session_id)"""):
        source = json.loads(b["scope_json"])
        if source.get("kind") != "companion" or source.get("audience") != "private":
            continue
        logical = {k: source[k] for k in ("roleId", "principalId", "spaceId")}
        scope = "legacy:" + digest(logical)
        policy = policies.get(b["profile"], {})
        cfg = policy.get("config", {})
        grants = [
            g for g in cfg.get("workspaceGrants", []) if all(g.get(k) == v for k, v in logical.items())
        ]
        explicit = [
            g
            for g in cfg.get("bindings", [])
            if g.get("sessionId") == b["session_id"] and all(g.get(k) == v for k, v in logical.items())
        ]
        group = next(
            (
                g
                for g in grants
                if g.get("workspace") == b["workspace"]
                and g.get("since") == b["since_ms"]
                and not g.get("paused")
                and not b["withdrawn"]
            ),
            None,
        )
        valid = bool(
            cfg.get("enabled")
            and cfg.get("companionEnabled")
            and not policy.get("pending")
            and not policy.get("fault")
            and not b["blocked"]
            and (explicit or group)
        )
        k = (b["scope_key"], b["session_id"], b["revision"])
        bindings[k] = (scope, logical, b["profile"], valid, group)
        meta = origins.setdefault(
            scope,
            {
                "scope": logical,
                "scope_key": b["scope_key"],
                "operations": sorted(operations),
                "bindings": [],
            },
        )
        meta["bindings"].append(
            {
                "profile": b["profile"],
                "writer": b["session_id"],
                "epoch": b["revision"],
                "valid_at_export": valid,
                "effective": b["since_ms"],
                "explicit": explicit,
                "workspace_grants": grants,
                "withdrawn": b["withdrawn"],
            }
        )
    result = {
        "format": "fish-independent-memory",
        "version": 3,
        "grants": [],
        "origins": origins,
        "records": [],
    }
    automatic = []
    blocked = 0

    def binding(row):
        return bindings.get((row["scope_key"], row["writer"], row["epoch"]))

    def portable(b, record=None, tombstone=None):
        scope, logical, _, _, _ = b
        verified = codec(
            "checkRecords",
            scope=logical,
            instance=digest(logical),
            records=[record] if record else [],
            deleted=[tombstone] if tombstone else [],
        )
        # Old rows can lack timestamps. Preserve those nulls in the evidence and use a stable sentinel for ordering.
        verified["generatedAt"] = "1970-01-01T00:00:00.000Z"
        out = legacy_data(verified)["records"][0]
        out["source"]["legacy_binding"] = origins[scope]["bindings"]
        result["records"].append(out)

    for row in db.execute("""SELECT p.*,n.id AS portable_id,n.version,n.created,n.updated
        FROM companion_confirmed_preferences p LEFT JOIN fish_backup_native n ON n.head=p.id AND n.scope_key=p.scope_key"""):
        b = binding(row)
        if not b or not b[3] or row["state"] != "active" or row["user_id"] != b[1]["principalId"]:
            blocked += 1
            continue
        if not device or not row["portable_id"]:
            raise ArchiveError("旧确认记录缺少版本或设备来源")
        source = {
            "id": row["id"],
            "device": device[0],
            "profile": b[2],
            "writer": row["writer"],
            "epoch": row["epoch"],
            "message": row["source"],
            "confirmation": row["confirmation"],
            "quote": row["quote"],
            "offset": row["offset"],
            "proof": row["proof"],
        }
        portable(
            b,
            {
                "id": row["portable_id"],
                "version": row["version"],
                "createdAt": row["created"],
                "updatedAt": row["updated"],
                "kind": row["kind"],
                "value": row["value"],
                "source": source,
            },
        )
    for row in db.execute("SELECT * FROM fish_backup_imported"):
        b = binding(row)
        if b and b[3]:
            portable(b, json.loads(row["record"]))
        else:
            blocked += 1
    for row in db.execute("SELECT * FROM fish_backup_deleted"):
        match = next((b for (s, _, _), b in bindings.items() if s == row["scope_key"]), None)
        if match:
            portable(
                match,
                tombstone={"id": row["id"], "version": row["version"], "deletedAt": row["deleted_at"]},
            )
    for row in db.execute("SELECT * FROM companion_automatic_preferences"):
        b = binding(row)
        grant = b[4] if b else None
        if (
            not b
            or not b[3]
            or not grant
            or grant.get("workspace") != row["workspace"]
            or grant["since"] != row["grant_since"]
            or not grant.get("autoSaveSince")
            or row["submitted"] <= grant["autoSaveSince"]
            or legacy_forget(row["scope_key"], row["kind"], row["value"]) in operations
        ):
            blocked += 1
            continue
        when = millis(row["submitted"])
        automatic.append(
            {
                "id": digest([b[0], row["id"]]),
                "scope": b[0],
                "kind": row["kind"],
                "value": row["value"],
                "state": "confirmed" if row["confirmation"] else "automatic",
                "version": 1,
                "created": when,
                "updated": when,
                "fingerprint": fingerprint(row["kind"], row["value"]),
                "source": {
                    "type": "legacy_workspace_intake",
                    "original": dict(row),
                    "authorization": grant,
                    "scope": b[1],
                    "source_version": None,
                },
            }
        )
    result["records"].sort(key=lambda r: r["id"])
    automatic.sort(key=lambda r: r["id"])
    return result, automatic, blocked


def review(path):
    package, automatic, blocked = read_source(path)
    return (
        package,
        automatic,
        {
            "preview": digest([package, automatic, blocked]),
            "confirmed": sum(r["state"] == "confirmed" for r in package["records"]),
            "deleted": sum(r["state"] == "deleted" for r in package["records"]),
            "automatic_ids": [r["id"] for r in automatic],
            "excluded": blocked,
            "legacy_scopes": len(package["origins"]),
            "qq_grants": 0,
        },
    )


def selected(path, preview, ids):
    package, automatic, info = review(path)
    if preview != info["preview"] or not set(ids) <= set(info["automatic_ids"]):
        raise ArchiveError("来源或选择有变化，请重新预览")
    package["records"].extend(r for r in automatic if r["id"] in ids)
    return package


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("file", type=Path)
    p.add_argument(
        "--review-file", type=Path, help="Optional private evidence preview, created exclusively"
    )
    p.add_argument("--accept-preview")
    p.add_argument("--allow-automatic", action="append", default=[])
    p.add_argument("--output", type=Path)
    args = p.parse_args()
    os.umask(0o077)
    package, automatic, info = review(args.file)
    if args.review_file:
        with args.review_file.open("x") as target:
            json.dump(
                {"confirmed_and_deleted": package["records"], "separate_workspace_intake": automatic},
                target,
                ensure_ascii=False,
                indent=2,
            )
    if args.output:
        package = selected(args.file, args.accept_preview, args.allow_automatic)
        pwd = getpass("新加密备份密码：")
        encoded = codec("seal", parts=package, recipient=codec("recipient", password=pwd))
        with args.output.open("xb") as target:
            target.write(base64.b64decode(encoded, validate=True))
    print(json.dumps(info, ensure_ascii=False))


if __name__ == "__main__":
    main()
