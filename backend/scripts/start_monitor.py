"""Legacy login checks only. The macOS supervisor owns service and database startup."""
import json
import os
import subprocess

import httpx

from app.core.config import ROOT
from app.core.db import connect
from app.core.version import SERVICE_SCHEMAS
from app.service.desktop import Desktop
from app.service.monitor_sessions import MonitorSessions
from app.stores.pet_window import PetWindow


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


if __name__ == "__main__":
    raise SystemExit("旧启动器已停用。请使用工作区根目录的「启动小肥鱼.command」。")
