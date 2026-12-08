from hashlib import sha256
from pathlib import Path


SCHEMA_REVISION = "0006_external_delegations"


def build_id() -> str:
    """Identify server code and the dependency/migration inputs present in this distribution."""
    package = Path(__file__).resolve().parents[1]
    project = package.parent
    files = [p for p in package.rglob("*") if p.suffix in {".py", ".html"} and p.is_file()]
    files.extend(p for p in (project / "pyproject.toml", project / "uv.lock") if p.is_file())
    files.extend((project / "migrations").rglob("*.py"))
    optional_plugin = project / "integrations/dsh"
    files.extend(p for p in (optional_plugin / "plugin.mjs", optional_plugin / "package.json") if p.is_file())
    digest = sha256()
    for path in sorted(files):
        digest.update(path.relative_to(project).as_posix().encode() + b"\0")
        digest.update(sha256(path.read_bytes()).digest())
    return digest.hexdigest()
