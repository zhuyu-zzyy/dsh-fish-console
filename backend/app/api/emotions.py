from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from fastapi.responses import FileResponse
from pydantic import AwareDatetime

from app.schemas.emotion_console import (
    DebugEdit,
    EngineEdit,
    PersonalityEdit,
    ScopeEdit,
    ShareEdit,
    Simulation,
)
from app.schemas.emotion_life import LifeExperiment, ScheduleEdit, SourceEdit
from app.service import emotion_lab, life_lab
from app.service.emotions import EmotionConflict


def call(fn, *args, **kwargs):
    try:
        return fn(*args, **kwargs)
    except EmotionConflict as exc:
        raise HTTPException(409, str(exc)) from None
    except KeyError:
        raise HTTPException(404, "范围不可用") from None
    except PermissionError as exc:
        raise HTTPException(403, str(exc)) from None
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from None


def emotion_routes(service, reader_auth, edit_auth, portrait):
    def no_cache(response: Response):
        response.headers["Cache-Control"] = "no-store"

    pages = APIRouter()
    reader = APIRouter(prefix="/v1/admin/emotions", dependencies=[Depends(reader_auth), Depends(no_cache)])
    admin = APIRouter(prefix="/v1/settings/emotions", dependencies=[Depends(edit_auth), Depends(no_cache)])
    headers = {"Cache-Control": "no-store", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer"}

    @pages.get("/emotions", include_in_schema=False)
    def page():
        return FileResponse(Path(__file__).with_name("emotions.html"), headers=headers)

    @pages.get("/assets/emotions.js", include_in_schema=False)
    def javascript():
        return FileResponse(
            Path(__file__).with_name("emotions.js"), media_type="text/javascript", headers=headers
        )

    @pages.get("/assets/emotions.css", include_in_schema=False)
    def stylesheet():
        return FileResponse(Path(__file__).with_name("emotions.css"), media_type="text/css", headers=headers)

    @pages.get("/assets/emotion-fish.png", include_in_schema=False)
    def fish():
        if not portrait.is_file():
            raise HTTPException(404)
        return FileResponse(portrait, media_type="image/png")

    @reader.get("")
    def shared():
        return call(service.overview, public=True)

    @reader.get("/scopes/{key}")
    def summary(key: str):
        return call(service.state, key, public=True)

    @admin.get("")
    def overview():
        return call(service.overview)

    @admin.get("/scopes/{key}")
    def state(key: str):
        return call(service.state, key)

    @admin.get("/scopes/{key}/history")
    def history(
        key: str,
        start: AwareDatetime | None = None,
        end: AwareDatetime | None = None,
        limit: int = Query(100, ge=1, le=100),
    ):
        return call(service.history, key, start, end, limit)

    @admin.get("/audit")
    def audit(scope: str | None = None, start: AwareDatetime | None = None, end: AwareDatetime | None = None):
        return call(service.audit, scope, start, end)

    @admin.get("/personality")
    def personality():
        return service.engine_service.personality()

    @admin.put("/personality")
    def save(edit: PersonalityEdit):
        return {
            "revision": call(
                service.engine_service.save_personality,
                edit.traits,
                role_id=edit.role_id,
                expected_revision=edit.revision,
            )
        }

    @admin.put("/engine")
    def enable(edit: EngineEdit):
        return call(service.set_enabled, edit)

    @admin.post("/scopes/{key}/reset")
    def reset(key: str, edit: ScopeEdit):
        return call(service.change_scope, key, edit, "reset")

    @admin.put("/scopes/{key}/override")
    def override(key: str, edit: DebugEdit):
        return call(service.change_scope, key, edit, "override")

    @admin.delete("/scopes/{key}/override")
    def cancel(key: str, edit: ScopeEdit):
        return call(service.change_scope, key, edit, "cancel_override")

    @admin.put("/scopes/{key}/monitor-access")
    def share(key: str, edit: ShareEdit):
        return call(service.change_scope, key, edit, "share")

    @admin.get("/life/schedule")
    def life_schedule():
        return call(service.life.schedule)

    @admin.put("/life/schedule")
    def save_life_schedule(body: ScheduleEdit):
        return call(service.life.schedule, body)

    @admin.get("/scopes/{key}/life-sources")
    def life_sources(key: str):
        return call(service.life.sources, key)

    @admin.put("/scopes/{key}/life-sources")
    def save_sources(key: str, body: SourceEdit):
        return call(service.life.sources, key, body)

    @admin.post("/life/simulate")
    def long_simulation(body: LifeExperiment):
        return life_lab.run(body)

    @pages.get("/assets/emotion-life.js", include_in_schema=False)
    def life_javascript():
        return FileResponse(Path(__file__).with_name("emotion-life.js"), media_type="text/javascript", headers=headers)

    @admin.post("/simulate")
    def simulate(body: Simulation):
        return emotion_lab.simulate(body)

    @admin.get("/previews")
    def previews():
        return emotion_lab.previews()

    pages.include_router(reader)
    pages.include_router(admin)
    return pages
