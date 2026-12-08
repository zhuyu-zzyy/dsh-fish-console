from hashlib import sha256
from pathlib import Path


SCHEMA_REVISION = "0003_monitor_sessions"


def build_id() -> str:
    """Identify the server sources in both Git checkouts and exported archives."""
    package = Path(__file__).resolve().parents[1]
    digest = sha256()
    for path in sorted(package.rglob("*")):
        if path.suffix in {".py", ".html"} and path.is_file():
            digest.update(path.relative_to(package).as_posix().encode() + b"\0")
            digest.update(sha256(path.read_bytes()).digest())
    return digest.hexdigest()
