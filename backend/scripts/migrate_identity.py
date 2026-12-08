"""Explicit, one-time import of v7 roles, home metadata and the historical grant ledger."""
import argparse
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import sqlite3

from app.core.config import configuration, database_url
from app.core.db import connect
from app.crud import identity
from app.models.identity import LegacyImport, Role, RoleVersion, Workspace
from app.schemas.identity import RoleContent
from app.crud.agent_settings import save_version


SOURCE = "console-v7-desktop"


def encoded(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()


def checksum(value):
    return hashlib.sha256(encoded(value)).hexdigest()


def export(roles, grants, home, output):
    config = json.loads(roles.read_text())
    memory = json.loads(grants.read_text())
    if config["version"] != 7 or memory["version"] != 1:
        raise ValueError("Unsupported source version")
    with closing(sqlite3.connect(home.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        row = db.execute("SELECT value FROM companion_home WHERE id=1").fetchone()
    choice = json.loads(row[0]) if row else {"rooms": [], "active": "", "last": "", "revision": 0}
    # Old grants, sessions and channel identifiers are provenance only. The old home grant is a capability.
    home_fields = ("active", "last", "revision", "rooms")
    grant_fields = ("version", "enabled", "bindings", "workspaceGrants", "companionEnabled")
    document = {"config": config, "home": {k: choice.get(k) for k in home_fields},
                "memory": {k: memory[k] for k in grant_fields if k in memory}}
    with output.open("xb") as stream:
        stream.write(encoded(document))


def content(role):
    private = role["privateChat"]
    return RoleContent(label=role["label"], self_name=role["selfName"], owner_name=role["ownerName"],
                       persona=role["persona"], enabled=role.get("enabled", True),
                       private_enabled=private["enabled"], private_name=private["ownerName"],
                       private_persona=private["persona"]).model_dump()


def home_from(source):
    home = source["home"]
    key = home["active"] or home["last"]
    if not key:
        return None, False
    room = next(r for r in home["rooms"] if r["key"] == key)
    return room, bool(home["active"] and room["ready"])


def migrate(db, source):
    config = source["config"]
    control = identity.agent(db, edit=True)
    existing = db.get(LegacyImport, SOURCE)
    if existing:
        if existing.digest != checksum(source):
            raise ValueError("Source has changed since the original import")
        return
    if config["version"] != 7 or source["memory"]["version"] != 1:
        raise ValueError("Unsupported source version")
    room, active = home_from(source)
    records = {}
    for raw in config["roles"]:
        role_id = raw["id"]
        if role_id in records:
            raise ValueError("Duplicate source role")
        role = db.get(Role, role_id)
        if role and (role.revision != 1 or db.get_one(RoleVersion, (role_id, 1)).origin != "initial"):
            raise ValueError("An edited role already owns this ID")
        if not role:
            role = Role(id=role_id, revision=0)
            db.add(role)
            db.flush()
        version = save_version(db, role, content(raw), SOURCE)
        private = raw["privateChat"]
        records[role_id] = {"revision": version.revision,
                            "legacy_role_revision": checksum([role_id,raw["selfName"],raw["ownerName"],raw["persona"]])[:16],
                            "legacy_private_revision": checksum([role_id,raw["selfName"],raw["ownerName"],private["enabled"],
                                                                 private["ownerName"],private["persona"],private["bili"],private["qq"]])[:16],
                            "legacy_targets": {k: private[k] for k in ("localSessions","bili","qq") if k in private}}
    selected = room["roleId"] if room else config["roles"][0]["id"]
    if selected not in records:
        raise ValueError("Home references an unknown role")
    control.role_id = selected
    control.name = next(r["selfName"] for r in config["roles"] if r["id"] == selected)
    control.revision += 1
    home = db.get_one(Workspace, control.home_workspace_id)
    home.enabled = active
    if room:
        home.name = Path(room["workspace"]).name or home.name
    scope = {"roles": records, "config_version": config["version"], "legacy_home": source["home"],
             "workspace_roles": config["bindings"]["workspaces"], "local_memory_only": source["memory"]}
    db.add(LegacyImport(source=SOURCE, digest=checksum(source), scope=scope))


def verify(db, source):
    saved = db.get_one(LegacyImport, SOURCE)
    if (saved.digest != checksum(source) or saved.scope["local_memory_only"] != source["memory"]
            or saved.scope["legacy_home"] != source["home"]):
        raise ValueError("Source scope or digest differs")
    for role in source["config"]["roles"]:
        number = saved.scope["roles"][role["id"]]["revision"]
        if db.get_one(RoleVersion, (role["id"], number)).document != content(role):
            raise ValueError("Imported role differs from the source")
    return {"roles": len(source["config"]["roles"]), "local_grants": len(source["memory"].get("workspaceGrants", [])),
            "source_sha256": saved.digest}


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    write = actions.add_parser("export")
    for key in ("roles", "grants", "home", "output"):
        write.add_argument("--" + key, type=Path, required=True)
    for name in ("apply", "verify"):
        actions.add_parser(name).add_argument("input", type=Path)
    args = parser.parse_args()
    if args.action == "export":
        export(args.roles, args.grants, args.home, args.output)
        return
    source = json.loads(args.input.read_bytes())
    engine, sessions = connect(database_url(configuration()))
    try:
        with sessions.begin() as db:
            if args.action == "apply":
                migrate(db, source)
            result = verify(db, source)
        print(json.dumps(result))
    finally:
        engine.dispose()


if __name__ == "__main__":
    main()
