"""Exercise a real model through the runtime using a disposable, empty database and fixed public inputs."""

import argparse
from contextlib import contextmanager
from datetime import UTC, datetime
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import tempfile

from alembic import command
from alembic.config import Config

from app.core.config import ROOT, Settings
from app.core.db import connect
from app.core.version import build_id
from app.crud import runtime
from app.models.chat import Outbox
from app.schemas.identity import HomeEdit
from app.schemas.runtime import TaskRequest
from app.service.agent_settings import AgentSettings
from app.service.chat import ChatService
from app.service.replies import ReplyService
from app.stores.gateway_probe import probe
from app.stores.kimi import Kimi
from backup_baseline import pg_bin, require
from restore_drill import pg_url


def exercise(work, gateway):
    engine, sessions = connect(pg_url(work, "runtime_smoke"))
    try:
        cfg = Config(str(ROOT / "alembic.ini"))
        with engine.begin() as conn:
            cfg.attributes["connection"] = conn
            command.upgrade(cfg, "head")
        profile = probe(gateway.client, gateway.model)
        profile["profile_key"] = gateway.profile_key
        with sessions.begin() as db:
            runtime.save_capabilities(db, gateway.profile_key, profile)
        require(
            profile["features"]["native_tool_call"] and profile["features"]["tool_feedback"],
            "Native tools unavailable",
        )
        AgentSettings(sessions, "").update("home", HomeEdit(revision=1, name="Public smoke test", enabled=True))
        chat, worker = ChatService(sessions), ReplyService(sessions, gateway)
        cases = [
            ("plain", "测试普通聊天，请直接回复「你好」。", 0),
            (
                "addition",
                "这是工具执行验收，请实际调用 add_numbers 一次，传入 left=2167、right=4319。等待工具返回后，只回复它给出的 total。",
                1,
            ),
        ]
        evidence = {}
        for name, prompt, expected in cases:
            receipt = chat.submit_task(
                TaskRequest(request_id=name, instruction=prompt, required_tool="add_numbers" if expected else None)
            )
            require(worker.step(), "Task was not picked up")
            with sessions() as db:
                task = runtime.view(db, receipt.run_id)
                require(task["state"] == "completed", f"Gateway runtime failed ({task['error']})")
            require(worker.step() and chat.run(receipt.run_id).status == "local_completed", "Local output missing")
            with sessions() as db:
                text = db.get_one(Outbox, receipt.run_id).text
                calls = runtime.calls(db, receipt.run_id)
                require(
                    len(calls) == expected and task["rounds"] == expected + 1,
                    f"{name}: expected {expected} tools, got {len(calls)} across {task['rounds']} rounds",
                )
                if expected:
                    require(
                        calls[0].name == "add_numbers"
                        and calls[0].result == {"ok": True, "data": {"total": 6486}}
                        and {v for v in json.loads(calls[0].arguments).values()} == {2167, 4319}
                        and re.search(r"(?<!\d)6486(?!\d)", text),
                        "Tool feedback or final answer differs",
                    )
                else:
                    require("你好" in text, "Plain response did not greet the user")
                evidence[name] = {
                    "status": "local_completed",
                    "rounds": task["rounds"],
                    "tool_count": len(calls),
                    "tokens": task["tokens"],
                    "tool_result": 6486 if expected else None,
                    "answer_verified": True,
                    "events": [e["kind"] for e in runtime.events(db, 0, receipt.run_id)],
                }
        return {
            "build": build_id(),
            "checked_at": datetime.now(UTC).isoformat(),
            "capabilities": profile,
            "cases": evidence,
            "temporary_database": True,
            "qq_client_enabled": False,
        }
    finally:
        engine.dispose()


@contextmanager
def empty_cluster(postgres_major=18):
    binaries = pg_bin(postgres_major)
    with tempfile.TemporaryDirectory(prefix="fish-model-", dir="/private/tmp") as tmp:
        work = Path(tmp)
        sock = work / "socket"
        sock.mkdir()
        env = {"PATH": os.defpath, "LC_ALL": "C", "PGHOST": str(sock), "PGPORT": "26411", "PGUSER": "fish_drill"}

        def pg(name, *args):
            subprocess.run([binaries / name, *args], env=env, check=True, stdout=subprocess.DEVNULL)

        data = work / "data"
        pg("initdb", "-D", data, "-U", "fish_drill", "--auth=trust", "--encoding=UTF8", "--locale=C")
        pg(
            "pg_ctl",
            "-D",
            data,
            "-l",
            work / "pg.log",
            "-o",
            shlex.join(["-k", str(sock), "-p", "26411", "-c", "listen_addresses="]),
            "-w",
            "start",
        )
        try:
            pg("createdb", "runtime_smoke")
            yield work
        finally:
            pg("pg_ctl", "-D", data, "-m", "fast", "-w", "stop")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--gateway", required=True, help="Expected HTTPS base URL; must match local configuration"
    )
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--postgres-major", type=int, default=18)
    args = parser.parse_args()
    settings = Settings.load()
    require(settings.base_url.rstrip("/") == args.gateway.rstrip("/"), "Unexpected gateway configuration")
    os.umask(0o077)
    with empty_cluster(args.postgres_major) as work:
        model = Kimi(settings.base_url, settings.api_key, settings.model)
        try:
            result = exercise(work, model)
        finally:
            model.close()
    args.output.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    args.output.write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps(result["cases"]))


if __name__ == "__main__":
    main()
