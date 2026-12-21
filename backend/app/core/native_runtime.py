import os
from pathlib import Path
import shutil


def node_executable():
    if "FISH_MAC_NATIVE" in os.environ:
        path = Path(os.environ.get("FISH_NODE", ""))
        return str(path) if path.is_absolute() and path.is_file() and os.access(path, os.X_OK) else None
    return shutil.which("node", path="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin")
