from dataclasses import replace
import struct, zlib, base64
from fastapi.testclient import TestClient
import pytest
from app.bootstrap import create_app
from app.crud import runtime
from app.schemas.companionship import ScreenAction, ScreenAnalysis, ScreenEdit, ScreenOptions
from app.service.perception import Perception, PerceptionError
from app.service.agent_settings import AgentSettings
from app.schemas.identity import Revision
from app.stores.kimi import Completion
from test_preference_memory import setup


class Screen:
    def __init__(self):
        self.regions = []

    def status(self):
        return {"supported": True, "permitted": True, "width": 800, "height": 600}

    def capture(self, opts):
        self.regions.append((opts.x, opts.y, opts.width, opts.height))
        return {
            "image": base64.b64encode(b"PRIVATE-FIXTURE").decode(),
            "width": opts.width,
            "height": opts.height,
        }


class Vision:
    profile_key = "synthetic-profile"

    def __init__(self):
        self.frames = []

    def infer(self, messages, *args, **kwargs):
        self.frames.append(messages)
        raw = base64.b64decode(messages[0]["content"][1]["image_url"]["url"].split(",")[1])
        if raw.startswith(b"\x89PNG"):
            at = raw.index(b"IDAT")
            size = struct.unpack(">I", raw[at - 4 : at])[0]
            pixels = zlib.decompress(raw[at + 4 : at + 4 + size])
            colors = {
                (235, 0, 0): "RED",
                (0, 190, 0): "GREEN",
                (0, 0, 240): "BLUE",
                (250, 235, 0): "YELLOW",
            }
            content = " ".join(colors[tuple(pixels[x : x + 3])] for x in (1, 145, 289))
        else:
            content = "合成描述"
        return Completion(content, "test", "test", {}, None, 1)


def test_screen_egress_separate_preview_pause_and_expiry(database):
    _, db = database
    m, _ = setup(db)
    room = m.state()["room_id"]
    model = Vision()
    local = Screen()
    service = Perception(db, "app", local, model)
    assert not service.state()["options"].enabled and not local.regions

    def configure(**changes):
        opt = ScreenOptions(**({"enabled": True, "paused": False, "room_id": room} | changes))
        service.configure(ScreenEdit(revision=service.state()["revision"], options=opt))
        return ScreenAction(room_id=room, revision=service.state()["revision"])

    try:
        action = configure()
        preview = service.capture(action)
        arg = ScreenAnalysis(**action.model_dump(), preview_id=preview["preview_id"], confirm=True)
        with pytest.raises(PerceptionError):
            service.analyze(arg)
        assert not model.frames and local.regions == [(0, 0, 320, 240)]
        configure(paused=True)
        assert not service.state()["preview_available"]
        with pytest.raises(PerceptionError):
            service.capture(action)
        assert service.probe()["supported"] and len(model.frames) == 1
        with db.begin() as tx:
            runtime.save_capabilities(tx, model.profile_key, {
                "checked_at": "fixture", "features": {"streaming": True}, "evidence": {"streaming": {"http": 200}}
            })
        assert service.state()["vision"]["supported"] is True
        assert "UFJJVkFURS1GSVhUVVJF" not in str(model.frames)
        act = configure(external=True, purpose="owner_screen_assistance")
        with pytest.raises(PerceptionError):
            service.capture(act.model_copy(update={"room_id": room + 1}))
        pic = service.capture(act)
        query = ScreenAnalysis(**act.model_dump(), preview_id=pic["preview_id"], confirm=True)
        assert service.analyze(query)["description"] == "合成描述" and len(model.frames) == 2
        assert len(model.frames[1]) == 1 and pic["image"] in str(model.frames[1])
        with pytest.raises(PerceptionError):
            service.analyze(query)
        expired = service.capture(act)
        service.preview["expires"] = 0
        with pytest.raises(PerceptionError):
            service.analyze(query.model_copy(update={"preview_id": expired["preview_id"]}))
        AgentSettings(db, "app").update(
            "unbind", Revision(revision=AgentSettings(db, "app").state()["agent"]["revision"])
        )
        with pytest.raises(PerceptionError):
            service.capture(act)
        assert len(model.frames) == 2
    finally:
        service.clear()


def test_settings_only_and_monitor_metadata(database):
    cfg, _ = database
    s = replace(cfg, settings_token="s" * 32)
    with TestClient(create_app(s, start_worker=False)) as api:
        for path in ("perception/preview", "perception/analyze", "companion/trials"):
            for secret in (s.admin_token, s.ingest_token):
                assert (
                    api.post(
                        "/v1/settings/" + path, json={}, headers={"Authorization": "Bearer " + secret}
                    ).status_code
                    == 401
                )
        state = api.get(
            "/v1/admin/companion-status", headers={"Authorization": "Bearer " + s.admin_token}
        ).json()
        assert (
            set(state) == {"enabled", "screen_active", "tasks", "memory_runs"}
            and not state["screen_active"]
        )
