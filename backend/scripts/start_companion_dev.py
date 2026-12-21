"""Local development entry for the interactive pet, using an independent database, window and port."""
import asyncio
import fcntl
from hashlib import sha256
import json
import os
from pathlib import Path
import socket
import subprocess

import httpx
from sqlalchemy.engine import URL
import uvicorn

from app.bootstrap import create_app
from app.core.config import ROOT, Settings
from app.core.version import build_id
from app.schemas.desktop import PetEdit, PetOptions
from app.service.desktop import Desktop
from app.stores.pet_window import PetWindow, private_directory, window_url
from backup_baseline import pg_bin
from start_emotion_dev import development_model, prepare_database

DIRECTORY = ROOT / ".runtime/companion-rc1"
WINDOW = ROOT / ".runtime/rc1"
SOCKET = Path("/private/tmp") / ("fish-chat-" + str(os.getuid()) + "-" + sha256(str(ROOT).encode()).hexdigest()[:10])
PG_PORT = 26801
DATABASE = "fish_companion_rc1"


def settings():
    keys = json.loads((DIRECTORY / "keys.json").read_text())
    url = URL.create("postgresql+psycopg", username="fish_dev", database=DATABASE,
                     query={"host":str(SOCKET), "port":str(PG_PORT)})
    return Settings(url.render_as_string(hide_password=False), keys["ingest"], keys["read"], "",
                    settings_token=keys["settings"], pet_directory=WINDOW, dsh_directory=DIRECTORY / "unused-dsh")


def initial_appearance(sessions, cfg):
    desk = Desktop(sessions, "", PetWindow(cfg.pet_directory))
    state = desk.state()
    options = PetOptions(**(state["options"] | {"scale":50, "source":"home", "voice":False}))
    desk.save(PetEdit(revision=state["revision"], options=options))


def main():
    os.umask(0o077)
    private_directory(DIRECTORY)
    window = PetWindow(WINDOW)
    preview = PetWindow(WINDOW.parent / "rc1-preview")
    base = window_url(WINDOW)
    with (DIRECTORY / "launcher.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            with httpx.Client(trust_env=False) as client:
                if client.get(base + "/health", timeout=3).raise_for_status().json().get("build") != build_id():
                    raise SystemExit("开发版正在启动或版本不一致")
            window.action("open")
            return
        if not (DIRECTORY / "model.json").is_file():
            raise SystemExit("请先在开发目录 .runtime/companion-rc1 配置本机专用 model.json")
        # Acquire the development port before starting any process or opening the window.
        with socket.socket() as listener:
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            listener.bind(("127.0.0.1", 18801))
            data = DIRECTORY / "pgdata"
            pg_ctl = [pg_bin(18) / "pg_ctl", "-D", data]
            owns_database = not (data / "PG_VERSION").exists() or subprocess.run(
                [*pg_ctl, "status"], stdout=subprocess.DEVNULL, check=False).returncode != 0
            try:
                cfg = prepare_database(directory=DIRECTORY, socket_dir=SOCKET, port=PG_PORT, database=DATABASE,
                                       config=settings, initialize=initial_appearance)
                app = create_app(cfg, model=development_model(DIRECTORY))
                app.state.emotion_environment = "development"
                window.action("open")
                class DevelopmentServer(uvicorn.Server):
                    async def shutdown(self, sockets=None):
                        # Close the device's long-lived event stream before waiting for HTTP clients.
                        try:
                            if preview.status().get("opened"):
                                await asyncio.to_thread(preview.action, "close")
                            await asyncio.to_thread(window.action, "close")
                        finally:
                            await super().shutdown(sockets=sockets)

                DevelopmentServer(uvicorn.Config(app, access_log=False, timeout_graceful_shutdown=2)).run(sockets=[listener])
            finally:
                if preview.status().get("opened"):
                    preview.action("close")
                if window.status().get("opened"):
                    window.action("close")
                if owns_database and (data / "postmaster.pid").exists():
                    subprocess.run([*pg_ctl, "-m", "fast", "-w", "stop"], check=True, stdout=subprocess.DEVNULL)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
