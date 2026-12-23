import os
from pathlib import Path
import shutil


def native_environment(**values):
    env = {"PATH": os.defpath, **values}
    if os.name == "nt":
        env["SystemRoot"] = os.environ["SystemRoot"]
    return env


def node_executable():
    if "FISH_MAC_NATIVE" in os.environ or os.name == "nt" and "FISH_NODE" in os.environ:
        path = Path(os.environ.get("FISH_NODE", ""))
        return str(path) if path.is_absolute() and path.is_file() and os.access(path, os.X_OK) else None
    if os.name == "nt":
        return shutil.which("node.exe")
    return shutil.which("node", path="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin")
