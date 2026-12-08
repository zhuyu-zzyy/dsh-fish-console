from dataclasses import replace
from datetime import timedelta

from fastapi.testclient import TestClient
from sqlalchemy import select

from app.bootstrap import create_app
from app.models.chat import MonitorSession
from app.utils.clock import now


SESSION = "/v1/admin/session"
READ = "/v1/admin/conversations"
COOKIE = "fish_monitor_session"


def test_remembered_login_survives_restart_and_logout_revokes_it(database):
    settings, _ = database
    auth = {"Authorization": "Bearer " + settings.admin_token}
    with TestClient(create_app(settings, start_worker=False)) as first:
        assert first.post(SESSION, json={"remember": True}).status_code == 401
        response = first.post(SESSION, json={"remember": True}, headers=auth)
        assert response.status_code == 204
        header = response.headers["set-cookie"].lower()
        assert all(x in header for x in ("httponly", "max-age=2592000", "samesite=strict", "path=/v1/admin"))
        assert settings.admin_token not in response.headers["set-cookie"]
        saved = first.cookies.get(COOKIE)
        assert first.get(READ).status_code == 200
        assert first.post(SESSION, json={"remember": True}).status_code == 401
        assert first.post("/v1/simulator/messages", json={}).status_code == 401

    with TestClient(create_app(settings, start_worker=False)) as restarted:
        restarted.cookies.update(first.cookies)
        assert restarted.get(READ).status_code == 200
        assert restarted.get(READ, headers={"Authorization": "Bearer invalid"}).status_code == 401
        assert restarted.delete(SESSION).status_code == 204
        assert restarted.cookies.get(COOKIE) is None
        assert restarted.get(READ, headers={"Cookie": f"{COOKIE}={saved}"}).status_code == 401
        assert restarted.get(READ, headers=auth).status_code == 200


def test_session_expiry_and_admin_token_rotation(database):
    settings, sessions = database
    auth = {"Authorization": "Bearer " + settings.admin_token}
    with TestClient(create_app(settings, start_worker=False), base_url="https://testserver") as client:
        response = client.post(SESSION, json={"remember": False}, headers=auth)
        header = response.headers["set-cookie"].lower()
        assert "secure" in header and "max-age=" not in header and "expires=" not in header
        with sessions() as db:
            row = db.scalars(select(MonitorSession)).one()
            assert row.digest != client.cookies.get(COOKIE)
            assert now() < row.expires_at <= now() + timedelta(hours=12)
        new_settings = replace(settings, admin_token="b" * 32)
        with TestClient(create_app(new_settings, start_worker=False), base_url="https://testserver") as rotated:
            rotated.cookies.update(client.cookies)
            assert rotated.get(READ).status_code == 401
        with sessions.begin() as db:
            db.scalars(select(MonitorSession)).one().expires_at = now() - timedelta(seconds=1)
        assert client.get(READ).status_code == 401
