from hashlib import sha256
import json
import sqlite3
import sys

import pytest
from app.core.config import ROOT
from app.schemas.memory import RestoreRequest
from app.service.memory_backup import MemoryArchives
from app.stores.memory_codec import ArchiveError, codec

sys.path.insert(0, str(ROOT / "scripts"))
from import_memory import review, selected


def signed(x):
    return sha256(json.dumps(x, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


def legacy_db(path):
    db = sqlite3.connect(path)
    db.executescript("""
    PRAGMA user_version=17;
    CREATE TABLE memory_meta(key,value);
    CREATE TABLE session_bindings(profile,session_id,scope_key,scope_json,blocked,created_at);
    CREATE TABLE session_authorization_revisions(profile,session_id,revision);
    CREATE TABLE companion_workspace_members(profile,session_id,workspace,since_ms,withdrawn);
    CREATE TABLE companion_operations(id);
    CREATE TABLE companion_confirmed_preferences(id,user_id,scope_key,writer,epoch,source,confirmation,kind,value,quote,offset,proof,state);
    CREATE TABLE fish_backup_native(head,scope_key,id,version,created,updated);
    CREATE TABLE fish_backup_imported(scope_key,id,head,writer,epoch,record);
    CREATE TABLE fish_backup_deleted(scope_key,id,version,deleted_at,writer,epoch);
    CREATE TABLE companion_automatic_preferences(id,scope_key,writer,epoch,workspace,grant_since,source,submitted,kind,value,quote,offset,confirmation);
    """)
    logical = dict(roleId="sample-role", principalId="sample-owner", spaceId="sample-space")
    scope = {
        "profile": "desktop",
        "kind": "companion",
        "roleId": logical["roleId"],
        "principalId": logical["principalId"],
        "audience": "private",
        "spaceId": logical["spaceId"],
    }
    key = signed(scope)
    workspace = "/synthetic/workspace"
    row = dict(workspace=workspace, since=1000, autoSaveSince=2000, recallSince=3000, **logical)
    policy = {
        "config": {"enabled": True, "companionEnabled": True, "workspaceGrants": [row]},
        "pending": False,
        "fault": False,
    }
    db.executemany(
        "insert into memory_meta values (?,?)",
        [
            ("session-policy:desktop", json.dumps(policy)),
            ("fish-backup-device", "12345678-1111-4222-8333-123456789012"),
        ],
    )
    db.execute("insert into session_bindings values ('desktop','w',?,?,0,1000)", (key, json.dumps(scope)))
    db.execute("insert into session_authorization_revisions values ('desktop','w',1)")
    db.execute("insert into companion_workspace_members values ('desktop','w',?,1000,0)", (workspace,))
    proof = "a" * 64
    id = signed(
        [
            "companion-confirmed-v1",
            key,
            logical["principalId"],
            "w",
            1,
            "e",
            "c",
            "food",
            "米饭",
            "米饭",
            0,
            proof,
        ]
    )
    ts = "2026-01-02T00:00:00.000Z"
    db.execute(
        "insert into companion_confirmed_preferences values (?,?,?,'w',1,'e','c','food','米饭','米饭',0,?,'active')",
        (id, logical["principalId"], key, proof),
    )
    db.execute("insert into fish_backup_native values (?,?,?,1,?,?)", (id, key, id, ts, ts))
    db.execute("insert into fish_backup_deleted values (?,?,4,?,'w',1)", (key, "b" * 64, ts))
    db.execute(
        "insert into companion_automatic_preferences values ('auto',?,'w',1,?,1000,'automatic-evidence',4000,'hobby','样例编织','我喜欢样例编织',0,NULL)",
        (key, workspace),
    )
    db.commit()
    db.close()
    return logical


def test_sqlite_separate_preview_checked_import_and_nonexpansion(database, tmp_path):
    _, sessions = database
    p = tmp_path / "memory.sqlite"
    legacy_db(p)
    data, auto, info = review(p)
    assert (info["confirmed"], info["deleted"], len(auto), info["qq_grants"]) == (1, 1, 1, 0)
    assert len(selected(p, info["preview"], [])["records"]) == 2
    full = selected(p, info["preview"], [auto[0]["id"]])
    assert len(full["records"]) == 3
    r = full["records"][-1]
    assert (
        r["source"]["authorization"]["recallSince"] == 3000
        and r["source"]["original"]["source"] == "automatic-evidence"
    )
    assert r["state"] == "automatic" and all(r["scope"].startswith("legacy:") for r in full["records"])
    with pytest.raises(ArchiveError):
        selected(p, info["preview"], ["not-reviewed"])
    a = MemoryArchives(sessions)
    pw = "synthetic-original-format"
    packed = codec("seal", recipient=codec("recipient", password=pw), parts=full)
    req = RestoreRequest(password=pw, archive=packed)
    plan = a.restore(req)
    assert plan["writes"] == 3 and plan["grants_activated"] == 0
    applied = a.restore(req.model_copy(update={"preview": plan["preview"]}), True)
    assert applied["before"] and a.restore(req)["writes"] == 0
    db = sqlite3.connect(p)
    db.execute("update companion_workspace_members set withdrawn=1")
    db.commit()
    db.close()
    assert review(p)[1] == []
    with pytest.raises(ArchiveError):
        selected(p, info["preview"], [auto[0]["id"]])


def test_actual_v2_cipher_and_original_validator(database, tmp_path):
    import subprocess

    _, sessions = database
    logical = legacy_db(tmp_path / "src.sqlite")
    data, _, _ = review(tmp_path / "src.sqlite")
    original = next(r["source"]["original"] for r in data["records"] if r["state"] == "confirmed")
    fixture = """import fs from 'node:fs';
import {pack,sha,canonical} from '../lib/memory-backup/format.js';
import {seal,createRecipient} from '../lib/memory-backup/encryption.js';
const r=JSON.parse(fs.readFileSync(0,'utf8'));
const p=pack(r.scope,'d'.repeat(64),[r.row],[]);
if(r.version===1){const h=p['manifest.json'];delete h.instanceId;h.version=1;
 for(const m of p['memory/memories.json']){m.category=m.kind;delete m.kind;delete m.updatedAt}
 for(const name of Object.keys(p['integrity.json']))p['integrity.json'][name]=sha(canonical(p[name]));}
process.stdout.write(seal(p,await createRecipient(r.password)).toString('base64'));"""
    password = "original-format-sample"
    arch = MemoryArchives(sessions)
    for version in (2, 1):
        import shutil

        info = {"scope": logical, "row": original, "version": version, "password": password}
        encoded = subprocess.check_output(
            [shutil.which("node"), "--input-type=module", "-e", fixture],
            cwd=ROOT,
            input=json.dumps(info).encode(),
        ).decode()
        req = RestoreRequest(archive=encoded, password=password)
        plan = arch.restore(req)
        assert (
            plan["records"] == 1
            and plan["format"] == "legacy-confirmed"
            and plan["grants_activated"] == 0
        )
        with pytest.raises(ArchiveError):
            arch.restore(req.model_copy(update={"mode": "full"}))
