"""Read-only package regression and synthetic 0012/0015 compatibility check on macOS."""
import argparse
from collections import Counter
from contextlib import contextmanager
from datetime import datetime
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
from xml.etree import ElementTree

PROJECT = Path(__file__).resolve().parents[2]
DEV = PROJECT.parent / "dev"
EVIDENCE = DEV / "macos-acceptance"
BASE = DEV / "companion-acceptance/20261214-rc1/evidence"
ORIGINAL = PROJECT
LEGACY = ORIGINAL / "backups/emotion-release/20261209-v1.1.2-final/source.tar.gz"
LEGACY_SHA = "c922fc71f61e725a43b79e7fc6919de4df536d48b183a834fd01f7713a485dd0"
CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def manifest(folder):
    files = {}
    for file in sorted(folder.rglob("*")):
        if file.is_symlink():
            raise ValueError(f"Unexpected link in payload: {file.name}")
        if file.is_file():
            if ".env" in file.parts or ".runtime" in file.parts or file.suffix in {".key", ".dump", ".sqlite"}:
                raise ValueError("Private files in staged payload")
            files[str(file.relative_to(folder))] = digest(file)
    return files


def save(path, content):
    path.write_text(json.dumps(content, indent=2, ensure_ascii=False) + "\n")


def copy(src, target):
    if src.is_symlink():
        raise ValueError(f"Input link not allowed: {src.name}")
    target.parent.mkdir(parents=True, exist_ok=True)
    if src.is_dir():
        shutil.copytree(src, target, symlinks=True,
                        ignore=shutil.ignore_patterns(".*", "__pycache__", "*.pyc"))
    else:
        shutil.copy2(src, target)


def stage(work, app, drill, legacy):
    """Copy only the packaged app resources and verified fixture files into private temp."""
    release = work / "current"
    if app:
        resources = app / "Contents/Resources"
        runtime = resources / "Runtime"
        copy(resources / "Core", release)
    else:
        sys.path.insert(0, str(PROJECT / "backend"))
        from scripts.release_source import app_files as core_files
        version = json.loads((PROJECT / "package.json").read_text())["version"]
        runtime = EVIDENCE / "main-dev" / version / "Runtime"
        for path in (*core_files(), PROJECT / "package.json"):
            copy(path, release / path.relative_to(PROJECT))
    pristine = manifest(release)
    baseline = json.loads((EVIDENCE / "1.3.0a0/source-inventory.json").read_text())["included"]
    # Pin the replacement scene cases and keep every unrelated frozen fixture.
    baseline.update({
        "backend/scripts/import_desktop.py": "b24ed10c578829415b1cc867def4a41f9003a0dc10fd59d1952697481d5e06ae",
        "test/avatar.test.js": "f7c7e915ae727d87aadd6a63398ae169aaa8c6e00a5cba71784bceb686621e55",
        "test/idle-scenes.test.js": "95fc155abb2978532f8b7d1af95d5b01ea4f165f6a1aeb7d4544bce76c13495f",
        "backend/tests/test_desktop.py": "2c874df6bb0c698edd7b7fafa9b450c224f353d4fcf2afc11b7be88f13b542ec",
        "backend/tests/test_desktop_import.py": "e3e2974956dae126d2fe845899117f83187e45f5293a89c5f3043725cd903dbb",
        "backend/tests/test_pet_expressions.py": "26d3a2b5cbc3d018c3bda06a6d5e75ce83cb3797a8d1922e64a2b84fecfacd91",
        "backend/tests/test_emotion_life.py": "958205165f660b62f87c04bc702f6b483bb0f39d8a3310b48eb82c3f6880ed34",
        "backend/tests/test_scene_removal.py": "9419d9a2184c8f856e83227b608127f80b574fb0ef1495ee33405e7657a11f6e",
    })
    baseline["backend/scripts/start_monitor.py"] = "a6b226600419c3422103ee63df53d3fd0254692068796ef1461f79562116ad16"
    extra = ["backend/tests/conftest.py", "test/idle-scenes.test.js", "test/avatar.test.js",
             "backend/scripts/start_monitor.py", "backend/scripts/import_desktop.py",
             "backend/scripts/import_memory.py"]
    extra.extend(sorted(str(path.relative_to(PROJECT)) for path in (PROJECT / "backend/tests").glob("test_*.py")))
    for rel in extra:
        if digest(PROJECT / rel) != baseline[rel] or (release / rel).exists():
            raise ValueError(f"Fixture baseline mismatch: {rel}")
        copy(PROJECT / rel, release / rel)
    qa = work / "qa"
    for rel in ("py.py", "_pytest", "pytest", "pluggy", "iniconfig", "pygments", "packaging", "greenlet", "playwright"):
        folder = EVIDENCE / "dev-tools/site"
        if rel in ("greenlet", "playwright"):
            folder = Path(os.environ.get("FISH_BROWSER_QA", EVIDENCE / "dev-tools/browser"))
        copy(folder / rel, qa / rel)
        for dist in folder.glob(f"{rel}-*.dist-info"):
            copy(dist, qa / dist.name)
    if drill:
        if digest(legacy) != LEGACY_SHA:
            raise ValueError("Wrong 1.1.2 source archive")
        with tarfile.open(legacy) as bundle:
            if any(not (m.isfile() or m.isdir()) or m.name.startswith("/") or
                   {"..", ".env", ".runtime", ".venv"} & set(Path(m.name).parts)
                   for m in bundle.getmembers()):
                raise ValueError("Unsafe historical source")
            bundle.extractall(work / "previous", filter="data")
        manifest(work / "previous")
        copy(Path(__file__).with_name("data_drill.py"), work / "data_drill.py")
    return runtime, pristine, extra


def app_files(app, checksum):
    files = manifest(app)
    if checksum is None:
        checksum = app.parent / "app.sha256"
    listed = {line[66:]:line[:64] for line in checksum.read_text().splitlines() if line}
    if listed != files:
        raise ValueError("Application files do not match app.sha256")
    return {"files":len(files), "app_sha256":digest(checksum)}


def profile(work, evidence):
    deny = [ORIGINAL, DEV / "companion-acceptance", Path.home() / ".dsh",
            Path.home() / "Library/Application Support/FishCompanionRC",
            Path.home() / "Library/Application Support/FishCompanionMacDev",
            Path.home() / "Library/Application Support/FishCompanionMainDev",
            Path.home() / "Library/Application Support/FishCompanion",
            Path.home() / "Library/Application Support/小肥鱼", Path.home() / ".ssh",
            Path.home() / ".aws", Path.home() / ".codex", Path.home() / "Library/Keychains"]
    quote = lambda p: json.dumps(str(p), ensure_ascii=False)
    rules = " ".join(f"(subpath {quote(p)})" for p in deny)
    return f"""(version 1)
(allow default)
(deny network*)
(allow network* (subpath {quote(work)}))
(allow network-inbound (local unix-socket))
(deny file-read* file-write* {rules})
(deny file-write* (subpath {quote(DEV.parent)}))
(allow file-write* (subpath {quote(evidence)}))
(deny process-exec (literal "/usr/sbin/screencapture") (literal "/usr/bin/security")
  (subpath "/Applications/DeepSeek Harness.app"))
"""


class Fixture:
    def __init__(self, work, out, runtime):
        self.work, self.out = work, out
        self.backend = work / "current/backend"
        self.bin = runtime / "bin"
        self.py = self.bin / "python3"
        for d in ("home", "tmp", "socket"):
            (work / d).mkdir(mode=0o700)
        self.env = dict(HOME=str(work/"home"), TMPDIR=str(work/"tmp")+"/",
                        PATH=str(self.bin)+":/usr/bin:/bin", LANG="en_US.UTF-8",
                        PYTHONNOUSERSITE="1", PYTHONDONTWRITEBYTECODE="1",
                        PYTEST_DISABLE_PLUGIN_AUTOLOAD="1",
                        FISH_TEST_CHROME=CHROME, PGHOST=str(work/"socket"),
                        PGPORT=str(36000+secrets.randbelow(22000)), PGUSER="fish_drill",
                        PGDATABASE="postgres", PGCONNECT_TIMEOUT="3")
        self.sandbox = out / "isolation.sb"
        self.sandbox.write_text(profile(work, out))

    def native(self):
        return {"FISH_MAC_NATIVE":"1", "FISH_NODE":str(self.bin/"node")}

    def run(self, *args, log, cwd=None, env=None, timeout=300):
        cwd = cwd or self.backend
        pythonpath = os.pathsep.join(map(str, [cwd, cwd/"tests", cwd/"scripts", self.work/"qa"]))
        sandbox = self.sandbox
        if env and "FISH_MAC_NATIVE" in env:
            sandbox = self.out / "native.sb"
            sandbox.write_text(self.sandbox.read_text() + '(deny process-exec (subpath "/opt/homebrew") (subpath "/usr/local"))\n')
        with (self.out / log).open("w") as f:
            subprocess.run(["/usr/bin/sandbox-exec", "-f", sandbox, *args], cwd=cwd, timeout=timeout,
                           stdin=subprocess.DEVNULL, stdout=f, stderr=subprocess.STDOUT, check=True,
                           env={**self.env, "PYTHONPATH":pythonpath, **(env or {})})

    def pristine(self, app):
        root = app / "Contents/Resources/Core/backend"
        self.run(self.py, "-B", "-c", """
import json, os, subprocess
from pathlib import Path
from app.core.version import build_id, release_version, SCHEMA_REVISION
from app.core.native_runtime import node_executable
node = Path(node_executable())
assert node == Path.cwd().parents[1]/'Runtime/bin/node'
print(json.dumps(dict(build=build_id(),version=release_version(),schema=SCHEMA_REVISION,
                      node=subprocess.check_output([node,"--version"],text=True).strip()),indent=2))
""", cwd=root, env=self.native(), log="package.json")
        return json.loads((self.out/"package.json").read_text())

    @contextmanager
    def postgres(self):
        pg = self.work / "data"
        opts = shlex.join(["-k", self.env["PGHOST"], "-p", self.env["PGPORT"], "-c", "listen_addresses="])
        self.run(self.bin / "initdb", "-D", pg, "-U", "fish_drill", "--no-locale", "--encoding=UTF8",
                 "--auth-local=trust", "--auth-host=reject", log="initdb.log")
        try:
            self.run(self.bin / "pg_ctl", "-D", pg, "-o", opts, "-l", self.out/"postgres.log",
                     "-w", "start", log="start.log")
            self.run(self.py, "-B", "-c", f"""
from pathlib import Path
import errno, json, os, socket, sys
import psycopg, sqlalchemy, pydantic, fastapi, pytest, importlib.metadata
from app.core.version import SCHEMA_REVISION, build_id, release_version
assert not any(k in os.environ for k in ("DATABASE_URL","PGPASSWORD","QQ_APP_SECRET","LLM_API_BASE","MOONSHOT_API_KEY"))
with socket.socket() as test:
    assert test.connect_ex(("127.0.0.1",1)) in (errno.EPERM,errno.EACCES)
try:
    os.stat({str(ORIGINAL)!r})
except PermissionError: pass
else: raise RuntimeError("Production tree not blocked")
with psycopg.connect("") as conn:
    pg = conn.execute("SELECT current_setting('data_directory'),current_setting('listen_addresses'),inet_server_addr(),current_user,current_setting('server_version')").fetchone()
    assert pg[:4]==({str(pg)!r}, "", None, "fish_drill"), pg
assert SCHEMA_REVISION=="0015_companion_cognition"
print(json.dumps(dict(legacy_tree_blocked=True,external_network_blocked=True,db_unix_only=True,db_version=pg[4],
    python=sys.version,tests_from_temporary_copy=True,build_with_legacy_helpers=build_id(),version=release_version(),
    schema=SCHEMA_REVISION,python_packages={{p:importlib.metadata.version(p) for p in ("psycopg","pytest","playwright","SQLAlchemy","fastapi","pydantic")}}),indent=2))
""", log="isolation.json")
            yield
        finally:
            if (pg / "postmaster.pid").is_file():
                self.run(self.bin/"pg_ctl", "-D", pg, "-m", "fast", "-w", "stop", log="stop.log")

    def fresh(self, name):
        self.run(self.bin/"createdb", name, log=f"createdb-{name}.log")
        return {"FISH_TEST_DATABASE_URL":f"postgresql+psycopg://fish_drill@/{name}?host={self.env['PGHOST']}&port={self.env['PGPORT']}"}

    def suite(self):
        print("render + context + 329 + scene removal", flush=True)
        self.run(self.bin/"node", "--test", "test/avatar.test.js", "test/idle-scenes.test.js",
                 cwd=self.backend.parent, log="render.log")
        lines = (self.out / "render.log").read_text()
        assert all(f"{key} {value}" in lines for key, value in
                   (("tests",20),("pass",20),("fail",0),("cancelled",0),("skipped",0),("todo",0)))
        self.run(self.py, "-B", "-m", "app.context_engine.evaluation.runner", log="context.json")
        context = json.loads((self.out / "context.json").read_text())
        assert len(context)==3 and context == json.loads((BASE/"context.json").read_text())
        self.run(self.py, "-B", "-m", "pytest", "-vv", "-p", "no:cacheprovider", "--tb=short",
                 "--junitxml", self.out/"backend.xml", "tests", env=self.fresh("regression"), log="backend.log",
                 timeout=900)
        def labels(xml):
            rows = list(ElementTree.parse(xml).iter("testcase"))
            assert all(not any(n.tag in {"error","failure","skipped"} for n in row) for row in rows)
            return Counter((row.attrib["classname"], re.sub(r"\[[a-f0-9]{64}\]$", "[build]", row.attrib["name"]))
                           for row in rows)
        previous = labels(BASE/"packaged/backend.xml")
        assert sum(previous.values()) == 329
        expected = previous.copy()
        for name in ("catalog_and_daytime", "read_only_repair_and_next_save",
                     "legacy_modes_are_idempotent", "live_and_preview_reject_retired_scenes_without_mutation"):
            expected[("tests.test_scene_removal", "test_" + name)] += 1
        assert labels(self.out/"backend.xml") == expected
        # The old suite tests legacy launcher/port semantics. Verify Node consumers a
        # second time with packaged flags and the system package manager blocked.
        self.run(self.py, "-B", "-m", "pytest", "-vv", "-p", "no:cacheprovider", "--tb=short",
                 "--junitxml", self.out/"native-node.xml", "tests/test_memory_archives.py",
                 "tests/test_memory_legacy.py",
                 "tests/test_companion_scheduler.py::test_natural_appointment_only_bound_owner_cancel_and_switch",
                 env={**self.fresh("native_node"), **self.native()}, log="native-node.log")
        native = list(ElementTree.parse(self.out/"native-node.xml").iter("testcase"))
        assert len(native)==8 and all(not any(n.tag in {"error","failure","skipped"} for n in row) for row in native)
        return {"backend":sum(expected.values()), "skipped":0, "preserved_rc1_test_ids":329, "context":3, "render":20,
                "additional_native_node_rechecks":len(native)}

    def drill(self):
        print("0012 → 0015 → 0012 + legacy writer → 0015", flush=True)
        env = self.fresh("rehearsal")
        # Only the historical writer sees the historical source tree on PYTHONPATH.
        for step in ("seed", "upgrade", "legacy", "verify"):
            old = step in {"seed","legacy"}
            flags = {} if old else self.native()
            self.run(self.py, "-B", self.work/"data_drill.py", step, self.out,
                     cwd=self.work/"previous/backend" if old else self.backend,
                     env={**env, **flags}, log=f"drill-{step}.log")
        return json.loads((self.out/"drill.json").read_text())


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--app", type=Path, help="Check a packaged Core and Runtime instead of the source tree")
    cli.add_argument("--manifest", type=Path, help="Original app.sha256 (default: next to .app)")
    cli.add_argument("--only", choices=("suite","drill"))
    cli.add_argument("--legacy", type=Path, default=LEGACY, help="Unchanged 1.1.2 source.tar.gz")
    args = cli.parse_args()
    if not __debug__ or sys.platform != "darwin":
        raise RuntimeError("Use macOS with Python assertions enabled")
    os.umask(0o077)
    started = time.monotonic()
    out = EVIDENCE / "data-drill" / (datetime.now().strftime("%Y%m%d-%H%M%S-") + secrets.token_hex(3))
    out.mkdir(mode=0o700, parents=True)
    print(out, flush=True)
    app = args.app.resolve() if args.app else None
    summary = {"tested":str(app or PROJECT), "passed":False, "mode":args.only or "both"}
    with tempfile.TemporaryDirectory(dir="/private/tmp", prefix="fc13-") as scratch:
        work = Path(scratch)
        if app:
            summary["app"] = app_files(app, args.manifest)
        runtime, valid, helpers = stage(work, app, args.only!="suite", args.legacy)
        summary["legacy_source_sha256"] = LEGACY_SHA if args.only!="suite" else None
        summary["legacy_qa_files"] = helpers
        summary["pristine_core_sha256"] = sha256(json.dumps(valid,sort_keys=True).encode()).hexdigest()
        summary["runtime_bin_sha256"] = manifest(runtime/"bin")
        summary["runtime_checksums"] = digest(runtime/"SHA256SUMS")
        summary["test_driver_sha256"] = digest(Path(__file__))
        summary["data_worker_sha256"] = digest(work/"data_drill.py") if args.only!="suite" else None
        save(out/"summary.json", summary)
        target = Fixture(work, out, runtime)
        if app:
            summary["binary"] = target.pristine(app)
        with target.postgres():
            if args.only!="drill":
                summary["suite"] = target.suite()
                save(out/"summary.json", summary)
            if args.only!="suite":
                summary["drill"] = target.drill()
        assert all(digest(work/"current"/rel) == value for rel,value in valid.items())
        if app:
            assert manifest(app/"Contents/Resources/Core") == valid
            assert summary["app"] == app_files(app, args.manifest)
        assert summary["runtime_bin_sha256"] == manifest(runtime/"bin")
    summary.update(passed=True, temporary_cluster_stopped_and_removed=not work.exists(),
                   seconds=round(time.monotonic()-started, 3))
    save(out/"summary.json", summary)
    print("PASS", out, summary["seconds"], flush=True)


if __name__ == "__main__":
    main()
