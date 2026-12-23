"""Local, owner-only control of the independent desktop host."""

import hmac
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


MAC_ENV = (
    "FISH_MAC_DESKTOP", "FISH_MAC_NATIVE", "FISH_MAC_PORT", "FISH_MAC_SOCKET_DIR",
    "FISH_MAC_BACKEND_SOCKET", "FISH_MAC_ACTIONS", "FISH_MAC_PARENT", "FISH_MAC_LOCAL_ONLY",
)


def mac_profile():
    # Reject incomplete app launches as well as wrong data directories. A packaged
    # renderer must never fall through to a legacy fixed port or the build toolchain.
    return any(key in os.environ for key in MAC_ENV)


def private_directory(path):
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    s = path.lstat()
    if not stat.S_ISDIR(s.st_mode) or s.st_uid != os.getuid() or s.st_mode & 0o077:
        raise ValueError("桌宠目录须为当前用户私有目录")


def device_key(path, create=False):
    if sys.platform == "win32":
        from app.core.win_vault import protect
        path = Path(path)
        if create:
            path.mkdir(parents=True, exist_ok=True)
        key = path / "device.dpapi"
        if path.resolve() != path.absolute() or key.is_symlink():
            raise ValueError("设备目录无效")
        if create and not key.exists():
            data = protect(secrets.token_urlsafe(40).encode())
            try:
                with key.open("xb") as writer:
                    writer.write(data)
            except FileExistsError:
                pass
        if key.stat().st_size > 2048:
            raise ValueError("设备密钥无效")
        return protect(key.read_bytes(), True).decode("ascii")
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
    if mac_profile():
        root = Path(os.environ.get("FISH_MAC_DESKTOP", ""))
        port = int(os.environ.get("FISH_MAC_PORT", "0"))
        if (not root.is_absolute() or root.is_symlink() or path not in
                {root.resolve(), root.resolve().with_name("emotion-preview")}
                or not 1024 < port <= 65535 or port in (18764, 18801)):
            raise ValueError("桌宠与当前应用的本机配置不匹配")
        # This is only the HTTP Host header. All app requests use a private UDS.
        return f"http://127.0.0.1:{port}"
    if path in {ROOT / ".runtime/desktop", ROOT / ".runtime/emotion-preview"}:
        return "http://127.0.0.1:18764"
    if path == ROOT / ".runtime/pet5":
        return "http://127.0.0.1:18787"
    if path == ROOT / ".runtime/companion2":
        return "http://127.0.0.1:18796"
    if path == ROOT / ".runtime/companion3":
        return "http://127.0.0.1:18797"
    if path == ROOT / ".runtime/companion4":
        return "http://127.0.0.1:18798"
    if path in {ROOT / ".runtime/rc1", ROOT / ".runtime/rc1-preview"}:
        return "http://127.0.0.1:18801"
    raise ValueError("未知的桌宠数据目录")


def mac_socket(key):
    path = Path(os.environ.get(key, ""))
    if not path.is_absolute() or path.is_symlink():
        raise ValueError("缺少安全的本机通信路径")
    private_directory(path.parent)
    return path


def control_socket(directory):
    if not mac_profile():
        return directory / "window.sock"
    window_url(directory)
    root = Path(os.environ.get("FISH_MAC_SOCKET_DIR", ""))
    if not root.is_absolute():
        raise ValueError("未设置桌宠通信目录")
    private_directory(root)
    return root / (directory.name + ".sock")


def control_mac(key, challenge, message):
    return hmac.digest(key.encode(), challenge + message, "sha256").hex().encode()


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
        if sys.platform == "win32":
            # Windows live control is provided only by the injected Device.
            raise FileNotFoundError("未连接 Windows 桌宠宿主")
        if "\n" in action or "\r" in action:
            raise ValueError("仅允许单条桌宠命令")
        with socket.socket(socket.AF_UNIX) as client:
            client.settimeout(1.5)
            client.connect(str(control_socket(self.directory)))
            body = (action + "\n").encode()
            with client.makefile("rb") as stream:
                if mac_profile():
                    key = device_key(self.directory)
                    challenge = stream.readline(34)
                    if len(challenge) != 33 or len(key) < 32:
                        raise ValueError("桌宠凭证不匹配")
                    client.sendall(control_mac(key, challenge, body) + b" " + body)
                    mac, _, payload = stream.readline(16384).partition(b" ")
                    if not secrets.compare_digest(mac, control_mac(key, challenge, b"result " + payload)):
                        raise ValueError("无法验证桌宠响应")
                    return json.loads(payload)
                client.sendall(body)
                return json.loads(stream.readline(8192))

    def status(self):
        try:
            return self.request("status")
        except (OSError, ValueError):
            return {"opened": False, "visible": False, "connected": False}

    def routing_presence(self):
        try:
            result = self.request("presence")
            return result.get("desktop", "unknown") if isinstance(result, dict) else "unknown"
        except (FileNotFoundError, ConnectionRefusedError):
            return "offline"
        except (OSError, ValueError):
            return "unknown"

    def confirms_input(self, digest):
        try:
            return self.request("verifyChat " + digest).get("confirmed") is True
        except (OSError, ValueError):
            return False

    def action(self, action):
        if sys.platform != "darwin":
            raise ValueError("桌宠窗口仅支持 macOS")
        import fcntl
        base = window_url(self.directory)
        private_directory(self.directory)
        with (self.directory / "launch.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            try:
                state = self.request(action)
                if mac_profile() and action == "close":
                    # The acknowledgement precedes renderer teardown. Serialize
                    # immediate "close → show" until the old helper has left.
                    with (self.directory / "host.lock").open("a") as host:
                        deadline = monotonic() + 4
                        while True:
                            try:
                                fcntl.flock(host, fcntl.LOCK_EX | fcntl.LOCK_NB)
                                break
                            except BlockingIOError:
                                if monotonic() >= deadline:
                                    raise TimeoutError("桌宠仍在关闭，请稍后重试")
                                sleep(.04)
                return state
            except (FileNotFoundError, ConnectionRefusedError):
                if action not in {"open", "recall", "chat", "settings"}:
                    return self.status()
            device_key(self.directory, create=True)
            env = {k: os.environ[k] for k in ("HOME", "PATH", "TMPDIR", "LANG", "LC_ALL", "USER") if k in os.environ}
            if mac_profile():
                env.update({k: os.environ[k] for k in (*MAC_ENV, "FISH_QA", "PYTHONPATH", "PYTHONHOME", "PYTHONNOUSERSITE")
                            if k in os.environ})
                env["PYTHONNOUSERSITE"] = "1"
            env["PYTHONPATH"] = os.pathsep.join(filter(None, [str(ROOT), env.get("PYTHONPATH")]))
            log_path = self.directory / "host.log"
            if log_path.is_symlink():
                raise ValueError("桌宠日志路径无效")
            if log_path.exists() and log_path.stat().st_size > 512 * 1024:
                log_path.replace(self.directory / "host.log.1")
            with os.fdopen(os.open(log_path, os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW, 0o600), "ab") as log:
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
                    env=env,
                )
            until = monotonic() + 25
            while monotonic() < until:
                try:
                    state = self.request("status")
                    if state.get("ready"):
                        return self.request(action)
                except (FileNotFoundError, ConnectionRefusedError):
                    if process.poll() is not None:
                        break
                sleep(0.12)
            raise ValueError("桌宠未启动，请查看桌宠目录中的 host.log")
