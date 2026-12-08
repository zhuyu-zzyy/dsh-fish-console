"""Start the local macOS installation and open the QQ monitor in the default browser."""
import fcntl
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import time

import httpx
from sqlalchemy.engine import make_url

from app.core.config import ROOT, Settings, configuration, database_url
from app.core.db import connect
from app.core.version import SERVICE_SCHEMAS, build_id
from app.service.desktop import Desktop
from app.service.monitor_sessions import MonitorSessions
from app.stores.pet_window import PetWindow


BASE_URL = "http://127.0.0.1:18764"
MONITOR_URL = BASE_URL + "/admin?channel=qq"
RUNTIME = ROOT / ".runtime"


def monitor_running(client):
    try:
        health = client.get("/health")
    except httpx.ConnectError:
        return False
    conflict = "18764 端口上的服务不是本项目的监控后台。"
    if health.status_code != 200:
        raise RuntimeError(conflict)
    try:
        spec = client.get("/openapi.json").json()
        if (health.json().get("status") == "ok" and spec.get("info", {}).get("title") == "小肥鱼陪伴服务"
                and "/v1/admin/channels/qq" in spec.get("paths", {})):
            return health.json().get("build") or "legacy"
    except (AttributeError, ValueError):
        pass
    raise RuntimeError(conflict)


def compatible_local_login(client):
    """Allow a staged checkout to open the verified, already-running local login service."""
    try:
        status = client.get("/health").raise_for_status().json()
        paths = client.get("/openapi.json").raise_for_status().json()["paths"]
        if status.get("schema_revision") not in SERVICE_SCHEMAS or "post" not in paths.get("/v1/browser/session", {}):
            return False

        def inspect_process(*args):
            return subprocess.check_output(args, text=True, stderr=subprocess.DEVNULL, timeout=2).splitlines()

        listeners = inspect_process("/usr/sbin/lsof", "-nP", "-a", "-iTCP@127.0.0.1:18764",
                                    "-sTCP:LISTEN", "-u", str(os.getuid()), "-t")
        if len(listeners) != 1 or not listeners[0].isdigit():
            return False
        pid = listeners[0]
        cwd = inspect_process("/usr/sbin/lsof", "-a", "-p", pid, "-d", "cwd", "-Fn")
        command = inspect_process("/bin/ps", "-p", pid, "-o", "command=")
        entry = " -m uvicorn app.bootstrap:create_app --factory --host 127.0.0.1 --port 18764 "
        return "n" + str(ROOT.resolve()) in cwd and len(command) == 1 and entry in command[0] + " "
    except (OSError, subprocess.SubprocessError, httpx.HTTPError, AttributeError, KeyError, TypeError, ValueError):
        return False


def ensure_local_postgres():
    url = make_url(database_url(configuration()))
    socket_dir = RUNTIME / "socket"
    host = url.query.get("host", url.host)
    if not isinstance(host, str) or Path(host).resolve() != socket_dir.resolve():
        return  # An externally configured database has its own lifecycle.
    pgdata = RUNTIME / "pgdata"
    if not (pgdata / "PG_VERSION").is_file():
        raise RuntimeError(f"找不到本机数据库 {pgdata}，请检查 FISH_DATABASE_URL。")
    major = (pgdata / "PG_VERSION").read_text().strip()
    candidates = (Path(prefix) / f"opt/postgresql@{major}/bin/pg_ctl" for prefix in ("/opt/homebrew", "/usr/local"))
    ctl = next((str(p) for p in candidates if p.is_file()), None) or shutil.which("pg_ctl")
    if not ctl:
        raise RuntimeError(f"未找到 PostgreSQL {major} 的 pg_ctl。")
    command = [ctl, "-D", str(pgdata)]
    status = subprocess.run([*command, "status"], stdout=subprocess.DEVNULL)
    if status.returncode == 0:
        return
    if status.returncode != 3:
        raise RuntimeError("无法检查本机 PostgreSQL 的状态。")
    socket_dir.mkdir(mode=0o700, exist_ok=True)
    port = int(url.query.get("port") or url.port or 5432)
    opts = shlex.join(["-k", str(socket_dir), "-c", "listen_addresses=", "-p", str(port)])
    subprocess.run([*command, "-l", str(RUNTIME / "postgres.log"), "-o", opts, "-w", "start"], check=True)


def start_backend(client, expected_build):
    subprocess.run([sys.executable, "-m", "alembic", "upgrade", "head"], cwd=ROOT, check=True)
    log_path = RUNTIME / "backend.log"
    with log_path.open("a") as log:
        process = subprocess.Popen(
            [sys.executable, "-m", "uvicorn", "app.bootstrap:create_app", "--factory",
             "--host", "127.0.0.1", "--port", "18764", "--no-access-log", "--timeout-graceful-shutdown", "5"],
            cwd=ROOT, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
    try:
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            running = monitor_running(client)
            if running == expected_build:
                return
            if running:
                raise RuntimeError("端口已由另一构建接管，请核对当前服务。")
            if process.poll() is not None:
                break
            time.sleep(.25)
        raise RuntimeError(f"后端启动未完成，详情见 {log_path}")
    except BaseException:
        if process.poll() is None:
            process.terminate()
        raise


def open_in_browser(url):
    # Pass the short-lived fragment via stdin, outside process arguments and launch logs.
    script = ("ObjC.import('AppKit'); "
              "if (!$.NSWorkspace.sharedWorkspace.openURL($.NSURL.URLWithString("
              + json.dumps(url) + "))) throw Error('无法打开默认浏览器');")
    subprocess.run(["/usr/bin/osascript", "-l", "JavaScript", "-"], input=script,
                   text=True, stdout=subprocess.DEVNULL, check=True)


def open_console(settings, monitor_url, open_url=open_in_browser):
    engine, sessions = connect(settings.database_url)
    try:
        login = MonitorSessions(sessions, settings.admin_token, settings.settings_token)
        open_url(monitor_url + "#launch=" + login.launch_ticket())
        if settings.settings_token:
            window = PetWindow(settings.pet_directory)
            try:
                if Desktop(sessions, settings.qq_app_id, window).state()["options"]["auto_open"]:
                    window.action("open")
            except (ValueError, OSError, RuntimeError):
                print("监控已打开；桌宠暂不可用，可在陪伴设置里重试。", flush=True)
    finally:
        engine.dispose()


def main():
    os.umask(0o077)
    RUNTIME.mkdir(mode=0o700, exist_ok=True)
    with (RUNTIME / "launcher.lock").open("a") as lock, httpx.Client(
            base_url=BASE_URL, timeout=3, trust_env=False, follow_redirects=False) as client:
        fcntl.flock(lock, fcntl.LOCK_EX)
        expected_build = build_id()
        running = monitor_running(client)
        ensure_local_postgres()
        if running == expected_build:
            print("已复用正在运行的小肥鱼后端。", flush=True)
        elif running:
            print("已复用现有监控。开发中的版本将在切换服务后生效。", flush=True)
        else:
            start_backend(client, expected_build)
            print("小肥鱼后端已启动。", flush=True)
        use_plain_url = running and running != expected_build and not compatible_local_login(client)
    if use_plain_url:
        subprocess.run(["/usr/bin/open", MONITOR_URL], check=True)
        return
    open_console(Settings.load(), MONITOR_URL)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, httpx.HTTPError, subprocess.CalledProcessError) as error:
        sys.exit(f"启动小肥鱼失败：{error}")
