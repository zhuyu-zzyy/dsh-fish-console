from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path
from threading import Event
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from app.bootstrap import create_app
from app.core.config import ROOT
from app.crud import delegations as records, runtime
from app.models.delegation import Delegation
from app.schemas.delegation import ExternalToolError, GrantEdit
from app.schemas.identity import Revision
from app.schemas.runtime import ToolCall
from app.service.agent_runtime import Control
from app.service.agent_settings import AgentSettings
from app.service.chat import ChatService
from app.service.delegations import Delegations
from app.service.replies import ReplyService
from app.skills.tools import ToolRegistry
from app.stores.dsh_adapter import DshAdapter, NAME, RemoteJob
from test_identity import bind, qq
from test_qq import platform
from test_runtime import Sequence, addition, answer, expire, reserve, status

REMOTE_ID = "fishcheck-0123456789abcdef"
TOOL = ToolCall("external", NAME, "{}")


class Gateway:
    definition = DshAdapter.definition

    def __init__(self, mode="ok"):
        self.mode = mode
        self.sent = []
        self.probes = 0
        self.submitted = Event()
        self.cancelled = False

    def discover(self):
        self.probes += 1
        if self.mode in {"executor_unavailable", "pairing_denied"}:
            raise ExternalToolError(self.mode)
        return {"protocol": 1}

    def job(self, action, key):
        self.sent.append((action, key))
        if action == "submit":
            self.submitted.set()
            if self.mode.startswith("lost"):
                raise ExternalToolError("connection_lost")
        if action == "cancel":
            self.cancelled = True
        if self.mode == "lost_unknown":
            raise ExternalToolError("task_not_found")
        if self.mode == "disconnect" and action == "lookup":
            raise ExternalToolError("connection_lost")
        state = (
            "killed"
            if self.cancelled
            else "running"
            if action == "submit" or self.mode == "slow"
            else "completed"
        )
        return RemoteJob(
            request_id=key,
            external_id=REMOTE_ID,
            state=state,
            result={"check": "passed", "code": "12DA34BC"} if state == "completed" else None,
        )


def setup(sessions, adapter, enabled=True):
    chat = ChatService(sessions)
    bind(AgentSettings(sessions, "app"), chat)
    service = Delegations(sessions, adapter)
    if enabled:
        service.configure(GrantEdit(enabled=True, revision=1))
    registry = ToolRegistry(external=[service.tool])
    return chat, service, registry


@pytest.mark.parametrize(
    "kind,who,enabled,allowed",
    [
        ("C2C_MESSAGE_CREATE", "owner", True, True),
        ("C2C_MESSAGE_CREATE", "visitor", True, False),
        ("GROUP_AT_MESSAGE_CREATE", "owner", True, False),
        ("C2C_MESSAGE_CREATE", "owner", False, False),
    ],
)
def test_external_scope_and_minimal_payload(database, kind, who, enabled, allowed):
    _, db = database
    adapter, api = Gateway(), platform([])
    try:
        chat, service, registry = setup(db, adapter, enabled)
        r = qq(chat, kind, "case", who, "fixture-private-message")
        model = Sequence(answer(TOOL), answer())
        worker = ReplyService(db, model, api, registry=registry, delegations=service)
        assert worker.step() and worker.step() and chat.run(r.run_id).status == "qq_accepted"
        assert (NAME in [tool["function"]["name"] for tool in model.inputs[0][1]]) == allowed
        result = status(db, r.run_id)
        if allowed:
            row = service.settings()["tasks"][0]
            assert row["run_id"] == r.run_id and row["external_id"] == REMOTE_ID and row["state"] == "completed"
            assert all(key == row["id"] for _, key in adapter.sent)
            assert "12DA34BC" in model.inputs[-1][0][-1]["content"]
            assert [a for a, _ in adapter.sent].count("submit") == 1
            with db() as conn:
                assert conn.get_one(Delegation, row["id"]).principal_id
                assert any(e["kind"] == "external.state" for e in runtime.events(conn, 0, r.run_id))
        else:
            assert not adapter.sent and not adapter.probes and not service.settings()["tasks"]
            assert result["tools"][0]["error"] == "permission_denied"
    finally:
        api.close()


@pytest.mark.parametrize(
    "mode,error,external",
    [
        ("executor_unavailable", "executor_unavailable", "failed"),
        ("pairing_denied", "pairing_denied", "failed"),
        ("lost_known", None, "completed"),
        ("lost_unknown", "external_outcome_unknown", "unknown"),
        ("disconnect", "external_outcome_unknown", "unknown"),
        ("slow", "tool_timeout", "killed"),
    ],
)
def test_failure_degrades_and_submission_is_not_repeated(database, mode, error, external):
    _, db = database
    adapter, api = Gateway(mode), platform([])
    adapter.definition = replace(adapter.definition, timeout=0.35)
    try:
        chat, service, registry = setup(db, adapter)
        r = qq(chat, "C2C_MESSAGE_CREATE", "failure", "owner", "外部检查")
        follow = ToolCall("second", NAME, "{}")
        outputs = (
            [answer(TOOL), answer(follow), answer()] if external == "unknown" else [answer(TOOL), answer()]
        )
        model = Sequence(*outputs)
        worker = ReplyService(db, model, api, registry=registry, delegations=service)
        assert worker.step() and worker.step() and chat.run(r.run_id).status == "qq_accepted"
        assert status(db, r.run_id)["tools"][0]["error"] == error
        assert sum(a == "submit" for a, _ in adapter.sent) <= 1
        state = service.settings()["tasks"][0]
        assert state["state"] == external
        if external == "unknown":
            assert status(db, r.run_id)["tools"][1]["error"] == "previous_submission_unresolved"
            adapter.mode = "ok"
            assert service.inspect(state["id"])["state"] == "completed"
            assert sum(a == "submit" for a, _ in adapter.sent) == 1
        if mode == "slow":
            assert state["cancel_result"] == "confirmed"
        # Failure in one integration does not strand the queue or prevent internal tools.
        later = qq(chat, "GROUP_AT_MESSAGE_CREATE", "later", "owner", "正常聊天")
        simple = Sequence(answer(addition()), answer())
        worker = ReplyService(db, simple, api, registry=registry, delegations=service)
        assert worker.step() and worker.step() and chat.run(later.run_id).status == "qq_accepted"
    finally:
        api.close()


def test_owner_replacement_revokes_external_grant(database):
    _, db = database
    adapter = Gateway()
    chat, service, _ = setup(db, adapter)
    settings = AgentSettings(db, "app")
    current = lambda: Revision(revision=settings.state()["agent"]["revision"])
    before = service.settings()
    settings.update("unbind", current())
    after = service.settings()
    assert not after["enabled"] and after["revision"] == before["revision"] + 1
    ticket = settings.pairing(current())
    qq(chat, "C2C_MESSAGE_CREATE", "second-proof", "replacement-owner", ticket["command"])
    assert settings.state()["owner_bound"] and not service.settings(probe=True)["enabled"]
    assert not adapter.probes


@pytest.mark.parametrize("reason", ["cancel", "disable"])
def test_mid_run_cancel_and_policy_revocation(database, reason):
    _, db = database
    adapter, api = Gateway("slow"), platform([])
    try:
        chat, service, registry = setup(db, adapter)
        r = qq(chat, "C2C_MESSAGE_CREATE", "interrupt", "owner", "自检")
        model = Sequence(answer(TOOL), answer())
        worker = ReplyService(db, model, api, registry=registry, delegations=service)
        with ThreadPoolExecutor() as pool:
            work = pool.submit(worker.step)
            assert adapter.submitted.wait(3)
            if reason == "cancel":
                with db.begin() as conn:
                    runtime.cancel(conn, r.run_id)
            else:
                service.configure(GrantEdit(enabled=False, revision=2))
            assert work.result(timeout=4)
        assert adapter.cancelled and service.settings()["tasks"][0]["cancel_result"] == "confirmed"
        if reason == "cancel":
            assert status(db, r.run_id)["state"] == "cancelled" and len(model.inputs) == 1
        else:
            assert "12DA34BC" not in str(model.inputs)
    finally:
        api.close()


@pytest.mark.parametrize("revoked", ["backend", "host"])
def test_saved_result_needs_same_grant_at_feedback(database, revoked):
    _, db = database
    adapter, api = Gateway(), platform([])
    try:
        chat, service, registry = setup(db, adapter)
        r = qq(chat, "C2C_MESSAGE_CREATE", "feedback", "owner", "检查")
        model = Sequence(answer(TOOL), answer())
        worker = ReplyService(db, model, api, registry=registry, delegations=service)
        lease, (_, n, dl) = reserve(db, r, worker)
        control = Control(db, r.run_id, dl)
        assert not worker.runtime.infer(r.run_id, lease, n, control)
        _, key, _ = worker.runtime.next_action(r.run_id, lease)
        worker.runtime.tool(r.run_id, lease, key, control)
        if revoked == "backend":
            service.configure(GrantEdit(enabled=False, revision=2))
            service.configure(GrantEdit(enabled=True, revision=3))
        else:
            adapter.mode = "pairing_denied"
        worker.runtime.execute(r.run_id, lease)
        assert len(model.inputs) == 1 and status(db, r.run_id)["error"] == "tool_authorization_changed"
    finally:
        api.close()


def test_restarting_after_external_submission_only_queries_original_key(database):
    _, db = database
    adapter, api = Gateway(), platform([])
    try:
        chat, service, registry = setup(db, adapter)
        r = qq(chat, "C2C_MESSAGE_CREATE", "crash", "owner", "检查")
        model = Sequence(answer(TOOL), answer())
        worker = ReplyService(db, model, api, registry=registry, delegations=service)
        lease, (_, n, dl) = reserve(db, r, worker)
        worker.runtime.infer(r.run_id, lease, n, Control(db, r.run_id, dl))
        _, call, _ = worker.runtime.next_action(r.run_id, lease)
        with db.begin() as conn:
            row, first = records.reserve(conn, r.run_id, call, NAME)
            assert first
        adapter.job("submit", row.id)
        expire(db, r)
        assert ReplyService(db, model, api, registry=registry, delegations=service).step()
        assert worker.step() and chat.run(r.run_id).status == "qq_accepted"
        assert [a for a, _ in adapter.sent] == ["submit", "lookup"]
        # Downgrade and reupgrade the database that contains the new caller, native id, and QQ receipt.
        from alembic import command
        from alembic.config import Config

        cfg = Config(str(ROOT / "alembic.ini"))

        def migrate(fn, revision):
            with db.begin() as conn:
                cfg.attributes["connection"] = conn.connection()
                fn(cfg, revision)

        before = service.settings()["tasks"][0]
        migrate(command.downgrade, "0005_agent_runtime")
        assert chat.run(r.run_id).delivery["http_status"] == 200
        migrate(command.upgrade, "head")
        assert service.settings()["tasks"][0] == before
    finally:
        api.close()


def test_pending_owner_delegation_does_not_block_group(database):
    _, db = database
    adapter, api = Gateway("slow"), platform([])
    try:
        chat, service, registry = setup(db, adapter)
        owner = qq(chat, "C2C_MESSAGE_CREATE", "wait", "owner", "检查")
        group = qq(chat, "GROUP_AT_MESSAGE_CREATE", "ordinary", "visitor", "计算")
        first = ReplyService(db, Sequence(answer(TOOL), answer()), api, registry=registry, delegations=service)
        model = Sequence(answer(addition()), answer())
        other = ReplyService(db, model, api, registry=registry, delegations=service)
        with ThreadPoolExecutor() as pool:
            work = pool.submit(first.step)
            assert adapter.submitted.wait(3)
            try:
                assert other.step() and other.step()
                assert chat.run(group.run_id).status == "qq_accepted" and not work.done()
                assert NAME not in [t["function"]["name"] for t in model.inputs[0][1]]
            finally:
                with db.begin() as conn:
                    runtime.cancel(conn, owner.run_id)
            assert work.result(timeout=4)
        assert status(db, owner.run_id)["state"] == "cancelled"
    finally:
        api.close()


def test_external_parameter_injection_rejected_before_discovery(database):
    _, db = database
    adapter, api = Gateway(), platform([])
    try:
        chat, service, registry = setup(db, adapter)
        request = qq(chat, "C2C_MESSAGE_CREATE", "arguments", "owner", "检查")
        worker = ReplyService(
            db,
            Sequence(answer(ToolCall("extra", NAME, '{"text":"fixture only"}')), answer()),
            api,
            registry=registry,
            delegations=service,
        )
        assert worker.step() and worker.step()
        assert status(db, request.run_id)["tools"][0]["error"] == "invalid_arguments"
        assert not adapter.sent and not adapter.probes and not service.settings()["tasks"]
    finally:
        api.close()


def test_cancelled_during_restart_settles_previous_delegation(database):
    _, db = database
    adapter, api = Gateway("slow"), platform([])
    try:
        chat, service, registry = setup(db, adapter)
        r = qq(chat, "C2C_MESSAGE_CREATE", "restart-cancel", "owner", "检查")
        model = Sequence(answer(TOOL))
        worker = ReplyService(db, model, api, registry=registry, delegations=service)
        lease, (_, n, dl) = reserve(db, r, worker)
        worker.runtime.infer(r.run_id, lease, n, Control(db, r.run_id, dl))
        _, key, _ = worker.runtime.next_action(r.run_id, lease)
        with db.begin() as conn:
            row, _ = records.reserve(conn, r.run_id, key, NAME)
        adapter.job("submit", row.id)
        with db.begin() as conn:
            runtime.cancel(conn, r.run_id)
        expire(db, r)
        assert ReplyService(db, model, api, registry=registry, delegations=service).step()
        assert (
            status(db, r.run_id)["state"] == "cancelled"
            and service.settings()["tasks"][0]["cancel_result"] == "confirmed"
        )
        assert [act for act, _ in adapter.sent] == ["submit", "cancel"]
    finally:
        api.close()


def test_manager_default_off_and_no_probe_on_boot(database, tmp_path):
    settings, db = database
    settings = replace(settings, settings_token="s" * 32, dsh_directory=tmp_path / "absent")
    admin = {"Authorization": "Bearer " + settings.admin_token}
    config = {"Authorization": "Bearer " + settings.settings_token}
    with TestClient(create_app(settings, model=Sequence(), start_worker=False)) as client:
        assert client.get("/health").is_success
        assert "DSH 外部工具" in client.get("/settings").text
        assert client.get("/v1/settings/dsh", headers=admin).status_code == 401
        assert (
            client.put("/v1/settings/dsh", headers=admin, json={"enabled": True, "revision": 1}).status_code
            == 401
        )
        assert client.get("/v1/settings/dsh?probe=true", headers=config).json()["connection"] == "disabled"
        assert len(client.get("/v1/admin/runtime/tools", headers=admin).json()) == 2
        saved = client.put("/v1/settings/dsh", headers=config, json={"enabled": True, "revision": 1})
        assert saved.json()["revision"] == 2
        assert (
            client.put("/v1/settings/dsh", headers=config, json={"enabled": False, "revision": 1}).status_code
            == 409
        )
        assert (
            client.get("/v1/settings/dsh?probe=true", headers=config).json()["connection"]
            == "executor_unavailable"
        )
        assert len(client.get("/v1/admin/runtime/tools", headers=admin).json()) == 3


def test_adapter_projects_exact_wire_contract_and_rejects_untrusted_output():
    host = DshAdapter(Path("/absent"))
    key = str(uuid4())
    sent = []

    def wire(method, route, body=None):
        sent.append((method, route, body))
        return {
            "request_id": key,
            "external_id": REMOTE_ID,
            "state": "completed",
            "result": {"check": "passed", "code": "1234ABCD"},
        }

    host.request = wire
    assert host.job("submit", key).result.code == "1234ABCD"
    host.job("lookup", key)
    host.job("cancel", key)
    assert sent == [
        ("POST", "/v1/checks", {"request_id": key}),
        ("GET", f"/v1/checks/{key}", None),
        ("POST", f"/v1/checks/{key}/cancel", None),
    ]
    host.request = lambda *args: {
        "request_id": key,
        "external_id": REMOTE_ID,
        "state": "completed",
        "result": {"check": "passed", "code": "1234ABCD", "system": "untrusted"},
    }
    with pytest.raises(ExternalToolError, match="invalid_executor_reply"):
        host.job("lookup", key)
