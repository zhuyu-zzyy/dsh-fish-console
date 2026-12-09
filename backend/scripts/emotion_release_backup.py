"""Pair an already running local server with its exact source, PG snapshot and sealed local settings."""
import argparse
from datetime import datetime, UTC
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile

import httpx
from app.core.config import ROOT
from backup_baseline import backup_postgres, checksum

PRIVATE = (".env", ".runtime/local.env", ".runtime/settings-token", ".runtime/phase5-memory-recovery.key",
           ".runtime/desktop/device.key", ".runtime/desktop/geometry.plist", ".runtime/desktop/appearance.json")
SEAL = """
const fs = require('node:fs'), c = require('node:crypto');
const [keyPath,dest] = process.argv.slice(1);
let key;
try { fs.writeFileSync(keyPath,c.randomBytes(32),{mode:0o600,flag:'wx'}); }
catch(e){if(e.code!=='EEXIST')throw e;}
if(fs.statSync(keyPath).mode & 0o077) throw Error('unsafe key permissions');
key=fs.readFileSync(keyPath);
const iv=c.randomBytes(12), plain=fs.readFileSync(0), cipher=c.createCipheriv('aes-256-gcm',key,iv);
const ct=Buffer.concat([cipher.update(plain),cipher.final()]);
fs.writeFileSync(dest,Buffer.concat([iv,cipher.getAuthTag(),ct]),{mode:0o600,flag:'wx'});
const saved=fs.readFileSync(dest), d=c.createDecipheriv('aes-256-gcm',key,saved.subarray(0,12));
d.setAuthTag(saved.subarray(12,28));
if(!Buffer.concat([d.update(saved.subarray(28)),d.final()]).equals(plain)) throw Error('restore validation failed');
"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="Exact runnable source tree")
    parser.add_argument("target", type=Path, help="New private recovery directory")
    args = parser.parse_args()
    target = args.target.resolve()
    if target.exists():
        raise ValueError("Recovery bundle already exists")
    os.umask(0o077)
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    health = httpx.get("http://127.0.0.1:18764/health", trust_env=False).json()
    with tempfile.TemporaryDirectory(dir=target.parent, prefix=".bundle-") as temp:
        out = Path(temp) / "bundle"
        out.mkdir(mode=0o700)
        code = ("from pathlib import Path;from release_source import package;"
                "from app.core.version import build_id;import sys;package(Path(sys.argv[1]));print(build_id())")
        build = subprocess.check_output([sys.executable,"-B","-c",code,str(out/"source.tar.gz")],
                   cwd=args.source.resolve()/"backend", env={**os.environ,"PYTHONPATH":".:scripts"}, text=True).strip()
        if build != health.get("build"):
            raise ValueError("Source fingerprint differs from the running process")
        db = backup_postgres(out)
        if db["state"]["revision"] != health.get("schema_revision"):
            raise ValueError("Source server and database schema differ")
        raw = io.BytesIO()
        with tarfile.open(fileobj=raw,mode="w:gz") as archive:
            for name in PRIVATE:
                p = ROOT / name
                if p.is_file() and not p.is_symlink():
                    archive.add(p, arcname=name, recursive=False)
        key = ROOT/".runtime/emotion-release-recovery.key"
        subprocess.run(["node","-e",SEAL,str(key),str(out/"private-settings.aesgcm")],
                       input=raw.getvalue(),check=True)
        manifest = {"created_utc":datetime.now(UTC).isoformat(),"health":health,"postgres":db,
                    "config_format":"AES-256-GCM, 12-byte IV + 16-byte tag + ciphertext",
                    "config_key_location":str(key),"sha256":{f.name:checksum(f) for f in out.iterdir()}}
        (out/"manifest.json").write_text(json.dumps(manifest,indent=2)+"\n")
        out.rename(target)
        print(target, build, db["state"]["revision"],len(db["state"]["tables"]))

if __name__ == "__main__":
    main()
