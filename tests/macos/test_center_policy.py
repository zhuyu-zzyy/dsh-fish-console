"""Control center safety tests. All resources and credentials are synthetic."""
import json
from pathlib import Path
import threading
from types import SimpleNamespace

import httpx
import pytest

from app.core.version import SCHEMA_REVISION
from app.stores.model_stream import ModelFailure
from app.stores.qq import QQError
from app.utils.model_egress import authorized
from macapp import preferences as mac
from macapp.profile import atomic, read_private


class Pipe:
    def __init__(self):
        self.sent = []
        self.answer = b'{"ok":true}\n'

    def write(self, line):
        self.sent.append(json.loads(line))

    def readline(self, _limit):
        return self.answer


@pytest.fixture
def profile(tmp_path, monkeypatch):
    monkeypatch.setenv("FISH_MAC_PORT", "19403")
    def blocked(*args, **kwargs):
        pytest.fail("No network or real database is allowed")
    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", blocked)
    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", blocked)
    monkeypatch.setattr("macapp.database.check_external", blocked)
    monkeypatch.setattr(mac, "legacy_in_use", lambda: False)
    p = SimpleNamespace(options_file=tmp_path/"config.json", qa=False, sockets=tmp_path, runtime=tmp_path,
                        version="test", root=tmp_path)
    p.options = lambda: read_private(p.options_file)
    atomic(p.options_file, {"database_mode":"managed", "kimi_url":"https://initial.invalid/v1"})
    return p


def service(p, raw=None):
    return mac.Preferences(p, {"vault":raw or {}, "gateway":mac.NoModel(), "revoked":threading.Event()}, Pipe())


def synthetic_credentials():
    return {"kimi_key":"synthetic-1", "qq_app_id":"123456", "qq_secret":"synthetic-2", "qq_enabled":True}


def synthetic_db(p):
    return {"database_mode":"existing", "db_socket":str(p.sockets), "db_port":27131,
            "db_user":"placeholder", "db_name":"fish_mac_synthetic"}


def test_replacement_verifies_each_key_before_use(profile, monkeypatch):
    monkeypatch.setattr("macapp.database.check_external", lambda *a, **k: SCHEMA_REVISION)
    options = synthetic_credentials() | synthetic_db(profile) | {"db_password":"synthetic-3"}
    prefs = service(profile)
    assert prefs.configure(options, None)["pending_restart"]
    assert prefs.revoked.is_set()
    assert [x["kind"] for x in prefs.pipe.sent] == ["vault", "apply"]
    with pytest.raises(mac.Invalid):
        prefs.configure({"setup_completed":True}, None)
    raw = prefs.pipe.sent[0]["data"]
    cfg = profile.options()
    valid = {k:options[k] for k in mac.SECRET_KEYS}
    assert mac.bound_vault(cfg, raw) == valid
    assert not set(raw).intersection(cfg)
    assert not any("synthetic-" in str(v) for v in cfg.values())
    for key, value, ignored in [
        ("kimi_url","https://new.invalid/v1","kimi_key"),
        ("qq_app_id","123457","qq_secret"),
        ("db_user","second","db_password"),
        ("db_socket","/unrelated","db_password"),
        ("db_name","fish_mac_second","db_password"),
        ("db_port",27132,"db_password"),
        ("database_mode","managed","db_password"),
    ]:
        assert set(mac.bound_vault(cfg | {key:value}, raw)) == set(valid)-{ignored}
    assert mac.bound_vault(cfg, valid) == {}
    assert mac.bound_vault(cfg, raw | {"target_signature":"broken"}) == {}
    assert "kimi_key" not in mac.bound_vault(cfg, raw | {"kimi_key":"tampered"})
    second = service(profile, raw)
    second.configure({"clear_kimi":True}, None)
    assert not profile.options()["qq_enabled"]
    assert set(mac.bound_vault(profile.options(), second.pipe.sent[0]["data"])) == {"db_password","qq_secret"}
    assert second.pipe.sent[-1] == {"kind":"apply"}


def test_disable_qq_revokes_process_without_rewriting_keychain(profile):
    first = service(profile)
    first.configure(synthetic_credentials(), None)
    current = service(profile, first.raw)
    current.configure({"qq_enabled":False}, None)
    assert current.pipe.sent == [{"kind":"apply"}] and current.revoked.is_set()
    assert profile.options()["qq_enabled"] is False


def test_unauthorized_target_never_silently_rebound(profile):
    prefs = service(profile)
    prefs.configure(synthetic_credentials(), None)
    original = profile.options()
    rebuilt = service(profile, prefs.raw)
    for change in ({"kimi_url":"https://other.invalid/v1"}, {"qq_app_id":"987654"}):
        with pytest.raises(mac.Invalid):
            rebuilt.configure(change, None)
    assert profile.options() == original and not rebuilt.pipe.sent
    atomic(profile.options_file, original | {"kimi_url":"https://other.invalid/v1"})
    with pytest.raises(mac.Invalid):
        rebuilt.configure({"setup_completed":True}, None)
    quarantined = service(profile, prefs.raw)
    assert not quarantined.vault.get("kimi_key")
    quarantined.configure({"qq_secret":"replacement"}, None)
    assert "kimi_key" not in mac.bound_vault(profile.options(), quarantined.raw)
    assert not profile.options()["qq_enabled"]


@pytest.mark.parametrize("ack", [b'{"ok":false}\n', b'{"ok":1}\n', b""])
def test_keychain_failure_does_not_commit_preferences(profile, ack):
    prefs = service(profile)
    before = profile.options()
    prefs.pipe.answer = ack
    with pytest.raises(mac.Invalid):
        prefs.configure(synthetic_credentials(), None)
    assert profile.options() == before and not prefs.vault
    assert prefs.revoked.is_set() == (not ack)


def test_file_failure_restores_keychain_and_does_not_activate(profile, monkeypatch):
    old = service(profile)
    old.configure(synthetic_credentials(), None)
    prefs = service(profile,old.raw)
    before = profile.options()
    def fail(*args):
        raise OSError()
    monkeypatch.setattr(mac, "atomic", fail)
    with pytest.raises(mac.Invalid):
        prefs.configure({"kimi_url":"https://other.invalid/v1", "kimi_key":"new"}, None)
    assert len(prefs.pipe.sent) == 2 and prefs.pipe.sent[-1] == {"kind":"vault", "data":old.raw}
    assert profile.options() == before and not prefs.revoked.is_set()
    assert "kimi_key" not in mac.bound_vault(before, prefs.pipe.sent[0]["data"])


def test_qa_cannot_target_credentials_empty_or_other_socket(profile, tmp_path, monkeypatch):
    profile.qa = True
    other = tmp_path/"another"
    other.mkdir(mode=0o700)
    cfg = synthetic_db(profile)
    prefs = service(profile)
    for change in (synthetic_credentials(), cfg | {"db_initialize":True}, cfg | {"db_socket":str(other)}):
        with pytest.raises(mac.Invalid):
            prefs.configure(change, None)
    assert not prefs.pipe.sent
    monkeypatch.setattr("macapp.database.check_external", lambda *a, **k: "empty")
    with pytest.raises(mac.Invalid):
        prefs.configure(cfg, None)
    monkeypatch.setattr("macapp.database.check_external", lambda *a, **k: SCHEMA_REVISION)
    prefs.configure(cfg, None)
    assert "db_initialize" not in profile.options()


def test_empty_database_needs_separate_approval(profile, monkeypatch):
    prefs = service(profile)
    cfg = synthetic_db(profile)
    monkeypatch.setattr("macapp.database.check_external", lambda *a, **k: "empty")
    with pytest.raises(mac.Invalid):
        prefs.configure(cfg, None)
    assert profile.options()["database_mode"] == "managed"
    prefs.configure(cfg | {"db_initialize":True}, None)
    assert profile.options()["db_initialize"] is True
    # Simulate the successful startup transaction consuming the grant.
    atomic(profile.options_file, cfg)
    prefs = service(profile)
    prefs.configure({"setup_completed":True}, None)
    assert "db_initialize" not in profile.options() and not prefs.pipe.sent


def test_qq_lock_is_per_account_and_legacy_conflicts_stop_reconnect(profile, monkeypatch):
    prefs = service(profile)
    prefs.configure(synthetic_credentials(), None)
    cfg = profile.options()
    monkeypatch.setattr(mac, "Path", lambda s: profile.sockets if s == "/private/tmp" else Path(s))
    lease, bot, _ = mac.acquire_qq(profile, cfg, prefs.raw)
    try:
        assert lease and bot == "123456"
        assert mac.acquire_qq(profile, cfg, prefs.raw) == (None, "", "")
        assert mac.acquire_qq(profile, cfg, synthetic_credentials()) == (None, "", "")
    finally:
        if lease:
            lease.close()
    calls = []
    def mock_token(request):
        calls.append(request.method)
        return httpx.Response(200, json={"access_token":"synthetic-token","expires_in":100})
    paused = threading.Event()
    qq = mac.ExclusiveQQ(bot, "synthetic", revoked=paused, transport=httpx.MockTransport(mock_token))
    try:
        assert qq.token() == "synthetic-token"
        monkeypatch.setattr(mac, "legacy_in_use", lambda: True)
        with pytest.raises(QQError):
            qq.token()
        assert paused.is_set() and calls == ["POST"]
        assert mac.acquire_qq(profile, cfg, prefs.raw) == (None, "", "")
        monkeypatch.setattr(mac, "legacy_in_use", lambda: False)
        with pytest.raises(QQError):
            qq.token()
    finally:
        qq.close()


@pytest.mark.parametrize("purpose", ["agent_reply","agent_count","emotion_advice"])
def test_no_new_kimi_request_after_revocation(profile, purpose):
    stopped = threading.Event()
    model = mac.ObservedKimi(profile.options()["kimi_url"], "synthetic", stopped)
    stopped.set()
    try:
        with authorized(purpose, [], lambda:None), pytest.raises(ModelFailure, match="configuration_changed"):
            if purpose == "agent_reply":
                model.infer([], [], 20, None)
            elif purpose == "agent_count":
                model.estimate([])
            else:
                model.appraise([], {}, 20, 1)
    finally:
        model.close()


def test_caption_indicator_uses_effective_scope_only():
    selected = {"owner_room":2, "options":{"source":"owner_qq"}, "active":True,
                "selected_room":2, "owner_generation":7}
    assert mac._caption_state(selected)["owner_captions"]
    for change in ({"selected_room":None}, {"owner_room":None}, {"active":False}, {"selected_room":5}):
        assert not mac._caption_state(selected | change)["owner_captions"]
