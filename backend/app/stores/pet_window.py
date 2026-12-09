"""Local, owner-only control of the independent desktop host."""

import fcntl
import json
import os
from pathlib import Path
import secrets
import socket
import stat
import subprocess
import sys
from time import monotonic, sleep
from app.core.config import ROOT


def private_directory(path):
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    s = path.lstat()
    if not stat.S_ISDIR(s.st_mode) or s.st_uid != os.getuid() or s.st_mode & 0o077:
        raise ValueError("桌宠目录须为当前用户私有目录")


def device_key(path, create=False):
    if create:
        private_directory(path)
        temp = path / ("key-" + secrets.token_hex(8))
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            with os.fdopen(fd, "w") as out:
                out.write(secrets.token_urlsafe(40))
            try:
                os.link(temp, path / "device.key")
            except FileExistsError:
                pass
        finally:
            temp.unlink(missing_ok=True)
    with os.fdopen(os.open(path / "device.key", os.O_RDONLY | os.O_NOFOLLOW)) as key:
        s = os.fstat(key.fileno())
        if not stat.S_ISREG(s.st_mode) or s.st_uid != os.getuid() or s.st_mode & 0o077:
            raise ValueError("桌宠凭证权限不正确")
        return key.read(128).strip()


def window_url(directory):
    path = Path(directory).resolve()
    if path in {ROOT / ".runtime/desktop", ROOT / ".runtime/emotion-preview"}:
        return "http://127.0.0.1:18764"
    if path == ROOT / ".runtime/pet5":
        return "http://127.0.0.1:18787"
    raise ValueError("未知的桌宠数据目录")


class PetWindow:
    def __init__(self, directory):
        self.directory = Path(directory)

    def authenticated(self, value):
        try:
            key = device_key(self.directory)
        except (OSError, ValueError):
            return False
        return len(key) >= 32 and secrets.compare_digest(value.encode(), key.encode())

    def request(self, action):
        with socket.socket(socket.AF_UNIX) as client:
            client.settimeout(1.5)
            client.connect(str(self.directory / "window.sock"))
            client.sendall((action + "\n").encode())
            with client.makefile("rb") as stream:
                return json.loads(stream.readline(8192))

    def status(self):
        try:
            return self.request("status")
        except (OSError, ValueError):
            return {"opened": False, "visible": False, "connected": False}

    def action(self, action):
        if sys.platform != "darwin":
            raise ValueError("桌宠窗口仅支持 macOS")
        base = window_url(self.directory)
        private_directory(self.directory)
        with (self.directory / "launch.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            try:
                return self.request(action)
            except (FileNotFoundError, ConnectionRefusedError):
                if action not in {"open", "recall"}:
                    return self.status()
            device_key(self.directory, create=True)
            with (self.directory / "host.log").open("ab") as log:
                process = subprocess.Popen(
                    [
                        sys.executable,
                        "-B",
                        str(ROOT / "scripts/desktop_pet.py"),
                        "--url", base,
                        "--directory",
                        str(self.directory),
                    ],
                    cwd=ROOT,
                    stdin=subprocess.DEVNULL,
                    stdout=log,
                    stderr=log,
                    start_new_session=True,
                    env={
                        k: os.environ[k]
                        for k in ("HOME", "PATH", "TMPDIR", "LANG", "LC_ALL", "USER")
                        if k in os.environ
                    },
                )
            until = monotonic() + 25
            while monotonic() < until:
                if process.poll() is not None:
                    break
                try:
                    state = self.request("status")
                    if state.get("ready"):
                        return self.request(action)
                except (FileNotFoundError, ConnectionRefusedError):
                    pass
                sleep(0.12)
            raise ValueError("桌宠未启动，请查看桌宠目录中的 host.log")
