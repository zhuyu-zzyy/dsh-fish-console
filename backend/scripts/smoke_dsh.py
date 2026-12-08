"""Verify the paired native DSH profile and an automatic Kimi tool loop with a disposable QQ fixture."""

import argparse
from contextlib import contextmanager
from datetime import UTC, datetime
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from time import monotonic, sleep
from uuid import uuid4

from alembic import command
from alembic.config import Config

from app.core.config import ROOT, Settings
from app.core.db import connect
from app.core.version import build_id
from app.crud import runtime
from app.models.chat import Outbox
from app.models.identity import RunIdentity
from app.schemas.delegation import ExternalToolError, GrantEdit
from app.service.agent_settings import AgentSettings
from app.service.chat import ChatService
from app.service.delegations import Delegations
from app.service.replies import ReplyService
from app.skills.tools import ToolRegistry
from app.stores.dsh_adapter import DshAdapter, NAME
from app.stores.gateway_probe import probe
from app.stores.kimi import Kimi
from backup_baseline import checksum, require
from restore_drill import pg_url
from smoke_agent import empty_cluster


class ObservedAdapter(DshAdapter):
    def __init__(self, directory):
        super().__init__(directory)
        self.requests = []

    def request(self, method, route, body=None):
        self.requests.append((method, route, body))
        return super().request(method, route, body)


@contextmanager
def host(adapter):
    base = [sys.executable, "-B", ROOT / "scripts/start_dsh_executor.py", "--directory", adapter.directory]
    with (adapter.directory.parent / "host.log").open("ab") as log:
        process = subprocess.Popen(base, stdout=log, stderr=log, env={"PATH": os.defpath})
        try:
            until = monotonic() + 15
            while monotonic() < until and process.poll() is None:
                try:
                    adapter.discover()
                    break
                except ExternalToolError:
                    sleep(0.1)
            else:
                raise RuntimeError("Dedicated DSH profile did not become ready")
            yield base
        finally:
            if process.poll() is None:
                process.terminate()
                process.wait(timeout=10)


def expect_error(fn, expected):
    try:
        fn()
    except ExternalToolError as exc:
        require(str(exc) == expected, f"Unexpected adapter error: {exc}")
        return expected
    raise RuntimeError("Expected " + expected)


def faults(adapter):
    absent = expect_error(adapter.discover, "executor_unavailable")
    with host(adapter) as cli:
        capabilities = adapter.discover()
        with adapter.connection() as client:
            require(
                client.get("/v1/capabilities", headers={"Authorization": "Bearer unpaired-test"}).status_code
                == 401,
                "Unpaired request accepted",
            )
            require(
                client.post("/v1/checks", json={"request_id": str(uuid4()), "extra": "untrusted"}).status_code
                == 400,
                "Unexpected payload accepted",
            )
        key = str(uuid4())
        first = adapter.job("submit", key)
        duplicate = adapter.job("submit", key)
        require(
            first.state == "running" and first.external_id == duplicate.external_id,
            "Repeat obtained a different native job",
        )
        stopped = adapter.job("cancel", key)
        until = monotonic() + 3
        while stopped.state == "stopping" and monotonic() < until:
            sleep(0.02)
            stopped = adapter.job("lookup", key)
        require(stopped.state == "killed", "Native cancellation was not confirmed")
        subprocess.run([*cli, "--permission", "revoke"], check=True)
        denied = expect_error(adapter.discover, "pairing_denied")
        subprocess.run([*cli, "--permission", "allow"], check=True)
        orphan_key = str(uuid4())
        orphan = adapter.job("submit", orphan_key)
        require(orphan.state == "running", "Expected running native job")
    lost = expect_error(lambda: adapter.job("lookup", orphan_key), "executor_unavailable")
    with host(adapter):
        recovered = adapter.job("lookup", orphan_key)
        duplicate = adapter.job("submit", orphan_key)
        require(
            recovered.state in {"unknown", "killed", "completed"}
            and recovered == duplicate
            and recovered.external_id == orphan.external_id,
            "Host restart submitted a new job",
        )
        require(adapter.job("lookup", key).state == "killed", "Terminal cancellation lost at restart")
    return {
        "capabilities": capabilities,
        "before_start": absent,
        "wrong_pairing_http": 401,
        "extra_fields_http": 400,
        "native_duplicate_same_id": True,
        "native_cancel": stopped.state,
        "host_revocation": denied,
        "disconnect": lost,
        "after_host_restart": recovered.state,
        "same_native_id_after_restart": True,
    }


def loop(work, adapter, gateway):
    sys.path.insert(0, str(ROOT / "tests"))
    from test_identity import bind, qq
    from test_qq import platform

    engine, sessions = connect(pg_url(work, "runtime_smoke"))
    fixture = platform([])
    try:
        cfg = Config(str(ROOT / "alembic.ini"))
        with engine.begin() as conn:
            cfg.attributes["connection"] = conn
            command.upgrade(cfg, "head")
        features = probe(gateway.client, gateway.model)
        require(
            features["features"]["native_tool_call"] and features["features"]["tool_feedback"],
            "Gateway lacks native tool support",
        )
        with sessions.begin() as db:
            runtime.save_capabilities(db, gateway.profile_key, features)
        observed = []

        async def observe(request):
            if request.url.path.endswith("/chat/completions"):
                payload = json.loads(request.content)
                observed.append(
                    {
                        "choice": payload.get("tool_choice"),
                        "feedback": [
                            json.loads(msg["content"]) for msg in payload["messages"] if msg["role"] == "tool"
                        ],
                    }
                )

        gateway.options["event_hooks"] = {"request": [observe]}
        chat = ChatService(sessions)
        bind(AgentSettings(sessions, "app"), chat)
        external = Delegations(sessions, adapter)
        require(not external.settings()["enabled"], "Grant must default off")
        external.configure(GrantEdit(revision=1, enabled=True))
        worker = ReplyService(
            sessions, gateway, fixture, registry=ToolRegistry(external=(external.tool,)), delegations=external
        )
        adapter.requests.clear()
        incoming = qq(
            chat,
            "C2C_MESSAGE_CREATE",
            "native-check",
            "owner",
            "请实际调用 DSH 的只读作业自检工具。拿到本次结果后，只回复工具返回的八位校验码。",
        )
        require(worker.step(), "Owner event was not processed")
        with sessions() as db:
            task = runtime.view(db, incoming.run_id)
            calls = runtime.calls(db, incoming.run_id)
            require(
                task["state"] == "completed"
                and task["rounds"] == 2
                and len(calls) == 1
                and calls[0].name == NAME
                and calls[0].result
                and calls[0].result["ok"],
                "Real Kimi tool loop did not complete: " + str(task["error"]),
            )
            require(
                json.loads(calls[0].arguments) == {} and db.get_one(RunIdentity, incoming.run_id).owner_match,
                "Unexpected tool argument or caller",
            )
            outcome = calls[0].result
            code = outcome["data"]["code"]
            require(
                code in db.get_one(Outbox, incoming.run_id).text.upper(),
                "Final answer lacks live native result",
            )
            require(
                len(observed) == 2
                and all(r["choice"] == "auto" for r in observed)
                and observed[0]["feedback"] == []
                and observed[1]["feedback"] == [outcome],
                "Missing automatic choice or wire feedback",
            )
            events = [e["kind"] for e in runtime.events(db, 0, incoming.run_id)]
        task = external.settings()["tasks"][0]
        key = task["id"]
        require(
            task["state"] == "completed" and task["run_id"] == incoming.run_id and task["external_id"],
            "Missing native association",
        )
        post = ("POST", "/v1/checks", {"request_id": key})
        allowed = [post, ("GET", "/v1/capabilities", None), ("GET", "/v1/checks/" + key, None)]
        require(
            adapter.requests.count(post) == 1 and all(row in allowed for row in adapter.requests),
            "Unexpected data sent to DSH",
        )
        require(worker.step() and chat.run(incoming.run_id).status == "qq_accepted", "Test QQ delivery missing")
        return {
            "model": gateway.model,
            "features": features["features"],
            "run_id": incoming.run_id,
            "delegation_id": key,
            "native_id": task["external_id"],
            "tool": NAME,
            "tool_version": external.tool.version,
            "rounds": 2,
            "owner_verified": True,
            "tool_choice": "auto",
            "native_result": code,
            "final_reply_contains_result": True,
            "second_model_request_contained_result": True,
            "submit_count": 1,
            "submit_fields": ["request_id"],
            "duration_ms": task["elapsed_ms"],
            "events": events,
            "qq_transport": "fixture",
        }
    finally:
        fixture.close()
        engine.dispose()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--gateway", required=True)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    settings = Settings.load()
    require(settings.base_url.rstrip("/") == args.gateway.rstrip("/"), "Unexpected model endpoint")
    os.umask(0o077)
    runtime_directory = ROOT / ".runtime"
    runtime_directory.mkdir(mode=0o700, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="qa-", dir=runtime_directory) as tmp:
        adapter = ObservedAdapter(Path(tmp) / "executor")
        fault_results = faults(adapter)
        with host(adapter), empty_cluster() as work:
            gateway = Kimi(settings.base_url, settings.api_key, settings.model)
            try:
                live = loop(work, adapter, gateway)
            finally:
                gateway.close()
    result = {
        "build": build_id(),
        "checked_at": datetime.now(UTC).isoformat(),
        "real_dsh": True,
        "paired_under_backend_runtime": True,
        "launcher_sha256": checksum(ROOT / "scripts/start_dsh_executor.py"),
        "plugin_sha256": checksum(ROOT / "integrations/dsh/plugin.mjs"),
        "disposable_database": True,
        "real_qq": False,
        "native": fault_results,
        "loop": live,
    }
    args.output.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
