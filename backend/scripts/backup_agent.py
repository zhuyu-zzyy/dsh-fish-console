"""Pair the independently running service with a consistent PostgreSQL snapshot, without a Git write."""
import argparse
from datetime import UTC, datetime
import json
import os
from pathlib import Path
import tempfile

from app.core.version import build_id, release_version
from backup_baseline import backup_postgres, checksum
from release_source import package


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--drill-result", type=Path, help="Include a checked release rehearsal")
    parser.add_argument("--historic-qq", action="store_true", help="Require the original installation's QQ run 14")
    args = parser.parse_args()
    os.umask(0o077)
    build = build_id()
    drill = json.loads(args.drill_result.read_bytes()) if args.drill_result else {}
    if args.drill_result and (drill["health"]["build"] != build or not drill["rollback_retained_new_qq_receipt"]):
        raise ValueError("Current backend does not match the rehearsed build")
    root = args.output.resolve()
    root.mkdir(parents=True, exist_ok=True)
    dest = root / datetime.now(UTC).strftime("%Y%m%dT%H%M%S%fZ")
    with tempfile.TemporaryDirectory(dir=root) as temp:
        stage = Path(temp) / "bundle"
        stage.mkdir(mode=0o700)
        package(stage / "working-source.tar.gz")
        pg = backup_postgres(stage, verify_run14=args.historic_qq or bool(drill.get("run14")))
        manifest = {"build": build, "version": release_version(), "postgres": pg,
                    "drill_sha256": checksum(args.drill_result) if args.drill_result else None,
                    "sha256": {p.name: checksum(p) for p in stage.iterdir()}}
        (stage / "manifest.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")
        stage.rename(dest)
    print(dest)


if __name__ == "__main__":
    main()
