from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import timedelta

from fastapi.testclient import TestClient

from app.api.browser import COOKIE_NAME, MANAGER_COOKIE
from app.bootstrap import create_app
from app.crud import monitor_sessions as records
from app.service import monitor_sessions
from app.service.monitor_sessions import MonitorSessions
from app.utils.clock import now

ORIGIN = "http://127.0.0.1:18764"
BROWSER_ID = "1" * 64
WRITE = {"Origin": ORIGIN}
EXCHANGE = "/v1/browser/session"
VIEW = "/v1/browser/private-view"
SETTINGS = "/v1/settings"
READ = "/v1/admin/conversations"


def installation(database):
    cfg, db = database
    cfg = replace(cfg, settings_token="s" * 32)
    return cfg, MonitorSessions(db, cfg.admin_token, cfg.settings_token)


def browser(cfg):
    return TestClient(create_app(cfg, start_worker=False), base_url=ORIGIN, headers={"X-Fish-Browser": BROWSER_ID})


def launch(client, auth):
    return client.post(EXCHANGE, json={"ticket": auth.launch_ticket()}, headers=WRITE)


def test_scoped_launch_can_edit_and_bookmarks_survive_restart(database):
    cfg, auth = installation(database)
    with browser(cfg) as first:
        assert first.get("/").url.path == "/admin"
        assert not first.get(EXCHANGE).json()["can_manage"]
        ticket = auth.launch_ticket()
        body = {"ticket": ticket}
        assert first.post(EXCHANGE, json=body).status_code == 403
        assert first.post(EXCHANGE, json=body, headers={"Origin": "http://localhost:18765"}).status_code == 403
        assert first.post(EXCHANGE, json=body, headers={"Origin": "null"}).status_code == 403
        result = first.post(EXCHANGE, json=body, headers=WRITE)
        assert result.status_code == 204
        cookies = result.headers.get_list("set-cookie")
        assert len(cookies) == 2 and all("Max-Age=2592000" in c and "HttpOnly" in c for c in cookies)
        assert all("samesite=strict" in c.lower() and ticket not in c and cfg.settings_token not in c for c in cookies)
        assert first.post(EXCHANGE, json=body, headers=WRITE).status_code == 401
        assert first.get(EXCHANGE).json()["can_manage"] and first.get(READ).status_code == 200
        state = first.get(SETTINGS).json()
        home = {"revision": state["agent"]["revision"], "name": "临时工作区", "enabled": True}
        assert first.put(SETTINGS + "/home", json=home).status_code == 403
        assert first.put(SETTINGS + "/home", json=home, headers={"Origin": "http://127.0.0.1:18765"}).status_code == 403
        assert first.put(SETTINGS + "/home", json=home, headers=WRITE).status_code == 200
        assert first.get(SETTINGS, headers={"Authorization": "Bearer invalid"}).status_code == 401
        assert first.get(SETTINGS, headers={"Sec-Fetch-Site": "same-site"}).status_code == 401
        assert first.get(SETTINGS, headers={"X-Fish-Browser": "2" * 64}).status_code == 401
        assert first.post("/v1/simulator/messages", json={}).status_code == 401
        assert first.get("/v1/desktop/live").status_code == 401
    with browser(cfg) as second:
        second.cookies.update(first.cookies)
        assert second.get(READ).status_code == 200
        assert second.get(SETTINGS).json()["home"]["name"] == "临时工作区"
        assert second.delete("/v1/admin/session", headers=WRITE).status_code == 204
        assert not second.cookies.get(MANAGER_COOKIE) and not second.cookies.get(COOKIE_NAME)
        second.cookies.update(first.cookies)
        assert second.get(READ).status_code == second.get(SETTINGS).status_code == 401


def test_readonly_cookie_is_never_accepted_for_settings_or_private_view(database):
    cfg, auth = installation(database)
    with browser(cfg) as client:
        launch(client, auth).raise_for_status()
        assert client.post(VIEW, headers=WRITE).status_code == 200
        assert client.delete("/v1/browser/settings-session", headers=WRITE).status_code == 204
        assert client.get(READ).status_code == 200 and not client.get(EXCHANGE).json()["can_manage"]
        client.cookies.set(MANAGER_COOKIE, client.cookies.get(COOKIE_NAME))
        for route in ("", "/dsh", "/desktop", "/memory", "/companion", "/perception"):
            assert client.get(SETTINGS + route).status_code == 401
        assert client.post(SETTINGS + "/tasks", json={}, headers=WRITE).status_code == 401
        assert client.post(VIEW, headers=WRITE).status_code == 403


def test_ticket_single_use_scope_expiry_and_rotation(database, monkeypatch):
    cfg, auth = installation(database)
    clock = now()
    monkeypatch.setattr(records, "now", lambda: clock)
    monkeypatch.setattr(monitor_sessions, "now", lambda: clock)
    ticket = auth.launch_ticket()
    with ThreadPoolExecutor(2) as pool:
        outcomes = list(pool.map(lambda _: auth.redeem(ticket, None, None, BROWSER_ID), range(2)))
    assert outcomes.count(None) == 1
    reader, manager = next(pair for pair in outcomes if pair)
    assert not auth.manages(reader, BROWSER_ID) and not auth.active(manager)
    assert auth.redeem(reader, None, None, BROWSER_ID) is None
    assert not MonitorSessions(auth.sessions, cfg.admin_token, "r" * 32).manages(manager, BROWSER_ID)
    expired = auth.launch_ticket()
    clock += timedelta(seconds=60)
    assert auth.redeem(expired, None, None, BROWSER_ID) is None
    clock += timedelta(days=30, seconds=-61)
    assert auth.active(reader) and auth.manages(manager, BROWSER_ID)
    clock += timedelta(seconds=1)
    assert not auth.active(reader) and not auth.manages(manager, BROWSER_ID)
    auth_readonly = MonitorSessions(auth.sessions, cfg.admin_token)
    with browser(replace(cfg, settings_token="")) as client:
        assert launch(client, auth_readonly).status_code == 204
        assert client.get(READ).status_code == 200 and not client.cookies.get(MANAGER_COOKIE)
        assert client.get(SETTINGS).status_code == 403


def test_reveal_requires_explicit_tab_grant_and_live_parent_session(database, monkeypatch):
    cfg, auth = installation(database)
    clock = now()
    monkeypatch.setattr(records, "now", lambda: clock)
    monkeypatch.setattr(monitor_sessions, "now", lambda: clock)
    with browser(cfg) as first, browser(cfg) as second:
        for client in (first, second):
            launch(client, auth).raise_for_status()
        assert first.post(VIEW).status_code == 403
        grant = first.post(VIEW, headers=WRITE).json()
        assert grant["seconds"] == 300
        reveal = {"X-Fish-Private-View": grant["grant"]}
        assert first.get(READ, headers=reveal).status_code == 200
        assert second.get(READ, headers=reveal).status_code == 403
        clock += timedelta(minutes=5)
        assert first.get(READ, headers=reveal).status_code == 403 and first.get(READ).status_code == 200
        reveal["X-Fish-Private-View"] = first.post(VIEW, headers=WRITE).json()["grant"]
        first.delete(VIEW, headers={**WRITE, **reveal}).raise_for_status()
        assert first.get(READ, headers=reveal).status_code == 403
        reveal["X-Fish-Private-View"] = first.post(VIEW, headers=WRITE).json()["grant"]
        first.delete("/v1/browser/settings-session", headers=WRITE).raise_for_status()
        assert first.get(READ, headers=reveal).status_code == 403 and first.get(READ).status_code == 200
