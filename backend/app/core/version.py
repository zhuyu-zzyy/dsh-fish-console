from hashlib import sha256
from pathlib import Path
import tomllib
import sys

from .desktop_assets import desktop_files
from .memory_assets import codec_files


SCHEMA_REVISION = "0015_companion_cognition"
SERVICE_SCHEMAS = frozenset({"0009_companion_perception", "0010_emotion_engine", "0011_emotion_console", "0012_emotion_dialogue", "0013_companion_topics", "0014_companion_routing", SCHEMA_REVISION})


def release_version() -> str:
    project = Path(__file__).resolve().parents[2] / "pyproject.toml"
    if project.is_file():
        return tomllib.loads(project.read_text(encoding="utf-8"))["project"]["version"]
    from importlib.metadata import version

    return version("fish-companion-backend")


def build_id() -> str:
    """Identify server code and the dependency/migration inputs present in this distribution."""
    package = Path(__file__).resolve().parents[1]
    project = package.parent
    files = [p for p in package.rglob("*") if p.suffix in {".py", ".html", ".js", ".css"} and p.is_file()]
    files.extend(p for p in (project / "pyproject.toml", project / "uv.lock",
                             project.parent / "package.json", project.parent / "启动小肥鱼.command") if p.is_file())
    files.extend((project / "migrations").rglob("*.py"))
    optional_plugin = project / "integrations/dsh"
    files.extend(p for p in (optional_plugin / "plugin.mjs", optional_plugin / "package.json") if p.is_file())
    # A backend-only installation can serve QQ even if its optional local window assets are absent.
    files.extend(path for path in desktop_files() if path.is_file())
    files.extend(path for path in codec_files() if path.is_file())
    files.extend(project / "scripts" / name for name in ("start_monitor.py", "build_pet.py", "desktop_pet.py")
                 if (project / "scripts" / name).is_file())
    files.extend((project / "macapp").rglob("*.py"))
    files.extend((project / "macapp").rglob("*.mjs"))
    if sys.platform == "win32":
        files.extend((project / "winapp").rglob("*.py"))
    files.extend(path for path in (project / "scripts/start_companion_dev.py", project / "scripts/start_emotion_dev.py")
                 if path.is_file())
    digest = sha256()
    for path in sorted(files):
        digest.update(path.relative_to(project.parent).as_posix().encode() + b"\0")
        digest.update(sha256(path.read_bytes()).digest())
    return digest.hexdigest()
