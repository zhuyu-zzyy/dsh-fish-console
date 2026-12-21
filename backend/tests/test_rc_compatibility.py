from dataclasses import replace

import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import text

from app.bootstrap import create_app
from app.core.config import ROOT
from app.stores.pet_window import PetWindow, window_url
from test_companion_scheduler import fixture, opts


@pytest.mark.parametrize("old_writer_edits_policy", [False, True])
def test_wait_override_survives_only_unchanged_legacy_policy(database, old_writer_edits_policy):
    _, sessions = database
    scheduler, _ = fixture(sessions)
    try:
        opts(scheduler, wait_minutes=7)
        cfg = Config(str(ROOT / "alembic.ini"))
        with sessions.begin() as tx:
            cfg.attributes["connection"] = tx.connection()
            command.downgrade(cfg, "0012_emotion_dialogue")
            options = tx.scalar(text("SELECT options FROM fish_companion_policy"))
            assert "wait_minutes" not in options
            assert not options["enabled"] and not options["idle"]
            if old_writer_edits_policy:
                tx.execute(text("UPDATE fish_companion_policy SET revision=revision+1"))
            command.upgrade(cfg, "head")
        expected = 30 if old_writer_edits_policy else 7
        assert scheduler.state()["options"].wait_minutes == expected
    finally:
        scheduler.qq.close()


def test_rc_console_uses_its_own_preview_route_window_and_device(database, tmp_path, monkeypatch):
    cfg, _ = database
    cfg = replace(cfg, pet_directory=tmp_path / "rc1", settings_token="s" * 32)
    app = create_app(cfg, start_worker=False)
    app.state.emotion_environment = "development"
    monkeypatch.setattr(PetWindow, "action", lambda self, action: {"name": self.directory.name})
    auth = {"Authorization": "Bearer " + cfg.settings_token}
    with TestClient(app) as client:
        route = "/v1/settings/emotions"
        meta = client.get(route, headers=auth).raise_for_status().json()
        assert meta["environment"] == "development" and meta["pet_lab_preview"]
        preview = client.post(route + "/preview-pet/window/open", headers=auth).raise_for_status().json()
        assert preview["name"] == "rc1-preview"
        assert client.get(route + "/preview-pet", headers=auth).raise_for_status().json()["synthetic_only"]
        for directory in (cfg.pet_directory.name, preview["name"]):
            assert window_url(ROOT / ".runtime" / directory) == "http://127.0.0.1:18801"
