"""Only synthetic settings and the per-test PostgreSQL schema are used."""
from dataclasses import replace
from types import SimpleNamespace
from typing import get_args

from fastapi.testclient import TestClient

from app.bootstrap import create_app
from app.core.desktop_assets import AVATAR, SCENE_MODES, SCENE_MODELS, model_assets
from app.crud import desktop
from app.emotion_engine.life import inclination
from app.enums.desktop import Scene
from app.schemas.desktop import Appearance, AppearanceEdit, stored_appearance
from app.service.desktop import Desktop
from app.stores.pet_window import PetWindow, device_key

RETIRED = ("swing", "eat_rice")


def test_catalog_and_daytime():
    assert tuple(row["id"] for row in SCENE_MODES) == get_args(Scene) == ("auto", "main", "sleep")
    assert SCENE_MODELS == {"main": "model/fish", "sleep": "scenes/sleep/sleep"}
    files = list(model_assets())
    assert AVATAR / "scenes/expressions/closed.exp3.json" in files
    assert all(p.is_file() and not set(p.parts).intersection(RETIRED) for p in files)
    for energy in (8, 45, 76, 96):
        for mood in ("cheerful", "settled", "subdued", "lively", "quiet"):
            snap = SimpleNamespace(energy=energy, mood=mood)
            assert inclination("off", snap) is None
            assert inclination("night", snap) == "sleep"
            for phase in ("morning", "day", "midday", "afternoon", "evening"):
                assert inclination(phase, snap) == "main"


def test_read_only_repair_and_next_save(database, tmp_path):
    _, sessions = database
    desk = Desktop(sessions, "", PetWindow(tmp_path))
    position = {"x": -110.0, "y": 300.0, "docked": True}
    for old, expression in zip(RETIRED, ("happy", "content"), strict=True):
        options = dict(scene=old, expression=expression, swing=-1, eat_rice="obsolete",
                       auto_open=True, voice=False, other_status=True, source="owner_qq",
                       reduced=True, scale=53)
        with sessions.begin() as tx:
            row = desktop.preferences(tx, edit=True)
            row.options, row.initial_position = options, position
            revision = row.revision
        state = desk.state()
        assert state["revision"] == revision
        assert state["options"] == dict(scene="main", expression="auto", auto_open=True,
            voice=False, other_status=True, source="owner_qq", reduced=True, scale=53)
        assert desk.live().collect()[0]["options"] == state["options"]
        with sessions() as tx:
            assert desktop.preferences(tx).options == options
        edit = AppearanceEdit(revision=revision, appearance=Appearance(**{
            k: state["options"][k] for k in Appearance.model_fields
        }))
        assert desk.save(edit) == revision + 1
        with sessions() as tx:
            saved = desktop.preferences(tx)
            assert saved.options == state["options"] and saved.initial_position == position
        assert Desktop(sessions, "", PetWindow(tmp_path)).state()["options"] == state["options"]


def test_legacy_modes_are_idempotent():
    for mode in ("auto", "main", "sleep", *RETIRED):
        for expr in ("random", "closed", "innocent", "drowsy", "auto"):
            data = dict(scene=mode, expression=expr, scale=68, voice=True, rotation={"swing":42})
            first = Appearance.model_validate(stored_appearance(data)).model_dump()
            assert first == Appearance.model_validate(stored_appearance(first)).model_dump()
            assert first["scene"] == ("main" if mode in RETIRED else mode)
            expected = expr if expr == "random" or expr == "closed" and first["scene"] != "main" else "auto"
            assert first["expression"] == expected and first["scale"] == 68 and first["voice"]
            assert data["scene"] == mode and "rotation" in data


def test_live_and_preview_reject_retired_scenes_without_mutation(database, tmp_path):
    settings, _ = database
    cfg = replace(settings, settings_token="s"*32, pet_directory=tmp_path / "pet")
    admin = {"Authorization": "Bearer " + cfg.settings_token}
    device = {"Authorization": "Bearer " + device_key(cfg.pet_directory, create=True)}
    path, preview = "/v1/settings/desktop", "/v1/settings/emotions/preview-pet"
    with TestClient(create_app(cfg, start_worker=False)) as api:
        def states():
            current = api.get(path, headers=admin).raise_for_status().json()
            lab = api.get(preview, headers=admin).raise_for_status().json()
            return current["revision"], current["options"], lab["revision"], lab["appearance"]
        assert api.put(path, headers=admin, json={"revision":1,"options":{"scene":"sleep","scale":64}}).status_code == 200
        initial = states()
        for old in RETIRED:
            for url, headers, body in [
                (path, admin, {"revision":initial[0],"options":{"scene":old}}),
                ("/v1/desktop/appearance", device, {"revision":initial[0],"appearance":{"scene":old}}),
                (preview+"/appearance", admin, {"revision":initial[2],"scene":old,"voice":True,"reduced":True})
            ]:
                response = api.put(url, headers=headers, json=body)
                assert response.status_code == 422, response.status_code
                detail = response.json()["detail"][0]
                assert detail["loc"][-1] == "scene" and "sleep" in detail["msg"]
                assert states() == initial
        assert api.put(path, headers=admin, json={"revision":initial[0],"options":{"swing":10}}).status_code == 422
        assert states() == initial
