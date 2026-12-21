"""Run the isolated emotion console on localhost, with its own database and no workers."""

import fcntl
from hashlib import sha256
import json
import os
from pathlib import Path
import secrets
import shlex
import subprocess
import sys
import time

import httpx
import psycopg
from alembic import command
from alembic.config import Config
from fastapi.responses import JSONResponse
from sqlalchemy.engine import URL

from app.bootstrap import create_app
from app.core.config import ROOT, Settings
from app.core.db import connect
from app.core.version import SCHEMA_REVISION, build_id
from app.schemas.identity import HomeEdit
from app.service.agent_settings import AgentSettings
from app.service.monitor_sessions import MonitorSessions
from backup_baseline import pg_bin
from start_monitor import open_in_browser

DIRECTORY = ROOT / ".runtime/emotion-dev"
PORT = 18787
BASE = f"http://127.0.0.1:{PORT}"
PG_PORT = 26787
SOCKET = Path("/private/tmp") / (
    "fish-emotion-" + str(os.getuid()) + "-" + sha256(str(ROOT).encode()).hexdigest()[:10]
)


class OfflineModel:
    def close(self):
        pass


def settings():
    keys = json.loads((DIRECTORY / "keys.json").read_text())
    url = URL.create(
        "postgresql+psycopg",
        username="fish_dev",
        database="fish_emotion_dev",
        query={"host": str(SOCKET), "port": str(PG_PORT)},
    )
    return Settings(
        url.render_as_string(hide_password=False),
        keys["ingest"],
        keys["read"],
        "",
        base_url="https://127.0.0.1:1/v1",
        settings_token=keys["settings"],
        dsh_directory=DIRECTORY / "unused-dsh",
        pet_directory=ROOT / '.runtime/pet5',
    )


def offline_app(cfg, label="development", model=None, pet_studio=False):
    app = create_app(cfg, model=model or OfflineModel(), start_worker=False, pet_studio=pet_studio)
    app.state.emotion_environment = label

    @app.middleware("http")
    async def limit_preview(request, next_handler):
        path = request.url.path
        if request.method not in {"GET", "HEAD", "OPTIONS"} and not (
            path.startswith("/v1/settings/emotions/")
            or (pet_studio and path == "/v1/desktop/appearance")
            or path.startswith("/v1/browser/")
            or path == "/v1/admin/session"
        ):
            return JSONResponse({"detail": "开发预览仅开放情绪管理操作"}, status_code=403)
        return await next_handler(request)

    return app


def development_model(directory=None):
    from app.stores.kimi import Kimi
    path = (directory or DIRECTORY) / "model.json"
    if not path.is_file():
        return OfflineModel()
    if path.is_symlink() or path.stat().st_mode & 0o077:
        raise ValueError("开发网关配置文件须由本机用户独占")
    config = json.loads(path.read_text())
    if config["base"] != "https://llm-gateway.lingjing-os.cn/v1" or config["model"] != "kimi-k3":
        raise ValueError("开发网关配置不符合已授权的地址和模型")
    return Kimi(config["base"], config["key"], config["model"])


def app_factory():
    return offline_app(settings(), model=development_model(), pet_studio=True)


def prepare_database(*, directory=None, socket_dir=None, port=None, database="fish_emotion_dev", config=None, initialize=None):
    directory, socket_dir, port = directory or DIRECTORY, socket_dir or SOCKET, port or PG_PORT
    socket_dir.mkdir(mode=0o700, exist_ok=True)
    if socket_dir.is_symlink() or socket_dir.stat().st_uid != os.getuid() or socket_dir.stat().st_mode & 0o077:
        raise RuntimeError("开发库套接字目录权限不合适")
    bins = pg_bin(18)
    data = directory / "pgdata"
    env = {
        "PATH": os.defpath,
        "LC_ALL": "C",
        "PGHOST": str(socket_dir),
        "PGPORT": str(port),
        "PGUSER": "fish_dev",
    }

    def pg(name, *args, check=True):
        return subprocess.run([bins / name, *args], env=env, check=check, stdout=subprocess.DEVNULL)

    if not (data / "PG_VERSION").is_file():
        pg("initdb", "-D", data, "-U", "fish_dev", "--encoding=UTF8", "--locale=C", "--auth=trust")
    if pg("pg_ctl", "-D", data, "status", check=False).returncode:
        opts = shlex.join(["-k", str(socket_dir), "-p", str(port), "-c", "listen_addresses="])
        pg("pg_ctl", "-D", data, "-l", directory / "postgres.log", "-o", opts, "-w", "start")
    with psycopg.connect(host=str(socket_dir), port=port, user="fish_dev", dbname="postgres") as conn:
        exists = conn.execute("SELECT 1 FROM pg_database WHERE datname=%s", (database,)).fetchone()
    if not exists:
        pg("createdb", database)
    secret_file = directory / "keys.json"
    if not secret_file.exists():
        with secret_file.open("x") as out:
            json.dump({key: secrets.token_urlsafe(32) for key in ("ingest", "read", "settings")}, out)
    cfg = (config or settings)()
    db, sessions = connect(cfg.database_url)
    try:
        with db.begin() as conn:
            migration = Config(str(ROOT / "alembic.ini"))
            migration.attributes["connection"] = conn
            command.upgrade(migration, "head")
        marker = directory / "initialized"
        if not marker.exists():
            service = AgentSettings(sessions, "")
            state = service.state()
            if not state["home"]["enabled"]:
                service.update(
                    "home", HomeEdit(revision=state["agent"]["revision"], name="开发陪伴工作区", enabled=True)
                )
            if initialize:
                initialize(sessions, cfg)
            marker.touch()
    finally:
        db.dispose()
    return cfg


def main():
    os.umask(0o077)
    DIRECTORY.mkdir(parents=True, exist_ok=True)
    with (
        (DIRECTORY / "launcher.lock").open("a") as lock,
        httpx.Client(base_url=BASE, trust_env=False, timeout=2) as client,
    ):
        fcntl.flock(lock, fcntl.LOCK_EX)
        cfg = prepare_database()

        def running():
            try:
                health = client.get("/health").raise_for_status().json()
            except httpx.ConnectError:
                return False
            if health.get("build") != build_id() or health.get("schema_revision") != SCHEMA_REVISION:
                raise RuntimeError("开发端口已被其他构建占用")
            return True

        if not running():
            with (DIRECTORY / "console.log").open("a") as log:
                child = subprocess.Popen(
                    [
                        sys.executable,
                        "-B",
                        "-m",
                        "uvicorn",
                        "scripts.start_emotion_dev:app_factory",
                        "--factory",
                        "--host",
                        "127.0.0.1",
                        "--port",
                        str(PORT),
                        "--no-access-log",
                    ],
                    cwd=ROOT,
                    env={**os.environ, "FISH_STUDIO_COOKIES":"stage5", "PYTHONPATH": str(ROOT) + os.pathsep + str(ROOT / "scripts")},
                    stdout=log,
                    stderr=log,
                    stdin=subprocess.DEVNULL,
                    start_new_session=True,
                )
            for _ in range(100):
                if running():
                    break
                if child.poll() is not None:
                    raise RuntimeError("开发服务未启动，详见 .runtime/emotion-dev/console.log")
                time.sleep(0.15)
            else:
                raise RuntimeError("开发启动超时")
        if "--serve" not in sys.argv:
            db, sessions = connect(cfg.database_url)
            try:
                ticket = MonitorSessions(sessions, cfg.admin_token, cfg.settings_token).launch_ticket()
                open_in_browser(BASE + "/emotions#launch=" + ticket)
            finally:
                db.dispose()
        print(BASE + "/emotions")


if __name__ == "__main__":
    main()
