"""Run directly against a disposable local PostgreSQL cluster and Playwright Chromium.

Only fixture events are used. No listener, model, desktop, capture or Keychain is started.
The browser and the test client exchange requests through an anonymous pipe.
"""
import base64
from contextlib import contextmanager
import json
import os
from pathlib import Path
import secrets
from types import SimpleNamespace
import subprocess
import sys
import tempfile
import threading
from unittest.mock import patch

from fastapi.testclient import TestClient
import httpx

PROJECT = Path(__file__).resolve().parents[2]
BACKEND=Path(os.environ.get("FISH_TEST_BACKEND",PROJECT / "backend")).resolve()
sys.path[:0] = [str(BACKEND), str(PROJECT / "backend/tests")]
from app.api.mac_center import SECTIONS, render
from app.bootstrap import create_app
from app.core.config import Settings
from app.core.version import release_version
from app.core.db import connect
from app.schemas.identity import HomeEdit
from app.service.agent_settings import AgentSettings
from app.service.preference_memory import create as create_preference
from macapp.database import install_schema
from macapp.preferences import NoModel
from macapp.profile import atomic, read_private
from macapp.service import attach
from app.service.replies import ReplyService
from app.stores.pet_window import PetWindow
from app.stores.mac_screen import LocalScreen
from test_preference_memory import setup, synthetic, receive
from test_runtime import Sequence, addition, answer
from test_qq import platform


ORIGIN = "http://127.0.0.1:19403"  # Virtual URL only; no TCP sockets.
UI = Path(__file__).with_name("test_center_browser.cjs")


def test_safe_views():
    for section in SECTIONS:
        html = render(section)
        assert "<script>" not in html and "<iframe" not in html and '<header class="top">' not in html
        assert html.count('class="rail"') == 1 and "<!--PAGE-->" not in html
        assert html.count('id="macURL"') == 1 and html.count('id="macAPI"') == 1
        assert 'data-mac-section="'+section+'"' in html


@contextmanager
def database():
    with tempfile.TemporaryDirectory(prefix="fish-center-", dir="/private/tmp") as path:
        root = Path(path)
        cluster = root / "data"
        subprocess.run(["initdb", "-D", cluster, "-A", "trust", "-E", "UTF8", "--locale=C", "-U", "center"],
                       check=True, stdout=subprocess.DEVNULL)
        pg = ["pg_ctl", "-D", cluster, "-w"]
        subprocess.run([*pg, "-l", root/"server.log", "-o", f"-p 28491 -c listen_addresses='' -k {root}", "start"],
                       check=True)
        engine = None
        try:
            url = f"postgresql+psycopg://center@/postgres?host={root}&port=28491"
            engine, sessions = connect(url)
            with patch.dict(os.environ, {"FISH_MAC_DESKTOP": str(root/"pet"), "FISH_MAC_PORT":"19403",
                                         "FISH_MAC_SOCKET_DIR": str(root)}):
                assert install_schema(url, allow_empty=True)
                assert not install_schema(url, allow_empty=False)
            settings = Settings(url, *(secrets.token_hex(32) for _ in range(2)), api_key="",
                                settings_token=secrets.token_hex(32), qq_app_id="app",
                                pet_directory=root/"pet", dsh_directory=root/"unused")
            yield settings, sessions
        finally:
            if engine:
                engine.dispose()
            subprocess.run([*pg, "stop", "-m", "fast"], check=True)


def sample(sessions):
    settings = AgentSettings(sessions, "app")
    settings.update("home", HomeEdit(revision=settings.state()["agent"]["revision"], name="本机陪伴", enabled=True))
    memory, chat = setup(sessions, store=True, recall=True)
    synthetic(memory)
    with sessions.begin() as db:
        create_preference(db, memory.state()["grant"], "habit", "合成候选样例", "candidate", {"type":"fixture"})
    model = Sequence(answer(addition()), answer(), answer(), answer())
    qq = platform([])
    try:
        worker = ReplyService(sessions, model, qq)
        for kind, sender in [("C2C_MESSAGE_CREATE","owner"), ("C2C_MESSAGE_CREATE","visitor"), ("GROUP_AT_MESSAGE_CREATE","member")]:
            body = {"owner":"合成私聊已遮挡，今天吃虚构甜豆卷", "visitor":"合成访客私聊", "member":"合成群聊"}
            run = receive(chat, kind, "case-" + sender, body[sender], sender)
            assert worker.step() and worker.step() and chat.run(run.run_id).status == "qq_accepted"
        assert len(model.inputs) == 4
    finally:
        qq.close()


class OfflineVault:
    """Capture the in-process native protocol without reading or creating Keychain items."""
    def __init__(self):
        self.revoked = threading.Event()
        self.restarts = 0

    def write(self, data):
        doc = json.loads(data)
        if doc["kind"] == "apply":
            assert self.revoked.is_set()
            self.restarts += 1
            # Emulate a supervisor acknowledgement. Keep the model and QQ
            # factory disabled in this synthetic browser test.
            self.revoked.clear()
            return
        assert doc["kind"] == "vault"
        signatures = json.loads(doc["data"].pop("target_signature", "{}"))
        assert set(signatures) == set(doc["data"]) <= {"kimi_key","qq_secret","db_password"}
        assert all(len(v) == 64 for v in signatures.values())
        assert all(v == "synthetic" for v in doc["data"].values())

    def readline(self, length):
        return b'{"ok":true}\n'


def serve(settings):
    root = settings.pet_directory.parent
    profile = SimpleNamespace(
        root=root, runtime=root, options_file=root/"app-config.json", qa=False, version=release_version()
    )
    profile.options = lambda: read_private(profile.options_file)
    atomic(profile.options_file, {"format":1, "database_mode":"managed", "owner_captions":True,
                                  "kimi_url":"https://fixture.invalid/v1"})
    model = NoModel()
    app = create_app(settings, start_worker=False, model=model)
    native = secrets.token_urlsafe(48)
    vault = OfflineVault()
    gateway = attach(app, settings, profile, {"native":native, "vault":{}, "gateway":model, "revoked":vault.revoked}, vault)
    return app.state.monitor_sessions, gateway, native, vault


def verify(client, auth, native):
    for route in ("/_app/open", "/mac", "/v1/mac/state", "/v1/desktop/events"):
        assert client.get(route).status_code == 403
    assert client.get("/_app/open",headers={"X-Fish-Native":native,"Origin":"https://invalid.test"}).status_code == 403
    assert client.get("/_app/open",headers={"X-Fish-Native":native}).status_code == 200
    assert client.get("/_app/open").status_code == 403
    assert client.get("/mac",headers={"Host":"invalid.test"}).status_code == 403
    assert client.get("/mac",headers={"Sec-Fetch-Site":"cross-site"}).status_code == 403
    assert client.post("/v1/settings/desktop/window/open").status_code == 403
    for section in SECTIONS:
        page = client.get("/mac", params={"section":section})
        assert page.status_code == 200
        assert "script-src 'self'" in page.headers["content-security-policy"]
        assert "frame-ancestors 'none'" in page.headers["content-security-policy"]
    for asset in ("mac-center.js","settings.js","monitor.js","mac-center.css"):
        assert client.get("/mac/"+asset).status_code == 200
    for route in ("/mac?section=%3Cscript%3E", "/mac/config.py", "/mac/unknown.css"):
        assert client.get(route).status_code == 404
    for endpoint in ("state","today","recent","rooms","binding"):
        result = client.get("/v1/mac/"+endpoint)
        assert result.status_code == 401
    headers = {"X-Fish-Browser":"1"*64}
    assert client.post("/v1/browser/session", headers={"Origin":ORIGIN,**headers}, json={"ticket":auth.launch_ticket()}).status_code == 204
    assert client.get("/v1/mac/today").status_code == 401
    with_id = lambda url: client.get("/v1/mac/"+url,headers=headers).raise_for_status().json()
    assert set(with_id("binding")) == {"agent","current_bot","pairing_until","owner_bound"}
    assert with_id("binding")["owner_bound"]
    assert not with_id("state")["kimi_configured"]
    assert not with_id("state")["qq_enabled"]
    status = with_id("state")
    assert status["caption_available"] and not status["owner_captions"]
    stale = {"owner_captions":True, "caption_generation":status["caption_generation"]+1}
    assert client.post("/v1/mac/config",headers={"Origin":ORIGIN,**headers},json=stale).status_code == 422
    assert not with_id("state")["owner_captions"]
    totals = with_id("today")
    assert totals["tokens"] == 128 and totals["rooms"] == totals["messages"] == 3, totals
    recent = with_id("recent")
    assert len(recent) == 3 and not any("合成" in str(row) or "owner" in str(row) for row in recent)
    assert recent[-1]["tool_count"] == 1 and recent[-1]["rounds"] == 2
    assert with_id("recent?recalled=true") == [recent[-1]]
    for scope in ["owner","desktop","visitor","group"]:
        matching = with_id("rooms?scope="+scope)
        assert len(matching) == 1 and matching[0]["scope"] == scope
        assert not (set(matching[0]) & {"bot_id","sender_id","direct_peer"})
        assert matching[0]["conversation_key"] == "会话 #" + str(matching[0]["id"])
    assert client.get("/v1/mac/rooms?scope=proxy",headers=headers).status_code == 422
    assert client.delete("/v1/browser/settings-session",headers={"Origin":ORIGIN,**headers}).status_code == 204
    assert client.get("/v1/admin/conversations").status_code == 200
    assert client.get("/v1/mac/today",headers=headers).status_code == 401
    assert client.post("/v1/mac/config",headers={"Origin":ORIGIN,**headers},json={}).status_code == 401
    client.cookies.clear()
    print("PASS 11 views, CSP, no path escape, scoped session, non-overlapping rooms, multi-round tokens, revocation")


def browser(client, native, folder):
    child = subprocess.Popen(["node", str(UI)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    try:
        print(json.dumps({"origin": ORIGIN, "out":str(folder)}),file=child.stdin,flush=True)
        for line in child.stdout:
            req = json.loads(line)
            path = req["path"]
            assert path.startswith("/") and not path.startswith("//") and "\\" not in path
            headers = {k:v for k,v in req["headers"].items() if k.lower() in
                       {"origin","content-type","x-fish-browser","x-fish-private-view","sec-fetch-site"}}
            if path == "/_app/open":
                headers["X-Fish-Native"] = native
            response = client.request(req["method"],path,content=req["body"],headers=headers,follow_redirects=False)
            result = {"status":response.status_code,"body":base64.b64encode(response.content).decode(),
                      "headers":{k:v for k,v in response.headers.items() if k in
                                 {"content-type","cache-control","content-security-policy","x-frame-options","referrer-policy"}}}
            print(json.dumps(result), file=child.stdin,flush=True)
        assert child.wait(15)==0
    finally:
        if child.poll() is None:
            child.terminate()
            child.wait(15)


def run(folder):
    folder.mkdir(parents=True, exist_ok=True)
    test_safe_views()
    def block(*a, **kw):
        raise AssertionError("No network, no real capture and no desktop launch permitted in this suite")
    def fake_window(_window):
        return {"opened": True,"visible":True,"connected":True}
    def fake_action(window, action):
        assert action == "stopSpeech" or (window.directory.name == "emotion-preview" and action in {"open","close","recall"})
        return fake_window(window)
    with database() as (settings,sessions), patch.object(httpx.HTTPTransport,"handle_request",block), \
         patch.object(httpx.AsyncHTTPTransport,"handle_async_request",block), \
         patch.object(LocalScreen,"status",lambda self:{"permitted":False,"supported":True}), \
         patch.object(LocalScreen,"capture",block), patch.object(PetWindow,"action",fake_action), \
         patch.object(PetWindow,"status",fake_window), patch("macapp.preferences.legacy_in_use",lambda:True), \
         patch("app.bootstrap.QQClient", lambda *args:platform([])), patch.dict(os.environ, {"FISH_MAC_PORT":"19403"}):
        sample(sessions)
        auth,app,native,vault = serve(settings)
        with TestClient(app,base_url=ORIGIN,client=("127.0.0.1",50000)) as client:
            verify(client,auth,native)
            browser(client,native,folder)
            assert vault.restarts == 4  # save/clear each fixture credential


if __name__ == "__main__":
    import app, macapp
    assert Path(app.__file__).resolve().parent.parent == BACKEND and Path(macapp.__file__).resolve().parent.parent == BACKEND
    print("Testing backend", BACKEND,flush=True)
    run(Path(sys.argv[1]).resolve())
